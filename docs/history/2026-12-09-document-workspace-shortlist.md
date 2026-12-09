## 2026-12-09 — Document Workspace Shortlist

DESIGN.md §5.4a adds a profile-local list for checked local Markdown and owned summaries. A user can keep documents from different Views, return to them through Shortlist, and remove a reference independently of the source file.

The synthetic briefing baseline recovered two intended local references by repeating two View searches. With the Shortlist and a fresh browser and native process, recovery needed one list request and two explicit opens. The API-only briefing variant still depends on the configured provider and its source link.

The host stores references with checked source and file identity. It verifies current authority and content on reopen. Byte-identical replacement requires a new preview and explicit Keep. The connected API remains independent of the Shortlist reader.
