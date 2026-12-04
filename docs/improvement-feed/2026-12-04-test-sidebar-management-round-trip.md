## 2026-12-04 — Test the sidebar round trip through management pages

Change: Extend the headless panel fixture to switch from a captured page with a saved summary to a Brauser management tab and back. Check the active-site capture badge, the directory, and the saved-summary action on return. Why: The page-card integration changed the DOM used by the capture badge and directory tests. A single round trip would catch stale state that their separate checks can miss. Where: `extension/tests/a11y/pages.test.mjs`.
