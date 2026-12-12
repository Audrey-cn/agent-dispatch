"""Map trusted queue facts to a bounded host action. Never replay a task here."""

from typing import Any

from .evidence import _DIAGNOSTICS

_REASONS = {
    "permission_required": ("permission", "request_permission"),
    "auth_error": ("credentials", "check_credentials"),
    "rate_limited": ("limit", "check_pool"),
    "spawn_failed": ("client", "check_executor"),
    "http_error": ("service", "check_route"),
    "truncated": ("incomplete", "review_output_budget"),
    "missing_artifact": ("incomplete", "check_delivery"),
    "digest_mismatch": ("quality", "check_delivery"),
    "check_failed": ("quality", "check_delivery"),
    "model_mismatch": ("identity", "review"),
    "progress_timeout": ("stall", "check_progress"),
    "reasoning_limit": ("stall", "check_progress"),
    "missing_tool_receipt": ("tool", "check_effect"),
    "tool_failed": ("tool", "check_effect"),
    "receipt_lost": ("transport", "check_effect"),
    "network_error": ("transport", "check_effect"),
    "timeout": ("timeout", "check_effect"),
}


def guidance(record: dict[str, Any]) -> dict[str, str]:
    """State wins over diagnosis. Never translate an unknown effect into a retry."""
    state = record["state"]
    attempts = record["attempts"]
    event = record["events"][-1]["reason"]
    last = attempts[-1] if attempts else {}
    reason = last.get("reason") or event
    category, action = _REASONS.get(reason, ("other", "investigate"))
    if state == "uncertain":
        return dict(
            category=category,
            action="reconcile",
            hint="先核实上游是否仍在执行、扣额及工具效果。核实前不要重发。",
        )
    if state == "review":
        return dict(
            category="identity" if reason == "model_mismatch" else "review",
            action="review",
            hint="独立核对候选产物、模型身份和任务范围，再决定是否接收。",
        )
    if state in ("running", "cancelling"):
        return dict(category="in_progress", action="wait", hint="等待原单状态变化，不重复派工。")
    if state == "pending":
        return dict(
            category="pending",
            action="refresh_receipt",
            hint="先用 receipt 核实原单的最新额度、依赖和授权条件。",
        )
    if state == "accepted":
        return dict(category="complete", action="deliver", hint="取回已验收产物，避免重复执行。")
    if state == "cancelled" or event == "reconciled_without_acceptance":
        return dict(category="closed", action="stop", hint="原单已结束，没有可交付产物。")
    if event != reason:
        return dict(
            category="blocked",
            action="investigate",
            hint="核实最终事件和原授权，不能据上一次尝试继续执行。",
        )
    if last.get("observation") and reason == "check_failed":
        failed = last["observation"].get("verification", {}).get("failed", [])
        if failed and failed[0].get("reason") == "invalid_json":
            return dict(
                category="format",
                action="check_delivery",
                hint="JSON 无法解析。先检查格式，按原规则复验，不猜测缺失数据。",
            )
    hint = _DIAGNOSTICS.get(reason, _DIAGNOSTICS["other"])
    return dict(category=category, action=action, hint=hint)


def for_receipt(record: dict[str, Any]) -> dict[str, Any]:
    if record["state"] not in ("uncertain", "failed", "review"):
        return {}
    return {"recovery": guidance(record)}
