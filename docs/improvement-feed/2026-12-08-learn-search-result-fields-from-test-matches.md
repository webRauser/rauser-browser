## 2026-12-08 — Learn search result fields from test matches

Change: Let search setup infer result fields from a bounded, schema-only projection of the connection test response when OpenAPI omits them.
Why: A live provider documented its search request but described its successful response as unconstrained JSON. Its test matches still supplied consistent title and excerpt fields.
Where: Knowledge-base search discovery, mapping validation, and the synthetic connector fixture.
