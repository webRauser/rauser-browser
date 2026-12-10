# Show captured pages and KB site summaries in Document Workspace

**Goal** — Show captured pages and knowledge-base site summaries in the same Workspace view and let a reader open both.

**Architecture** — Extend the existing incremental native scan with an opt-in for checked artifact documents and KB site-summary Browse. Use the existing Workspace reader and folder grants.

**Tech Stack** — Rust, the generated version-8 native protocol, and the bundled TypeScript Workspace.

**Sources** — [Workspace contract](../../../DESIGN.md#54a-document-workspace), [native scan](../../../host/src/native/document_workspace.rs), and [safety invariants](../../agents/safety.md).

## Design challenge

An independent Codex review proposed using the artifact index to prove a direct visit and rejected a separate Explorer request because it adds another paging lifecycle and still needs file checks.
Workspace uses owned artifact files with recorded activity, including activity rolled up into a container. Summary-only artifacts belong with the saved summaries.
The capture lane does not depend on live capture or an index catch-up.
Browse uses only the checked `summaries/` child of a separately selected KB with an active provider, and excludes the home summary directory when the two spellings resolve to the same location.
The host verifies the generated filename, ownership, folder identity and current provider revision before disclosing a result or preview.

## Decisions

- A captured page is an owned generated artifact with recorded activity. Document Workspace is the confirmed view.
- An active API handles phrase searches. Browse uses the separately granted local KB only for Brauser-formatted site summaries and makes zero API calls.
- Both added sources are read-only previews. Markdown editing, Shortlist and View pins retain their existing source eligibility.

## Tasks

- Add the opt-in protocol and round-robin source scan, with unchanged legacy request behavior.
- Connect both sources to Workspace filtering, sorting and the checked preview.
- Exercise mixed results, source replacement, provider changes and older-host fallback before publication.
