# Markdown Document Workspace implementation plan

**Goal.** Ship all ten items in the [Markdown Workspace specification](../specs/2026-12-09-markdown-document-workspace-design.md).

**Architecture.** Preserve the existing Workspace, native scan and reader.
Use a separate profile-and-View pin collection over the checked reference implementation.
Use a connection-local edit grant and a verified file exchange for explicit Save.
Keep browser list state and the editor in cooperating modules.

**Tech Stack.** Chrome MV3, TypeScript, generated protocol v8, Rust, cap-std, Rustix, and isolated browser and native fixtures.

**Sources.** FeatureBot and DesignBot reviews against 5792a146, independent native-list, editor-safety and acceptance reviews, and the shipped [Workspace contract](../../../DESIGN.md#54a-document-workspace).

## Design challenge

- **Challenger.** The Orca Markdown write reviewer examined the existing native replacement, scope, and dialog paths.
- **Alternative.** Pick a file without a prior View result and reuse a conventional checked rename.
- **Outcome.** Use the checked result plus a native single-file picker to retain context. A conventional rename discards the displaced file during a late external write. Use APFS exchange with durable displaced-version recovery instead. Keep the read path on platforms without verified replacement.
- **Simplification.** Reuse the Shortlist authority, atomic record store and redaction checks for View pins. Use a separate file and preserve the existing Shortlist format and semantics.

## Decisions

- The requested list includes FeatureBot’s ten core capabilities and the three features directly requested by the owner.
- Browse never calls the configured provider. An active provider leaves owned summaries available in Browse and still handles submitted one-off or saved View phrases.
- Pins are actual View references and survive outside the filter, phrase and cap. A confirmed Workspace edit advances exact matching pins in the active profile.
- Native consent grants one file edit session. The read grant alone cannot authorize a Save. Provider results and Brauser-managed Markdown keep their established readers.
- A late APFS exchange conflict retains both versions and reports the recovery location. Automatic swap-back could overwrite a third writer.
- A complete 256 KiB Markdown limit plus an encoded-frame check lets common files beyond the reader preview be edited while both IPC directions stay bounded.

## Work

1. Define additive wire and shared browser/native interfaces, keeping old read routes available.
2. Implement native Browse, checked browse identities, and the View pin store and edit-advance seam.
3. Implement the native edit grant, full source read, checked exchange, recovery, and status handling.
4. Implement Browse and View controls, loaded filtering and sorting, pins and keyboard/refresh behavior.
5. Implement the editor, local buffer protection, status checks, and draft recovery.
6. Integrate and exercise the disposable two-View native and Chrome journey plus relevant regressions.
7. Verify CI, merge through the repository queue and verify the installed development build if the exact main revision can be deployed safely.

Each lane uses an explicitly assigned Orca worktree.
The coordinator integrates commits and owns the shared protocol, evidence and PR.
