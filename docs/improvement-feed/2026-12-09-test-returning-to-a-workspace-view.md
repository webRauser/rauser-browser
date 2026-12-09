## 2026-12-09 — Test returning to a Workspace View after documents change

Extend the [Document Workspace fixture](../../extension/tests/a11y/document-workspace.test.mjs) with a two-session check. Open a saved View, change the synthetic library, and reopen the same View in a fresh tab and native connection. Check that a new match appears, a removed match disappears, and the saved summary is still readable while the knowledge-base source is delayed.

The current tests cover reloading a View and a delayed provider separately. The combined scenario would verify that a returning reader gets current results and can use the source that is ready.
