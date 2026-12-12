"""Account for every admitted attempt, including unsuccessful and unsettled work."""

import re
from collections import Counter, defaultdict
from typing import Any

from .providers import model_identifier
from .routing import identifier
from .token_usage import TOKEN_FIELDS, valid_counter, validated_executor_usage

Json = dict[str, Any]
_STAGES = ("worker", "repair", "lead")
_UNKNOWN = dict(host_tokens=None, human_ms=None, measured_cost=None, quota_consumed=None)


def _stats(rows: list[Json]) -> Json:
    attempts = len(rows)
    coverage: Counter[str] = Counter()
    known: Counter[str] = Counter()
    for row in rows:
        coverage.update(row["metrics"].keys())
        known.update(row["metrics"])
    return {
        "attempts": attempts,
        "passed": sum(row["passed"] for row in rows),
        "failed_attempts": sum(row["failed"] for row in rows),
        "unsettled_attempts": sum(not row["settled"] for row in rows),
        "unverified_models": sum(not row["model_verified"] for row in rows),
        "invalid_usage": sum(row["invalid_usage"] for row in rows),
        "output_cap": sum(row["output_cap"] for row in rows),
        **{
            k: known[k] if coverage[k] == attempts else None for k in ("elapsed_ns", "total_tokens")
        },
        "known": dict(known),
        "coverage": {k: coverage[k] for k in ("elapsed_ns", *TOKEN_FIELDS)},
    }


def summarize(rows: list[Json]) -> Json:
    """Input is a verified queue projection, never arbitrary model-returned labels."""
    all_rows: list[Json] = []
    stages: dict[str, list[Json]] = {stage: [] for stage in _STAGES}
    pools: dict[str, list[Json]] = defaultdict(list)
    models: dict[str, dict[str, list[Json]]] = defaultdict(lambda: defaultdict(list))
    delegated = set()
    for row in rows:
        if (
            not isinstance(row, dict)
            or not identifier(row.get("part"))
            or row.get("stage") not in _STAGES
            or not identifier(row.get("pool"))
            or not model_identifier(row.get("model"))
            or type(row.get("passed")) is not bool
            or type(row.get("settled", True)) is not bool
            or type(row.get("model_verified", False)) is not bool
            or not valid_counter(row.get("output_cap"))
            or row["output_cap"] == 0
            or (row["passed"] and not row.get("settled", True))
        ):
            raise ValueError("invalid_cascade_cost")
        counters = validated_executor_usage(row.get("kind", "api"), row.get("usage"))
        metrics = dict(counters or {})
        if valid_counter(row.get("elapsed_ns")):
            metrics["elapsed_ns"] = row["elapsed_ns"]
        item = {
            "part": row["part"],
            "output_cap": row["output_cap"],
            "settled": row.get("settled", True),
            "passed": row["passed"],
            "failed": row.get("settled", True) and not row["passed"],
            "model_verified": row.get("model_verified", False),
            "invalid_usage": counters is None,
            "metrics": metrics,
        }
        all_rows.append(item)
        stages[row["stage"]].append(item)
        pools[row["pool"]].append(item)
        models[row["pool"]][row["model"]].append(item)
        if row["stage"] != "lead":
            delegated.add(row["part"])
    return {
        **_stats(all_rows),
        **_UNKNOWN,
        "by_stage": {stage: _stats(group) for stage, group in stages.items()},
        "by_pool": {pool: _stats(group) for pool, group in pools.items()},
        "by_model": {
            pool: {model: _stats(group) for model, group in entries.items()}
            for pool, entries in models.items()
        },
        "failed_cost": _stats([row for row in all_rows if row["failed"]]),
        "takeover_cost": _stats([row for row in stages["lead"] if row["part"] in delegated]),
    }


def _parts(report: Json) -> dict[str, str]:
    identity = report.get("lead_identity")
    if (
        report.get("schema") != "agent-dispatch.cascade-report/v1"
        or not identifier(report.get("id"))
        or not identifier(report.get("state"))
        or not isinstance(report.get("parts"), list)
        or not report["parts"]
        or not isinstance(report.get("cost"), dict)
        or (
            identity is not None
            and (
                not isinstance(identity, dict)
                or not identifier(identity.get("pool"))
                or not model_identifier(identity.get("model"))
            )
        )
        or any(
            not isinstance(report.get(k), str) or not re.fullmatch("[0-9a-f]{64}", report[k])
            for k in ("plan_sha256", "contract_sha256")
        )
    ):
        raise ValueError("invalid_cascade_report")
    parts: dict[str, str] = {}
    for item in report["parts"]:
        if (
            not isinstance(item, dict)
            or not identifier(item.get("id"))
            or not identifier(item.get("state"))
            or item["id"] in parts
        ):
            raise ValueError("invalid_cascade_report")
        parts[item["id"]] = item["state"]
    return parts


def token_breakdown(report: Json) -> Json:
    """Use the same attribution in pinned receipts and both sides of a comparison."""
    cost = report["cost"]
    identity = report.get("lead_identity")
    lead_tokens = None
    if identity is not None and not cost["unverified_models"]:
        # Count the approved model even if a worker or repair used that same binding.
        # A matching name on another pool is neither a known match nor a known saving.
        pool, model = identity["pool"], identity["model"]
        if not any(model in group for p, group in cost["by_model"].items() if p != pool):
            group = cost["by_model"].get(pool, {}).get(model)
            lead_tokens = group["total_tokens"] if group else 0
    return {
        "total_tokens": cost["total_tokens"],
        "known_tokens": cost["known"].get("total_tokens"),
        "metered_attempts": cost["coverage"]["total_tokens"],
        "lead_tokens": lead_tokens,
        "failed_tokens": cost["failed_cost"]["total_tokens"],
        "repair_tokens": cost["by_stage"]["repair"]["total_tokens"],
        "takeover_tokens": cost["takeover_cost"]["total_tokens"],
    }


def _side(report: Json, parts: dict[str, str]) -> Json:
    cost = report["cost"]
    accepted = sum(state == "accepted" for state in parts.values())
    if report["state"] == "accepted" and (
        accepted != len(parts) or cost["unsettled_attempts"] or cost["passed"] != accepted
    ):
        raise ValueError("invalid_cascade_report")
    lead = cost["by_stage"]["lead"]["attempts"]
    return {
        "id": report["id"],
        "plan_sha256": report["plan_sha256"],
        "state": report["state"],
        "accepted": accepted,
        "lead_only": bool(lead and lead == cost["attempts"]),
        "lead_attempts": lead,
        "repair_attempts": cost["by_stage"]["repair"]["attempts"],
        "takeover_attempts": cost["takeover_cost"]["attempts"],
        "unverified_models": cost["unverified_models"],
        **{k: cost[k] for k in ("attempts", "failed_attempts", "elapsed_ns")},
        **token_breakdown(report),
        **_UNKNOWN,
    }


def _change_text(delta: int | None) -> str:
    if delta is None:
        return "不可比"
    if not delta:
        return "持平"
    return f"增加 {delta:,}" if delta > 0 else f"减少 {-delta:,}"


def compare(left: Json, right: Json) -> Json:
    """Compare reports recomputed by the caller from the two pinned plans and queue."""
    a, b = _parts(left), _parts(right)
    if left["contract_sha256"] != right["contract_sha256"] or a.keys() != b.keys():
        raise ValueError("cascade_contract_mismatch")
    if left["plan_sha256"] == right["plan_sha256"] or left["id"] == right["id"]:
        raise ValueError("cascade_same_plan")
    baseline, candidate = _side(left, a), _side(right, b)
    both = left["state"] == right["state"] == "accepted"
    same_lead = bool(
        left.get("lead_identity") and left["lead_identity"] == right.get("lead_identity")
    )

    def delta(key: str) -> int | None:
        lvalue, rvalue = baseline[key], candidate[key]
        if not both or lvalue is None or rvalue is None:
            return None
        return int(rvalue) - int(lvalue)

    change = delta("lead_tokens") if same_lead else None
    total = delta("total_tokens")
    before, after = baseline["total_tokens"], candidate["total_tokens"]
    reduction = -total / before if total is not None and before else None
    if not both:
        summary = (
            f"未全部通过（基线 {baseline['accepted']}/{len(a)}，"
            f"候选 {candidate['accepted']}/{len(b)}），不比较 Token"
        )
    elif total is None:
        summary = "两组均通过，派工 Token 记录不全，不比较总量"
    else:
        summary = f"两组均通过，派工 {before:,} → {after:,} Token，{_change_text(total)}"
        if reduction:
            summary += f"（{abs(reduction):.1%}）" if abs(reduction) >= 0.001 else "（<0.1%）"
        summary += f"，主模型{_change_text(change)}"
    return {
        "schema": "agent-dispatch.cascade-comparison/v1",
        "contract_sha256": left["contract_sha256"],
        "baseline": baseline,
        "candidate": candidate,
        "joint_pass": both,
        "regressions": [p for p in a if a[p] == "accepted" and b[p] == "failed"],
        "improvements": [p for p in a if a[p] == "failed" and b[p] == "accepted"],
        "nonterminal_parts": [p for p in a if {a[p], b[p]} - {"accepted", "failed"}],
        "attempts_delta": delta("attempts"),
        "elapsed_ns_delta": delta("elapsed_ns"),
        "token_summary": summary,
        "total_tokens_delta": total,
        "total_reduction_ratio": reduction,
        "lead_tokens_delta": change,
        "lead_reduction_ratio": (
            -change / baseline["lead_tokens"]
            if change is not None and baseline["lead_tokens"]
            else None
        ),
        "savings_verified": False,
    }
