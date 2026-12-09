import assert from "node:assert/strict";
import test from "node:test";
import { a11yBrowser } from "../../../scripts/a11y-browser.mjs";
import { ORIGIN, PAGE_URL, activate, audit, browserFixture, enterPanelTab, focused, installChrome, routeFixturePages } from "./fixture.mjs";

const FIRST = "00000000-0000-4000-8000-000000000001";
const SECOND = "00000000-0000-4000-8000-000000000002";
const hit = (id, kind, title) => ({ id, kind, title, path: title + ".md", snippet: "A matching passage." });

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
  let providerRequests = 0;
  await workspace.exposeFunction("fixtureNativeRequest", async (request) => {
    const envelope = { request_id: request.request_id, protocol_version: request.protocol_version };
    if (request.type === "get_knowledge_search") return { ...provider, ...envelope };
    if (request.type === "search_knowledge_base") {
      assert.equal(request.expected_revision, provider.revision);
      assert.equal(request.query, "Aurora");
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

  await region.getByRole("button", { name: "Use local folder" }).click();
  await region.getByText("Search uses the local knowledge base by default.").waitFor();
  assert.equal(await settings.evaluate(() => fixture.knowledgeSearch.url), null);
});
