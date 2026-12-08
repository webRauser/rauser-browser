import type { DocumentWorkspaceBatch, DocumentWorkspaceHit } from "../protocol/ts/generated.js";
import { changedDocumentViews, listDocumentViews, type DocumentView } from "./document-views.js";
import { safeExplorerUrl } from "./explorer-model.js";
import { HostClient, HostError, newRequestId, PROTOCOL_VERSION, UNSUPPORTED_REQUEST_TEXT } from "./native.js";
import { renderMarkdown } from "./summary-reader.js";

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const savedView = element<HTMLSelectElement>("saved-view");
const refresh = element<HTMLButtonElement>("workspace-refresh");
const status = element("workspace-status");
const workspace = element("workspace");
const matchGroups = {
  knowledge: { region: element("knowledge-results"), list: element("knowledge-list") },
  summary: { region: element("summary-results"), list: element("summary-list") },
};
const heading = element("preview-heading");
const path = element("preview-path");
const sourceLink = element<HTMLAnchorElement>("preview-source");
const previewStatus = element("preview-status");
const article = element("preview-document");
const host = new HostClient();
const rows = new Map<number, HTMLButtonElement>();

let views: DocumentView[] = [];
let activeView: DocumentView | undefined;
let searchGeneration = 0;
let readGeneration = 0;
let savedGeneration = 0;

function explain(error: unknown): string {
  if (error instanceof HostError && error.code === "invalid_request" && error.message === UNSUPPORTED_REQUEST_TEXT) {
    return "Update the Brauser native host to use Document Workspace.";
  }
  return error instanceof Error ? error.message : "Try refreshing the View.";
}

function resetMatches(): void {
  for (const group of Object.values(matchGroups)) {
    group.region.hidden = true;
    group.list.replaceChildren();
  }
  rows.clear();
  clearPreview("Select a match to read it.");
  heading.textContent = "Preview";
  path.hidden = true;
}

function clearPreview(message: string): void {
  readGeneration++;
  sourceLink.removeAttribute("href");
  sourceLink.hidden = article.hidden = true;
  article.replaceChildren();
  previewStatus.textContent = message;
}

async function preview(hit: DocumentWorkspaceHit, scanId: string): Promise<void> {
  clearPreview("Loading document…");
  const generation = readGeneration;
  for (const row of rows.values()) row.removeAttribute("aria-current");
  rows.get(hit.id)?.setAttribute("aria-current", "true");
  heading.textContent = hit.title;
  path.textContent = hit.path;
  path.hidden = false;

  try {
    const document = await host.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      id: hit.id, scan_id: scanId,
    }, "workspace_document");
    if (generation !== readGeneration) return;
    const url = document.source_url ? safeExplorerUrl(document.source_url) : null;
    if (url) {
      sourceLink.href = url;
      sourceLink.hidden = false;
    }
    renderMarkdown(article, document.body);
    article.hidden = false;
    article.closest(".reader-scroll")?.scrollTo(0, 0);
    previewStatus.textContent = document.truncated
      ? "Preview shows the first 128 KiB."
      : document.body.trim() ? "" : "This document has no text.";
  } catch (error) {
    if (generation === readGeneration) previewStatus.textContent = "Could not read the document. " + explain(error);
  }
}

function appendMatches(batch: DocumentWorkspaceBatch): void {
  for (const hit of batch.items) {
    if (rows.has(hit.id)) continue;
    const group = matchGroups[hit.kind];
    const li = document.createElement("li");
    const button = document.createElement("button");
    button.className = "match";
    button.type = "button";
    const title = document.createElement("strong");
    title.textContent = hit.title;
    const matchPath = document.createElement("span");
    matchPath.className = "document-path";
    matchPath.textContent = hit.path;
    button.append(title, matchPath);
    if (hit.snippet) {
      const snippet = document.createElement("span");
      snippet.className = "match-snippet";
      snippet.textContent = hit.snippet;
      button.append(snippet);
    }
    button.addEventListener("click", () => { void preview(hit, batch.scan_id); });
    rows.set(hit.id, button);
    li.append(button);
    group.list.append(li);
    group.region.hidden = false;
  }
}

function reportProgress(batch: DocumentWorkspaceBatch): void {
  const matches = rows.size === 1 ? "1 match" : rows.size + " matches";
  const count = matches + " · " + batch.checked + " files checked";
  const messages = [batch.complete ? count + "." : "Searching… " + count];
  if (batch.limited) messages.push("Showing the first 1,000 matches. Use a narrower query to see more specific results.");
  if (batch.knowledge_unavailable) messages.push("The knowledge base folder is unavailable. Check your folder in Settings.");
  if (batch.summaries_unavailable) messages.push("The Brauser summaries folder is unavailable.");
  if (batch.skipped) messages.push(batch.skipped + (batch.skipped === 1 ? " item could not be searched." : " items could not be searched."));
  status.textContent = messages.join(" ");
}

async function search(view: DocumentView): Promise<void> {
  const generation = ++searchGeneration;
  resetMatches();
  status.textContent = "Searching…";
  let scanId: string | null = null;
  try {
    while (generation === searchGeneration) {
      const batch: DocumentWorkspaceBatch = await host.call({
        type: "search_document_workspace", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
        query: view.query, scan_id: scanId,
      }, "document_workspace_batch");
      if (generation !== searchGeneration) return;
      if (scanId !== null && scanId !== batch.scan_id) throw new Error("The search changed. Refresh this View.");
      scanId = batch.scan_id;
      appendMatches(batch);
      reportProgress(batch);
      if (batch.complete) return;
      // Let navigation, preview clicks and a paint run between batches.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch (error) {
    if (generation === searchGeneration) status.textContent = "Search stopped. " + explain(error);
  }
}

function applyView(): void {
  const fragment = location.hash.slice(1);
  const view = views.find((item) => item.id === fragment);
  savedView.value = view?.id ?? "";
  refresh.disabled = workspace.hidden = view === undefined;
  if (view && (view.id !== activeView?.id || view.query !== activeView.query)) {
    activeView = view;
    void search(view);
  } else if (!view) {
    activeView = undefined;
    searchGeneration++;
    resetMatches();
    status.textContent = !views.length
      ? "Create a View in the Brauser sidebar to start searching."
      : fragment ? "That View isn’t available. Choose a saved View." : "Choose a saved View to search both libraries.";
  }
}

async function loadViews(): Promise<void> {
  const generation = ++savedGeneration;
  try {
    const available = await listDocumentViews();
    if (generation !== savedGeneration) return;
    views = available;
    savedView.replaceChildren(new Option("Choose a View", ""), ...views.map((view) => new Option(view.query, view.id)));
    savedView.disabled = views.length === 0;
    applyView();
  } catch {
    if (generation === savedGeneration) status.textContent = "Could not load saved Views. Reopen Document Workspace to retry.";
  }
}

savedView.addEventListener("change", () => { location.hash = savedView.value; });
refresh.addEventListener("click", () => { if (activeView) void search(activeView); });
window.addEventListener("hashchange", applyView);
chrome.storage.onChanged.addListener((changes, area) => {
  if (changedDocumentViews(changes, area)) void loadViews();
});
void loadViews();
