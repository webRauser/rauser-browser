## 2026-12-02 — Artifact Explorer lazy-loading checks

The 28 focused Explorer model, protocol and launch checks passed, along with 21 Explorer cases in headless Chrome.
With 17 synthetic artifacts, the browser requested offsets 0, 8 and 16 as the list end came into view and kept the selected row, focus and scroll position.
At a narrower viewport, the browser kept the eight filtered results after a stale snapshot and appended the remainder after a refresh.
The manual paging case still reached the button by keyboard and moved focus to the first appended row.
Five focused browser cases passed after review, including switching from Tab to wheel scrolling, loading with End, and moving from a focused pager through the newly appended rows.
These checks used a scripted native transport and a disposable browser context.
