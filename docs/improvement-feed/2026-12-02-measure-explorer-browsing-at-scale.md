## 2026-12-02 — Measure Artifact Explorer paging in a large library

Add a synthetic benchmark for the first results and several continuations in Artifact Explorer.
The native query recomputes facet totals and the result snapshot for each page, so small replies alone cannot establish smooth scrolling in a large library.
Record native request time and time to render each page so the next optimization addresses the measured bottleneck.
