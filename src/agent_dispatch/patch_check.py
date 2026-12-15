"""Check a bounded unified diff against committed blobs without checking out or running it."""

import os
import re
import shutil
import subprocess
import sys
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from . import acceptance
from .environment import private_env
from .http_api import _decode_json
from .patch_behavior import behavior_plan, replay
from .private_files import encode_json
from .queue import Queue, digest

_LIMIT = 256 * 1024
_HUNK = re.compile(
    r"@@ -([0-9]{1,7})(?:,([0-9]{1,7}))? \+([0-9]{1,7})(?:,([0-9]{1,7}))? @@(?: .*)?"
)
_PROTECTED = {
    "conftest.py",
    "pyproject.toml",
    "tox.ini",
    "setup.cfg",
    "noxfile.py",
    "setup.py",
    "pytest.ini",
    "makefile",
}


def _policy(
    paths: list[str],
    expected: dict[str, str],
    contracts: dict[str, Path],
    *,
    pinned_files: bool = False,
) -> None:
    if (
        not 1 <= len(paths) <= 16
        or len({name.lower() for name in paths}) != len(paths)
        or not (expected.keys() | contracts.keys()) <= set(paths)
        or any(not re.fullmatch("[0-9a-f]{64}", value) for value in expected.values())
        or any(not name.endswith(".json") for name in contracts)
    ):
        raise ValueError("invalid_patch_policy")
    for name in paths:
        if len(name) > 240 or (
            not pinned_files and not name.endswith((".py", ".json")) and name not in expected
        ):
            raise ValueError("invalid_patch_policy")
        for part in name.lower().split("/"):
            if (
                not re.fullmatch("[a-z0-9_][a-z0-9_.-]{0,119}", part)
                or part.endswith(".")
                or part in _PROTECTED
                or re.search(r"(^|[_.-])(tests?|specs?|fixtures?)([_.-]|$)", part)
                or re.fullmatch(r"(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?", part)
            ):
                raise ValueError("invalid_patch_policy")


def _git(repo: Path, env: dict[str, str], *args: str, patch: bytes | None = None) -> bytes:
    git = shutil.which("git")
    if git is None:
        raise ValueError("git_required")
    try:
        proc = subprocess.run(  # noqa: S603
            [
                str(Path(git).absolute()),
                "--literal-pathspecs",
                "-c",
                "protocol.allow=never",
                "-c",
                "core.fsmonitor=false",
                *args,
            ],
            input=patch or b"",
            cwd=repo,
            env=env,
            timeout=5,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("patch_checker_unavailable") from None
    if proc.returncode:
        raise ValueError("patch_not_applicable" if patch is not None else "invalid_patch_base")
    return proc.stdout


def _baseline(
    repo: Path,
    base: str,
    paths: list[str],
    env: dict[str, str],
    *,
    modes: dict[str, str] | None = None,
) -> dict[str, str]:
    # Use raw blobs. Checkout filters, local edits, hooks and links are not part of the snapshot.
    if not (repo / ".git").exists() or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", base):
        raise ValueError("invalid_patch_base")
    if _git(repo, env, "rev-parse", "--verify", base + "^{commit}").strip() != base.encode():
        raise ValueError("invalid_patch_base")
    tree = _git(repo, env, "ls-tree", "-lz", "--full-tree", base, "--", *paths)
    files = {}
    for entry in tree.rstrip(b"\0").split(b"\0"):
        fields, _, raw_name = entry.partition(b"\t")
        tokens = fields.split()
        if len(tokens) != 4 or tokens[0] not in (b"100644", b"100755") or tokens[1] != b"blob":
            raise ValueError("invalid_patch_base")
        name = os.fsdecode(raw_name)
        if modes is not None:
            modes[name] = tokens[0].decode("ascii")
        if name not in paths or name in files or not tokens[3].isdigit() or int(tokens[3]) > _LIMIT:
            raise ValueError("invalid_patch_base")
        body = _git(repo, env, "cat-file", "blob", tokens[2].decode("ascii"))
        if (
            len(body) != int(tokens[3])
            or b"\0" in body
            or b"\r" in body
            or (body and not body.endswith(b"\n"))
        ):
            raise ValueError("invalid_patch_base")
        try:
            files[name] = body.decode()
        except UnicodeError:
            raise ValueError("invalid_patch_base") from None
    if files.keys() != set(paths):
        raise ValueError("invalid_patch_base")
    return files


def _take(lines: deque[str]) -> str:
    if not lines:
        raise ValueError("invalid_patch")
    return lines.popleft()


@dataclass(frozen=True)
class _Change:
    text: str = field(repr=False)
    added: int = 0
    removed: int = 0
    hunks: int = 0


def _edit(lines: deque[str], source: str) -> _Change:
    # Reconstruct the result at the *declared* positions. Do not search for a
    # matching block elsewhere in the file if the source or line numbers drifted.
    old = source.split("\n")[:-1]
    cursor = 0
    added = removed = hunks = 0
    out: list[str] = []
    while lines and lines[0].startswith("@@"):
        match = _HUNK.fullmatch(_take(lines))
        if not match:
            raise ValueError("invalid_patch")
        hunks += 1
        start, count, target, size = (int(k) if k is not None else 1 for k in match.groups())
        first = start - int(count > 0)
        if not cursor <= first <= len(old) or target - int(size > 0) != len(out) + first - cursor:
            raise ValueError("patch_not_applicable")
        out.extend(old[cursor:first])
        cursor = first
        if count == size == 0:
            raise ValueError("invalid_patch")
        while count or size:
            line = _take(lines)
            if not line or line[0] not in " +-":
                raise ValueError("invalid_patch")
            added += line[0] == "+"
            removed += line[0] == "-"
            if line[0] != "+":
                if not count or cursor >= len(old) or old[cursor] != line[1:]:
                    raise ValueError("patch_not_applicable")
                cursor += 1
                count -= 1
            if line[0] != "-":
                if not size:
                    raise ValueError("invalid_patch")
                out.append(line[1:])
                size -= 1
    out.extend(old[cursor:])
    value = "\n".join(out) + "\n"
    if not value.strip() or value == source or len(value.encode()) > _LIMIT:
        raise ValueError("invalid_patch")
    return _Change(value, added, removed, hunks)


def _apply(
    patch: str,
    originals: dict[str, str],
    *,
    modes: dict[str, str] | None = None,
) -> dict[str, _Change]:
    if len(patch.encode()) > 65536 or "\x00" in patch or "\r" in patch or not patch.endswith("\n"):
        raise ValueError("invalid_patch")
    lines = deque(patch[:-1].split("\n"))
    changes = {}
    while lines:
        prelude = None
        mode = None
        if lines[0].startswith("diff --git "):
            prelude = _take(lines)
            index = re.fullmatch(
                r"index [0-9a-f]{4,64}\.\.[0-9a-f]{4,64}(?: (100(?:644|755)))?",
                lines[0] if lines else "",
            )
            if index:
                mode = index[1]
                lines.popleft()
        old, new = _take(lines), _take(lines)
        path = old.removeprefix("--- a/")
        if (
            not old.startswith("--- a/")
            or path not in originals
            or path in changes
            or new != "+++ b/" + path
            or (prelude is not None and prelude != f"diff --git a/{path} b/{path}")
            or (mode and modes is not None and mode != modes[path])
        ):
            raise ValueError("patch_scope")
        if not lines or not lines[0].startswith("@@"):
            raise ValueError("invalid_patch")
        changes[path] = _edit(lines, originals[path])
    return changes


# Fixed parser, private cwd, no site packages. No import of the submitted file,
# code object generation or execution. Isolate CPython parser depth failures.
_AST_CHECK = """import ast, sys
try:
    ast.parse(sys.stdin.buffer.read().decode('utf-8'))
except (SyntaxError, ValueError, RecursionError):
    sys.exit(2)
"""


def _checks(
    name: str,
    source: str,
    env: dict[str, str],
    root: Path,
    expected: str | None,
    contract: str | None,
) -> dict[str, bool]:
    checks = {}
    if name.endswith(".py"):
        try:
            proc = subprocess.run(  # noqa: S603
                [sys.executable, "-I", "-S", "-B", "-c", _AST_CHECK],
                input=source.encode(),
                cwd=root,
                env=env,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=3,
            )
        except (OSError, subprocess.TimeoutExpired):
            raise ValueError("patch_checker_unavailable") from None
        if proc.returncode not in (0, 2):
            raise ValueError("patch_checker_unavailable")
        checks["python_ast"] = proc.returncode == 0
    if name.endswith(".json"):
        try:
            encode_json(_decode_json(source.encode()))
            checks["json"] = True
        except (ValueError, RecursionError, OverflowError):
            checks["json"] = False
        if contract:
            result = acceptance.verify(contract, source)
            failed = {item.get("check") for item in result["failed"]}
            for index in range(1, result["checks"] + 1):
                checks[f"json:{index}"] = None not in failed and index not in failed
    if expected is not None:
        checks["sha256"] = digest(source) == expected
    return checks


def _check_env(root: Path) -> dict[str, str]:
    env = private_env(root)
    env.update(
        GIT_CONFIG_GLOBAL=os.devnull,
        GIT_CONFIG_NOSYSTEM="1",
        GIT_NO_REPLACE_OBJECTS="1",
        GIT_NO_LAZY_FETCH="1",
        GIT_OPTIONAL_LOCKS="0",
        GIT_TERMINAL_PROMPT="0",
        GIT_CEILING_DIRECTORIES=str(root),
    )
    if os.name == "nt":
        env["SystemRoot"] = os.environ["SystemRoot"]  # noqa: SIM112
        env["TEMP"] = env["TMP"] = env["TMPDIR"]
    return env


def _copy(root: Path, originals: dict[str, str]) -> Path:
    copy = root / "copy"
    copy.mkdir(mode=0o700)
    for path, text in originals.items():
        item = copy / path
        item.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with item.open("xb") as stream:
            stream.write(text.encode())
    return copy


def check_patch(
    queue: Queue,
    task_id: str,
    repo: Path,
    base: str,
    allowed: list[str],
    *,
    expected: dict[str, str] | None = None,
    contracts: dict[str, Path] | None = None,
    reference: str | None = None,
    trusted_test: str | None = None,
) -> dict[str, Any]:
    """Report evidence only. Never change task state, approve a patch or merge it."""
    expected, contracts = expected or {}, contracts or {}
    _policy(allowed, expected, contracts)
    record = queue.inspect(task_id, show_artifact=True)
    if record["state"] != "review":
        raise ValueError("not_in_review")
    patch = record["artifact"]
    if not isinstance(patch, str) or digest(patch) != record["artifact_sha256"]:
        raise ValueError("digest_mismatch")
    rules = {name: acceptance.read_contract(path) for name, path in contracts.items()}
    report: dict[str, Any] = {
        "schema": "agent-dispatch.patch-check/v1",
        "task_id": task_id,
        "state": "review",
        "artifact_sha256": record["artifact_sha256"],
        "base": base,
        "code_executed": False,
        "static_passed": False,
        "files": [],
        "introduced": [],
        "remaining": [],
        "resolved": [],
    }
    if reference is not None or trusted_test is not None:
        report["behavior"] = behavior_plan(base, reference, trusted_test)
        report["candidate_executed"] = False
    with TemporaryDirectory(prefix="dispatch-check-") as directory:
        root = Path(directory).resolve()
        env = _check_env(root)
        originals = _baseline(repo, base, allowed, env)
        copy = _copy(root, originals)
        try:
            changed = _apply(patch, originals)
            _git(copy, env, "apply", "--check", "--whitespace=nowarn", "-", patch=patch.encode())
        except ValueError as error:
            if str(error) not in ("invalid_patch", "patch_scope", "patch_not_applicable"):
                raise
            return {**report, "reason": str(error)}
        for name, before in sorted(originals.items()):
            change = changed.get(name, _Change(before))
            after = change.text
            rule = rules.get(name)
            old = _checks(name, before, env, root, expected.get(name), rule)
            new = (
                _checks(name, after, env, root, expected.get(name), rule)
                if name in changed
                else old
            )
            report["files"].append(
                {
                    "path": name,
                    "changed": name in changed,
                    "hunks": change.hunks,
                    "added": change.added,
                    "removed": change.removed,
                    "before_sha256": digest(before),
                    "after_sha256": digest(after),
                    "checks": list(new),
                    "checks_sha256": digest(rule) if rule else None,
                }
            )
            for check, passed in new.items():
                if passed and old[check]:
                    continue
                status = "resolved" if passed else "introduced" if old[check] else "remaining"
                report[status].append({"path": name, "check": check})
        passed = not (report["introduced"] or report["remaining"])
        report.update(static_passed=passed, reason="checks_passed" if passed else "checks_failed")
        if not passed or not reference or not trusted_test:
            return report
        # Test bytes come from the pinned baseline. Do not fetch, load or execute
        # files from the operator's working tree or the candidate directory.
        test_blob = _baseline(repo, base, [trusted_test], env)
        reference_blobs = _baseline(repo, reference, [*allowed, trusted_test], env)
        behavior = report["behavior"]
        behavior.update(
            test_sha256=digest(test_blob[trusted_test]),
            tests_unchanged=test_blob[trusted_test] == reference_blobs[trusted_test],
            source_matches_reference=all(
                reference_blobs[name] == changed.get(name, _Change(text)).text
                for name, text in originals.items()
            ),
        )
        if not behavior["tests_unchanged"]:
            behavior.update(reason="test_changed")
        elif not behavior["source_matches_reference"]:
            behavior.update(reason="reference_mismatch")
        else:
            report["code_executed"] = True
            replay(behavior, {**originals, **test_blob}, reference_blobs)
        report["reason"] = behavior["reason"]
    return report
