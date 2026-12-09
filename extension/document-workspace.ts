import type { DocumentWorkspaceBatch, DocumentWorkspaceHit, KnowledgeSearchHit, KnowledgeSearchStatus } from "../protocol/ts/generated.js";
import { changedDocumentViews, listDocumentViews, type DocumentView } from "./document-views.js";
import { safeExplorerUrl } from "./explorer-model.js";
import { knowledgeSearchUnsupported, readKnowledgeSearch } from "./knowledge-search-settings.js";
import { HostClient, HostError, newRequestId, PROTOCOL_VERSION, UNSUPPORTED_REQUEST_TEXT } from "./native.js";
import { renderMarkdown } from "./summary-reader.js";

function element<T extends HTMLElement>(id: string): T {
  return document.getElementById(id) as T;
}

const savedView = element<HTMLSelectElement>("saved-view");
const refresh = element<HTMLButtonElement>("workspace-refresh");
const status = element("workspace-status");
const providerStatus = element("workspace-provider-status");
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
const providerRows = new Set<HTMLButtonElement>();
let providerHost: HostClient | null = null;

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
  providerHost?.disconnect();
  providerHost = null;
  providerStatus.hidden = true;
  providerStatus.textContent = "";
  for (const group of Object.values(matchGroups)) {
    group.region.hidden = true;
    group.list.replaceChildren();
  }
  rows.clear();
  providerRows.clear();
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

function selectMatch(row: HTMLButtonElement, title: string, location: string): void {
  for (const item of rows.values()) item.removeAttribute("aria-current");
  for (const item of providerRows) item.removeAttribute("aria-current");
  row.setAttribute("aria-current", "true");
  heading.textContent = title;
  path.textContent = location;
  path.hidden = false;
}

function showSource(raw: string | null): void {
  const url = raw ? safeExplorerUrl(raw) : null;
  if (url) {
    sourceLink.href = url;
    sourceLink.hidden = false;
  }
}

async function preview(hit: DocumentWorkspaceHit, scanId: string, row: HTMLButtonElement): Promise<void> {
  clearPreview("Loading document…");
  const generation = readGeneration;
  selectMatch(row, hit.title, hit.path);

  try {
    const document = await host.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      id: hit.id, scan_id: scanId,
    }, "workspace_document");
    if (generation !== readGeneration) return;
    showSource(document.source_url);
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

function appendMatch(kind: keyof typeof matchGroups, hit: { title: string; snippet: string }, location: string): HTMLButtonElement {
  const group = matchGroups[kind];
  const li = document.createElement("li");
  const button = document.createElement("button");
  button.className = "match";
  button.type = "button";
  const title = document.createElement("strong");
  title.textContent = hit.title;
  const matchPath = document.createElement("span");
  matchPath.className = "document-path";
  matchPath.textContent = location;
  button.append(title, matchPath);
  if (hit.snippet) {
    const snippet = document.createElement("span");
    snippet.className = "match-snippet";
    snippet.textContent = hit.snippet;
    button.append(snippet);
  }
  li.append(button);
  group.list.append(li);
  group.region.hidden = false;
  return button;
}

function appendMatches(batch: DocumentWorkspaceBatch): void {
  for (const hit of batch.items) {
    if (rows.has(hit.id)) continue;
    const button = appendMatch(hit.kind, hit, hit.path);
    button.addEventListener("click", () => { void preview(hit, batch.scan_id, button); });
    rows.set(hit.id, button);
  }
}

function appendProviderMatch(hit: KnowledgeSearchHit, endpointHost: string): void {
  const button = appendMatch("knowledge", hit, endpointHost);
  providerRows.add(button);
  button.addEventListener("click", () => {
    clearPreview(hit.snippet ? "Excerpt from the search API." : "This result has no excerpt.");
    selectMatch(button, hit.title, endpointHost);
    showSource(hit.url);
    article.textContent = hit.snippet;
    article.hidden = !hit.snippet;
    article.closest(".reader-scroll")?.scrollTo(0, 0);
  });
}

async function searchProvider(view: DocumentView, settings: KnowledgeSearchStatus, generation: number): Promise<void> {
  let client: HostClient | null = null;
  providerStatus.hidden = false;
  providerStatus.textContent = "Searching the knowledge-base API…";
  try {
    client = new HostClient();
    providerHost = client;
    const endpointHost = new URL(settings.url ?? "").host;
    const response = await client.call({
      type: "search_knowledge_base", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      query: view.query, expected_revision: settings.revision,
    }, "knowledge_search_results");
    if (generation !== searchGeneration) return;
    for (const hit of response.items) appendProviderMatch(hit, endpointHost);
    const count = response.items.length;
    providerStatus.textContent = `${count} ${count === 1 ? "match" : "matches"} from ${endpointHost}.` +
      (response.limited ? " Showing the first 50 results." : "");
  } catch (error) {
    if (generation === searchGeneration) providerStatus.textContent = "Knowledge-base search failed. " + explain(error);
  } finally {
    client?.disconnect();
    if (providerHost === client) providerHost = null;
  }
}

function reportProgress(batch: DocumentWorkspaceBatch, summariesOnly: boolean): void {
  const label = summariesOnly ? "saved summary " : "";
  const matches = `${rows.size} ${label}${rows.size === 1 ? "match" : "matches"}`;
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
  let summariesOnly = false;
  try {
    const settings = await readKnowledgeSearch(host);
    if (generation !== searchGeneration) return;
    if (settings.url) {
      summariesOnly = true;
      void searchProvider(view, settings, generation);
    }
  } catch (error) {
    if (generation !== searchGeneration) return;
    if (!knowledgeSearchUnsupported(error)) {
      summariesOnly = true;
      providerStatus.hidden = false;
      providerStatus.textContent = "Knowledge-base search settings are unavailable. " + explain(error);
    }
  }
  let scanId: string | null = null;
  try {
    while (generation === searchGeneration) {
      const batch: DocumentWorkspaceBatch = await host.call({
        type: "search_document_workspace", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
        query: view.query, scan_id: scanId, ...(summariesOnly ? { summaries_only: true } : {}),
      }, "document_workspace_batch");
      if (generation !== searchGeneration) return;
      if (scanId !== null && scanId !== batch.scan_id) throw new Error("The search changed. Refresh this View.");
      scanId = batch.scan_id;
      appendMatches(batch);
      reportProgress(batch, summariesOnly);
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
window.addEventListener("pagehide", () => {
  searchGeneration++;
  providerHost?.disconnect();
  host.disconnect();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (changedDocumentViews(changes, area)) void loadViews();
});
void loadViews();
