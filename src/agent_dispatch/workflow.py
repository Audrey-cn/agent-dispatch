"""Execute a fixed engineering DAG. Accepted bytes only flow to local transformations."""

import argparse
import json
from pathlib import Path
from typing import Any

from .cascade_plan import QUALITY
from .local_tools import verified
from .optimization_plan import sha
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular
from .project import Project, load_project
from .queue import Queue, digest
from .receipt import receipt
from .research import project_queue
from .routing import identifier
from .worker import LOCAL_PROFILE, prepare_text
from .workflow_plan import CHANGED, STALE, Node, Plan, compile_plan, estimate

Json = dict[str, Any]


def _saved(q: Queue, plan: Plan) -> list[Json] | None:
    with q._connect() as db:
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflows_v1'"
        ).fetchone():
            return None
        row = db.execute("SELECT * FROM workflows_v1 WHERE id=?", (plan.id,)).fetchone()
    if row is None:
        return None
    if row["scope"] != plan.scope:
        raise ValueError("workflow_id_conflict")
    try:
        choices = json.loads(row["decisions"])
        if (
            isinstance(choices, list)
            and sha([plan.scope, choices]) == row["plan_sha"]
            and [d["id"] for d in choices] == [n.id for n in plan.nodes]
        ):
            return choices
    except (ValueError, TypeError, KeyError, RecursionError):
        pass
    raise ValueError(CHANGED)


def _register(project: Project, q: Queue, plan: Plan, choices: list[Json], approved: str) -> None:
    # Pin *all* delegated nodes before the first external request. A receipt from one node
    # must not change the route, number of attempts, or estimates approved for a later node.
    for node, choice in zip(plan.nodes, choices, strict=True):
        if choice["source"] == "auto":
            plan.call(project, q, node, preview=True, approved=choice["plan_sha256"], pin=True)
    with q._connect(write=True) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS workflows_v1("
            "id TEXT PRIMARY KEY,scope TEXT NOT NULL,plan_sha TEXT UNIQUE NOT NULL,"
            "decisions BLOB NOT NULL)"
        )
        db.execute(
            "CREATE TABLE IF NOT EXISTS workflow_handoffs_v1("
            "plan_sha TEXT NOT NULL REFERENCES workflows_v1(plan_sha),node TEXT NOT NULL,"
            "body TEXT NOT NULL,checksum TEXT NOT NULL,PRIMARY KEY(plan_sha,node))"
        )
        db.execute(
            "INSERT INTO workflows_v1 VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
            (plan.id, plan.scope, approved, encode_json(choices)),
        )
        if (
            db.execute("SELECT plan_sha FROM workflows_v1 WHERE id=?", (plan.id,)).fetchone()[0]
            != approved
        ):
            raise ValueError(STALE)


def _handoff(q: Queue, approved: str, node: Node, candidate: str | None) -> str | None:
    if candidate is not None and not node.check(candidate):
        raise ValueError("workflow_check_failed")
    with q._connect(write=candidate is not None) as db:
        if candidate is not None:
            db.execute(
                "INSERT INTO workflow_handoffs_v1 VALUES(?,?,?,?) "
                "ON CONFLICT(plan_sha,node) DO NOTHING",
                (approved, node.id, candidate, sha([approved, node.key, candidate])),
            )
        row = db.execute(
            "SELECT body,checksum FROM workflow_handoffs_v1 WHERE plan_sha=? AND node=?",
            (approved, node.id),
        ).fetchone()
    if row is None:
        return None
    old = row["body"]
    if not node.check(old) or row["checksum"] != sha([approved, node.key, old]):
        raise ValueError(CHANGED)
    if candidate is not None and old != candidate:
        raise ValueError("workflow_handoff_conflict")
    return str(old)


def _local(q: Queue, node: Node, body: str) -> Json:
    found = q.lookup(node.key)
    if not found:
        return {"state": "ready"}
    task, job = found
    expected = prepare_text(
        text=body,
        key=node.key,
        profile=LOCAL_PROFILE,
        capability=node.kind,
        expected_sha256=node.expected,
    )
    if job != expected:
        raise ValueError(CHANGED)
    row = q.inspect(task, show_artifact=True)
    result = receipt(row)
    if row["state"] == "pending":
        result["state"] = "ready"
    if row["state"] == "accepted":
        artifact = row["artifact"]
        if (
            len(row["attempts"]) != 1
            or row["attempts"][0]["state"] != "accepted"
            or not node.check(artifact)
            or digest(artifact) != row["artifact_sha256"]
            or (row["attempts"][0]["observation"] or {}).get("artifact_sha256") != digest(artifact)
            or not verified(node.kind, body, artifact)
        ):
            raise ValueError(CHANGED)
        result["untrusted_artifact"] = artifact
    return result


def _cost(rows: list[Json]) -> Json:
    executed = [row for row in rows if row["attempts"]]

    def complete(key: str) -> int | None:
        values = [r[key] for r in executed]
        return None if None in values else sum(values)

    return dict(
        attempts=sum(r["attempts"] for r in executed),
        external_attempts=sum(r["attempts"] for r in executed if r["decision"] == "auto"),
        metered_attempts=sum(r["metered_attempts"] for r in executed),
        failed_attempts=sum(r["failed_attempts"] for r in executed),
        known_tokens=sum(r["known_tokens"] or 0 for r in executed)
        if any(r["metered_attempts"] for r in executed)
        else None,
        total_tokens=complete("total_tokens"),
        elapsed_ns=complete("elapsed_ns"),
        host_tokens=None,
        measured_total_tokens=None,
        human_ms=None,
        savings_verified=False,
    )


def _run(
    project: Project,
    q: Queue,
    plan: Plan,
    report: Json,
    *,
    steps: int,
    supply: str | None,
    artifact: str | None,
    result: str | None,
) -> None:
    approved = report["plan_sha256"]
    bodies: dict[str, str] = {}
    supplied = False
    # On a resumed execution, a worker may have settled before forecast persistence.
    recover = steps > 0
    for node, row in zip(plan.nodes, report["nodes"], strict=True):
        if report["next"] is not None:
            row["state"] = "waiting"
            continue
        project.require_current()
        decision = row["decision"]
        try:
            body = node.input(bodies)
        except ValueError as exc:
            row["state"] = "failed"
            report.update(state="failed", next=node.id, blocked_by=str(exc))
            continue
        if decision == "host":
            status: Json = {"state": "retain_main"}
        elif decision == "local":
            status = _local(q, node, body)
        else:
            status = plan.call(
                project,
                q,
                node,
                approved=row["plan_sha256"],
                inspect=True,
                recover_forecast=recover,
            )
        if status["state"] in ("ready", "preview") and steps:
            steps -= 1
            status = plan.call(project, q, node, body=body, approved=row["plan_sha256"])
        state = status["state"]
        if state == "preview":
            state = "ready"
        if decision == "auto":
            cost = status["cost"]
            row.update(
                {
                    k: cost[k]
                    for k in (
                        "attempts",
                        "elapsed_ns",
                        "total_tokens",
                        "known_tokens",
                        "metered_attempts",
                        "failed_attempts",
                        "failed_tokens",
                        "repair_tokens",
                        "takeover_tokens",
                    )
                }
            )
            row["cascade_sha256"] = status["cascade_sha256"]
        elif decision == "local" and status.get("attempts"):
            row.update(
                attempts=status["attempts"],
                total_tokens=0,
                elapsed_ns=status["elapsed_ns"],
                failed_attempts=int(state == "failed"),
            )
        attention = status.get("attention", [])
        quality_failure = bool(
            state == "failed"
            and decision == "auto"
            and attention
            and attention[0]["last"].get("reason") in QUALITY
        )
        if decision == "host" or quality_failure:
            delivered = _handoff(q, approved, node, artifact if supply == node.id else None)
            if delivered is not None:
                supplied |= supply == node.id
                row.update(source="host", replaced_failure=quality_failure)
                state = "accepted"
        else:
            delivered = status.get("untrusted_artifact")
        row["state"] = state
        if state == "accepted":
            if not isinstance(delivered, str) or not node.check(delivered):
                raise ValueError(CHANGED)
            bodies[node.id] = delivered
            row["artifact_sha256"] = digest(delivered)
        else:
            report.update(
                state=state,
                next=node.id,
                blocked_by=status.get("blocked_by"),
                can_supply=decision == "host" or quality_failure,
            )
            if attention:
                row["attention"] = attention
    if supply is not None and not supplied:
        raise ValueError("workflow_handoff_unavailable")
    report["accepted"] = len(bodies)
    if len(bodies) == len(plan.nodes):
        bundle = sha({name: digest(value) for name, value in bodies.items()})
        report.update(state="accepted", bundle_sha256=bundle)
        if plan.expected is not None and bundle != plan.expected:
            report.update(state="failed", blocked_by="bundle_mismatch")
    if result is not None:
        if result not in bodies:
            raise ValueError("workflow_result_unavailable")
        report["untrusted_artifact"] = bodies[result]


def workflow(
    project: Project,
    q: Queue,
    path: Path | Json,
    *,
    approved: str | None = None,
    execute: bool = False,
    steps: int | None = None,
    supply: str | None = None,
    artifact: str | None = None,
    result: str | None = None,
) -> Json:
    if (
        type(execute) is not bool
        or int(execute) + int(supply is not None) + int(result is not None) > 1
        or steps is not None
        and (not execute or type(steps) is not int or not 1 <= steps <= 32)
        or (supply is None) != (artifact is None)
        or any(not identifier(v) for v in (supply, result) if v is not None)
    ):
        raise ValueError("invalid_workflow_action")
    if (execute or result is not None or supply is not None) and not approved:
        raise ValueError("workflow_approval_required")
    plan = compile_plan(project, q, path)
    existing = _saved(q, plan)
    choices = existing or plan.choices(project, q)
    signature = sha([plan.scope, choices])
    if approved is not None and approved != signature:
        raise ValueError(STALE)
    estimate_data, blocked = estimate(choices, plan.budget)
    registered = existing is not None
    if not registered and not blocked and (execute or supply is not None):
        if supply is not None:
            if supply != plan.nodes[0].id or choices[0]["source"] != "host":
                raise ValueError("workflow_handoff_unavailable")
            if artifact is None or not plan.nodes[0].check(artifact):
                raise ValueError("workflow_check_failed")
        _register(project, q, plan, choices, signature)
        registered = True
    if result is not None and not registered:
        raise ValueError("workflow_result_unavailable")
    nodes = [
        dict(
            c,
            decision=c["source"],
            state="waiting" if registered else "preview",
            artifact_sha256=None,
            attempts=0,
            total_tokens=None,
            elapsed_ns=None,
            known_tokens=None,
            metered_attempts=0,
            failed_attempts=0,
        )
        for c in choices
    ]
    report: Json = dict(
        schema="agent-dispatch.workflow-report/v1",
        id=plan.id,
        plan_sha256=signature,
        state="blocked" if blocked else "preview",
        registered=registered,
        budget=plan.budget,
        estimate=estimate_data,
        blocked_by=blocked,
        nodes=nodes,
        next=None,
        can_supply=False,
        accepted=0,
        bundle_sha256=None,
    )
    if registered and not blocked:
        _run(
            project,
            q,
            plan,
            report,
            steps=(steps or 32) if execute else 0,
            supply=supply,
            artifact=artifact,
            result=result,
        )
    project.require_current()
    cost = report["cost"] = _cost(nodes)
    total = cost["total_tokens"]
    amount = "未知" if total is None else f"{total:,}"
    report["token_summary"] = (
        f"验收 {report['accepted']}/{len(nodes)}，执行器 {amount} Token，宿主用量未知"
    )
    return report


def add_workflow_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("workflow", help="在固定预算内逐步执行可验收的只读工程任务")
    cmd.add_argument("file", type=Path)
    cmd.add_argument("--if-plan", help="使用已批准工作流摘要")
    group = cmd.add_mutually_exclusive_group()
    group.add_argument("--execute", action="store_true", help="按原单续跑直到交付或遇到阻塞")
    group.add_argument("--supply", metavar="NODE", help="由宿主交回下一项可独立核对的产物")
    group.add_argument("--result", metavar="NODE", help="读取已验收节点的完整产物")
    cmd.add_argument("--artifact", type=Path, help="与 --supply 一起使用，读取 UTF-8 文本")
    cmd.add_argument("--steps", type=int, help="本次最多推进的节点数，含节点内已批准的返工与接管")


def workflow_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "workflow":
        return None
    artifact = None
    if args.artifact is not None:
        try:
            artifact = read_regular(
                args.artifact, MAX_BRIEF_BYTES, "invalid_workflow_artifact"
            ).decode()
        except UnicodeError:
            raise ValueError("invalid_workflow_artifact") from None
    project = load_project(args.project)
    out = workflow(
        project,
        project_queue(project.root, args.db),
        args.file,
        approved=args.if_plan,
        execute=args.execute,
        steps=args.steps,
        supply=args.supply,
        artifact=artifact,
        result=args.result,
    )
    return out, (not args.execute and args.supply is None) or out["state"] in (
        "accepted",
        "ready",
        "retain_main",
    )
