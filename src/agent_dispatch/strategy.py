"""Compare authorized single-pool strategies using observed conditional outcomes."""

from fractions import Fraction
from math import ceil
from typing import Any

from .evidence import MIN_QUALITY_SAMPLES
from .routing import identifier

Json = dict[str, Any]
_BPS = 10_000


def _number(value: object, low: int = 0, high: int = 2**63 - 1) -> bool:
    return type(value) is int and low <= value <= high


def _evidence(row: Json | None, *, initial: bool = False) -> str | None:
    if row is None:
        return "insufficient_history"
    if (
        not isinstance(row, dict)
        or any(not _number(row.get(k)) for k in ("samples", "passed", "retryable"))
        or row["passed"] + row["retryable"] > row["samples"]
        or initial
        and not _number(row.get("output_cap"), 1)
    ):
        return "invalid_history"
    if row["samples"] < MIN_QUALITY_SAMPLES or initial and not row["passed"]:
        return "insufficient_history"
    if not _number(row.get("tokens"), 1):
        return "token_usage_unknown"
    if not _number(row.get("wait_ms"), 1):
        return "timing_unknown"
    return None


def _estimate(
    worker: Json,
    lead: Json | None,
    stages: list[str],
    solo: int,
    coordination: int,
    acceptance: int,
) -> Json:
    # Never derive a conditional success rate from independent first attempts.
    reach = Fraction(1)
    passed = Fraction(0)
    external = checks = wait = worst_wait = output_cap = 0
    costs: Json = {}
    for stage in stages:
        source = lead if stage == "lead" else worker
        if source is None:
            raise ValueError("invalid_strategy")
        key = "repair_lead" if stage == "lead" and "repair" in stages else stage
        history = worker if stage == "worker" else worker.get(key)
        if not reach:
            return {"reason": "unreachable_stage", "stage": stage}
        reason = _evidence(history)
        if reason:
            return {"reason": reason, "stage": stage}
        if history is None:
            raise ValueError("invalid_history")
        tokens = max(source["tokens"], history["tokens"])
        delay = max(source["wait_ms"], history["wait_ms"])
        expected = ceil(reach * tokens)
        costs[stage] = {
            "reach_numerator": reach.numerator,
            "reach_denominator": reach.denominator,
            "reach_bps": int(reach * _BPS),
            "tokens": tokens,
            "expected_tokens": expected,
            "wait_ms": delay,
            **{k: history[k] for k in ("samples", "passed", "retryable")},
        }
        external += expected
        output_cap += source["output_cap"]
        checks += ceil(reach * acceptance)
        wait += ceil(reach * delay)
        worst_wait += delay
        passed += reach * Fraction(history["passed"], history["samples"])
        # Only replayable quality failures flow forward. All other failures
        # still count against delivery and incur expected host completion work.
        reach *= Fraction(history["retryable"], history["samples"])

    redo = ceil((1 - passed) * solo)
    main = coordination + checks + redo
    return {
        "stage_costs": costs,
        "max_output_tokens": output_cap,
        "worst_wait_ms": worst_wait,
        "estimated_wait_ms": wait,
        "final_bps": int(passed * _BPS),
        "coordination_tokens": coordination,
        "expected_acceptance_tokens": checks,
        "expected_host_redo_tokens": redo,
        "estimated_main_tokens": main,
        "estimated_external_tokens": external,
        "estimated_total_tokens": main + external,
        "estimated_total_tokens_delta": main + external - solo,
    }


def choose(
    workers: list[Json],
    *,
    lead: Json | None,
    solo_tokens: int,
    coordination_tokens: int,
    acceptance_tokens: int,
    max_attempts: int,
    max_output_tokens: int,
    max_wait_ms: int,
    min_first_pass_bps: int,
    min_final_bps: int,
    max_total_tokens: int | None = None,
) -> Json:
    """Rank already authorized, metered API workers. No execution or reservation."""
    if (
        not isinstance(workers, list)
        or not _number(solo_tokens, 1)
        or not _number(coordination_tokens)
        or not _number(acceptance_tokens)
        or not _number(max_attempts, 1, 3)
        or not _number(max_output_tokens, 1)
        or not _number(max_wait_ms, 1)
        or not _number(min_first_pass_bps, 0, _BPS)
        or not _number(min_final_bps, 0, _BPS)
        or max_total_tokens is not None
        and not _number(max_total_tokens, 1)
        or any(
            not isinstance(r, dict) or not identifier(r.get("route"))
            for r in workers + ([lead] if lead is not None else [])
        )
        or len({r["route"] for r in workers}) != len(workers)
    ):
        raise ValueError("invalid_strategy")
    candidates: list[Json] = []
    excluded: list[Json] = []
    for worker in workers:
        route = worker["route"]
        limit = worker.get("max_attempts", max_attempts)
        if not _number(limit, 0, 3):
            raise ValueError("invalid_strategy")
        reason = _evidence(worker, initial=True)
        if reason:
            excluded.append({"route": route, "reason": reason})
            continue
        first = worker["passed"] * _BPS // worker["samples"]
        if first < min_first_pass_bps:
            excluded.append(
                {"route": route, "reason": "first_pass_below_minimum", "first_pass_bps": first}
            )
            continue
        options = [["worker"], ["worker", "repair"]]
        if lead is not None and lead["route"] != route:
            options.extend([["worker", "lead"], ["worker", "repair", "lead"]])
        for stages in options:
            takeover = lead if "lead" in stages else None
            item: Json = {
                "route": route,
                "stages": stages,
                "lead_route": takeover["route"] if takeover else None,
                "max_attempts": len(stages),
                "first_pass_bps": first,
            }
            if len(stages) > min(limit, max_attempts):
                item["reason"] = "attempt_limit"
            elif takeover and (problem := _evidence(takeover, initial=True)):
                item.update(reason=problem, stage="lead")
            else:
                item.update(
                    _estimate(
                        worker,
                        takeover,
                        stages,
                        solo_tokens,
                        coordination_tokens,
                        acceptance_tokens,
                    )
                )
            if "reason" not in item:
                if item["max_output_tokens"] > max_output_tokens:
                    item["reason"] = "output_limit"
                elif item["worst_wait_ms"] > max_wait_ms:
                    item["reason"] = "wait_limit"
                elif item["final_bps"] < min_final_bps:
                    item["reason"] = "final_below_minimum"
                elif (
                    max_total_tokens is not None
                    and item["estimated_total_tokens"] > max_total_tokens
                ):
                    item["reason"] = "budget_tokens"
            (excluded if "reason" in item else candidates).append(item)
    # Python's stable sort preserves the approved project order as the final tie breaker.
    candidates.sort(
        key=lambda c: (
            c["estimated_total_tokens"],
            c["estimated_wait_ms"],
            -c["final_bps"],
            -c["first_pass_bps"],
        )
    )
    selected = None
    if not candidates:
        reasons = {row["reason"] for row in excluded}
        reason = reasons.pop() if len(reasons) == 1 else "no_eligible_route"
    elif candidates[0]["estimated_total_tokens"] >= solo_tokens:
        reason = "no_total_savings"
    else:
        selected = candidates[0]
        reason = "lower_estimated_total_tokens"
    return {
        "delegate": selected is not None,
        "reason": reason,
        "selected": selected,
        "candidates": candidates,
        "excluded": excluded,
    }
