"""Quality evidence for an already scoped route. No discovery, I/O, grants or dispatch."""

from math import ceil
from typing import Any

from .evidence import MIN_QUALITY_SAMPLES, Advice, _suggest
from .queue import digest

_EXPLANATIONS = {
    "deterministic_local": "使用固定的本机工具，不参与外部路线调序。",
    "binding_model_changed": "记录中的请求模型与当前绑定不一致，暂停归因和调序。",
    "model_mismatch": "上游回报的模型与请求不符，暂停调序并核对实际路线。",
    "model_unreported": "部分计量尝试未回报模型，暂时无法核实，维持原优先级。",
    "unresolved": "存在运行中、待复核或待核实的工单，维持原优先级。",
    "insufficient_samples": f"可独立判断首轮质量的工单不足 {MIN_QUALITY_SAMPLES} 张，维持原优先级。",
    "delivery_risk": "存在技术失败或人工拒收记录，暂停上调。",
    "timing_unknown": "执行耗时记录不完整，暂停上调。",
    "consistent_first_pass": f"至少 {MIN_QUALITY_SAMPLES} 张可判定工单全部首轮自动验收通过，建议优先一档。",
    "low_first_pass": f"至少 {MIN_QUALITY_SAMPLES} 张可判定工单，首轮自动验收通过率低于 80%，建议后移一档。",
    "hold": "首轮自动验收通过率至少 80%，仍有未首轮通过的工单，维持原优先级。",
}


def _adjustment(
    group: dict[str, Any], signals: dict[str, Any], kind: str, model: str | None
) -> Advice:
    samples = signals.get("quality_samples", 0)
    unresolved = any(group.get(key) for key in ("in_progress", "review", "uncertain"))
    answer = _suggest(
        samples,
        signals.get("first_verified", 0),
        unresolved=unresolved,
        mismatch=bool(group.get("model_mismatches")),
    )
    if kind == "local":
        return dict(samples=samples, reason="deterministic_local", priority_delta=0)
    if not group:
        return answer
    if signals.get("mixed_models") or signals.get("model_sha256") != (
        digest(model) if model else None
    ):
        return dict(samples=0, reason="binding_model_changed", priority_delta=0)
    if answer["reason"] in ("model_mismatch", "unresolved"):
        return answer
    if (kind == "api" or kind == "cli" and group.get("coverage", {}).get("total_tokens")) and group[
        "model_reports"
    ] != group["attempts"]:
        return dict(samples=samples, reason="model_unreported", priority_delta=0)
    if answer["priority_delta"] < 0:
        # Technical failures are not wrong answers but must never boost a route.
        if signals.get("technical_failures") or signals.get("manual_rejected"):
            return dict(samples=samples, reason="delivery_risk", priority_delta=0)
        if group["elapsed_ns"] is None:
            return dict(samples=samples, reason="timing_unknown", priority_delta=0)
    return answer


def group_for(
    summary: dict[str, Any],
    *,
    capability: str,
    route: str,
    pool: str | None,
    kind: str,
    binding_hash: str | None,
) -> dict[str, Any]:
    """Use exactly the same evidence for adaptive ranking and delegation estimates."""
    return next(
        (
            row
            for row in summary["groups"]
            if row["capability"] == capability
            and row["route"] == route
            and row["pool"] == pool
            and row["kind"] == kind
            and row["binding_hash"] == binding_hash
        ),
        {},
    )


def execution_estimate(
    summary: dict[str, Any],
    *,
    capability: str,
    route: str,
    pool: str | None,
    kind: str,
    binding_hash: str | None,
    model: str | None,
) -> int | None:
    """Verified task median in ms, including retries, excluding queue and host time."""
    if not model or not binding_hash or kind not in ("api", "cli"):
        return None
    group = group_for(
        summary, capability=capability, route=route, pool=pool, kind=kind, binding_hash=binding_hash
    )
    signals = group.get("verification", {})
    if signals.get("model_sha256") != digest(model):
        return None
    value = signals.get("verified_task_median_ms")
    return value if type(value) is int else None


def _supervision_advice(
    signals: dict[str, Any], limits: dict[str, Any], stops: int
) -> dict[str, Any]:
    """Compare observed startup and explicit thinking with existing limits only."""
    evidence = signals.get("verified_progress", {})
    metrics: dict[str, Any] = {}
    for key, limit in (
        ("first_output_ms", ceil(1000 * limits["progress_timeout"])),
        ("reasoning_chars", limits["reasoning_limit"]),
    ):
        metric = evidence.get(key, {})
        n, high, p90 = metric.get("samples", 0), metric.get("max"), metric.get("p90")
        if signals.get("verified_task_median_ms") is None or n < MIN_QUALITY_SAMPLES:
            reason = "insufficient_history"
        elif p90 is None or high is None:
            reason = "incomplete_progress"
        elif high > limit or (key == "first_output_ms" and high == limit):
            reason = "inconsistent_progress"
        else:
            reason = "near_limit" if p90 * 5 >= limit * 4 else "observed"
        metrics[key] = {
            "samples": n,
            "limit": limit,
            "p90": p90 if reason in ("near_limit", "observed") else None,
            "reason": reason,
        }
    if any(m["reason"] == "near_limit" for m in metrics.values()):
        note = "首过样本已接近部分上限，建议核对停止记录，先试拆分任务。"
    elif stops:
        note = "有监督中止记录，请核对失败阶段和上游状态。"
    elif any(m["p90"] is None for m in metrics.values()):
        note = "证据不足的指标保持未知。"
    else:
        note = "首过样本未接近上限，建议维持当前配置。"
    return {
        **metrics,
        "applied": False,
        "note": note + "首个有效正文用时不能推断后续最长无进展间隔。",
    }


def profile_for(
    summary: dict[str, Any],
    *,
    capability: str,
    route: str,
    pool: str | None,
    kind: str,
    binding_hash: str | None,
    model: str | None,
    supervision: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """An executor profile is scoped to one registered configuration and capability."""
    group = group_for(
        summary, capability=capability, route=route, pool=pool, kind=kind, binding_hash=binding_hash
    )
    signals = group.get("verification", {})
    adjustment = _adjustment(group, signals, kind, model)
    if adjustment["reason"] == "binding_model_changed":
        # An inconsistent journal cannot attribute even cost totals to this model.
        group, signals = {}, {}
    samples = signals.get("quality_samples", 0)
    first = signals.get("first_verified", 0)
    verified = signals.get("verified", 0)
    attempts = group.get("attempts", 0)
    elapsed = group.get("elapsed_ns")
    unresolved = sum(group.get(k, 0) for k in ("review", "uncertain", "in_progress"))
    usage = group.get("usage", {})
    total = usage.get("total_tokens")
    completion, reasoning = usage.get("completion_tokens"), usage.get("reasoning_tokens")
    stalls = sum(
        row["count"]
        for row in group.get("diagnostics", [])
        if row["code"] in ("reasoning_limit", "progress_timeout")
    )
    return {
        "tasks": group.get("tasks", 0),
        "attempts": attempts,
        "unresolved": unresolved,
        "identity": {
            "reported_attempts": group.get("model_reports", 0),
            "mismatches": group.get("model_mismatches", 0),
        },
        "quality": {
            "samples": samples,
            "first_verified": first,
            "first_verified_bps": 10_000 * first // samples if samples else None,
            "verified": verified,
            "verified_after_retry": signals.get("verified_after_retry", 0),
            "locally_repaired": signals.get("locally_repaired", 0),
            "verified_bps": 10_000 * verified // samples if samples else None,
            "manual_approved": signals.get("manual_approved", 0),
            "manual_rejected": signals.get("manual_rejected", 0),
            "technical_failures": signals.get("technical_failures", 0),
            "cancelled": group.get("cancelled", 0),
            "retries": group.get("retries", 0),
        },
        "cost": {
            "accepted": group.get("accepted", 0),
            "elapsed_samples": group.get("coverage", {}).get("elapsed_ns", 0),
            "elapsed_ns": elapsed,
            "task_execution_p95_ns": signals.get("task_execution_p95_ns"),
            "verified_timing_samples": signals.get("verified_timing_samples", 0),
            "verified_task_median_ms": signals.get("verified_task_median_ms"),
            "total_token_samples": group.get("coverage", {}).get("total_tokens", 0),
            "observed_total_tokens": group.get("observed", {}).get("total_tokens"),
            "total_tokens": total,
            "tokens_per_accepted": group.get("tokens_per_accepted"),
            "tokens_per_verified": total / verified
            if total is not None and verified and not unresolved
            else None,
            "prompt_tokens": usage.get("prompt_tokens"),
            "completion_tokens": completion,
            "reasoning_tokens": reasoning,
            "reasoning_share_bps": 10_000 * reasoning // completion
            if completion and reasoning is not None
            else None,
            "measured_cost": None,
        },
        "progress": group.get("progress", {}),
        "supervision_stops": stalls,
        "supervision_advice": _supervision_advice(signals, supervision, stalls)
        if kind == "api" and supervision
        else None,
        "advice": adjustment,
        "explanation": _EXPLANATIONS[adjustment["reason"]],
        "diagnostics": group.get("diagnostics", []),
    }
