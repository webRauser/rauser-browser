import assert from "node:assert/strict";
import test from "node:test";
import { a11yBrowser } from "../../../scripts/a11y-browser.mjs";
import { ORIGIN, PAGE_URL, activate, audit, browserFixture, enterPanelTab, focused, installChrome, routeFixturePages } from "./fixture.mjs";

const FIRST = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const hit = (id, kind, title) => ({ id, kind, title, path: title + ".md", snippet: "A matching passage." });

const GATE_VIEW = "relay gate";
const WITNESS_VIEW = "witness review";
const NOTE_KEY = "a".repeat(64);
const NOTE = {
  id: "10000000-0000-4000-8000-000000000001", kind: "knowledge", title: "Daylight relay signed rollout gate",
  body: "**Approve a supervised pilot for 12 stations.**", source_url: null, document_key: NOTE_KEY,
};
const SUMMARY = {
  id: "10000000-0000-4000-8000-000000000002", kind: "summary", title: "Daylight relay completed witness review",
  body: "**Zero missed replies across three observed runs.**", source_url: "https://records.example.test/witness-review",
};
const AGENDA = {
  id: "10000000-0000-4000-8000-000000000003", kind: "summary", title: "Daylight relay archived witness agenda",
  body: "**Planned coverage for the archived run.**", source_url: "https://records.example.test/archived-agenda",
};
const ARCHIVE = {
  id: "10000000-0000-4000-8000-000000000004", kind: "summary", title: "Daylight relay prior witness record",
  body: "**Two earlier observations.**", source_url: "https://records.example.test/prior-review",
};
const PROVIDER = {
  type: "knowledge_search_status", revision: "provider-active", url: "https://knowledge.example.test/search",
};
const VIEW_REQUESTS = ["get_knowledge_search", "search_document_workspace", "search_knowledge_base"];
const CHECKED_REQUEST_FIELDS = {
  keep_workspace_document: ["keep_token", "profile_key"],
  list_workspace_shortlist: ["profile_key"],
  open_workspace_shortlist_item: ["id", "profile_key"],
  remove_workspace_shortlist_item: ["id", "profile_key"],
  clear_workspace_view_pins: ["profile_key", "view_id"],
  begin_workspace_edit: ["id", "profile_key", "scan_id"],
  save_workspace_edit: ["edit_token", "expected_revision", "text"],
  check_workspace_edit: ["edit_token"],
  cancel_workspace_edit: ["edit_token"],
};
const VIEW_SCOPED_REQUESTS = new Set([
  "keep_workspace_document", "list_workspace_shortlist", "open_workspace_shortlist_item", "remove_workspace_shortlist_item",
]);

// A new page gets a fresh mock Chrome and new ports. Only its profile's
// local storage survives tab closure, through the disposable browser context.
function bindShortlistStorage({ views, blockViewReads }) {
  const key = "fixture-shortlist-chrome-local";
  const load = () => JSON.parse(localStorage.getItem(key) ?? "{}");
  if (views) localStorage.setItem(key, JSON.stringify({ ...load(), ...views }));
  fixture.viewReads = 0;
  fixture.blockViewReads = blockViewReads;
  fixture.accessLevels = [];
  const original = chrome.storage.local;
  // The shared fixture needs the current values to emit matching removal events.
  void original.set(load());
  chrome.storage.local = {
    ...original,
    async setAccessLevel({ accessLevel }) { fixture.accessLevels.push(accessLevel); },
    async get(keys) {
      const entries = load();
      if (keys === null || keys === undefined) {
        fixture.viewReads++;
        if (fixture.blockViewReads) throw new Error("Saved View storage is unavailable in this fixture.");
        return entries;
      }
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys])
        .filter((name) => Object.hasOwn(entries, name)).map((name) => [name, entries[name]]));
    },
    async set(items) {
      localStorage.setItem(key, JSON.stringify({ ...load(), ...items }));
      await original.set(items);
    },
    async remove(keys) {
      const entries = load();
      for (const name of Array.isArray(keys) ? keys : [keys]) delete entries[name];
      localStorage.setItem(key, JSON.stringify(entries));
      await original.remove(keys);
    },
  };
}

async function shortlistContext(t, browser, width = 1120) {
  const context = await browser.newContext({ viewport: { width, height: 800 }, serviceWorkers: "block" });
  await routeFixturePages(t, context);
  return context;
}

async function shortlistPage(t, context, host, fragment, { seed = false, blockViewReads = false } = {}) {
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const calls = [];
  const nativeErrors = [];
  t.after(() => assert.deepEqual(nativeErrors, []));
  // The page-local port index and tab-scoped proof map let the synthetic host
  // confirm that Keep uses the same connection that issued the preview proof.
  const proofs = new Map();
  await page.exposeFunction("fixtureNativeRequest", async (request, port) => {
    const { type, request_id, protocol_version, ...fields } = request;
    try {
      assert.equal(protocol_version, 8);
      if (CHECKED_REQUEST_FIELDS[type]) {
        const expected = [...CHECKED_REQUEST_FIELDS[type]];
        if (VIEW_SCOPED_REQUESTS.has(type) && fields.view_id !== undefined) expected.push("view_id");
        assert.deepEqual(Object.keys(fields).sort(), expected);
      }
      const call = { request, port };
      calls.push(call);
      call.response = await host.request(request, port, proofs);
      return { ...call.response, protocol_version, request_id };
    } catch (error) {
      nativeErrors.push(`${type}: ${error.message}`);
      throw error;
    }
  });
  const setup = { state: "configured", runs: [], pageName: "workspace", pageUrl: PAGE_URL, bridge: true };
  const views = seed ? { ["document-view:" + FIRST]: GATE_VIEW, ["document-view:" + SECOND]: WITNESS_VIEW } : null;
  await page.addInitScript({
    content: "(" + installChrome.toString() + ")(" + JSON.stringify(setup) + ");(" + bindShortlistStorage.toString() +
      ")(" + JSON.stringify({ views, blockViewReads }) + ");",
  });
  await page.goto(ORIGIN + "/document-workspace.html" + (fragment ? "#" + fragment : ""));
  return { page, calls };
}

function viewDocument(scanId, id) {
  if (scanId === FIRST && id === 0) return NOTE;
  if (scanId === SECOND && id === 0) return SUMMARY;
  if (scanId === SECOND && id === 1) return NOTE;
  assert.fail("Unexpected search preview " + scanId + "/" + id);
}

function viewBatch(query, items, complete = true) {
  assert.ok(["", GATE_VIEW, WITNESS_VIEW].includes(query));
  return {
    type: "document_workspace_batch", scan_id: query === GATE_VIEW ? FIRST : SECOND,
    complete, checked: items.length, skipped: 0, limited: false,
    knowledge_unavailable: false, summaries_unavailable: false, items,
  };
}

function shortlistHost({ seed = [], provider = false, intercept } = {}) {
  const profiles = new Map();
  const states = new Map();
  const entry = (item, viewId) => {
    const state = states.get(item.id) ?? "ready";
    if (state !== "ready") return { id: item.id, state };
    return {
      id: item.id, state, title: item.title, kind: item.kind,
      ...(viewId && item.document_key ? { document_key: item.document_key, location: item.title + ".md" } : {}),
    };
  };
  async function request(message, port, proofs) {
    const override = intercept?.(message, port, proofs);
    if (override) return override;
    if (message.type === "get_knowledge_search") {
      return provider ? PROVIDER : { type: "knowledge_search_status", revision: "missing", url: null };
    }
    if (message.type === "search_document_workspace") {
      assert.equal(message.scan_id, null);
      if (message.browse) {
        assert.equal(message.query, "");
        return viewBatch("", [hit(0, "summary", SUMMARY.title)]);
      }
      return message.query === GATE_VIEW
        ? viewBatch(message.query, [hit(0, "knowledge", NOTE.title)])
        : viewBatch(message.query, [hit(0, "summary", SUMMARY.title), hit(1, "knowledge", NOTE.title)]);
    }
    if (message.type === "read_workspace_document") {
      const { shortlist_profile_key: profile, view_id: viewId } = message;
      const item = viewDocument(message.scan_id, message.id);
      const response = { type: "workspace_document", body: item.body, source_url: item.source_url, truncated: false };
      if (profile === undefined) return response;
      assert.match(profile, /^[0-9a-f]{64}$/);
      const proof = crypto.randomUUID();
      proofs.set(proof, { profile, port, item });
      if (!viewId || !item.document_key) return { ...response, keep_token: proof };
      const pin = crypto.randomUUID();
      proofs.set(pin, { profile, port, viewId, item });
      return { ...response, keep_token: proof, pin_token: pin };
    }
    const { profile_key: profile, view_id: viewId } = message;
    assert.match(profile, /^[0-9a-f]{64}$/);
    const scope = viewId ? `${profile}/${viewId}` : profile;
    if (!profiles.has(scope)) profiles.set(scope, new Map((viewId ? [] : seed).map((item) => [item.id, item])));
    const kept = profiles.get(scope);
    switch (message.type) {
      case "keep_workspace_document": {
        const proof = proofs.get(message.keep_token);
        assert.equal(proof?.profile, profile);
        assert.equal(proof?.port, port);
        assert.equal(proof?.viewId, viewId);
        if (!kept.has(proof.item.id)) profiles.set(scope, new Map([[proof.item.id, proof.item], ...kept]));
        return { type: "workspace_document_kept", id: proof.item.id };
      }
      case "list_workspace_shortlist":
        return { type: "workspace_shortlist", items: [...kept.values()].map((item) => entry(item, viewId)) };
      case "open_workspace_shortlist_item": {
        const item = kept.get(message.id);
        const current = item ? entry(item, viewId) : { id: message.id, state: "unavailable" };
        return {
          type: "workspace_shortlist_document", entry: current, body: current.state === "ready" ? item.body : null,
          source_url: current.state === "ready" ? item.source_url : null, truncated: false,
        };
      }
      case "remove_workspace_shortlist_item":
        kept.delete(message.id);
        return { type: "workspace_shortlist_removed", id: message.id };
      case "clear_workspace_view_pins":
        assert.ok(viewId);
        kept.clear();
        return { type: "workspace_view_pins_cleared", view_id: viewId };
      default:
        assert.fail("Unexpected Shortlist fixture request " + message.type);
    }
  }
  return { request, states };
}

const shortlistOpener = (page) => page.getByRole("button", { name: "Shortlist", exact: true });
const shortlistHeading = (page) => page.getByRole("heading", { name: "Shortlist", exact: true });
const shortlistOpen = (page, item) => page.getByRole("button", { name: "Open " + item.title, exact: true });
const backToShortlist = (page) => page.getByRole("button", { name: "Back to Shortlist", exact: true });
const backToView = (page) => page.getByRole("button", { name: "Back to View", exact: true });
const viewRow = (page, item) => page.locator("#workspace").getByRole("button").filter({ hasText: item.title });

async function focusOn(locator) {
  await locator.and(locator.page().locator(":focus")).waitFor();
}

async function waitForReply(page, type, count = 1) {
  await page.waitForFunction(({ type, count }) => fixture.requests.filter((request) =>
    request.type === type && fixture.replies.includes(request.request_id)).length >= count, { type, count });
}

async function readFact(page, item) {
  await page.locator("#preview-document").getByText(item.body.replaceAll("**", ""), { exact: true }).waitFor();
  const source = page.getByRole("link", { name: "Open source" });
  if (item.source_url) assert.equal(await source.getAttribute("href"), item.source_url);
  else assert.equal(await source.count(), 0);
}

function viewRequestTypes(calls) {
  return calls.map(({ request }) => request.type).filter((type) => VIEW_REQUESTS.includes(type));
}

function holdReply() {
  const observed = Promise.withResolvers();
  const released = Promise.withResolvers();
  return {
    observed: observed.promise,
    release: released.resolve,
    hold(request, reply) {
      observed.resolve(request);
      return released.promise.then(() => reply);
    },
  };
}

test("saved Views open from the sidebar and stream both sources", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1200, height: 830 }, serviceWorkers: "block" });
  await routeFixturePages(t, context);
  const panel = await context.newPage();
  const setup = { state: "configured", runs: [], pageUrl: PAGE_URL };
  await panel.addInitScript(installChrome, { ...setup, pageName: "panel" });
  const narrowWidth = 280;
  await panel.setViewportSize({ width: narrowWidth, height: 800 });
  await panel.goto(ORIGIN + "/panel.html");
  const query = panel.getByRole("textbox", { name: "New View search phrase" });
  const workspaceTrigger = panel.getByRole("button", { name: "Document Workspace", exact: true });
  const workspaceMenu = panel.getByRole("region", { name: "Document Workspace" });
  assert.equal(await query.isVisible(), false, "the View form does not occupy either panel view by default");
  await activate(panel, workspaceTrigger, "Space");
  await focused(panel, "#document-view-query");
  await audit(t, panel, "sidebar/Document Workspace");
  await panel.keyboard.press("Escape");
  await focused(panel, "#workspace-menu-open");
  assert.equal(await workspaceMenu.isVisible(), false);
  await activate(panel, workspaceTrigger);
  await query.fill("Aurora");
  await query.press("Enter");
  await panel.waitForFunction(() => fixture.actions.some((url) => url.includes("document-workspace.html#")));
  const firstURL = await panel.evaluate(() => fixture.actions.find((url) => url.includes("document-workspace.html#")));
  assert.match(firstURL, /document-workspace\.html#[a-f0-9-]{36}$/);
  assert.ok(!firstURL.includes("Aurora"), "the query stays out of the tab URL");
  await workspaceMenu.waitFor({ state: "hidden" });
  await focused(panel, "#workspace-menu-open");
  await enterPanelTab(panel, "tab-recent");
  assert.equal(await query.isVisible(), false);
  await activate(panel, workspaceTrigger);
  await focused(panel, "#document-view-query");
  const menu = await workspaceMenu.boundingBox();
  assert.ok(menu && menu.x >= 0 && menu.x + menu.width <= narrowWidth);
  await query.fill("Delta");
  await activate(panel, workspaceMenu.getByRole("button", { name: "Create View" }));
  await panel.waitForFunction(() => fixture.actions.filter((url) => url.includes("document-workspace.html#")).length === 2);
  await workspaceMenu.waitFor({ state: "hidden" });
  await focused(panel, "#workspace-menu-open");
  await activate(panel, workspaceTrigger);
  const openWorkspace = workspaceMenu.getByRole("button", { name: "Open Workspace ↗" });
  await query.fill("Keep this draft");
  await panel.evaluate(() => {
    const createTab = chrome.tabs.create;
    chrome.tabs.create = async () => {
      chrome.tabs.create = createTab;
      throw new Error("Browser refused the Workspace tab");
    };
  });
  await activate(panel, openWorkspace, "Space");
  const openStatus = workspaceMenu.getByRole("status");
  await openStatus.filter({ hasText: "Browser refused the Workspace tab" }).waitFor();
  assert.equal(await query.inputValue(), "Keep this draft");
  await focused(panel, "#open-document-workspace");
  await panel.keyboard.press("Space");
  await workspaceMenu.waitFor({ state: "hidden" });
  await focused(panel, "#workspace-menu-open");
  await panel.waitForFunction(() => fixture.actions.includes(location.origin + "/document-workspace.html"));
  const savedViews = () => panel.evaluate(async () => Object.fromEntries(
    Object.entries(await chrome.storage.local.get(null)).filter(([key]) => key.startsWith("document-view:")),
  ));
  const saved = await savedViews();
  await activate(panel, workspaceTrigger);
  await query.fill(" AURORA ");
  await query.press("Enter");
  await panel.waitForFunction(() => fixture.actions.filter((url) => url.includes("document-workspace.html#")).length === 3);
  assert.equal(await panel.evaluate(() => fixture.actions.at(-1)), firstURL);
  assert.deepEqual(await savedViews(), saved);

  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  const firstContinuation = Promise.withResolvers();
  const latePreview = Promise.withResolvers();
  const requests = [];
  await page.exposeFunction("fixtureNativeRequest", async (request) => {
    requests.push(request);
    const envelope = { request_id: request.request_id, protocol_version: request.protocol_version };
    if (request.type === "get_knowledge_search") {
      return { ...envelope, type: "knowledge_search_status", revision: "missing", url: null };
    }
    if (request.type === "list_workspace_shortlist") {
      assert.ok(request.view_id);
      return { ...envelope, type: "workspace_shortlist", items: [] };
    }
    if (request.type === "read_workspace_document") {
      if (request.id === 0) await latePreview.promise;
      return {
        ...envelope, type: "workspace_document", body: "# Saved text\n\n<b>Literal markup</b>",
        source_url: request.id === 1 ? "https://docs.example.test/source" : null, truncated: false,
      };
    }
    assert.equal(request.type, "search_document_workspace");
    const batch = {
      ...envelope, type: "document_workspace_batch", checked: 2, skipped: 0, limited: false,
      knowledge_unavailable: false, summaries_unavailable: false,
    };
    if (request.query === "Delta") {
      return { ...batch, scan_id: SECOND, items: [hit(0, "knowledge", "Delta note")], complete: true };
    }
    assert.equal(request.query, "Aurora");
    if (request.scan_id === null) {
      return { ...batch, scan_id: FIRST, items: [hit(0, "knowledge", "Aurora note")], complete: false };
    }
    assert.equal(request.scan_id, FIRST);
    await firstContinuation.promise;
    return { ...batch, scan_id: FIRST, items: [hit(1, "summary", "Aurora summary")], complete: true };
  });
  // Install the page-specific bridge and seed the exact storage written by
  // the sidebar before any product code runs on this page or a reload.
  await page.addInitScript({
    content: "(" + installChrome.toString() + ")(" + JSON.stringify({ ...setup, pageName: "workspace", bridge: true }) +
      "); void chrome.storage.local.set(" + JSON.stringify(saved) + ");",
  });
  await page.goto(firstURL);
  const select = page.getByLabel("Saved View");
  await page.getByRole("button", { name: /Aurora note/ }).waitFor();
  assert.match(await page.locator("#workspace-status").textContent(), /Searching/);
  assert.equal(await page.getByRole("button", { name: /Aurora summary/ }).count(), 0);
  await page.getByRole("button", { name: /Aurora note/ }).click();
  firstContinuation.resolve();
  await page.getByRole("button", { name: /Aurora summary/ }).click();
  await page.locator("#preview-document").getByText("<b>Literal markup</b>").waitFor();
  latePreview.resolve();
  assert.equal(await page.getByRole("link", { name: "Open source" }).getAttribute("href"), "https://docs.example.test/source");
  assert.equal(await page.locator("#preview-document b").count(), 0);
  assert.ok(requests.some((request) => request.type === "search_document_workspace" && request.scan_id === FIRST));
  await audit(t, page, "document-workspace/dark");

  await select.selectOption({ label: "Delta" });
  await page.getByRole("button", { name: /Delta note/ }).waitFor();
  assert.equal(await page.getByRole("button", { name: /Aurora note/ }).count(), 0);
  await page.reload();
  await page.getByRole("button", { name: /Delta note/ }).waitFor();
  await page.locator("[data-theme-toggle]").click();
  await audit(t, page, "document-workspace/light");
});

test("a slow Workspace launch leaves a new draft focused and a short panel shows the full error", async (t) => {
  const panel = await browserFixture(t, "panel", "configured", { viewport: { width: 280, height: 260 } });
  if (!panel) return;
  const trigger = panel.getByRole("button", { name: "Document Workspace", exact: true });
  const workspaceMenu = panel.getByRole("region", { name: "Document Workspace" });
  const query = workspaceMenu.getByRole("textbox", { name: "New View search phrase" });
  const openWorkspace = workspaceMenu.getByRole("button", { name: "Open Workspace ↗" });
  await activate(panel, trigger);
  await panel.evaluate(() => {
    const createTab = chrome.tabs.create;
    chrome.tabs.create = (properties) => new Promise((resolve) => {
      chrome.tabs.create = createTab;
      fixture.finishWorkspaceLaunch = () => resolve(createTab(properties));
    });
  });
  await openWorkspace.click();
  await panel.waitForFunction(() => typeof fixture.finishWorkspaceLaunch === "function");
  await query.fill("A new draft");
  await panel.evaluate(async () => {
    fixture.finishWorkspaceLaunch();
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await workspaceMenu.isVisible(), true, "a completed launch must leave the changed draft open");
  assert.equal(await query.inputValue(), "A new draft");
  await focused(panel, "#document-view-query");

  await panel.evaluate(() => {
    chrome.tabs.create = async () => {
      throw new Error("The browser refused to open the Workspace tab. ".repeat(20) + "End of details.");
    };
  });
  await openWorkspace.click();
  await workspaceMenu.getByRole("status").filter({ hasText: "End of details." }).waitFor();
  const geometry = await workspaceMenu.evaluate((menu) => {
    menu.scrollTop = menu.scrollHeight;
    return {
      bottom: menu.getBoundingClientRect().bottom,
      errorBottom: menu.querySelector('[role="status"]').getBoundingClientRect().bottom,
      viewport: innerHeight,
      scrolled: menu.scrollTop,
    };
  });
  assert.ok(geometry.bottom <= geometry.viewport, JSON.stringify(geometry));
  assert.ok(geometry.scrolled > 0 && geometry.errorBottom <= geometry.bottom, "the end of the error can scroll into view");
});

test("Settings connects a URL and Workspace uses it independently of saved summaries", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 }, serviceWorkers: "block" });
  await routeFixturePages(t, context);
  const settings = await context.newPage();
  const fixtureConfig = { state: "configured", runs: [], pageUrl: PAGE_URL };
  const url = "https://knowledge.example.test/search";
  await settings.addInitScript(installChrome, { ...fixtureConfig, pageName: "options" });
  await settings.goto(ORIGIN + "/options.html#knowledge-base-search");
  const region = settings.getByRole("region", { name: "Knowledge base search" });
  await region.locator("#knowledge-search-url:enabled").waitFor();
  await focused(settings, "#knowledge-base-search");
  assert.equal(await settings.locator('#settings-link-folders[aria-current="page"]').count(), 1);
  assert.equal(await settings.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
  await settings.keyboard.press("Tab");
  await focused(settings, "#knowledge-search-url");
  await settings.evaluate(() => { fixture.knowledgeSearchPostRequired = true; });
  await region.getByLabel("Search API URL").fill(url);
  await region.getByRole("button", { name: "Test and connect" }).click();
  await region.getByText(/This endpoint documents a POST search/).waitFor();
  await region.getByRole("checkbox", { name: "Allow POST search" }).check();
  await region.getByRole("button", { name: "Test and connect" }).click();
  await region.getByText("Connected. Test match “Fixture reference”.").waitFor();
  const provider = await settings.evaluate(() => fixture.knowledgeSearch);
  assert.equal(provider.url, url);
  assert.deepEqual(await settings.evaluate(() => fixture.requests.filter((r) => r.type === "set_knowledge_search")
    .map((request) => [request.expected_revision, request.allow_post ?? false])), [["missing", false], ["missing", true]]);

  const workspace = await context.newPage();
  const slowProvider = Promise.withResolvers();
  let unsupportedRequests = 0;
  let providerRequests = 0;
  await workspace.exposeFunction("fixtureNativeRequest", async (request) => {
    const envelope = { request_id: request.request_id, protocol_version: request.protocol_version };
    if (request.type === "get_knowledge_search") return { ...provider, ...envelope };
    if (request.type === "list_workspace_shortlist") {
      assert.equal(request.view_id, FIRST);
      return { ...envelope, type: "workspace_shortlist", items: [] };
    }
    if (request.type === "search_knowledge_base") {
      assert.equal(request.expected_revision, provider.revision);
      assert.equal(request.query, "Aurora");
      if (request.include_document_ids === true) {
        unsupportedRequests++;
        return { ...envelope, type: "error", code: "invalid_request", message: "invalid or unsupported request JSON" };
      }
      providerRequests++;
      if (providerRequests === 2) return { ...envelope, type: "error", code: "service_unavailable", message: "Provider offline." };
      await slowProvider.promise;
      return { ...envelope, type: "knowledge_search_results", limited: false, items: [
        { title: "External result", snippet: "<b>Inert excerpt</b>", url: "https://docs.example.test/reference" },
      ] };
    }
    assert.equal(request.type, "search_document_workspace");
    assert.equal(request.summaries_only, true);
    return { ...envelope, type: "document_workspace_batch", scan_id: FIRST, checked: 1, skipped: 0,
      limited: false, complete: true, knowledge_unavailable: false, summaries_unavailable: false,
      items: [hit(0, "summary", "Independent summary")] };
  });
  const view = { [`document-view:${FIRST}`]: "Aurora" };
  await workspace.addInitScript({ content: `(${installChrome.toString()})(${JSON.stringify({ ...fixtureConfig, pageName: "workspace", bridge: true })});
    void chrome.storage.local.set(${JSON.stringify(view)});` });
  await workspace.goto(ORIGIN + "/document-workspace.html#" + FIRST);
  await workspace.getByRole("button", { name: /Independent summary/ }).waitFor();
  assert.equal(await workspace.getByRole("button", { name: /External result/ }).count(), 0);
  slowProvider.resolve();
  await workspace.getByRole("button", { name: /External result/ }).click();
  await workspace.locator("#preview-document").getByText("<b>Inert excerpt</b>").waitFor();
  assert.equal(await workspace.locator("#preview-document b").count(), 0);
  assert.equal(await workspace.getByRole("link", { name: "Open source" }).getAttribute("href"), "https://docs.example.test/reference");
  assert.equal(await workspace.getByRole("link", { name: "Search settings" }).getAttribute("href"), "options.html#knowledge-base-search");
  await workspace.getByRole("button", { name: "Refresh" }).click();
  await workspace.getByText(/Knowledge-base search failed.*Provider offline/).waitFor();
  await workspace.getByRole("button", { name: /Independent summary/ }).waitFor();
  assert.equal(providerRequests, 2);
  assert.equal(unsupportedRequests, 2);

  await region.getByRole("button", { name: "Use local folder" }).click();
  await region.getByText("Search uses the local knowledge base by default.").waitFor();
  assert.equal(await settings.evaluate(() => fixture.knowledgeSearch.url), null);
});

test("Workspace shows captured pages and KB site summaries together in Browse and search", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const captured = { ...hit(0, "capture", "Relay gate captured page"), path: "fixture.page/records/relay.md" };
  const kb = { ...hit(1, "knowledge", "Relay gate KB site summary"), path: "summaries/relay.summary.md" };
  const sourceUrl = "https://records.example.test/relay";
  const host = shortlistHost({
    provider: true,
    intercept(request) {
      if (request.type === "search_document_workspace") {
        assert.equal(request.include_captures, true);
        assert.equal(request.summaries_only, request.browse ? undefined : true);
        return { ...viewBatch(request.query, request.browse ? [captured, kb] : [captured]), captures_unavailable: false };
      }
      if (request.type === "read_workspace_document") {
        if (request.id === captured.id) assert.equal(request.shortlist_profile_key, undefined);
        return { type: "workspace_document", body: request.id === captured.id ? "# Captured timeline" : "# KB summary text",
          source_url: sourceUrl, truncated: false };
      }
      if (request.type === "search_knowledge_base") {
        assert.equal(request.query, GATE_VIEW);
        return { type: "knowledge_search_results", limited: false,
          items: [{ title: kb.title, url: sourceUrl, snippet: "KB search excerpt" }] };
      }
    },
  });
  const { page, calls } = await shortlistPage(t, context, host, "", { seed: true });
  const captureRow = page.getByRole("region", { name: "Captured pages" }).getByRole("button", { name: /Relay gate captured page/ });
  const kbRow = page.getByRole("region", { name: "Knowledge base" }).getByRole("button", { name: /Relay gate KB site summary/ });
  await captureRow.waitFor();
  await kbRow.waitFor();
  assert.deepEqual(viewRequestTypes(calls), ["search_document_workspace"]);
  await activate(page, captureRow, "Space");
  await page.locator("#preview-document").getByText("Captured timeline").waitFor();
  assert.equal(await page.getByRole("link", { name: "Open source" }).getAttribute("href"), sourceUrl);
  assert.equal(await page.getByRole("button", { name: "Keep", exact: true }).isVisible(), false);
  assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).isVisible(), false);
  await kbRow.click();
  await page.locator("#preview-document").getByText("KB summary text").waitFor();
  const filter = page.getByRole("searchbox", { name: "Filter loaded results" });
  await filter.fill("captured page");
  await kbRow.waitFor({ state: "hidden" });
  assert.equal(await captureRow.isVisible(), true);
  await page.getByLabel("Saved View").selectOption(FIRST);
  await captureRow.waitFor();
  await kbRow.click();
  await page.locator("#preview-document").getByText("KB search excerpt").waitFor();
  assert.equal(calls.filter(({ request }) => request.type === "search_knowledge_base").length, 1);
  await audit(t, page, "document-workspace/capture-and-kb");
});

test("Workspace opens the selected API document on its search connection", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const delayed = holdReply();
  t.after(() => {
    delayed.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const ordinaryHost = shortlistHost();
  const document = {
    type: "workspace_document", body: "## Full report\n\n**Three stations passed.**\n\n![Hidden](https://example.test/pixel.png)",
    source_url: null, truncated: false,
  };
  const source = "https://records.example.test/report";
  let reads = 0;
  const host = {
    request(request, port, proofs) {
      if (request.type === "get_knowledge_search") return { ...PROVIDER, url: "http://127.0.0.1:3000/search" };
      if (request.type === "search_knowledge_base") {
        assert.equal(request.include_document_ids, true);
        return { type: "knowledge_search_results", limited: false, scan_id: SECOND, items: [
          { id: 0, title: "Field report", snippet: "Short API excerpt.", url: source },
          { id: 1, title: "Missing report", snippet: "Retain this <b>excerpt</b>.", url: null },
        ] };
      }
      if (request.type === "read_workspace_document") {
        assert.equal(request.scan_id, SECOND);
        assert.equal(request.shortlist_profile_key, undefined);
        if (request.id === 1) {
          return { type: "error", code: "service_unavailable", message: "The Markdown file is unavailable." };
        }
        assert.equal(request.id, 0);
        return reads++ === 0 ? delayed.hold(request, document) : document;
      }
      if (request.type === "search_document_workspace") assert.equal(request.summaries_only, true);
      return ordinaryHost.request(request, port, proofs);
    },
  };
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  const report = page.getByRole("button", { name: /Field report/ });
  const preview = page.locator("#preview-document");
  await report.waitFor();
  assert.equal(calls.filter(({ request }) => request.type === "read_workspace_document").length, 0);
  await report.click();
  await delayed.observed;
  await page.getByText("Loading document…").waitFor();
  await page.getByRole("button", { name: /Missing report/ }).click();
  await page.getByText("Full document unavailable. Showing the search excerpt.").waitFor();
  delayed.release();
  await waitForReply(page, "read_workspace_document", 2);
  await preview.getByText("Retain this <b>excerpt</b>.").waitFor();
  assert.equal(await preview.getByRole("heading", { name: "Full report" }).count(), 0);
  assert.equal(await preview.locator("b").count(), 0);

  await report.click();
  await preview.getByRole("heading", { name: "Full report" }).waitFor();
  assert.equal(await preview.locator("strong").textContent(), "Three stations passed.");
  assert.equal(await preview.locator("img").count(), 0);
  assert.equal(await page.getByRole("link", { name: "Open source" }).getAttribute("href"), source);
  assert.equal(await page.getByRole("button", { name: "Keep", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).count(), 0);
  const providerPort = calls.find(({ request }) => request.type === "search_knowledge_base").port;
  assert.notEqual(calls.find(({ request }) => request.type === "search_document_workspace").port, providerPort);
  assert.deepEqual(calls.filter(({ request }) => request.type === "read_workspace_document")
    .map(({ request, port }) => [request.id, port]), [[0, providerPort], [1, providerPort], [0, providerPort]]);
});

test("Shortlist keeps two sources from different Views and reopens them after tab closure", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const host = shortlistHost();
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  await viewRow(page, NOTE).click();
  await readFact(page, NOTE);
  const keep = page.getByRole("button", { name: "Keep", exact: true });
  await keep.click();
  await waitForReply(page, "keep_workspace_document");

  await page.getByLabel("Saved View").selectOption({ label: WITNESS_VIEW });
  await viewRow(page, SUMMARY).waitFor();
  await viewRow(page, NOTE).click();
  await readFact(page, NOTE);
  await keep.click();
  await waitForReply(page, "keep_workspace_document", 2);
  await viewRow(page, SUMMARY).click();
  await readFact(page, SUMMARY);
  await keep.click();
  await waitForReply(page, "keep_workspace_document", 3);
  const keeps = calls.filter(({ request }) => request.type === "keep_workspace_document");
  assert.deepEqual(keeps.map(({ response }) => response.id), [NOTE.id, NOTE.id, SUMMARY.id]);
  const profile = keeps[0].request.profile_key;
  assert.deepEqual(keeps.map(({ request }) => request.profile_key), [profile, profile, profile]);
  const reads = calls.filter(({ request }) => request.type === "read_workspace_document");
  assert.deepEqual(reads.map(({ request }) => [request.scan_id, request.id]), [[FIRST, 0], [SECOND, 1], [SECOND, 0]]);
  const expectedSearch = ["get_knowledge_search", "search_document_workspace", "get_knowledge_search", "search_document_workspace"];
  assert.deepEqual(viewRequestTypes(calls), expectedSearch);

  await shortlistOpener(page).click();
  await shortlistOpen(page, NOTE).waitFor();
  assert.equal(await shortlistOpen(page, NOTE).count(), 1);
  await shortlistOpen(page, SUMMARY).waitFor();
  for (const item of [NOTE, SUMMARY]) {
    await shortlistOpen(page, item).click();
    await readFact(page, item);
    assert.equal(await keep.count(), 0);
    await backToShortlist(page).click();
  }
  assert.deepEqual(viewRequestTypes(calls), expectedSearch);
  await backToView(page).click();
  await viewRow(page, SUMMARY).waitFor();
  assert.equal(await page.getByLabel("Saved View").inputValue(), SECOND);
  assert.deepEqual(viewRequestTypes(calls), expectedSearch);
  await page.close();
  assert.equal(page.isClosed(), true);

  const reopened = await shortlistPage(t, context, host, "shortlist", { blockViewReads: true });
  for (const item of [NOTE, SUMMARY]) {
    await shortlistOpen(reopened.page, item).click();
    await readFact(reopened.page, item);
    await backToShortlist(reopened.page).click();
  }
  assert.deepEqual(reopened.calls.filter(({ request }) => request.type === "open_workspace_shortlist_item")
    .map(({ request }) => [request.profile_key, request.id]), [[profile, NOTE.id], [profile, SUMMARY.id]]);
  assert.equal(reopened.calls.find(({ request }) => request.type === "list_workspace_shortlist").request.profile_key, profile);
  assert.ok(reopened.calls.every(({ request }) =>
    ["list_workspace_shortlist", "open_workspace_shortlist_item"].includes(request.type)));
  assert.equal(await reopened.page.evaluate(() => fixture.viewReads), 0);
  assert.deepEqual(await reopened.page.evaluate(() => [...new Set(fixture.accessLevels)]), ["TRUSTED_CONTEXTS"]);
  await audit(t, reopened.page, "document-workspace/shortlist/dark");
  await reopened.page.locator("[data-theme-toggle]").click();
  await audit(t, reopened.page, "document-workspace/shortlist/light");

  const otherContext = await shortlistContext(t, browser);
  const other = await shortlistPage(t, otherContext, host, "shortlist", { blockViewReads: true });
  await waitForReply(other.page, "list_workspace_shortlist");
  assert.notEqual(other.calls[0].request.profile_key, profile);
  assert.deepEqual(other.calls[0].response.items, []);
  assert.equal(await shortlistOpen(other.page, NOTE).count(), 0);
  assert.equal(await shortlistOpen(other.page, SUMMARY).count(), 0);
  assert.equal(await other.page.evaluate(() => fixture.viewReads), 0);
});

test("Shortlist cold opening redacts changed and missing entries and supports keyboard removal", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser, 480);
  let apiActive = true;
  const host = shortlistHost({
    seed: [AGENDA, ARCHIVE, SUMMARY], provider: true,
    intercept(request) {
      if (request.type === "get_knowledge_search" && !apiActive) {
        return { type: "knowledge_search_status", revision: "missing", url: null };
      }
    },
  });
  const { page, calls } = await shortlistPage(t, context, host, "shortlist", { seed: true, blockViewReads: true });
  await shortlistOpen(page, SUMMARY).waitFor();
  await focusOn(shortlistHeading(page));
  await activate(page, shortlistOpen(page, AGENDA));
  await readFact(page, AGENDA);
  await focusOn(page.locator("#preview-heading"));
  await activate(page, backToShortlist(page));
  await focusOn(shortlistOpen(page, AGENDA));

  for (const [item, state, label] of [[AGENDA, "changed", "Document changed"], [ARCHIVE, "unavailable", "Unavailable document"]]) {
    host.states.set(item.id, state);
    await activate(page, shortlistOpen(page, item));
    await page.getByText(label, { exact: true }).first().waitFor();
    const staleTitle = await page.evaluate((title) => {
      return document.body.textContent.includes(title) || [...document.querySelectorAll("[aria-label], [title]")]
        .some((node) => [node.getAttribute("aria-label"), node.getAttribute("title")].some((value) => value?.includes(title)));
    }, item.title);
    assert.equal(staleTitle, false);
    assert.equal(await page.locator("#preview-document").textContent(), "");
    assert.equal(await page.locator("#preview-source").getAttribute("href"), null);
  }
  const remove = (name) => page.getByRole("listitem").filter({ hasText: name }).getByRole("button", { name: /^Remove/ });
  await activate(page, remove("Unavailable document"), "Space");
  await focusOn(shortlistOpen(page, SUMMARY));
  await activate(page, remove(SUMMARY.title));
  await focusOn(remove("Document changed"));
  await page.keyboard.press("Enter");
  await focusOn(shortlistHeading(page));
  assert.deepEqual(calls.filter(({ request }) => request.type === "remove_workspace_shortlist_item")
    .map(({ request }) => request.id), [ARCHIVE.id, SUMMARY.id, AGENDA.id]);
  assert.ok(calls.every(({ request }) => [
    "list_workspace_shortlist", "open_workspace_shortlist_item", "remove_workspace_shortlist_item",
  ].includes(request.type)));
  assert.equal(await page.evaluate(() => fixture.viewReads), 0);

  // Back from a direct URL opens Browse. The View can still read the summary
  // independently of its deleted Shortlist reference.
  apiActive = false;
  await page.evaluate(() => { fixture.blockViewReads = false; });
  await page.getByRole("button", { name: "Back to Views", exact: true }).click();
  await page.getByRole("heading", { name: "Browse", exact: true }).waitFor();
  await focusOn(shortlistOpener(page));
  assert.equal(await page.getByLabel("Saved View").inputValue(), "");
  await page.getByLabel("Saved View").selectOption({ label: WITNESS_VIEW });
  await viewRow(page, SUMMARY).click();
  await readFact(page, SUMMARY);
});

test("Shortlist parks an active View and discards late readers across panes", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const viewRead = holdReply();
  const shortlistRead = holdReply();
  const continuation = holdReply();
  const provider = holdReply();
  const heldReplies = [viewRead, shortlistRead, continuation, provider];
  t.after(() => {
    for (const reply of heldReplies) reply.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const host = shortlistHost({
    seed: [SUMMARY, AGENDA], provider: true,
    intercept(request) {
      if (request.type === "search_knowledge_base") {
        assert.equal(request.expected_revision, PROVIDER.revision);
        assert.equal(request.query, WITNESS_VIEW);
        return provider.hold(request, { type: "knowledge_search_results", limited: false, items: [
          { title: "Provider witness match", snippet: "A search excerpt.", url: "https://records.example.test/witness" },
        ] });
      }
      if (request.type === "search_document_workspace") {
        assert.equal(request.summaries_only, true);
        assert.equal(request.query, WITNESS_VIEW);
        if (request.scan_id === null) return viewBatch(request.query, [hit(0, "summary", SUMMARY.title)], false);
        assert.equal(request.scan_id, SECOND);
        return continuation.hold(request, { ...viewBatch(request.query, [hit(1, "summary", AGENDA.title)]), checked: 2 });
      }
      if (request.type === "read_workspace_document") {
        return viewRead.hold(request, { type: "workspace_document", body: "Late View evidence.", source_url: null, truncated: false });
      }
      if (request.type === "open_workspace_shortlist_item" && request.id === SUMMARY.id) {
        return shortlistRead.hold(request, {
          type: "workspace_shortlist_document", entry: { id: SUMMARY.id, state: "ready", title: SUMMARY.title, kind: SUMMARY.kind },
          body: "Late Shortlist evidence.", source_url: SUMMARY.source_url, truncated: false,
        });
      }
    },
  });
  const { page, calls } = await shortlistPage(t, context, host, SECOND, { seed: true });
  await viewRow(page, SUMMARY).click();
  await Promise.all([viewRead.observed, continuation.observed, provider.observed]);
  await shortlistOpener(page).click();
  await shortlistOpen(page, SUMMARY).click();
  await shortlistRead.observed;
  await backToShortlist(page).click();
  await shortlistOpen(page, AGENDA).click();
  await readFact(page, AGENDA);
  for (const reply of heldReplies) reply.release();
  await Promise.all([
    waitForReply(page, "read_workspace_document"),
    waitForReply(page, "open_workspace_shortlist_item", 2),
    waitForReply(page, "search_document_workspace", 2),
    waitForReply(page, "search_knowledge_base"),
  ]);
  await readFact(page, AGENDA);
  assert.equal(await page.locator("#preview-heading").textContent(), AGENDA.title);
  assert.doesNotMatch(await page.locator("#preview-document").textContent(), /Late (View|Shortlist) evidence/);
  assert.equal(await page.getByRole("button", { name: /Provider witness match/ }).count(), 0);
  await backToShortlist(page).click();
  await backToView(page).click();
  await viewRow(page, AGENDA).waitFor();
  await page.getByRole("button", { name: /Provider witness match/ }).waitFor();
  assert.equal(await page.locator("#preview-document").isVisible(), false);
  assert.deepEqual(viewRequestTypes(calls).sort(), [
    "get_knowledge_search", "search_document_workspace", "search_document_workspace", "search_knowledge_base",
  ]);
  assert.deepEqual(calls.filter(({ request }) => request.type === "search_document_workspace")
    .map(({ request }) => request.scan_id), [null, SECOND]);
});

test("Shortlist refreshes the focused tab when another tab finishes Keep or Remove", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const keepReply = holdReply();
  const removeReply = holdReply();
  t.after(() => {
    keepReply.release();
    removeReply.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const shared = shortlistHost({ seed: [SUMMARY] });
  const host = {
    async request(request, port, proofs) {
      // The shared host applies each write only after the other tab has
      // rendered its first snapshot of the preceding state.
      if (request.type === "keep_workspace_document") await keepReply.hold(request);
      if (request.type === "remove_workspace_shortlist_item") await removeReply.hold(request);
      return shared.request(request, port, proofs);
    },
  };
  const writer = await shortlistPage(t, context, host, FIRST, { seed: true });
  await viewRow(writer.page, NOTE).click();
  await writer.page.getByRole("button", { name: "Keep", exact: true }).click();
  const keep = await keepReply.observed;

  const observer = await shortlistPage(t, context, host, "shortlist", { blockViewReads: true });
  await observer.page.bringToFront();
  await shortlistOpen(observer.page, SUMMARY).waitFor();
  assert.equal(await observer.page.evaluate(() => document.hasFocus()), true);
  assert.equal(await shortlistOpen(observer.page, NOTE).count(), 0);
  assert.equal(observer.calls.length, 1);
  assert.equal(observer.calls[0].request.profile_key, keep.profile_key);
  keepReply.release();
  await waitForReply(writer.page, "keep_workspace_document");
  await shortlistOpen(observer.page, NOTE).waitFor();
  assert.deepEqual(observer.calls.map(({ request }) => request.type),
    ["list_workspace_shortlist", "list_workspace_shortlist"]);

  await observer.page.getByRole("button", { name: "Remove " + NOTE.title, exact: true }).click();
  const removal = await removeReply.observed;
  assert.equal(removal.id, NOTE.id);
  await writer.page.bringToFront();
  await shortlistOpener(writer.page).click();
  await shortlistOpen(writer.page, NOTE).waitFor();
  removeReply.release();
  await waitForReply(observer.page, "remove_workspace_shortlist_item");
  await shortlistOpen(writer.page, NOTE).waitFor({ state: "hidden" });
  await shortlistOpen(writer.page, SUMMARY).waitFor();
  assert.equal(await shortlistOpen(writer.page, NOTE).count(), 0);
  assert.equal(writer.calls.filter(({ request }) => request.type === "list_workspace_shortlist" &&
    request.view_id === undefined).length, 2);
  assert.deepEqual(viewRequestTypes(writer.calls), ["get_knowledge_search", "search_document_workspace"]);
  assert.deepEqual(viewRequestTypes(observer.calls), []);
  assert.equal(await observer.page.evaluate(() => fixture.viewReads), 0);
});

test("Shortlist falls back to a normal preview when the host rejects the optional proof request", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const host = shortlistHost({
    intercept(request) {
      if (request.type !== "read_workspace_document") return;
      if ("shortlist_profile_key" in request) {
        return { type: "error", code: "invalid_request", message: "invalid or unsupported request JSON" };
      }
      return { type: "workspace_document", body: NOTE.body, source_url: null, truncated: false };
    },
  });
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  await viewRow(page, NOTE).click();
  await readFact(page, NOTE);
  const reads = calls.filter(({ request }) => request.type === "read_workspace_document").map(({ request }) => request);
  assert.equal(reads.length, 2);
  assert.match(reads[0].shortlist_profile_key, /^[0-9a-f]{64}$/);
  assert.equal("shortlist_profile_key" in reads[1], false);
  assert.deepEqual(reads.map(({ scan_id, id }) => [scan_id, id]), [[FIRST, 0], [FIRST, 0]]);
  assert.equal(await page.getByRole("button", { name: "Keep", exact: true }).count(), 0);
});

test("Workspace saves a one-off search and maintains the View and its checked pins", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const phrase = "assembly briefing";
  const revisedPhrase = "assembly follow-up";
  const firstLabel = "Assembly evidence";
  const revisedLabel = "Assembly decisions";
  const readHost = shortlistHost({
    seed: [SUMMARY],
    intercept(request) {
      if (request.type !== "search_document_workspace") return;
      if (request.query === phrase) {
        return viewBatch(GATE_VIEW, [{ ...hit(0, "knowledge", NOTE.title), document_key: NOTE_KEY }]);
      }
      if (request.query === revisedPhrase) return viewBatch(WITNESS_VIEW, [hit(0, "summary", SUMMARY.title)]);
    },
  });
  const host = {
    async request(request, port, proofs) {
      const reply = await readHost.request(request, port, proofs);
      return request.type === "read_workspace_document" && request.scan_id === FIRST && reply.type === "workspace_document"
        ? { ...reply, editable: true } : reply;
    },
  };
  const { page, calls } = await shortlistPage(t, context, host, "", { seed: true });
  const query = page.getByRole("searchbox", { name: "Search phrase" });
  const chooser = page.getByLabel("Saved View");
  const viewDialog = page.locator("#workspace-view-dialog");
  const viewLabel = viewDialog.getByLabel("View label (optional)");
  const viewPhrase = viewDialog.getByLabel("View search phrase");
  const sort = page.getByLabel("Sort", { exact: true });
  const manage = page.getByRole("button", { name: "Manage View", exact: true });
  const saveChanges = viewDialog.getByRole("button", { name: "Save changes", exact: true });
  const pin = page.getByRole("button", { name: "Pin to View", exact: true });
  const pinnedNote = page.locator("#workspace-pin-list").getByRole("button", { name: "Open " + NOTE.title, exact: true });
  const ordinaryNote = page.locator("#knowledge-list").getByRole("button", { name: new RegExp(NOTE.title) });
  const searches = () => calls.filter(({ request }) => request.type === "search_document_workspace")
    .map(({ request }) => [request.query, request.browse ?? false]);
  const viewKeys = () => page.evaluate(async () =>
    Object.keys(await chrome.storage.local.get(null)).filter((key) => key.startsWith("document-view:")).sort());

  await page.getByRole("heading", { name: "Browse", exact: true }).waitFor();
  await viewRow(page, SUMMARY).waitFor();
  assert.deepEqual(viewRequestTypes(calls), ["search_document_workspace"]);
  assert.deepEqual(searches(), [["", true]]);
  const previousViews = await viewKeys();

  await query.fill(phrase);
  await query.press("Enter");
  await ordinaryNote.waitFor();
  assert.equal(await chooser.inputValue(), "search");
  assert.deepEqual(await viewKeys(), previousViews);
  assert.equal(new URL(page.url()).hash, "");
  await page.getByRole("button", { name: "Save as View", exact: true }).click();
  assert.equal(await viewPhrase.inputValue(), phrase);
  await viewLabel.fill(firstLabel);
  await viewDialog.getByRole("button", { name: "Save View", exact: true }).click();
  await page.getByRole("heading", { name: firstLabel, exact: true }).waitFor();
  await ordinaryNote.waitFor();
  const viewURL = page.url();
  const viewId = new URL(viewURL).hash.slice(1);
  assert.match(viewId, /^[a-f0-9-]{36}$/u);
  assert.equal(await chooser.inputValue(), viewId);
  assert.deepEqual(await viewKeys(), [...previousViews, "document-view:" + viewId].sort());

  await sort.selectOption("title-desc");
  await ordinaryNote.click();
  await readFact(page, NOTE);
  await pin.click();
  await pinnedNote.waitFor();
  await ordinaryNote.waitFor({ state: "hidden" });
  assert.equal(await pinnedNote.count(), 1);
  assert.equal(await pin.isVisible(), false);
  const kept = calls.find(({ request }) => request.type === "keep_workspace_document");
  const preview = calls.findLast(({ request }) => request.type === "read_workspace_document");
  assert.equal(kept.request.view_id, viewId);
  assert.equal(kept.request.keep_token, preview.response.pin_token);
  assert.equal(kept.port, preview.port);
  const beforePinOpen = calls.length;
  await pinnedNote.click();
  await readFact(page, NOTE);
  await editButton(page).waitFor();
  const opening = calls.slice(beforePinOpen);
  const checked = opening.find(({ request }) => request.type === "read_workspace_document");
  assert.ok(opening.some(({ request }) => request.type === "open_workspace_shortlist_item"));
  assert.deepEqual([checked.request.scan_id, checked.request.id, checked.port], [FIRST, 0, preview.port]);

  const beforeRename = searches();
  await manage.click();
  await viewLabel.fill(revisedLabel);
  await saveChanges.click();
  await page.getByRole("heading", { name: revisedLabel, exact: true }).waitFor();
  await readFact(page, NOTE);
  assert.equal(page.url(), viewURL);
  assert.deepEqual(searches(), beforeRename);
  assert.equal(await sort.inputValue(), "title-desc");

  await manage.click();
  await viewPhrase.fill(" WITNESS REVIEW ");
  await saveChanges.click();
  await viewDialog.getByRole("button", { name: "Open existing View" }).waitFor();
  assert.equal(page.url(), viewURL);
  assert.deepEqual(searches(), beforeRename);
  await viewPhrase.fill(revisedPhrase);
  await saveChanges.click();
  await viewRow(page, SUMMARY).waitFor();
  await pinnedNote.waitFor();
  assert.equal(page.url(), viewURL);
  assert.equal(await sort.inputValue(), "title-desc");
  assert.deepEqual(searches(), [...beforeRename, [revisedPhrase, false]]);

  await chooser.selectOption(SECOND);
  await page.getByRole("heading", { name: WITNESS_VIEW, exact: true }).waitFor();
  await page.getByText("Pin a document from its preview to find it here.").waitFor();
  assert.equal(await sort.inputValue(), "source");
  assert.equal(await pinnedNote.count(), 0, "pins belong to one View");
  await chooser.selectOption(viewId);
  await pinnedNote.click();
  await readFact(page, NOTE);
  assert.equal(calls.findLast(({ request }) => request.type === "open_workspace_shortlist_item").request.view_id, viewId);
  assert.equal(await page.getByRole("button", { name: "Edit", exact: true }).isVisible(), false);
  const opensBeforeRefresh = calls.filter(({ request }) => request.type === "open_workspace_shortlist_item").length;
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await waitForReply(page, "open_workspace_shortlist_item", opensBeforeRefresh + 1);
  await readFact(page, NOTE);
  assert.equal(await sort.inputValue(), "title-desc");

  await manage.click();
  await viewDialog.getByRole("button", { name: "Delete View…" }).click();
  await viewDialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await viewDialog.waitFor({ state: "hidden" });
  assert.equal(page.url(), viewURL);
  assert.equal(calls.some(({ request }) => request.type === "clear_workspace_view_pins"), false);
  await manage.click();
  await viewDialog.getByRole("button", { name: "Delete View…" }).click();
  await viewDialog.getByRole("button", { name: "Delete View", exact: true }).click();
  await page.getByText("View deleted.", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "Browse", exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.deepEqual(await viewKeys(), previousViews);
  assert.deepEqual(calls.filter(({ request }) => request.type === "clear_workspace_view_pins")
    .map(({ request }) => request.view_id), [viewId]);
  await shortlistOpener(page).click();
  await shortlistOpen(page, SUMMARY).waitFor();
  assert.equal(await shortlistOpen(page, NOTE).count(), 0);

  await page.goto(viewURL);
  await page.getByText(/That View isn’t available/).waitFor();
  await viewRow(page, SUMMARY).waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.deepEqual(searches().slice(-1), [["", true]]);
});

test("Workspace filters delayed batches and sorts loaded results without more provider calls", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const continuation = holdReply();
  const provider = holdReply();
  t.after(() => {
    continuation.release();
    provider.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const host = shortlistHost({
    provider: true,
    intercept(request) {
      if (request.type === "search_knowledge_base") {
        assert.equal(request.query, WITNESS_VIEW);
        assert.equal(request.expected_revision, PROVIDER.revision);
        return provider.hold(request, { type: "knowledge_search_results", limited: true, items: [
          { title: "Zulu reply", snippet: "", url: null },
          { title: "Alpha reply", snippet: "", url: null },
        ] });
      }
      if (request.type !== "search_document_workspace" || request.browse) return;
      assert.equal(request.summaries_only, true);
      if (request.scan_id === null) {
        return viewBatch(WITNESS_VIEW, [
          { ...hit(0, "summary", "Zulu summary"), path: "Field notes/relay.md" },
          hit(1, "summary", "Atlas summary"),
        ], false);
      }
      assert.equal(request.scan_id, SECOND);
      return continuation.hold(request, {
        ...viewBatch(WITNESS_VIEW, [hit(2, "summary", "Field notice"), hit(3, "summary", "Middle summary")]),
        checked: 4, limited: true,
      });
    },
  });
  const { page, calls } = await shortlistPage(t, context, host, "", { seed: true });
  const filter = page.getByRole("searchbox", { name: "Filter loaded results" });
  const sort = page.getByLabel("Sort", { exact: true });
  const titles = (list) => page.locator(`#${list} .match strong`).allTextContents();
  await viewRow(page, SUMMARY).waitFor();
  assert.deepEqual(viewRequestTypes(calls), ["search_document_workspace"], "Browse skips the active API");
  await page.getByLabel("Saved View").selectOption(SECOND);
  await page.getByRole("button", { name: /Zulu summary/ }).waitFor();
  await Promise.all([continuation.observed, provider.observed]);
  await filter.fill("FIELD");
  assert.deepEqual(await titles("summary-list"), ["Zulu summary"]);
  await page.getByText("Showing 1 of 2 loaded results.").waitFor();
  await sort.selectOption("title-asc");
  continuation.release();
  provider.release();
  await page.getByText("Showing 2 of 6 loaded results.").waitFor();
  assert.deepEqual(await titles("summary-list"), ["Field notice", "Zulu summary"]);
  assert.deepEqual(await titles("knowledge-list"), []);
  await page.getByText(/1,000-result limit/).waitFor();
  await page.getByText(/Showing the first 50 results/).waitFor();
  await page.getByRole("button", { name: "Clear filter" }).click();
  await focusOn(filter);
  assert.deepEqual(await titles("summary-list"), ["Atlas summary", "Field notice", "Middle summary", "Zulu summary"]);
  assert.deepEqual(await titles("knowledge-list"), ["Alpha reply", "Zulu reply"]);
  await sort.selectOption("title-desc");
  assert.deepEqual(await titles("summary-list"), ["Zulu summary", "Middle summary", "Field notice", "Atlas summary"]);
  assert.deepEqual(await titles("knowledge-list"), ["Zulu reply", "Alpha reply"]);
  await sort.selectOption("source");
  assert.deepEqual(await titles("summary-list"), ["Zulu summary", "Atlas summary", "Field notice", "Middle summary"]);
  assert.deepEqual(await titles("knowledge-list"), ["Zulu reply", "Alpha reply"]);
  assert.deepEqual(viewRequestTypes(calls).sort(), [
    "get_knowledge_search", "search_document_workspace", "search_document_workspace", "search_document_workspace",
    "search_knowledge_base",
  ]);
  assert.equal(calls.some(({ request }) => request.type === "read_workspace_document"), false);
});

test("Workspace holds View deletion behind a pending Pin acknowledgement in another tab", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const pinAck = holdReply();
  t.after(() => {
    pinAck.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const shared = shortlistHost({
    intercept(request) {
      if (request.type === "search_document_workspace" && request.query === GATE_VIEW) {
        return viewBatch(GATE_VIEW, [{ ...hit(0, "knowledge", NOTE.title), document_key: NOTE_KEY }]);
      }
    },
  });
  const order = [];
  const host = {
    async request(request, port, proofs) {
      if (request.type === "clear_workspace_view_pins") order.push("clear");
      const reply = await shared.request(request, port, proofs);
      if (request.type !== "keep_workspace_document") return reply;
      order.push("pin written");
      await pinAck.hold(request);
      order.push("pin reply");
      return reply;
    },
  };
  const writer = await shortlistPage(t, context, host, FIRST, { seed: true });
  const manager = await shortlistPage(t, context, host, FIRST);
  const viewURL = manager.page.url();
  await writer.page.bringToFront();
  await viewRow(writer.page, NOTE).click();
  await writer.page.getByRole("button", { name: "Pin to View", exact: true }).click();
  assert.equal((await pinAck.observed).view_id, FIRST);

  await manager.page.bringToFront();
  const dialog = manager.page.locator("#workspace-view-dialog");
  await manager.page.getByRole("button", { name: "Manage View", exact: true }).click();
  await dialog.getByRole("button", { name: "Delete View…" }).click();
  await dialog.getByRole("button", { name: "Delete View", exact: true }).click();
  await manager.page.waitForFunction(async () => {
    const { held, pending } = await navigator.locks.query();
    const isViewLock = ({ name }) => name === "brauser-document-views";
    return held.some(isViewLock) && pending.some(isViewLock);
  });
  assert.deepEqual(order, ["pin written"]);
  assert.equal(new URL(manager.page.url()).hash, "#" + FIRST);
  assert.ok(await manager.page.evaluate(async (key) => (await chrome.storage.local.get(key))[key], "document-view:" + FIRST));

  pinAck.release();
  await manager.page.getByText("View deleted.", { exact: true }).waitFor();
  assert.deepEqual(order, ["pin written", "pin reply", "clear"]);
  const cleared = manager.calls.filter(({ request }) => request.type === "clear_workspace_view_pins");
  assert.deepEqual(cleared.map(({ request }) => request.view_id), [FIRST]);
  await manager.page.goto(viewURL);
  await manager.page.getByText(/That View isn’t available/).waitFor();
  assert.equal(new URL(manager.page.url()).hash, "");
});

for (const [width, theme] of [[1120, "dark"], [320, "light"]]) {
  test(`Workspace reading returns keyboard focus at ${width}px in ${theme} theme`, { timeout: 30_000 }, async (t) => {
    const browser = await a11yBrowser(t);
    if (!browser) return;
    t.after(() => browser.close());
    const context = await shortlistContext(t, browser, width);
    const { page } = await shortlistPage(t, context, shortlistHost(), SECOND, { seed: true });
    if (theme === "light") await page.locator("[data-theme-toggle]").click();
    const row = viewRow(page, SUMMARY);
    const back = page.getByRole("button", { name: "Back to results", exact: true });
    const filter = page.getByRole("searchbox", { name: "Filter loaded results" });
    const reader = page.locator("#workspace-reader");
    await row.waitFor();
    if (width === 320) assert.equal(await reader.isVisible(), false);
    await activate(page, row);
    await readFact(page, SUMMARY);
    await focusOn(page.locator("#preview-heading"));
    if (width === 320) assert.equal(await filter.isVisible(), false);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await audit(t, page, `document-workspace/${width}px/${theme}/reader`);
    await activate(page, back);
    await focusOn(row);
    if (width === 320) {
      assert.equal(await reader.isVisible(), false);
      return;
    }
    await activate(page, row);
    await readFact(page, SUMMARY);
    await filter.fill("no matching result");
    await row.waitFor({ state: "hidden" });
    await activate(page, back);
    await focusOn(filter);
  });
}

for (const code of ["conflict", "invalid_config"]) {
  test(`Workspace invalidates a held pin reader when a continuation returns ${code}`, { timeout: 35_000 }, async (t) => {
    const browser = await a11yBrowser(t);
    if (!browser) return;
    const continuation = holdReply();
    const pinRead = holdReply();
    t.after(() => {
      continuation.release();
      pinRead.release();
      return browser.close();
    });
    const context = await shortlistContext(t, browser);
    let rescan = false;
    const checkedHost = shortlistHost({
      intercept(request) {
        if (request.type !== "search_document_workspace") return;
        if (request.scan_id !== null) {
          assert.equal(request.scan_id, FIRST);
          return continuation.hold(request, { type: "error", code, message: "Fixture source no longer checked." });
        }
        const item = { ...hit(0, "knowledge", NOTE.title), document_key: NOTE_KEY };
        return viewBatch(GATE_VIEW, [item], !rescan);
      },
    });
    const host = {
      async request(request, port, proofs) {
        const reply = await checkedHost.request(request, port, proofs);
        if (request.type !== "open_workspace_shortlist_item") return reply;
        assert.equal(request.view_id, FIRST);
        return pinRead.hold(request, reply);
      },
    };
    const { page } = await shortlistPage(t, context, host, FIRST, { seed: true });
    const pin = page.locator("#workspace-pin-list").getByRole("button", { name: "Open " + NOTE.title, exact: true });
    await viewRow(page, NOTE).click();
    await page.getByRole("button", { name: "Pin to View", exact: true }).click();
    await pin.waitFor();
    rescan = true;
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await continuation.observed;
    await pin.click();
    await pinRead.observed;
    continuation.release();
    await page.getByText(/Search stopped.*Fixture source no longer checked/).waitFor();
    pinRead.release();
    await waitForReply(page, "open_workspace_shortlist_item");
    assert.equal(await page.locator("#preview-document").isVisible(), false);
    assert.equal(await page.locator("#preview-document").textContent(), "");
    assert.equal(await editButton(page).isVisible(), false);
  });
}

const EDIT_TOKEN = "20000000-0000-4000-8000-000000000001";
const BASE_REVISION = "b".repeat(64);
const CHANGED_REVISION = "c".repeat(64);
const SAVED_REVISION = "d".repeat(64);
const COMPLETE_SOURCE = "---\ntitle: Relay evidence\n---\n\n# Relay evidence\n\nFinal source line.\n";
const LATEST_SOURCE = "---\ntitle: Relay evidence\n---\n\n# Relay evidence\n\nAnother editor saved this line.\n";
const OLD_REQUEST = { type: "error", code: "invalid_request", message: "invalid or unsupported request JSON" };

function markdownHost(reply, readerBody = () => NOTE.body) {
  let selection;
  return shortlistHost({
    intercept(request, port) {
      if (request.type === "search_document_workspace" && request.query === GATE_VIEW) {
        return viewBatch(GATE_VIEW, [{ ...hit(0, "knowledge", NOTE.title), document_key: NOTE_KEY }]);
      }
      if (request.type === "read_workspace_document" && request.scan_id === FIRST && request.id === 0) {
        assert.match(request.shortlist_profile_key, /^[a-f0-9]{64}$/u);
        selection = { request, port };
        return { type: "workspace_document", body: readerBody(), source_url: null, truncated: false, editable: true };
      }
      if (request.type === "begin_workspace_edit") {
        assert.deepEqual([request.scan_id, request.id, request.profile_key, port],
          [selection.request.scan_id, selection.request.id, selection.request.shortlist_profile_key, selection.port]);
        return reply(request) ?? { type: "workspace_edit_opened", edit_token: EDIT_TOKEN,
          revision: BASE_REVISION, text: COMPLETE_SOURCE };
      }
      if (["save_workspace_edit", "check_workspace_edit", "cancel_workspace_edit"].includes(request.type)) {
        assert.equal(port, selection.port);
        assert.equal(request.edit_token, EDIT_TOKEN);
        if (request.type === "cancel_workspace_edit") return { type: "workspace_edit_canceled" };
        const response = reply(request);
        assert.ok(response, `Expected a synthetic reply for ${request.type}`);
        return response;
      }
    },
  });
}

const editorRegion = (page) => page.locator("#workspace-editor-mount");
const editorButton = (page, name) => editorRegion(page).getByRole("button", { name, exact: true });
const markdownSource = (page) => editorRegion(page).getByRole("textbox", { name: "Markdown source", exact: true });
const editButton = (page) => page.getByRole("button", { name: "Edit", exact: true });
const editSaves = (calls) => calls.filter(({ request }) => request.type === "save_workspace_edit")
  .map(({ request }) => [request.expected_revision, request.text]);

async function openMarkdown(page) {
  await viewRow(page, NOTE).click();
  await editButton(page).click();
  await markdownSource(page).waitFor();
}

async function discardMarkdown(page) {
  await editorButton(page, "Cancel").click();
  await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Discard" }).click();
  await editorRegion(page).waitFor({ state: "hidden" });
}

test("Workspace edits complete Markdown with safe Preview and dirty Stay, Discard and Save", { timeout: 40_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const draft = COMPLETE_SOURCE + "\n<b>Literal markup</b>\n\n![Pixel](https://outside.example.test/pixel.png)\n\n[Local](file:///fixture.md)\n";
  let savedBody = NOTE.body;
  const host = markdownHost((request) => {
    if (request.type !== "save_workspace_edit") return;
    savedBody = "# Saved relay decision";
    return { type: "workspace_edit_saved", outcome: "saved", revision: SAVED_REVISION,
      title: NOTE.title, body: savedBody, truncated: false, document_key: NOTE_KEY, pins_updated: true };
  }, () => savedBody);
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  const source = markdownSource(page);
  const prompt = page.getByRole("dialog", { name: "Unsaved changes" });
  await openMarkdown(page);
  await focusOn(source);
  assert.equal(await source.inputValue(), COMPLETE_SOURCE, "the editor receives full source instead of the reader excerpt");
  assert.equal(await editorButton(page, "Save").isDisabled(), true);
  const wrap = editorRegion(page).getByRole("checkbox", { name: "Wrap lines" });
  await wrap.uncheck();
  assert.equal(await source.getAttribute("wrap"), "off");
  await wrap.check();
  await editorButton(page, "Find in source").click();
  const find = editorRegion(page).getByRole("searchbox", { name: "Find in Markdown source" });
  await find.fill("Final source line");
  await find.press("Enter");
  assert.equal(await source.evaluate((field) => field.value.slice(field.selectionStart, field.selectionEnd)), "Final source line");
  await source.press("Escape");
  await focusOn(editorButton(page, "Find in source"));
  await source.fill(draft);
  await editorButton(page, "Preview").click();
  const rendered = editorRegion(page).getByRole("article", { name: "Markdown preview" });
  await rendered.getByText("<b>Literal markup</b>", { exact: true }).waitFor();
  assert.equal(await rendered.locator("b, img, a").count(), 0);
  assert.deepEqual(editSaves(calls), []);
  await audit(t, page, "document-workspace/editor-preview/dark");
  await editorButton(page, "Write").click();
  assert.equal(await source.inputValue(), draft);

  await shortlistOpener(page).click();
  await focusOn(prompt.getByRole("button", { name: "Stay", exact: true }));
  await prompt.getByRole("button", { name: "Stay", exact: true }).click();
  await focusOn(source);
  assert.equal(new URL(page.url()).hash, "#" + FIRST);
  assert.equal(await source.inputValue(), draft);
  assert.deepEqual(editSaves(calls), []);
  await discardMarkdown(page);
  await waitForReply(page, "cancel_workspace_edit");
  await readFact(page, NOTE);
  assert.deepEqual(editSaves(calls), []);

  await openMarkdown(page);
  assert.equal(await source.inputValue(), COMPLETE_SOURCE);
  const replacement = COMPLETE_SOURCE.replace("Final source line.", "Saved relay decision.");
  await source.fill(replacement);
  await editorButton(page, "Cancel").click();
  await prompt.getByRole("button", { name: "Save", exact: true }).click();
  await editorRegion(page).waitFor({ state: "hidden" });
  await page.locator("#preview-document").getByRole("heading", { name: "Saved relay decision" }).waitFor();
  assert.deepEqual(editSaves(calls), [[BASE_REVISION, replacement]]);
});

test("Workspace keeps a conflicted draft and verifies a lost save receipt", { timeout: 35_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const saveAck = holdReply();
  t.after(() => {
    saveAck.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const draft = COMPLETE_SOURCE + "\nProposed relay change.\n";
  const reconciled = LATEST_SOURCE + "\nProposed relay change.\n";
  let receipt;
  let receiptChecks = 0;
  const unavailable = { type: "error", code: "service_unavailable", message: "Fixture reply unavailable." };
  const host = markdownHost((request) => {
    if (request.type === "save_workspace_edit") {
      if (request.expected_revision === BASE_REVISION) {
        return { type: "error", code: "conflict", message: "The file changed on disk." };
      }
      receipt = { type: "workspace_edit_saved", protocol_version: 8, request_id: request.request_id,
        outcome: "saved", revision: SAVED_REVISION, title: NOTE.title, body: "# Reconciled relay evidence",
        document_key: NOTE_KEY, truncated: false };
      // The file was saved and the reply is delayed past the transport deadline.
      return saveAck.hold(request, receipt);
    }
    if (request.type !== "check_workspace_edit") return;
    if (!receipt) return { type: "workspace_edit_status", state: "changed", revision: CHANGED_REVISION, text: LATEST_SOURCE };
    if (receiptChecks++ === 0) return unavailable;
    return { type: "workspace_edit_status", state: "saved", revision: SAVED_REVISION, result: receipt };
  }, () => receipt?.body ?? NOTE.body);
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  await page.locator("[data-theme-toggle]").click();
  await openMarkdown(page);
  const source = markdownSource(page);
  const latest = editorRegion(page).getByRole("textbox", { name: "Latest Markdown on disk", exact: true });
  await source.fill(draft);
  await source.press("Control+s");
  await latest.waitFor();
  assert.equal(await latest.inputValue(), LATEST_SOURCE);
  assert.equal(await source.inputValue(), draft);
  assert.equal(await editorButton(page, "Save").isDisabled(), true);
  await editorButton(page, "Copy draft").click();
  await editorRegion(page).getByText(/Draft copied/).waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.copied), [draft]);
  await audit(t, page, "document-workspace/conflict/light");

  await editorButton(page, "Reconcile draft").click();
  await focusOn(source);
  assert.equal(await source.inputValue(), draft, "reconcile keeps the user's buffer");
  await source.fill(reconciled);
  await page.clock.install();
  await editorButton(page, "Save").click();
  await saveAck.observed;
  await page.clock.fastForward(30_001);
  await editorRegion(page).getByText(/Could not confirm Save/).waitFor();
  assert.equal(await source.isVisible(), false);
  assert.deepEqual(editSaves(calls), [[BASE_REVISION, draft], [CHANGED_REVISION, reconciled]]);
  saveAck.release();
  await waitForReply(page, "save_workspace_edit", 2);
  await editorRegion(page).getByText(/Could not confirm Save/).waitFor();
  await editorButton(page, "Check").click();
  await editorRegion(page).waitFor({ state: "hidden" });
  await page.locator("#preview-document").getByRole("heading", { name: "Reconciled relay evidence" }).waitFor();
  assert.equal(receiptChecks, 2);
  assert.equal(editSaves(calls).length, 2, "Check confirms the receipt without writing again");
});

test("Workspace Save before switching rows rescans without losing the held keyless preview", { timeout: 30_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const nextPreview = holdReply();
  t.after(() => {
    nextPreview.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const updated = { title: "Updated relay decision", body: "# Updated relay decision", key: "e".repeat(64) };
  const refreshedScan = "00000000-0000-4000-8000-000000000003";
  const draft = COMPLETE_SOURCE.replace("Final source line.", "Approved relay changes.");
  let saved = false;
  let activeScan = FIRST;
  const editor = markdownHost((request) => {
    if (request.type !== "save_workspace_edit") return;
    saved = true;
    return { type: "workspace_edit_saved", outcome: "saved", revision: SAVED_REVISION,
      title: updated.title, body: updated.body, document_key: updated.key, truncated: false };
  });
  const host = {
    request(request, port, proofs) {
      if (request.type === "search_document_workspace" && request.query === GATE_VIEW) {
        assert.equal(request.scan_id, null);
        activeScan = saved ? refreshedScan : FIRST;
        const note = saved ? updated : { ...NOTE, key: NOTE_KEY };
        return { ...viewBatch(GATE_VIEW, [
          { ...hit(0, "knowledge", note.title), document_key: note.key },
          hit(saved ? 2 : 1, "summary", SUMMARY.title),
        ]), scan_id: activeScan };
      }
      if (request.type === "read_workspace_document" && [FIRST, refreshedScan].includes(request.scan_id)) {
        if (request.scan_id !== activeScan) {
          return { type: "error", code: "conflict", message: "The original result belongs to the previous scan." };
        }
        if (request.id === (activeScan === FIRST ? 1 : 2)) {
          return nextPreview.hold(request, {
            type: "workspace_document", body: SUMMARY.body, source_url: SUMMARY.source_url, truncated: false,
          });
        }
        if (activeScan === refreshedScan && request.id === 0) {
          return { type: "workspace_document", body: updated.body, source_url: null, truncated: false };
        }
      }
      return editor.request(request, port, proofs);
    },
  };
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  const next = viewRow(page, SUMMARY);
  const savedRow = viewRow(page, updated);
  const viewURL = page.url();
  await openMarkdown(page);
  await markdownSource(page).fill(draft);
  await next.click();
  await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Save", exact: true }).click();
  await editorRegion(page).waitFor({ state: "hidden" });
  // Allow the rescan either to wait for the checked preview or to reopen the
  // keyless row in the new scan, where the original numeric ID is stale.
  await page.waitForFunction(() => fixture.requests.some((request) =>
    request.type === "read_workspace_document" && (request.id === 1 || request.id === 2)));
  await nextPreview.observed;
  nextPreview.release();
  await savedRow.waitFor();
  await readFact(page, SUMMARY);
  assert.equal(await page.locator("#preview-heading").textContent(), SUMMARY.title);
  assert.equal(page.url(), viewURL);
  assert.deepEqual(editSaves(calls), [[BASE_REVISION, draft]]);
  assert.ok(calls.some(({ response }) => response?.type === "document_workspace_batch" && response.scan_id === refreshedScan));

  const chooser = page.getByLabel("Saved View");
  await chooser.selectOption(SECOND);
  await page.getByRole("heading", { name: WITNESS_VIEW, exact: true }).waitFor();
  await chooser.selectOption(FIRST);
  await savedRow.click();
  await page.locator("#preview-document").getByRole("heading", { name: updated.title, exact: true }).waitFor();
  assert.equal(page.url(), viewURL);

  const cold = await shortlistPage(t, context, host, "shortlist", { blockViewReads: true });
  await cold.page.getByText("Keep documents from a preview to find them here.", { exact: true }).waitFor();
  assert.deepEqual(cold.calls.map(({ request }) => [request.type, request.view_id]), [["list_workspace_shortlist", undefined]]);
  assert.equal(await cold.page.evaluate(() => fixture.viewReads), 0);
});

test("Workspace Save and return selects the late ready pin for the checked reader", { timeout: 30_000 }, async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  const readyPins = holdReply();
  t.after(() => {
    readyPins.release();
    return browser.close();
  });
  const context = await shortlistContext(t, browser);
  const updated = { title: "Saved by the relay team", key: "e".repeat(64) };
  const entry = {
    id: NOTE.id, state: "ready", kind: "knowledge", title: updated.title,
    document_key: updated.key, location: NOTE.title + ".md",
  };
  const draft = COMPLETE_SOURCE + "\nApproved on return.\n";
  let saved = false;
  const editor = markdownHost((request) => {
    if (request.type !== "save_workspace_edit") return;
    saved = true;
    return { type: "workspace_edit_saved", outcome: "saved", revision: SAVED_REVISION,
      title: updated.title, body: "# " + updated.title, document_key: updated.key, truncated: false };
  }, () => saved ? "# " + updated.title : NOTE.body);
  const host = {
    request(request, port, proofs) {
      if (saved && request.type === "search_document_workspace" && request.query === GATE_VIEW) {
        return viewBatch(GATE_VIEW, [{ ...hit(0, "knowledge", updated.title), document_key: updated.key }]);
      }
      if (saved && request.type === "list_workspace_shortlist" && request.view_id === FIRST) {
        return readyPins.hold(request, { type: "workspace_shortlist", items: [entry] });
      }
      if (request.type === "open_workspace_shortlist_item") {
        assert.equal(request.view_id, FIRST);
        assert.equal(request.id, entry.id);
        return { type: "workspace_shortlist_document", entry, body: "# " + updated.title, source_url: null, truncated: false };
      }
      return editor.request(request, port, proofs);
    },
  };
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  await openMarkdown(page);
  await markdownSource(page).fill(draft);
  const initialSearches = viewRequestTypes(calls);
  await shortlistOpener(page).click();
  await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Save", exact: true }).click();
  await shortlistHeading(page).waitFor();
  await page.getByText("Keep documents from a preview to find them here.", { exact: true }).waitFor();
  assert.deepEqual(viewRequestTypes(calls), initialSearches, "Shortlist must not restart the parked search");
  await backToView(page).click();
  await readyPins.observed;
  const match = page.locator("#knowledge-list").getByRole("button", { name: new RegExp(updated.title, "u") });
  await match.waitFor();
  readyPins.release();
  const pin = page.locator("#workspace-pin-list").getByRole("button", { name: "Open " + updated.title, exact: true });
  const checkedBody = page.locator("#preview-document").getByRole("heading", { name: updated.title, exact: true });
  await pin.waitFor();
  await match.waitFor({ state: "hidden" });
  await checkedBody.waitFor();
  assert.equal(await pin.getAttribute("aria-current"), "true");
  assert.equal(await page.locator("#workspace-pin-list > li").count(), 1);
  const opens = calls.filter(({ request }) => request.type === "open_workspace_shortlist_item").length;
  await pin.click();
  await waitForReply(page, "open_workspace_shortlist_item", opens + 1);
  await checkedBody.waitFor();
  assert.equal(calls.findLast(({ request }) => request.type === "open_workspace_shortlist_item").response.entry.document_key, updated.key);
  assert.equal(new URL(page.url()).hash, "#" + FIRST);
  assert.deepEqual(editSaves(calls), [[BASE_REVISION, draft]]);
});

test("Workspace keeps the draft and reports an internal Save refusal after Check confirms the current revision", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const refusal = "Could not finish the Markdown save.";
  const draft = COMPLETE_SOURCE + "\nKeep this unsaved relay decision.\n";
  const host = markdownHost((request) => {
    if (request.type === "save_workspace_edit") return { type: "error", code: "internal", message: refusal };
    if (request.type === "check_workspace_edit") {
      return { type: "workspace_edit_status", state: "current", revision: BASE_REVISION };
    }
  });
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  const source = markdownSource(page);
  await openMarkdown(page);
  await source.fill(draft);
  await editorButton(page, "Save").click();
  await waitForReply(page, "check_workspace_edit");
  await source.waitFor();
  assert.equal(await source.inputValue(), draft);
  assert.equal(await source.isEditable(), true);
  assert.equal(await editorButton(page, "Save").isEnabled(), true);
  assert.deepEqual(editSaves(calls), [[BASE_REVISION, draft]]);
  const messages = await editorRegion(page).getByRole("status").allTextContents();
  assert.ok(messages.some((message) => message.includes(refusal)), messages.join(" "));
});

for (const action of ["Check", "Copy draft"]) {
  test(`Workspace ${action} keeps a reconciled draft editable when the host repeats the accepted revision`, async (t) => {
    const browser = await a11yBrowser(t);
    if (!browser) return;
    t.after(() => browser.close());
    const context = await shortlistContext(t, browser);
    const draft = COMPLETE_SOURCE + "\nA proposed relay change.\n";
    const reconciled = LATEST_SOURCE + "\nA reconciled relay change.\n";
    const host = markdownHost((request) => {
      if (request.type === "check_workspace_edit") {
        return { type: "workspace_edit_status", state: "changed", revision: CHANGED_REVISION, text: LATEST_SOURCE };
      }
      if (request.type === "save_workspace_edit") {
        return { type: "workspace_edit_saved", outcome: "saved", revision: SAVED_REVISION, title: NOTE.title,
          body: "# Reconciled decision", document_key: NOTE_KEY, truncated: false };
      }
    });
    const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
    const source = markdownSource(page);
    const latest = editorRegion(page).getByRole("textbox", { name: "Latest Markdown on disk", exact: true });
    await openMarkdown(page);
    await source.fill(draft);
    await editorButton(page, "Check").click();
    await latest.waitFor();
    assert.equal(await latest.inputValue(), LATEST_SOURCE);
    await editorButton(page, "Reconcile draft").click();
    await source.fill(reconciled);
    await editorButton(page, action).click();
    await waitForReply(page, "check_workspace_edit", 2);
    // Copy completes asynchronously after the host has checked the revision.
    await editorButton(page, "Check").and(page.locator(":enabled")).waitFor();
    assert.equal(await source.inputValue(), reconciled);
    assert.equal(await source.isEditable(), true, `${action} of the already accepted revision must leave the draft editable`);
    assert.equal(await latest.isVisible(), false);
    assert.deepEqual(await page.evaluate(() => fixture.copied), action === "Copy draft" ? [reconciled] : []);
    const finalDraft = reconciled + "A final detail.\n";
    await source.fill(finalDraft);
    await editorButton(page, "Save").click();
    await page.locator("#preview-document").getByRole("heading", { name: "Reconciled decision" }).waitFor();
    assert.deepEqual(editSaves(calls), [[CHANGED_REVISION, finalDraft]]);
  });
}

test("Workspace keeps the reader and View when an old host refuses Browse, Edit and pin clearing", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const editor = markdownHost((request) => request.type === "begin_workspace_edit" ? OLD_REQUEST : undefined);
  const host = {
    request(request, port, proofs) {
      if (request.type === "search_document_workspace" && "browse" in request) return OLD_REQUEST;
      if (request.type === "list_workspace_shortlist" && request.view_id) return OLD_REQUEST;
      if (request.type === "clear_workspace_view_pins") return OLD_REQUEST;
      return editor.request(request, port, proofs);
    },
  };
  const { page, calls } = await shortlistPage(t, context, host, "", { seed: true });
  await page.getByText(/Browse needs a newer Brauser native host/).waitFor();
  assert.deepEqual(viewRequestTypes(calls), ["search_document_workspace", "search_document_workspace"]);
  await page.getByLabel("Saved View").selectOption(FIRST);
  await page.getByText(/Update the Brauser native host to use View pins/).waitFor();
  await viewRow(page, NOTE).click();
  await readFact(page, NOTE);
  assert.deepEqual(calls.filter(({ request }) => request.type === "search_document_workspace")
    .map(({ request }) => [request.query, request.browse, request.include_captures]), [
    ["", true, true], ["", true, undefined], [GATE_VIEW, false, true], [GATE_VIEW, false, undefined],
    [GATE_VIEW, undefined, undefined],
  ]);
  await editButton(page).click();
  await page.getByText(/Update the Brauser native host to edit Markdown/).waitFor();
  assert.equal(await markdownSource(page).isVisible(), false);
  await editorButton(page, "Cancel").click();
  await editorRegion(page).waitFor({ state: "hidden" });
  await readFact(page, NOTE);
  assert.equal(calls.filter(({ request }) => request.type === "begin_workspace_edit").length, 1);
  assert.deepEqual(editSaves(calls), []);

  await page.getByRole("button", { name: "Manage View", exact: true }).click();
  const dialog = page.locator("#workspace-view-dialog");
  await dialog.getByRole("button", { name: "Delete View…" }).click();
  await dialog.getByRole("button", { name: "Delete View", exact: true }).click();
  await dialog.getByText(/Update the Brauser native host to use View pins/).waitFor();
  assert.equal(new URL(page.url()).hash, "#" + FIRST);
  assert.equal(await page.evaluate(async (key) => (await chrome.storage.local.get(key))[key], "document-view:" + FIRST), GATE_VIEW);
  assert.ok(calls.some(({ request }) => request.type === "clear_workspace_view_pins" && request.view_id === FIRST));
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await readFact(page, NOTE);
});

test("Workspace hides a dirty editor and denies copy after native authorization ends", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await shortlistContext(t, browser);
  const host = markdownHost((request) => request.type === "check_workspace_edit"
    ? { type: "workspace_edit_status", state: "unavailable" } : undefined);
  const { page, calls } = await shortlistPage(t, context, host, FIRST, { seed: true });
  await openMarkdown(page);
  const source = markdownSource(page);
  await source.fill(COMPLETE_SOURCE + "\nA private fixture draft.\n");
  await editorButton(page, "Copy draft").click();
  await page.getByText(/Editing permission is unavailable/).waitFor();
  await source.waitFor({ state: "hidden" });
  assert.equal(await editorRegion(page).locator("textarea").evaluateAll((fields) => fields.every((field) => field.value === "")), true);
  assert.equal(await editorButton(page, "Copy draft").isVisible(), false);
  assert.equal(await editorButton(page, "Save").isVisible(), false);
  assert.deepEqual(await page.evaluate(() => fixture.copied), []);
  assert.deepEqual(editSaves(calls), []);
  await discardMarkdown(page);
});
