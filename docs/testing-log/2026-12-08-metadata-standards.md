## 2026-12-08 — Summary metadata standards

- Native tests checked that the bundled lists match previous defaults and that configured vocabularies still reach the summary prompt.
- Prompt tests checked the JSON example against the host schema, kept substituted values from expanding a second time, and exercised the capture and retrieval rules.
- Answer and renderer tests exercised both `tags` and the previous `entities` input and checked the exact saved Markdown and frontmatter against synthetic examples.
- The macOS scripted-dialogs service test reproduced a stale expected key and passed after it checked the streamed `tags` answer and the compatible private record separately.
- The renderer regression exercises a flat tag list, case-insensitive duplicates, multi-word names, and original group values that cannot appear as Obsidian tag names.
- The final native workspace run passed with the IPC tests required.
