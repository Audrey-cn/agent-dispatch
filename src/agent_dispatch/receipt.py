"""Bounded task handoff. Only evidence needed for the next decision leaves this module."""

from typing import Any

from . import pool_identity
from .briefing import pending_brief
from .evidence import _DIAGNOSTICS, PROGRESS_FIELDS
from .recovery import for_receipt
from .token_usage import TokenMeter, validated_executor_usage

_NEXT = {
    "pending": "run",
    "running": "wait",
    "cancelling": "wait",
    "review": "review",
    "uncertain": "reconcile",
    "accepted": "deliver",
    "cancelled": "stop",
    "failed": "investigate",
}
_KNOWN = set(_DIAGNOSTICS) | {
    "reserved",
    "submitted",
    "verified",
    "approved",
    "count_mismatch",
    "local_mismatch",
    "invalid_local_input",
    "retry_scheduled",
    "invalid_config",
    "invalid_command",
    "missing_environment",
    "independent_review_required",
    "cancel_requested",
    "cancelled",
    "reconciled_without_acceptance",
    "execution_error",
    "pool_exhausted",
    "batch_required",
    "stale_baseline",
    "dependency_pending",
    "dependency_failed",
    "resource_busy",
    "pool_cooldown",
    "route_cooldown",
    "retry_budget_exhausted",
    "window_future",
    "window_expired",
    "window_exhausted",
    "window_unknown",
    "window_reset_due",
    "window_refreshing",
    "quota_expired",
    "quota_future",
    "quota_unknown",
    "quota_reset_due",
    "quota_reserve",
}


def _count(value: object) -> int | None:
    return value if type(value) is int and 0 <= value < 2**63 else None


def _sum(values: list[int | None]) -> int | None:
    if not values or None in values:
        return None
    return sum(value for value in values if value is not None)


def receipt(record: dict[str, Any]) -> dict[str, Any]:
    attempts = []
    durations = []
    meter = TokenMeter()
    for a in record["attempts"]:
        ob = a["observation"] or {}
        elapsed = _count(a["elapsed_ns"])
        usage = validated_executor_usage(record["kind"], ob.get("usage"))
        total = 0 if record["kind"] == "local" else (usage or {}).get("total_tokens")
        meter.add(total, local=record["kind"] == "local")
        durations.append(elapsed)
        row = {
            "state": a["state"],
            "reason": a["reason"] if a["reason"] in _KNOWN else "other" if a["reason"] else None,
            "elapsed_ns": elapsed,
            "total_tokens": total,
        }
        if a["state"] == "uncertain":
            row["attempt_id"] = a["attempt_id"]
        if ob.get("reported_success") is not None:
            row["reported_success"] = ob["reported_success"]
        if ob.get("exit_code") is not None:
            row["exit_code"] = ob["exit_code"]
        if ob.get("tool_receipt") in ("ok", "failed"):
            row["tool_receipt"] = ob["tool_receipt"]
        if ob.get("model") and record["requested_model"]:
            row["model_matches"] = ob["model"] == record["requested_model"]
        if ob.get("verification"):
            row["verification"] = ob["verification"]
        if ob.get("json_repair"):
            row["json_repair"] = ob["json_repair"]
        if ob.get("retry_after") is not None:
            row["retry_after"] = _count(ob["retry_after"])
        status = _count(ob.get("http_status"))
        if status is not None and 100 <= status <= 599:
            row["http_status"] = status
        if ob.get("progress"):
            row["progress"] = {
                k: _count(ob["progress"][k]) for k in PROGRESS_FIELDS if k in ob["progress"]
            }
        attempts.append(row)
    reason = record["events"][-1]["reason"]
    action = _NEXT[record["state"]]
    if record.get("blocked_by"):
        action = (
            "wait"
            if record["blocked_by"]
            in ("pool_busy", "pool_cooldown", "route_cooldown", "window_refreshing")
            else "check_budget"
        )
    if record.get("blocked_by") in pool_identity.ERRORS:
        action = "check_executor"
    elif record.get("blocked_by") in ("dependency_pending", "resource_busy"):
        action = "wait"
    elif record.get("blocked_by") in ("dependency_failed", "stale_baseline"):
        action = "investigate"
    elif record.get("blocked_by") == "batch_required":
        action = "resume_batch"
    if reason == "permission_required" and record["state"] == "failed":
        action = "request_permission"
    return {
        "schema": "agent-dispatch.receipt/v1",
        **{
            k: record[k]
            for k in (
                "task_id",
                "state",
                "kind",
                "route",
                "pool",
                "requested_model",
                "artifact_sha256",
                "context_bytes",
                "acceptance",
                "repair_json",
                "vision",
                "blocked_by",
                "cooldown_until",
            )
            if k in record
        },
        "reason": reason if reason in _KNOWN else "other",
        **pending_brief(record),
        **for_receipt(record),
        "revision": len(record["events"]),
        "next_action": action,
        "attempts": len(attempts),
        "elapsed_ns": _sum(durations),
        "total_tokens": meter.total_tokens if attempts else None,
        **({"token_summary": meter.summary()} if attempts else {}),
        "evidence": attempts,
    }
