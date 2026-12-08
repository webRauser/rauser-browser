## 2026-12-08 — Saved Views in Document Workspace

DESIGN.md §5.4a adds a sidebar launch and saved View chooser for recurring local document searches.
The native port keeps one bounded scan over checked Markdown folders and returns incremental matches.
The browser stores the View definitions locally and reads matching documents through the shared Markdown renderer.
