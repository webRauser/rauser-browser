import type {
  DocumentWorkspaceBatch, DocumentWorkspaceHit, KnowledgeSearchHit, KnowledgeSearchStatus,
  WorkspaceShortlistEntry,
} from "../protocol/ts/generated.js";
import { changedDocumentViews, listDocumentViews, type DocumentView } from "./document-views.js";
import { safeExplorerUrl } from "./explorer-model.js";
import { KNOWLEDGE_SEARCH_CHANGE_CHANNEL, knowledgeSearchUnsupported, readKnowledgeSearch } from "./knowledge-search-settings.js";
import { isPolicyLease, POLICY_STORAGE_KEY } from "./model.js";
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
const viewControls = element("view-controls");
const viewStatus = element("view-status");
const matches = element("matches");
const viewResultsScroll = element("view-results-scroll");
const shortlistButton = element<HTMLButtonElement>("open-shortlist");
const backToView = element<HTMLButtonElement>("back-to-view");
const shortlistPane = element("shortlist-pane");
const shortlistHeading = element("shortlist-heading");
const shortlistStatus = element("shortlist-status");
const shortlistList = element<HTMLUListElement>("shortlist-list");
const shortlistRetry = element<HTMLButtonElement>("shortlist-retry");
const reader = element("workspace-reader");
const matchGroups = {
  knowledge: { region: element("knowledge-results"), list: element("knowledge-list") },
  summary: { region: element("summary-results"), list: element("summary-list") },
};
const heading = element("preview-heading");
const path = element("preview-path");
const sourceLink = element<HTMLAnchorElement>("preview-source");
const previewStatus = element("preview-status");
const article = element("preview-document");
const keep = element<HTMLButtonElement>("workspace-keep");
const keepStatus = element("keep-status");
const backToShortlist = element<HTMLButtonElement>("back-to-shortlist");

const SHORTLIST_HASH = "#shortlist";
const SHORTLIST_CHANGE_CHANNEL = "brauser-document-workspace-shortlist-changed";
const PROFILE_KEY = "document-workspace-shortlist-profile-key";
const PROFILE_LOCK = "brauser-document-workspace-shortlist-profile";
const SHORTLIST_EMPTY = "Keep documents from a preview to find them here.";
const SHORTLIST_CHANGED = "Find it in a View, preview it, then choose Keep again.";
const SHORTLIST_UPDATE = "Update the Brauser native host to use Shortlist.";

const rows = new Map<number, HTMLButtonElement>();
const providerRows = new Set<HTMLButtonElement>();
const shortlistRows = new Map<string, HTMLLIElement>();
let viewHost: HostClient | null = null;
let providerHost: HostClient | null = null;
let shortlistHost: HostClient | null = null;
let settingsChanges: BroadcastChannel | null = null;
let shortlistChanges: BroadcastChannel | null = null;

let views: DocumentView[] = [];
let activeView: DocumentView | undefined;
let viewsDirty = true;
let parkedScroll: { generation: number; top: number } | null = null;
let showingShortlist = false;
let shortlistFocused = false;
let openedFromWorkspace = false;
let closed = false;
let searchGeneration = 0;
let readGeneration = 0;
let savedGeneration = 0;
let shortlistGeneration = 0;
let proofGeneration = 0;
let selectedShortlistId: string | null = null;
let keepProof: { profileKey: string; token: string } | null = null;
let oldPreviewHost = false;

function unsupported(error: unknown): boolean {
  return error instanceof HostError && error.code === "invalid_request" && error.message === UNSUPPORTED_REQUEST_TEXT;
}

function explain(error: unknown): string {
  if (unsupported(error)) {
    return "Update the Brauser native host to use Document Workspace.";
  }
  return error instanceof Error ? error.message : "Try refreshing the View.";
}

async function readProfileKey(): Promise<string> {
  const storage = chrome.storage.local;
  await storage.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
  return navigator.locks.request(PROFILE_LOCK, async () => {
    const key = (await storage.get(PROFILE_KEY))[PROFILE_KEY];
    if (typeof key === "string" && key.length === 64 && /^[0-9a-f]+$/.test(key)) return key;
    // A damaged key must not silently switch an existing profile to an empty list.
    if (key !== undefined) throw new Error("The Shortlist profile key is invalid.");
    const generated = Array.from(crypto.getRandomValues(new Uint8Array(32)),
      (byte) => byte.toString(16).padStart(2, "0")).join("");
    await storage.set({ [PROFILE_KEY]: generated });
    return generated;
  });
}

function viewClient(): HostClient {
  if (!viewHost) {
    viewHost = new HostClient();
    viewHost.onHostExit(() => {
      oldPreviewHost = false;
      const hadProof = keepProof !== null;
      discardKeep();
      if (hadProof) keepStatus.textContent = "The native host disconnected. Refresh this View and preview the document again.";
    });
  }
  return viewHost;
}

function shortlistClient(): HostClient {
  if (!shortlistHost) {
    shortlistHost = new HostClient();
    shortlistHost.onHostExit(() => {
      if (canDisplayShortlist()) failShortlist("The native host disconnected. Retry Shortlist to continue.");
    });
  }
  return shortlistHost;
}

function discardKeep(): void {
  proofGeneration++;
  keepProof = null;
  if (document.activeElement === keep) heading.focus({ preventScroll: true });
  keep.hidden = true;
  keep.removeAttribute("aria-disabled");
  keepStatus.textContent = "";
}

function resetMatches(): void {
  if (matches.contains(document.activeElement)) {
    (refresh.disabled ? shortlistButton : refresh).focus({ preventScroll: true });
  }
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
  if (!showingShortlist) clearPreview("Select a match to read it.");
}

function clearPreview(message: string): void {
  readGeneration++;
  discardKeep();
  if (document.activeElement === sourceLink || document.activeElement === backToShortlist) {
    heading.focus({ preventScroll: true });
  }
  selectedShortlistId = null;
  backToShortlist.hidden = true;
  heading.textContent = "Preview";
  path.textContent = "";
  path.hidden = true;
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

function showDocument(body: string, source: string | null, truncated: boolean): void {
  showSource(source);
  renderMarkdown(article, body);
  article.hidden = false;
  article.closest(".reader-scroll")?.scrollTo(0, 0);
  previewStatus.textContent = truncated
    ? "Preview shows the first 128 KiB."
    : body.trim() ? "" : "This document has no text.";
}

function viewReaderCurrent(generation: number): boolean {
  return !closed && !showingShortlist && activeView !== undefined &&
    location.hash === "#" + activeView.id && generation === readGeneration;
}

async function preview(hit: DocumentWorkspaceHit, scanId: string, row: HTMLButtonElement): Promise<void> {
  if (showingShortlist || location.hash === SHORTLIST_HASH) return;
  clearPreview("Loading document…");
  const generation = readGeneration;
  const proof = proofGeneration;
  selectMatch(row, hit.title, hit.path);

  try {
    // A storage problem leaves the ordinary reader usable.
    const profileKey = oldPreviewHost ? undefined : await readProfileKey().catch(() => undefined);
    if (!viewReaderCurrent(generation)) return;
    const host = viewClient();
    const read = (key?: string) => host.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      id: hit.id, scan_id: scanId, ...(key ? { shortlist_profile_key: key } : {}),
    }, "workspace_document");
    const result = await read(profileKey).catch((error: unknown) => {
      if (!profileKey || !unsupported(error) || !viewReaderCurrent(generation)) throw error;
      oldPreviewHost = true;
      return read();
    });
    if (!viewReaderCurrent(generation)) return;
    showDocument(result.body, result.source_url, result.truncated);
    if (profileKey && result.keep_token && proof === proofGeneration && pageFocused()) {
      keepProof = { profileKey, token: result.keep_token };
      keep.hidden = false;
    }
  } catch (error) {
    if (viewReaderCurrent(generation)) previewStatus.textContent = "Could not read the document. " + explain(error);
  }
}

async function keepDocument(): Promise<void> {
  const proof = keepProof;
  if (!proof || !pageFocused() || !viewReaderCurrent(readGeneration) || keep.hasAttribute("aria-disabled")) return;
  const generation = readGeneration;
  keep.setAttribute("aria-disabled", "true");
  keepStatus.textContent = "Keeping document…";
  try {
    await viewClient().call({
      type: "keep_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: proof.profileKey, keep_token: proof.token,
    }, "workspace_document_kept");
    shortlistChanges?.postMessage(null);
    if (canDisplayShortlist()) void refreshShortlist();
    if (viewReaderCurrent(generation) && proof === keepProof) keepStatus.textContent = "Kept in Shortlist.";
  } catch (error) {
    if (!viewReaderCurrent(generation) || proof !== keepProof) return;
    if (error instanceof HostError && ["timeout", "internal", "service_unavailable"].includes(error.code)) {
      keep.removeAttribute("aria-disabled");
      keepStatus.textContent = "Could not keep the document. Try Keep again.";
    } else {
      discardKeep();
      if (error instanceof HostError && error.code === "conflict" &&
          error.message === "The Shortlist is full. Remove a reference before keeping another.") {
        keepStatus.textContent = error.message;
      } else {
        keepStatus.textContent = shortlistFailure(error, "Could not keep the document. Preview it again, then choose Keep.");
      }
    }
  }
}

function pageFocused(): boolean {
  return !closed && document.visibilityState === "visible" && document.hasFocus();
}

function canDisplayShortlist(): boolean {
  return showingShortlist && shortlistFocused && location.hash === SHORTLIST_HASH && pageFocused();
}

function shortlistCurrent(generation: number): boolean {
  return generation === shortlistGeneration && canDisplayShortlist();
}

function clearShortlist(message: string, retry = false): void {
  shortlistGeneration++;
  const focus = document.activeElement;
  if (shortlistList.contains(focus) || reader.contains(focus) || focus === shortlistRetry) {
    shortlistHeading.focus({ preventScroll: true });
  }
  shortlistRows.clear();
  shortlistList.replaceChildren();
  shortlistList.hidden = true;
  shortlistRetry.hidden = !retry;
  shortlistStatus.textContent = message;
  clearPreview("Select a kept document to read it.");
}

function failShortlist(message: string): void {
  clearShortlist(message, true);
}

function shortlistFailure(error: unknown, message: string): string {
  return unsupported(error) || (error instanceof HostError && error.code === "unsupported_protocol_version")
    ? SHORTLIST_UPDATE : message;
}

function shortlistRow(entry: WorkspaceShortlistEntry, index: number): HTMLLIElement {
  const row = document.createElement("li");
  row.className = "shortlist-entry";
  if (entry.state === "ready") {
    const details = document.createElement("div");
    details.className = "shortlist-entry-main";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "match";
    open.setAttribute("aria-label", `Open ${entry.title}`);
    const title = document.createElement("strong");
    title.textContent = entry.title ?? "";
    const kind = document.createElement("p");
    kind.className = "document-path";
    kind.textContent = entry.kind === "knowledge" ? "Knowledge base" : "Saved summary";
    kind.id = `shortlist-kind-${entry.id}`;
    open.setAttribute("aria-describedby", kind.id);
    open.append(title);
    open.addEventListener("click", () => { void openShortlistItem(entry.id, row, open); });
    details.append(open, kind);
    row.append(details);
  } else {
    const description = document.createElement("div");
    const label = document.createElement("strong");
    label.textContent = entry.state === "changed" ? "Document changed" : "Unavailable document";
    description.append(label);
    if (entry.state === "changed") {
      const instruction = document.createElement("p");
      instruction.className = "document-path";
      instruction.textContent = SHORTLIST_CHANGED;
      description.append(instruction);
    }
    row.append(description);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  const description = entry.state === "ready" ? entry.title
    : entry.state === "changed" ? `changed document ${index + 1}` : `unavailable document ${index + 1}`;
  remove.setAttribute("aria-label", `Remove ${description}`);
  remove.addEventListener("click", () => { void removeShortlistItem(entry.id, row, remove); });
  row.append(remove);
  shortlistRows.set(entry.id, row);
  return row;
}

async function refreshShortlist(notice = "", focusId?: string): Promise<void> {
  if (!canDisplayShortlist()) return;
  clearShortlist("Loading Shortlist…");
  const generation = shortlistGeneration;
  try {
    const key = await readProfileKey();
    if (!shortlistCurrent(generation)) return;
    const result = await shortlistClient().call({
      type: "list_workspace_shortlist", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: key,
    }, "workspace_shortlist");
    if (!shortlistCurrent(generation)) return;
    if (new Set(result.items.map(({ id }) => id)).size !== result.items.length) {
      failShortlist("The native host returned duplicate Shortlist entries. Try again.");
      return;
    }
    shortlistList.replaceChildren(...result.items.map(shortlistRow));
    shortlistList.hidden = result.items.length === 0;
    shortlistStatus.textContent = [notice, shortlistList.hidden ? SHORTLIST_EMPTY : ""].filter(Boolean).join(" ");
    if (focusId && document.activeElement === shortlistHeading) shortlistRows.get(focusId)?.querySelector("button")?.focus();
  } catch (error) {
    if (shortlistCurrent(generation)) failShortlist(shortlistFailure(error, "Could not load Shortlist. Try again."));
  }
}

function selectShortlistItem(id: string, message: string): void {
  shortlistRows.get(selectedShortlistId ?? "")?.querySelector("button")?.removeAttribute("aria-current");
  clearPreview(message);
  selectedShortlistId = id;
  backToShortlist.hidden = false;
}

async function openShortlistItem(id: string, row: HTMLLIElement, open: HTMLButtonElement): Promise<void> {
  if (!canDisplayShortlist() || shortlistRows.get(id) !== row || row.lastElementChild?.hasAttribute("aria-disabled")) return;
  selectShortlistItem(id, "Loading document…");
  open.setAttribute("aria-current", "true");
  heading.focus();
  const generation = shortlistGeneration;
  const read = readGeneration;
  const current = () => shortlistCurrent(generation) && read === readGeneration && selectedShortlistId === id;
  try {
    const key = await readProfileKey();
    if (!current()) return;
    const result = await shortlistClient().call({
      type: "open_workspace_shortlist_item", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: key, id,
    }, "workspace_shortlist_document");
    if (!current()) return;
    if (result.entry.id !== id) {
      failShortlist("The native host returned a different Shortlist entry. Try again.");
      return;
    }
    if (result.entry.state !== "ready") {
      // An unavailable item can indicate a change affecting the source of other rows.
      // Recheck the whole list before displaying their titles again.
      const notice = result.entry.state === "changed" ? "Document changed. " + SHORTLIST_CHANGED : "Unavailable document.";
      void refreshShortlist(notice, id);
      return;
    }
    heading.textContent = result.entry.title ?? "Preview";
    showDocument(result.body ?? "", result.source_url, result.truncated);
  } catch (error) {
    if (current()) failShortlist(shortlistFailure(error, "Could not open the kept document. Try again."));
  }
}

async function removeShortlistItem(id: string, row: HTMLLIElement, button: HTMLButtonElement): Promise<void> {
  if (!canDisplayShortlist() || shortlistRows.get(id) !== row || button.hasAttribute("aria-disabled")) return;
  button.setAttribute("aria-disabled", "true");
  if (selectedShortlistId === id) selectShortlistItem(id, "Removing from Shortlist…");
  shortlistStatus.textContent = "Removing from Shortlist…";
  const generation = shortlistGeneration;
  try {
    const key = await readProfileKey();
    if (!shortlistCurrent(generation)) return;
    const result = await shortlistClient().call({
      type: "remove_workspace_shortlist_item", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: key, id,
    }, "workspace_shortlist_removed");
    if (result.id !== id) {
      if (shortlistCurrent(generation)) failShortlist("The native host did not confirm the requested removal. Try again.");
      return;
    }
    shortlistChanges?.postMessage(null);
    if (!shortlistCurrent(generation)) {
      if (canDisplayShortlist()) void refreshShortlist();
      return;
    }
    // Only move focus when it is still on the removed row or its reader.
    if (row.contains(document.activeElement) || (selectedShortlistId === id && reader.contains(document.activeElement))) {
      const neighbor = row.nextElementSibling ?? row.previousElementSibling;
      (neighbor?.querySelector("button") ?? shortlistHeading).focus();
    }
    if (selectedShortlistId === id) clearPreview("Select a kept document to read it.");
    shortlistRows.delete(id);
    row.remove();
    shortlistList.hidden = shortlistRows.size === 0;
    shortlistStatus.textContent = "Removed from Shortlist." + (shortlistRows.size ? "" : " " + SHORTLIST_EMPTY);
  } catch (error) {
    if (!shortlistCurrent(generation)) return;
    if (error instanceof HostError && ["conflict", "internal"].includes(error.code)) {
      button.removeAttribute("aria-disabled");
      shortlistStatus.textContent = "Could not remove the document. Try Remove again.";
      if (selectedShortlistId === id) previewStatus.textContent = "Open this document to read it again.";
    } else {
      failShortlist(shortlistFailure(error, "Could not confirm removal. Retry Shortlist to check."));
    }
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

async function previewProvider(hit: KnowledgeSearchHit, endpointHost: string, row: HTMLButtonElement,
    client: HostClient, scanId?: string): Promise<void> {
  if (showingShortlist || location.hash === SHORTLIST_HASH) return;
  clearPreview(hit.snippet ? "Excerpt from the search API." : "This result has no excerpt.");
  const generation = readGeneration;
  selectMatch(row, hit.title, endpointHost);
  showSource(hit.url);
  article.textContent = hit.snippet;
  article.hidden = !hit.snippet;
  article.closest(".reader-scroll")?.scrollTo(0, 0);
  if (!scanId || hit.id === undefined) return;

  previewStatus.textContent = "Loading document…";
  try {
    const result = await client.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      scan_id: scanId, id: hit.id,
    }, "workspace_document");
    if (viewReaderCurrent(generation)) showDocument(result.body, hit.url, result.truncated);
  } catch {
    if (viewReaderCurrent(generation)) {
      previewStatus.textContent = hit.snippet ? "Full document unavailable. Showing the search excerpt." : "Full document unavailable.";
    }
  }
}

async function searchProvider(view: DocumentView, settings: KnowledgeSearchStatus, generation: number): Promise<void> {
  let client: HostClient | null = null;
  let retainConnection = false;
  providerStatus.hidden = false;
  providerStatus.textContent = "Searching the knowledge-base API…";
  try {
    const host = new HostClient();
    client = providerHost = host;
    const endpointHost = new URL(settings.url ?? "").host;
    const searchApi = (includeIds: boolean) => host.call({
      type: "search_knowledge_base", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      query: view.query, expected_revision: settings.revision,
      ...(includeIds ? { include_document_ids: true } : {}),
    }, "knowledge_search_results");
    const response = await searchApi(true).catch((error: unknown) => {
      if (!unsupported(error) || generation !== searchGeneration) throw error;
      return searchApi(false);
    });
    if (generation !== searchGeneration) return;
    const scanId = response.scan_id;
    for (const hit of response.items) {
      const button = appendMatch("knowledge", hit, endpointHost);
      providerRows.add(button);
      button.addEventListener("click", () => { void previewProvider(hit, endpointHost, button, host, scanId); });
    }
    const count = response.items.length;
    providerStatus.textContent = `${count} ${count === 1 ? "match" : "matches"} from ${endpointHost}.` +
      (response.limited ? " Showing the first 50 results." : "");
    retainConnection = scanId !== undefined;
  } catch (error) {
    if (generation === searchGeneration) providerStatus.textContent = "Knowledge-base search failed. " + explain(error);
  } finally {
    if (!retainConnection) {
      client?.disconnect();
      if (providerHost === client) providerHost = null;
    }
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
    const settings = await readKnowledgeSearch(viewClient());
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
      const batch: DocumentWorkspaceBatch = await viewClient().call({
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
    if (generation !== savedGeneration || closed || location.hash === SHORTLIST_HASH) return;
    views = available;
    viewsDirty = false;
    savedView.replaceChildren(new Option("Choose a View", ""), ...views.map((view) => new Option(view.query, view.id)));
    savedView.disabled = views.length === 0;
    applyView();
  } catch {
    if (generation === savedGeneration && !closed && location.hash !== SHORTLIST_HASH) {
      status.textContent = "Could not load saved Views. Reopen Document Workspace to retry.";
    }
  }
}

function suspendShortlist(): void {
  if (!shortlistFocused) return;
  shortlistFocused = false;
  clearShortlist("Return to this tab to check Shortlist.");
}

function syncShortlistFocus(): void {
  if (!showingShortlist) return;
  if (!pageFocused()) {
    suspendShortlist();
  } else if (!shortlistFocused) {
    shortlistFocused = true;
    void refreshShortlist();
  }
}

function applyRoute(): void {
  if (closed) return;
  const wasShortlist = showingShortlist;
  const nextShortlist = location.hash === SHORTLIST_HASH;
  if (wasShortlist && nextShortlist) return;
  if (nextShortlist && activeView) parkedScroll = { generation: searchGeneration, top: viewResultsScroll.scrollTop };
  showingShortlist = nextShortlist;
  viewControls.hidden = viewStatus.hidden = matches.hidden = shortlistButton.hidden = showingShortlist;
  shortlistPane.hidden = backToView.hidden = !showingShortlist;
  if (showingShortlist) {
    savedGeneration++;
    workspace.hidden = false;
    backToView.textContent = activeView ? "Back to View" : "Back to Views";
    shortlistStatus.textContent = "Focus this tab to check Shortlist.";
    clearPreview("Select a kept document to read it.");
    shortlistHeading.focus();
    syncShortlistFocus();
  } else {
    if (wasShortlist) {
      suspendShortlist();
      clearPreview("Select a match to read it.");
      for (const row of [...rows.values(), ...providerRows]) row.removeAttribute("aria-current");
      workspace.hidden = !activeView;
      if (parkedScroll?.generation === searchGeneration && location.hash === "#" + activeView?.id) {
        viewResultsScroll.scrollTop = parkedScroll.top;
      }
      parkedScroll = null;
      shortlistButton.focus({ preventScroll: true });
    }
    if (viewsDirty) void loadViews();
    else applyView();
  }
}

function invalidateAuthority(): void {
  discardKeep();
  if (canDisplayShortlist()) void refreshShortlist();
}

function sourceSettingsChanged(): void {
  if (closed) return;
  if (activeView) {
    searchGeneration++;
    resetMatches();
    status.textContent = "Source settings changed. Refresh this View to search again.";
  }
  invalidateAuthority();
}

function watchWorkspaceChanges(): void {
  settingsChanges = new BroadcastChannel(KNOWLEDGE_SEARCH_CHANGE_CHANNEL);
  settingsChanges.addEventListener("message", sourceSettingsChanged);
  // Separate from provider settings: this hint only revalidates a focused list.
  // BroadcastChannel skips the sender, leaving its acknowledgment and focus intact.
  shortlistChanges = new BroadcastChannel(SHORTLIST_CHANGE_CHANNEL);
  shortlistChanges.addEventListener("message", (event) => {
    if (event.data === null) void refreshShortlist();
  });
}

savedView.addEventListener("change", () => { location.hash = savedView.value; });
refresh.addEventListener("click", () => { if (activeView) void search(activeView); });
keep.addEventListener("click", () => { void keepDocument(); });
shortlistButton.addEventListener("click", () => {
  openedFromWorkspace = true;
  history.pushState({ workspaceShortlist: true }, "", SHORTLIST_HASH);
  applyRoute();
});
backToView.addEventListener("click", () => {
  if (openedFromWorkspace && history.state?.workspaceShortlist === true) {
    history.back();
  } else {
    history.replaceState(null, "", location.pathname + location.search);
    applyRoute();
  }
});
shortlistRetry.addEventListener("click", () => { void refreshShortlist(); });
backToShortlist.addEventListener("click", () => {
  (shortlistRows.get(selectedShortlistId ?? "")?.querySelector("button") ?? shortlistHeading).focus();
});
window.addEventListener("hashchange", applyRoute);
window.addEventListener("focus", syncShortlistFocus);
window.addEventListener("blur", () => {
  discardKeep();
  suspendShortlist();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") discardKeep();
  syncShortlistFocus();
});
window.addEventListener("pagehide", () => {
  closed = true;
  searchGeneration++;
  savedGeneration++;
  activeView = undefined;
  viewsDirty = true;
  parkedScroll = null;
  suspendShortlist();
  resetMatches();
  clearPreview(showingShortlist ? "Select a kept document to read it." : "Select a match to read it.");
  viewHost?.disconnect();
  viewHost = null;
  shortlistHost?.disconnect();
  shortlistHost = null;
  oldPreviewHost = false;
  settingsChanges?.close();
  settingsChanges = null;
  shortlistChanges?.close();
  shortlistChanges = null;
});
window.addEventListener("pageshow", (event) => {
  if (!event.persisted) return;
  closed = false;
  watchWorkspaceChanges();
  if (showingShortlist && location.hash === SHORTLIST_HASH) syncShortlistFocus();
  else applyRoute();
});
chrome.storage.onChanged.addListener((changes, area) => {
  if (closed || area !== "local") return;
  const policy = changes[POLICY_STORAGE_KEY];
  if (policy) {
    const oldRevision = isPolicyLease(policy.oldValue) ? policy.oldValue.revision : null;
    const newRevision = isPolicyLease(policy.newValue) ? policy.newValue.revision : null;
    if (oldRevision !== newRevision || newRevision === null) sourceSettingsChanged();
  }
  const profile = changes[PROFILE_KEY];
  if (profile && profile.oldValue !== undefined && profile.newValue !== profile.oldValue) invalidateAuthority();
  if (!changedDocumentViews(changes, area)) return;
  viewsDirty = true;
  if (location.hash !== SHORTLIST_HASH) void loadViews();
});
watchWorkspaceChanges();
applyRoute();
