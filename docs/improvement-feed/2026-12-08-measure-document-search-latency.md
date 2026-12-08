## 2026-12-08 — Measure Document Workspace time to the first match

Change: Add a synthetic large-library benchmark that records the first visible match and complete scan time for both document sources.
Why: Batched search keeps the interface responsive, but the current fixtures verify ordering and safety without giving a performance baseline.
Where: Document Workspace native scan and headless browser tests.
