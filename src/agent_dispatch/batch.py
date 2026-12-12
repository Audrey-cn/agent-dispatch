"""Operator-approved dependency graph over the ordinary project queue."""

import argparse
import json
import re
import sqlite3
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from . import acceptance, admission
from .delegation import decide
from .inheritance import WARNING
from .private_files import encode_json, read_regular
from .project import Project, load_project
from .queue import Job, Queue, _pool_status, digest
from .receipt import receipt
from .research import project_queue
from .routing import identifier
from .worker import LOCAL_PROFILE, Binding, _attempt, _unique_fields, prepare_text

Json = dict[str, Any]
SCHEMA = "agent-dispatch.batch/v1"
_KEYS = {
    "id",
    "type",
    "text",
    "after",
    "route",
    "reads",
    "writes",
    "effect_key",
    "baseline",
    "context",
    "continue_from",
    "acceptance",
    "expected_sha256",
    "retry_on_reject",
    "policy",
}
_HASH = r"[0-9a-f]{64}"


def _require(ok: object, error: str = "invalid_batch") -> None:
    if not ok:
        raise ValueError(error)


def _hash(data: object) -> str:
    return digest(encode_json(data).decode())


def _load(path: Path) -> Json:
    try:
        raw = json.loads(
            read_regular(path, 2 * 1024 * 1024, "invalid_batch").decode(),
            object_pairs_hook=_unique_fields,
        )
        encode_json(raw)
    except (ValueError, UnicodeError, RecursionError, OverflowError):
        raise ValueError("invalid_batch") from None
    _require(
        isinstance(raw, dict)
        and raw.keys() == {"schema", "id", "tasks"}
        and raw["schema"] == SCHEMA
        and identifier(raw["id"])
    )
    _require(isinstance(raw["tasks"], list) and 1 <= len(raw["tasks"]) <= 64)
    deps: dict[str, set[str]] = {}
    for row in raw["tasks"]:
        _require(
            isinstance(row, dict)
            and row.keys() <= _KEYS
            and identifier(row.get("id"))
            and identifier(row.get("type"))
            and isinstance(row.get("text"), str)
        )
        _require(row["id"] not in deps and ("route" not in row or identifier(row["route"])))
        parents = row.get("after", [])
        _require(
            isinstance(parents, list)
            and all(identifier(p) for p in parents)
            and len(set(parents)) == len(parents)
        )
        deps[row["id"]] = set(parents)
        if "expected_sha256" in row:
            _require(
                isinstance(row["expected_sha256"], str)
                and re.fullmatch(_HASH, row["expected_sha256"])
            )
        for k in ("context", "continue_from"):
            if k in row:
                _require(isinstance(row[k], str) and row[k])
        _require(not ("context" in row and "continue_from" in row))
        _resources(row)
    done: set[str] = set()
    while len(done) < len(deps):
        ready = {name for name, parents in deps.items() if parents <= done} - done
        _require(ready, "invalid_dependencies")
        done.update(ready)
    return dict(raw)


def _resources(row: Json) -> dict[str, str]:
    paths: dict[str, str] = {}
    for role in ("reads", "writes"):
        values = row.get(role, [])
        _require(isinstance(values, list) and len(values) <= 32, "invalid_resources")
        for path in values:
            _require(
                isinstance(path, str)
                and len(path) <= 256
                and all(
                    re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]{0,63}", part)
                    and not part.endswith(".")
                    for part in path.split("/")
                ),
                "invalid_resources",
            )
            _require(path.lower() not in paths, "duplicate_resource")
            paths[path.lower()] = role[0]
    if row.get("writes"):
        _require(
            identifier(row.get("effect_key"))
            and isinstance(row.get("baseline"), str)
            and re.fullmatch(_HASH, row["baseline"])
            and not row.get("retry_on_reject")
            and "policy" not in row,
            "unsafe_write",
        )
    else:
        _require("effect_key" not in row and "baseline" not in row, "unsafe_write")
    return paths


@dataclass(frozen=True)
class Entry:
    spec: Json
    job: Job
    summary: Json


def _prior(q: Queue, project: Project, row: Json) -> tuple[str | None, str | None]:
    if "continue_from" not in row:
        return row.get("context"), None
    task = row["continue_from"]
    _require(re.fullmatch("[0-9a-f]{32}", task), "invalid_continuation")
    prior = q.get_job(task)
    old = q.inspect(task, show_artifact=True)
    _require(
        old["state"] == "accepted"
        and isinstance(old["artifact"], str)
        and digest(old["artifact"]) == old["artifact_sha256"]
        and old["attempts"]
        and old["attempts"][-1]["state"] == "accepted"
        and (old["attempts"][-1].get("observation") or {}).get("artifact_sha256")
        == old["artifact_sha256"]
        and prior.origin == "cli"
        and prior.kind == "cli"
        and prior.context
        and prior.capability == row["type"]
        and prior.route == row.get("route", prior.route)
        and old.get("decision", {}).get("project") == _project_key(project)
        and not any(
            (r.get("observation") or {}).get("model") not in (None, prior.requested_model)
            for r in old["attempts"]
        ),
        "invalid_continuation",
    )
    selection = project.policy(prior.capability, prior.route)
    if not selection or selection.scope != "inherit" or not selection.binding_for(prior).session:
        raise ValueError("invalid_continuation")
    assert prior.context
    return (
        prior.context
        + "\n"
        + encode_json({"user": prior.brief, "untrusted_assistant": old["artifact"]}).decode(),
        prior.route,
    )


def _project_key(project: Project) -> str:
    return _hash([str(project.root.resolve()), project.generation])


def _prepare(project: Project, q: Queue, batch: str, row: Json) -> Entry:
    cap = row["type"]
    ctx, continued = _prior(q, project, row)
    route = continued or row.get("route")
    policy = project.policy(cap, route)
    check = (
        acceptance.compile_contract(encode_json(row["acceptance"])) if "acceptance" in row else None
    )
    retry = row.get("retry_on_reject", False)
    text = row["text"]
    decision = None
    if "policy" in row:
        if policy and not (check or row.get("expected_sha256")):
            raise ValueError("acceptance_required")
        decision = decide(
            project,
            q,
            cap,
            row["policy"],
            route=route,
            retry_on_reject=retry,
            continued_route=continued,
        )
        if not decision["delegate"]:
            raise ValueError("retain_main:" + decision["reason"])
        route = decision["selected"]
        policy = project.policy(cap, route)
    binding = None
    if policy:
        info, binding = policy.choose(q)
        if binding is None:
            # Pin a currently busy, otherwise authorized target. Capacity is rechecked on claim.
            for r in info["excluded"]:
                if r["reason"] == "pool_busy":
                    binding = policy.registry.resolve(r["id"])
                    binding.preflight()
                    break
        if binding is None:
            raise ValueError("no_eligible_route")
        route = binding.route
    if row.get("writes"):
        _require(
            binding
            and binding.kind == "cli"
            and policy
            and policy.scope in ("custom", "custom-curated")
            and row.get("route") == route,
            "unsafe_write",
        )
        text = encode_json(
            {
                "effect_key": row["effect_key"],
                "baseline": row["baseline"],
                "writes": row["writes"],
                "instruction": text,
            }
        ).decode()
    if decision and policy:
        if binding and binding.context_profile:
            prompt = binding.context_profile.prompt(text, ctx)
        else:
            prompt = text + (binding.preferences if binding else "")
        _require(
            row["policy"]["input_tokens"] * 32 >= len(prompt.encode()), "input_estimate_too_small"
        )
    job = prepare_text(
        text=text,
        context=ctx,
        key="b" + _hash([batch, row["id"]])[:62],
        profile=policy.registry.profile if policy else LOCAL_PROFILE,
        capability=cap,
        pool=policy.pool if policy else None,
        binding=binding,
        route_id=route,
        acceptance=check,
        expected_sha256=row.get("expected_sha256"),
        retry_on_reject=retry,
    )
    summary = dict(
        id=row["id"],
        type=cap,
        route=job.route,
        kind=job.kind,
        pool=job.pool,
        model=job.requested_model,
        binding=job.binding_hash,
        scope=policy.scope if policy else "local",
        after=row.get("after", []),
        mode=decision["mode"] if decision else "persistent" if continued else job.kind,
        estimated_main_tokens=decision["estimated_main_tokens"] if decision else None,
        max_attempts=1 + int(retry),
        timeout_each=binding.timeout if binding else 5,
        context_bytes=len((ctx or "").encode()),
        input_sha256=digest(text),
        job_sha256=digest(job.serialize()),
        writes=len(row.get("writes", [])),
        acceptance_sha256=digest(check) if check else job.expected_sha256,
    )
    if ctx:
        summary.update(warning=WARNING, context_sha256=digest(ctx))
    return Entry(row, job, summary)


def _verify_registration(db: sqlite3.Connection, spec: Json, info: Json) -> None:
    """A reconnect must use the exact jobs, resource declarations and checks approved."""
    records = db.execute(
        "SELECT n.*,j.spec,j.submit_key,j.decision FROM batch_nodes n "
        "JOIN jobs j ON j.task_id=n.task WHERE n.batch=? ORDER BY n.rowid",
        (spec["id"],),
    ).fetchall()
    _require(len(records) == len(spec["tasks"]) == len(info["tasks"]), "stale_batch_plan")
    for node, summary, saved in zip(spec["tasks"], info["tasks"], records, strict=True):
        _require(
            node["id"] == summary["id"] == saved["name"]
            and saved["submit_key"] == "b" + _hash([spec["id"], node["id"]])[:62]
            and digest(saved["spec"]) == summary["job_sha256"]
            and json.loads(saved["deps"]) == node.get("after", [])
            and json.loads(saved["resources"]) == _resources(node)
            and saved["effect_key"] == node.get("effect_key")
            and saved["baseline"] == node.get("baseline")
            and json.loads(saved["decision"] or "null")
            == dict(
                batch=spec["id"],
                project=info["project"],
                selected=summary["route"],
                scope=summary["scope"],
                pinned=True,
            ),
            "stale_batch_plan",
        )


def plan_batch(project: Project, q: Queue, path: Path, approved: str | None = None) -> Json:
    spec = _load(path)
    project.require_current()
    batch = spec["id"]
    manifest = _hash(spec)
    project_id = _project_key(project)
    with q._connect() as db:
        prev = db.execute("SELECT * FROM batches WHERE id=?", (batch,)).fetchone()
        if prev:
            _require(
                prev["manifest"] == manifest and prev["project"] == project_id, "batch_conflict"
            )
            info = json.loads(prev["plan"])
            _require(
                isinstance(info, dict)
                and info.get("project") == project_id
                and info.get("manifest_sha256") == manifest
                and info.get("id") == batch
                and _hash({k: v for k, v in info.items() if k != "plan_sha256"})
                == info.get("plan_sha256"),
                "stale_batch_plan",
            )
            if approved is not None:
                _require(info["plan_sha256"] == approved, "stale_batch_plan")
            _verify_registration(db, spec, info)
            return dict(info, registered=True)
    entries = [_prepare(project, q, batch, r) for r in spec["tasks"]]
    info = dict(
        schema=SCHEMA,
        id=batch,
        manifest_sha256=manifest,
        project=project_id,
        tasks=[r.summary for r in entries],
    )
    info["plan_sha256"] = _hash(info)
    if approved is None:
        return dict(info, registered=False)
    _require(info["plan_sha256"] == approved, "stale_batch_plan")
    project.require_current()
    with q._connect(write=True) as db:
        old = db.execute("SELECT plan FROM batches WHERE id=?", (batch,)).fetchone()
        if old:
            _require(json.loads(old[0]) == info, "batch_conflict")
            _verify_registration(db, spec, info)
            return dict(info, registered=True)
        db.execute(
            "INSERT INTO batches VALUES(?,?,?,?,?)",
            (batch, manifest, json.dumps(info), project_id, time.time()),
        )
        for e in entries:
            row = e.spec
            _require(
                not db.execute("SELECT 1 FROM jobs WHERE submit_key=?", (e.job.key,)).fetchone(),
                "key_conflict",
            )
            task = q._submit(
                db,
                e.job,
                decision=dict(
                    batch=batch,
                    project=project_id,
                    selected=e.job.route,
                    scope=e.summary["scope"],
                    pinned=True,
                ),
            )
            try:
                db.execute(
                    "INSERT INTO batch_nodes VALUES (?,?,?,?,?,?,?)",
                    (
                        task,
                        batch,
                        row["id"],
                        json.dumps(row.get("after", [])),
                        json.dumps(_resources(row)),
                        row.get("effect_key"),
                        row.get("baseline"),
                    ),
                )
            except sqlite3.IntegrityError:
                raise ValueError("effect_key_conflict") from None
    return dict(info, registered=True)


def _summary(q: Queue, batch: str) -> Json:
    with q._connect() as db:
        rows = db.execute(
            "SELECT n.task,n.name,n.effect_key,n.baseline,p.applied FROM batch_nodes n LEFT JOIN batch_proofs p ON n.task=p.task WHERE n.batch=? ORDER BY n.rowid",
            (batch,),
        ).fetchall()
    _require(rows, "unknown_batch")
    items = []
    for row in rows:
        record = q.inspect(row["task"], with_gate=True)
        item = receipt(record)
        item["id"] = row["name"]
        if row["effect_key"]:
            item.update(
                effect_key=row["effect_key"],
                baseline=row["baseline"],
                effect_confirmed=row["applied"] is not None,
                applied=bool(row["applied"]) if row["applied"] is not None else None,
            )
            if record["attempts"]:
                item["attempt_id"] = record["attempts"][-1]["attempt_id"]
                if row["applied"] is None and item["state"] in ("review", "uncertain"):
                    item["next_action"] = "check_effect"
        items.append(item)
    return dict(
        id=batch,
        tasks=items,
        accepted=sum(x["state"] == "accepted" for x in items),
        attempts=sum(x["attempts"] for x in items),
    )


def _ticket(q: Queue, task: str, b: Binding | None, owner: str) -> str:
    # A ticket is a short-lived place in line, never a reservation or authorization.
    with q._connect(write=True) as db:
        now = time.time()
        db.execute("DELETE FROM batch_tickets WHERE expires<=?", (now,))
        n = admission.node(db, task)
        if (
            not n
            or db.execute("SELECT state FROM jobs WHERE task_id=?", (task,)).fetchone()[0]
            != "pending"
        ):
            return "changed"
        reason = admission.blocked(db, n, tickets=False)
        if reason:
            db.execute("DELETE FROM batch_tickets WHERE owner=? AND task=?", (owner, task))
            return reason
        slots = 1
        if b:
            limits = _pool_status(db, b.pool, b.limits, b.fingerprint)
            if limits["reason"] not in (None, "pool_busy"):
                db.execute("DELETE FROM batch_tickets WHERE owner=? AND task=?", (owner, task))
                return str(limits["reason"])
            slots = limits["max_parallel"] - limits["held"]
        pool = b.pool if b else None
        db.execute(
            "INSERT OR IGNORE INTO batch_tickets(task,owner,pool,expires) VALUES (?,?,?,?)",
            (task, owner, pool, now + 4),
        )
        current = db.execute("SELECT owner,seq FROM batch_tickets WHERE task=?", (task,)).fetchone()
        if current["owner"] != owner:
            return "other_host"
        db.execute("UPDATE batch_tickets SET expires=? WHERE task=?", (now + 4, task))
        if admission.blocked(db, n):
            db.execute("DELETE FROM batch_tickets WHERE task=?", (task,))
            return "resource_busy"
        if pool:
            older = db.execute(
                "SELECT count(*) FROM batch_tickets WHERE pool=? AND seq<?", (pool, current["seq"])
            ).fetchone()[0]
            if older >= slots:
                return "pool_busy"
        return "ready"


def _binding(project: Project, job: Job) -> Binding | None:
    policy = project.policy(job.capability, job.route)
    if policy:
        return policy.binding_for(job)
    _require(job.kind == "local", "batch_conflict")
    return None


def _execute(q: Queue, project: Project, task: str, owner: str) -> None:
    try:
        project.require_current()
        binding = _binding(project, q.get_job(task))
        _attempt(q, task, binding, permit=owner)
    except ValueError as exc:
        if str(exc) not in {
            "pool_busy",
            "resource_busy",
            "stale_baseline",
            "batch_required",
            "not_pending",
            "route_cooldown",
            "pool_cooldown",
            "pool_exhausted",
            "retry_budget_exhausted",
            "quota_expired",
            "quota_unknown",
            "quota_reserve",
            "quota_reset_due",
            "quota_future",
            "window_expired",
            "window_unknown",
            "window_exhausted",
            "window_reset_due",
            "window_refreshing",
            "window_future",
        }:
            raise
    finally:
        with q._connect(write=True) as db:
            db.execute("DELETE FROM batch_tickets WHERE owner=? AND task=?", (owner, task))


def run_batch(
    project: Project,
    q: Queue,
    path: Path,
    approved: str,
    *,
    workers: int = 4,
    wait_seconds: float = 5,
) -> Json:
    _require(1 <= workers <= 32 and 0 <= wait_seconds <= 300, "invalid_batch_limits")
    plan = plan_batch(project, q, path, approved)
    batch = plan["id"]
    owner = uuid4().hex
    started = time.monotonic()
    deadline = started + wait_seconds
    active: dict[Future[None], str] = {}
    with q._connect() as db:
        ids = [
            r[0]
            for r in db.execute(
                "SELECT task FROM batch_nodes WHERE batch=? ORDER BY rowid", (batch,)
            )
        ]
    jobs = {t: q.get_job(t) for t in ids}
    bindings = {t: _binding(project, j) for t, j in jobs.items()}
    delay = 0.015
    try:
        with ThreadPoolExecutor(max_workers=workers) as executor:
            while True:
                for future in tuple(active):
                    if future.done():
                        active.pop(future)
                        future.result()
                        delay = 0.015
                with q._connect() as db:
                    states = {
                        r[0]: r[1]
                        for r in db.execute(
                            "SELECT n.task,j.state FROM batch_nodes n JOIN jobs j ON n.task=j.task_id WHERE n.batch=?",
                            (batch,),
                        )
                    }
                busy: set[str] = set()
                waiting = any(s in ("running", "cancelling") for s in states.values())
                scheduled = False
                for task in ids:
                    if len(active) >= workers:
                        break
                    if task in active.values() or states[task] != "pending":
                        continue
                    b = bindings[task]
                    if b and b.pool in busy:
                        continue
                    status = _ticket(q, task, b, owner)
                    if status == "ready":
                        active[executor.submit(_execute, q, project, task, owner)] = task
                        scheduled = True
                    elif status in {
                        "pool_busy",
                        "route_cooldown",
                        "pool_cooldown",
                        "window_refreshing",
                        "other_host",
                        "resource_busy",
                        "changed",
                    }:
                        waiting = True
                        if b and status == "pool_busy":
                            busy.add(b.pool)
                if active:
                    wait(active, timeout=0.15, return_when=FIRST_COMPLETED)
                elif not waiting or time.monotonic() >= deadline:
                    break
                else:
                    time.sleep(max(0, min(delay, deadline - time.monotonic())))
                    delay = min(0.25, delay * 1.6)
                if scheduled:
                    delay = 0.015
    finally:
        with q._connect(write=True) as db:
            db.execute("DELETE FROM batch_tickets WHERE owner=?", (owner,))
    result = _summary(q, batch)
    return dict(result, elapsed_ms=round(1000 * (time.monotonic() - started)), plan_sha256=approved)


def add_batch_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    batch = commands.add_parser("batch", help="预览或按已核对的摘要执行任务图")
    batch.add_argument("manifest", type=Path)
    batch.add_argument("--execute", action="store_true")
    batch.add_argument("--if-plan")
    batch.add_argument("--workers", type=int, default=4)
    batch.add_argument("--wait", type=float, default=5)
    commands.add_parser("batch-status", help="按批次回收紧凑回执，不执行任务").add_argument("batch")
    effect = commands.add_parser(
        "confirm-effect", help="登记已核对的目标系统回执，仅限声明写入的工单"
    )
    effect.add_argument("task")
    effect.add_argument("--attempt", required=True)
    effect.add_argument("--effect-key", required=True)
    effect.add_argument("--receipt-sha256", required=True)
    effect.add_argument("--outcome", choices=("applied", "absent"), required=True)


def batch_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command not in ("batch", "batch-status", "confirm-effect"):
        return None
    q = project_queue(args.project, args.db)
    if args.command == "confirm-effect":
        with q._connect(write=True) as db:
            return admission.confirm(
                db,
                args.task,
                args.attempt,
                args.effect_key,
                args.receipt_sha256,
                args.outcome == "applied",
            ), True
    if args.command == "batch-status":
        return _summary(q, args.batch), True
    project = load_project(args.project)
    _require(args.execute == (args.if_plan is not None), "batch_plan_required")
    if not args.execute:
        return plan_batch(project, q, args.manifest), True
    result = run_batch(
        project, q, args.manifest, args.if_plan, workers=args.workers, wait_seconds=args.wait
    )
    return result, result["accepted"] == len(result["tasks"])
