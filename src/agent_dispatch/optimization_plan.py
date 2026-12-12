"""Operator policy, same-pool admission and bounded estimates for automatic dispatch."""

import hashlib
from fractions import Fraction
from math import ceil
from pathlib import Path
from typing import Any

from . import acceptance, forecast, strategy
from .evidence import MIN_QUALITY_SAMPLES
from .optimization_history import history
from .private_files import encode_json, read_regular
from .project import Project
from .providers import model_identifier
from .queue import Queue
from .routing import identifier
from .worker import Binding

Json = dict[str, Any]
SCHEMA = "agent-dispatch.optimize/v1"
_DEFAULTS: Json = {
    "coordination_tokens": 64,
    "acceptance_tokens": 32,
    "min_first_pass_bps": 9000,
    "min_final_bps": 9000,
    "requires_tools": False,
    "requires_persistent": False,
    "calibrate": True,
}
_REQUIRED = {
    "schema",
    "allow_external",
    "effect",
    "context_tokens",
    "max_attempts",
    "max_output_tokens",
    "max_wait_ms",
}
_OPTIONAL = {
    "solo_tokens",
    "allow_managed_cli",
    "min_savings_bps",
    "lead_route",
    "max_total_tokens",
    "stop_after_tokens",
} | _DEFAULTS.keys()


def sha(value: object) -> str:
    return hashlib.sha256(encode_json(value)).hexdigest()


def policy_for(raw: object) -> Json:
    error = "invalid_optimization_policy"
    if not isinstance(raw, dict) or not _REQUIRED <= raw.keys() <= _REQUIRED | _OPTIONAL:
        raise ValueError(error)
    p = _DEFAULTS | raw
    if (
        p["schema"] != SCHEMA
        or p["effect"] not in ("read_only", "unknown", "write")
        or "lead_route" in p
        and not identifier(p["lead_route"])
    ):
        raise ValueError(error)
    flags = {"allow_external", "requires_tools", "requires_persistent", "calibrate"}
    if "allow_managed_cli" in p:
        flags.add("allow_managed_cli")
    if any(type(p[k]) is not bool for k in flags):
        raise ValueError(error)
    for k in p.keys() - flags - {"effect", "schema", "lead_route"}:
        limit = 10000 if k.endswith("_bps") else 3 if k == "max_attempts" else 10**9
        if type(p[k]) is not int or not 1 <= p[k] <= limit:
            raise ValueError(error)
    return p


def load_policy(path: Path) -> Json:
    try:
        return policy_for(
            acceptance._json(read_regular(path, 16384, "invalid_optimization_policy").decode())
        )
    except (RecursionError, ValueError, OverflowError):
        raise ValueError("invalid_optimization_policy") from None


def _ceiling(q: Queue, gates: Json, cap: int, input_bytes: int) -> int:
    """Use configured output limits for admission, never expected generation length."""
    n = gates["max_attempts"] - gates["reserved_total"]
    available = gates["quota"]["available"]
    if available is not None:
        n = min(n, available)
    n = min(n, q.optimized_capacity(gates["pool"], cap + input_bytes + 256))
    return max(0, min(3, int(n)))


def _bounded(base: int, observed: int | None) -> int:
    if observed is None:
        return base
    return max(ceil(base * 4 / 5), min(base * 6 // 5, observed))


def savings_gate(policy: Json, solo: int) -> dict[str, int]:
    if "min_savings_bps" not in policy:
        return {}
    bps = policy["min_savings_bps"]
    return {"min_savings_bps": bps, "required_savings_tokens": (solo * bps + 9999) // 10000}


def _adjust(q: Queue, p: Json, shape: Json, option: Json, cohort: str, solo: int) -> None:
    """Apply one correction to raw estimates. No feedback can relax a hard gate."""
    learned = forecast.calibration(q, cohort, enabled=p["calibrate"])
    coord = _bounded(p["coordination_tokens"], learned["coordination_tokens"])
    review = _bounded(p["acceptance_tokens"], learned["acceptance_tokens"])
    raw = option["estimated_external_tokens"]
    checks = external = 0
    floor = shape["estimated_input_tokens"] + shape["estimated_output_tokens"]
    for cost in option["stage_costs"].values():
        reach = Fraction(cost["reach_numerator"], cost["reach_denominator"])
        checks += ceil(review * reach)
        cost["raw_tokens"] = cost["tokens"]
        cost["tokens"] = max(floor, (cost["tokens"] * learned["factor_bps"] + 9999) // 10000)
        cost["expected_tokens"] = ceil(reach * cost["tokens"])
        external += cost["expected_tokens"]
    # The median calibration can only shift the initial estimates by ±20%.
    # Charge only the gap to the observed upper tail, once for the entire plan.
    # The fallback allowance is separate: host supplements never include redo.
    reserve = max(0, learned.get("host_total_p90_tokens", 0) - coord - checks)
    if "host_total_p90_tokens" in learned:
        option["host_reserve_tokens"] = reserve
    main = coord + checks + reserve + option["expected_host_redo_tokens"]
    option.update(
        cohort=cohort,
        calibration=learned,
        raw_external_tokens=raw,
        coordination_tokens=coord,
        expected_acceptance_tokens=checks,
        estimated_main_tokens=main,
        estimated_external_tokens=external,
        estimated_total_tokens=main + external,
        estimated_total_tokens_delta=main + external - solo,
    )


def recommend(
    project: Project, q: Queue, p: Json, kind: str, shape: Json, route: str | None, retry: bool
) -> Json:
    result: Json = dict(
        delegate=False,
        selected=None,
        candidates=[],
        excluded=[],
        solo_tokens=p.get("solo_tokens"),
        solo_source="policy" if "solo_tokens" in p else "unknown",
    )

    def hold(reason: str) -> Json:
        return dict(result, reason=reason)

    if not shape["eligible"]:
        return hold(shape["reason"])
    if not p["allow_external"]:
        return hold("external_not_approved")
    try:
        policy = project.policy(kind, route)
    except ValueError as e:
        return hold(str(e))
    if policy is None or policy.scope != "brief":
        return hold("brief_api_required")
    result["pool"] = policy.pool
    preview, _ = policy.choose(q)
    excluded = result["excluded"]
    for x in preview["excluded"]:
        if x["reason"] not in ("other_pool", "other_route", "unsupported"):
            excluded.append(dict(route=x["id"], reason=x["reason"]))
    bindings: dict[str, Binding] = {}
    ceilings: dict[str, int] = {}
    limit = p["max_attempts"] if retry else 1
    for candidate in preview["candidates"]:
        name = candidate["id"]
        b = policy.registry.resolve(name)
        reason = None
        if b.kind == "cli" and p.get("allow_managed_cli") and not b.metered_cli:
            reason = "metered_cli_required"
        elif (
            b.kind != "api" and not (p.get("allow_managed_cli") and b.metered_cli)
        ) or not model_identifier(b.model):
            reason = "brief_api_required"
        elif b.max_tokens < shape["estimated_output_tokens"]:
            reason = "output_limit"
        elif b.max_tokens + shape["input_bytes"] + 256 > p["context_tokens"]:
            reason = "context_limit"
        elif not (n := _ceiling(q, candidate["budget"], b.max_tokens, shape["input_bytes"])):
            reason = "window_cost_unknown_or_insufficient"
        if reason:
            excluded.append(dict(route=name, reason=reason))
            continue
        bindings[name] = b
        ceilings[name] = 1 if b.metered_cli else min(limit, n)
    if not bindings:
        return hold("no_eligible_route")
    leader: str = p.get("lead_route", "")
    stats = history(q, kind, shape, bindings, leader)
    workers = []
    lead = None
    floor = shape["estimated_input_tokens"] + shape["estimated_output_tokens"]
    for name, binding in bindings.items():
        h = stats[name]
        if h.worker.blocked:
            excluded.append(dict(route=name, reason=h.worker.blocked))
            continue
        item = h.describe(binding, floor)
        item["max_attempts"] = ceilings[name]
        if name == leader:
            lead = item
        else:
            workers.append(item)
    solo = p.get("solo_tokens")
    if solo is None:
        if (
            not lead
            or lead["samples"] < MIN_QUALITY_SAMPLES
            or not lead["passed"]
            or not stats[leader].worker.tokens
        ):
            return hold("solo_baseline_unknown")
        # Do not inflate an observed solo baseline with the input heuristic.
        solo = stats[leader].worker.tokens // lead["samples"]
        if solo <= 0:
            return hold("solo_baseline_unknown")
        result.update(solo_tokens=solo, solo_source="lead_history")
    if not workers:
        return hold("no_eligible_worker")
    # Shared token windows must fit the largest output in a proposed chain.
    if lead:
        for worker in workers:
            worker["lead"] = worker.get("lead") if ceilings[leader] >= 2 else None
            worker["repair_lead"] = worker.get("repair_lead") if ceilings[leader] >= 3 else None
    estimates = strategy.choose(
        workers,
        lead=lead,
        solo_tokens=solo,
        coordination_tokens=p["coordination_tokens"],
        acceptance_tokens=p["acceptance_tokens"],
        max_attempts=limit,
        max_output_tokens=p["max_output_tokens"],
        max_wait_ms=p["max_wait_ms"],
        min_first_pass_bps=p["min_first_pass_bps"],
        min_final_bps=p["min_final_bps"],
    )
    excluded.extend(estimates["excluded"])
    eligible = result["candidates"]
    # A stricter savings gate must not reset existing cost evidence. The entire
    # policy (including this gate) remains part of the intent and approval.
    cost_policy = sha({k: v for k, v in p.items() if k != "min_savings_bps"})
    for option in estimates["candidates"]:
        chosen = bindings[option["route"]]
        if chosen.metered_cli:
            option.update(executor="cli", client="claude", output_cap_kind="request")
        cohort = sha(
            [
                SCHEMA,
                project.generation,
                cost_policy,
                kind,
                shape["complexity"],
                shape["verification"],
                chosen.fingerprint,
                option["stages"],
                bindings[leader].fingerprint if option["lead_route"] else None,
            ]
        )
        _adjust(q, p, shape, option, cohort, solo)
        cost_before_last = sum(
            option["stage_costs"][name]["tokens"] for name in option["stages"][:-1]
        )
        if (
            "stop_after_tokens" in p
            and cost_before_last >= p["stop_after_tokens"]
            or "max_total_tokens" in p
            and option["estimated_total_tokens"] > p["max_total_tokens"]
        ):
            excluded.append(
                dict(route=option["route"], stages=option["stages"], reason="budget_tokens")
            )
        else:
            eligible.append(option)
    if not eligible:
        return hold("budget_tokens" if estimates["candidates"] else estimates["reason"])
    eligible.sort(
        key=lambda x: (
            x["estimated_total_tokens"],
            x["estimated_wait_ms"],
            -x["final_bps"],
            -x["first_pass_bps"],
        )
    )
    best = eligible[0]
    result.update(savings_gate(p, solo))
    if best["estimated_total_tokens"] >= solo:
        return hold("no_total_savings")
    if solo - best["estimated_total_tokens"] < result.get("required_savings_tokens", 0):
        return hold("savings_below_minimum")
    return dict(result, delegate=True, selected=best, reason="lower_estimated_total_tokens")
