## 2026-12-02 — Load Artifact Explorer results as you scroll

DESIGN.md §5.5 adds scroll-triggered paging to Artifact Explorer.
Explorer waits until the end of the displayed results comes into view before requesting the next page from the native index.
The keyboard paging control stays reachable, and a changed snapshot keeps the displayed rows available while prompting for a refresh.
