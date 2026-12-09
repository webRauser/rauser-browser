## 2026-11-10 — Preview page card layouts at narrow widths

Change: include narrow-panel visual previews for unconfigured, configured and
setup-blocked pages when reviewing page-card changes.

Why: two independent capture hints and a duplicate review action pushed Save Page
and Capture Site away from the Not an artifact status in the reported panel.

Where: extend the headless fixtures in `extension/tests/a11y/` with page-card
screenshots at common sidebar widths so redundant prompts are visible in review.

- +1 2026-11-23: The sidebar simplification adds automated geometry checks at 320/420 pixels in both themes. Add a repeatable screenshot gallery of recognized, unconfigured and setup-blocked page cards with rich Recent metadata; geometry tests alone do not reveal copy density or competing visual emphasis.
- +1 2026-11-23: The interactive mock exploration reinforces a one-click full matrix view and clearly labeled fixed-zone overlays for the eventual gallery, so reviewers can compare widths, themes and states while keeping header and composer boundaries visible. The mock is a design preview; automated screenshot capture and baselines remain future work.

- +1 2026-11-24: Include the saved-summary state with a 30-word overview and long classification labels. The current browser checks measure card height and note position across tabs. A screenshot gallery would also show which details get clipped.

- +1 2026-12-08: Capture the built sidebar with Workspace closed and open on This page and Recent. The old inline form stayed above both views and displaced the page or results without tripping size checks. Add these states to the existing screenshot gallery proposal.

- +1 2026-12-09: Pair the current and candidate builds at the reported panel dimensions with identical synthetic content. The 320-pixel fit checks passed while the full-height view still made the summary hard to scan and the note surface hard to distinguish.
