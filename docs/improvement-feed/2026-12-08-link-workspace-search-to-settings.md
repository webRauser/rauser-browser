## 2026-12-08 — Verify the loaded build before pointing people to new settings

Change: Check the installed extension build and the destination control before giving setup directions for a new integration.
Why: A connection prototype can prove the API works before any extension build includes the settings field.
Where: The live development deployment handoff and built-page checks for Settings deep links.
