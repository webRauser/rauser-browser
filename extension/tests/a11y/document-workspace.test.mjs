import assert from "node:assert/strict";
import test from "node:test";
import { a11yBrowser } from "../../../scripts/a11y-browser.mjs";
import { ORIGIN, PAGE_URL, audit, installChrome, routeFixturePages } from "./fixture.mjs";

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
  await panel.goto(ORIGIN + "/panel.html");
  const query = panel.getByRole("textbox", { name: "New View search phrase" });
  await query.fill("Aurora");
  await query.press("Enter");
  await panel.waitForFunction(() => fixture.actions.some((url) => url.includes("document-workspace.html#")));
  const firstURL = await panel.evaluate(() => fixture.actions.find((url) => url.includes("document-workspace.html#")));
  assert.match(firstURL, /document-workspace\.html#[a-f0-9-]{36}$/);
  assert.ok(!firstURL.includes("Aurora"), "the query stays out of the tab URL");
  await query.fill("Delta");
  await panel.getByRole("button", { name: "Create View" }).click();
  await panel.waitForFunction(() => fixture.actions.filter((url) => url.includes("document-workspace.html#")).length === 2);
  await panel.getByRole("button", { name: "Open Document Workspace" }).click();
  await panel.waitForFunction(() => fixture.actions.includes(location.origin + "/document-workspace.html"));
  const savedViews = () => panel.evaluate(async () => Object.fromEntries(
    Object.entries(await chrome.storage.local.get(null)).filter(([key]) => key.startsWith("document-view:")),
  ));
  const saved = await savedViews();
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
