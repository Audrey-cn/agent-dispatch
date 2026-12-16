#!/usr/bin/env python3
"""Run the offline rehearsal scripts from CI and report per-script timings."""

from __future__ import annotations

import subprocess
import sys
import time
from pathlib import Path

SCRIPTS: tuple[tuple[str, ...], ...] = (
    ("supervisor_rehearsal.py",),
    ("savings_rehearsal.py",),
    ("supervised_dispatch.py",),
    ("guarded_pool_stress.py",),
    ("cascade_stress.py",),
    ("optimize_rehearsal.py",),
    ("optimize_rehearsal.py", "--takeover"),
    ("forecast_vectors.py",),
)


def main() -> int:
    root = Path(__file__).resolve().parent
    timings: list[tuple[str, float]] = []
    for command in SCRIPTS:
        label = " ".join(command)
        started = time.perf_counter()
        result = subprocess.run([sys.executable, str(root / command[0]), *command[1:]])
        elapsed = time.perf_counter() - started
        timings.append((label, elapsed))
        if result.returncode:
            print(f"FAILED {label} ({elapsed:.2f}s)", file=sys.stderr)
            return result.returncode
        print(f"OK {label} ({elapsed:.2f}s)")
    print("\nSummary:")
    for label, elapsed in timings:
        print(f"  {elapsed:6.2f}s  {label}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
