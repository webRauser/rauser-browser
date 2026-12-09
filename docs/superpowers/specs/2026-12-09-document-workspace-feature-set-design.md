---
title: Document Workspace feature set
date: 2026-12-09
status: proposed
tags: [brauser, document-workspace, design]
---

# Document Workspace feature set

Start with a **Shortlist** that lets someone keep a few documents from several searches and reopen them later. Someone preparing a briefing can choose the sources while reading, close the workspace, and return directly to the evidence when checking a claim. A single personal list of local Markdown documents and Brauser summaries is the proposed first release.

## Evidence and scope

Saved Views in Brauser main at `7574a9d9` retain a search phrase and an opaque ID. Document Workspace streams matching Markdown and saved summaries, opens a checked preview, and clears the current selection on a new search or refresh. A configured API provides the knowledge-base matches as excerpts and source links. The local preview IDs belong to the current scan and connection. [Workspace contract](../../../DESIGN.md#54a-document-workspace) · [Saved View storage](../../../extension/document-views.ts) · [Workspace controller](../../../extension/document-workspace.ts) · [Native reader](../../../host/src/native/document_workspace.rs)

Stash saves web pages. Artifact Explorer browses captured artifacts and their summaries. A Shortlist would let people keep references to the mix of checked local Markdown and saved summaries they selected while researching. [Stash contract](../../../DESIGN.md#54-stash) · [Explorer contract](../../../DESIGN.md#55-related-pages)

The feature review checked the product contract, implementation, backlog, and existing search fixtures. Three disposable Chrome fixture cases passed using a simulated host and API against the available extension build. A separate replay confirmed that Refresh and reload each rerun the search and leave the preview unselected. Independent review supported the release order and clarified the changed and unavailable document states. The briefing scenario and the frequency of repeat searches are hypotheses. User demand and behavior in an installed profile remain unmeasured. [Workspace fixture](../../../extension/tests/a11y/document-workspace.test.mjs) · [Native and browser test record](../../testing-log/2026-12-08-document-workspace.md)

## 1. Keep and reopen a document shortlist

From a successfully loaded local preview, the reader can select **Keep**. They can open **Shortlist** from Document Workspace with any View selected or from the chooser. The list is available offline across Views, tabs, and restarts in the same browser profile. Each eligible item shows its title and source type. Keeping the same checked reference again resolves to one entry. **Remove** discards the reference, leaving the underlying document intact.

Shortlist stores the minimum reference data needed to reopen a document. The native host resolves each reference using the current source permissions, folder identity, document identity, and revision. Eligible documents open in the existing safe reader. If a document changes or is replaced at the same path, return to ordinary search to preview the current file and choose **Keep** again. Moved, missing, or disallowed documents show an unavailable entry with a way to remove it. Entries whose source is no longer authorized show a generic label in place of document details. A replacement folder requires a new picker grant.

Only checked local Markdown and owned summaries are eligible in the first release. While an API supplies the knowledge base, Shortlist treats local knowledge-base entries as unavailable and continues to serve eligible saved summaries. Opening Shortlist and reopening an eligible reference are local operations. The implementation plan needs to show how a checked reference survives a restart without extending the authority of a scan ID or browser-supplied path. [Folder and reader safety](../../agents/safety.md#folder-authority-and-existing-files)

| Acceptance scenario | Observable outcome |
| --- | --- |
| Keep one local note and one summary from different Views. Close the workspace and open Shortlist in a fresh browser session. | Both references reopen directly in the safe reader. Saving the same checked document from a second View presents one item. |
| Change, move, or remove the note. Then exercise a separate case that replaces the picked folder with a different directory at the same path. | Changed content requires a fresh explicit keep. Other inaccessible entries show a removable unavailable state. The independently authorized summary still opens. |
| Replace the kept note with a different file at the same path containing identical bytes, within the original authorized folder. | The old reference requires a fresh preview and explicit **Keep** for the replacement. |
| Activate a delayed or failing synthetic API and open Shortlist. | The local knowledge-base reference is unavailable, the saved summary opens, and the test observes zero API calls from Shortlist. |
| Remove one reference using the keyboard, then reopen Shortlist. | The reference is gone, focus lands on a usable control, and the document can still be found through its ordinary authorized source. |

To measure the benefit, ask a reader to choose two synthetic sources from different Views and check a claim after reopening the workspace. Record whether they recover both intended references, the time it takes, and which workarounds they reach for today. A single list keeps setup small, but concurrent projects may make it hard to scan. Check whether that friction appears before adding named lists.

## 2. Edit and remove saved Views

Someone revisiting a topic can update its phrase in place as terminology changes or remove an obsolete View. Keeping the original View ID preserves the link. If the new phrase is equivalent to one already saved, the edit leaves the original intact and offers the existing View. A confirmed removal returns the user to the chooser. Kept references remain available from Shortlist. Coordinate equivalent-phrase rules with the open Unicode case-folding work.

Verify that editing “Aurora” to “Aurora launch” keeps the same URL and that reopening it runs the revised query. Attempt a duplicate and confirm both original definitions survive. Remove an obsolete View and verify that its old URL returns to the chooser. With an opted-in API, only the committed phrase runs. This follow-on earns its scope if users start accumulating obsolete Views.

## 3. Filter loaded matches

Someone who remembers part of a title can filter the current results by title or displayed location while preserving their saved search. Apply the filter to arriving batches and preserve source order. Show how many loaded matches are visible, including when the search is still in progress, and keep the source and result-limit notices in view. Clearing the filter restores the full loaded list. Filtering is local to the open View session and applies to the rows already returned by search.

Verify that a later matching row appears under an active filter, that clearing restores order, and that the test observes zero new search requests. Compare against browser Find before adding a separate control. Advance this only if readers locate the intended result faster and understand that the filter covers loaded matches.

## Decisions before implementation

- **Which sources must be eligible?** The proposal starts with checked local Markdown and owned summaries. Validate whether this covers the briefing job. If confirmed use depends on API-only documents, decide what link or metadata may be retained, how disconnect affects it, and what the item can still open.
- **Can the native host safely reopen a durable reference?** Resolve how a reference binds to the selected source and document across restarts. Review the folder-change and document-change cases before building the reopen path.

The first release is complete when someone can find, inspect, keep, reopen, and remove their chosen local references across sessions. View editing and loaded-result filtering are independently useful follow-ons that can be evaluated on their own evidence.
