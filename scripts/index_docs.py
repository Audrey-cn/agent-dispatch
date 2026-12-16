#!/usr/bin/env python3
"""Generate and verify the automatic module/document section of INDEX.md."""

from __future__ import annotations

import argparse
import ast
import difflib
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INDEX = ROOT / "INDEX.md"
START = "<!-- AUTO-INDEX:START -->"
END = "<!-- AUTO-INDEX:END -->"


def _cell(value: str) -> str:
    return " ".join(value.split()).replace("|", "\\|")


def _docstring(path: Path) -> str:
    try:
        tree = ast.parse(path.read_text(encoding="utf-8"))
    except (OSError, SyntaxError, UnicodeDecodeError):
        return "(无法读取说明)"
    doc = ast.get_docstring(tree, clean=False)
    if not doc:
        return "(无模块说明)"
    first = next((line.strip() for line in doc.splitlines() if line.strip()), "")
    return _cell(first) or "(无模块说明)"


def _heading(path: Path) -> str:
    try:
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.startswith("# "):
                return _cell(line[2:].strip())
    except (OSError, UnicodeDecodeError):
        pass
    return "(无标题)"


def render() -> str:
    modules = sorted((ROOT / "src" / "agent_dispatch").rglob("*.py"))
    lab = sorted((ROOT / "modules" / "feedback-lab" / "src" / "feedback_lab").rglob("*.py"))
    docs = sorted((ROOT / "docs").glob("*.md"))
    lines = [
        START,
        "## 自动索引",
        "",
        "由 `scripts/index_docs.py` 扫描生成；请勿手工编辑此区块。更新：",
        "`uv run --no-sync python scripts/index_docs.py --write`。",
        "",
        "### Python 模块",
        "",
        "| 模块 | 说明 |",
        "| --- | --- |",
    ]
    for path in modules + lab:
        rel = path.relative_to(ROOT).as_posix()
        lines.append(f"| [{_cell(rel)}]({rel}) | {_docstring(path)} |")
    lines += ["", "### 设计文档", "", "| 文档 | 标题 |", "| --- | --- |"]
    for path in docs:
        rel = path.relative_to(ROOT).as_posix()
        lines.append(f"| [{_cell(rel)}]({rel}) | {_heading(path)} |")
    lines.append(END)
    return "\n".join(lines) + "\n"


def update(text: str, generated: str) -> str:
    if START in text and END in text:
        before, rest = text.split(START, 1)
        _, after = rest.split(END, 1)
        return before + generated.rstrip("\n") + after
    separator = "" if text.endswith("\n\n") else ("\n" if text.endswith("\n") else "\n\n")
    return text + separator + generated


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--write", action="store_true", help="rewrite the generated INDEX.md block")
    mode.add_argument("--check", action="store_true", help="verify INDEX.md is current (default)")
    args = parser.parse_args(argv)
    current = INDEX.read_text(encoding="utf-8")
    generated = render()
    updated = update(current, generated)
    if args.write:
        if updated != current:
            INDEX.write_text(updated, encoding="utf-8")
        print("INDEX.md updated")
        return 0
    if updated != current:
        diff = difflib.unified_diff(
            current.splitlines(),
            updated.splitlines(),
            fromfile="INDEX.md (current)",
            tofile="INDEX.md (generated)",
            lineterm="",
        )
        print("\n".join(diff))
        print(
            "INDEX.md is out of date; run: uv run --no-sync python scripts/index_docs.py --write",
            file=sys.stderr,
        )
        return 1
    print("INDEX.md auto-index is current")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
