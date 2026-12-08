/** The sidebar launches a normal main-area browser tab, reusing one when open. */
type BrowserTabs = Pick<ChromeApi, "runtime" | "tabs" | "windows">;

export function openExplorerPage(chromeApi: BrowserTabs): Promise<void> {
  return openLibraryPage(chromeApi, "explorer.html");
}

export function openStashPage(chromeApi: BrowserTabs): Promise<void> {
  return openLibraryPage(chromeApi, "stash.html");
}

export function openDocumentWorkspace(chromeApi: BrowserTabs, viewId?: string): Promise<void> {
  return openLibraryPage(chromeApi, "document-workspace.html", viewId);
}

async function openLibraryPage(chromeApi: BrowserTabs, page: string, viewId?: string): Promise<void> {
  const base = chromeApi.runtime.getURL(page);
  const url = viewId === undefined ? base : base + "#" + encodeURIComponent(viewId);
  const contexts = await chromeApi.runtime.getContexts({ contextTypes: ["TAB"] });
  const open = contexts.find((context) => context.documentUrl?.split(/[?#]/, 1)[0] === base);
  if (!open) {
    await chromeApi.tabs.create({ url });
    return;
  }
  try { await chromeApi.tabs.update(open.tabId, { active: true, ...(viewId === undefined ? {} : { url }) }); }
  catch { await chromeApi.tabs.create({ url }); return; }
  await chromeApi.windows.update(open.windowId, { focused: true });
}
