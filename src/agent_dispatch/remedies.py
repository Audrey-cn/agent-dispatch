"""Local, operator-approved responses to specific journal evidence.

The catalog is part of the release. Nothing in a job, diagnostic pack or model
response can supply instructions, a target binding or a new permission.
"""

import argparse
import hashlib
import json
import sqlite3
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any
from uuid import uuid4

from . import acceptance
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular

if TYPE_CHECKING:
    from .queue import Queue

_SCHEMA = "agent-dispatch.remedies/v1"
_CATALOG = 1
_CLAIM_VERSION = 5
_RECHECK = ("check_failed", "digest_mismatch", "missing_artifact")


def setup_sql(db: sqlite3.Connection) -> None:
    """Called inside the queue migration transaction, including upgrades from v4."""
    db.execute(
        "CREATE TABLE IF NOT EXISTS remedy_patches("
        "patch_id TEXT PRIMARY KEY,attempt_id TEXT NOT NULL UNIQUE REFERENCES attempts,"
        "pool TEXT NOT NULL REFERENCES pools,binding TEXT NOT NULL,route TEXT NOT NULL,"
        "rule TEXT NOT NULL,revision INTEGER NOT NULL,preview_sha256 TEXT NOT NULL,"
        "applied_at REAL NOT NULL,until REAL NOT NULL,revoked_at REAL,"
        "CHECK(until>applied_at AND until<=applied_at+600))"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS remedy_binding "
        "ON remedy_patches(pool,binding,until) WHERE revoked_at IS NULL"
    )


def pause_until(
    db: sqlite3.Connection, pool: str, binding_hash: str | None, now: float
) -> float | None:
    """Observe only this binding's pauses. Pool and automatic gates remain separate."""
    if not binding_hash:
        return None
    row = db.execute(
        "SELECT max(until) FROM remedy_patches "
        "WHERE pool=? AND binding=? AND revoked_at IS NULL AND until>?",
        (pool, binding_hash, now),
    ).fetchone()
    return float(row[0]) if row[0] is not None else None


@dataclass(frozen=True)
class Rule:
    code: str
    kind: str
    seconds_from_failure: int
    recovery: str


_RULES = (
    Rule("auth_error", "api", 600, "确认 401/403 对应的凭据引用、账户、模型权限和服务地址。"),
    Rule("http_error", "api", 120, "核对 5xx 与服务状态，其他绑定仍须满足原授权和额度。"),
    Rule("spawn_failed", "cli", 300, "检查受信程序是否已安装、可启动，核对本机运行环境。"),
    Rule("permission_required", "cli", 300, "检查无头客户端的授权与任务范围，禁止自动放宽权限。"),
)


def catalog() -> dict[str, Any]:
    return {
        "schema": _SCHEMA,
        "revision": _CATALOG,
        "claim_version": _CLAIM_VERSION,
        "action": "pause_binding",
        "rules": [asdict(rule) for rule in _RULES],
        "offline_recheck": list(_RECHECK),
    }


def add_remedy_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("remedy", help="依据工单证据预览、短暂停用绑定，或离线复验修订稿")
    sub = cmd.add_subparsers(dest="remedy_action", required=True)
    guide = sub.add_parser("guide", help="按原工单证据给出恢复建议，可离线复验修订稿，不执行操作")
    guide.add_argument("task_id")
    guide.add_argument("--candidate", type=Path)
    sub.add_parser("list", help="显示随内核发布的纠错规则")
    sub.add_parser("preview", help="按实际失败原因匹配规则，不应用").add_argument("task_id")
    apply = sub.add_parser("apply", help="确认预览摘要，仅暂停原绑定，不重放")
    apply.add_argument("task_id")
    apply.add_argument("--if-preview", required=True, metavar="SHA256")
    undo = sub.add_parser("rollback", help="按补丁 ID 提前撤销单次暂停，保留其他限制")
    undo.add_argument("patch_id")
    history = sub.add_parser("history", help="显示本库内的纠错记录，不含原文")
    history.add_argument("--limit", type=int, default=25)
    history.add_argument("--active", action="store_true")
    check = sub.add_parser("recheck", help="按原合同离线复验本地 UTF-8 修订稿，不改动工单")
    check.add_argument("task_id")
    check.add_argument("--candidate", type=Path, required=True)


def remedy_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "remedy":
        return None
    from .queue import Queue

    action = args.remedy_action
    if action == "list":
        return catalog(), True
    if not args.db.is_file():
        raise ValueError("queue_required")
    if action == "guide":
        return guide_task(args.db, args.task_id, args.candidate)
    queue = Queue(args.db)
    if action == "preview":
        return preview(queue, args.task_id), True
    if action == "apply":
        return apply_patch(queue, args.task_id, args.if_preview), True
    if action == "rollback":
        return rollback(queue, args.patch_id), True
    if action == "history":
        return history(queue, limit=args.limit, active=args.active), True
    if action == "recheck":
        result = recheck(queue, args.task_id, args.candidate)
        return result, result["verification"]["passed"]
    raise ValueError("unknown_remedy")


def _evidence(db: sqlite3.Connection, task: str) -> dict[str, Any]:
    # The last *attempt* and the final *job event* must agree. A later cancellation,
    # reconciliation, manual rejection or exhausted retry is not the original failure.
    row: sqlite3.Row | None = db.execute(
        """
        SELECT j.task_id,j.state,j.spec,j.decision,e.reason AS final_reason,
               a.attempt_id,a.state AS attempt_state,a.claim_version,a.reason,
               a.observation,a.pool,a.settled_at
        FROM jobs j JOIN events e ON e.seq=(SELECT max(seq) FROM events WHERE task_id=j.task_id)
        LEFT JOIN attempts a ON a.rowid=(SELECT max(rowid) FROM attempts WHERE task_id=j.task_id)
        WHERE j.task_id=?
        """,
        (task,),
    ).fetchone()
    if row is None:
        raise ValueError("unknown_task")
    data = dict(row)
    for key in ("spec", "decision", "observation"):
        data[key] = json.loads(data[key] or "{}")
    return data


def _eligible(row: dict[str, Any]) -> bool:
    if (
        row["state"] != "failed"
        or row["attempt_state"] != "failed"
        or not row["pool"]
        or row["settled_at"] is None
        or row["reason"] != row["final_reason"]
        or not row["observation"]
        or row["decision"].get("probe")
    ):
        return False
    spec = row["spec"]
    obs = row["observation"]
    return bool(
        row["pool"] == spec["pool"]
        and spec.get("binding_hash")
        and obs.get("tool_receipt") is None
        and not (
            obs.get("model")
            and spec.get("requested_model")
            and obs["model"] != spec["requested_model"]
        )
    )


def _match(row: dict[str, Any]) -> Rule | None:
    if row["claim_version"] != _CLAIM_VERSION:
        return None
    kind = row["spec"]["kind"]
    obs = row["observation"]
    if obs.get("error") != row["reason"] or obs.get("reported_success") is True:
        return None
    if kind == "api":
        status = obs.get("http_status")
        if type(status) is not int:
            return None
        if row["reason"] == "auth_error" and status not in (401, 403):
            return None
        if row["reason"] == "http_error" and not 500 <= status <= 599:
            return None
    return next((r for r in _RULES if r.code == row["reason"] and r.kind == kind), None)


def _impact(db: sqlite3.Connection, pool: str, binding: str) -> list[sqlite3.Row]:
    # Cap work in the writer transaction even for a queue with years of history.
    # Include probes as availability signals, never as the cause of a manual pause.
    return db.execute(
        """
        WITH recent AS (
            SELECT task_id,max(seq) AS seq
            FROM (SELECT task_id,seq FROM events ORDER BY seq DESC LIMIT 64)
            GROUP BY task_id
        )
        SELECT recent.task_id,recent.seq,j.state FROM recent JOIN jobs j USING(task_id)
        WHERE json_extract(j.spec,'$.pool')=?
          AND CASE WHEN json_extract(j.decision,'$.probe')=1
              THEN json_extract(j.decision,'$.registered_sha256')
              ELSE json_extract(j.spec,'$.binding_hash') END=?
        ORDER BY recent.seq DESC
        """,
        (pool, binding),
    ).fetchall()


def _can_recheck(row: dict[str, Any]) -> bool:
    spec = row["spec"]
    return bool(
        row["reason"] in _RECHECK
        and (spec.get("acceptance") or spec.get("expected_sha256"))
        and row["observation"].get("error") is None
    )


def _preview(db: sqlite3.Connection, task: str, now: float) -> dict[str, Any]:
    row = _evidence(db, task)
    base: dict[str, Any] = {
        "schema": _SCHEMA,
        "revision": _CATALOG,
        "task_id": task,
        "state": row["state"],
        "applicable": False,
        "recheck_available": False,
    }
    if not _eligible(row):
        if row["state"] == "uncertain":
            return dict(
                base, reason="reconcile_first", recovery="先核对外部效果与进程状态，禁止重放。"
            )
        return dict(base, reason="ineligible_evidence")
    if _can_recheck(row):
        return dict(base, reason=row["reason"], recheck_available=True, action="recheck")
    rule = _match(row)
    if rule is None:
        return dict(base, reason="no_matching_rule")
    spec = row["spec"]
    binding = spec["binding_hash"]
    pool = row["pool"]
    until = row["settled_at"] + rule.seconds_from_failure
    base.update(
        action="pause_binding",
        rule=asdict(rule),
        attempt_id=row["attempt_id"],
        claim_version=row["claim_version"],
        route=spec["route"],
        pool=pool,
        binding_sha256=binding,
        until=until,
    )
    if rule.kind == "api":
        base["http_status"] = row["observation"]["http_status"]
    if not row["settled_at"] <= now < until:
        return dict(base, reason="outside_remedy_window")
    if db.execute(
        "SELECT 1 FROM remedy_patches WHERE attempt_id=?", (row["attempt_id"],)
    ).fetchone():
        return dict(base, reason="attempt_already_used")
    if pause_until(db, pool, binding, now) is not None:
        return dict(base, reason="already_paused")
    impact = _impact(db, pool, binding)
    # Newer definitive evidence supersedes a stale incident. Running siblings can
    # finish normally, but their changed state also invalidates an old preview.
    latest = next(
        (
            r["task_id"]
            for r in impact
            if r["state"] in ("accepted", "failed", "review", "uncertain")
        ),
        None,
    )
    if latest != task:
        return dict(base, reason="superseded_or_outside_sample")
    base.update(
        applicable=True,
        recent_tasks_by_state={
            state: sum(r["state"] == state for r in impact)
            for state in sorted({r["state"] for r in impact})
        },
        event_lookback=64,
    )
    pin = {"preview": base, "events": [r["seq"] for r in impact]}
    return dict(base, preview_sha256=hashlib.sha256(encode_json(pin)).hexdigest())


def preview(queue: "Queue", task: str) -> dict[str, Any]:
    with queue._connect() as db:
        return _preview(db, task, time.time())


def apply_patch(queue: "Queue", task: str, expected: str) -> dict[str, Any]:
    """Consume one incident under the same write lock used for claims."""
    with queue._connect(write=True) as db:
        now = time.time()
        current = _preview(db, task, now)
        if not current["applicable"] or expected != current["preview_sha256"]:
            raise ValueError("remedy_preview_stale")
        patch_id = uuid4().hex
        db.execute(
            "INSERT INTO remedy_patches("
            "patch_id,attempt_id,pool,binding,route,rule,revision,preview_sha256,applied_at,until"
            ") VALUES (?,?,?,?,?,?,?,?,?,?)",
            (
                patch_id,
                current["attempt_id"],
                current["pool"],
                current["binding_sha256"],
                current["route"],
                current["rule"]["code"],
                _CATALOG,
                expected,
                now,
                current["until"],
            ),
        )
        return {
            "patch_id": patch_id,
            "applied": True,
            "task_id": task,
            "preview_sha256": expected,
            "until": current["until"],
        }


def rollback(queue: "Queue", patch_id: str) -> dict[str, Any]:
    with queue._connect(write=True) as db:
        now = time.time()
        result = db.execute(
            "UPDATE remedy_patches SET revoked_at=? WHERE patch_id=? AND revoked_at IS NULL AND until>?",
            (now, patch_id, now),
        )
        if result.rowcount != 1:
            raise ValueError("remedy_not_active")
        return {"patch_id": patch_id, "revoked": True, "revoked_at": now}


def history(queue: "Queue", *, limit: int = 25, active: bool = False) -> dict[str, Any]:
    if type(limit) is not int or not 1 <= limit <= 200:
        raise ValueError("invalid_limit")
    with queue._connect() as db:
        now = time.time()
        rows = db.execute(
            """
            SELECT p.*,a.task_id,
              CASE WHEN revoked_at IS NOT NULL THEN 'revoked'
                   WHEN until<=? THEN 'expired' ELSE 'active' END AS status
            FROM remedy_patches p JOIN attempts a USING(attempt_id)
            WHERE NOT ? OR (revoked_at IS NULL AND until>?)
            ORDER BY p.rowid DESC LIMIT ?
            """,
            (now, active, now, limit),
        )
        return {"schema": _SCHEMA, "patches": [dict(row) for row in rows]}


def recheck(queue: "Queue", task: str, candidate: Path) -> dict[str, Any]:
    """Test a proposed correction offline, without replacing the actual delivery."""
    with queue._connect() as db:
        row = _evidence(db, task)
    if not _eligible(row) or not _can_recheck(row):
        raise ValueError("recheck_unavailable")
    spec = row["spec"]
    raw = read_regular(candidate, MAX_BRIEF_BYTES, "invalid_candidate")
    try:
        body = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("invalid_candidate") from None
    if not body.strip() or "\0" in body:
        raise ValueError("invalid_candidate")
    checksum = hashlib.sha256(raw).hexdigest()
    if spec.get("acceptance"):
        result = acceptance.verify(spec["acceptance"], body)
    else:
        result = {"passed": checksum == spec["expected_sha256"], "complete": True}
    return {
        "task_id": task,
        "attempt_id": row["attempt_id"],
        "state": row["state"],
        "offline_only": True,
        "candidate_sha256": checksum,
        "verification": result,
        "review_required": not result["complete"],
    }


def guide_task(path: Path, task: str, candidate: Path | None = None) -> tuple[dict[str, Any], bool]:
    """One read snapshot. A preview grants no authority to apply or resubmit."""
    from .feedback import FeedbackQueue
    from .receipt import receipt
    from .recovery import guidance

    queue = FeedbackQueue(path)
    with queue._connect() as db:
        if db.execute("PRAGMA user_version").fetchone()[0] != 5:
            raise ValueError("unsupported_db_version")
        record = queue._inspect(db, task)
        result = receipt(record)
        plan = _preview(db, task, time.time())
    answer = dict(
        schema="agent-dispatch.recovery/v1",
        task_id=task,
        state=record["state"],
        reason=result["reason"],
        revision=result["revision"],
        attempts=result["attempts"],
        total_tokens=result["total_tokens"],
        offline_only=True,
        **guidance(record),
    )
    if plan["applicable"]:
        answer["pause_preview"] = plan
    if plan["recheck_available"]:
        answer.update(
            action="offline_recheck",
            hint="用 --candidate 在本机复验修订稿。检查不会替换原交付或修改工单状态。",
        )
    if candidate is not None:
        if not plan["recheck_available"]:
            raise ValueError("recheck_unavailable")
        # Only a definitively failed, terminal job can be rechecked.
        check = recheck(queue, task, candidate)
        if check["attempt_id"] != record["attempts"][-1]["attempt_id"]:
            raise ValueError("remedy_preview_stale")
        answer["candidate"] = check
        return answer, bool(check["verification"]["passed"])
    return answer, True
