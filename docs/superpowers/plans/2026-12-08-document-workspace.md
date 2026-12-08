# Document Workspace implementation plan

**Goal.** Save a text query from the sidebar, open its View, and show matching local documents as the search proceeds. Reopen saved Views from Document Workspace.

**Architecture.** Each workspace tab requests bounded batches over its own native port. The host walks the configured knowledge base and checked Brauser summary folder, and returns short results and per-scan IDs for a read-only Markdown preview. The extension stores only the query definitions in local browser storage.

**Tech stack.** Rust and cap-std for local reads, the generated native protocol, and TypeScript with the existing Chrome extension and Markdown renderer.

**Sources.** The requested customer workspace interaction, Brauser's Stash content reader, Artifact Explorer, and picker-backed folder identity contract.

## Design challenge

**Challenger.** Independent design review in the implementation session.

**Alternative.** Reuse Artifact Explorer's cached search and Stash's reader, or build a single index for both sources.

**Outcome.** Keep a bounded live scan. Artifact Explorer indexes saved metadata and Stash only searches saved queue entries. A persistent index would need a separate refresh and deletion lifecycle. Reuse the checked file reader and render both sources through one Markdown renderer. Resolve candidate paths again from verified roots, and preserve query privacy with opaque View IDs in tab URLs.

## Resolved decisions

- A View stores a trimmed literal query and reuses the saved View for simple letter-case variants. Search uses Unicode case folding.
- The workspace searches UTF-8 Markdown and presents a read-only preview and the saved source link for summaries.
- Use the configured knowledge-base folder, or the chosen Brauser home when the knowledge base follows it. A replaced or unavailable selection stays unavailable until repaired.
- Search progress and source failures appear in the workspace. Explicit browser focus and the saved View chooser remain available during a scan.

## Tasks

1. Add the generated native messages and a per-connection scan over picker-verified roots.
2. Build the sidebar launcher, local View persistence, incremental results, and document reader.
3. Verify native scope, protocol handling, partial results, and user flows in disposable environments.
4. Publish through the repository's review and merge workflow and verify the resulting development build when authorized.
