const viewPrefix = "document-view:";
const metadataPrefix = "document-view-metadata:";
const viewId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

function isControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029;
}

export type DocumentViewSort = "source" | "title-asc" | "title-desc";

export interface DocumentView {
  id: string;
  query: string;
  label?: string;
  sort: DocumentViewSort;
}

type ViewSave = { view: DocumentView; duplicate: boolean };

function cleanText(input: string, maxLength: number): string {
  const text = input.trim();
  const characters = [...text];
  return characters.length <= maxLength && !characters.some(isControl) ? text : "";
}

export function documentSearchPhrase(input: string): string {
  const query = cleanText(input, 256);
  if (!query) throw new Error("Enter a search phrase of up to 256 characters.");
  return query;
}

function documentViewLabel(input: string): string | undefined {
  if (!input.trim()) return undefined;
  const label = cleanText(input, 80);
  if (!label) throw new Error("Enter a View label of up to 80 characters.");
  return label;
}

export function isDocumentViewSort(value: unknown): value is DocumentViewSort {
  return value === "source" || value === "title-asc" || value === "title-desc";
}

export function documentViewName(view: DocumentView): string {
  return view.label ?? view.query;
}

function decodeView(id: string, stored: unknown, metadata: unknown): DocumentView | undefined {
  if (!viewId.test(id)) return undefined;
  // Early Workspace builds may still have the phrase and metadata in one object.
  const inline = stored !== null && typeof stored === "object" ? stored as Record<string, unknown> : undefined;
  const phrase = typeof stored === "string" ? stored : inline?.query;
  if (typeof phrase !== "string") return undefined;
  const query = cleanText(phrase, 256);
  if (!query) return undefined;
  const fields = inline ?? (metadata !== null && typeof metadata === "object" ? metadata as Record<string, unknown> : undefined);
  const label = typeof fields?.label === "string" ? cleanText(fields.label, 80) : "";
  return { id, query, ...(label ? { label } : {}), sort: isDocumentViewSort(fields?.sort) ? fields.sort : "source" };
}

async function writeView(view: DocumentView): Promise<DocumentView> {
  const { id, query, label, sort } = view;
  // Keep the phrase visible to older extension builds and publish both keys together.
  await chrome.storage.local.set({
    [viewPrefix + id]: query,
    [metadataPrefix + id]: { ...(label ? { label } : {}), sort },
  });
  return view;
}

function withViewLock<T>(action: () => Promise<T>): Promise<T> {
  // Sidebars and Workspace tabs share this storage, including the duplicate check.
  return navigator.locks?.request ? navigator.locks.request("brauser-document-views", action) : action();
}

async function duplicateView(query: string, except?: string): Promise<DocumentView | undefined> {
  const equivalent = query.toLowerCase();
  return (await listDocumentViews()).find((view) => view.id !== except && view.query.toLowerCase() === equivalent);
}

export function createDocumentView(input: string, labelInput = ""): Promise<ViewSave> {
  return withViewLock(async () => {
    const query = documentSearchPhrase(input);
    const label = documentViewLabel(labelInput);
    const existing = await duplicateView(query);
    if (existing) return { view: existing, duplicate: true };
    const view = await writeView({ id: crypto.randomUUID(), query, ...(label ? { label } : {}), sort: "source" });
    return { view, duplicate: false };
  });
}

// Keep the sidebar's find-or-create shortcut and return shape.
export async function saveDocumentView(input: string): Promise<DocumentView> {
  return (await createDocumentView(input)).view;
}

export function withExistingDocumentView<T>(id: string, action: (view: DocumentView) => Promise<T>): Promise<T> {
  return withViewLock(async () => {
    if (!viewId.test(id)) throw new Error("That View isn’t available.");
    const key = viewPrefix + id;
    const metadataKey = metadataPrefix + id;
    const entries = await chrome.storage.local.get([key, metadataKey]);
    const view = decodeView(id, entries[key], entries[metadataKey]);
    if (!view) throw new Error("That View isn’t available.");
    return action(view);
  });
}

export function updateDocumentView(id: string, changes: { query?: string; label?: string; sort?: DocumentViewSort }): Promise<ViewSave> {
  return withExistingDocumentView(id, async (current) => {
    const query = changes.query === undefined ? current.query : documentSearchPhrase(changes.query);
    if (query !== current.query) {
      const existing = await duplicateView(query, id);
      if (existing) return { view: existing, duplicate: true };
    }
    const label = changes.label === undefined ? current.label : documentViewLabel(changes.label);
    const sort = changes.sort ?? current.sort;
    const view = await writeView({ id, query, ...(label ? { label } : {}), sort });
    return { view, duplicate: false };
  });
}

export function removeDocumentView(id: string, clearPins: () => Promise<void>): Promise<void> {
  return withExistingDocumentView(id, async () => {
    await clearPins();
    await chrome.storage.local.remove([viewPrefix + id, metadataPrefix + id]);
  });
}

export async function listDocumentViews(): Promise<DocumentView[]> {
  const entries = await chrome.storage.local.get(null);
  const views: DocumentView[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(viewPrefix)) continue;
    const id = key.slice(viewPrefix.length);
    const view = decodeView(id, value, entries[metadataPrefix + id]);
    if (view) views.push(view);
  }
  return views.sort((a, b) => documentViewName(a).localeCompare(documentViewName(b)));
}

export function changedDocumentViews(changes: Record<string, unknown>, area: string): boolean {
  return area === "local" && Object.keys(changes).some((key) => key.startsWith(viewPrefix) || key.startsWith(metadataPrefix));
}
