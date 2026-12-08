const viewPrefix = "document-view:";
const viewId = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
function isControl(character: string): boolean {
  const code = character.charCodeAt(0);
  return code < 32 || (code >= 127 && code <= 159) || code === 0x2028 || code === 0x2029;
}

export interface DocumentView {
  id: string;
  query: string;
}

function cleanQuery(input: string): string {
  const query = input.trim();
  if (!query || [...query].length > 256 || [...query].some(isControl)) return "";
  return query;
}

export async function saveDocumentView(input: string): Promise<DocumentView> {
  const query = cleanQuery(input);
  if (!query) throw new Error("Enter a search phrase of up to 256 characters.");
  const save = async (): Promise<DocumentView> => {
    const existing = (await listDocumentViews()).find((view) => view.query.toLowerCase() === query.toLowerCase());
    if (existing) return existing;
    const id = crypto.randomUUID();
    await chrome.storage.local.set({ [viewPrefix + id]: query });
    return { id, query };
  };
  // Multiple sidebars share this storage and serialize the find-or-create.
  return navigator.locks?.request ? navigator.locks.request("brauser-document-views", save) : save();
}

export async function listDocumentViews(): Promise<DocumentView[]> {
  const entries = await chrome.storage.local.get(null);
  const views: DocumentView[] = [];
  for (const [key, value] of Object.entries(entries)) {
    if (!key.startsWith(viewPrefix) || typeof value !== "string") continue;
    const id = key.slice(viewPrefix.length);
    const query = cleanQuery(value);
    if (viewId.test(id) && query) views.push({ id, query });
  }
  return views.sort((a, b) => a.query.localeCompare(b.query));
}

export function changedDocumentViews(changes: Record<string, unknown>, area: string): boolean {
  return area === "local" && Object.keys(changes).some((key) => key.startsWith(viewPrefix));
}
