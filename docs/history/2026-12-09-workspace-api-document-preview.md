## 2026-12-09 — Open loopback search matches in the Workspace reader

DESIGN.md §5.4a covers checked document previews from a loopback search API.
The configured API returned Markdown paths and excerpts, and Workspace displayed only the excerpts.
The host now grants connection-scoped read IDs for eligible matches and resolves them against the selected knowledge-base folder.
