## 2026-12-08 — Knowledge-base search setup and replay

- Native tests verified metadata-based GET and POST bindings, explicit POST authorization, bounded typed results, stale configuration checks, and replay of a saved mapping.
- The built-page Workspace fixture exercised the Settings URL, an authorized test match, independent summary results, an inert excerpt, a validated link, and a failed provider followed by a switch back to the local folder.
- An isolated scripted host used a synthetic loopback service to confirm that setup made one authorized search and a fresh process replayed the mapping with one request. Trace logs were checked for the synthetic query and excerpt.
