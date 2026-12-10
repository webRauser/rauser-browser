# Goal

Enable the Gemini CLI built-in Browser Agent for work in this repository and document how to use it safely.

# Architecture

Use Gemini CLI's built-in `browser_agent` and bundled Chrome DevTools MCP integration through project-level `.gemini/settings.json`; do not add a second browser driver or change Brauser's shipped extension, host, protocol, or harness service. Use a temporary isolated Chrome session, keep it visible, bound each task, require sensitive-action confirmation, and block uploads.

# Tech Stack

Gemini CLI project settings (JSON), Markdown contributor guidance, and the existing Brauser documentation checks.

# Sources

- [Gemini CLI Browser Agent](https://geminicli.com/docs/core/subagents/#browser-agent)
- [Brauser safety invariants](../../agents/safety.md)
- [Brauser contributor workflow](../../agents/contributing.md)

## Design challenge

- **Challenger:** Codex, independent design pass, 2026-12-10.
- **Alternative:** Document the Gemini CLI command and let each user enable the built-in agent in personal settings. This avoids a shared browser setting but does not deliver a project-ready Browser Agent as requested.
- **Outcome:** Keep the project-level enablement. Isolated temporary Chrome state, visible operation, confirmation for sensitive browser actions, and blocked uploads bound the shared defaults; no Brauser runtime or browser profile is granted to the agent.

## Open decisions

- **Decision:** Should this repository enable Gemini's browser agent by default? **Status:** resolved by Codex, 2026-12-10; yes, through project-local settings. **Default if unresolved:** unavailable to Gemini CLI users in this repository.
- **Decision:** Which browser session and actions may the agent use? **Status:** resolved by Codex, 2026-12-10; isolated, visible Chrome with any personal `profilePath` cleared; 50 actions per task; sensitive-action confirmations on; uploads blocked; no workspace domain override, preserving user-level policy and Gemini CLI's stock allowlist. **Default if unresolved:** Gemini CLI's built-in settings.

## Tasks

1. Add project-level Gemini settings that enable the built-in Browser Agent with the resolved safe defaults.
2. Document prerequisites, invocation, configuration behavior, and boundaries in `.gemini/README.md`, linked from the development README.
3. Add a Brauser Improvement Feed entry and validate the changed files with applicable documentation/privacy checks.
