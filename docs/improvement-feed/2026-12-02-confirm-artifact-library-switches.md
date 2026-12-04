## 2026-12-02 — Confirm switches away from an existing artifact library

Ask for confirmation in Settings before switching from an established Home folder to a different one.
Show both paths and explain that the selected folder has its own activity history, notes, summaries, and Stash.
Show the active Home folder in Artifact Explorer's empty state so users can see which library is open.

Settings currently saves a Home folder as soon as the picker closes.
In a live diagnosis, Explorer switched successfully to a nearly empty library while the original activity logs and summaries were still on disk.
Both folders then held different data at some of the same relative paths, so silently combining their contents could overwrite saved work.

Add the confirmation in the Home folder flow in `extension/options.ts` and the active path in the empty state in `extension/explorer.ts`.
Verify with two synthetic library folders that canceling keeps the current library, confirming shows the selected library, and reselecting the original shows its prior history.
