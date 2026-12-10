# Markdown Document Workspace essentials

## Goal

Open a library of checked Markdown.
Find a document, organize it in a View, read it, edit an eligible file, and return to it without losing your place or an unsaved draft.

## Complete feature set

| Capability | Observable behavior |
| --- | --- |
| 1. Browse and one-off search | Workspace opens into bounded Browse with source setup and repair links when needed. Search once without making a View. Save the current phrase as a View. Browse issues zero API searches. With an active API it browses the independently authorized summaries. |
| 2. Manage Views | Create a View with an optional label. Rename it, edit its phrase, or confirm removal. Renaming keeps the same link and results. A phrase edit keeps the same ID, sort and pins and runs the new phrase. A duplicate offers its existing View. An unavailable View link returns to Browse with an explanation. |
| 3. Filter loaded results | Filter titles and displayed locations, including late batches. Clear restores loaded matches without rereading. Counts state the displayed and loaded scope, with separate scanning, capped, empty and unavailable states. |
| 4. Sort the document list | Choose Source order, Title A–Z or Title Z–A within the source groups. Ties use location and arrival order. Persist sort per View and keep it during Browse. Provider order is the default, and changing sort or filter makes no provider request. |
| 5. Pin within a View | Pin checked local Markdown and owned summaries from a preview. Pins reopen before and independently of the View search. Ready duplicates render once. Unpin works from the pinned list, including when a reference changed or cannot be accessed. Pins are scoped to the profile and View. |
| 6. Read and return | Display checked source and location cues, truncation, and validated source links. Move focus to the reader on open and back to the result or a usable fallback on Back to results. Preserve both actions on narrow screens. |
| 7. Keep your place | Retain filter, sort, scroll anchor and checked selection on same-source Refresh and return from Shortlist. A freshly supplied key can restore a selected row. Changed or unavailable authority clears that reader. Keep stale or late replies out of the active View. |
| 8. Edit Markdown | For an eligible local file, open the complete source after native permission for the one checked file. Provide a plain-text buffer, browser undo and redo, find, wrap, safe Preview, Cancel, and keyboard Save. Preserve BOM, uniform line endings and the user’s final newline. |
| 9. Save and verify | Explicit Save checks configuration, parent, selected file instance and full base revision. On supported APFS, atomic exchange preserves the displaced file through verification. A detected late edit retains both versions and reports recovery. A verified Save restores the reader and advances this profile's pins for the exact prior checked revision. |
| 10. Recover a draft | Guard dirty navigation with Save, Discard and Stay and use the browser close warning. A conflict keeps the draft for review or explicit copy. When authority becomes unusable, suspend the text and editing actions. Confirm a lost acknowledgement against the current session before calling it Saved. |

## Product boundaries

A View pin references a checked revision and stays reachable outside the search results.
Shortlist keeps its independent profile-wide checked revisions.
Only explicit local Workspace previews can establish an editor basis.
A single-file native confirmation under the currently granted knowledge base authorizes edits to that file for the active session.
Managed records, unverified files and provider previews remain readable through their existing routes.
Save initially uses the verified macOS APFS exchange path.
Other platforms and unsupported files retain the ordinary reader.
Source file creation, movement and deletion, provider writes, whole-corpus ordering and durable drafts have separate product decisions.

## Evidence

Use synthetic data for a cold Browse, one-off search, Save as View, pin, complete Markdown edit, checked Save, and return after restarting Chrome and the native host.
Exercise a normal concurrent edit and one arriving immediately before exchange.
Verify the target, displaced file, unrelated files, View pins and Shortlist bytes or reference state as appropriate.
Test same-source refresh, a revoked root, old protocol-v8 builds, source caps, both themes, and keyboard and narrow layouts.
