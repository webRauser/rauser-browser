## 2026-12-08 — Add repeatable Settings screenshots

Capture first-run, active, paused, disconnected, and adapter-review screens from the fake native host at 1024 px and 1440 px in both themes.
The redesign moves setup and repair actions according to host state, so reviewers need matching screenshots to catch visual regressions across those states.
Extend the existing browser fixture under `extension/tests/a11y/` and publish the images as CI review artifacts.
