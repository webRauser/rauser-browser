## 2026-12-09 — Markdown Save on macOS 15

- The macOS 15 CI run for the first Markdown Workspace merge reached the native grant and refused five Save fixtures at the exchange.
  Apple's Darwin 24 implementation rejects the newer resolve-beneath flag before lookup. [Apple XNU source](https://github.com/apple-oss-distributions/xnu/blob/xnu-11417.140.69/bsd/vfs/vfs_syscalls.c#L9369)
- The compatible exchange uses the checked root for both operands, validates each relative path component and requests all-component no-follow during lookup.
- The native fixture round-trips complete Markdown in a nested directory and preserves the original and an unrelated file when an intermediate directory is replaced with a symlink.
