const viewPrefix = "document-view:";
const viewId = /^[a-f0-9]{64}$/;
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
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(query.toLowerCase()));
  const id = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  await chrome.storage.local.set({ [viewPrefix + id]: query });
  return { id, query };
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
