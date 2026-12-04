## 2026-12-03 — Validate dated Improvement Feed dispositions

Change: Validate the date, disposition and supporting text on dated review and closure lines.
Why: The dashboard derives review status from these lines, while the feed checker currently validates filenames and headings.
A mistyped disposition can pass CI and make a reviewed suggestion appear open.
Where: `scripts/check_improvement_feed.py` and `scripts/tests/test_improvement_feed.py`.
