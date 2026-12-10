## 2026-12-10 — Evaluate relevance sorting in Document Workspace

Compare the current source order with a local relevance pass over the search
results Workspace has already gathered. Try SQLite FTS5 with a higher weight
for titles and headings than for passing mentions in excerpts. Keep weaker
matches available under **Show all matches**, and preserve the pinned entries.

Workspace currently finds literal phrase matches, so a runbook and meeting
notes that mention it can both reach the list in source order. A four-document
synthetic SQLite check placed the title match first, the heading match second,
and the passing mention third. This checks the weighting mechanism on a small
fixture. Ranking quality still needs to be measured across Views.

Use representative Workspace queries with judged results to compare the number
of useful documents in the first five, the number of essential documents hidden
by the filter, and the time the second pass adds. Include broad phrases and
short provider excerpts. [Workspace search contract](../../DESIGN.md#54a-document-workspace)
