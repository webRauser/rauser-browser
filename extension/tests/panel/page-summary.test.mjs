// Built side-panel tests: page summary. Run after build:extension;
// the fake DOM, Chrome, host and shared helpers are in ./harness.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  ARTICLE_URL, CAPTURING, PANEL_HTML, artifact, buttonIn, descendants, install, noteLoaded,
  recognized, settle, until,
} from "./harness.mjs";

// --- The page card (redesign, 2026-11-02) ----------------------------------

test("the page card shows a title and has no address or context editor", () => {
  assert.match(PANEL_HTML, /<h2 id="page-title" class="page-title" tabindex="0">/);
  assert.doesNotMatch(PANEL_HTML, /id="(?:page-url|artifact-why|save-why)"/);
  assert.match(PANEL_HTML, /<span id="page-glyph"[^>]*aria-hidden="true"/);
});

const SUMMARY = {
  summarized_at: "2026-10-27T10:00:00-07:00", document_type: "specification",
  category: "technical specification", importance: "high",
  summary_path: "summaries/2026-10-27 Spec.md", harness: "codex",
};

const HISTORY_UNAVAILABLE = {
  type: "artifact_result", recognized: false, artifact: null, summary: null, summary_unavailable: true,
};

const opensSummary = (request) => request.type === "read_summary"
  ? { type: "summary_read", source_url: request.url, title: "Saved title", body: "## Summary\n\nSaved details." }
  : null;

test("saved reading scope appears in This page and Recent independently of the overview", async () => {
  for (const [read_scope, label] of [
    [undefined, null], ["whole", "Agent read: whole artifact"],
    ["partial", "Agent read: part of the artifact"], ["page_only", "Agent read: browser page only"],
  ]) {
    for (const overview of [undefined, "<img src=x> Release tradeoffs."]) {
      const summary = { ...SUMMARY, ...(read_scope ? { read_scope } : {}), ...(overview ? { overview } : {}) };
      const page = await install({
        tab: { id: 1, url: ARTICLE_URL, title: "Article" },
        intercept: (request) => {
          if (request.type === "get_artifact") return {
            type: "artifact_result", recognized: false, artifact: null, summary: request.url === ARTICLE_URL ? summary : null,
          };
          if (request.type === "list_artifacts") return {
            type: "artifact_list_result", artifact_types: ["web.page"], truncated: false,
            items: [{ local_date: "2026-10-27", artifact_id: "web:a", artifact_type: "web.page", title: "Article",
              url: ARTICLE_URL, focused_seconds: 0, background_seconds: 0, opens: 0, why: null, summary }],
          };
          return opensSummary(request);
        },
      });
      await until(() => !page.el("page-summary").hidden, "the saved summary");
      assert.equal(page.el("page-summary-coverage").title, label ?? "");
      assert.equal(Boolean(page.el("page-summary-coverage").textContent), label !== null);
      assert.equal(page.el("page-summary-open").hidden, false);
      assert.equal(page.el("page-summary-text").textContent, overview ?? "specification · technical specification · high importance");
      page.el("tab-recent").click();
      await until(() => page.el("recent-list").textContent.includes("Open summary"), "Recent");
      const recent = page.el("recent-list").textContent;
      assert.equal(recent.includes("Agent read:"), label !== null);
      if (label) assert.ok(recent.includes(label));
      assert.ok(descendants(page.el("recent-list")).every((node) => node.tagName !== "IMG"));
      assert.equal(page.el("page-summary-text").children.length, 0);
      page.followLink("https://read.example/plain", "Plain");
      await until(() => page.el("page-summary").hidden, "clear the previous summary");
      assert.equal(page.el("page-summary-chips").children.length, 0);
      assert.equal(page.el("page-summary-coverage").textContent, "");
      assert.equal(page.el("page-summary-open").hidden, true);
    }
  }
});

test("page and Recent show the overview and type as literal text", async () => {
  const overview = '<img src="https://remote.example/pixel"> A decision on the launch.';
  const summary = { ...SUMMARY, overview };
  for (const recognizedPage of [false, true]) {
    const page = await install({
      tab: { id: 1, url: ARTICLE_URL, title: "Article" },
      intercept: (request) => {
        if (request.type === "get_artifact") return {
          ...(recognizedPage ? recognized(artifact("doc:a", "Article")) : { type: "artifact_result", recognized: false, artifact: null }),
          summary,
        };
        if (request.type === "list_artifacts") return {
          type: "artifact_list_result", artifact_types: ["web.page"], truncated: false,
          items: [{ local_date: "2026-10-27", artifact_id: "doc:a", artifact_type: "web.page", title: "Article",
            url: ARTICLE_URL, focused_seconds: 0, background_seconds: 0, opens: 0, why: null, summary }],
        };
        return opensSummary(request);
      },
    });
    await until(() => !page.el("page-summary").hidden, "the overview");
    // The overview is prose; its labels are chips, all literal text.
    assert.equal(page.el("page-summary-text").textContent, overview);
    assert.deepEqual(page.el("page-summary-chips").children.map((chip) => chip.textContent),
      ["specification", "technical specification", "High importance"]);
    assert.equal(page.el("page-summary-chips").children[2].dataset.tone, "high");
    assert.equal(page.el("page-summary-chips").children[2].title, "High importance");
    assert.equal(page.el("summarize-label").textContent, "Summarize again");
    assert.equal(page.el("summarize").dataset.place, "card");
    page.el("tab-recent").click();
    await until(() => page.el("recent-list").textContent.includes("Open summary"), "the Recent overview");
    assert.ok(page.el("recent-list").textContent.includes(overview));
    const labels = descendants(page.el("recent-list")).filter((node) => node.className === "tag");
    assert.deepEqual(labels.map((node) => node.textContent), ["specification", "technical specification", "High importance"]);
    assert.equal(labels[2].dataset.tone, "high", "importance keeps a text label and a color cue");
    assert.ok(descendants(page.el("recent-list")).every((node) => node.tagName !== "IMG"));
    assert.equal(page.el("page-summary-text").children.length, 0);
  }
});

test("an unrecognized page with a summary shows its line and opens it", async () => {
  let fail = false;
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => {
      if (request.type === "get_artifact") {
        return { type: "artifact_result", recognized: false, artifact: null, summary: SUMMARY };
      }
      if (request.type === "read_summary" && fail) return { type: "error", code: "conflict", message: "not a summary" };
      return opensSummary(request);
    },
  });
  await until(() => page.el("page-summary").hidden === false, "the page's summary line");
  assert.equal(page.el("page-summary-text").textContent, "specification · technical specification · high importance");
  assert.equal(page.el("artifact-card").hidden, true, "an unrecognized page has no artifact card");
  assert.equal(page.el("artifact-status").textContent, "No summary yet");

  page.el("page-summary-open").click();
  await until(() => page.sent("read_summary").length === 1, "read_summary");
  assert.equal(page.sent("read_summary")[0].url, ARTICLE_URL);
  assert.equal(page.sent("read_summary")[0].summary_path, SUMMARY.summary_path);

  const found = document.body.children.at(-1);
  await until(() => found.textContent.includes("Saved details."), "the saved summary body");
  assert.equal(found.children[0].children[2].href, ARTICLE_URL);
  found.close();
  fail = true;
  page.el("page-summary-open").click();
  await until(() => /Could not read the summary. not a summary/.test(document.body.textContent), "the open failure");
});

test("an unavailable history refresh retains the saved summary on an unrecognized page", async () => {
  let summary = { ...SUMMARY, overview: "Saved scheduling decision." };
  let historyUnavailable = false;
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => {
      if (request.type !== "get_artifact") return opensSummary(request);
      return historyUnavailable ? HISTORY_UNAVAILABLE
        : { type: "artifact_result", recognized: false, artifact: null, summary };
    },
  });
  await until(() => !page.el("page-summary-open").hidden, "the saved summary");
  historyUnavailable = true;
  page.followLink(ARTICLE_URL, "Article retitled");
  await until(() => page.el("artifact-status").dataset.state === "unavailable", "the history lookup failure");
  assert.equal(page.el("page-summary-text").textContent, summary.overview);
  assert.equal(page.el("page-summary-open").hidden, false);
  page.el("page-summary-open").click();
  await until(() => page.sent("read_summary").length === 1, "the retained summary opens");
  assert.equal(page.sent("read_summary")[0].summary_path, SUMMARY.summary_path);
  await until(() => document.body.textContent.includes("Saved details."), "the retained summary body");

  historyUnavailable = false;
  summary = { ...SUMMARY, overview: "Updated scheduling decision." };
  page.titleChanged("Article retitled");
  await until(() => page.el("page-summary-text").textContent === summary.overview, "the recovered summary history");
  assert.equal(page.el("artifact-status").dataset.state, "available");
});

test("unavailable history in another home clears the prior summary and artifact", async () => {
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept(request, state) {
      if (request.type !== "get_artifact") return opensSummary(request);
      return state.revision === "1" ? { ...recognized(artifact("doc:a", "Article")), summary: SUMMARY }
        : HISTORY_UNAVAILABLE;
    },
  });
  await until(() => !page.el("page-summary-open").hidden && !page.el("artifact-details").hidden, "the initial home");
  page.state.config.storage = { ...page.state.config.storage, root: "/other-home" };
  page.state.revision = "2";
  page.policyChanged();
  const blockedDuringReload = page.el("page-summary-open").disabled;
  page.el("page-summary-open").click();
  await until(() => page.el("artifact-status").dataset.state === "unavailable", "the new home lookup");
  assert.equal(page.el("page-summary-open").hidden, true);
  assert.equal(page.el("page-summary-text").textContent, "");
  assert.equal(page.el("artifact-details").hidden, true);
  assert.equal(blockedDuringReload, true);
  assert.equal(page.sent("read_summary").length, 0);
});

test("adapter removal clears recognized activity even while summary history is unavailable", async () => {
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept(request, state) {
      if (request.type !== "get_artifact") return opensSummary(request);
      return state.revision === "1" ? { ...recognized(artifact("doc:a", "Article")), summary: SUMMARY }
        : HISTORY_UNAVAILABLE;
    },
  });
  await until(() => !page.el("page-summary-open").hidden && !page.el("artifact-details").hidden, "the recognized summary");
  page.state.revision = "2";
  page.policyChanged();
  await until(() => page.el("artifact-status").dataset.state === "unavailable", "the unrecognized verdict");
  assert.equal(page.el("artifact-details").hidden, true);
  assert.equal(page.el("artifact-measures-short").textContent, "");
  assert.equal(page.el("page-summary-open").hidden, false);
});

test("a recognized page shows its adapter artifact's summary", async () => {
  // An adapter artifact with a summary and no measured activity yet.
  const summaryOnly = {
    ...artifact("doc:a", "Doc A"), first_seen: "2026-10-27", last_seen: "2026-10-27",
    focused_seconds: 0, background_seconds: 0, opens: 0, days_opened: 0,
  };
  const page = await install({
    tab: { id: 1, url: "https://docs.example/a", title: "A" },
    config: CAPTURING,
    intercept: (request) => request.type === "get_artifact"
      ? { ...recognized(summaryOnly), summary: { ...SUMMARY, document_type: "report", importance: "low" } }
      : opensSummary(request),
  });
  await until(() => !page.el("artifact-card").hidden, "the artifact card");
  assert.equal(page.el("artifact-card").hidden, false);
  assert.equal(page.el("artifact-measures").textContent, "No activity measured yet");
  assert.equal(page.el("page-summary").hidden, false);
  assert.equal(page.el("page-summary-text").textContent, "report · technical specification · low importance");
  page.el("page-summary-open").click();
  await until(() => page.sent("read_summary").length === 1, "read_summary");
  assert.equal(page.sent("read_summary")[0].url, "https://docs.example/a");
});

test("a page without a summary hides the line", async () => {
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => {
      if (request.type !== "get_artifact") return null;
      if (request.url.endsWith("/broken")) return { type: "error", code: "internal", message: "index busy" };
      return {
        type: "artifact_result", recognized: false, artifact: null,
        summary: request.url === ARTICLE_URL ? SUMMARY : null,
      };
    },
  });
  assert.equal(page.el("page-summary").hidden, true, "hidden before any lookup");
  await until(() => page.el("page-summary").hidden === false, "the summarized page's line");

  page.followLink("https://read.example/plain", "Plain");
  await until(() => page.sent("get_artifact").some((request) => request.url.endsWith("/plain")), "the next lookup");
  await until(() => page.el("page-summary").hidden === true, "the line to hide");
  assert.equal(page.el("page-summary-text").textContent, "");

  // A failed lookup for another page never shows the previous page's line.
  page.followLink(ARTICLE_URL, "Article");
  await until(() => page.el("page-summary").hidden === false, "the line again");
  page.followLink("https://read.example/broken", "Broken");
  await until(() => /unavailable: index busy/.test(page.el("artifact-status").textContent), "the lookup error");
  assert.equal(page.el("page-summary").hidden, true);
  page.el("page-summary-open").click();
  await settle();
  assert.equal(page.sent("read_summary").length, 0);
});

test("a summarized Recent row says so and renders agent text as text", async () => {
  const hostile = "<img src=https://evil.example/x.png>";
  const row = (title, url, summary) => ({
    local_date: "2026-10-27", artifact_id: `web:${title}`, artifact_type: "web.page", title, url,
    focused_seconds: 0, background_seconds: 0, opens: 0, why: null, summary,
  });
  const items = [
    row("<b>Spec</b>", "https://read.example/spec", { ...SUMMARY, document_type: hostile, importance: "medium" }),
    row("Plain page", "https://read.example/plain", null),
  ];
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => request.type === "list_artifacts"
      ? { type: "artifact_list_result", items, artifact_types: ["web.page"], truncated: false }
      : opensSummary(request),
  });
  await noteLoaded(page);
  page.el("tab-recent").click();
  await until(() => page.el("recent-list").textContent.includes("Plain page"), "the Recent rows");

  const [summarized, plain] = page.el("recent-list").children.filter((child) => child.tagName !== "H3");
  assert.ok(summarized.textContent.includes("<b>Spec</b>"));
  assert.ok(summarized.textContent.includes(hostile));
  assert.ok(summarized.textContent.includes("Medium importance"));
  assert.ok(!plain.textContent.includes("Open summary"));
  assert.equal(buttonIn(plain, "Open summary"), null);
  // Every piece of agent text is a text node, never markup.
  assert.ok(descendants(summarized).every((node) => !/^(IMG|B)$/.test(node.tagName)));

  // The button's accessible name says which row it opens.
  assert.equal(buttonIn(summarized, "Open summary").getAttribute("aria-label"), "Open summary: <b>Spec</b>");

  buttonIn(summarized, "Open summary").click();
  await until(() => page.sent("read_summary").length === 1, "read_summary");
  assert.equal(page.sent("read_summary")[0].url, "https://read.example/spec");
  // The row's own summary file, which the URL alone may no longer resolve to.
  assert.equal(page.sent("read_summary")[0].summary_path, SUMMARY.summary_path);
});

test("following a new tab clears the previous page's summary before its lookup returns", async () => {
  let release;
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => {
      if (request.type !== "get_artifact") return opensSummary(request);
      if (request.url === ARTICLE_URL) return { type: "artifact_result", recognized: false, artifact: null, summary: SUMMARY };
      return new Promise((resolve) => {
        release = () => resolve({ type: "artifact_result", recognized: false, artifact: null, summary: null });
      });
    },
  });
  await until(() => page.el("page-summary").hidden === false, "the page's summary line");
  page.followLink("https://read.example/slow", "Slow");
  await until(() => page.sent("get_artifact").some((request) => request.url.endsWith("/slow")), "the next lookup");
  await settle();
  // The lookup is still out: the previous page's line is gone already.
  assert.equal(page.el("page-summary").hidden, true);
  assert.equal(page.el("page-summary-text").textContent, "");
  page.el("page-summary-open").click();
  await settle();
  assert.equal(page.sent("read_summary").length, 0);
  release();
  await settle();
  assert.equal(page.el("page-summary").hidden, true);
});

test("host disconnect disables the page summary and clears Recent until reloaded", async () => {
  const items = [{
    local_date: "2026-10-27", artifact_id: "web:spec", artifact_type: "web.page", title: "Spec",
    url: "https://read.example/spec", focused_seconds: 0, background_seconds: 0, opens: 0, why: null,
    summary: SUMMARY,
  }];
  const page = await install({
    tab: { id: 1, url: ARTICLE_URL, title: "Article" },
    intercept: (request) => {
      if (request.type === "get_artifact") return { type: "artifact_result", recognized: false, artifact: null, summary: SUMMARY };
      if (request.type === "list_artifacts") return { type: "artifact_list_result", items, artifact_types: ["web.page"], truncated: false };
      return opensSummary(request);
    },
  });
  await until(() => page.el("page-summary").hidden === false, "the page's summary line");
  await noteLoaded(page);
  page.el("tab-recent").click();
  await until(() => page.el("recent-list").textContent.includes("Spec"), "the Recent row");
  const recentOpen = () => buttonIn(page.el("recent-list"), "Open summary");
  assert.equal(page.el("page-summary-open").disabled, false);
  assert.equal(recentOpen().disabled, false);

  page.hostExits();
  page.state.hostDead = true;
  page.titleChanged("Article (1)");
  await settle();
  page.titleChanged("Article (2)");
  await until(() => /unavailable/i.test(page.el("artifact-status").textContent), "the host-unavailable status");
  assert.equal(page.el("page-summary-open").disabled, true);
  // Recent's snapshot belongs to the exited host. Its rows and continuation
  // are discarded rather than leaving Open summary on stale results.
  assert.equal(recentOpen(), null);
  assert.equal(page.el("recent-more").hidden, true);

  // The host is back; the next page's calls reach it.
  page.state.hostDead = false;
  page.followLink("https://read.example/next", "Next");
  await until(() => page.el("page-summary-open").disabled === false, "Open summary to enable again");
  page.el("recent-reload").click();
  await until(() => recentOpen() !== null, "fresh Recent summary button");
  assert.equal(recentOpen().disabled, false);
  assert.deepEqual(page.sent("list_artifacts").at(-1).page, { offset: 0 });
});
