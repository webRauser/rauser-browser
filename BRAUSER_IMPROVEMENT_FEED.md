# Brauser Improvement Feed

Improvement suggestions for Brauser: the app, this repository, and how agents
build it. This is the single place for them; for Brauser work it replaces the
AMOS Improvement Feed. The rules are in [AGENTS.md](AGENTS.md#brauser-improvement-feed).

The entries live one per file in [docs/improvement-feed/](docs/improvement-feed/),
so two pull requests that each add one never edit the same lines. This page
holds no entries and should not need to change.

## Add an entry

Create `docs/improvement-feed/YYYY-MM-DD-<slug>.md`: the date you write it,
then a short slug of lowercase letters, digits and hyphens taken from the
title. If that name is taken, add `-2`. The file starts with its heading line,
then says what to change, why (the evidence from the task) and where:

```markdown
## YYYY-MM-DD — Title

Change: ... Why: ... Where: ...
```

Never rewrite another entry's text. Reinforce an entry by adding a
`- +1 YYYY-MM-DD: <evidence>` line at the end of its file, and close one with
`- Done YYYY-MM-DD: <PR, commit or bead>`.

`python3 scripts/check_improvement_feed.py` checks the names and headings (CI
runs it through `scripts/check_current_state.py`).

## Read the feed

Open the [Improvement Feed dashboard](docs/improvement-feed.html) in a browser to search suggestions, filter by status, and read their dated evidence.
The page opens with a bundled snapshot.
To review the current files, select **Load feed folder** and choose `docs/improvement-feed`.
**Verify completion** marks an entry with a completion-oriented review that still needs a closure marker.
The **Closed** group uses explicit `Done`, `Retired`, and `Superseded` lines from the entry files.

To refresh the bundled snapshot, run `python3 scripts/update_improvement_feed_dashboard.py` from the repository root.
The Markdown entries remain the source for the dashboard.

By date, oldest first: `cat docs/improvement-feed/*.md`. Open entries only:
`grep -LE '^- (Done|Retired|Superseded) ' docs/improvement-feed/*.md`.
