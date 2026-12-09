## 2026-12-08 — Replay a saved search connection after restart

Change: Exercise a verified search mapping in a fresh host with discovery and the setup assistant unavailable.
Why: A setup test can pass using in-memory state. A fresh-process trial demonstrated that a second search can use only the stored mapping and one API request.
Where: The knowledge-base search connection integration test.
