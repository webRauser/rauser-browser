import type {
  DocumentWorkspaceBatch, DocumentWorkspaceHit, DocumentWorkspaceKind, KnowledgeSearchHit, KnowledgeSearchStatus,
  WorkspaceEditSaved, WorkspaceShortlistEntry,
} from "../protocol/ts/generated.js";
import { createWorkspaceEditor, type WorkspaceEditorSelection } from "./document-workspace-editor.js";
import {
  changedDocumentViews, createDocumentView, documentSearchPhrase, documentViewName, isDocumentViewSort,
  listDocumentViews, removeDocumentView, updateDocumentView, withExistingDocumentView,
  type DocumentView, type DocumentViewSort,
} from "./document-views.js";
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
const searchForm = element<HTMLFormElement>("workspace-search");
const searchInput = element<HTMLInputElement>("workspace-query");
const saveView = element<HTMLButtonElement>("workspace-save-view");
const manageView = element<HTMLButtonElement>("workspace-manage-view");
const viewNotice = element("workspace-view-notice");
const status = element("workspace-status");
const providerStatus = element("workspace-provider-status");
const folderSettings = element("workspace-folder-settings");
const workspace = element("workspace");
const viewControls = element("view-controls");
const viewStatus = element("view-status");
const matches = element("matches");
const matchesHeading = element("matches-heading");
const filterInput = element<HTMLInputElement>("workspace-filter");
const clearFilter = element<HTMLButtonElement>("workspace-clear-filter");
const sortSelect = element<HTMLSelectElement>("workspace-sort");
const resultCount = element("workspace-result-count");
const emptyResults = element("workspace-empty");
const viewResultsScroll = element("view-results-scroll");
const pinsPane = element("workspace-pins");
const pinsHeading = element("workspace-pins-heading");
const pinList = element("workspace-pin-list");
const pinListStatus = element("workspace-pin-list-status");
const clearPins = element<HTMLButtonElement>("workspace-clear-pins");
const recheckPins = element<HTMLButtonElement>("workspace-recheck-pins");
const shortlistButton = element<HTMLButtonElement>("open-shortlist");
const backToView = element<HTMLButtonElement>("back-to-view");
const shortlistPane = element("shortlist-pane");
const shortlistHeading = element("shortlist-heading");
const shortlistStatus = element("shortlist-status");
const shortlistList = element<HTMLUListElement>("shortlist-list");
const shortlistRetry = element<HTMLButtonElement>("shortlist-retry");
const reader = element("workspace-reader");
const readerScroll = reader.querySelector<HTMLElement>(".reader-scroll")!;
const matchGroups = {
  knowledge: { region: element("knowledge-results"), list: element("knowledge-list") },
  capture: { region: element("capture-results"), list: element("capture-list") },
  summary: { region: element("summary-results"), list: element("summary-list") },
};
const heading = element("preview-heading");
const path = element("preview-path");
const sourceLink = element<HTMLAnchorElement>("preview-source");
const previewStatus = element("preview-status");
const article = element("preview-document");
const keep = element<HTMLButtonElement>("workspace-keep");
const pin = element<HTMLButtonElement>("workspace-pin");
const edit = element<HTMLButtonElement>("workspace-edit");
const editStatus = element("workspace-edit-status");
const keepStatus = element("keep-status");
const backToResults = element<HTMLButtonElement>("back-to-results");
const backToShortlist = element<HTMLButtonElement>("back-to-shortlist");

const viewDialog = element<HTMLDialogElement>("workspace-view-dialog");
const viewForm = element<HTMLFormElement>("workspace-view-form");
const viewDialogHeading = element("workspace-view-dialog-heading");
const viewFields = element("workspace-view-fields");
const viewLabel = element<HTMLInputElement>("workspace-view-label");
const viewQuery = element<HTMLInputElement>("workspace-view-query");
const viewConfirm = element("workspace-view-confirm");
const viewDialogStatus = element("workspace-view-dialog-status");
const viewSubmit = element<HTMLButtonElement>("workspace-view-submit");
const openDuplicate = element<HTMLButtonElement>("workspace-view-open-duplicate");
const deleteView = element<HTMLButtonElement>("workspace-view-delete");
const cancelDialog = element<HTMLButtonElement>("workspace-view-cancel");

const SHORTLIST_HASH = "#shortlist";
const SHORTLIST_CHANGE_CHANNEL = "brauser-document-workspace-shortlist-changed";
const PIN_CHANGE_CHANNEL = "brauser-document-workspace-view-pins-changed";
const PROFILE_KEY = "document-workspace-shortlist-profile-key";
const PROFILE_LOCK = "brauser-document-workspace-shortlist-profile";
const SHORTLIST_EMPTY = "Keep documents from a preview to find them here.";
const SHORTLIST_CHANGED = "Find it in a View, preview it, then choose Keep again.";
const SHORTLIST_UPDATE = "Update the Brauser native host to use Shortlist.";
const SELECT_DOCUMENT = "Select a document to read it.";
const EMPTY_PINS = "Pin a document from its preview to find it here.";
const UPDATE_PINS = "Update the Brauser native host to use View pins.";

interface Library {
  query: string;
  view: DocumentView | undefined;
  filter: string;
  sort: DocumentViewSort;
  rescanOnReturn: boolean;
}

type MatchSource =
  | { type: "local"; hit: DocumentWorkspaceHit; scanId: string }
  | { type: "provider"; hit: KnowledgeSearchHit; client: HostClient; scanId: string | undefined; revision: string };

interface MatchRow {
  kind: DocumentWorkspaceKind;
  location: string;
  node: HTMLLIElement;
  button: HTMLButtonElement;
  source: MatchSource;
}

type Selection = { type: "match"; key: string } | { type: "pin"; key: string; id: string };
interface LibraryMemory {
  selection: Selection | null;
  scroll: { top: number; offset: number; anchor?: Selection } | null;
  reader?: { open: boolean; top: number };
}

interface ReferenceRow {
  entry: WorkspaceShortlistEntry;
  node: HTMLLIElement;
  open: HTMLButtonElement | undefined;
  remove: HTMLButtonElement;
}

type PinScope = { viewId: string; profileKey: string };
type KeepProof = { profileKey: string; token: string };
type PinProof = KeepProof & { viewId: string; key: string };

const rows = new Map<number, MatchRow>();
const providerRows: MatchRow[] = [];
const shortlistRows = new Map<string, HTMLLIElement>();
const pinRows = new Map<string, ReferenceRow>();
const pinnedKeys = new Map<string, ReferenceRow>();
const titleOrder = new Intl.Collator(undefined, { sensitivity: "base" });
let viewHost: HostClient | null = null;
let providerHost: HostClient | null = null;
let shortlistHost: HostClient | null = null;
let pinsHost: HostClient | null = null;
let settingsChanges: BroadcastChannel | null = null;
let shortlistChanges: BroadcastChannel | null = null;
let pinChanges: BroadcastChannel | null = null;

let views: DocumentView[] = [];
let library: Library | null = null;
let viewsDirty = true;
let oneOffQuery = "";
let browseSort: DocumentViewSort = "source";
let parkedMemory: LibraryMemory | null = null;
let pendingMemory: LibraryMemory | null = null;
let pendingSort: { viewId: string; sort: DocumentViewSort } | null = null;
let localPending = false;
let providerPending = false;
let searchFailed = false;
let sourceUnavailable = false;
let showingShortlist = false;
let shortlistFocused = false;
let openedFromWorkspace = false;
let closed = false;
let searchGeneration = 0;
let readGeneration = 0;
let savedGeneration = 0;
let shortlistGeneration = 0;
let proofGeneration = 0;
let pinGeneration = 0;
let pinsChecking = false;
let pinScope: PinScope | null = null;
let blurredPinSelection: Selection | null = null;
let selectedResult: MatchRow | ReferenceRow | null = null;
let currentResultButton: HTMLButtonElement | undefined;
let requestedPreview: { row: MatchRow; settled: Promise<boolean> } | null = null;
let retainedReader: MatchRow | null = null;
let checkedSelection: Selection | null = null;
let selectedShortlistId: string | null = null;
let keepProof: KeepProof | null = null;
let pinProof: PinProof | null = null;
let editContext: { host: HostClient; hit: DocumentWorkspaceHit; scanId: string; profileKey: string } | null = null;
let editCheck: { generation: number; scanId: string } | null = null;
let savedReader: { key: string | undefined; message: string } | null = null;
let oldPreviewHost = false;
let dialogMode: "create" | "manage" | "delete" | "clear" = "create";
let dialogView: DocumentView | undefined;
let duplicate: DocumentView | undefined;
let dialogBusy = false;

const editor = createWorkspaceEditor({
  mount: element("workspace-editor-mount"),
  reader,
  getHost: () => editContext?.host ?? null,
  onActiveChanged: (active) => { workspace.toggleAttribute("data-editing", active); },
  onSaved: showSavedDocument,
  onExit: () => {
    if (!edit.hidden) edit.focus({ preventScroll: true });
    else if (workspace.hasAttribute("data-reader-open")) heading.focus({ preventScroll: true });
    else if (libraryCurrent()) filterInput.focus({ preventScroll: true });
  },
});

function unsupported(error: unknown): boolean {
  return error instanceof HostError && error.code === "invalid_request" && error.message === UNSUPPORTED_REQUEST_TEXT;
}

function explain(error: unknown): string {
  if (unsupported(error)) {
    return "Update the Brauser native host to use Document Workspace.";
  }
  return error instanceof Error ? error.message : "Try refreshing Document Workspace.";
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
      editor.suspend();
      if (editContext || savedReader || retainedReader || (selectedResult && "source" in selectedResult && selectedResult.source.type === "local")) {
        clearPreview("The native host disconnected. Refresh to check this document again.");
      }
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
  keepProof = null;
  if (document.activeElement === keep) heading.focus({ preventScroll: true });
  keep.hidden = true;
  keep.removeAttribute("aria-disabled");
  keepStatus.textContent = "";
}

function discardPin(): void {
  pinProof = null;
  if (document.activeElement === pin) heading.focus({ preventScroll: true });
  pin.hidden = true;
  pin.removeAttribute("aria-disabled");
}

function discardProofs(): void {
  proofGeneration++;
  discardKeep();
  discardPin();
}

function clearPreview(message: string): void {
  readGeneration++;
  discardProofs();
  const returnToList = reader.contains(document.activeElement) && matchMedia("(max-width: 700px)").matches;
  if ([sourceLink, backToResults, backToShortlist, edit].some((action) => action === document.activeElement)) {
    heading.focus({ preventScroll: true });
  }
  selectedResult = null;
  syncResultCurrent();
  requestedPreview = retainedReader = null;
  checkedSelection = null;
  editContext = null;
  editCheck = null;
  savedReader = null;
  selectedShortlistId = null;
  backToShortlist.hidden = backToResults.hidden = edit.hidden = true;
  heading.textContent = "Preview";
  path.textContent = "";
  path.hidden = true;
  sourceLink.removeAttribute("href");
  sourceLink.hidden = article.hidden = true;
  article.replaceChildren();
  previewStatus.textContent = message;
  editStatus.textContent = "";
  workspace.removeAttribute("data-reader-open");
  if (returnToList) (showingShortlist ? shortlistHeading : matchesHeading).focus({ preventScroll: true });
}

function resultButton(row: MatchRow | ReferenceRow): HTMLButtonElement | undefined {
  return "button" in row ? row.button : row.open;
}

function syncResultCurrent(): void {
  const key = selectedResult && "source" in selectedResult ? matchKey(selectedResult) : undefined;
  const pinned = key ? pinnedKeys.get(key)?.open : undefined;
  const button = pinned ?? (selectedResult ? resultButton(selectedResult) : undefined);
  if (button === currentResultButton) return;
  currentResultButton?.removeAttribute("aria-current");
  currentResultButton = button;
  button?.setAttribute("aria-current", "true");
}

function displayContext(title: string, location: string): void {
  heading.textContent = title;
  path.textContent = location;
  path.hidden = !location;
}

function sourceName(kind?: DocumentWorkspaceKind): string {
  if (kind === "capture") return "Captured page";
  return kind === "knowledge" ? "Knowledge base" : "Saved summary";
}

function checkedLocation(kind?: DocumentWorkspaceKind, location?: string): string {
  return location ? `${sourceName(kind)} · ${location}` : sourceName(kind);
}

function selectResult(row: MatchRow | ReferenceRow, title: string, location: string, message: string, focus: boolean): void {
  clearPreview(message);
  selectedResult = row;
  syncResultCurrent();
  displayContext(title, location);
  backToResults.hidden = false;
  workspace.toggleAttribute("data-reader-open", focus || pendingMemory?.reader?.open === true);
  if (focus) heading.focus();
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
  readerScroll.scrollTo(0, 0);
  previewStatus.textContent = truncated
    ? "Preview shows the first 128 KiB."
    : body.trim() ? "" : "This document has no text.";
}

function libraryHash(): string {
  return library?.view ? `#${library.view.id}` : "";
}

function libraryCurrent(): boolean {
  return !closed && !showingShortlist && library !== null && location.hash === libraryHash();
}

function viewReaderCurrent(generation: number): boolean {
  return libraryCurrent() && generation === readGeneration;
}

function openEditor(): void {
  const context = editContext;
  if (!context || !libraryCurrent() || !pageFocused()) return;
  void editor.open({ scanId: context.scanId, id: context.hit.id, title: context.hit.title, profileKey: context.profileKey });
}

async function preview(row: MatchRow, focus: boolean): Promise<boolean> {
  if (!libraryCurrent() || row.source.type !== "local") return false;
  const readerTop = focus ? 0 : pendingMemory?.reader?.top ?? 0;
  const { hit, scanId } = row.source;
  const viewId = hit.document_key ? library?.view?.id : undefined;
  selectResult(row, hit.title, checkedLocation(hit.kind, hit.path), "Loading document…", focus);
  const generation = readGeneration;
  const proof = proofGeneration;

  try {
    // A storage problem leaves the ordinary reader usable.
    const profileKey = oldPreviewHost || hit.kind === "capture" ? undefined : await readProfileKey().catch(() => undefined);
    if (!viewReaderCurrent(generation)) return false;
    const host = viewClient();
    const read = (key?: string, scope?: string) => host.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      id: hit.id, scan_id: scanId, ...(key ? { shortlist_profile_key: key } : {}),
      ...(key && scope ? { view_id: scope } : {}),
    }, "workspace_document");
    const result = await read(profileKey, viewId).catch(async (error: unknown) => {
      if (!profileKey || !unsupported(error) || !viewReaderCurrent(generation)) throw error;
      if (viewId) {
        try {
          return await read(profileKey);
        } catch (fallbackError) {
          if (!unsupported(fallbackError) || !viewReaderCurrent(generation)) throw fallbackError;
        }
      }
      oldPreviewHost = true;
      return read();
    });
    if (!viewReaderCurrent(generation)) return false;
    showDocument(result.body, result.source_url, result.truncated);
    readerScroll.scrollTop = readerTop;
    if (hit.document_key) checkedSelection = { type: "match", key: hit.document_key };
    if (profileKey && result.keep_token && proof === proofGeneration && pageFocused()) {
      keepProof = { profileKey, token: result.keep_token };
      keep.hidden = false;
    }
    if (profileKey && viewId && hit.document_key && result.pin_token && proof === proofGeneration && pageFocused()) {
      pinProof = { profileKey, viewId, key: hit.document_key, token: result.pin_token };
      syncPinAction();
    }
    if (profileKey && hit.kind === "knowledge" && result.editable === true && hit.document_key) {
      editContext = { host, hit, scanId, profileKey };
      edit.hidden = false;
    }
    return true;
  } catch (error) {
    if (!viewReaderCurrent(generation)) return false;
    // The previous checked reader stays cleared when the newly checked read fails.
    if (!focus) clearPreview("Could not restore the document. " + explain(error));
    else {
      displayContext("Preview", "");
      previewStatus.textContent = "Could not read the document. " + explain(error);
    }
    return false;
  }
}

function loadedMatch(key: string | undefined): MatchRow | undefined {
  return key ? [...rows.values()].find((row) => matchKey(row) === key) : undefined;
}

// A displayed pin can stand in for a loaded match. Its saved reference
// can be read independently, but only the issuing scan can offer editing.
async function checkSelectedEdit(): Promise<void> {
  if (editor.active || editContext || !libraryCurrent() || !pageFocused()) return;
  const key = savedReader?.key ?? (checkedSelection?.type === "pin" ? checkedSelection.key : undefined);
  const source = loadedMatch(key)?.source;
  if (source?.type !== "local" || source.hit.kind !== "knowledge") return;
  const generation = readGeneration;
  if (editCheck?.generation === generation && editCheck.scanId === source.scanId) return;
  editCheck = { generation, scanId: source.scanId };
  try {
    const profileKey = await readProfileKey();
    if (!viewReaderCurrent(generation)) return;
    const host = viewClient();
    const result = await host.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      id: source.hit.id, scan_id: source.scanId, shortlist_profile_key: profileKey,
    }, "workspace_document");
    if (viewReaderCurrent(generation) && result.editable === true) {
      editContext = { host, hit: source.hit, scanId: source.scanId, profileKey };
      edit.hidden = false;
    }
  } catch {
    // The independently checked pin remains usable if its scan can no longer offer an edit.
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

function savedReferenceRow(entry: WorkspaceShortlistEntry, index: number, scoped: boolean): ReferenceRow {
  const row = document.createElement("li");
  row.className = "shortlist-entry";
  let open: HTMLButtonElement | undefined;
  if (entry.state === "ready") {
    const details = document.createElement("div");
    details.className = "shortlist-entry-main";
    open = document.createElement("button");
    open.type = "button";
    open.className = "match";
    open.setAttribute("aria-label", `Open ${entry.title}`);
    const title = document.createElement("strong");
    title.textContent = entry.title ?? "";
    const kind = document.createElement("p");
    kind.className = "document-path";
    kind.textContent = checkedLocation(entry.kind, scoped ? entry.location : undefined);
    kind.id = `${scoped ? "pin" : "shortlist"}-kind-${entry.id}`;
    open.setAttribute("aria-describedby", kind.id);
    open.append(title);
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
      instruction.textContent = scoped ? "Find the current document in search results to pin it again." : SHORTLIST_CHANGED;
      description.append(instruction);
    }
    row.append(description);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = scoped ? "Unpin" : "Remove";
  const description = entry.state === "ready" ? entry.title
    : entry.state === "changed" ? `changed document ${index + 1}` : `unavailable document ${index + 1}`;
  remove.setAttribute("aria-label", `${remove.textContent} ${description}`);
  row.append(remove);
  return { entry, node: row, open, remove };
}

function shortlistRow(entry: WorkspaceShortlistEntry, index: number): HTMLLIElement {
  const { node, open, remove } = savedReferenceRow(entry, index, false);
  if (open) open.addEventListener("click", () => { void openShortlistItem(entry.id, node, open); });
  remove.addEventListener("click", () => { void removeShortlistItem(entry.id, node, remove); });
  shortlistRows.set(entry.id, node);
  return node;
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
  workspace.setAttribute("data-reader-open", "");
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
    displayContext(result.entry.title ?? "Preview", sourceName(result.entry.kind));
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

function pinsClient(): HostClient {
  if (!pinsHost) {
    pinsHost = new HostClient();
    pinsHost.onHostExit(() => {
      if (!libraryCurrent() || !library?.view || !pageFocused()) return;
      resetPins();
      pinListStatus.textContent = "The native host disconnected. Recheck pins to continue.";
      recheckPins.hidden = false;
      restoreLibraryMemory();
    });
  }
  return pinsHost;
}

function pinsCurrent(generation: number, viewId: string): boolean {
  return generation === pinGeneration && libraryCurrent() && library?.view?.id === viewId && pageFocused();
}

function syncPinAction(): void {
  pin.hidden = !pinProof || pinnedKeys.has(pinProof.key);
  if (pin.hidden && document.activeElement === pin) heading.focus({ preventScroll: true });
}

function resetPins(): void {
  pinGeneration++;
  pinsChecking = false;
  pinScope = null;
  if (pinList.contains(document.activeElement) || document.activeElement === clearPins || document.activeElement === recheckPins) {
    pinsHeading.focus({ preventScroll: true });
  }
  if (selectedResult && "entry" in selectedResult) {
    if (savedReader) selectedResult = null;
    else clearPreview(SELECT_DOCUMENT);
  }
  pinRows.clear();
  pinnedKeys.clear();
  pinList.replaceChildren();
  clearPins.hidden = recheckPins.hidden = true;
  pinListStatus.textContent = "";
  syncPinAction();
  renderResults();
}

type PinFocus = { id: string; action: "open" | "remove" };

async function refreshPins(notice = "", focus?: PinFocus): Promise<void> {
  const viewId = library?.view?.id;
  if (!viewId || !libraryCurrent() || !pageFocused()) return;
  const recheckFocused = document.activeElement === recheckPins;
  for (const row of pinRows.values()) {
    if (focus) break;
    if (row.open === document.activeElement) focus = { id: row.entry.id, action: "open" };
    if (row.remove === document.activeElement) focus = { id: row.entry.id, action: "remove" };
  }
  if (checkedSelection?.type === "pin" || blurredPinSelection) {
    if (!savedReader && !editor.active) {
      pendingMemory ??= { scroll: null, selection: null, reader: rememberReader() };
      pendingMemory.selection = blurredPinSelection ?? checkedSelection;
    }
    blurredPinSelection = null;
  }
  resetPins();
  const generation = pinGeneration;
  pinsChecking = true;
  pinsPane.hidden = false;
  pinListStatus.textContent = "Checking pins…";
  try {
    const profileKey = await readProfileKey();
    if (!pinsCurrent(generation, viewId)) return;
    const result = await pinsClient().call({
      type: "list_workspace_shortlist", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: profileKey, view_id: viewId,
    }, "workspace_shortlist");
    if (!pinsCurrent(generation, viewId)) return;
    if (new Set(result.items.map(({ id }) => id)).size !== result.items.length) {
      throw new Error("The native host returned duplicate pin entries.");
    }
    pinScope = { viewId, profileKey };
    for (const [index, entry] of result.items.entries()) {
      const key = entry.state === "ready" ? entry.document_key : undefined;
      if (key && pinnedKeys.has(key)) continue;
      const row = savedReferenceRow(entry, index, true);
      row.open?.addEventListener("click", () => editor.protectNavigation(() => { void openPinnedResult(row); }));
      row.remove.addEventListener("click", () => editor.protectNavigation(() => { void unpinDocument(row); }));
      pinRows.set(entry.id, row);
      if (key) pinnedKeys.set(key, row);
      pinList.append(row.node);
    }
    clearPins.hidden = pinRows.size === 0;
    recheckPins.hidden = false;
    pinListStatus.textContent = [notice, pinRows.size ? "" : EMPTY_PINS].filter(Boolean).join(" ");
    if (focus && document.activeElement === pinsHeading) pinRows.get(focus.id)?.[focus.action]?.focus();
  } catch (error) {
    if (!pinsCurrent(generation, viewId)) return;
    pinListStatus.textContent = unsupported(error) ? UPDATE_PINS : "Could not check pins. Recheck pins to try again.";
    recheckPins.hidden = unsupported(error);
  } finally {
    if (pinsCurrent(generation, viewId)) {
      pinsChecking = false;
      if (recheckFocused && document.activeElement === pinsHeading && !recheckPins.hidden) {
        recheckPins.focus({ preventScroll: true });
      }
      syncPinAction();
      renderResults();
      restoreLibraryMemory();
    }
  }
}

async function openPinnedResult(row: ReferenceRow, focus = true): Promise<void> {
  const scope = pinScope;
  const { entry } = row;
  const generation = pinGeneration;
  if (!scope || !row.open || !pinsCurrent(generation, scope.viewId) || pinRows.get(entry.id) !== row ||
      row.remove.hasAttribute("aria-disabled")) return;
  const readerTop = focus ? 0 : pendingMemory?.reader?.top ?? 0;
  if (focus) pendingMemory = null;
  selectResult(row, entry.title ?? "Preview", checkedLocation(entry.kind, entry.location), "Loading document…", focus);
  const read = readGeneration;
  const current = () => pinsCurrent(generation, scope.viewId) && read === readGeneration;
  try {
    const result = await pinsClient().call({
      type: "open_workspace_shortlist_item", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: scope.profileKey, view_id: scope.viewId, id: entry.id,
    }, "workspace_shortlist_document");
    if (!current()) return;
    if (result.entry.id !== entry.id || result.entry.state !== "ready" || result.entry.document_key !== entry.document_key) {
      const message = result.entry.id === entry.id && result.entry.state !== "unavailable"
        ? "Pinned document changed." : "Pinned document unavailable.";
      void refreshPins(message, { id: entry.id, action: "remove" });
      return;
    }
    displayContext(result.entry.title ?? "Preview", checkedLocation(result.entry.kind, result.entry.location));
    showDocument(result.body ?? "", result.source_url, result.truncated);
    readerScroll.scrollTop = readerTop;
    if (result.entry.document_key) checkedSelection = { type: "pin", key: result.entry.document_key, id: entry.id };
    void checkSelectedEdit();
  } catch {
    if (current()) void refreshPins("Could not open the pinned document.");
  }
}

async function pinDocument(): Promise<void> {
  const proof = pinProof;
  if (!proof || !pageFocused() || !libraryCurrent() || pin.hidden || pin.hasAttribute("aria-disabled")) return;
  pin.setAttribute("aria-disabled", "true");
  keepStatus.textContent = "Pinning document…";
  try {
    const kept = await withExistingDocumentView(proof.viewId, async () => {
      if (pinProof !== proof || !libraryCurrent() || !pageFocused()) return false;
      await viewClient().call({
        type: "keep_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
        profile_key: proof.profileKey, view_id: proof.viewId, keep_token: proof.token,
      }, "workspace_document_kept");
      return true;
    });
    if (!kept) return;
    pinChanges?.postMessage(proof.viewId);
    if (pinProof === proof) {
      discardPin();
      keepStatus.textContent = "Pinned to View.";
    }
    if (library?.view?.id === proof.viewId) void refreshPins();
  } catch (error) {
    if (pinProof !== proof || !libraryCurrent()) return;
    discardPin();
    keepStatus.textContent = unsupported(error) ? UPDATE_PINS : "Could not pin the document. " + explain(error);
  }
}

async function unpinDocument(row: ReferenceRow): Promise<void> {
  const scope = pinScope;
  const { id } = row.entry;
  const generation = pinGeneration;
  if (!scope || !pinsCurrent(generation, scope.viewId) || pinRows.get(id) !== row || row.remove.hasAttribute("aria-disabled")) return;
  const neighbors = [...pinRows.keys()];
  const index = neighbors.indexOf(id);
  const neighbor = neighbors[index + 1] ?? neighbors[index - 1];
  row.remove.setAttribute("aria-disabled", "true");
  try {
    const result = await pinsClient().call({
      type: "remove_workspace_shortlist_item", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: scope.profileKey, view_id: scope.viewId, id,
    }, "workspace_shortlist_removed");
    if (result.id !== id) throw new Error("The native host did not confirm which pin was removed.");
    pinChanges?.postMessage(scope.viewId);
    if (library?.view?.id === scope.viewId) {
      if (selectedResult === row) clearPreview(SELECT_DOCUMENT);
      void refreshPins("Unpinned.", neighbor ? { id: neighbor, action: "remove" } : undefined);
    }
  } catch {
    if (pinsCurrent(generation, scope.viewId)) void refreshPins("Could not confirm removal.");
  }
}

async function clearViewPins(viewId: string): Promise<void> {
  const profileKey = await readProfileKey();
  try {
    const result = await pinsClient().call({
      type: "clear_workspace_view_pins", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      profile_key: profileKey, view_id: viewId,
    }, "workspace_view_pins_cleared");
    if (result.view_id !== viewId) throw new Error("The native host did not confirm which View was cleared.");
    pinChanges?.postMessage(viewId);
  } catch (error) {
    if (unsupported(error)) throw new Error(UPDATE_PINS, { cause: error });
    throw error;
  }
}

function makeMatch(kind: DocumentWorkspaceKind, source: MatchSource, location: string): MatchRow {
  const hit = source.hit;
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
  const row = { kind, location, node: li, button, source };
  button.addEventListener("click", () => editor.protectNavigation(() => openResult(row)));
  return row;
}

function appendMatches(batch: DocumentWorkspaceBatch): void {
  for (const hit of batch.items) {
    if (rows.has(hit.id)) continue;
    rows.set(hit.id, makeMatch(hit.kind, { type: "local", hit, scanId: batch.scan_id }, hit.path));
  }
}

function matchKey(row: MatchRow): string | undefined {
  return row.source.type === "local" ? row.source.hit.document_key : undefined;
}

function visibleInResults(button?: HTMLButtonElement): button is HTMLButtonElement {
  return !!button && matches.contains(button) && !button.closest("[hidden]");
}

function focusResults(): void {
  workspace.removeAttribute("data-reader-open");
  const selected = selectedResult && resultButton(selectedResult);
  if (selected && visibleInResults(selected)) {
    selected.focus();
    return;
  }
  const key = checkedSelection?.key ?? (selectedResult && "source" in selectedResult ? matchKey(selectedResult) : undefined);
  const pinned = key ? pinnedKeys.get(key)?.open : undefined;
  if (visibleInResults(pinned)) pinned.focus();
  else filterInput.focus();
}

function syncSavedReader(): void {
  if (!savedReader || !libraryCurrent()) return;
  const pinned = savedReader.key ? pinnedKeys.get(savedReader.key) : undefined;
  const match = loadedMatch(savedReader.key);
  selectedResult = pinned ?? match ?? null;
  syncResultCurrent();
  checkedSelection = savedReader.key
    ? pinned ? { type: "pin", key: savedReader.key, id: pinned.entry.id } : { type: "match", key: savedReader.key }
    : null;
  const outsideResults = !match && !localPending && !searchFailed;
  editStatus.textContent = savedReader.message + (outsideResults ? " The document is outside the loaded results." : "");
}

function selectedResultKey(): Selection | null {
  if (!selectedResult) return null;
  if ("source" in selectedResult) {
    const key = matchKey(selectedResult);
    return key ? { type: "match", key } : null;
  }
  const { document_key: key, id } = selectedResult.entry;
  return key ? { type: "pin", key, id } : null;
}

function showSavedDocument(reply: WorkspaceEditSaved, selection: WorkspaceEditorSelection): void {
  if (!library || !libraryCurrent()) return;
  const origin = library;
  const scanGeneration = searchGeneration;
  const message = reply.outcome === "unchanged" ? "No changes to save."
    : reply.pins_updated === false ? "Saved. Some View pins still refer to the earlier revision." : "Saved.";
  if (reply.outcome === "saved") {
    pinChanges?.postMessage(null);
    shortlistChanges?.postMessage(null);
  }
  const source = rows.get(selection.id)?.source;
  const documentLocation = source?.type === "local" && source.scanId === selection.scanId
    ? checkedLocation(source.hit.kind, source.hit.path) : sourceName("knowledge");
  const savedSelection: Selection | null = reply.document_key ? { type: "match", key: reply.document_key } : null;
  clearPreview(SELECT_DOCUMENT);
  if (reply.body !== undefined && reply.title) {
    savedReader = { key: reply.document_key, message };
    displayContext(reply.title, documentLocation);
    showDocument(reply.body, null, reply.truncated === true);
    workspace.setAttribute("data-reader-open", "");
    backToResults.hidden = false;
    editStatus.textContent = message;
  } else {
    checkedSelection = savedSelection;
    setViewNotice(message);
  }
  const savedRead = readGeneration;
  // The editor runs the requested navigation synchronously after handing back Save.
  queueMicrotask(() => { void refreshAfterSave(origin, scanGeneration, savedRead, savedSelection); });
}

async function refreshAfterSave(origin: Library, scanGeneration: number, savedRead: number, savedSelection: Selection | null): Promise<void> {
  const current = () => !closed && library === origin && searchGeneration === scanGeneration;
  while (current()) {
    if (showingShortlist && location.hash === SHORTLIST_HASH) {
      origin.rescanOnReturn = true;
      if (parkedMemory) parkedMemory.selection = savedSelection;
      return;
    }
    if (!libraryCurrent()) return;
    const memory = rememberLibrary();
    memory.selection = readGeneration === savedRead && savedReader ? null : memory.selection ?? selectedResultKey();
    const request = requestedPreview;
    let readerToKeep: MatchRow | null = null;
    if (!memory.selection && request?.row === selectedResult) {
      // A keyless result can be checked on its issuing scan, but cannot be found in a later scan.
      const verified = await request.settled;
      if (!current()) return;
      if (request !== requestedPreview || !libraryCurrent()) continue;
      if (verified) readerToKeep = request.row;
    }
    void search(origin.query, memory, readerToKeep);
    return;
  }
}

function renderResults(): void {
  const loaded = [...rows.values(), ...providerRows];
  const term = library?.filter.trim().toLowerCase() ?? "";
  const sort = library?.sort ?? "source";
  const focused = loaded.find((row) => row.button === document.activeElement);
  const visible: Record<DocumentWorkspaceKind, MatchRow[]> = { knowledge: [], capture: [], summary: [] };
  let merged = 0;
  for (const row of loaded) {
    const key = matchKey(row);
    if (key && pinnedKeys.has(key)) {
      merged++;
    } else if (!term || row.source.hit.title.toLowerCase().includes(term) || row.location.toLowerCase().includes(term)) {
      visible[row.kind].push(row);
    }
  }
  for (const kind of ["knowledge", "capture", "summary"] as const) {
    const group = matchGroups[kind];
    const ordered = visible[kind];
    if (sort !== "source") {
      const direction = sort === "title-asc" ? 1 : -1;
      ordered.sort((a, b) => direction * titleOrder.compare(a.source.hit.title, b.source.hit.title) ||
        titleOrder.compare(a.location, b.location));
    }
    const wanted = new Set(ordered.map(({ node }) => node));
    for (const child of Array.from(group.list.children)) {
      if (!wanted.has(child as HTMLLIElement)) child.remove();
    }
    ordered.forEach(({ node }, index) => {
      const at = group.list.children[index];
      if (at !== node) group.list.insertBefore(node, at ?? null);
    });
    group.region.hidden = !ordered.length;
  }
  syncResultCurrent();
  const shown = visible.knowledge.length + visible.capture.length + visible.summary.length;
  resultCount.textContent = `Showing ${shown} of ${loaded.length} loaded ${loaded.length === 1 ? "result" : "results"}.` +
    (merged ? ` ${merged} shown in Pinned documents.` : "");
  if (focused && document.activeElement !== focused.button) {
    const key = matchKey(focused);
    const pinned = key ? pinnedKeys.get(key)?.open : undefined;
    const target = visibleInResults(focused.button) ? focused.button : visibleInResults(pinned) ? pinned : filterInput;
    target.focus({ preventScroll: true });
  }
  clearFilter.disabled = !filterInput.value;
  emptyResults.hidden = !!shown || localPending || providerPending || searchFailed || (merged > 0 && !term);
  if (!emptyResults.hidden) {
    emptyResults.textContent = term && loaded.length ? "No loaded results match this filter."
      : sourceUnavailable ? "No documents loaded from the available sources."
      : library?.query ? "No documents match this phrase."
      : "No local documents to browse. Enter a phrase to search a connected API.";
  }
}

function selectionRow(selection: Selection): MatchRow | ReferenceRow | undefined {
  if (selection.type === "match") return loadedMatch(selection.key) ?? pinnedKeys.get(selection.key);
  const row = pinRows.get(selection.id);
  return row?.entry.state === "ready" && row.entry.document_key === selection.key ? row : undefined;
}

function anchorButton(selection: Selection): HTMLButtonElement | undefined {
  const row = selectionRow(selection);
  const button = row ? resultButton(row) : undefined;
  if (visibleInResults(button)) return button;
  const pinned = pinnedKeys.get(selection.key)?.open;
  return visibleInResults(pinned) ? pinned : undefined;
}

function rememberReader(): NonNullable<LibraryMemory["reader"]> {
  return { open: workspace.hasAttribute("data-reader-open"), top: readerScroll.scrollTop };
}

function rememberLibrary(): LibraryMemory {
  const { top, bottom } = viewResultsScroll.getBoundingClientRect();
  const scroll: NonNullable<LibraryMemory["scroll"]> = { top: viewResultsScroll.scrollTop, offset: 0 };
  const candidates: Array<[HTMLButtonElement, Selection]> = [];
  for (const row of pinRows.values()) {
    const key = row.entry.document_key;
    if (key && visibleInResults(row.open)) candidates.push([row.open, { type: "pin", key, id: row.entry.id }]);
  }
  for (const row of rows.values()) {
    const key = matchKey(row);
    if (key && visibleInResults(row.button)) candidates.push([row.button, { type: "match", key }]);
  }
  let first = Infinity;
  for (const [button, selection] of candidates) {
    const rect = button.getBoundingClientRect();
    if (rect.bottom > top && rect.top < bottom && rect.top < first) {
      first = rect.top;
      scroll.offset = rect.top - top;
      scroll.anchor = selection;
    }
  }
  return { scroll, selection: checkedSelection, reader: rememberReader() };
}

function restoreLibraryMemory(): void {
  syncSavedReader();
  void checkSelectedEdit();
  const memory = pendingMemory;
  if (!memory || !libraryCurrent()) return;
  if (memory.selection) {
    const target = selectionRow(memory.selection);
    if (target) {
      memory.selection = null;
      if ("source" in target) void preview(target, false);
      else void openPinnedResult(target, false);
    } else if (!pinsChecking && (!library?.view || pageFocused()) &&
        (memory.selection.type === "pin" || !localPending)) {
      memory.selection = null;
      previewStatus.textContent = "The previously selected document is unavailable. Select a document to read it.";
    }
  }
  if (memory.scroll) {
    const { anchor, offset, top } = memory.scroll;
    const button = anchor ? anchorButton(anchor) : undefined;
    if (button) {
      viewResultsScroll.scrollTop += button.getBoundingClientRect().top - viewResultsScroll.getBoundingClientRect().top - offset;
    } else if (!localPending && !providerPending && !pinsChecking) {
      viewResultsScroll.scrollTop = top;
    }
    if (!localPending && !providerPending && !pinsChecking) memory.scroll = null;
  }
  if (!memory.selection && !memory.scroll) pendingMemory = null;
}

function openResult(row: MatchRow): void {
  if (!libraryCurrent() || !visibleInResults(row.button)) return;
  pendingMemory = null;
  const settled = row.source.type === "local" ? preview(row, true) : previewProvider(row, row.source);
  requestedPreview = { row, settled };
}

async function previewProvider(row: MatchRow, source: Extract<MatchSource, { type: "provider" }>): Promise<boolean> {
  const { hit, client, scanId } = source;
  selectResult(row, hit.title, `Knowledge-base API · ${row.location}`,
    hit.snippet ? "Excerpt from the search API." : "This result has no excerpt.", true);
  const generation = readGeneration;
  showSource(hit.url);
  article.textContent = hit.snippet;
  article.hidden = !hit.snippet;
  article.closest(".reader-scroll")?.scrollTo(0, 0);
  if (!scanId || hit.id === undefined) return !!hit.snippet;

  previewStatus.textContent = "Loading document…";
  try {
    const result = await client.call({
      type: "read_workspace_document", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      scan_id: scanId, id: hit.id,
    }, "workspace_document");
    if (!viewReaderCurrent(generation)) return false;
    showDocument(result.body, hit.url, result.truncated);
    return true;
  } catch (error) {
    if (!viewReaderCurrent(generation)) return false;
    previewStatus.textContent = hit.snippet ? "Full document unavailable. Showing the search excerpt." : "Full document unavailable.";
    return !!hit.snippet && !(error instanceof HostError && ["conflict", "unauthorized", "invalid_config", "disconnected"].includes(error.code));
  }
}

function searchCurrent(generation: number): boolean {
  // A parked library can finish its own batches, with the Shortlist reader isolated.
  return generation === searchGeneration && !closed && library !== null && !library.rescanOnReturn &&
    (location.hash === libraryHash() || (showingShortlist && location.hash === SHORTLIST_HASH));
}

async function searchProvider(query: string, settings: KnowledgeSearchStatus, generation: number): Promise<void> {
  let client: HostClient | null = null;
  let retainConnection = false;
  providerStatus.hidden = false;
  providerStatus.textContent = "Searching the knowledge-base API…";
  try {
    const host = new HostClient();
    client = providerHost = host;
    host.onHostExit(() => {
      const selected = selectedResult && "source" in selectedResult ? selectedResult.source : undefined;
      const retained = retainedReader?.source;
      if ((selected?.type === "provider" && selected.client === host) ||
          (providerHost === host && retained?.type === "provider" && retained.revision === settings.revision)) {
        clearPreview("The native host disconnected. Refresh to check this document again.");
      }
    });
    const endpointHost = new URL(settings.url ?? "").host;
    const searchApi = (includeIds: boolean) => host.call({
      type: "search_knowledge_base", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
      query, expected_revision: settings.revision,
      ...(includeIds ? { include_document_ids: true } : {}),
    }, "knowledge_search_results");
    const response = await searchApi(true).catch((error: unknown) => {
      if (!unsupported(error) || !searchCurrent(generation)) throw error;
      return searchApi(false);
    });
    if (!searchCurrent(generation)) return;
    for (const hit of response.items) {
      providerRows.push(makeMatch("knowledge", { type: "provider", hit, client: host, scanId: response.scan_id,
        revision: settings.revision }, endpointHost));
    }
    const count = response.items.length;
    providerStatus.textContent = `${count} ${count === 1 ? "match" : "matches"} from ${endpointHost}.` +
      (response.limited ? " Showing the first 50 results." : "");
    retainConnection = response.scan_id !== undefined;
  } catch (error) {
    if (searchCurrent(generation)) {
      sourceUnavailable = true;
      providerStatus.textContent = "Knowledge-base search failed. " + explain(error);
    }
  } finally {
    if (!retainConnection) {
      client?.disconnect();
      if (providerHost === client) providerHost = null;
    }
    if (searchCurrent(generation)) {
      providerPending = false;
      renderResults();
      restoreLibraryMemory();
    }
  }
}

function reportProgress(batch: DocumentWorkspaceBatch, browsing: boolean): void {
  const count = `${batch.checked} ${batch.checked === 1 ? "file" : "files"} checked.`;
  const messages = [batch.complete ? count : `${browsing ? "Browsing" : "Searching"}… ${count}`];
  if (batch.limited) messages.push("The local scan reached its 1,000-result limit." + (browsing ? "" : " Use a narrower search to see more specific results."));
  if (batch.knowledge_unavailable) messages.push("Choose or reconnect a knowledge base folder to see its documents.");
  if (batch.captures_unavailable || batch.summaries_unavailable) {
    const missing = batch.captures_unavailable && batch.summaries_unavailable ? "captured pages and saved summaries"
      : batch.captures_unavailable ? "captured pages" : "saved summaries";
    messages.push(`Choose or reconnect the Brauser home folder to see ${missing}.`);
  }
  if (batch.knowledge_unavailable || batch.summaries_unavailable || batch.captures_unavailable) {
    folderSettings.hidden = false;
    sourceUnavailable = true;
  }
  if (batch.skipped) messages.push(batch.skipped + (batch.skipped === 1 ? " item could not be searched." : " items could not be searched."));
  status.textContent = messages.join(" ");
}

function resetMatches(keepReader = false): void {
  if (Object.values(matchGroups).some(({ list }) => list.contains(document.activeElement))) {
    filterInput.focus({ preventScroll: true });
  }
  providerHost?.disconnect();
  providerHost = null;
  providerStatus.hidden = true;
  providerStatus.textContent = "";
  folderSettings.hidden = true;
  rows.clear();
  providerRows.length = 0;
  localPending = providerPending = searchFailed = sourceUnavailable = false;
  if (showingShortlist) return;
  if (!keepReader) {
    clearPreview(SELECT_DOCUMENT);
  } else {
    // The verified body can outlive a scan, but its edit proof cannot.
    readGeneration++;
    discardProofs();
    editContext = editCheck = null;
    requestedPreview = null;
    if (retainedReader) {
      selectedResult = null;
      syncResultCurrent();
    }
    if (document.activeElement === edit) heading.focus({ preventScroll: true });
    edit.hidden = true;
  }
}

async function search(query: string, memory: LibraryMemory | null = null, readerToKeep: MatchRow | null = null): Promise<void> {
  const generation = ++searchGeneration;
  if (library) library.rescanOnReturn = false;
  retainedReader = readerToKeep;
  resetMatches((savedReader !== null || readerToKeep !== null) && memory !== null && memory.selection === null);
  pendingMemory = memory;
  const browsing = !query;
  localPending = true;
  status.textContent = browsing ? "Browsing…" : "Searching…";
  if (library?.view && pageFocused()) void refreshPins();
  renderResults();
  if (!memory) viewResultsScroll.scrollTop = 0;
  let summariesOnly = false;
  let providerRevision: string | undefined;
  if (!browsing) {
    try {
      const settings = await readKnowledgeSearch(viewClient());
      if (!searchCurrent(generation)) return;
      if (settings.url) {
        summariesOnly = providerPending = true;
        providerRevision = settings.revision;
        void searchProvider(query, settings, generation);
      }
    } catch (error) {
      if (!searchCurrent(generation)) return;
      if (!knowledgeSearchUnsupported(error)) {
        summariesOnly = sourceUnavailable = true;
        providerStatus.hidden = false;
        providerStatus.textContent = "Knowledge-base search settings are unavailable. " + explain(error);
      }
    }
  }
  if (retainedReader?.source.type === "provider" && retainedReader.source.revision !== providerRevision) {
    clearPreview("The knowledge-base search connection changed.");
  }
  if (summariesOnly && (savedReader || (retainedReader?.source.type === "local" && retainedReader.kind === "knowledge"))) {
    clearPreview("Local Markdown is unavailable with the current source settings.");
  }
  let scanId: string | null = null;
  let includeBrowse = true;
  let includeCaptures = true;
  try {
    while (searchCurrent(generation)) {
      const requestBatch = (): Promise<DocumentWorkspaceBatch> => viewClient().call({
        type: "search_document_workspace", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
        query, scan_id: scanId, ...(includeBrowse ? { browse: browsing } : {}), ...(summariesOnly ? { summaries_only: true } : {}),
        ...(includeCaptures ? { include_captures: true } : {}),
      }, "document_workspace_batch");
      const retryable = (error: unknown) => scanId === null && unsupported(error) && searchCurrent(generation);
      const batch = await requestBatch().catch((error: unknown) => {
        if (!includeCaptures || !retryable(error)) throw error;
        // Keep Browse usable with hosts that predate captured Workspace results.
        includeCaptures = false;
        return requestBatch();
      }).catch((error: unknown) => {
        if (browsing || !includeBrowse || !retryable(error)) throw error;
        includeBrowse = false;
        return requestBatch();
      });
      if (!searchCurrent(generation)) return;
      if (scanId !== null && scanId !== batch.scan_id) throw new HostError("conflict", "The scan changed. Refresh to continue.");
      scanId = batch.scan_id;
      if (batch.knowledge_unavailable && (savedReader || (retainedReader?.source.type === "local" && retainedReader.kind === "knowledge"))) {
        clearPreview("The knowledge base is unavailable.");
      } else if (batch.summaries_unavailable && retainedReader?.kind === "summary") {
        clearPreview("Saved summaries are unavailable.");
      } else if (batch.captures_unavailable && retainedReader?.kind === "capture") {
        clearPreview("Captured pages are unavailable.");
      }
      appendMatches(batch);
      localPending = !batch.complete;
      reportProgress(batch, browsing);
      if (!includeCaptures) status.textContent += " Update the native host to see captured pages here.";
      renderResults();
      restoreLibraryMemory();
      if (batch.complete) return;
      // Let navigation, preview clicks and a paint run between batches.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch (error) {
    if (!searchCurrent(generation)) return;
    if (error instanceof HostError && ["conflict", "unauthorized", "invalid_config"].includes(error.code)) {
      if (Object.values(matchGroups).some(({ list }) => list.contains(document.activeElement))) filterInput.focus();
      rows.clear();
      invalidateAuthority("The document could not be checked. Refresh to continue.");
    }
    searchFailed = true;
    status.textContent = browsing && unsupported(error)
      ? "Browse needs a newer Brauser native host. You can still search by phrase or open a saved View."
      : (browsing ? "Browse stopped. " : "Search stopped. ") + explain(error);
  } finally {
    if (searchCurrent(generation) && localPending) {
      localPending = false;
      renderResults();
      restoreLibraryMemory();
    }
    syncSavedReader();
  }
}

function setViewNotice(message: string): void {
  viewNotice.textContent = message;
  viewNotice.hidden = !message;
}

function syncLibraryControls(): void {
  if (!library) return;
  const { view, query, sort } = library;
  const options = [new Option("Browse", ""), ...views.map((item) => new Option(documentViewName(item), item.id))];
  if (query && !view) {
    const oneOff = new Option("One-off search", "search");
    oneOff.disabled = true;
    options.splice(1, 0, oneOff);
  }
  savedView.replaceChildren(...options);
  savedView.value = view?.id ?? (query ? "search" : "");
  savedView.disabled = !query && views.length === 0;
  manageView.hidden = !view;
  saveView.hidden = !!view || !query;
  refresh.disabled = workspace.hidden = false;
  pinsPane.hidden = !view;
  matchesHeading.textContent = view ? documentViewName(view) : query ? "Search results" : "Browse";
  sortSelect.value = sort;
}

function applyLibraryRoute(): void {
  const fragment = location.hash.slice(1);
  if (fragment && viewsDirty) return;
  const view = views.find((item) => item.id === fragment);
  const query = view?.query ?? (fragment ? "" : oneOffQuery);
  if (editor.active && (library?.view?.id !== view?.id || library?.query !== query)) {
    editor.protectNavigation(applyLibraryRoute);
    return;
  }
  if (fragment && !view) {
    history.replaceState(null, "", location.pathname + location.search);
    oneOffQuery = "";
    setViewNotice("That View isn’t available. Browse or choose a saved View.");
  }
  const sort = view ? pendingSort?.viewId === view.id ? pendingSort.sort : view.sort : browseSort;
  if (library && library.view?.id === view?.id && library.query === query) {
    library.view = view;
    library.sort = sort;
    syncLibraryControls();
    if (library.rescanOnReturn) {
      const memory = parkedMemory;
      parkedMemory = null;
      void search(query, memory);
      return;
    }
    if (parkedMemory) {
      pendingMemory = parkedMemory;
      parkedMemory = null;
      if (view) void refreshPins();
    }
    renderResults();
    restoreLibraryMemory();
    return;
  }
  parkedMemory = blurredPinSelection = null;
  resetPins();
  library = { view, query, sort, filter: "", rescanOnReturn: false };
  searchInput.value = query;
  filterInput.value = "";
  syncLibraryControls();
  void search(query);
}

async function loadViews(): Promise<void> {
  const generation = ++savedGeneration;
  try {
    const available = await listDocumentViews();
    if (generation !== savedGeneration || closed || location.hash === SHORTLIST_HASH) return;
    views = available;
    viewsDirty = false;
    applyLibraryRoute();
  } catch {
    if (generation === savedGeneration && !closed && location.hash !== SHORTLIST_HASH) {
      if (editor.active) {
        setViewNotice("Could not load saved Views. Refresh to try again.");
        return;
      }
      history.replaceState(null, "", location.pathname + location.search);
      oneOffQuery = "";
      setViewNotice("Could not load saved Views. Refresh to try again.");
      applyLibraryRoute();
    }
  }
}

function navigateToView(id: string): void {
  oneOffQuery = "";
  setViewNotice("");
  const hash = id ? `#${id}` : "";
  if (location.hash !== hash) history.pushState(null, "", location.pathname + location.search + hash);
  applyRoute();
}

function submitWorkspaceSearch(phrase: string): void {
  if (showingShortlist || closed) return;
  let query = "";
  try {
    if (phrase.trim()) query = documentSearchPhrase(phrase);
  } catch (error) {
    setViewNotice(explain(error));
    return;
  }
  setViewNotice("");
  oneOffQuery = query;
  if (location.hash) history.pushState(null, "", location.pathname + location.search);
  if (libraryCurrent() && library?.query === query) refreshWorkspace();
  else applyRoute();
}

function refreshWorkspace(): void {
  if (!library || !libraryCurrent()) return;
  const memory = rememberLibrary();
  if (viewsDirty) void loadViews();
  void search(library.query, memory);
}

function filterResults(): void {
  if (!libraryCurrent() || !library) return;
  if (pendingMemory) pendingMemory.scroll = null;
  library.filter = filterInput.value;
  renderResults();
  viewResultsScroll.scrollTop = 0;
}

function clearResultFilter(): void {
  filterInput.focus();
  filterInput.value = "";
  filterResults();
}

async function changeResultSort(): Promise<void> {
  const sort = sortSelect.value;
  if (!library || !libraryCurrent() || !isDocumentViewSort(sort)) return;
  const current = library;
  if (pendingMemory) pendingMemory.scroll = null;
  current.sort = sort;
  renderResults();
  if (!current.view) {
    browseSort = sort;
    return;
  }
  const change = { viewId: current.view.id, sort };
  pendingSort = change;
  try {
    const { view } = await updateDocumentView(change.viewId, { sort });
    if (pendingSort !== change) return;
    if (library === current) current.view = view;
  } catch (error) {
    if (pendingSort === change && library === current && libraryCurrent()) {
      current.sort = current.view.sort;
      sortSelect.value = current.sort;
      renderResults();
      setViewNotice("Could not save the sort order. " + explain(error));
    }
  } finally {
    if (pendingSort === change) pendingSort = null;
  }
}

function showViewDialog(mode: typeof dialogMode): void {
  if (!library || !libraryCurrent() || dialogBusy) return;
  const view = library.view;
  if (mode === "create" ? !library.query || !!view : !view) return;
  dialogMode = mode;
  dialogView = view;
  duplicate = undefined;
  const confirm = mode === "delete" || mode === "clear";
  viewFields.hidden = confirm;
  viewConfirm.hidden = !confirm;
  viewDialogHeading.textContent = mode === "create" ? "Save as View" : mode === "manage" ? "Manage View"
    : mode === "delete" ? "Delete View" : "Clear View pins";
  viewSubmit.textContent = mode === "manage" ? "Save changes" : mode === "create" ? "Save View"
    : mode === "delete" ? "Delete View" : "Clear pins";
  viewLabel.value = view?.label ?? "";
  viewQuery.value = library.query;
  viewQuery.readOnly = mode === "create";
  viewConfirm.textContent = mode === "delete" && view ? `Delete “${documentViewName(view)}” and its pins?` : "Clear all pins in this View?";
  openDuplicate.hidden = true;
  deleteView.hidden = mode !== "manage";
  viewDialogStatus.textContent = "";
  if (!viewDialog.open) viewDialog.showModal();
  if (confirm) cancelDialog.focus();
  else viewLabel.focus();
}

function cancelViewDialog(): void {
  if (!dialogBusy) viewDialog.close();
}

async function submitViewDialog(event: SubmitEvent): Promise<void> {
  event.preventDefault();
  if (dialogBusy || !libraryCurrent()) return;
  const mode = dialogMode;
  const view = dialogView;
  const query = viewQuery.value;
  const label = viewLabel.value;
  dialogBusy = true;
  viewSubmit.setAttribute("aria-disabled", "true");
  duplicate = undefined;
  openDuplicate.hidden = true;
  viewDialogStatus.textContent = "";
  try {
    if (mode === "delete" && view) {
      await removeDocumentView(view.id, () => clearViewPins(view.id));
      views = views.filter(({ id }) => id !== view.id);
      viewDialog.close();
      if (library?.view?.id === view.id && libraryCurrent()) navigateToView("");
      setViewNotice("View deleted.");
      if (libraryCurrent()) searchInput.focus();
    } else if (mode === "clear" && view) {
      await withExistingDocumentView(view.id, () => clearViewPins(view.id));
      viewDialog.close();
      if (library?.view?.id === view.id) void refreshPins("Pins cleared.");
    } else {
      const result = mode === "manage" && view
        ? await updateDocumentView(view.id, {
          ...(query !== view.query ? { query } : {}),
          ...(label !== (view.label ?? "") ? { label } : {}),
        })
        : await createDocumentView(query, label);
      if (result.duplicate) {
        duplicate = result.view;
        viewDialogStatus.textContent = `“${documentViewName(result.view)}” already uses this phrase.`;
        openDuplicate.hidden = false;
        openDuplicate.focus();
      } else {
        const updated = result.view;
        views = [...views.filter(({ id }) => id !== updated.id), updated];
        viewDialog.close();
        if (mode === "create" && libraryCurrent()) {
          navigateToView(updated.id);
          savedView.focus();
        } else if (libraryCurrent()) {
          applyLibraryRoute();
        }
      }
    }
  } catch (error) {
    viewDialogStatus.textContent = explain(error);
  } finally {
    dialogBusy = false;
    viewSubmit.removeAttribute("aria-disabled");
  }
}

function openDuplicateView(): void {
  if (!duplicate || dialogBusy) return;
  const id = duplicate.id;
  viewDialog.close();
  navigateToView(id);
  savedView.focus();
}

function clearDuplicateChoice(): void {
  if (!duplicate) return;
  duplicate = undefined;
  openDuplicate.hidden = true;
  viewDialogStatus.textContent = "";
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

function suspendPins(): void {
  if (!pinScope && !pinsChecking && !pinRows.size) return;
  if (checkedSelection?.type === "pin") blurredPinSelection = checkedSelection;
  resetPins();
  pinListStatus.textContent = "Return to this tab to check pins.";
}

function syncWorkspaceFocus(): void {
  syncShortlistFocus();
  if (!library?.view || !libraryCurrent()) return;
  if (!pageFocused()) suspendPins();
  else if (!pinScope && !pinsChecking) void refreshPins();
}

function applyRoute(): void {
  if (closed) return;
  const wasShortlist = showingShortlist;
  const nextShortlist = location.hash === SHORTLIST_HASH;
  if (wasShortlist && nextShortlist) return;
  if (nextShortlist && library) parkedMemory = rememberLibrary();
  if (viewDialog.open && !dialogBusy) viewDialog.close();
  showingShortlist = nextShortlist;
  viewControls.hidden = viewStatus.hidden = matches.hidden = shortlistButton.hidden = showingShortlist;
  shortlistPane.hidden = backToView.hidden = !showingShortlist;
  if (showingShortlist) {
    savedGeneration++;
    workspace.hidden = false;
    backToView.textContent = library?.view ? "Back to View" : library?.query ? "Back to search" : "Back to Views";
    shortlistStatus.textContent = "Focus this tab to check Shortlist.";
    suspendPins();
    blurredPinSelection = null;
    pendingMemory = null;
    clearPreview("Select a kept document to read it.");
    shortlistHeading.focus();
    syncShortlistFocus();
  } else {
    if (wasShortlist) {
      suspendShortlist();
      clearPreview(SELECT_DOCUMENT);
      if (location.hash !== libraryHash()) parkedMemory = null;
      workspace.hidden = !library || (viewsDirty && !!location.hash);
      shortlistButton.focus({ preventScroll: true });
    }
    if (viewsDirty && location.hash && location.hash !== libraryHash()) {
      clearPreview(SELECT_DOCUMENT);
      refresh.disabled = workspace.hidden = true;
      status.textContent = "Loading saved Views…";
    }
    if (!location.hash || !viewsDirty) applyLibraryRoute();
    if (viewsDirty) void loadViews();
    else if (wasShortlist) syncWorkspaceFocus();
  }
}

function invalidateAuthority(message = SELECT_DOCUMENT): void {
  editor.suspend();
  parkedMemory = pendingMemory = blurredPinSelection = null;
  if (canDisplayShortlist()) void refreshShortlist();
  if (!showingShortlist) {
    clearPreview(message);
    resetPins();
    if (library?.view) void refreshPins();
  }
}

function sourceSettingsChanged(): void {
  if (closed) return;
  if (library) {
    searchGeneration++;
    resetMatches();
    searchFailed = true;
    status.textContent = "Source settings changed. Refresh to check the available documents.";
    renderResults();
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
  pinChanges = new BroadcastChannel(PIN_CHANGE_CHANNEL);
  pinChanges.addEventListener("message", (event) => {
    if (event.data === null || event.data === library?.view?.id) void refreshPins();
  });
}

function openShortlistRoute(): void {
  openedFromWorkspace = true;
  history.pushState({ workspaceShortlist: true }, "", SHORTLIST_HASH);
  applyRoute();
}

function backToLibrary(): void {
  if (openedFromWorkspace && history.state?.workspaceShortlist === true) {
    history.back();
  } else {
    history.replaceState(null, "", location.pathname + location.search);
    applyRoute();
  }
}

function focusShortlist(): void {
  workspace.removeAttribute("data-reader-open");
  (shortlistRows.get(selectedShortlistId ?? "")?.querySelector("button") ?? shortlistHeading).focus();
}

function suspendWorkspaceFocus(): void {
  discardProofs();
  suspendShortlist();
  suspendPins();
}

function workspaceVisibilityChanged(): void {
  if (document.visibilityState !== "visible") suspendWorkspaceFocus();
  else syncWorkspaceFocus();
}

function closeWorkspace(): void {
  editor.suspend();
  closed = true;
  searchGeneration++;
  savedGeneration++;
  library = null;
  viewsDirty = true;
  parkedMemory = pendingMemory = blurredPinSelection = null;
  suspendShortlist();
  resetMatches();
  resetPins();
  clearPreview(showingShortlist ? "Select a kept document to read it." : SELECT_DOCUMENT);
  viewHost?.disconnect();
  viewHost = null;
  shortlistHost?.disconnect();
  shortlistHost = null;
  pinsHost?.disconnect();
  pinsHost = null;
  oldPreviewHost = false;
  settingsChanges?.close();
  settingsChanges = null;
  shortlistChanges?.close();
  shortlistChanges = null;
  pinChanges?.close();
  pinChanges = null;
}

function restoreWorkspace(event: PageTransitionEvent): void {
  if (!event.persisted) return;
  closed = false;
  watchWorkspaceChanges();
  if (showingShortlist && location.hash === SHORTLIST_HASH) syncShortlistFocus();
  else applyRoute();
}

function workspaceStorageChanged(changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string): void {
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
}

function cancelScrollRestore(): void {
  if (pendingMemory) pendingMemory.scroll = null;
}

function workspaceHashChanged(): void {
  if (!editor.active || location.hash === libraryHash()) {
    applyRoute();
    return;
  }
  const target = location.href;
  const state: unknown = history.state;
  history.replaceState(null, "", location.pathname + location.search + libraryHash());
  editor.protectNavigation(() => {
    history.replaceState(state, "", target);
    applyRoute();
  });
}

savedView.addEventListener("change", () => {
  const id = savedView.value;
  if (editor.active) syncLibraryControls();
  editor.protectNavigation(() => navigateToView(id));
});
searchForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const phrase = searchInput.value;
  editor.protectNavigation(() => submitWorkspaceSearch(phrase));
});
refresh.addEventListener("click", () => editor.protectNavigation(() => refreshWorkspace()));
saveView.addEventListener("click", () => editor.protectNavigation(() => showViewDialog("create")));
manageView.addEventListener("click", () => editor.protectNavigation(() => showViewDialog("manage")));
clearPins.addEventListener("click", () => editor.protectNavigation(() => showViewDialog("clear")));
deleteView.addEventListener("click", () => showViewDialog("delete"));
viewForm.addEventListener("submit", (event) => { void submitViewDialog(event); });
viewFields.addEventListener("input", clearDuplicateChoice);
cancelDialog.addEventListener("click", cancelViewDialog);
viewDialog.addEventListener("cancel", (event) => { if (dialogBusy) event.preventDefault(); });
openDuplicate.addEventListener("click", openDuplicateView);
filterInput.addEventListener("input", filterResults);
clearFilter.addEventListener("click", clearResultFilter);
sortSelect.addEventListener("change", () => { void changeResultSort(); });
for (const event of ["wheel", "touchstart", "pointerdown", "keydown"]) {
  viewResultsScroll.addEventListener(event, cancelScrollRestore, { passive: true });
}
keep.addEventListener("click", () => { void keepDocument(); });
pin.addEventListener("click", () => { void pinDocument(); });
edit.addEventListener("click", openEditor);
recheckPins.addEventListener("click", () => { void refreshPins(); });
backToResults.addEventListener("click", focusResults);
shortlistButton.addEventListener("click", () => editor.protectNavigation(openShortlistRoute));
backToView.addEventListener("click", backToLibrary);
shortlistRetry.addEventListener("click", () => { void refreshShortlist(); });
backToShortlist.addEventListener("click", focusShortlist);
window.addEventListener("hashchange", workspaceHashChanged);
window.addEventListener("focus", syncWorkspaceFocus);
window.addEventListener("blur", suspendWorkspaceFocus);
document.addEventListener("visibilitychange", workspaceVisibilityChanged);
window.addEventListener("pagehide", closeWorkspace);
window.addEventListener("pageshow", restoreWorkspace);
chrome.storage.onChanged.addListener(workspaceStorageChanged);
watchWorkspaceChanges();
applyRoute();
