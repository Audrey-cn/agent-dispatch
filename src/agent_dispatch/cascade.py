"""Bounded, explicitly authorized API handoffs with minimal re-review."""

import argparse
from pathlib import Path
from typing import Any

from . import windows
from .cascade_cost import compare, token_breakdown
from .cascade_plan import compile_plan
from .cascade_store import Snapshot
from .project import Project, load_project
from .queue import Queue
from .research import project_queue
from .routing import identifier
from .worker import PREFLIGHT_GATES, _attempt

Json = dict[str, Any]


def cascade(
    project: Project,
    q: Queue,
    path: Path | Json,
    *,
    approved: str | None = None,
    execute: bool = False,
    part: str | None = None,
    steps: int | None = None,
    optimized: bool = False,
    managed_cli: bool = False,
) -> Json:
    if (execute or part is not None) and approved is None:
        raise ValueError("cascade_approval_required")
    if (
        (part is not None and (execute or not identifier(part)))
        or steps is not None
        and (not execute or type(steps) is not int or not 1 <= steps <= 96)
    ):
        raise ValueError("invalid_cascade_action")
    spent = 0
    while True:
        plan = compile_plan(project, q, path, managed_cli=managed_cli)
        if execute and managed_cli and not optimized:
            raise ValueError("invalid_optimized_action")
        if approved is not None and approved != plan.sha:
            raise ValueError("stale_cascade_plan")
        advance = execute and (steps is None or spent < steps)
        with q.write() if advance else q.read() as db:
            snap = Snapshot(plan)
            snap.read(db)
            if part is not None:
                return snap.part(part)
            report = snap.report()
            if not advance or report["state"] not in {"preview", "ready"}:
                return report
            task, stage = snap.reserve(db, q)
            if optimized:
                if len(plan.parts) != 1:
                    raise ValueError("invalid_optimized_action")
                prompt = len(plan.parts[0].text.encode()) + 256
                windows.pin_optimized_costs(
                    db, plan.sha, {s.name: s.binding.max_tokens + prompt for s in plan.stages}
                )
        # Claim rechecks the pool and pins a credential snapshot. No network or
        # process launch occurs inside the transaction that picked the next item.
        project.require_current()
        policy = project.policy(stage.capability, stage.binding.route)
        if policy is None:
            raise ValueError("outside_project")
        binding = policy.binding_for(q.get_job(task))
        if binding != stage.binding:
            raise ValueError("registration_changed")
        try:
            _attempt(q, task, binding, permit=plan.sha)
        except ValueError as exc:
            if str(exc) == "not_pending":
                # A concurrent host won the claim. Don't issue a second request.
                return cascade(project, q, path, approved=approved, managed_cli=managed_cli)
            if str(exc) not in {
                *PREFLIGHT_GATES,
                "pool_busy",
                "pool_exhausted",
                "pool_cooldown",
                "route_cooldown",
                "window_refreshing",
                "pool_identity_changed",
                "pool_identity_unavailable",
                "pool_binding_unconfirmed",
                "credential_pool_conflict",
                "quota_unknown",
                "quota_exhausted",
                "quota_expired",
                "quota_future",
                "quota_reserve",
                "quota_reset_due",
                "window_unknown",
                "window_exhausted",
                "window_stale",
                "window_expired",
                "window_reset_due",
                "window_future",
                windows.OPTIMIZED_LIMIT,
                "pool_limits_changed",
            }:
                raise
            current = cascade(project, q, path, approved=approved, managed_cli=managed_cli)
            if current["state"] == "ready":
                current.update(state="blocked", blocked_by=str(exc))
            return current
        spent += 1


def add_cascade_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("cascade", help="按批准计划只返工或接管未通过的独立子任务")
    cmd.add_argument("file", type=Path)
    cmd.add_argument("--if-plan")
    mode = cmd.add_mutually_exclusive_group()
    mode.add_argument("--execute", action="store_true")
    mode.add_argument("--part", help="只读取一个已复核的交付")
    cmd.add_argument("--steps", type=int, help="本次最多启动的阶段数，跨进程仍受计划总预算限制")
    cmd.add_argument("--compact", action="store_true", help="仅返回下一步、异常项及成本摘要")
    diff = commands.add_parser("cascade-compare", help="从原队列对比两份同合同的已登记计划")
    diff.add_argument("baseline", type=Path)
    diff.add_argument("candidate", type=Path)
    diff.add_argument("--if-base", required=True)
    diff.add_argument("--if-plan", required=True)


def _token_summary(report: Json, cost: Json) -> str:
    def count(key: str) -> str:
        return "未知" if cost[key] is None else f"{cost[key]:,}"

    if cost["total_tokens"] is not None:
        usage = f"派工 {count('total_tokens')} Token"
    elif cost["metered_attempts"]:
        usage = (
            f"派工总量未知，已知 {count('known_tokens')} Token"
            f"（{cost['metered_attempts']}/{cost['attempts']} 次）"
        )
    else:
        usage = f"派工 Token 总量未知（0/{cost['attempts']} 次可计量）"
    return (
        f"验收 {report['accepted']}/{len(report['parts'])}，{usage}，"
        f"主模型 {count('lead_tokens')}，未通过 {count('failed_tokens')}，"
        f"返工 {count('repair_tokens')}，接管 {count('takeover_tokens')}"
    )


def compact(report: Json) -> Json:
    cost = token_breakdown(report)
    for key in ("attempts", "failed_attempts", "output_cap", "elapsed_ns", "unsettled_attempts"):
        cost[key] = report["cost"][key]
    return {
        "schema": "agent-dispatch.cascade-summary/v1",
        **{k: report[k] for k in ("id", "plan_sha256", "state", "next", "accepted", "blocked_by")},
        "parts": len(report["parts"]),
        "attention": [
            {"id": p["id"], "state": p["state"], "last": p["trace"][-1]}
            for p in report["parts"]
            if p["state"] != "accepted" and p["trace"]
        ],
        "cost": cost,
        "token_summary": _token_summary(report, cost),
    }


def cascade_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command not in ("cascade", "cascade-compare"):
        return None
    project = load_project(args.project)
    q = project_queue(project.root, args.db)
    if args.command == "cascade-compare":
        a = cascade(project, q, args.baseline, approved=args.if_base)
        b = cascade(project, q, args.candidate, approved=args.if_plan)
        if not a["registered"] or not b["registered"]:
            raise ValueError("cascade_registration_required")
        return compare(a, b), True
    if args.compact and args.part is not None:
        raise ValueError("invalid_cascade_action")
    result = cascade(
        project,
        q,
        args.file,
        approved=args.if_plan,
        execute=args.execute,
        part=args.part,
        steps=args.steps,
    )
    return (compact(result) if args.compact else result), (
        not args.execute or result["state"] == "accepted"
    )
