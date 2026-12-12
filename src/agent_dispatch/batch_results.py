"""Read one page of independently verified results from a single approved batch snapshot."""

import argparse
import sqlite3
from pathlib import Path
from typing import Any

from .batch import _load, _project_key, _registered_plan
from .feedback import FeedbackQueue
from .private_files import encode_json
from .project import Project, load_project
from .queue import Queue, digest
from .routing import identifier

DEFAULT_BYTES = 16 * 1024
MAX_BYTES = 512 * 1024
_UNACCEPTED = {"pending", "running", "cancelling", "review", "failed", "cancelled", "uncertain"}


def _item(db: sqlite3.Connection, batch: str, name: str) -> dict[str, Any]:
    row = db.execute(
        "SELECT n.task,n.effect_key,j.state FROM batch_nodes n JOIN jobs j ON j.task_id=n.task "
        "WHERE n.batch=? AND n.name=?",
        (batch, name),
    ).fetchone()
    if not row or (row["state"] != "accepted" and row["state"] not in _UNACCEPTED):
        raise ValueError("invalid_result_state")
    if row["state"] != "accepted":
        return dict(id=name, state=row["state"], omitted="not_accepted")
    # Never select pending or review text. Recheck the final attempt, not a past success.
    result = db.execute(
        """SELECT j.artifact,j.artifact_sha256,a.state,a.reason,
                  json_extract(a.observation,'$.artifact_sha256') AS observed,p.applied
           FROM jobs j JOIN attempts a ON j.task_id=a.task_id
           LEFT JOIN batch_proofs p ON p.task=j.task_id AND p.attempt=a.attempt_id
           WHERE j.task_id=? ORDER BY a.rowid DESC LIMIT 1""",
        (row["task"],),
    ).fetchone()
    if (
        not result
        or result["state"] != "accepted"
        or result["reason"] not in ("verified", "approved")
        or not isinstance(result["artifact"], str)
        or digest(result["artifact"]) != result["artifact_sha256"]
        or result["observed"] != result["artifact_sha256"]
        or (row["effect_key"] and result["applied"] != 1)
    ):
        raise ValueError("invalid_result_digest")
    return dict(
        id=name,
        state="accepted",
        sha256=result["artifact_sha256"],
        untrusted_artifact=result["artifact"],
    )


def batch_results(
    project: Project,
    q: Queue,
    path: Path,
    approved: str,
    *,
    node_ids: list[str] | None = None,
    max_bytes: int = DEFAULT_BYTES,
    after: str | None = None,
) -> dict[str, Any]:
    """Bound compact UTF-8 JSON including the envelope, escaping, cursor and final LF."""
    if type(max_bytes) is not int or not 1024 <= max_bytes <= MAX_BYTES:
        raise ValueError("invalid_result_budget")
    if not isinstance(approved, str) or not approved:
        raise ValueError("batch_plan_required")
    spec = _load(path)
    names = [task["id"] for task in spec["tasks"]]
    if node_ids is not None:
        if (
            not isinstance(node_ids, list)
            or not 1 <= len(node_ids) <= len(names)
            or not all(identifier(n) and n in names for n in node_ids)
            or len(set(node_ids)) != len(node_ids)
        ):
            raise ValueError("invalid_result_nodes")
        names = [n for n in names if n in node_ids]
    if after is not None:
        if not identifier(after) or after not in names:
            raise ValueError("invalid_result_cursor")
        names = names[names.index(after) + 1 :]
    project.require_current()
    batch = spec["id"]
    with q._connect() as db:
        if _registered_plan(db, spec, _project_key(project), approved) is None:
            raise ValueError("batch_not_registered")
        results: list[dict[str, Any]] = []
        page = dict(
            schema="agent-dispatch.batch-results/v1",
            id=batch,
            plan_sha256=approved,
            results=results,
            next_after=None,
        )
        # Account for the fixed envelope once. Replace null with the actual cursor below.
        size = len(encode_json(page)) + 1 - len(b"null")
        for i, name in enumerate(names):
            item = _item(db, batch, name)
            cursor = name if i + 1 < len(names) else None
            added = len(encode_json(item)) + int(bool(results))
            if size + added + len(encode_json(cursor)) > max_bytes:
                if results:
                    break
                # An oversized first item must not block subsequent pages.
                item.pop("untrusted_artifact")
                item["omitted"] = "too_large"
                added = len(encode_json(item))
            size += added
            results.append(item)
            page["next_after"] = cursor
    if len(encode_json(page)) + 1 > max_bytes:
        raise ValueError("invalid_result_budget")
    project.require_current()
    return page


def add_batch_results(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    read = commands.add_parser("batch-results", help="按已登记计划和字节上限读取验收结果")
    read.add_argument("manifest", type=Path)
    read.add_argument("--if-plan", required=True)
    read.add_argument("--node", action="append", help="指定清单节点，可重复。默认按清单顺序")
    read.add_argument(
        "--max-bytes", type=int, default=DEFAULT_BYTES, help="1024 至 524288，默认 16384"
    )
    read.add_argument("--after", help="沿用相同计划和节点选择，从上页 next_after 之后继续")


def batch_results_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "batch-results":
        return None
    page = batch_results(
        load_project(args.project),
        FeedbackQueue(args.db),
        args.manifest,
        args.if_plan,
        node_ids=args.node,
        max_bytes=args.max_bytes,
        after=args.after,
    )
    return page, page["next_after"] is None and all("omitted" not in r for r in page["results"])
