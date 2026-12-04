#!/usr/bin/env python3
"""Refresh the bundled snapshot in the standalone Improvement Feed dashboard."""

from __future__ import annotations

import argparse
import json
import stat
import sys
import tempfile
from pathlib import Path

from check_improvement_feed import FEED_DIR, check

DASHBOARD = Path("docs/improvement-feed.html")
START = '<script type="application/json" id="feed-snapshot">\n'
END = "\n  </script>"


def refreshed_dashboard(root: Path) -> tuple[str, str]:
    errors = check(root)
    if errors:
        raise ValueError("\n".join(errors))

    entries = [
        (path.name, path.read_text(encoding="utf-8"))
        for path in sorted((root / FEED_DIR).iterdir())
    ]
    # Keep feed text inert inside the raw-text script element.
    lines = [json.dumps(entry, ensure_ascii=False).replace("<", "\\u003c") for entry in entries]
    snapshot = "[\n" + ",\n".join(lines) + "\n]"
    current = (root / DASHBOARD).read_text(encoding="utf-8")
    before, start, rest = current.partition(START)
    _, end, after = rest.partition(END)
    if not start or not end or START in rest:
        raise ValueError(f"{DASHBOARD}: expected one snapshot block")
    return current, before + start + snapshot + end + after


def replace_file(path: Path, content: str) -> None:
    with tempfile.NamedTemporaryFile(dir=path.parent, prefix=path.name + ".", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(content.encode("utf-8"))
            file.close()
            temporary.chmod(stat.S_IMODE(path.stat().st_mode))
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=Path(__file__).resolve().parent.parent)
    parser.add_argument("--check", action="store_true", help="Check whether the bundled snapshot matches the current feed.")
    args = parser.parse_args(argv)

    try:
        current, updated = refreshed_dashboard(args.root)
        if updated == current:
            return 0
        if args.check:
            print(f"{DASHBOARD}: the bundled snapshot differs from the current feed", file=sys.stderr)
            return 1
        replace_file(args.root / DASHBOARD, updated)
    except (OSError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
