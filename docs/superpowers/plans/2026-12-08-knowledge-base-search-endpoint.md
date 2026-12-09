# Connect a knowledge-base search endpoint

**Goal.** Let a user paste a URL in Settings, connect their search API, and use the connection from saved Views in Document Workspace.

**Architecture.** The native host retrieves bounded discovery metadata and owns the test request, configuration write, and ordinary searches. An optional setup assistant proposes a typed mapping from API metadata. The host verifies the mapping against the declared operation and a test result before activating it.

**Tech stack.** Brauser's Rust host and revisioned configuration, a cross-platform HTTP client with platform TLS, generated native messages, and the TypeScript Settings and Workspace pages.

**Sources.** [Document Workspace](../../../DESIGN.md#54a-document-workspace), [agent invocation rules](../../../DESIGN.md#45-agent-invocation-rules), [service descriptions](https://www.rfc-editor.org/rfc/rfc8631.html#section-4.2), [API catalogs](https://www.rfc-editor.org/rfc/rfc9727.html), the [OpenAPI Operation Object](https://spec.openapis.org/oas/v3.1.1.html#operation-object), and [FastAPI's OpenAPI URL](https://fastapi.tiangolo.com/tutorial/metadata/#openapi-url).

## Design challenge

**Challenger.** Independent architecture review in the feature's design session.

**Alternative.** Let the host read a declared contract and validate one search operation, with model assistance limited to selecting the operation and mapping fields from supplied evidence.

**Outcome.** Adopted. The existing Codex and Claude Code runners have full login access, so endpoint content belongs in a tool-free mapping step. A verified mapping gives every later search a predictable request, including on Windows.

## Open decisions

- **Decision.** Which request and transport variants belong in the first release? **Status.** Proposed after a trial with a local provider. **Default.** Support GET and declared read-only JSON POST search operations. Use HTTPS for network destinations and allow credential-free HTTP for a literal loopback address entered in Settings. Choose a credential scheme when a provider requires it.
- **Decision.** How should a result open when the API returns only a local path and excerpt? **Status.** Open. **Default.** Show the title and excerpt. Offer a full preview only through a separately authorized document read, such as an explicitly linked and picker-verified folder or a declared document endpoint. A URL in a result can also serve as the explicit open action.

## The Settings flow

1. The user pastes a URL and selects **Connect**. Settings identifies the destination and explains that opening or refreshing a View with that provider sends its search phrase there.
2. The host checks the entered URL for a supported machine-readable description or an advertised `service-desc` link. It can also check the same-origin API catalog and the conventional `/openapi.json` used by frameworks such as FastAPI. Discovery makes a bounded set of credential-free GETs for these metadata resources and same-origin description links that match the chosen service. The host requests supported formats and resolves specification references within the retrieved document. It surfaces a separately hosted description as a choice for the user to authorize.
3. The host parses supported metadata and identifies the declared search operation and query binding. When those are conclusive, it runs one bounded test search with a harmless example phrase. If the operation is ambiguous, Settings offers the matching operations or asks for the API docs or a redacted working example.
4. The host validates the result mapping against the bounded test response. If OpenAPI omits the response schema, derive a structural sample of field names and types from that response. An optional assistant can propose the mapping from the projected schema or sample using typed output and zero tools. Keep credentials, file paths, query results and document content in the host. Settings can request a phrase the user expects to match when an empty response leaves the mapping unverified. Show the destination, result status, and an example title or link so the user can recognize a working connection. Store the verified mapping atomically. A failed or stale attempt leaves the active search choice in place and shows the step that needs attention.

Discovery follows the URL the user entered, the two fixed metadata locations, and metadata links that match the chosen service. Bounds cover the request count, time, bytes and parsed structure. Treat redirects as a connection step requiring a fresh destination check. Check HTTPS with platform trust, validate destinations at connection time, and bind discovery to the origin approved in Settings, including when that origin is on a private network. For the explicit loopback exception, connect directly to the entered address and port. A documented POST qualifies only when it is a read-only search operation the user explicitly approves. Store the supported credential reference separately from the mapping's field bindings, and resolve secrets only for the exact approved search operation. Diagnostics record categories such as connection, authentication and response errors, with search phrases, credentials and response content kept out of logs.

## The verified search connection

Store a version, approved URL and method, query binding, any declared paging binding, result-array field path, and field paths for title, snippet, source URL, and any supported inline preview. Use typed URL or JSON encoding and bounded field paths. Search results are data for the existing readers. Only present source links that pass Brauser's link scheme checks, and expose remote content through the safe Markdown renderer when provided. Keep lookup IDs opaque and tied to the current search and connection revision. Use checked local result IDs and picker grants for all local previews.

When the connection is active, use it as Document Workspace's knowledge-base source. Pass the original trimmed View phrase so the search API controls its own matching and ranking. Keep Brauser summaries independently searchable even if the API stalls. Report provider errors and result limits separately from local files checked. Let the user retry the provider or explicitly switch back to the local knowledge base in Settings. An unset connection uses the existing local path. Read the latest configuration before returning remote results, and discard late responses after a View or provider change. Ordinary searches reuse the verified connection through a reusable native host interface and require no model call.

## First delivery

Settings starts with the URL and tests the exact operation described at the same origin's `/openapi.json`.
The credential-free connector accepts GET and an explicitly approved POST search, and learns recognized result fields from the bounded test response.
Workspace renders excerpts and validated web links. The checked local reader continues to serve saved summaries and the local knowledge base.
Additional metadata locations, assisted mapping of unfamiliar response structures, authentication, and separate full-document reads are open design extensions.

## Tasks

1. Define the smallest verified connection and fixture set. Cover an explicit description URL, discovery through a service description link or a fixed metadata location, an opaque URL, and an ambiguous description. Include a documented POST with an unspecified response schema and a sample that uses `label` and `excerpt` fields.
2. Add the native discovery, mapping validation, test request, revision-checked activation and safe configuration persistence. Verify bounds and destination authorization with a controlled transport and test credentials.
3. Add URL-first Settings, connection status and recovery. Introduce the tool-free assistant for ambiguous mappings after the deterministic setup path works.
4. Use the connection for the Workspace knowledge-base source, with independent summary search, bounded remote results and safe previews or links. Exercise existing saved Views and legacy configuration.
5. Verify that one URL connects end to end against a fixture with an advertised description and a known result. Start a fresh host with the saved mapping and the setup agent unavailable, then issue a different query and check that it sends only the search request. Cover private destination changes, redirects, unsupported authentication, empty verification, outdated schema, provider replacement during setup, provider failure, and unchanged local search. Verify one actual provider separately before claiming compatibility with it.

## First delivery checks

- [x] D1. URL and documented query binding, including POST authorization and persisted replay through a fresh host.
- [x] D2. Settings setup, test match, local switch, and the Workspace treatment of provider delays and failures.
- [x] D3. Scoped summary-only native scans preserve the summary reader while a provider serves the knowledge base.
- [ ] D4. Complete the repository review, CI, and supported development deployment. Confirm that Chrome has loaded the build carrying the URL field.
