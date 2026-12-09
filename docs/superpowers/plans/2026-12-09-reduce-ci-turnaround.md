# Reduce CI turnaround

**Goal** Shorten code PR, merge queue, and post-merge validation. Measure elapsed time and runner waits from GitHub job timestamps.

**Architecture** Run independent platform and Linux checks in parallel. Keep the Rust binaries and Node packages for the cross-language checks in their build job. The macOS smoke builds the current checkout using the scripted-dialogs dependency cache. Let the existing aggregate checks enforce readiness for the queue and for a deployment from main.

**Tech stack** GitHub Actions, Mergify, pinned Node and Rust, and the existing Playwright browser fixtures.

**Sources** [Search PR CI](https://github.com/webRauser/rauser-browser/actions/runs/48190276742), [its queue draft](https://github.com/webRauser/rauser-browser/actions/runs/48192472511), [its main run](https://github.com/webRauser/rauser-browser/actions/runs/48194185288), and [a recent main run](https://github.com/webRauser/rauser-browser/actions/runs/48253439766). [Mergify batching](https://docs.mergify.com/merge-queue/batches/) and [Playwright Clock](https://playwright.dev/docs/clock) describe the two timing controls.

## Design challenge

- The Windows review proposed concurrent Rust and Node commands on one runner. Separate jobs avoid contention during the measured 138–181 second Node chain and give each job a required result.
- The macOS review proposed narrowing scripted test selection or transferring a built extension. A separate smoke job runs alongside both full Rust suites and builds the revision that it exercises. The smoke restores the scripted job's existing dependency cache.
- The shared-check review identified the native setup ahead of the browser suite and a docs-only gate that could pass a failed check. Run the native fixture in its own matrix job and require every expected docs-only result explicitly.

## Decisions

- Run the current commands within their supported platform and require the complete result of every applicable job.
- Give Mergify 30 seconds to fill an incomplete batch. Each of the ten recent queue drafts contained a single PR.
- Give successive main pushes 15 seconds to arrive before checking for supersession. The replacement must still contain the current push and have its own CI run.
- Use the pinned npm lockfile and prefer cached packages during install. Require the explicit lockfile audit in the platform tooling job.

## Tasks

1. Run the platform build, tools, scripted dialogs, and macOS smoke in parallel. Match the existing scripted cache key and keep production and scripted builds in separate targets.
2. Split the Linux browser and shared Stash jobs. Advance the clock in the two polling tests and compare the same cases against the previous run.
3. Shorten queue and main waits. Reproduce and fix the docs-only gate accepting failed checks.
4. Validate the workflow with actionlint, the CI contract tests, and hosted results from the PR, queue draft, and exact merged main revision. Compare with the baseline runs and record the remaining slowest job.

## Baseline

The search feature's final PR, queue draft CI, and main CI took 637, 610, and 640 seconds. The Windows build job ended last in all three. A more recent warm PR and draft took 479 and 432 seconds. Compare those separately because the search feature changed the Cargo lockfile.

The two polling cases used 68.9 seconds including startup on a local headless run before the change. The same cases passed in 10.3 seconds with simulated time.
