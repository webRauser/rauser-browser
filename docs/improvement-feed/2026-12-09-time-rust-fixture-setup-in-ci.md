## 2026-12-09 — Time the year-of-history test by phase in CI

Change: Measure fixture creation, initial indexing, and the delivery assertions separately in the year-of-history Rust test. Why: The test finished 19–47 seconds after the preceding host test in sampled Windows CI runs. The breakdown will show which part can be made faster while exercising the same history size and delivery bounds. Where: `host/src/index/tests/bounds.rs` and the Windows Rust test step.
