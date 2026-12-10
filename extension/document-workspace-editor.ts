import type { WorkspaceEditSaved, WorkspaceEditStatus } from "../protocol/ts/generated.js";
import { HostError, newRequestId, PROTOCOL_VERSION, UNSUPPORTED_REQUEST_TEXT, type HostClient } from "./native.js";
import { renderMarkdown } from "./summary-reader.js";

export interface WorkspaceEditorSelection {
  scanId: string;
  id: number;
  profileKey: string;
  title: string;
}

export interface WorkspaceEditorOptions {
  mount: HTMLElement;
  reader?: HTMLElement;
  onActiveChanged?(active: boolean): void;
  /** Return the existing View client that issued this selection. */
  getHost(): HostClient | null;
  /** The reader is visible again when this fires. Only verified outcomes reach it. */
  onSaved(reply: WorkspaceEditSaved, selection: WorkspaceEditorSelection): void;
  onExit(): void;
}

export interface WorkspaceEditor {
  readonly active: boolean;
  open(selection: WorkspaceEditorSelection): Promise<void>;
  protectNavigation(action: () => void): void;
  /** Immediately hide the draft and invalidate outstanding replies when authority changes. */
  suspend(): void;
}

type Action = () => void;
type Phase = "opening" | "editing" | "conflict" | "recheck" | "suspended" | "recovery";
type Work = "save" | "check" | "copy";

interface Revision {
  revision: string;
  text: string;
}

interface ConnectedSession {
  host: HostClient;
  connection: { generation: number };
  generation: number;
}

interface Session {
  selection: WorkspaceEditorSelection;
  connection: ConnectedSession | null;
  readerWasHidden: HTMLElement["hidden"];
  phase: Phase;
  work: Work | null;
  token: string | null;
  base: Revision | null;
  draft: string;
  latest: Revision | null;
  awaitingReceipt: boolean;
  saveRejection: string | null;
}

// Use the settings operation's extended timeout for the user-driven picker.
const PICKER_TIMEOUT_MS = 120_000;
const MAX_SOURCE_BYTES = 256 * 1024;
const AUTHORITY_ENDED = "Editing permission is unavailable. Return to the reader and reopen the document to edit again.";

function button(label: string, action: Action): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.addEventListener("click", action);
  return element;
}

function sourceField(label: string): HTMLTextAreaElement {
  const field = document.createElement("textarea");
  field.className = "workspace-editor-source";
  field.setAttribute("aria-label", label);
  field.autocomplete = "off";
  field.setAttribute("autocapitalize", "off");
  field.setAttribute("writingsuggestions", "false");
  field.spellcheck = false;
  return field;
}

function requestEnvelope() {
  return { protocol_version: PROTOCOL_VERSION, request_id: newRequestId() };
}

function issuingHost(current: Session): HostClient | null {
  const binding = current.connection;
  return binding?.host.connected && binding.generation === binding.connection.generation ? binding.host : null;
}

function authorityError(error: unknown): boolean {
  return error instanceof HostError && ["unauthorized", "not_configured", "invalid_config", "disconnected",
    "unsupported_protocol_version"].includes(error.code);
}

function rejectedSaveMessage(error: unknown): string | null {
  if (!(error instanceof HostError)) return null;
  switch (error.code) {
    case "conflict":
      return "Save was refused because the document changed. Review your draft before saving again.";
    case "internal":
      return "Could not finish the Markdown save. Check disk space and file permissions, then try again.";
    case "service_unavailable":
      return "The native host refused this Markdown save. Review the draft and file permissions before trying again.";
    case "invalid_request":
      return "The native host rejected the Save request. Reopen the document if the problem continues.";
    case "cancelled":
      return "Save was canceled. Choose Save to try again.";
    default:
      return null;
  }
}

export function createWorkspaceEditor(options: WorkspaceEditorOptions): WorkspaceEditor {
  const { mount, reader } = options;
  let session: Session | null = null;
  let navigation: Action | null = null;
  let previewing = false;
  let unloadGuard = false;
  const connections = new WeakMap<HostClient, { generation: number }>();

  const panel = document.createElement("section");
  panel.className = "workspace-editor";
  panel.setAttribute("translate", "no");
  const heading = document.createElement("h2");
  heading.id = "workspace-editor-heading";
  heading.tabIndex = -1;
  panel.setAttribute("aria-labelledby", heading.id);
  const status = document.createElement("p");
  status.className = "workspace-editor-status";
  status.setAttribute("role", "status");
  const recovery = document.createElement("p");
  recovery.className = "workspace-editor-recovery";
  const dirtyStatus = document.createElement("p");
  dirtyStatus.className = "workspace-editor-dirty";
  dirtyStatus.textContent = "Unsaved changes";

  const actions = document.createElement("div");
  actions.className = "workspace-editor-tools";
  const saveButton = button("Save", () => { void save(); });
  saveButton.className = "workspace-editor-save";
  saveButton.setAttribute("aria-keyshortcuts", "Control+S Meta+S");
  const checkButton = button("Check", () => { if (session) void check(session); });
  const copyButton = button("Copy draft", () => { if (session) void check(session, "copy"); });
  const cancelButton = button("Cancel", () => protectNavigation(() => {}));
  actions.append(saveButton, checkButton, copyButton, cancelButton);

  const modes = document.createElement("div");
  modes.className = "workspace-editor-tools";
  const writeButton = button("Write", () => showPreview(false));
  const previewButton = button("Preview", () => showPreview(true));
  const wrap = document.createElement("input");
  wrap.type = "checkbox";
  const wrapLabel = document.createElement("label");
  wrapLabel.append(wrap, "Wrap lines");
  wrap.addEventListener("change", updateWrap);
  const findButton = button("Find in source", () => setFind(find.hidden !== false));
  findButton.setAttribute("aria-controls", "workspace-editor-find");
  findButton.setAttribute("aria-keyshortcuts", "Control+F Meta+F");
  modes.append(writeButton, previewButton, wrapLabel, findButton);

  const find = document.createElement("form");
  find.className = "workspace-editor-tools";
  find.id = "workspace-editor-find";
  find.setAttribute("role", "search");
  find.setAttribute("aria-label", "Find in source");
  const query = document.createElement("input");
  query.type = "search";
  query.autocomplete = "off";
  query.spellcheck = false;
  query.setAttribute("aria-label", "Find in Markdown source");
  const findStatus = document.createElement("p");
  findStatus.setAttribute("role", "status");
  const previousMatch = button("Previous", () => findMatch(-1));
  previousMatch.setAttribute("aria-keyshortcuts", "Shift+F3");
  const nextMatch = button("Next", () => findMatch(1));
  nextMatch.setAttribute("aria-keyshortcuts", "F3");
  find.append(query, previousMatch, nextMatch, findStatus);
  find.addEventListener("submit", (event) => { event.preventDefault(); findMatch(1); });
  query.addEventListener("input", () => { findStatus.textContent = ""; });

  const fields = document.createElement("div");
  fields.className = "workspace-editor-fields";
  let source = makeSource();
  const preview = document.createElement("article");
  preview.className = "workspace-editor-preview";
  preview.tabIndex = 0;
  preview.setAttribute("aria-label", "Markdown preview");
  const comparison = document.createElement("section");
  comparison.className = "workspace-editor-comparison";
  const latestHeading = document.createElement("h3");
  latestHeading.textContent = "Latest on disk";
  const reconcileButton = button("Reconcile draft", reconcile);
  const latestSource = sourceField("Latest Markdown on disk");
  latestSource.readOnly = true;
  comparison.append(latestHeading, reconcileButton, latestSource);
  fields.append(source, preview, comparison);

  const header = document.createElement("header");
  header.append(heading, actions, dirtyStatus, status, recovery, modes, find);
  panel.append(header, fields);

  const prompt = document.createElement("dialog");
  prompt.className = "workspace-editor-prompt";
  const promptHeading = document.createElement("h2");
  promptHeading.id = "workspace-editor-prompt-heading";
  promptHeading.textContent = "Unsaved changes";
  const promptText = document.createElement("p");
  promptText.id = "workspace-editor-prompt-text";
  prompt.setAttribute("aria-labelledby", promptHeading.id);
  prompt.setAttribute("aria-describedby", promptText.id);
  const promptActions = document.createElement("div");
  promptActions.className = "workspace-editor-tools";
  const stayButton = button("Stay", stay);
  const discardButton = button("Discard", () => {
    if (navigation && !savePending()) leave(navigation);
  });
  const promptSave = button("Save", saveAndLeave);
  promptSave.className = "workspace-editor-save";
  promptActions.append(stayButton, discardButton, promptSave);
  prompt.append(promptHeading, promptText, promptActions);
  prompt.addEventListener("cancel", (event) => { event.preventDefault(); stay(); });
  panel.append(prompt);
  mount.classList.add("workspace-editor-mount");
  mount.hidden = true;
  mount.replaceChildren(panel);

  function makeSource(): HTMLTextAreaElement {
    const field = sourceField("Markdown source");
    field.addEventListener("input", () => {
      if (session?.phase !== "editing" || session.work || field !== source) return;
      session.draft = field.value;
      update();
    });
    return field;
  }

  function dirty(): boolean {
    return !!session?.base && session.draft !== session.base.text;
  }

  function showsSource(): boolean {
    return session?.phase === "editing" || session?.phase === "conflict";
  }

  function canSave(): boolean {
    return session?.phase === "editing" && session.work === null && dirty();
  }

  function savePending(): boolean {
    return session?.work === "save" || (session?.work === "check" && session.awaitingReceipt);
  }

  function beforeUnload(event: BeforeUnloadEvent): void {
    event.preventDefault();
    event.returnValue = true;
  }

  function update(): void {
    const changed = dirty();
    if (changed !== unloadGuard) {
      if (changed) window.addEventListener("beforeunload", beforeUnload);
      else window.removeEventListener("beforeunload", beforeUnload);
      unloadGuard = changed;
    }
    const visible = showsSource();
    const hasLatest = visible && session?.latest != null;
    panel.dataset.state = session?.phase ?? "";
    dirtyStatus.hidden = !changed;
    recovery.hidden = !recovery.textContent;
    modes.hidden = fields.hidden = !visible;
    source.hidden = !visible || previewing;
    source.readOnly = session?.phase !== "editing" || session.work !== null;
    preview.hidden = !visible || !previewing;
    writeButton.setAttribute("aria-pressed", String(!previewing));
    previewButton.setAttribute("aria-pressed", String(previewing));
    comparison.hidden = !hasLatest;
    reconcileButton.hidden = session?.phase !== "conflict";
    reconcileButton.disabled = session?.work != null;
    reconcileButton.textContent = changed ? "Reconcile draft" : "Use latest text";
    saveButton.hidden = !visible && session?.phase !== "recheck";
    saveButton.disabled = !canSave();
    checkButton.hidden = !session?.token || session.phase === "recovery";
    checkButton.disabled = session?.work != null;
    copyButton.hidden = !visible || !changed;
    copyButton.disabled = session?.work != null;
    cancelButton.disabled = savePending();
    findButton.setAttribute("aria-expanded", String(!find.hidden));
    if (prompt.open) {
      promptSave.disabled = !canSave();
      discardButton.disabled = savePending();
      promptText.textContent = savePending() ? "Waiting for the source save to finish."
        : canSave() ? "Save your draft before leaving this document?"
        : "Discard your draft or stay in the editor.";
    }
  }

  function updateWrap(): void {
    for (const field of [source, latestSource]) field.wrap = wrap.checked ? "soft" : "off";
  }

  function showPreview(show: boolean): void {
    if (!showsSource() || !session) return;
    previewing = show;
    if (show) {
      renderMarkdown(preview, session.draft);
      if (!preview.hasChildNodes()) preview.textContent = "No Markdown to preview.";
    } else preview.replaceChildren();
    update();
  }

  function setFind(show: boolean): void {
    if (show && !showsSource()) return;
    find.hidden = !show;
    findButton.setAttribute("aria-expanded", String(show));
    if (show) {
      showPreview(false);
      query.focus();
      query.select();
    }
  }

  function findMatch(direction: 1 | -1): void {
    if (!session || !showsSource() || !query.value) return;
    const { draft } = session;
    const term = query.value;
    const from = source.selectionStart - 1;
    const position = direction === 1 ? draft.indexOf(term, source.selectionEnd)
      : from < 0 ? -1 : draft.lastIndexOf(term, from);
    const match = position >= 0 ? position : direction === 1 ? draft.indexOf(term) : draft.lastIndexOf(term);
    findStatus.textContent = match < 0 ? "No matches." : position < 0 ? "Search wrapped." : "Match found.";
    if (match < 0) return;
    showPreview(false);
    source.focus();
    source.setSelectionRange(match, match + term.length);
  }

  function clearText(): void {
    // Replacing the textarea also drops its browser undo history on authority loss.
    source.value = "";
    const blank = makeSource();
    source.replaceWith(blank);
    source = blank;
    updateWrap();
    latestSource.value = query.value = "";
    preview.replaceChildren();
    previewing = false;
    findStatus.textContent = "";
    setFind(false);
  }

  function updateText(current: Session): void {
    if (source.value !== current.draft) source.value = current.draft;
    latestSource.value = current.latest?.text ?? "";
    if (previewing) showPreview(true);
    else update();
  }

  function accepts(current: Session): boolean {
    return session === current && current.phase !== "suspended" && issuingHost(current) !== null;
  }

  function suspend(message = session?.awaitingReceipt
    ? "Editing permission ended before Save could be confirmed. Check the file before editing again."
    : AUTHORITY_ENDED): void {
    const current = session;
    if (!current || current.phase === "suspended") return;
    const token = current.token;
    current.phase = "suspended";
    current.work = null;
    current.token = null;
    current.latest = null;
    // Let the port's exit listeners finish before trying to revoke a token.
    // A call on an exited HostClient would otherwise start a different process.
    if (token) queueMicrotask(() => revoke(current, token));
    heading.textContent = "Markdown editor";
    recovery.textContent = "";
    clearText();
    status.textContent = message;
    update();
    if (!prompt.open) heading.focus();
  }

  function bind(host: HostClient): ConnectedSession {
    let connection = connections.get(host);
    if (!connection) {
      const tracked = { generation: 0 };
      connections.set(host, tracked);
      host.onHostExit(() => {
        tracked.generation++;
        if (session?.connection?.host === host) suspend();
      });
      host.onStateChange(() => {
        if (!host.connected && session?.connection?.host === host) suspend();
      });
      connection = tracked;
    }
    return { host, connection, generation: connection.generation };
  }

  function revoke(current: Session, token = current.token): void {
    const host = issuingHost(current);
    if (!host || !token) return;
    void host.call({ ...requestEnvelope(), type: "cancel_workspace_edit", edit_token: token },
      "workspace_edit_canceled").catch(() => {});
  }

  async function open(selection: WorkspaceEditorSelection): Promise<void> {
    if (session) return;
    const host = options.getHost();
    const current: Session = {
      selection: { ...selection }, connection: host ? bind(host) : null,
      readerWasHidden: reader?.hidden ?? false, phase: "opening", work: null,
      token: null, base: null, draft: "", latest: null, awaitingReceipt: false, saveRejection: null,
    };
    session = current;
    heading.textContent = selection.title || "Edit Markdown";
    status.textContent = "Select this Markdown file in the native dialog to allow editing.";
    wrap.checked = true;
    updateWrap();
    update();
    if (reader) reader.hidden = true;
    mount.hidden = false;
    options.onActiveChanged?.(true);
    if (session !== current || current.phase !== "opening") return;
    heading.focus();
    if (!host?.connected) {
      suspend();
      return;
    }
    if (!accepts(current)) return;
    try {
      const opened = await host.call({
        ...requestEnvelope(), type: "begin_workspace_edit", scan_id: current.selection.scanId,
        id: current.selection.id, profile_key: current.selection.profileKey,
      }, "workspace_edit_opened", PICKER_TIMEOUT_MS);
      if (!accepts(current)) {
        revoke(current, opened.edit_token);
        return;
      }
      // The host supplies LF-normalized source without the BOM and restores the
      // on-disk format. The textarea preserves the user's final newline.
      current.base = { revision: opened.revision, text: opened.text };
      current.draft = opened.text;
      current.token = opened.edit_token;
      current.phase = "editing";
      status.textContent = "";
      updateText(current);
      if (document.activeElement === heading) source.focus();
    } catch (error) {
      if (!accepts(current)) return;
      if (error instanceof HostError && error.code === "cancelled") {
        leave();
        return;
      }
      const unsupported = error instanceof HostError && (error.code === "unsupported_protocol_version" ||
        (error.code === "invalid_request" && error.message === UNSUPPORTED_REQUEST_TEXT));
      suspend(unsupported ? "Update the Brauser native host to edit Markdown here."
        : "Could not open this file for editing. Return to the reader and refresh the View.");
    }
  }

  function closePrompt(): void {
    navigation = null;
    if (prompt.open) prompt.close();
  }

  function stay(): void {
    closePrompt();
    (fields.hidden ? heading : previewing ? preview : source).focus();
  }

  function leave(action?: Action, reply?: WorkspaceEditSaved): void {
    const current = session;
    if (!current) return;
    session = null;
    closePrompt();
    clearText();
    heading.textContent = status.textContent = recovery.textContent = "";
    update();
    mount.hidden = true;
    if (reader) reader.hidden = current.readerWasHidden;
    if (!reply) revoke(current);
    options.onActiveChanged?.(false);
    if (reply) options.onSaved(reply, current.selection);
    options.onExit();
    action?.();
  }

  function protectNavigation(action: Action): void {
    if (!session) {
      action();
      return;
    }
    if (!dirty()) {
      leave(action);
      return;
    }
    if (prompt.open) return;
    navigation = action;
    prompt.showModal();
    update();
    stayButton.focus();
  }

  function saveAndLeave(): void {
    if (!navigation || !canSave()) return;
    const action = navigation;
    closePrompt();
    void save(action);
  }

  function reportRecovery(current: Session, result: WorkspaceEditSaved): void {
    current.phase = "recovery";
    current.awaitingReceipt = false;
    current.latest = null;
    clearText();
    status.textContent = result.recovery_path
      ? "Save requires recovery. Review the source and the retained version before editing again."
      : "Save requires recovery. Check the file on disk before editing again.";
    recovery.textContent = result.recovery_path ? `Retained version: ${result.recovery_path}` : "";
    update();
    if (!prompt.open) heading.focus();
  }

  function acceptSave(current: Session, result: WorkspaceEditSaved, action?: Action): void {
    if (result.outcome === "recovery_required") reportRecovery(current, result);
    else leave(action ?? navigation ?? undefined, result);
  }

  async function save(action?: Action): Promise<void> {
    const current = session;
    if (!current?.token || !current.base || !canSave()) return;
    const host = issuingHost(current);
    if (!host) { suspend(); return; }
    if (new TextEncoder().encode(current.draft).byteLength > MAX_SOURCE_BYTES) {
      status.textContent = "The draft exceeds 256 KiB. Shorten it before saving.";
      return;
    }
    current.work = "save";
    current.awaitingReceipt = true;
    current.saveRejection = null;
    status.textContent = "Saving source…";
    update();
    let result: WorkspaceEditSaved;
    try {
      result = await host.call({
        ...requestEnvelope(), type: "save_workspace_edit", edit_token: current.token,
        expected_revision: current.base.revision, text: current.draft,
      }, "workspace_edit_saved");
    } catch (error) {
      if (!accepts(current)) return;
      current.work = null;
      if (authorityError(error)) {
        if (error instanceof HostError && error.code !== "disconnected") current.awaitingReceipt = false;
        suspend();
        return;
      }
      if (error instanceof HostError && error.code === "message_too_large") {
        current.awaitingReceipt = false;
        status.textContent = "The draft exceeds the native size limit. Shorten it before saving.";
        update();
        return;
      }
      current.saveRejection = rejectedSaveMessage(error);
      current.awaitingReceipt = current.saveRejection === null;
      current.phase = "recheck";
      clearText();
      await check(current, "check", action);
      return;
    }
    if (!accepts(current)) return;
    current.work = null;
    acceptSave(current, result, action);
  }

  async function check(current: Session, purpose: "check" | "copy" = "check", action?: Action): Promise<void> {
    if (!current.token || current.work || current.phase === "recovery" ||
        (purpose === "copy" && (!dirty() || !showsSource()))) return;
    const host = issuingHost(current);
    if (!host) { suspend(); return; }
    current.work = purpose;
    status.textContent = purpose === "copy" ? "Checking permission to copy…" : "Checking the source…";
    update();
    let reply: WorkspaceEditStatus;
    try {
      reply = await host.call({ ...requestEnvelope(), type: "check_workspace_edit", edit_token: current.token },
        "workspace_edit_status");
    } catch (error) {
      if (!accepts(current)) return;
      current.work = null;
      if (authorityError(error)) { suspend(); return; }
      awaitCheck(current);
      return;
    }
    if (!accepts(current)) return;
    current.work = null;
    switch (reply.state) {
      case "unavailable":
        suspend();
        return;
      case "changed":
        if (!reply.revision || reply.text === undefined) { suspend(); return; }
        // Native Check reports changes relative to the original Open. The
        // editor may already have accepted this exact revision and source.
        if (reply.revision === current.base?.revision) {
          if (reply.text !== current.base.text) { awaitCheck(current); return; }
          showCurrent(current);
        } else {
          current.latest = { revision: reply.revision, text: reply.text };
          showConflict(current);
        }
        break;
      case "current":
        if (reply.revision && reply.revision !== current.base?.revision) {
          if (current.latest?.revision === reply.revision) showConflict(current);
          else { awaitCheck(current); return; }
        } else {
          if (reply.text !== undefined && reply.text !== current.base?.text) { awaitCheck(current); return; }
          showCurrent(current);
        }
        break;
      case "saved":
      case "recovery_required": {
        const result = reply.result;
        if (!result || (result.outcome === "recovery_required") !== (reply.state === "recovery_required") ||
            (reply.revision !== undefined && reply.revision !== result.revision) || !current.awaitingReceipt) {
          awaitCheck(current);
        } else acceptSave(current, result, action);
        return;
      }
    }
    if (purpose !== "copy" || !dirty() || prompt.open) return;
    current.work = "copy";
    update();
    try {
      await navigator.clipboard.writeText(current.draft);
      if (accepts(current)) status.textContent = current.phase === "conflict"
        ? "Draft copied. The file changed on disk. Review the latest source before reconciling."
        : "Draft copied.";
    } catch {
      if (accepts(current)) status.textContent = "Could not copy the draft. Try again with this tab focused.";
    } finally {
      if (accepts(current)) {
        current.work = null;
        update();
      }
    }
  }

  function awaitCheck(current: Session): void {
    current.phase = "recheck";
    clearText();
    status.textContent = current.awaitingReceipt
      ? "Could not confirm Save. Check the source before trying another save."
      : "Could not verify editing permission. Check the source to continue.";
    update();
    if (!prompt.open) checkButton.focus();
  }

  function showCurrent(current: Session): void {
    current.phase = "editing";
    current.latest = null;
    status.textContent = current.saveRejection ?? (current.awaitingReceipt
      ? "The source still matches your editing revision. Review your draft before saving again."
      : "The source matches your editing revision.");
    current.awaitingReceipt = false;
    updateText(current);
  }

  function showConflict(current: Session): void {
    current.awaitingReceipt = false;
    current.saveRejection = null;
    current.phase = "conflict";
    status.textContent = "The file changed on disk. Compare the draft with the latest source.";
    updateText(current);
    if (!prompt.open) reconcileButton.focus();
  }

  function reconcile(): void {
    if (session?.phase !== "conflict" || !session.latest || session.work) return;
    if (!issuingHost(session)) { suspend(); return; }
    if (!dirty()) session.draft = session.latest.text;
    session.base = session.latest;
    session.phase = "editing";
    status.textContent = dirty() ? "Review your draft against the latest source, then choose Save."
      : "The draft matches the latest source.";
    showPreview(false);
    updateText(session);
    source.focus();
  }

  panel.addEventListener("keydown", (event) => {
    if (!session || event.isComposing) return;
    if (event.key === "Escape" && !prompt.open && !find.hidden) {
      event.preventDefault();
      setFind(false);
      findButton.focus();
      return;
    }
    if (event.key === "F3" && !prompt.open && !find.hidden && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      findMatch(event.shiftKey ? -1 : 1);
      return;
    }
    if ((!event.ctrlKey && !event.metaKey) || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() === "s") {
      event.preventDefault();
      if (event.repeat) return;
      if (prompt.open) saveAndLeave();
      else void save();
    } else if (event.key.toLowerCase() === "f" && !prompt.open && showsSource()) {
      event.preventDefault();
      setFind(true);
    }
  });
  window.addEventListener("pagehide", () => suspend());

  find.hidden = true;
  return { get active() { return session !== null; }, open, protectNavigation, suspend: () => suspend() };
}
