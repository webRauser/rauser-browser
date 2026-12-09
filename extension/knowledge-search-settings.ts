import type { KnowledgeSearchStatus } from "../protocol/ts/generated.js";
import { HostClient, HostError, newRequestId, PROTOCOL_VERSION, UNSUPPORTED_REQUEST_TEXT } from "./native.js";
import { describe, element } from "./settings.js";

export const KNOWLEDGE_SEARCH_CHANGE_CHANNEL = "brauser-knowledge-search-changed";

export function readKnowledgeSearch(host: HostClient): Promise<KnowledgeSearchStatus> {
  return host.call({
    type: "get_knowledge_search", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
  }, "knowledge_search_status");
}

export function knowledgeSearchUnsupported(error: unknown): boolean {
  return error instanceof HostError && error.code === "invalid_request" && error.message === UNSUPPORTED_REQUEST_TEXT;
}

export function knowledgeSearchSettings(host: HostClient): () => Promise<void> {
  const form = element<HTMLFormElement>("knowledge-search-form");
  const endpoint = element<HTMLInputElement>("knowledge-search-url");
  const example = element<HTMLInputElement>("knowledge-search-example");
  const allowPost = element<HTMLInputElement>("knowledge-search-post");
  const exampleDetails = element<HTMLDetailsElement>("knowledge-search-test-details");
  const connect = element<HTMLButtonElement>("knowledge-search-connect");
  const local = element<HTMLButtonElement>("knowledge-search-local");
  const setup = element<HTMLButtonElement>("toggle-search-setup");
  const status = element("knowledge-search-status");
  let saved: KnowledgeSearchStatus | null = null;
  let busy = false;
  let setupHost: HostClient | null = null;

  function controls(): void {
    endpoint.disabled = example.disabled = allowPost.disabled = busy || !saved;
    connect.disabled = endpoint.disabled || endpoint.value.trim() === "";
    local.disabled = busy || !saved?.url;
    local.hidden = !saved?.url;
    setup.textContent = saved?.url ? "Manage search API…" : "Connect a search API…";
  }

  function showActive(testTitle?: string): void {
    if (saved?.url) {
      status.textContent = testTitle
        ? `Connected. Test match “${testTitle}”.`
        : `Connected to ${new URL(saved.url).host}.`;
    } else {
      status.textContent = "Search uses the local knowledge base by default.";
    }
  }

  async function refresh(): Promise<void> {
    try {
      saved = await readKnowledgeSearch(host);
      endpoint.value = saved.url ?? "";
      showActive();
    } catch (error) {
      saved = null;
      status.textContent = knowledgeSearchUnsupported(error)
        ? "Update the Brauser native host to set up a search API."
        : describe(error);
    } finally {
      controls();
    }
  }

  async function update(url: string | null): Promise<void> {
    if (!saved || busy) return;
    busy = true;
    controls();
    status.textContent = url ? "Testing the search API…" : "Switching to the local folder…";
    const query = example.value.trim();
    try {
      if (url) setupHost = new HostClient();
      saved = await (setupHost ?? host).call({
        type: "set_knowledge_search", protocol_version: PROTOCOL_VERSION, request_id: newRequestId(),
        expected_revision: saved.revision, url, ...(url && query ? { sample_query: query } : {}),
        ...(url && allowPost.checked ? { allow_post: true } : {}),
      }, "knowledge_search_status");
      // This setting has its own native revision, separate from the worker's policy lease.
      try {
        const changes = new BroadcastChannel(KNOWLEDGE_SEARCH_CHANGE_CHANNEL);
        changes.postMessage(null);
        changes.close();
      } catch {
        // The native save is already committed. Workspace also rechecks when it regains focus.
      }
      endpoint.value = saved.url ?? "";
      showActive(saved.sample_title);
    } catch (error) {
      if (error instanceof HostError && error.code === "conflict") {
        // Keep the person's draft when a second Settings page wins the save.
        const draft = endpoint.value;
        await refresh();
        endpoint.value = draft;
      }
      status.textContent = describe(error) + (saved?.url ? " The current connection is still active." : "");
      if (url && error instanceof HostError && ["invalid_request", "service_unavailable", "unauthorized"].includes(error.code)) {
        exampleDetails.open = true;
      }
    } finally {
      setupHost?.disconnect();
      setupHost = null;
      busy = false;
      controls();
    }
  }

  endpoint.addEventListener("input", () => {
    allowPost.checked = false;
    controls();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!connect.disabled) void update(endpoint.value.trim());
  });
  local.addEventListener("click", () => { void update(null); });
  window.addEventListener("pagehide", () => setupHost?.disconnect());
  return refresh;
}
