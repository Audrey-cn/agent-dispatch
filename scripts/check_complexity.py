#!/usr/bin/env python3
"""Fail on new or worsened radon E/F functions (complexity >= 21)."""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
BASELINE = Path(__file__).with_name("complexity-baseline.json")


def current() -> dict[str, int]:
    result = subprocess.run(
        [
            sys.executable,
            "-m",
            "radon",
            "cc",
            "-j",
            "-n",
            "E",
            "src",
            "integrations/mirage_worker.py",
        ],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    data = json.loads(result.stdout)
    values: dict[str, int] = {}
    for file, entries in data.items():
        path = Path(file).as_posix()
        for entry in entries:
            name = entry["name"]
            if entry.get("classname"):
                name = f"{entry['classname']}.{name}"
            values[f"{path}::{name}"] = int(entry["complexity"])
    return values


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true", help="refresh the baseline file")
    args = parser.parse_args()
    values = current()
    if args.write:
        BASELINE.write_text(json.dumps(values, indent=2, sort_keys=True) + "\n", encoding="utf-8")
        print(f"wrote {len(values)} baseline entries")
        return 0
    baseline = json.loads(BASELINE.read_text(encoding="utf-8"))
    violations = []
    for key, complexity in sorted(values.items()):
        previous = baseline.get(key)
        if previous is None:
            violations.append(f"new E/F function: {key} (CC {complexity})")
        elif complexity > previous:
            violations.append(f"{key} worsened from CC {previous} to {complexity}")
    if violations:
        print("Complexity gate failed:", file=sys.stderr)
        for violation in violations:
            print("  " + violation, file=sys.stderr)
        return 1
    print(f"complexity gate passed ({len(values)} baselined E/F functions)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
