import assert from "node:assert/strict";
import test from "node:test";
import { AxeBuilder } from "@axe-core/playwright";
import { a11yBrowser } from "../../../scripts/a11y-browser.mjs";
import { draftHandoff, handoffKey } from "../../dist/capture-site-handoff.js";
import { ORIGIN, PAGE_URL, activate, assertAccessible, audit, browserFixture, enterPanelTab, explorerArtifact, focused, installChrome, routeFixturePages, setFixtureTheme, task } from "./fixture.mjs";

for (const pageName of ["panel", "options", "tasks", "explorer"]) {
  for (const state of ["setup", "configured", "disconnected", "error"]) {
    for (const colorScheme of ["light", "dark"]) {
      test(`${pageName}: ${state}, ${colorScheme}`, async (t) => {
        const page = await browserFixture(t, pageName, state, { colorScheme });
        if (!page) return;
        if (pageName === "options") {
          const section = state === "setup" ? "getting-started" : "capture";
          await page.locator(`#settings-link-${section}[aria-current="page"]`).waitFor();
        }
        await audit(t, page, `${pageName}/${state}/${colorScheme}`);
      });
    }
  }
}

const settingsAdapter = {
  type: "work.item", origin: "https://work.example", match: [{ path: "/items/{id:int}" }], id: "work.item:{host}/{id}",
};

test("Getting Started saves the home folder and continues by keyboard with both options closed", async (t) => {
  const page = await browserFixture(t, "options", "setup", { viewport: { width: 1024, height: 900 } });
  if (!page) return;
  await page.locator('#settings-link-getting-started[aria-current="page"]').waitFor();
  const setup = page.locator("#settings-getting-started");
  const cards = setup.locator(".settings-card");
  assert.deepEqual(await cards.evaluateAll((items) => items.map(({ id }) => id)),
    ["getting-started-home", "agent-setup", "knowledge-base-search"]);
  const search = setup.getByRole("region", { name: "Knowledge base search" });
  await search.getByText("Search uses the local knowledge base by default.").waitFor();
  const searchBox = await search.boundingBox();
  assert.ok(searchBox && searchBox.y + searchBox.height <= 900, "all three collapsed cards fit in the first view");
  assert.equal(await setup.locator("#agent-setup-controls").isVisible(), false);
  assert.equal(await setup.locator("#knowledge-search-form").isVisible(), false);
  assert.equal(await setup.locator("#continue-to-capture").isVisible(), false);

  await activate(page, "#choose-folder");
  await setup.locator("#home-folder-status").filter({ hasText: "Folder selection was canceled" }).waitFor();
  await focused(page, "#choose-folder");
  assert.equal(await setup.locator("#continue-to-capture").isVisible(), false);
  await page.evaluate(() => {
    const [port] = fixture.ports;
    const postMessage = port.postMessage;
    port.postMessage = (request) => {
      if (request.type !== "choose_folder") return postMessage(request);
      fixture.requests.push(structuredClone(request));
      queueMicrotask(() => port.onMessage.fire({
        type: "folder_chosen", protocol_version: request.protocol_version, request_id: request.request_id,
        path: "/fixture-home", picker_token: "fixture-home-grant",
      }));
    };
  });
  await activate(page, "#choose-folder");
  await setup.locator("#home-folder-status").filter({ hasText: "Home folder saved" }).waitFor();
  await setup.locator("#continue-to-capture:enabled").waitFor();
  await focused(page, "#continue-to-capture");
  await page.keyboard.press("Enter");
  await page.locator('#settings-link-capture[aria-current="page"]').waitFor();
  await focused(page, "#settings-capture-heading");
  assert.equal(await page.evaluate(() => fixture.config.storage.root), "/fixture-home");
  const relevant = await page.evaluate(() => fixture.requests
    .filter(({ type }) => ["update_config", "set_up_harness", "set_knowledge_search"].includes(type))
    .map(({ type, picker_token }) => [type, picker_token]));
  assert.deepEqual(relevant, [["update_config", "fixture-home-grant"]]);
  await page.goBack();
  await setup.waitFor();
  await focused(page, "#settings-getting-started-heading");
});

test("Getting Started shares the search form, consent, and agent fields with their Settings sections", async (t) => {
  const page = await browserFixture(t, "options", "configured", { hash: "#getting-started" });
  if (!page) return;
  await activate(page, "#toggle-search-setup");
  await page.locator("#knowledge-search-url").fill("https://knowledge.example.test/search");
  await activate(page, page.getByText("Connection options", { exact: true }));
  await activate(page, "#knowledge-search-post", "Space");
  await activate(page, "#toggle-agent-setup");
  await activate(page, "#detect-harnesses");
  await page.locator("#test-harness:enabled").waitFor();
  await page.locator("#harness-timeout").fill("17");
  await activate(page, "#settings-link-ai");
  assert.equal(await page.locator("#settings-ai #harness-timeout").inputValue(), "17");
  assert.match(await page.locator("#settings-ai #agent-setup-status").textContent(), /^Found /);
  await page.evaluate(() => { location.hash = "#knowledge-base-search"; });
  await page.locator("#settings-folders #knowledge-search-form").waitFor();
  await focused(page, "#knowledge-base-search");
  await page.keyboard.press("Tab");
  await focused(page, "#knowledge-search-url");
  assert.equal(await page.locator("#knowledge-search-url").inputValue(), "https://knowledge.example.test/search");
  assert.equal(await page.locator("#knowledge-search-post").isChecked(), true);
  await activate(page, "#settings-link-getting-started");
  assert.equal(await page.locator("#settings-getting-started #knowledge-search-post").isChecked(), true);
  assert.equal(await page.locator("#settings-getting-started #harness-timeout").inputValue(), "17");
  assert.equal(await page.locator("#knowledge-search-url").count(), 1);
  assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) =>
    ["update_config", "set_up_harness", "set_knowledge_search"].includes(type))), false);
});

test("The first-run redirect respects a destination chosen while the host connects", async (t) => {
  const page = await browserFixture(t, "options", "setup", { holdHello: true });
  if (!page) return;
  await page.waitForFunction(() => typeof fixture.releaseHello === "function");
  await activate(page, "#settings-link-folders");
  await page.evaluate(() => fixture.releaseHello());
  await page.locator("#choose-folder:enabled").waitFor();
  assert.equal(new URL(page.url()).hash, "#folders");
  await focused(page, "#settings-folders-heading");
  assert.equal(await page.locator("#settings-getting-started").isVisible(), false);
});

test("Getting Started leaves the site address focused if the user began typing before the host connected", async (t) => {
  const page = await browserFixture(t, "options", "setup", { holdHello: true });
  if (!page) return;
  await page.waitForFunction(() => typeof fixture.releaseHello === "function");
  const address = "https://work.example/items/42";
  await page.locator("#site-origin").fill(address);
  await page.evaluate(() => fixture.releaseHello());
  await page.locator("#choose-capture-folder:enabled").waitFor();
  await focused(page, "#site-origin");
  assert.equal(await page.locator("#site-origin").inputValue(), address);
  assert.equal(await page.locator('#settings-link-capture[aria-current="page"]').count(), 1);
});

test("Clearing an edited site address during startup still leaves the user in Capture", async (t) => {
  const page = await browserFixture(t, "options", "setup", { holdHello: true });
  if (!page) return;
  await page.waitForFunction(() => typeof fixture.releaseHello === "function");
  const address = page.locator("#site-origin");
  await address.fill("https://work.example/items/42");
  await address.clear();
  await page.keyboard.press("Tab");
  assert.equal(await address.evaluate((input) => document.activeElement === input), false);
  await page.evaluate(() => fixture.releaseHello());
  await page.locator("#choose-folder:enabled").waitFor({ state: "attached" });
  assert.equal(await page.locator('#settings-link-capture[aria-current="page"]').count(), 1);
  assert.equal(await address.inputValue(), "");
});

test("AI & summaries shows the agent warning before the user changes automatic summaries", async (t) => {
  const page = await browserFixture(t, "options", "configured", { hash: "#ai" });
  if (!page) return;
  await page.locator("#save-auto-summary:enabled").waitFor();
  await page.locator("#harness-warning").filter({ hasText: "full access to your files" }).waitFor();
  assert.equal(await page.locator("#test-harness").isVisible(), false);
  assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "discover_harnesses")), false);
});

test("The search deep link opens its form on a first-run install", async (t) => {
  const page = await browserFixture(t, "options", "setup", { hash: "#knowledge-base-search" });
  if (!page) return;
  await page.locator("#settings-folders #knowledge-search-url:enabled").waitFor();
  await focused(page, "#knowledge-base-search");
  assert.equal(new URL(page.url()).hash, "#knowledge-base-search");
  await page.keyboard.press("Tab");
  await focused(page, "#knowledge-search-url");
});

test("Settings sections have history, keyboard focus, and a single live draft", async (t) => {
  const page = await browserFixture(t, "options", "configured", { viewport: { width: 1024, height: 900 } });
  if (!page) return;
  const nav = page.getByRole("navigation", { name: "Settings sections" });
  assert.equal(await nav.locator('[aria-current="page"]').textContent(), "Capture");
  await page.locator("#site-origin").fill("https://docs.google.com/document/d/example/edit");
  await page.locator('[data-site-bundle="true"]').waitFor();

  for (const section of ["getting-started", "folders", "ai", "tasks", "diagnostics"]) {
    await activate(page, `#settings-link-${section}`);
    await nav.locator(`#settings-link-${section}[aria-current="page"]`).waitFor();
    await focused(page, `#settings-${section}-heading`);
    assert.equal(await nav.locator('[aria-current="page"]').count(), 1);
    assert.equal(await page.locator(`.settings-content > section:visible`).count(), 1);
    assert.equal(await page.locator("#site-origin").isVisible(), false);
    assert.equal(new URL(page.url()).hash, `#${section}`);
    await audit(t, page, `options/${section}`);
  }

  await page.goBack();
  await nav.locator('#settings-link-tasks[aria-current="page"]').waitFor();
  await focused(page, "#settings-tasks-heading");
  await page.goForward();
  await nav.locator('#settings-link-diagnostics[aria-current="page"]').waitFor();
  await focused(page, "#settings-diagnostics-heading");
  await activate(page, "#settings-link-capture");
  await nav.locator('#settings-link-capture[aria-current="page"]').waitFor();
  await focused(page, "#settings-capture-heading");
  assert.equal(await page.locator("#site-origin").inputValue(), "https://docs.google.com/document/d/example/edit");
  assert.equal(await page.evaluate(() => fixture.requests.filter(({ type }) => type === "get_config").length), 1);
});

for (const handoff of ["draft", "adapter-review"]) {
  const settingsHandoffFixture = (draftId) => {
    const draft = draftHandoff(draftId, settingsAdapter.origin, [settingsAdapter], [], [], Date.now());
    const review = { adapter: [settingsAdapter.origin, settingsAdapter.type, settingsAdapter.id], rule: null };
    return {
      hash: handoff === "draft" ? `#draft=${draft.id}` : `#adapter-review=${encodeURIComponent(JSON.stringify(review))}`,
      config: { adapters: { format: 1, artifacts: [settingsAdapter] } },
      sessionStorageSeed: { [handoffKey(draft.id)]: draft },
    };
  };
  test(`The ${handoff} link opens a visible capture editor and consumes the handoff`, async (t) => {
    const page = await browserFixture(t, "options", "configured", settingsHandoffFixture("settings-fixture"));
    if (!page) return;
    await focused(page, "#adapter-editor-heading");
    assert.equal(await page.locator('#settings-link-capture[aria-current="page"]').count(), 1);
    assert.equal(new URL(page.url()).hash, "#capture");
    assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "update_config")), false);
    await page.keyboard.press("Escape");
    await focused(page, "#new-adapter");
    await page.reload();
    await page.locator("#new-adapter:enabled").waitFor();
    assert.equal(await page.locator("#adapter-editor").isVisible(), false);
  });

  test(`The ${handoff} link survives section navigation before the host connects`, async (t) => {
    const page = await browserFixture(t, "options", "configured", {
      ...settingsHandoffFixture("settings-startup"), holdHello: true,
    });
    if (!page) return;
    await page.waitForFunction(() => typeof fixture.releaseHello === "function");
    await activate(page, "#settings-link-folders");
    await page.locator("#settings-folders-heading").waitFor();
    await page.evaluate(() => fixture.releaseHello());
    await page.locator("#adapter-editor:not([hidden])").waitFor({ state: "attached" });
    assert.equal(new URL(page.url()).hash, "#folders");
    await focused(page, "#settings-folders-heading");
    await page.goBack();
    await page.locator("#adapter-editor-heading").waitFor();
    await focused(page, "#adapter-editor-heading");
    assert.equal(new URL(page.url()).hash, "#capture");
    assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "update_config")), false);
    await page.keyboard.press("Escape");
    await page.reload();
    await page.waitForFunction(() => typeof fixture.releaseHello === "function");
    await page.evaluate(() => fixture.releaseHello());
    await page.locator("#new-adapter:enabled").waitFor();
    assert.equal(await page.locator("#adapter-editor").isVisible(), false);
    assert.equal(await page.locator("#status").textContent(), "");
  });
}

test("A delayed capture draft stays ready until the user returns to Capture", async (t) => {
  const draft = draftHandoff("settings-delayed", settingsAdapter.origin, [settingsAdapter], [], [], Date.now());
  const key = handoffKey(draft.id);
  const page = await browserFixture(t, "options", "configured", {
    hash: `#draft=${draft.id}`, sessionStorageSeed: { [key]: draft }, holdSessionKey: key,
  });
  if (!page) return;
  await page.waitForFunction(() => typeof fixture.releaseSessionRead === "function");
  await activate(page, "#settings-link-folders");
  await page.locator("#settings-folders-heading").waitFor();
  await page.evaluate(() => fixture.releaseSessionRead());
  await page.locator("#adapter-editor:not([hidden])").waitFor({ state: "attached" });
  assert.equal(await page.locator("#adapter-editor").isVisible(), false);
  await focused(page, "#settings-folders-heading");
  await activate(page, "#settings-link-capture");
  await page.locator("#adapter-editor-heading").waitFor();
  await focused(page, "#adapter-editor-heading");
  assert.equal(await page.evaluate(() => fixture.heldSessionReads), 1);
  assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "update_config")), false);
  await page.keyboard.press("Escape");
  await focused(page, "#new-adapter");
});

for (const finish of ["save", "cancel"]) {
  test(`A delayed draft waits for ${finish} of an open capture rule edit`, async (t) => {
    const draft = draftHandoff("settings-queued", settingsAdapter.origin, [settingsAdapter], [], [], Date.now());
    const key = handoffKey(draft.id);
    const page = await browserFixture(t, "options", "configured", {
      hash: `#draft=${draft.id}`, sessionStorageSeed: { [key]: draft }, holdSessionKey: key,
    });
    if (!page) return;
    await page.waitForFunction(() => typeof fixture.releaseSessionRead === "function");
    await activate(page, "#new-adapter");
    const manualRule = JSON.stringify({ ...settingsAdapter, origin: "https://manual.example" });
    await page.locator("#adapter-json").fill(manualRule);
    await activate(page, "#settings-link-folders");
    await page.locator("#settings-folders-heading").waitFor();
    await page.evaluate(() => fixture.releaseSessionRead());
    await page.waitForFunction(async (storageKey) => !(storageKey in await chrome.storage.session.get(null)), key);
    await focused(page, "#settings-folders-heading");
    await activate(page, "#settings-link-capture");
    await page.locator("#adapter-editor-heading").waitFor();
    assert.equal(await page.locator("#adapter-json").inputValue(), manualRule);
    assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "update_config")), false);

    if (finish === "save") await activate(page, "#save-adapter");
    else await activate(page, "#cancel-adapter");
    await page.getByRole("heading", { name: "Review drafted capture rules for work.example" }).waitFor();
    await focused(page, "#adapter-editor-heading");
    assert.equal(await page.evaluate(() => fixture.heldSessionReads), 1);
    const saved = finish === "save";
    assert.equal(await page.evaluate(() => fixture.requests.filter(({ type }) => type === "update_config").length), saved ? 1 : 0);
    assert.deepEqual(await page.evaluate(() => fixture.config.adapters.artifacts.map(({ origin }) => origin)),
      saved ? ["https://manual.example"] : []);
    await page.keyboard.press("Escape");
    await focused(page, "#new-adapter");
  });
}

test("Diagnostics keeps a delayed maintenance conflict beside its action", async (t) => {
  const page = await browserFixture(t, "options", "configured", { hash: "#diagnostics" });
  if (!page) return;
  await page.evaluate(() => {
    const [port] = fixture.ports;
    const postMessage = port.postMessage;
    port.postMessage = (request) => {
      if (request.type !== "refresh_artifacts") return postMessage(request);
      fixture.completeMaintenance = () => port.onMessage.fire({
        type: "artifacts_refreshed", protocol_version: request.protocol_version, request_id: request.request_id,
        written: 0, unchanged: 4, conflicts: 1, conflict_paths: ["artifacts/work/item.md"],
      });
    };
  });
  await activate(page, "#refresh-artifacts");
  await page.locator("#maintenance-status").filter({ hasText: "Updating artifact files" }).waitFor();
  await page.waitForFunction(() => typeof fixture.completeMaintenance === "function");
  await activate(page, "#settings-link-ai");
  await page.locator("#settings-ai-heading").waitFor();
  await page.evaluate(() => fixture.completeMaintenance());
  await page.locator("#maintenance-status").filter({ hasText: /artifacts\/work\/item\.md/ }).waitFor({ state: "attached" });
  assert.equal(await page.getByText(/unowned path conflict/).isVisible(), false);
  await activate(page, "#settings-link-diagnostics");
  await page.locator("#maintenance-status").filter({ hasText: /unowned path conflict.*artifacts\/work\/item\.md/ }).waitFor();
  assert.equal(await page.locator("#refresh-artifacts").isEnabled(), true);
});

test("A folder repair result stays visible alongside the host configuration warning", async (t) => {
  const page = await browserFixture(t, "options", "folder-repair");
  if (!page) return;
  await page.locator("#settings-global-status").filter({ hasText: "Fixture home folder needs repair" }).waitFor();
  await activate(page, "#choose-capture-folder");
  await page.locator("#status").filter({ hasText: "Folder selection was canceled" }).waitFor();
  assert.equal(await page.locator("#settings-global-status").isVisible(), true);
});

test("Feedback leaves keyboard focus visible after scrolling in Folders", async (t) => {
  const page = await browserFixture(t, "options", "configured", { hash: "#folders", viewport: { width: 1024, height: 480 } });
  if (!page) return;
  await activate(page, "#choose-folder");
  await page.locator("#home-folder-status").filter({ hasText: "Folder selection was canceled" }).waitFor();
  await page.locator("#choose-folder").focus();
  const storageDetails = page.getByText("What Brauser stores here", { exact: true });
  await storageDetails.evaluate((node) => window.scrollBy(0, node.getBoundingClientRect().top - 24));
  await page.keyboard.press("Tab");
  assert.equal(await storageDetails.evaluate((node) => {
    const { x, y, height } = node.getBoundingClientRect();
    return document.activeElement === node && node.contains(document.elementFromPoint(x + 20, y + height / 2));
  }), true);
});

test("Moving a capture rule keeps its details and keyboard position", async (t) => {
  const adapters = [settingsAdapter, {
    ...settingsAdapter, type: "work.note", match: [{ path: "/notes/{id:int}" }], id: "work.note:{host}/{id}",
  }, {
    ...settingsAdapter, type: "work.record", match: [{ path: "/records/{id:int}" }], id: "work.record:{host}/{id}",
  }];
  const page = await browserFixture(t, "options", "configured", { config: { adapters: { format: 1, artifacts: adapters } } });
  if (!page) return;
  const cards = page.locator("#adapter-list .adapter-card");
  const item = cards.filter({ has: page.getByRole("heading", { name: settingsAdapter.type, exact: true }) });
  await activate(page, item.getByText("Rule details", { exact: true }));
  const moveLater = item.getByRole("button", { name: "Move down" });
  await activate(page, moveLater);
  await page.waitForFunction(() => fixture.config.adapters.artifacts[1]?.type === "work.item" &&
    document.activeElement?.dataset.offset === "1");
  assert.equal(await item.locator("details[open]").count(), 1);
  assert.equal(await cards.nth(1).getByRole("heading").textContent(), settingsAdapter.type);
});

test("Paused capture keeps the resume action and invalid rules require confirmation before reset", async (t) => {
  const paused = await browserFixture(t, "options", "configured", {
    config: { capture_enabled: false, adapters: { format: 1, artifacts: [settingsAdapter] } },
  });
  if (!paused) return;
  await paused.getByRole("heading", { name: "Capture paused", exact: true }).waitFor();
  assert.equal(await paused.locator("#resume-capture").isEnabled(), true);
  assert.equal(await paused.locator("#pause-capture").isVisible(), false);

  const repair = await browserFixture(t, "options", "adapter-repair");
  if (!repair) return;
  await activate(repair, "#go-to-rule-repair");
  await focused(repair, "#repair-adapters");
  await activate(repair, "#review-reset-adapters");
  await focused(repair, "#cancel-reset-adapters");
  assert.equal(await repair.locator("#reset-adapters").isVisible(), true);
  await repair.keyboard.press("Enter");
  await focused(repair, "#review-reset-adapters");
  assert.equal(await repair.locator("#reset-adapters").isVisible(), false);
  assert.equal(await repair.evaluate(() => fixture.requests.some(({ type }) => type === "update_config")), false);
});

test("The pause action can clear an enabled capture state with no rules", async (t) => {
  const page = await browserFixture(t, "options", "configured");
  if (!page) return;
  await page.getByRole("heading", { name: "No capture sites yet" }).waitFor();
  await activate(page, "#pause-capture");
  await page.waitForFunction(() => fixture.config.capture_enabled === false);
  assert.equal(await page.locator("#resume-capture").isVisible(), false);
});

test("Pause stays available if a pending site removal cannot be saved", async (t) => {
  const other = { ...settingsAdapter, origin: "https://other.example" };
  const page = await browserFixture(t, "options", "configured", {
    config: { adapters: { format: 1, artifacts: [settingsAdapter, other] } },
    holdHello: true, workerStatus: { pending_removals: [other.origin] },
  });
  if (!page) return;
  await page.waitForFunction(() => typeof fixture.releaseHello === "function");
  await page.evaluate(() => {
    const [port] = fixture.ports;
    const postMessage = port.postMessage;
    port.postMessage = (request) => {
      if (request.type !== "update_config" || !request.config.capture_enabled) return postMessage(request);
      fixture.requests.push(structuredClone(request));
      setTimeout(() => port.onMessage.fire({
        type: "error", protocol_version: request.protocol_version, request_id: request.request_id,
        code: "internal", message: "Could not save configuration.",
      }), 0);
    };
    fixture.releaseHello();
  });
  await page.locator("#status").filter({ hasText: "Could not finish removing sites" }).waitFor();
  await page.getByRole("heading", { name: "Capture on · 2 sites" }).waitFor();
  await activate(page, "#pause-capture");
  await page.waitForFunction(() => fixture.config.capture_enabled === false);
});

for (const colorScheme of ["light", "dark"]) {
  test(`The management directory replaces the empty page view in ${colorScheme}`, async (t) => {
    const page = await browserFixture(t, "panel", "configured", {
      colorScheme, viewport: { width: 320, height: 660 }, runs: [task(1, "running")],
    });
    if (!page) return;
    const directory = page.getByRole("navigation", { name: "Brauser pages" });
    assert.equal(await directory.isVisible(), false);

    // Chrome may return the tab ID without a URL. The extension's top-level
    // context still identifies its own Stash page, including when it has a hash.
    await page.evaluate(() => {
      delete fixture.tab.url;
      chrome.runtime.getContexts = async (filter) => {
        if (filter.tabIds?.[0] !== fixture.tab.id || filter.frameIds?.[0] !== 0) return [];
        return [{ tabId: fixture.tab.id, documentUrl: chrome.runtime.getURL("stash.html#saved") }];
      };
      chrome.tabs.onActivated.fire({ tabId: fixture.tab.id, windowId: 1 });
    });
    await directory.waitFor();
    assert.equal(await directory.getByRole("button").count(), 5);
    const stash = directory.getByRole("button", { name: "Stash" });
    assert.equal(await stash.getAttribute("aria-current"), "page");
    assert.equal(await stash.getByText("Current page").isVisible(), true);
    assert.equal(await page.locator("#page-area").isVisible(), false);
    assert.equal(await page.locator("#page-note").isVisible(), false);
    assert.equal(await page.locator("#task-input").isVisible(), true);
    for (const data of ["Capture on · 0 configured sites", "9 artifacts in library", "0 pages to read", "1 active task"]) {
      await directory.getByText(data, { exact: true }).waitFor();
    }
    assert.equal(await page.evaluate(() => document.querySelector("#page-view").scrollWidth <= document.querySelector("#page-view").clientWidth), true);
    await audit(t, page, `panel/management-directory/${colorScheme}`);
    await page.setViewportSize({ width: 485, height: 760 });
    const settings = await directory.getByRole("button", { name: "Settings" }).boundingBox();
    const explorer = await directory.getByRole("button", { name: "Artifact Explorer" }).boundingBox();
    assert.equal(explorer.y, settings.y, "two cards fit on the first row when the panel is wide enough");
    assert.ok(explorer.x > settings.x);
    await activate(page, "#management-explorer");
    assert.equal(await page.evaluate(() => fixture.actions.includes(chrome.runtime.getURL("explorer.html"))), true);

    // An extension page with the same filename belongs to a different origin.
    await page.evaluate(() => {
      fixture.tab.url = "chrome-extension://another-extension/stash.html";
      chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
    });
    await page.locator("#page-unusable").waitFor();
    assert.equal(await directory.isVisible(), false);
    assert.equal(await page.locator("#page-note").isVisible(), false);

    await page.evaluate(() => {
      fixture.tab.url = chrome.runtime.getURL("tasks.html?source=directory#run");
      chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
    });
    await directory.getByRole("button", { name: "Tasks" }).and(page.locator('[aria-current="page"]')).waitFor();
    assert.equal(await stash.getAttribute("aria-current"), null);
  });
}

test("A note that failed to save remains recoverable below the directory", async (t) => {
  const page = await browserFixture(t, "panel");
  if (!page) return;
  await page.locator("#note-body").fill("Draft note to recover.");
  await page.evaluate(() => {
    fixture.noteSaveError = true;
    fixture.tab.url = chrome.runtime.getURL("options.html");
    chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
  });
  await page.getByRole("navigation", { name: "Brauser pages" }).waitFor();
  await page.locator("#note-conflict").waitFor();
  assert.equal(await page.locator("#note-body").isVisible(), false);
  assert.equal(await page.locator("#note-recovery-list textarea").inputValue(), "Draft note to recover.");
});

test("The Tasks card starts showing activity when a harness is configured with the panel open", async (t) => {
  const page = await browserFixture(t, "panel", "setup", { runs: [task(1, "running")] });
  if (!page) return;
  await page.evaluate(() => {
    fixture.tab.url = chrome.runtime.getURL("options.html");
    chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
  });
  const activity = page.locator("#management-tasks-data");
  await activity.filter({ hasText: "AI harness not set up" }).waitFor();
  assert.equal(await page.evaluate(() => fixture.requests.some(({ type }) => type === "list_runs")), false);

  await page.evaluate(async () => {
    fixture.config.agent = {
      harness: "codex", binary: "/fixture/codex", version: "1.0", timeout_secs: 600, probed_at: new Date().toISOString(),
    };
    fixture.revision = "2";
    await chrome.storage.local.set({
      brauser_policy_v1: {
        revision: fixture.revision, expires_at: Date.now() + 60_000, capture_enabled: fixture.config.capture_enabled,
        adapters: fixture.config.adapters, auto_summary: fixture.config.auto_summary,
      },
    });
  });
  await activity.filter({ hasText: "1 active task" }).waitFor();
});

test("Explorer browses a paused library without an agent and pages canonical artifacts", async (t) => {
  const page = await browserFixture(t, "explorer");
  if (!page) return;
  assert.equal(await page.evaluate(() => fixture.config.agent), null);
  assert.equal(await page.evaluate(() => fixture.config.capture_enabled), false);
  assert.equal(await page.locator(".explorer-row").count(), 8);
  await activate(page, "#explorer-more");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 9);
  assert.equal(await page.evaluate(() => document.activeElement?.dataset?.artifactId), "document:9", "final paging must transfer focus to the first appended artifact");
  const titles = await page.locator(".explorer-row").allTextContents();
  assert.equal(new Set(titles).size, 9);
  const requests = await page.evaluate(() => fixture.requests);
  assert.ok(requests.some((request) => request.type === "explore_artifacts" && request.page.offset === 8));
  assert.equal(requests.some((request) => ["start_run", "list_runs", "update_config", "check_agent"].includes(request.type)), false);
  const results = await audit(t, page, "explorer/paused-no-agent-paged");
  assert.deepEqual(results.incomplete.filter(({ id }) => id === "aria-prohibited-attr"), [], "the view controls need a permitted named group role");
});

test("Explorer lazy-loads each page at the end of the list and keeps the selection and scroll position", async (t) => {
  const page = await browserFixture(t, "explorer", "configured", {
    viewport: { width: 1200, height: 720 },
    explorerItems: Array.from({ length: 17 }, (_, n) => explorerArtifact(n + 1)),
  });
  if (!page) return;
  const list = page.getByRole("list", { name: "Captured artifacts" });
  const chosen = list.getByRole("button", { name: /Release evidence 2 / });
  await chosen.click();
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 2" }).waitFor();
  const offsets = () => page.evaluate(() => fixture.requests
    .filter(({ type }) => type === "explore_artifacts").map(({ page }) => page.offset));
  assert.equal(await list.getByRole("listitem").count(), 8);
  assert.deepEqual(await offsets(), [0]);

  const more = page.getByRole("button", { name: "Load more artifacts" });
  const scrollBeforeAppend = await more.evaluate((button) => {
    button.scrollIntoView({ block: "nearest" });
    return button.parentElement.scrollTop;
  });
  await page.locator("#explorer-status").filter({ hasText: "Showing 16 of 17" }).waitFor();
  assert.deepEqual(await offsets(), [0, 8]);
  assert.equal(await more.evaluate((button) => button.parentElement.scrollTop), scrollBeforeAppend);
  assert.equal(await chosen.evaluate((button) => button === document.activeElement), true);
  assert.equal(await chosen.getAttribute("aria-pressed"), "true");

  await more.evaluate((button) => button.scrollIntoView({ block: "nearest" }));
  await page.locator("#explorer-status").filter({ hasText: "Showing 17 of 17" }).waitFor();
  assert.deepEqual(await offsets(), [0, 8, 16]);
  assert.equal(await list.getByRole("listitem").count(), 17);
  assert.equal(await more.isVisible(), false);
  assert.equal(await page.locator("#explorer-detail h2").textContent(), "Release evidence 2");
  assert.equal(await chosen.evaluate((button) => button === document.activeElement), true);
});

test("Explorer resumes wheel paging after Tab and gives a focused pager's new rows the next keyboard stops", async (t) => {
  const page = await browserFixture(t, "explorer", "configured", {
    viewport: { width: 1200, height: 720 },
    explorerItems: Array.from({ length: 17 }, (_, n) => explorerArtifact(n + 1)),
  });
  if (!page) return;
  await page.evaluate(() => {
    const port = fixture.ports.at(-1);
    const post = port.postMessage;
    port.postMessage = (request) => {
      if (request.type === "explore_artifacts" && request.page.offset === 8) {
        fixture.releaseExplorerPage = () => post(request);
      } else post(request);
    };
  });
  const more = page.getByRole("button", { name: "Load more artifacts" });
  await activate(page, '.explorer-row[data-artifact-id="document:2"]', null);
  // Leave keyboard focus on a row, with the paging button already in view.
  await more.evaluate(async (button) => {
    button.scrollIntoView({ block: "nearest" });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.equal(await page.evaluate(() => fixture.releaseExplorerPage), undefined);
  const pane = await page.locator(".explorer-results-body").boundingBox();
  await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height / 2);
  await page.mouse.wheel(0, 200);
  await page.waitForFunction(() => typeof fixture.releaseExplorerPage === "function");

  await more.focus();
  await page.evaluate(() => fixture.releaseExplorerPage());
  await page.locator("#explorer-status").filter({ hasText: "Showing 16 of 17" }).waitFor();
  await focused(page, '.explorer-row[data-artifact-id="document:9"]');
  await page.keyboard.press("Tab");
  await focused(page, '.explorer-row[data-artifact-id="document:10"]');
});

test("Explorer lazy-loads when End scrolls from a keyboard-focused row", async (t) => {
  const page = await browserFixture(t, "explorer", "configured", { viewport: { width: 1200, height: 720 } });
  if (!page) return;
  const row = '.explorer-row[data-artifact-id="document:2"]';
  await activate(page, row, null);
  await page.keyboard.press("End");
  await page.locator("#explorer-status").filter({ hasText: "Showing 9 of 9" }).waitFor();
  await focused(page, row);
});

test("Explorer keeps filtered rows after a lazy-load conflict at narrow widths and resumes after refresh", async (t) => {
  const page = await browserFixture(t, "explorer", "configured", {
    viewport: { width: 640, height: 720 },
    explorerItems: Array.from({ length: 17 }, (_, n) => explorerArtifact(n + 1)),
  });
  if (!page) return;
  const status = page.locator("#explorer-status");
  const more = page.getByRole("button", { name: "Load more artifacts" });
  await page.getByRole("searchbox", { name: "Search captured artifacts" }).fill("evidence 1");
  await status.filter({ hasText: "Showing 8 of 9" }).waitFor();
  await page.evaluate(() => { fixture.explorerPageConflict = true; });
  await more.evaluate((button) => button.scrollIntoView({ block: "nearest" }));
  await status.filter({ hasText: "The captured library changed. Refresh Explorer to continue." }).waitFor();
  assert.equal(await page.locator(".explorer-row").count(), 8);
  assert.equal(await more.isVisible(), false);
  assert.equal(await page.evaluate(() => fixture.requests.filter(({ type, page }) =>
    type === "explore_artifacts" && page.offset !== 0).length), 1);

  await page.evaluate(() => { fixture.explorerPageConflict = false; });
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
  await status.filter({ hasText: "Showing 8 of 9" }).waitFor();
  await more.evaluate((button) => button.scrollIntoView({ block: "nearest" }));
  await status.filter({ hasText: "Showing 9 of 9" }).waitFor();
  assert.equal(await page.locator(".explorer-row").last().getAttribute("data-artifact-id"), "document:17");
});

test("The summary reader fills a narrow sidebar in both themes", async (t) => {
  for (const colorScheme of ["light", "dark"]) {
    const page = await browserFixture(t, "panel", "configured", {
      colorScheme, viewport: { width: 288, height: 640 }, summary: explorerArtifact(1).summary,
    });
    if (!page) return;
    await activate(page, "#page-summary-open");
    const reader = page.getByRole("dialog", { name: "Saved fixture title" });
    await reader.getByRole("heading", { name: "Key points" }).waitFor();
    const dimensions = await reader.evaluate((element) => [element.offsetWidth, element.offsetHeight]);
    assert.deepEqual(dimensions, [288, 640]);
    await audit(t, page, `panel/summary-reader-${colorScheme}`);
    await page.keyboard.press("Escape");
    await reader.waitFor({ state: "detached" });
    await focused(page, "#page-summary-open");
  }
});

test("Explorer binds saved-summary opening to the library being browsed", async (t) => {
  const page = await browserFixture(t, "explorer");
  if (!page) return;
  await page.evaluate(() => { fixture.revision = "2"; });
  await page.locator("#explorer-open-summary").click();
  await page.getByRole("dialog").getByRole("status").filter({ hasText: /changed|refresh/i }).waitFor();
  const request = await page.evaluate(() => fixture.requests.find((entry) => entry.type === "read_summary"));
  assert.equal(request.expected_revision, "1");
  assert.equal(await page.evaluate(() => fixture.actions.includes("summary-read")), false);
});

test("Explorer clears a filtered preview when newly saved metadata no longer matches", async (t) => {
  const page = await browserFixture(t, "explorer");
  if (!page) return;
  await page.locator("#explorer-category").selectOption("Quality");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 5);
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 1" }).waitFor();
  await page.evaluate(() => { fixture.explorerItems[0].summary.category = "Operations"; });
  await page.locator('.explorer-row[data-artifact-id="document:1"]').click();
  await page.waitForFunction(() => !document.getElementById("explorer-detail").textContent.includes("Release evidence 1"));
  assert.match(await page.locator("#explorer-detail").textContent(), /changed|refresh/i);
  assert.equal(await page.locator(".explorer-connection").count(), 0);
  assert.equal(await page.locator("#explorer-map-view").isDisabled(), true);
});

test("Explorer filters reconcile the preview and distinguish intentional navigation beyond filters", async (t) => {
  const page = await browserFixture(t, "explorer");
  if (!page) return;
  await page.locator("#explorer-category").selectOption("Operations");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 4);
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 2" }).waitFor();
  await page.locator("#explorer-category").selectOption("Quality");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 5);
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 1" }).waitFor();
  await page.locator('.explorer-connection[data-artifact-id="document:2"]').first().click();
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 2" }).waitFor();
  assert.match(await page.locator("#explorer-detail").textContent(), /outside|beyond/i);
  assert.equal(await page.locator(".explorer-row").count(), 5, "related navigation must not silently clear the category filter");
  await page.locator("#explorer-map-view").click();
  await page.locator("#explorer-map").waitFor();
  assert.ok(await page.locator("#explorer-map button").count() > 0);
  await audit(t, page, "explorer/connections-beyond-filters");
  await page.locator("#explorer-list-view").click();
  await page.locator("#explorer-search").fill("no matching captured artifact");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 0);
  assert.doesNotMatch(await page.locator("#explorer-detail").textContent(), /Release evidence 2/);
  assert.equal(await page.locator(".explorer-connection").count(), 0);
  await audit(t, page, "explorer/no-match-clears-preview");
});

test("Explorer renders hostile captured text literally and keeps unknown reading separate from unsummarized", async (t) => {
  const hostile = explorerArtifact(1, { title: '<img src="https://untrusted.invalid/x" onerror="alert(1)">' });
  const legacy = explorerArtifact(2);
  delete legacy.summary.read_scope;
  const page = await browserFixture(t, "explorer", "configured", {
    explorerItems: [hostile, legacy, explorerArtifact(3, { summary: null })],
  });
  if (!page) return;
  assert.ok((await page.locator(".explorer-row").first().textContent()).includes("<img"));
  assert.equal(await page.locator("#explorer-list img, #explorer-detail img").count(), 0);
  await page.locator("#explorer-reading").selectOption("unknown");
  await page.waitForFunction(() => document.querySelectorAll(".explorer-row").length === 1);
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 2" }).waitFor();
  await page.locator("#explorer-reading").selectOption("none");
  await page.locator("#explorer-detail h2").filter({ hasText: "Release evidence 3" }).waitFor();
  assert.equal(await page.locator("#explorer-open-summary").isVisible(), false);
  await audit(t, page, "explorer/unsummarized");
});

test("Explorer exposes an empty captured library without fabricating examples", async (t) => {
  const page = await browserFixture(t, "explorer", "configured", { explorerItems: [] });
  if (!page) return;
  assert.equal(await page.locator(".explorer-row").count(), 0);
  await page.locator("#explorer-empty").waitFor();
  assert.equal(await page.locator(".explorer-connection").count(), 0);
  await audit(t, page, "explorer/empty-library");
});

for (const colorScheme of ["light", "dark"]) {
  test(`Explorer keeps controls and preview reachable at wide and narrow widths in ${colorScheme}`, async (t) => {
    const longTitle = "UnbrokenArtifactTitle".repeat(10);
    const page = await browserFixture(t, "explorer", "configured", {
      colorScheme,
      viewport: { width: 1200, height: 720 },
      explorerItems: [explorerArtifact(1, { title: longTitle }), ...Array.from({ length: 8 }, (_, n) => explorerArtifact(n + 2))],
    });
    if (!page) return;
    const body = page.locator(".explorer-results-body");
    assert.equal(await body.evaluate((node) => node.scrollHeight > node.clientHeight), true);
    await body.evaluate((node) => { node.scrollTop = node.scrollHeight; });
    assert.equal(await page.locator("#explorer-search").evaluate((node) => node.getBoundingClientRect().top >= 0), true);
    assert.equal(await page.locator("#explorer-jump-preview").isVisible(), false);
    await page.setViewportSize({ width: 320, height: 640 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true);
    await activate(page, "#explorer-jump-preview", "Enter");
    await focused(page, "#explorer-detail h2");
    assert.equal(await page.locator("#explorer-detail h2").textContent(), longTitle);
    await audit(t, page, `explorer/narrow-preview/${colorScheme}`);
  });
}

test("adapter repair exposes preserved values, match preview and keyboard cancellation", async (t) => {
  const page = await browserFixture(t, "options", "adapter-repair");
  if (!page) return;
  const open = page.locator("#repair-adapters");
  await open.click();
  const original = page.locator("#adapter-repair-original");
  await original.waitFor();
  assert.equal(await original.getAttribute("readonly"), "");
  assert.match(await original.inputValue(), /future_mode/);
  const replacement = JSON.stringify({ format: 1, artifacts: [{
    type: "work.item", origin: "https://work.example", match: [{ path: "/items/{id:int}" }], id: "work.item:{host}/{id}",
  }] });
  await page.locator("#adapter-repair-json").fill(replacement);
  await page.locator("#adapter-repair-url").fill("https://work.example/items/42");
  await page.locator("#adapter-repair-preview").getByText(/Example:.*work.item:work.example\/42/).waitFor();
  assert.equal(await page.locator("#adapter-repair-save").isEnabled(), true);
  await audit(t, page, "options/adapter-repair");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#adapter-repair").isVisible(), false);
  assert.equal(await open.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("Enter");
  await page.locator("#adapter-repair-json").fill(replacement);
  await page.locator("#adapter-repair-save").click();
  await page.locator("#status").filter({ hasText: /Adapter document replaced/ }).waitFor();
  assert.equal(await page.locator("#adapter-repair").isVisible(), false);
  assert.equal(await page.locator("#new-adapter").evaluate((node) => node === document.activeElement), true);
  assert.equal(await page.evaluate(() => window.fixture.config.capture_enabled), true);
  assert.equal(await page.evaluate(() => window.fixture.requests.filter(({ type }) => type === "replace_adapters").length), 1);
  await audit(t, page, "options/adapter-repaired");
});

test("Tasks listbox keeps named groups and valid children through filtering", async (t) => {
  const today = new Date();
  today.setHours(12, 0, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(yesterday.getDate() - 1);
  const page = await browserFixture(t, "tasks", "configured", { runs: [
    task(1, "running"),
    { ...task(2), created_at: today.toISOString() },
    { ...task(3), created_at: yesterday.toISOString() },
  ] });
  if (!page) return;
  const list = page.getByRole("listbox", { name: "Tasks", exact: true });
  for (const name of ["Running", "Today", "Yesterday"]) {
    assert.equal(await list.getByRole("group", { name, exact: true }).getByRole("option").count(), 1);
  }
  assert.equal(await list.getByRole("heading").count(), 0, "group labels must not add heading children to the listbox");
  const grouped = await audit(t, page, "tasks/named-groups");
  assert.ok(grouped.passes.some(({ id, nodes }) => id === "aria-required-children" && nodes.some(({ target }) => target.includes("#tasks-list"))), "the populated listbox's child roles must be checked and pass");
  await page.getByRole("searchbox", { name: "Search tasks" }).fill("no matching task");
  await page.getByText("No tasks match.", { exact: true }).waitFor();
  assert.equal(await list.isVisible(), false, "an empty listbox must not be exposed");
  assert.equal(await page.locator("#tasks-detail").isVisible(), true);
  assert.equal(await list.getByRole("option").count(), 0);
  await audit(t, page, "tasks/filtered-empty");
  await page.getByRole("searchbox", { name: "Search tasks" }).fill("");
  assert.equal(await list.isVisible(), true);
  assert.equal(await list.getByRole("option").count(), 3);
  await audit(t, page, "tasks/filter-cleared");
});

for (const state of ["disconnected", "error"]) {
  test(`Tasks ${state} warning stays readable when the theme changes`, async (t) => {
    const page = await browserFixture(t, "tasks", state);
    if (!page) return;
    for (const colorScheme of ["light", "dark", "light"]) {
      await setFixtureTheme(page, colorScheme);
      // An implicit browser canvas is transparent to contrast checkers. The
      // product must paint an opaque, theme-aware background for its text.
      const background = await page.locator("body").evaluate((body) => getComputedStyle(body).backgroundColor);
      assert.match(background, /^rgb\(/, `expected an opaque ${colorScheme} canvas, got ${background}`);
      const results = await audit(t, page, `tasks/${state}/theme-change/${colorScheme}`);
      assert.ok(results.passes.some(({ id, nodes }) => id === "color-contrast" && nodes.some(({ target }) => target.includes("#tasks-status"))), "the warning's contrast must be measured and pass");
    }
  });
}

for (const colorScheme of ["light", "dark"]) {
  test(`panel ${colorScheme}: the redesigned header and page card have measured, passing contrast`, async (t) => {
    const page = await browserFixture(t, "panel", "configured", { colorScheme });
    if (!page) return;
    // The design's raised and inset surfaces stay solid behind text, so axe measures
    // every pair instead of leaving it for manual review.
    const background = await page.locator("body").evaluate((body) => getComputedStyle(body).backgroundColor);
    assert.match(background, /^rgb\(/, `expected an opaque ${colorScheme} canvas, got ${background}`);
    await page.locator("#artifact-status").filter({ hasText: "No summary yet" }).waitFor();
    const results = await audit(t, page, `panel/redesign/${colorScheme}`);
    assert.deepEqual(results.incomplete.filter(({ id }) => id === "color-contrast").flatMap(({ nodes }) => nodes.map(({ target }) => target)), [],
      "no panel text may sit on a surface axe cannot measure");
    const measured = results.passes.find(({ id }) => id === "color-contrast")?.nodes.map(({ target }) => String(target)) ?? [];
    for (const selector of ["#capture-pill-label", "#page-title", "#artifact-status", ".brand-mark"]) {
      assert.ok(measured.some((target) => target.includes(selector)), `${selector} contrast must be measured and pass`);
    }
    // Run is an icon-only button, which axe's text check skips: its arrow
    // (drawn in currentColor) needs 3:1 against the button (WCAG 1.4.11).
    const ratio = await page.locator("#task-run").evaluate((button) => {
      const rgb = (value) => value.match(/[\d.]+/g).slice(0, 3).map(Number);
      const luminance = (value) => {
        const [r, g, b] = rgb(value).map((channel) => {
          const c = channel / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const style = getComputedStyle(button);
      if (!/^rgb\(/.test(style.backgroundColor)) return 0;
      const [a, b] = [luminance(style.color), luminance(style.backgroundColor)].sort((x, y) => y - x);
      return (a + 0.05) / (b + 0.05);
    });
    assert.ok(ratio >= 3, `the Run arrow's contrast is ${ratio.toFixed(2)}:1, below 3:1`);
  });
}

async function shellPositions(page) {
  return page.evaluate(() => Object.fromEntries([".panel-header", ".panel-tabs", ".composer-dock"].map((selector) => {
    const rect = document.querySelector(selector).getBoundingClientRect();
    return [selector, { y: rect.y, height: rect.height }];
  })));
}

function assertStableShell(before, after) {
  for (const selector of Object.keys(before)) {
    for (const dimension of ["y", "height"]) {
      assert.ok(Math.abs(before[selector][dimension] - after[selector][dimension]) <= 1,
        `${selector} ${dimension} shifted: ${JSON.stringify({ before, after })}`);
    }
  }
}

async function assertFitsViewport(page, popover = null) {
  const layout = await page.evaluate((id) => {
    const rect = id ? document.getElementById(id).getBoundingClientRect() : null;
    return {
      viewport: { width: innerWidth, height: innerHeight },
      width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      popover: rect && { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
    };
  }, popover);
  assert.ok(layout.width <= layout.viewport.width, `horizontal overflow: ${JSON.stringify(layout)}`);
  if (layout.popover) {
    assert.ok(layout.popover.left >= 0 && layout.popover.right <= layout.viewport.width &&
      layout.popover.top >= 0 && layout.popover.bottom <= layout.viewport.height,
    `popover exceeds the viewport: ${JSON.stringify(layout)}`);
  }
}

test("the narrow panel keeps page details legible and reachable by keyboard", async (t) => {
  const page = await browserFixture(t, "panel", "configured", {
    viewport: { width: 320, height: 640 },
    pageTitle: "Plan the phased rollout and review the long reference " + "component".repeat(15),
    summary: {
      summarized_at: new Date().toISOString(),
      document_type: "Decision", category: "Cross-functional release and operations planning reference", importance: "medium",
      summary_path: "summaries/evidence.summary.md", harness: "codex",
      overview: "The team agreed to stage the rollout. ".repeat(6),
    },
  });
  if (!page) return;
  for (const label of ["Decision", "Medium importance"]) {
    const chip = page.locator("#page-summary-chips").getByText(label, { exact: true });
    await chip.waitFor();
    assert.equal(await chip.evaluate((element) => element.scrollWidth <= element.clientWidth), true,
      `${label} fits inside its chip`);
  }
  const shell = await shellPositions(page);
  const title = page.locator("#page-title");
  const clamped = await title.boundingBox();
  await activate(page, title, null);
  const expanded = await title.boundingBox();
  assert.ok(clamped && expanded && expanded.height > clamped.height, "keyboard focus reveals the full title");
  // Controls inside and below the card must stay put as focus moves off the title.
  await page.locator("#site-options > summary").click();
  assert.equal(await page.locator("#site-options[open]").count(), 1);
  await page.getByRole("button", { name: "Read summary" }).click();
  const reader = page.getByRole("dialog");
  await reader.getByRole("heading", { name: "Key points" }).waitFor();
  await page.keyboard.press("Escape");
  await reader.waitFor({ state: "detached" });
  await focused(page, "#page-summary-open");
  await activate(page, "#note-body", null);
  const [note, dock] = await Promise.all([page.locator("#note-body").boundingBox(), page.locator(".composer-dock").boundingBox()]);
  assert.ok(note && dock && note.y + note.height <= dock.y + 1,
    `the editor scrolls into view above the composer: ${JSON.stringify({ note, dock })}`);
  const handle = { x: note.x + note.width - 5, y: note.y + note.height - 5 };
  await page.mouse.move(handle.x, handle.y);
  await page.mouse.down();
  await page.mouse.move(handle.x, handle.y - 24);
  await page.mouse.up();
  assert.ok((await page.locator("#note-body").boundingBox())?.height < note.height, "the user can shrink the editor");
  assertStableShell(shell, await shellPositions(page));
  await assertFitsViewport(page);
});

for (const viewport of [{ width: 320, height: 640 }, { width: 420, height: 800 }]) {
  for (const colorScheme of ["light", "dark"]) {
    test(`sidebar zones stay fixed at ${viewport.width}×${viewport.height}, ${colorScheme}`, async (t) => {
      const page = await browserFixture(t, "panel", "configured", { colorScheme, viewport });
      if (!page) return;
      await page.locator("#task-run:enabled").waitFor();
      const [form, options, tasks, activity] = await Promise.all(
        ["#task-form", "#task-options-open", "#task-open", "#activity-open"].map((selector) => page.locator(selector).boundingBox()),
      );
      assert.ok(form && options && tasks && activity);
      assert.ok(Math.abs(options.y - tasks.y) <= 1 && Math.abs(tasks.y - activity.y) <= 1, "footer buttons share one row");
      assert.ok(options.x + options.width <= tasks.x && tasks.x + tasks.width <= activity.x, "Tasks sits between Options and Activity");
      const gap = tasks.y - (form.y + form.height);
      assert.ok(gap >= 0 && gap <= 10, `unexpected gap below the composer: ${gap}px`);
      const before = await shellPositions(page);
      const [nav, card, brand] = await Promise.all(
        [".panel-nav", "#page-area", ".brand-mark"].map((selector) => page.locator(selector).boundingBox()),
      );
      assert.ok(nav && card && brand);
      assert.equal(card.x, brand.x, "header and page share the same inset");
      assert.ok(Math.abs(card.x + card.width - form.x - form.width) <= 1, "the scrollbar gutter fits inside the end inset");
      assert.ok(card.y - (nav.y + nav.height) <= 12, "the page card starts directly below the navigation");
      assert.equal(await page.locator("#task-options").isVisible(), false);
      assert.equal(await page.locator("#panel-activity").isVisible(), false);
      await assertFitsViewport(page);
      const pageCardPositions = () => page.evaluate(() => {
        const card = document.querySelector("#page-area").getBoundingClientRect();
        const note = document.querySelector("#note-heading").getBoundingClientRect();
        return { cardTop: card.top, cardHeight: card.height, noteTop: note.top };
      });
      await page.locator("#artifact-status").filter({ hasText: "No summary yet" }).waitFor();
      const cardBefore = await pageCardPositions();
      await page.evaluate(() => {
        fixture.tab.url = "https://work.example/report";
        fixture.tab.title = "Saved report";
        const savedAt = new Date().toISOString();
        const localDate = savedAt.slice(0, 10);
        fixture.artifact = {
          artifact_id: "example:report", artifact_type: "work.report", title: fixture.tab.title, url: fixture.tab.url,
          first_seen: localDate, last_seen: localDate, focused_seconds: 240, background_seconds: 0,
          opens: 2, days_opened: 1, last_mode: null, why: null, linked_count: 0, within: null, contained: [], incoming_trails: [],
        };
        fixture.summary = {
          summarized_at: savedAt, document_type: "report", category: "Release planning", importance: "high",
          summary_path: "summaries/report.summary.md", harness: "codex", read_scope: "page_only",
          overview: "The team approved a phased release, with the first rollout scheduled after the final quality checks.",
        };
        chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
      });
      const openSummary = page.locator("#page-actions").getByRole("button", { name: "Read summary" });
      await openSummary.waitFor();
      await page.locator("#page-summary-text").filter({ hasText: /approved a phased release/ }).waitFor();
      await page.locator("#artifact-measures-short").filter({ hasText: "4m focused · 2 opens" }).waitFor();
      const [title, overview, metadata, action, note] = await Promise.all([
        page.locator("#page-title").boundingBox(), page.locator("#page-summary-text").boundingBox(),
        page.locator(".page-metadata").boundingBox(), openSummary.boundingBox(), page.locator("#note-body").boundingBox(),
      ]);
      assert.ok(title && overview && metadata && action && note);
      assert.ok(title.y + title.height <= overview.y && overview.y + overview.height <= metadata.y
        && metadata.y + metadata.height <= action.y, "the title, overview and metadata precede the action row");
      assert.ok(note.y > action.y + action.height && note.height >= 112, "the writing surface follows the card");
      assert.equal(await page.locator("#page-area").getByText("Release planning", { exact: true }).isVisible(), true);
      assert.equal(await page.locator("#page-source-host").textContent(), "work.example");
      const cardWithSummary = await pageCardPositions();
      assert.equal(cardWithSummary.cardTop, cardBefore.cardTop);
      assert.ok(cardWithSummary.cardHeight > cardBefore.cardHeight && cardWithSummary.noteTop > cardBefore.noteTop,
        "the card makes room for saved content and collapses when none is present");
      assertStableShell(before, await shellPositions(page));
      await assertFitsViewport(page);
      await audit(t, page, `panel/page-card/${viewport.width}/${colorScheme}`);
      await page.evaluate(() => {
        fixture.artifactError = true;
        fixture.tab.title = "Saved report updated";
        chrome.tabs.onUpdated.fire(fixture.tab.id, { title: fixture.tab.title }, fixture.tab);
      });
      await page.locator("#artifact-status").filter({ hasText: "Page details unavailable" }).waitFor();
      assert.equal(await page.locator("#page-summary-text").isVisible(), true);
      await page.evaluate(() => {
        fixture.artifactError = false;
        fixture.tab.url = "chrome://settings";
        fixture.tab.title = "Browser settings";
        chrome.tabs.onUpdated.fire(fixture.tab.id, { url: fixture.tab.url }, fixture.tab);
      });
      await page.locator("#page-unusable").waitFor();
      await page.locator("#artifact-status:empty[role=status]").waitFor();
      assert.equal(await page.locator("#page-summary-open").isVisible(), false);
      assert.equal(await page.locator("#page-actions").isVisible(), false);
      assert.equal(await page.locator("#page-note").isVisible(), false);
      await page.evaluate(() => {
        fixture.tab.url = "https://work.example/plain";
        fixture.artifact = fixture.summary = null;
      });
      await page.evaluate(() => {
        fixture.tab.title = "A long corporate knowledge page title with a deliberately unbroken identifier " + "x".repeat(160);
        chrome.tabs.onUpdated.fire(fixture.tab.id, { title: fixture.tab.title }, fixture.tab);
      });
      await page.locator("#page-title").filter({ hasText: "unbroken identifier" }).waitFor();
      assertStableShell(before, await shellPositions(page));
      await page.evaluate(() => {
        const now = new Date().toISOString();
        const run = document.createElement("div");
        run.className = "run-card";
        run.dataset.state = "running";
        for (const [className, text] of [
          ["run-card-title", "Layout check"], ["run-card-state", "Running"],
          ["run-card-stream", "A long retained output line\n".repeat(200)],
        ]) {
          const line = document.createElement(className === "run-card-stream" ? "pre" : "p");
          line.className = className;
          line.textContent = text;
          if (className === "run-card-stream") {
            line.tabIndex = 0;
            line.setAttribute("role", "region");
            line.setAttribute("aria-label", "Agent output");
          }
          run.append(line);
        }
        document.querySelector("#run-area").append(run);
        fixture.recentItems = [{
          artifact_id: "confluence:report", artifact_type: "confluence.page",
          title: "A knowledge page with enough detail in its title to wrap across two lines on a narrow sidebar",
          url: "https://knowledge.example/pages/42", local_date: now.slice(0, 10),
          focused_seconds: 720, background_seconds: 0, opens: 3,
          why: "Preparing a review with a long reference " + "r".repeat(120),
          summary: {
            summarized_at: now, document_type: "report", category: "Release planning",
            importance: "high", summary_path: "summaries/report.md", harness: "codex",
            overview: "A concise overview of the decisions and work still needed.", read_scope: "page_only",
          },
        }];
      });
      await page.locator("#summary-activity-label").filter({ hasText: "Layout check" }).waitFor({ state: "attached" });
      assertStableShell(before, await shellPositions(page));
      await enterPanelTab(page, "tab-recent");
      const recent = page.locator("#recent-list .recent-row");
      await recent.getByText("High importance", { exact: true }).waitFor();
      await recent.getByText("Agent read: browser page only", { exact: true }).waitFor();
      assert.equal(await recent.getByText("Release planning", { exact: true }).isVisible(), true);
      assert.equal(await recent.getByRole("button", { name: /^Open summary:/ }).isVisible(), true);
      assert.equal(await page.locator("#page-area").isVisible(), false);
      assert.equal(await page.locator("#task-open").isVisible(), true, "Tasks stays available on Recent");
      assertStableShell(before, await shellPositions(page));
      await assertFitsViewport(page);
      await audit(t, page, `panel/recent-metadata/${viewport.width}/${colorScheme}`);
      await enterPanelTab(page, "tab-page");
      await activate(page, "#task-options-open");
      assert.equal(await page.locator("#task-options").isVisible(), true);
      await assertFitsViewport(page, "task-options");
      assertStableShell(before, await shellPositions(page));
      await audit(t, page, `panel/options/${viewport.width}/${colorScheme}`);
      await page.keyboard.press("Escape");
      await focused(page, "#task-options-open");
      assert.equal(await page.locator("#task-options").isVisible(), false);
      await activate(page, "#activity-open");
      await activate(page, "#summary-activity-label");
      await assertFitsViewport(page, "panel-activity");
      assertStableShell(before, await shellPositions(page));
      await audit(t, page, `panel/activity/${viewport.width}/${colorScheme}`);
      // Clicking the page outside a native auto popover light-dismisses it.
      await page.locator("#tab-page").click();
      assert.equal(await page.locator("#panel-activity").isVisible(), false);
      assertStableShell(before, await shellPositions(page));
    });
  }
}

test("the 280px footer shows the Activity warning beside a running task count", async (t) => {
  const page = await browserFixture(t, "panel", "configured", {
    viewport: { width: 280, height: 640 },
    runs: [task(1, "running")],
    workerStatus: { overflow_count: 1 },
  });
  if (!page) return;
  const taskButton = page.getByRole("button", { name: "Tasks · 1 running ↗", exact: true });
  await taskButton.waitFor();
  assert.equal(await taskButton.getAttribute("title"), "Tasks · 1 running ↗");
  assert.equal((await taskButton.locator("#task-open-state").boundingBox()).width, 1);
  const activity = page.locator('#activity-open[data-tone="warning"]');
  await activity.waitFor();
  const { clientWidth, scrollWidth } = await activity.evaluate((button) => ({
    clientWidth: button.clientWidth, scrollWidth: button.scrollWidth,
  }));
  assert.ok(scrollWidth <= clientWidth, `the Activity warning needs ${scrollWidth}px and has ${clientWidth}px`);
  await assertFitsViewport(page);
});

test("a seeded serious violation fails the same gate used for every state", async (t) => {
  const page = await browserFixture(t, "panel");
  if (!page) return;
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.id = "seeded-unlabelled-button";
    document.querySelector("main").append(button);
  });
  const results = await new AxeBuilder({ page }).analyze();
  assert.ok(results.violations.some(({ id, nodes }) => id === "button-name" && nodes.some(({ target }) => target.includes("#seeded-unlabelled-button"))));
  assert.throws(() => assertAccessible(results));
});

test("Brauser defaults to dark and shares a saved theme across open views", async (t) => {
  const browser = await a11yBrowser(t);
  if (!browser) return;
  t.after(() => browser.close());
  const context = await browser.newContext({ colorScheme: "light", serviceWorkers: "block" });
  await routeFixturePages(t, context);

  const errors = [];
  t.after(() => assert.deepEqual(errors, []));
  const pages = await Promise.all(["panel", "options", "explorer", "stash", "tasks"].map(async (pageName) => {
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addInitScript(installChrome, { pageName, state: "configured", runs: [], pageUrl: PAGE_URL });
    await page.goto(`${ORIGIN}/${pageName}.html`);
    return page;
  }));
  const [panel, settings] = pages;
  await panel.setViewportSize({ width: 280, height: 660 });
  const panelToggle = panel.getByRole("button", { name: "Dark mode", pressed: true });
  assert.ok(await panelToggle.isVisible());
  const toggleBounds = await panelToggle.boundingBox();
  assert.ok(toggleBounds.x >= 0 && toggleBounds.x + toggleBounds.width <= 280);
  const readScheme = (page) => page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
  assert.deepEqual(await Promise.all(pages.map(readScheme)), Array(pages.length).fill("dark"));

  await activate(panel, panelToggle, "Space");
  await Promise.all(pages.map((page) => page.waitForFunction(() =>
    getComputedStyle(document.documentElement).colorScheme === "light")));
  await panel.reload();
  assert.equal(await readScheme(panel), "light");
  await panel.emulateMedia({ colorScheme: "dark" });
  assert.equal(await readScheme(panel), "light");
  assert.equal(await panel.getByRole("button", { name: "Dark mode", pressed: false }).getAttribute("title"), "Switch to dark mode");

  await activate(settings, settings.getByRole("button", { name: "Dark mode", pressed: false }));
  await Promise.all(pages.map((page) => page.waitForFunction(() =>
    getComputedStyle(document.documentElement).colorScheme === "dark")));
});
