"""Reproduce a bug against two explicitly trusted Git snapshots. No candidate code here."""

import json
import os
import re
import subprocess
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from .environment import private_env
from .private_files import read_regular, write_bytes

_TIMEOUT = 5

# Only the operator-selected, immutable test suite is discovered. Test names and tracebacks
# can contain source data, so export only stable IDs and per-case assertion outcomes.
_RUNNER = """import hashlib, json, os, pathlib, sys, unittest

class Results(unittest.TestResult):
    def startTest(self, test):
        super().startTest(test)
        order.append(test.id())

order = []
sys.path.append(os.getcwd())
suite = unittest.TestLoader().discover("tests", pattern=sys.argv[1])
count = suite.countTestCases()
if not 1 <= count <= 128:
    sys.exit(2)
result = Results()
suite.run(result)
failed = [test.id() for test, _ in result.failures]
if (len(order) != count or len(set(order)) != count or result.errors or result.skipped
    or result.expectedFailures or result.unexpectedSuccesses or not set(failed) <= set(order)):
    sys.exit(2)
report = [[hashlib.sha256(name.encode()).hexdigest(), name not in failed] for name in order]
with pathlib.Path(".results").open("x", encoding="ascii") as out:
    json.dump(report, out)
"""


def behavior_plan(base: str, reference: str | None, trusted_test: str | None) -> dict[str, Any]:
    if (
        not reference
        or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", reference)
        or reference == base
        or not trusted_test
        or not re.fullmatch(r"tests/test_[a-zA-Z0-9_]{1,90}\.py", trusted_test)
    ):
        raise ValueError("invalid_behavior_policy")
    return {
        "schema": "agent-dispatch.reference-test/v1",
        "reference": reference,
        "test": trusted_test,
        "python": ".".join(map(str, sys.version_info[:3])),
        "source_matches_reference": None,
        "tests_unchanged": None,
        "passed": False,
        "reason": "static_check_required",
    }


def _run_snapshot(files: dict[str, str], test: str) -> list[list[Any]]:
    with TemporaryDirectory(prefix="dispatch-reference-") as directory:
        root = Path(directory).resolve()
        env = private_env(root)
        if os.name == "nt":
            env.update(SystemRoot=os.environ["SystemRoot"], TEMP=env["TMPDIR"], TMP=env["TMPDIR"])  # noqa: SIM112
        work = root / "work"
        work.mkdir(mode=0o700)
        for name, content in files.items():
            target = work / name
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            write_bytes(target, content.encode())
        try:
            proc = subprocess.run(  # noqa: S603
                [sys.executable, "-I", "-S", "-B", "-X", "utf8", "-c", _RUNNER, Path(test).name],
                cwd=work,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=_TIMEOUT,
            )
        except subprocess.TimeoutExpired:
            raise ValueError("suite_timeout") from None
        except OSError:
            raise ValueError("patch_checker_unavailable") from None
        if proc.returncode:
            raise ValueError("invalid_suite")
        try:
            rows = json.loads(read_regular(work / ".results", 16384, "invalid_suite"))
            if (
                not isinstance(rows, list)
                or not 1 <= len(rows) <= 128
                or any(
                    not isinstance(row, list)
                    or len(row) != 2
                    or not isinstance(row[0], str)
                    or not re.fullmatch("[0-9a-f]{64}", row[0])
                    or type(row[1]) is not bool
                    for row in rows
                )
                or len({row[0] for row in rows}) != len(rows)
            ):
                raise ValueError
        except (ValueError, RecursionError):
            raise ValueError("invalid_suite") from None
        return rows


def replay(
    report: dict[str, Any],
    base_blobs: dict[str, str],
    reference_blobs: dict[str, str],
) -> None:
    """Called only after all allowed files match and the trusted test is unchanged."""
    runs = []
    for phase, blobs in (("baseline", base_blobs), ("reference", reference_blobs)):
        started = time.monotonic_ns()
        try:
            runs.append(_run_snapshot(blobs, report["test"]))
        except ValueError as exc:
            if str(exc) not in ("invalid_suite", "suite_timeout"):
                raise
            report.update(reason=str(exc), stopped_at=phase)
            return
        finally:
            report[phase + "_elapsed_ns"] = time.monotonic_ns() - started
    old, new = runs
    if [row[0] for row in old] != [row[0] for row in new]:
        report.update(reason="case_set_changed")
        return
    report.update(cases=[], resolved=[], introduced=[], remaining=[])
    for index, ((key, before), (_, after)) in enumerate(zip(old, new, strict=True), 1):
        report["cases"].append(
            {
                "id_sha256": key,
                "before": "passed" if before else "failure",
                "after": "passed" if after else "failure",
            }
        )
        if not before or not after:
            status = "resolved" if after else "introduced" if before else "remaining"
            report[status].append(index)
    if report["introduced"]:
        report.update(reason="regression")
    elif report["remaining"]:
        report.update(reason="unresolved")
    elif not report["resolved"]:
        report.update(reason="not_reproduced")
    else:
        report.update(reason="fix_reproduced", passed=True)
