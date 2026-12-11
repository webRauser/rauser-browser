## 2026-12-11 — Trial relevance sorting for Document Workspace

Two isolated runs used the scripted native host built from main at
`5c80d3df682adf74f409c18bbe53678f3cd2753c`. Each replayed 18 synthetic View
queries with judgments frozen before scoring. The twelve local queries scanned
141 picker-approved Markdown files. The six provider queries used the
production OpenAPI and search path against a disposable loopback endpoint.
The child sandbox permitted that endpoint and blocked a second disposable port.
The provider saw one runtime request per View and zero requests from reranking.

Source order came from the real native batches or the provider's returned
order. Candidates had a grade of essential, useful, or incidental. An in-memory
SQLite FTS5 prototype weighted title, Markdown heading, and one matching body
passage at 8, 4, and 1. Provider scoring used the returned title and excerpt.
A separate title-and-excerpt-only local pass used the data already present in
the wire replies. Both runs reproduced the candidate and ranking orders, the
filter decisions, and the first-pass misses.

| Source | Judged Views | Useful in first five, source → ranked | Essential in first five, source → ranked | Rerank p95 |
| --- | ---: | ---: | ---: | ---: |
| Local Markdown | 12 | 18/60 → 27/60 | 12 → 15 | 0.27 ms |
| Provider excerpts | 6 | 15/30 → 10/30 | 9 → 5 | 0.20 ms |

The local title-and-excerpt pass matched the richer pass's top-five counts
in all twelve Views. Two local Views lost an essential top-five slot even
though each retained the same number of useful results. Provider order did
better on quota reset, archive restore, and import failure, where some essential
results used different wording from the query. The isolated Python and SQLite
3.53.4 timing includes building and sorting the in-memory table. It excludes
native retrieval and rendering. The 1,000-candidate synthetic stress pass
took 6.2 ms at p95 on arm64 macOS. The table and stress result use the higher
p95 of the two runs rounded for readability.

Calibration used six local and three provider Views. The local cutoff at a
tenth of the best score hid six of 53 incidental hits and zero essential hits
on the six held-out local Views. Across all twelve local Views it hid twelve
of 105 incidental hits, all path-only matches. A cutoff at half of the best
score hid four essential hits on the local holdout. Provider calibration
selected the option that leaves every match visible. Two essential local
documents failed to reach the candidate set because they used different
wording, including a guide to moving an organization between clusters for
the tenant migration View.

Try an opt-in Relevance sort on the local Markdown group using the currently
returned titles and excerpts. Measure essential top-five losses on more
representative local Views before choosing a default. Use provider order for
connected searches. Automatic hiding needs stronger evidence that it removes
meaningful noise while retaining essential documents. This synthetic fixture
covers local Markdown and provider excerpts. Production ranking and rendering
latency remain unmeasured.

[Workspace source order and search contract](../../DESIGN.md#54a-document-workspace)
