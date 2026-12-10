## 2026-12-09 — Add a Markdown save round trip to platform smoke

Add the Browse, View pin, Markdown save and restart journey to the [disposable macOS Chrome smoke](../../scripts/smoke-macos.mjs).
The scripted Chrome trial reached an APFS save refusal on a note created by another process after the native unit suite had passed.
Use a synthetic document with BOM and CRLF created outside the host and confirm the raw bytes, mode, verified reader, and advanced pin after restart.
