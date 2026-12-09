## 2026-12-08 — Bundle summary metadata standards in Markdown

Sections 6.6 and 7.1 now use separate Markdown assets for types, categories, keyword rules, tag rules, and saved frontmatter.
The summary prompt names the standards in its maintainer comment and organizes the agent's instructions around retrieval, the knowledge base, writing, and the JSON answer.
New answers and Markdown summaries use grouped tags. Legacy answers and private run records remain readable.

An independent Codex design review recommended typed asset data with a small fence reader and raised the cost of a generic frontmatter renderer.
The implementation uses a Rust-checked layout with the existing YAML encoders. The host still supplies ownership and session markers.
