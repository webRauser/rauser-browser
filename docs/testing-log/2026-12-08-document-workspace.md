## 2026-12-08 — Document Workspace source and browser checks

DESIGN.md §5.4a was checked using temporary native folders and a disposable headless Chrome context.

- Seven native cases covered progressive matching, summary ownership, source isolation after folder replacement, stale and cross-connection previews, Unicode matching, the escaped preview byte limit, revision changes after source checks, and migration-blocked legacy paths.
- The built-page browser fixture saved and reopened Views, confirmed that case variants reuse the same random ID, held a later summary batch while the first document was already usable, and tested both themes with no automated accessibility violations in the workspace.
- The browser fixture substitutes the native connection. The native cases exercise the selected-folder checks and actual files independently.
