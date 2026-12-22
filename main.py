#!/usr/bin/env python3
"""Sandbox entrypoint: copy PREDICTED.json to the output directory.

Stdlib only. The source is resolved from this script's own directory
(or MAKEFUN_BOT_DIR when set), never from the current working directory,
so the grader can run it from anywhere.
"""
import os
import shutil
import sys
from pathlib import Path


def source_path() -> Path:
    bot_dir = os.environ.get("MAKEFUN_BOT_DIR")
    base = Path(bot_dir) if bot_dir else Path(__file__).resolve().parent
    return base / "PREDICTED.json"


def main() -> int:
    src = source_path()
    out_dir = Path(os.environ.get("MAKEFUN_OUTPUT_DIR", "/output"))
    try:
        out_dir.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(src, out_dir / "PREDICTED.json")
    except OSError as exc:
        print(f"failed to copy PREDICTED.json: {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
