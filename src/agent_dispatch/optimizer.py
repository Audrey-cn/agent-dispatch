"""One request, one pinned decision. Route changes never re-plan an admitted intent."""

import json
import sqlite3
import sys
from typing import Any

from . import cascade, cascade_plan, forecast
from .local_tools import LOCAL_TYPES, verified
from .optimization_plan import load_policy as load_policy
from .optimization_plan import policy_for, recommend, savings_gate, sha
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json
from .project import Project
from .queue import Queue, digest
from .receipt import receipt
from .routing import identifier
from .task_grade import grade
from .worker import LOCAL_PROFILE, prepare_text, run_job

Json = dict[str, Any]
_SCHEMA = "agent-dispatch.optimized/v1"
_HOLD_REASONS = {
    "external_not_approved": "当前策略未授权外发。",
    "restricted_text": "任务涉及受限资料，需先核对外发范围。",
    "effect_requires_review": "任务可能产生外部变更，需先核对执行范围。",
    "requires_tools": "任务需要调用工具，超出自动派工范围。",
    "requires_persistent": "任务依赖持久会话，超出自动派工范围。",
    "vision_requires_review": "视觉任务需要独立复核。",
    "ambiguous_request": "任务目标尚不明确。",
    "brief_api_required": "当前路线不支持受限任务简报。",
    "independent_check_required": "缺少独立的验收条件。",
    "partial_check": "局部检查不能证明整份交付合格。",
    "insufficient_history": "可比较的历史记录不足。",
    "solo_baseline_unknown": "没有可核对的主模型独做基准。",
    "first_pass_below_minimum": "执行模型的自然首过率未达到门槛。",
    "final_below_minimum": "预计最终通过率未达到门槛。",
    "budget_tokens": "预计用量超出预算。",
    "token_usage_unknown": "历史 Token 用量不完整。",
    "timing_unknown": "历史执行耗时不完整。",
    "output_limit": "输出上限与任务预算不匹配。",
    "attempt_limit": "可用尝试次数不足。",
    "no_total_savings": "委派预计无法减少总用量。",
    "savings_below_minimum": "预计节省量未达到门槛。",
    "wait_limit": "预计执行时间超出等待预算。",
    "no_eligible_route": "没有同时符合授权、证据和预算要求的路线。",
    "no_eligible_worker": "没有合格的执行模型。",
}


def _pin(db: sqlite3.Connection, key: str, intent: str, save: Json | None = None) -> Json | None:
    if db.execute("SELECT 1 FROM jobs WHERE submit_key=?", (key,)).fetchone():
        raise ValueError("key_conflict")
    if save is not None:
        db.execute(
            "CREATE TABLE IF NOT EXISTS optimized_plans_v1("
            "submit_key TEXT PRIMARY KEY,intent TEXT NOT NULL, snapshot BLOB NOT NULL, checksum TEXT NOT NULL)"
        )
        db.execute(
            "INSERT INTO optimized_plans_v1 VALUES (?,?,?,?) ON CONFLICT(submit_key) DO NOTHING",
            (key, intent, encode_json(save), sha([key, intent, save])),
        )
    elif not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='optimized_plans_v1'"
    ).fetchone():
        return None
    row = db.execute(
        "SELECT intent,snapshot,checksum FROM optimized_plans_v1 WHERE submit_key=?", (key,)
    ).fetchone()
    if not row:
        return None
    if row["intent"] != intent:
        raise ValueError("key_conflict")
    try:
        snapshot = json.loads(row["snapshot"])
        if not isinstance(snapshot, dict) or row["checksum"] != sha([key, intent, snapshot]):
            raise ValueError
    except (ValueError, TypeError, RecursionError):
        raise ValueError("optimized_evidence_changed") from None
    return snapshot


def _manifest(p: Json, kind: str, part: Json, intent: str, option: Json) -> Json:
    stages = {
        name: dict(type=kind, route=option["lead_route" if name == "lead" else "route"])
        for name in option["stages"]
    }
    budget = dict(max_attempts=len(stages), max_output_tokens=option["max_output_tokens"])
    if "stop_after_tokens" in p:
        budget["stop_after_tokens"] = p["stop_after_tokens"]
    return dict(
        schema=cascade_plan.SCHEMA,
        id="opt-" + intent[:56],
        parts=[part],
        replayable=True,
        stages=stages,
        budget=budget,
    )


def _check(actual: str | None, approved: str | None) -> None:
    if approved is not None and actual != approved:
        raise ValueError("stale_optimized_plan")


def _cost_note(option: Json, required: int | None) -> str:
    note = ""
    if reserve := option.get("host_reserve_tokens"):
        note += f"已计入宿主协调与复核预留 {reserve:,} Token。"
    if required is not None:
        note += f"策略要求至少节省 {required:,} Token。"
    return note


def _retain(result: Json, approved: str | None) -> Json:
    _check(None, approved)
    msg = _HOLD_REASONS.get(result["reason"], "") + "建议由主模型处理"
    if result.get("candidates"):
        option = result["candidates"][0]
        cost = option["estimated_total_tokens"]
        msg = (
            f"预计独做 {result['solo_tokens']:,} Token，最低委派合计 {cost:,} Token。"
            + _cost_note(option, result.get("required_savings_tokens"))
            + msg
        )
    return dict(result, state="retain_main", delegate=False, selected=None, token_summary=msg)


def _local(
    project: Project,
    q: Queue,
    intent: str,
    base: Json,
    key: str,
    kind: str,
    text: str,
    expected: str | None,
    route: str | None,
    approved: str | None,
    preview: bool,
) -> Json:
    project.policy(kind, route)
    job = prepare_text(
        profile=LOCAL_PROFILE, capability=kind, key=key, text=text, expected_sha256=expected
    )
    _check(intent, approved)
    out = dict(
        base,
        delegate=True,
        selected=job.route,
        plan_sha256=intent,
        reason="deterministic_tool",
        state="preview",
        token_summary="本地工具 0 Token",  # noqa: S106 - token summary text, not a secret
        estimated_external_tokens=0,
    )
    if preview:
        return out
    task = q.submit(job)
    if q.inspect(task)["state"] == "pending":
        try:
            run_job(q, task, None)
        except ValueError as e:
            if str(e) != "not_pending":
                raise
    row = q.inspect(task, show_artifact=True)
    out.update(receipt(row))
    out["schema"] = _SCHEMA
    if row["state"] == "accepted":
        body = row["artifact"]
        proof = (row["attempts"][-1]["observation"] or {}) if row["attempts"] else {}
        if (
            not isinstance(body, str)
            or digest(body) != row["artifact_sha256"]
            or row["artifact_sha256"] != proof.get("artifact_sha256")
            or expected is not None
            and digest(body) != expected
            or not verified(kind, text, body)
        ):
            raise ValueError("optimized_evidence_changed")
        out["untrusted_artifact"] = body
    return out


def _outcome(q: Queue, result: Json, report: Json, *, record: bool) -> None:
    selected, cost = result["selected"], report["cost"]
    result.update(cascade.compact(report))
    result.update(
        schema=_SCHEMA, plan_sha256=result["approval"], cascade_sha256=report["plan_sha256"]
    )
    if (
        record
        and report["state"] in ("accepted", "failed")
        and cost["attempts"]
        and not cost["unverified_models"]
        and not cost["unsettled_attempts"]
    ):
        result["forecast"] = forecast.record(
            q,
            plan_sha=result["approval"],
            cohort=selected["cohort"],
            state=report["state"],
            raw_external_tokens=selected["raw_external_tokens"],
            estimated_external_tokens=selected["estimated_external_tokens"],
            estimated_main_tokens=selected["estimated_main_tokens"],
            actual_external_tokens=cost["total_tokens"],
            attempts=cost["attempts"],
            failed_attempts=cost["failed_attempts"],
            repairs=cost["by_stage"]["repair"]["attempts"],
            takeovers=cost["takeover_cost"]["attempts"],
        )


def optimize(
    project: Project,
    queue: Queue,
    policy: Json,
    *,
    key: str,
    kind: str,
    text: str,
    contract: str | None,
    expected_sha256: str | None,
    preview: bool,
    approved: str | None,
    retry: bool = False,
    route: str | None = None,
    origin: str = "cli",
    pin_only: bool = False,
    inspect_only: bool = False,
    recover_forecast: bool = False,
) -> Json:
    if (
        not identifier(key)
        or not identifier(kind)
        or route is not None
        and not identifier(route)
        or origin not in ("cli", "mcp", "workflow")
        or type(pin_only) is not bool
        or type(inspect_only) is not bool
        or type(recover_forecast) is not bool
        or recover_forecast
        and not inspect_only
        or (pin_only or inspect_only)
        and (origin != "workflow" or approved is None)
        or pin_only
        and not preview
        or inspect_only
        and (preview or kind in LOCAL_TYPES)
        or type(retry) is not bool
        or type(preview) is not bool
    ):
        raise ValueError("invalid_optimization_request")
    p = policy_for(policy)
    managed_cli = p.get("allow_managed_cli", False)
    if origin == "mcp" and managed_cli:
        raise ValueError("optimized_api_required")
    extra: Json = {"managed_cli": True} if managed_cli else {}
    project.require_current()
    shape = grade(
        kind,
        text,
        contract=contract,
        expected_sha256=expected_sha256,
        effect=p["effect"],
        requires_tools=p["requires_tools"],
        requires_persistent=p["requires_persistent"],
    )
    stat = queue.path.stat()
    intent = sha(
        [
            _SCHEMA,
            str(project.root.resolve()),
            project.generation,
            str(queue.path.resolve()),
            stat.st_dev,
            stat.st_ino,
            key,
            origin,
            kind,
            route,
            retry,
            digest(text),
            contract,
            expected_sha256,
            p,
        ]
    )
    base: Json = dict(schema=_SCHEMA, type=kind, grade=shape, preview=preview)
    if not shape["eligible"]:
        return _retain(dict(base, reason=shape["reason"]), approved)
    if kind in LOCAL_TYPES:
        if retry or origin == "mcp":
            raise ValueError("invalid_optimized_action")
        return _local(
            project, queue, intent, base, key, kind, text, expected_sha256, route, approved, preview
        )
    if shape["input_bytes"] > MAX_BRIEF_BYTES - 256:
        return _retain(dict(base, reason="input_limit"), approved)
    part: Json = {"id": "result", "text": text}
    if contract:
        part["acceptance"] = json.loads(contract)
    else:
        part["expected_sha256"] = expected_sha256
    with queue.read() as db:
        pin = _pin(db, key, intent)
    if pin is None:
        if inspect_only:
            raise ValueError("optimized_plan_not_pinned")
        decision = recommend(project, queue, p, kind, shape, route, retry)
        best = decision["selected"]
        if not best:
            # The same intent might have acquired the last slot during preflight.
            with queue.read() as db:
                pin = _pin(db, key, intent)
            if not pin:
                return _retain({**base, **decision}, approved)
        else:
            data = _manifest(p, kind, part, intent, best)
            plan = cascade_plan.compile_plan(project, queue, data, **extra)
            approval = sha([intent, plan.sha, best, decision["solo_tokens"]])
            _check(approval, approved)
            pin = {
                k: decision[k] for k in ("selected", "solo_tokens", "solo_source", "pool", "reason")
            }
            pin.update(approval=approval, cascade_sha256=plan.sha)
            if preview and not pin_only:
                base.update(candidates=decision["candidates"], excluded=decision["excluded"])
            else:
                with queue.write() as db:
                    pin = _pin(db, key, intent, pin)
    if pin is None:
        raise ValueError("optimization_unavailable")
    _check(pin["approval"], approved)
    best = pin["selected"]
    data = _manifest(p, kind, part, intent, best)
    plan = cascade_plan.compile_plan(project, queue, data, **extra)
    if pin["cascade_sha256"] != plan.sha or pin["approval"] != sha(
        [intent, plan.sha, best, pin["solo_tokens"]]
    ):
        raise ValueError("optimized_evidence_changed")
    result: Json = dict(
        base,
        **pin,
        delegate=True,
        plan_sha256=pin["approval"],
        state="preview",
        id=plan.id,
        stages=[s.describe() for s in plan.stages],
    )
    result.update(savings_gate(p, pin["solo_tokens"]))
    executor = "执行器（含计划内接管）" if "lead" in best["stages"] else "执行器"
    result["token_summary"] = (
        f"预计独做 {pin['solo_tokens']:,} Token，委派合计 {best['estimated_total_tokens']:,} Token，"
        f"其中宿主开销 {best['estimated_main_tokens']:,} Token，"
        f"{executor} {best['estimated_external_tokens']:,} Token，"
        f"预计节省 {pin['solo_tokens'] - best['estimated_total_tokens']:,} Token。"
        + _cost_note(best, result.get("required_savings_tokens"))
    )
    if preview:
        result.pop("approval")
        return result
    if origin in ("cli", "workflow") and not inspect_only:
        print(
            json.dumps(
                dict(
                    type=kind,
                    executor=plan.stages[0].binding.kind,
                    pool=pin["pool"],
                    models=[s.binding.model for s in plan.stages],
                    estimated_wait_ms=best["estimated_wait_ms"],
                    max_attempts=len(plan.stages),
                ),
                ensure_ascii=False,
            ),
            file=sys.stderr,
            flush=True,
        )
    report = cascade.cascade(
        project, queue, data, approved=plan.sha, execute=not inspect_only, optimized=True, **extra
    )
    _outcome(queue, result, report, record=not inspect_only or recover_forecast)
    result.pop("approval")
    if result["state"] == "accepted":
        result["untrusted_artifact"] = cascade.cascade(
            project, queue, data, approved=plan.sha, part="result", **extra
        )["untrusted_artifact"]
    return result
