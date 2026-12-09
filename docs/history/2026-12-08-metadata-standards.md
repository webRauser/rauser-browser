## 2026-12-08 — Bundle summary metadata standards in Markdown

Sections 6.6 and 7.1 now use separate Markdown assets for types, categories, keyword rules, tag rules, and saved frontmatter.
The summary prompt names the standards in its maintainer comment and organizes the agent's instructions around retrieval, the knowledge base, writing, and the JSON answer.
New answers use grouped tags and saved Markdown shows them under **Tags**.
Legacy answers and private run records remain readable.

An independent Codex design review recommended typed asset data with a small fence reader and raised the cost of a generic frontmatter renderer.
The implementation uses a Rust-checked layout with the existing YAML encoders. The host still supplies ownership and session markers.
Code review identified Obsidian's flat `tags` requirement and a scripted service fixture that still compared the private record with the raw model response.
The saved layout uses indexable tags and keeps the exact names in `tag_groups`.
The service fixture compares the previous private record key separately from the latest agent answer.
The prompt follow-up limits retrieval to incomplete captures and keeps usable partial summaries when further access is blocked.
