"""Replay a bounded patch against a pinned independent target. Never run the target."""

import hashlib
import re
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

from .http_api import _decode_json
from .patch_check import _LIMIT, _apply, _baseline, _check_env, _copy, _git, _policy
from .private_files import encode_json, read_regular
from .queue import Queue, digest

Json = dict[str, Any]
# Parse UTF-8 only. Reject alternate source encodings, exotic controls, pathological
# trees, and changes to comments (including lint/type directives). No source import.
_SHAPE = r"""import ast, hashlib, io, json, re, sys, tokenize, unicodedata
try:
    raw = sys.stdin.buffer.read()
    src = raw.decode('utf-8')
    if any(unicodedata.category(c) in ('Cf','Cc') and c not in '\t\n' for c in src):
        sys.exit(2)
    for line in src.split('\n', 2)[:2]:
        cookie = re.match(r'^[ \t]*#.*?coding[:=][ \t]*([-\w.]+)', line)
        if cookie and cookie[1].lower() not in ('utf-8', 'utf8'):
            sys.exit(2)
    if tokenize.detect_encoding(io.BytesIO(raw).readline)[0] != 'utf-8':
        sys.exit(2)
    tokens = tokenize.generate_tokens(io.StringIO(src).readline)
    comments = [(t.start[0], t.string) for t in tokens if t.type == tokenize.COMMENT]
    tree = ast.parse(src, type_comments=True)
    stack = [(tree, 1)]
    size = 0
    while stack:
        node, depth = stack.pop()
        size += 1
        if depth > 80 or size > 16000:
            sys.exit(2)
        stack.extend((child, depth + 1) for child in ast.iter_child_nodes(node))
    data = json.dumps([ast.dump(tree, include_attributes=False), comments], ensure_ascii=True)
    sys.stdout.write(hashlib.sha256(data.encode('ascii')).hexdigest())
except (SyntaxError, ValueError, RecursionError, UnicodeError, tokenize.TokenError):
    sys.exit(2)
"""


def _hash(value: object) -> str:
    return hashlib.sha256(encode_json(value)).hexdigest()


def _shape(source: str, root: Path, env: dict[str, str]) -> str | None:
    try:
        proc = subprocess.run(  # noqa: S603
            [sys.executable, "-I", "-B", "-S", "-c", _SHAPE],
            cwd=root,
            env=env,
            input=source.encode(),
            timeout=3,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        )
    except (OSError, subprocess.TimeoutExpired):
        raise ValueError("patch_checker_unavailable") from None
    if proc.returncode == 2:
        return None
    if proc.returncode or not re.fullmatch(b"[a-f0-9]{64}", proc.stdout):
        raise ValueError("patch_checker_unavailable")
    return proc.stdout.decode("ascii")


def _prepare(
    root: Path,
    env: dict[str, str],
    repo: Path,
    base: str,
    reference: str,
    allowed: list[str],
    mode: str,
) -> tuple[Json, dict[str, str], dict[str, str]]:
    if (
        mode not in ("bytes", "python-ast")
        or reference == base
        or (mode == "python-ast" and not all(name.endswith(".py") for name in allowed))
    ):
        raise ValueError("invalid_patch_plan")
    _policy(allowed, {}, {}, pinned_files=True)
    modes: dict[str, str] = {}
    target_modes: dict[str, str] = {}
    originals = _baseline(repo, base, allowed, env, modes=modes)
    target = _baseline(repo, reference, allowed, env, modes=target_modes)
    if modes != target_modes:
        raise ValueError("patch_mode_changed")
    files = []
    for name in sorted(allowed):
        prior, goal = originals[name], target[name]
        changed = prior != goal
        goal_shape = None
        if name.endswith(".py"):
            goal_shape = _shape(goal, root, env)
            if not goal_shape:
                raise ValueError("invalid_patch_reference")
            if mode == "python-ast" and changed:
                original_shape = _shape(prior, root, env)
                if original_shape is None or original_shape == goal_shape:
                    raise ValueError("indistinct_ast_target")
        if name.endswith(".json"):
            try:
                encode_json(_decode_json(goal.encode()))
            except (ValueError, RecursionError, OverflowError):
                raise ValueError("invalid_patch_reference") from None
        files.append(
            dict(
                path=name,
                mode=modes[name],
                changed=changed,
                before_sha256=digest(prior),
                target_sha256=digest(goal),
                target_ast_sha256=goal_shape,
            )
        )
    if not any(f["changed"] for f in files):
        raise ValueError("empty_patch_target")
    plan = dict(
        schema="agent-dispatch.patch-plan/v1",
        base=base,
        reference=reference,
        mode=mode,
        files=files,
        checker_sha256=digest(_SHAPE),
        python=".".join(map(str, sys.version_info[:3])),
    )
    return dict(plan, plan_sha256=_hash(plan)), originals, modes


def patch_plan(
    repo: Path, base: str, reference: str, allowed: list[str], *, mode: str = "bytes"
) -> Json:
    """Fix the target and toolchain before assigning a case to any arm."""
    with TemporaryDirectory(prefix="dispatch-plan-") as directory:
        root = Path(directory).resolve()
        return _prepare(root, _check_env(root), repo, base, reference, allowed, mode)[0]


def _from_job(queue: Queue, task: str, brief: str) -> tuple[bytes, Json]:
    with queue.read() as db:
        row = queue._inspect(db, task, show_artifact=True)
        effect = db.execute("SELECT effect_key FROM batch_nodes WHERE task=?", (task,)).fetchone()
        spec = db.execute("SELECT spec FROM jobs WHERE task_id=?", (task,)).fetchone()[0]
    if row["brief_sha256"] != brief:
        raise ValueError("patch_brief_mismatch")
    if (
        row["state"] not in ("review", "accepted")
        or not row["attempts"]
        or row["kind"] not in ("api", "cli")
        or row.get("decision", {}).get("probe")
        or (effect and effect[0] is not None)
    ):
        raise ValueError("invalid_patch_job")
    last = row["attempts"][-1]
    ob = last.get("observation") or {}
    body = row["artifact"]
    if not isinstance(ob, dict):
        raise ValueError("patch_evidence_mismatch")
    status = ob.get("http_status")
    code = ob.get("exit_code")
    if (
        last["state"] != row["state"]
        or last["settled_at"] is None
        or not row["events"]
        or row["events"][-1]["state"] != last["state"]
        or row["events"][-1]["reason"] != last["reason"]
        or not isinstance(body, str)
        or digest(body) != row["artifact_sha256"]
        or ob.get("artifact_sha256") != row["artifact_sha256"]
        or ob.get("error") is not None
        or ob.get("tool_receipt") is not None
        or ob.get("reported_success") is False
        or (code is not None and (type(code) is not int or code != 0))
        or (status is not None and (type(status) is not int or not 200 <= status < 300))
        or (row["requested_model"] and ob.get("model") not in (None, row["requested_model"]))
        or last["reason"]
        not in (
            ("independent_review_required",)
            if row["state"] == "review"
            else ("approved", "verified")
        )
    ):
        raise ValueError("patch_evidence_mismatch")
    return body.encode(), dict(
        task_id=task,
        brief_sha256=brief,
        spec_sha256=digest(spec),
        journal_sha256=_hash([row.get("decision"), row["events"], row["attempts"]]),
        attempt_id=last["attempt_id"],
        state=row["state"],
        attempts=len(row["attempts"]),
    )


def _verify(
    raw: bytes,
    plan: Json,
    originals: dict[str, str],
    modes: dict[str, str],
    root: Path,
    env: dict[str, str],
) -> Json:
    try:
        diff = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("invalid_patch") from None
    changes = _apply(diff, originals, modes=modes)
    if changes.keys() != {f["path"] for f in plan["files"] if f["changed"]}:
        raise ValueError("patch_change_set_mismatch")
    copy = _copy(root, originals)
    _git(copy, env, "apply", "--no-index", "--whitespace=nowarn", "-", patch=raw)
    files = []
    for entry in plan["files"]:
        name = entry["path"]
        source = changes[name].text if name in changes else originals[name]
        if read_regular(copy / name, _LIMIT, "invalid_patch") != source.encode():
            raise ValueError("patch_reconstruction_mismatch")
        exact = digest(source) == entry["target_sha256"]
        passed = exact
        if plan["mode"] == "python-ast" and not exact:
            passed = _shape(source, root, env) == entry["target_ast_sha256"]
        files.append(dict(path=name, after_sha256=digest(source), byte_match=exact, passed=passed))
    ok = all(item["passed"] for item in files)
    return dict(passed=ok, reason="target_matched" if ok else "target_mismatch", files=files)


def verify_patch(
    repo: Path,
    base: str,
    reference: str,
    allowed: list[str],
    *,
    mode: str = "bytes",
    plan_sha256: str,
    patch: bytes | None = None,
    queue: Queue | None = None,
    task_id: str | None = None,
    brief_sha256: str | None = None,
    expected_evidence: str | None = None,
) -> Json:
    """Recompute a decision from actual bytes, never from the supplied verdict."""
    with TemporaryDirectory(prefix="dispatch-verify-") as directory:
        root = Path(directory).resolve()
        env = _check_env(root)
        plan, originals, modes = _prepare(root, env, repo, base, reference, allowed, mode)
        if plan["plan_sha256"] != plan_sha256:
            raise ValueError("stale_patch_plan")
        source = None
        if patch is None:
            if queue is None or not task_id or not brief_sha256:
                raise ValueError("patch_job_required")
            patch, source = _from_job(queue, task_id, brief_sha256)
        elif type(patch) is not bytes or any(v is not None for v in (queue, task_id, brief_sha256)):
            raise ValueError("invalid_patch_source")
        if len(patch) > 65536:
            raise ValueError("invalid_patch_size")
        result: Json = dict(
            schema="agent-dispatch.patch-verify/v1",
            plan_sha256=plan_sha256,
            artifact_sha256=hashlib.sha256(patch).hexdigest(),
            job=source,
            candidate_executed=False,
            behavior_verified=False,
            mode=mode,
        )
        try:
            result.update(_verify(patch, plan, originals, modes, root, env))
        except ValueError as exc:
            if str(exc) not in (
                "invalid_patch",
                "patch_scope",
                "patch_not_applicable",
                "patch_change_set_mismatch",
                "patch_reconstruction_mismatch",
            ):
                raise
            result.update(passed=False, reason=str(exc), files=[])
        result["evidence_sha256"] = _hash(result)
        if expected_evidence is not None and expected_evidence != result["evidence_sha256"]:
            raise ValueError("stale_patch_evidence")
        return result
