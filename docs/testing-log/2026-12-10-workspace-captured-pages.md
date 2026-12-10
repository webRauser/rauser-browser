## 2026-12-10 — Check captured and KB results in the same Workspace

The native fixture browses a disposable Brauser home and KB with a connected search API, and returns the captured page, KB site summary and home summary together.
It rejects a summary-only artifact, moved copies, unchecked Markdown and a late symlink substitution.
A provider revision change invalidates the KB summary preview while the captured page remains readable through its checked scan.
The browser fixture opens both previews in Browse, filters the mixed list, and reads the provider excerpt alongside a captured page in a saved View.
It verifies that Browse makes no provider request and that an older host can still use its earlier Workspace request shapes.
A single-source fixture checks the full traversal budget with and without capture support.
The captured-page fixture closes the writer before searching so the checked reader can open it under Windows sharing rules.
