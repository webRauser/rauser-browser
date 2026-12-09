import assert from "node:assert/strict";
import test from "node:test";
import { a11yBrowser } from "../../../scripts/a11y-browser.mjs";
import { ORIGIN, PAGE_URL, activate, audit, browserFixture, enterPanelTab, focused, installChrome, routeFixturePages } from "./fixture.mjs";

const FIRST = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const hit = (id, kind, title) => ({ id, kind, title, path: title + ".md", snippet: "A matching passage." });

const GATE_VIEW = "relay gate";
const WITNESS_VIEW = "witness review";
const NOTE = {
  id: "10000000-0000-4000-8000-000000000001", kind: "knowledge", title: "Daylight relay signed rollout gate",
  body: "**Approve a supervised pilot for 12 stations.**", source_url: null,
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
const SHORTLIST_FIELDS = {
  keep_workspace_document: ["keep_token", "profile_key"],
  list_workspace_shortlist: ["profile_key"],
  open_workspace_shortlist_item: ["id", "profile_key"],
  remove_workspace_shortlist_item: ["id", "profile_key"],
};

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
  // The page-local port index and tab-scoped proof map let the synthetic host
  // confirm that Keep uses the same connection that issued the preview proof.
  const proofs = new Map();
  await page.exposeFunction("fixtureNativeRequest", async (request, port) => {
    assert.equal(request.protocol_version, 8);
    const { type, request_id, protocol_version, ...fields } = request;
    if (SHORTLIST_FIELDS[type]) assert.deepEqual(Object.keys(fields).sort(), SHORTLIST_FIELDS[type]);
    const call = { request, port };
    calls.push(call);
    call.response = await host.request(request, port, proofs);
    return { ...call.response, protocol_version, request_id };
  });
  const setup = { state: "configured", runs: [], pageName: "workspace", pageUrl: PAGE_URL, bridge: true };
  const views = seed ? { ["document-view:" + FIRST]: GATE_VIEW, ["document-view:" + SECOND]: WITNESS_VIEW } : null;
  await page.addInitScript({
    content: "(" + installChrome.toString() + ")(" + JSON.stringify(setup) + ");(" + bindShortlistStorage.toString() +
      ")(" + JSON.stringify({ views, blockViewReads }) + ");",
  });
  await page.goto(ORIGIN + "/document-workspace.html#" + fragment);
  return { page, calls };
}

function viewDocument(scanId, id) {
  if (scanId === FIRST && id === 0) return NOTE;
  if (scanId === SECOND && id === 0) return SUMMARY;
  if (scanId === SECOND && id === 1) return NOTE;
  assert.fail("Unexpected search preview " + scanId + "/" + id);
}

function viewBatch(query, items, complete = true) {
  assert.ok([GATE_VIEW, WITNESS_VIEW].includes(query));
  return {
    type: "document_workspace_batch", scan_id: query === GATE_VIEW ? FIRST : SECOND,
    complete, checked: items.length, skipped: 0, limited: false,
    knowledge_unavailable: false, summaries_unavailable: false, items,
  };
}

function shortlistHost({ seed = [], provider = false, intercept } = {}) {
  const profiles = new Map();
  const states = new Map();
  const entry = (item) => {
    const state = states.get(item.id) ?? "ready";
    return state === "ready" ? { id: item.id, state, title: item.title, kind: item.kind } : { id: item.id, state };
  };
  async function request(message, port, proofs) {
    const override = intercept?.(message);
    if (override) return override;
    if (message.type === "get_knowledge_search") {
      return provider ? PROVIDER : { type: "knowledge_search_status", revision: "missing", url: null };
    }
    if (message.type === "search_document_workspace") {
      assert.equal(message.scan_id, null);
      return message.query === GATE_VIEW
        ? viewBatch(message.query, [hit(0, "knowledge", NOTE.title)])
        : viewBatch(message.query, [hit(0, "summary", SUMMARY.title), hit(1, "knowledge", NOTE.title)]);
    }
    if (message.type === "read_workspace_document") {
      const { shortlist_profile_key: profile } = message;
      const item = viewDocument(message.scan_id, message.id);
      const response = { type: "workspace_document", body: item.body, source_url: item.source_url, truncated: false };
      if (profile === undefined) return response;
      assert.match(profile, /^[0-9a-f]{64}$/);
      const proof = crypto.randomUUID();
      proofs.set(proof, { profile, port, item });
      return { ...response, keep_token: proof };
    }
    const { profile_key: profile } = message;
    assert.match(profile, /^[0-9a-f]{64}$/);
    if (!profiles.has(profile)) profiles.set(profile, new Map(seed.map((item) => [item.id, item])));
    const kept = profiles.get(profile);
    switch (message.type) {
      case "keep_workspace_document": {
        const proof = proofs.get(message.keep_token);
        assert.equal(proof?.profile, profile);
        assert.equal(proof?.port, port);
        if (!kept.has(proof.item.id)) profiles.set(profile, new Map([[proof.item.id, proof.item], ...kept]));
        return { type: "workspace_document_kept", id: proof.item.id };
      }
      case "list_workspace_shortlist":
        return { type: "workspace_shortlist", items: [...kept.values()].map(entry) };
      case "open_workspace_shortlist_item": {
        const item = kept.get(message.id);
        const current = item ? entry(item) : { id: message.id, state: "unavailable" };
        return {
          type: "workspace_shortlist_document", entry: current, body: current.state === "ready" ? item.body : null,
          source_url: current.state === "ready" ? item.source_url : null, truncated: false,
        };
      }
      case "remove_workspace_shortlist_item":
        kept.delete(message.id);
        return { type: "workspace_shortlist_removed", id: message.id };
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
      assert.equal(request.type, "search_document_workspace");
      assert.equal(request.summaries_only, true);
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

  // Back from a direct URL opens the chooser. Normal search reads the summary
  // again independently of any Shortlist reference.
  apiActive = false;
  await page.evaluate(() => { fixture.blockViewReads = false; });
  await page.getByRole("button", { name: "Back to Views", exact: true }).click();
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
  assert.equal(writer.calls.filter(({ request }) => request.type === "list_workspace_shortlist").length, 2);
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
