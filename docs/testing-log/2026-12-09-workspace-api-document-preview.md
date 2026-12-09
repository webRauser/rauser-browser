## 2026-12-09 — Workspace previews for loopback search results

- Native tests checked that readable result IDs are tied to the issuing connection and fail after a provider change or folder replacement.
  A folder change during a pending search left its excerpts available and required a fresh search to open Markdown.
- The reader fixtures covered outside paths, managed folders, symlinks, missing files, and the existing preview limit.
- The built Chrome page opened a Markdown response on the search port, ignored a superseded preview, and kept the inert excerpt when a file could not be opened.
- A scripted native host used a disposable picked folder and a synthetic search API to connect, search, and return document text beyond the excerpt.
  The provider received only search requests and old-style searches retained their wire shape.
