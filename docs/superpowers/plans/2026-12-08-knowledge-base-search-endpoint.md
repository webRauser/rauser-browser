# Connect a knowledge-base search endpoint

**Goal.** Let a user paste a URL in Settings, connect their search API, and use the connection from saved Views in Document Workspace.

**Architecture.** The native host retrieves bounded discovery metadata and owns the test request, configuration write, and ordinary searches. An optional setup assistant proposes a typed mapping from API metadata. The host verifies the mapping against the declared operation and a test result before activating it.

**Tech stack.** Brauser's Rust host and revisioned configuration, a cross-platform HTTPS client, generated native messages, and the TypeScript Settings and Workspace pages.

**Sources.** [Document Workspace](../../../DESIGN.md#54a-document-workspace), [agent invocation rules](../../../DESIGN.md#45-agent-invocation-rules), [service descriptions](https://www.rfc-editor.org/rfc/rfc8631.html#section-4.2), [API catalogs](https://www.rfc-editor.org/rfc/rfc9727.html), the [OpenAPI Operation Object](https://spec.openapis.org/oas/v3.1.1.html#operation-object), and [FastAPI's OpenAPI URL](https://fastapi.tiangolo.com/tutorial/metadata/#openapi-url).

## Design challenge

**Challenger.** Independent architecture review in the feature's design session.

**Alternative.** Let the host read a declared contract and validate one search operation, with model assistance limited to selecting the operation and mapping fields from supplied evidence.

**Outcome.** Adopted. The existing Codex and Claude Code runners have full login access, so endpoint content belongs in a tool-free mapping step. A verified mapping gives every later search a predictable request, including on Windows.

## Open decisions

- **Decision.** Which request and authentication variants belong in the first release? **Status.** Open pending a representative provider or fixture. **Default.** Start with one JSON search operation over HTTPS; use an unauthenticated GET fixture to prove URL-only setup. Add a documented read-only POST or an explicit credential scheme when a target requires it.
- **Decision.** Does the first provider return enough content to preview a match in Brauser? **Status.** Open. **Default.** Show title and a source link, with an inline snippet or Markdown preview when the search response supplies one. Confirm the need for a separate read operation before adding it.

## The Settings flow

1. The user pastes a URL and selects **Connect**. Settings identifies the destination and explains that opening or refreshing a View with that provider sends its search phrase there.
2. The host checks the entered URL for a supported machine-readable description or an advertised `service-desc` link. It can also check the same-origin API catalog and the conventional `/openapi.json` used by frameworks such as FastAPI. Discovery makes a bounded set of credential-free GETs for these metadata resources and same-origin description links that match the chosen service. The host requests supported formats and resolves specification references within the retrieved document. It surfaces a separately hosted description as a choice for the user to authorize.
3. The host parses supported metadata. If the search operation and result fields are clear, it builds the connection directly. If the description leaves the mapping unclear, the assistant can propose one from an allowlisted projection of operation, parameter and schema metadata. The assistant gets typed output, zero tools, and only the minimum structural fields, with credentials and private document content kept in the host. If the operation or mapping remains ambiguous, Settings offers the matching operations to choose from or asks for the API docs or a redacted working example. A bare URL that supplies no contract cannot establish the right method, query parameter or result fields.
4. The host validates the candidate and tests the declared search operation with a harmless example phrase before activation. Settings can offer a sample phrase the user expects to match when an empty response leaves the mapping unverified. Show the destination, result status, and an example title or link in Settings so the user can recognize a working connection. Store the verified mapping atomically. A failed or stale attempt leaves the active search choice in place and shows the step that needs attention.

Discovery follows the URL the user entered, the two fixed metadata locations, and metadata links that match the chosen service. Bounds cover the request count, time, bytes and parsed structure. Treat redirects as a connection step requiring a fresh destination check. Check HTTPS with platform trust, validate destinations at connection time, and bind discovery to the origin approved in Settings, including when that origin is on a private network. A documented POST qualifies only when it is a read-only search operation the user explicitly approves. Store the supported credential reference separately from the mapping's field bindings, and resolve secrets only for the exact approved search operation. Diagnostics record categories such as connection, authentication and response errors, with search phrases, credentials and response content kept out of logs.

## The verified search connection

Store a version, approved URL and method, query binding, any declared paging binding, result-array field path, and field paths for title, snippet, source URL, and any supported inline preview. Use typed URL or JSON encoding and bounded field paths. Search results are data for the existing readers. Only present source links that pass Brauser's link scheme checks, and expose remote content through the safe Markdown renderer when provided. Keep lookup IDs opaque and tied to the current search and connection revision. Use checked local result IDs and picker grants for all local previews.

When the connection is active, use it as Document Workspace's knowledge-base source. Pass the original trimmed View phrase so the search API controls its own matching and ranking. Keep Brauser summaries independently searchable even if the API stalls. Report provider errors and result limits separately from local files checked. Let the user retry the provider or explicitly switch back to the local knowledge base in Settings. An unset connection uses the existing local path. Read the latest configuration before returning remote results, and discard late responses after a View or provider change. Ordinary searches reuse the verified connection through a reusable native host interface and require no model call.

## Tasks

1. Define the smallest verified connection and fixture set. Cover an explicit description URL, discovery through a service description link or a fixed metadata location, an opaque URL, and an ambiguous description.
2. Add the native discovery, mapping validation, test request, revision-checked activation and safe configuration persistence. Verify bounds and destination authorization with a controlled transport and test credentials.
3. Add URL-first Settings, connection status and recovery. Introduce the tool-free assistant for ambiguous mappings after the deterministic setup path works.
4. Use the connection for the Workspace knowledge-base source, with independent summary search, bounded remote results and safe previews or links. Exercise existing saved Views and legacy configuration.
5. Verify that one URL connects end to end against a fixture with an advertised description and a known result. Cover private destination changes, redirects, unsupported authentication, empty verification, outdated schema, provider replacement during setup, provider failure, and unchanged local search. Verify one actual provider separately before claiming compatibility with it.
