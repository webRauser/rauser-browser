## 2026-12-08 — Summary metadata standards

- Native tests checked that the bundled lists match previous defaults and that configured vocabularies still reach the summary prompt.
- Prompt tests checked the JSON example against the host schema, kept substituted values from expanding a second time, and exercised the capture and retrieval rules.
- Answer and renderer tests exercised both `tags` and the previous `entities` input and checked the exact saved Markdown and frontmatter against synthetic examples.
- The success-path service test checked that a new `tags` answer still writes the private run result in the format previous host versions can read.
- The final native workspace run passed with the IPC tests required.
