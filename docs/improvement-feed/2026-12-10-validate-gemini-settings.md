## 2026-12-10 — Validate Gemini project settings

Change: Add a focused CI check that validates `.gemini/settings.json` against the supported Gemini CLI browser-agent configuration schema. Why: Browser-agent safety defaults depend on valid, versioned configuration, and JSON parsing alone cannot catch renamed or unsupported settings. Where: `.gemini/settings.json` and the documentation check workflow.
