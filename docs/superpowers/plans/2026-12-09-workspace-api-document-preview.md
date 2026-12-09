# Open API search matches in Document Workspace

**Goal.** Read the Markdown document behind a local API search match in Workspace.

**Architecture.** A literal-loopback search can return an absolute Markdown path under the picker-approved knowledge base.
The native host associates eligible paths with its search result IDs and resolves them using the existing checked reader on selection.
The API continues to control ranking and the local summary search continues on its own connection.

**Tech stack.** Rust native host, generated native messaging, and the TypeScript Workspace page.

**Sources.** [Document Workspace](../../../DESIGN.md#54a-document-workspace), [search connection plan](2026-12-08-knowledge-base-search-endpoint.md), and the live response shape confirmed against the configured search.

## Design challenge

**Challenger.** Independent review in the Workspace preview design session.

**Alternative.** Keep the provider port open for the current results and reuse the existing Workspace read message with opaque scan and result IDs.
Resolve paths lexically below the picked root and use capability-scoped I/O on selection.

**Outcome.** Adopted.
Search reads only response metadata and the reader can recheck folder and settings authority immediately before returning bytes.
The extension handles Markdown through the existing reader and falls back to the excerpt if the read fails.

## Resolved decisions

- **Source.** A search against the same machine can identify a document using its absolute Markdown path.
  The existing knowledge-base picker grants the read.
  The provider returns no file version, so selection shows the checked file at open time.
- **Preview.** A result without a usable local document continues to offer its excerpt and any validated web link.
  Shortlist eligibility continues to follow its own checked local-search and summary rules.

## Tasks

1. Bind eligible search hits to the native connection and reuse the checked Markdown reader.
   Cover stale IDs, changed settings or root identity, reserved paths, and files that cannot be read safely.
2. Connect selection to the provider port and keep the excerpt available on failure.
   Verify the built page uses the same connection and ignores a preview if selection changes before it arrives.
