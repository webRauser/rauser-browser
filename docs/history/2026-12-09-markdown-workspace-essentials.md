## 2026-12-09 — Markdown Workspace essentials

DESIGN.md §5.4a expands the Workspace from saved search previews to browsing, organizing, and editing a Markdown library.
The [feature specification](../superpowers/specs/2026-12-09-markdown-document-workspace-design.md) defines the ten capabilities for this release.

The design keeps existing View links, stores per-View pins separately from Shortlist, and uses additive protocol-v8 fields.
Older extension versions can read the saved phrase. Name and sort live alongside it.
The host checks current source authorization and the exact document revision before opening a reference.

Editing uses an explicit native file picker and an APFS exchange that retains the displaced file through verification.
The design challenge identified that a conventional rename could erase an external save made after the last revision check.
Other platforms use the checked reader while their save and recovery behavior is evaluated separately.
