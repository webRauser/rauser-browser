# Artifact Explorer workspace prototype

Open [index.html](index.html) directly from this directory in a modern browser. Keep the CSS and both scripts beside it. The page follows the browser’s light or dark preference and needs no server, extension, installation or network. To try the smaller sidebar, open [the minimal companion](index.html?companion=lean) and use **Side Panel** if it is closed.

## Sample journeys

- **Find an older specification.** In Aurora Station → Offline Sync, search `offline sync`. Best Match puts the November 2 specification first. Last Recorded puts the November 22 coordination digest first. The Training Lab rehearsal ticket is a deliberately plausible distractor.
- **Resolve a duplicate key.** Search `AUR-208` to see Station Ops and Training Lab. Choose explicitly or enter `jira:station/AUR-208`. The duplicate prompt leaves both choices available without opening either.
- **Read and return.** Open **Queue Overflow Messaging**, go Next to **Expose Local Queue Health** in the default Last Recorded order, and choose **Open Sample Source**. It shows the current capture’s title, tool and key in the same sheet. **Back to Quick Look** restores reading position and focus. Close the reader to return to the opening row. Try **Offline Sync** for an older saved date and **Lab Replay Discrepancy** for limited reading coverage.
- **Resume research.** Open the simulated **Side Panel**, use **Compare Pins**, and step through the retained documents. The companion tracks the current reader and ordinal, while **Opened From** stays tied to the initiating source. **Return to Source Tab** switches to a synthetic note and task view, where a sample draft survives **Return to Explorer**. Compare this with the minimal last-viewed cue.

## Design and data boundaries

One modal reading sheet works across widths, with Previous and Next and one focus-restoration contract. The modal pauses list and filter interaction until dismissal. That gives implementation and testing one keyboard model to maintain. Task speed remains unmeasured.

The 21 captures, sources, snippets and associations are fabricated. The default scope contains 16 artifacts across five simulated tools. Project/feature selectors and Confirmed/Inferred are fixture data. Best Match is a demonstration over fabricated title, key, source, type and excerpt fields. Initial product search should accept typed project/feature intent over captured evidence and qualify a native key by source. A durable project membership catalog would require a separate authority and design decision. The sample places some UI state in the local file URL. An eventual extension should keep private query and handoff state inside the appropriate browser context.

The HTML sidebar and sample source are simulations. The sample source shows selected identity and exercises return inside the reader. Live access and current content are unverified. Production needs the existing guarded **Open Source** and **Open Full Saved Summary** actions and must retain note and task context on the real source tab.

## Verification

The [recorded browser measurements](verification.json) report 10 prototype cases and three retained `004438b1` baseline cases. At 1440×900 the prototype showed 11 fully visible rows versus six at baseline. At 390×800 it showed five versus two. Four filtered source round trips restored the exact opening row, result order, filters, scroll and draft. One direct-file round trip used one tab and made zero HTTP requests. Axe reported zero violations across 12 states, with flagged contrast pairs checked separately. Those measurements predate fixes that keep restored sidebar controls visible, return focus to the reading list after removing pins, suspend sidebar resume until search settles, and open each new Quick Look at the top.

A follow-up judged the same 16 synthetic records in the shipped `4c5a58e8dd82` Explorer UI with simulated native replies and in the prototype. The intended specification moved from third to first, while the training distractor moved from first to second. The shipped lookup returned no results for the fixture’s bare or qualified key. The prototype showed two source choices for the bare key and one for the qualified key. The prototype opened two saved points directly from the result and restored row focus and scroll at 1440×900 and 390×800. The shipped UI reached the same points through **Open saved summary**.

An isolated Chrome test set actual tab zoom to 200% and verified that the prototype modal fit the viewport, had a name in Chrome’s accessibility tree, and returned keyboard focus to the opening row. Broader judged relevance, human task time, assistive-technology speech, candidate Chrome panel handoff, native generation checks, and production-scale latency remain open. [Review and acceptance criteria](../../history/2026-11-24-artifact-explorer-review.md)

| View | Screenshots |
| --- | --- |
| Desktop layout | [Light with research tray](screenshots/desktop-light.png), [Dark](screenshots/desktop-dark.png), [Light baseline](screenshots/baseline-desktop-light.png) |
| Reading and return | [Desktop Quick Look](screenshots/desktop-dark-quick-look.png), [Narrow Quick Look](screenshots/narrow-light-quick-look.png), [Selected sample source](screenshots/desktop-light-sample-source.png) |
| Lookup and companion | [Qualified-key choices](screenshots/desktop-light-key-choices.png), [Minimal companion](screenshots/desktop-light-minimal-companion.png) |
