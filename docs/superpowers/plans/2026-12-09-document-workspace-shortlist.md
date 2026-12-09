# Document Workspace Shortlist implementation plan

**Goal.** Keep authorized Markdown and saved summaries from several Views and reopen them after a browser restart. Opening Shortlist goes directly to the kept references and requires no search.

**Architecture.** Each browser profile retains a random key in trusted local extension storage. The native host owns a bounded, versioned store beside its settings and hashes the profile key to select a list. A connection-local proof from a checked preview authorizes an explicit Keep. List and Open use the current picker grants, provider mode, and checked file instance and bytes to recover eligible entries. The workspace shares its Markdown reader between search results and Shortlist.

**Tech stack.** Rust native host and existing checked filesystem primitives, additive protocol v8 messages, a TypeScript extension page, local Chrome profile storage, and disposable native and browser fixtures.

**Sources.** [Feature proposal](../specs/2026-12-09-document-workspace-feature-set-design.md), [source and folder guarantees](../../agents/safety.md#folder-authority-and-existing-files), [current Workspace contract](../../../DESIGN.md#54a-document-workspace), and a synthetic briefing trial against the built extension and isolated native host at `b01092a961fd`.

## Design challenge

- **Challenger.** The independent Shortlist authority review.
- **Alternative.** Issue an authenticated, confidential locator at preview time and store the references in Chrome. This would remove the native list and its profile cleanup concern. It would require an installation key plus authenticated encoding, migration, and browser-side mutation history.
- **Outcome.** Use a host-owned store with the existing lock and checked file operations. Chrome stores just one profile key. The native store can deduplicate and publish a Keep in one transaction. Fixed bounds contain state left behind by discarded profiles.

## Resolved decisions

- Start with one list per profile and checked local Markdown and owned summaries. The synthetic briefing recovered both selected local sources by repeating two Views and six Workspace requests. Its API-only variant needed live provider search and a web source open. This supports the local release scope. It leaves the prevalence of API-only work and user demand unmeasured.
- A kept reference binds to its current source and an exact checked file instance, with a full-file content digest. A changed or byte-identical replacement needs a new checked preview and Keep. Filesystems that cannot supply verifiable identity offer the ordinary reader.
- An active or unreadable API setting suspends local knowledge-base entries. Summaries use their independent grant. The Shortlist route and native operations use local authority checks and send zero provider requests.
- A fresh Keep for the same checked slot and revision returns the existing entry. Keeping a newly checked revision replaces the slot with a new ID. Remove is scoped to its immutable entry ID and leaves source documents intact.
- The saved list is bounded to 32 entries per profile and 256 across nonempty profiles. No document title, excerpt, URL or body is retained. Clear visible details on authorization rechecks. Reopening always obtains fresh authority.

## Tasks

1. Generate additive wire types for preview proof, Keep, list, open and remove. Validate all response shapes in the extension and retain compatibility with the ordinary v8 reader.
2. Implement the native store and file-instance checks. Read files outside the short publication lock, then recheck settings and store state. Cover same-byte replacement, changed digest, revoked or replaced roots, moved files, API mode, profile isolation, durable deduplication and removal in temporary fixtures.
3. Add the Workspace list, reader actions, keyboard focus and retry behavior. Enter Shortlist before applying a saved View on a direct visit. Protect displayed details from stale replies and unavailable sources.
4. Run the synthetic briefing again against the combined branch. Verify two references reopen over a fresh native connection, a second profile starts empty, and a direct visit generates zero provider calls or View searches. Verify both themes and the ordinary search path.
5. Update the product contract and validation record, then review, merge, and verify the supported macOS development publication.

## First release checks

Compare the count of View searches needed to recover the two intended sources. Verify the Shortlist has both references after restart and opens both with no repeated search. In a separate fixture replace one file with another containing the same bytes and verify the old entry withholds its details until an explicit fresh Keep. Check the same scenario after a folder or API mode change and confirm the independently approved summary still works.
