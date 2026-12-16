"""Non-reserving comparison against doing the work in the host model."""

import argparse
from collections.abc import Callable
from decimal import Decimal
from pathlib import Path
from typing import Any

from .evidence import MIN_QUALITY_SAMPLES, Advice
from .inheritance import WARNING
from .model_profiles import group_for
from .project import Project, load_project
from .queue import Queue
from .registry import SCOPES
from .routing import identifier
from .selection import history_reader
from .windows import UNITS
from .worker import Binding, ToolSupervision, read_config

SCHEMA = "agent-dispatch.delegation/v1"
_FLAGS = {"allow_external", "independent_check", "requires_tools", "requires_persistent"}
_LIMITS = {"solo_tokens", "input_tokens", "output_tokens", "max_wait_ms"}
_HOST = {"coordination_tokens", "acceptance_tokens", "wait_ms"}
_EXTERNAL = {"context_tokens", "failure_bps", "rework_bps", "rework_tokens", "external"}
_BPS = 10_000
_OBJECTIVES = ("main_tokens", "total_tokens")


def _number(value: object, low: int = 0, high: int = 10**15) -> bool:
    return type(value) is int and low <= value <= high


def _amounts(data: object) -> bool:
    return (
        isinstance(data, dict)
        and data.keys() <= set(UNITS)
        and all(v is None or _number(v) for v in data.values())
    )


def _validate(data: object) -> dict[str, Any]:
    if (
        not isinstance(data, dict)
        or data.keys() - {"min_first_pass_bps", "objective"}
        != _FLAGS | _LIMITS | {"schema", "scope", "effect", "budget", "routes"}
        or data["schema"] != SCHEMA
        or data.get("objective", "main_tokens") not in _OBJECTIVES
        or data["scope"] not in ("local", *SCOPES)
        or data["effect"] not in ("read_only", "unknown", "write")
        or any(type(data[k]) is not bool for k in _FLAGS)
        or any(not _number(data[k], 1) for k in _LIMITS)
        or not _number(data.get("min_first_pass_bps", 0), 0, _BPS)
        or not _amounts(data["budget"])
        or not isinstance(data["routes"], dict)
        or len(data["routes"]) > 132
    ):
        raise ValueError("invalid_delegation_policy")
    for name, row in data["routes"].items():
        if (
            not identifier(name)
            or not isinstance(row, dict)
            or row.keys() not in (_HOST, _HOST | _EXTERNAL)
            or any(not _number(row[k], 1) for k in _HOST)
        ):
            raise ValueError("invalid_delegation_estimate")
        if "external" in row and (
            not _number(row["context_tokens"], 1)
            or not _number(row["failure_bps"], 0, _BPS)
            or not _number(row["rework_bps"], 0, _BPS)
            or not _number(row["rework_tokens"])
            or not _amounts(row["external"])
        ):
            raise ValueError("invalid_delegation_estimate")
    return data


def _ceil(n: int, d: int) -> int:
    return (n + d - 1) // d


def _costs(
    policy: dict[str, Any],
    estimate: dict[str, Any],
    group: dict[str, Any],
    retry: bool,
    external_per_attempt: int | None,
) -> dict[str, Any]:
    # Infra failures are excluded from quality advice but still cost the host a takeover.
    samples = group.get("tasks", 0)
    failure = estimate.get("failure_bps", 0)
    rework = estimate.get("rework_bps", 0) if retry else 0
    observed_ms = None
    checks = group.get("verification", {})
    if samples:
        # A host review can itself be a takeover. Only automated verification
        # demonstrates that this route delivered without that extra host work.
        successes = (
            checks["verified"] - checks.get("locally_repaired", 0)
            if retry
            else checks["first_verified"]
        )
        failure = max(failure, _ceil((samples - successes) * _BPS, samples))
        if retry:
            rework = max(rework, _ceil(group["retries"] * _BPS, samples))
        if group["elapsed_ns"] is not None:
            observed_ms = _ceil(group["elapsed_ns"], group["attempts"] * 10**6)
    wait = max(estimate["wait_ms"], observed_ms or 0)
    accept = estimate["acceptance_tokens"]
    review = _ceil(rework * (estimate.get("rework_tokens", 0) + accept), _BPS)
    takeover = _ceil(failure * policy["solo_tokens"], _BPS)
    main = estimate["coordination_tokens"] + accept + review + takeover
    external_retry = external = total = None
    if external_per_attempt is not None:
        external_retry = _ceil(rework * external_per_attempt, _BPS)
        external = external_per_attempt + external_retry
        total = main + external
    return {
        "samples": samples,
        "first_pass": group.get("first_pass", 0),
        "accepted": group.get("accepted", 0),
        "first_verified": checks.get("first_verified", 0),
        "verified": checks.get("verified", 0),
        "retries": group.get("retries", 0),
        "failure_bps": failure,
        "rework_bps": rework,
        "coordination_tokens": estimate["coordination_tokens"],
        "acceptance_tokens": accept,
        "expected_rework_tokens": review,
        "expected_takeover_tokens": takeover,
        "estimated_main_tokens": main,
        "estimated_external_tokens_per_attempt": external_per_attempt,
        "expected_external_rework_tokens": external_retry,
        "estimated_external_tokens": external,
        "estimated_total_tokens": total,
        "estimated_total_tokens_delta": total - policy["solo_tokens"]
        if total is not None
        else None,
        "observed_ms_per_attempt": observed_ms,
        "estimated_wait_ms": wait * (1 + int(retry)),
    }


def _budget(
    policy: dict[str, Any],
    estimate: dict[str, Any],
    binding: Binding,
    gates: dict[str, Any],
    group: dict[str, Any],
    attempts: int,
    candidate: dict[str, Any],
) -> str | None:
    # Each dimension is independent. Never offset a cash or pool overrun with host savings.
    if gates["max_attempts"] - gates["reserved_total"] < attempts:
        return "insufficient_attempts"
    available = gates["quota"]["available"]
    if available is not None and available < attempts:
        return "insufficient_quota"
    cap, amounts = policy["budget"], estimate["external"]
    if (
        "requests" not in cap
        or amounts.keys() != cap.keys()
        or None in cap.values()
        or None in amounts.values()
        or not amounts["requests"]
    ):
        return "external_cost_unknown"
    if (binding.kind == "api" or binding.metered_cli) and binding.max_tokens < policy[
        "output_tokens"
    ]:
        return "output_limit"
    # Reserve the actual configured output ceiling, not merely the hoped-for response size.
    required = policy["input_tokens"] + (binding.max_tokens or policy["output_tokens"])
    candidate["required_context_tokens"] = required
    candidate["context_tokens"] = estimate["context_tokens"]
    if estimate["context_tokens"] < required:
        return "context_limit"
    costs = {unit: value * attempts for unit, value in amounts.items()}
    measured = group["usage"]["total_tokens"]
    candidate["observed_tokens_per_attempt"] = (
        _ceil(measured, group["attempts"]) if measured is not None else None
    )
    if "tokens" in cap:
        if not binding.max_tokens:
            return "unbounded_cli_tokens"
        if measured is None:
            return "token_usage_unknown"
        costs["tokens"] = max(
            costs["tokens"], attempts * max(required, candidate["observed_tokens_per_attempt"])
        )
    candidate["estimated_external"] = costs
    for unit, value in costs.items():
        if value > cap[unit]:
            return f"budget_{unit}"
    for reading in gates["windows"].get("windows", {}).values():
        if reading["status"] == "unlimited":
            continue
        unit = reading["unit"]
        if unit not in costs or reading["remaining"] is None:
            return "window_cost_unknown"
        scale = 1 if unit in ("requests", "tokens") else 10**6
        if Decimal(costs[unit]) / scale > Decimal(reading["remaining"]):
            return f"window_budget_{unit}"
    return None


def _evaluate(
    candidate: dict[str, Any],
    policy: dict[str, Any],
    binding: Binding | None,
    gates: dict[str, Any],
    group: dict[str, Any],
    retry: bool,
    advice: Advice | None,
) -> str | None:
    if policy["requires_tools"] and (
        not binding or not isinstance(binding.supervision, ToolSupervision)
    ):
        return "tools_unavailable"
    estimate = policy["routes"].get(candidate["id"])
    if not estimate or ("external" in estimate) != bool(binding):
        return "missing_estimate"
    if group.get("model_mismatches"):
        return "model_mismatch"
    if group.get("uncertain") or group.get("review") or group.get("in_progress"):
        return "unresolved_history"
    external_per_attempt: int | None = 0
    if binding:
        if advice is None:
            raise ValueError("invalid_delegation")
        candidate["samples"] = group.get("tasks", 0)
        candidate["quality_samples"] = advice["samples"]
        if advice["reason"] in ("binding_model_changed", "model_unreported"):
            return advice["reason"]
        if (
            candidate["quality_samples"] < MIN_QUALITY_SAMPLES
            or group["verification"]["verified"] <= group["verification"].get("locally_repaired", 0)
            or group["elapsed_ns"] is None
        ):
            return "insufficient_history"
        if "min_first_pass_bps" in policy:
            # The host needs an autonomous first-pass delivery per job. Technical
            # failures, cancellations, retries and manual approvals remain in the denominator.
            first = group["verification"]["first_verified"]
            candidate.update(
                first_verified=first,
                observed_first_pass_bps=first * _BPS // group["tasks"],
                min_first_pass_bps=policy["min_first_pass_bps"],
            )
            if candidate["observed_first_pass_bps"] < policy["min_first_pass_bps"]:
                return "first_pass_below_minimum"
        if binding.kind == "cli":
            candidate["client"] = binding.session.client if binding.session else "generic"
        candidate["model"] = binding.model
        candidate["max_seconds_per_attempt"] = binding.timeout
        reason = _budget(policy, estimate, binding, gates, group, 1 + int(retry), candidate)
        if reason:
            return reason
        # Rank by expected usage only after checking the full output and retry ceilings.
        observed = candidate["observed_tokens_per_attempt"]
        if observed is None:
            if policy.get("objective") == "total_tokens":
                return "token_usage_unknown"
            external_per_attempt = None
        else:
            external_per_attempt = max(
                estimate["external"].get("tokens", 0),
                policy["input_tokens"] + policy["output_tokens"],
                observed,
            )
    else:
        candidate["estimated_external"] = {}
    candidate.update(_costs(policy, estimate, group, retry, external_per_attempt))
    if candidate["estimated_wait_ms"] > policy["max_wait_ms"]:
        return "wait_limit"
    return None


def _token_summary(result: dict[str, Any]) -> str:
    solo = f"预计独做 {result['solo_tokens']:,} Token"
    if not result["candidates"]:
        return f"{solo}，暂无合格路线，建议独做"
    best = result["candidates"][0]
    main = f"委派后主模型 {best['estimated_main_tokens']:,}"
    delta = best["estimated_total_tokens_delta"]
    if delta is None:
        cost = "执行器用量和合计未知"
    else:
        change = f"{'多' if delta > 0 else '少'} {abs(delta):,}" if delta else "持平"
        cost = (
            f"执行器 {best['estimated_external_tokens']:,}，"
            f"合计 {best['estimated_total_tokens']:,} Token（{change}）"
        )
    goal = "总量" if result["objective"] == "total_tokens" else "主模型用量"
    action = "委派" if result["delegate"] else "独做"
    return f"{solo}，{main}，{cost}。按{goal}建议{action}"


def decide(
    project: Project,
    queue: Queue,
    kind: str,
    policy: object,
    *,
    route: str | None = None,
    retry_on_reject: bool = False,
    continued_route: str | None = None,
    history: Callable[[], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """The caller must verify any previous transcript before passing continued_route."""
    strategy = _validate(policy)
    objective = strategy.get("objective", "main_tokens")
    if (
        not identifier(kind)
        or type(retry_on_reject) is not bool
        or any(x is not None and not identifier(x) for x in (route, continued_route))
    ):
        raise ValueError("invalid_delegation_request")
    result: dict[str, Any] = {
        "schema": "agent-dispatch.decision/v1",
        "preview": True,
        "live_probe": False,
        "type": kind,
        "delegate": False,
        "selected": None,
        "mode": "main",
        "pool": None,
        "scope": None,
        "objective": objective,
        "solo_tokens": strategy["solo_tokens"],
        "estimated_main_tokens": strategy["solo_tokens"],
        "estimated_external_tokens": 0,
        "estimated_total_tokens": strategy["solo_tokens"],
        "estimated_total_tokens_delta": 0,
        "measured_savings": None,
        "candidates": [],
        "excluded": [],
    }

    def retain(reason: str) -> dict[str, Any]:
        result["reason"] = reason
        result["token_summary"] = _token_summary(result)
        return result

    project.require_current()
    try:
        selection = project.policy(kind, route or continued_route)
        if selection is None:
            queue.require_executor_access("local")
    except ValueError as exc:
        return retain(str(exc))
    persistent = strategy["requires_persistent"]
    if selection:
        result.update(pool=selection.pool, scope=selection.scope)
        if not strategy["allow_external"]:
            return retain("external_not_approved")
        if strategy["scope"] != selection.scope:
            return retain("scope_mismatch")
        if selection.scope == "inherit":
            result["warning"] = WARNING
    else:
        result["scope"] = "local"
    if retry_on_reject and (not selection or kind == "vision"):
        return retain("invalid_retry_permission")
    if strategy["effect"] != "read_only":
        return retain("effect_requires_review")
    if not strategy["independent_check"]:
        return retain("independent_check_required")
    if persistent and (not continued_route or result["scope"] != "inherit"):
        return retain("persistent_adapter_unavailable")
    if continued_route and not persistent:
        return retain("continuation_not_requested")

    history = history or history_reader(queue)
    if selection:
        preview, first = selection.choose(queue, history=history)
        rows = preview["candidates"]
        result["excluded"] = [
            row for row in preview["excluded"] if row["reason"] not in ("unsupported", "other_pool")
        ]
    else:
        rows = [{"id": "local-" + kind, "kind": "local"}]
        first = None

    for row in rows:
        name = row["id"]
        binding = None
        if selection:
            binding = first if first and name == first.route else selection.registry.resolve(name)
        if persistent and (
            name != continued_route or not binding or not binding.session or not binding.inherits
        ):
            result["excluded"].append({"id": name, "reason": "continuation_mismatch"})
            continue
        fingerprint = binding.fingerprint if binding else None
        group = group_for(
            history(),
            capability=kind,
            route=name,
            kind=row["kind"],
            pool=result["pool"],
            binding_hash=fingerprint,
        )
        candidate = {"id": name, "mode": "persistent" if persistent else row["kind"]}
        reason = _evaluate(
            candidate,
            strategy,
            binding,
            row.get("budget", {}),
            group,
            retry_on_reject,
            row.get("advice"),
        )
        if reason:
            result["excluded"].append({**candidate, "reason": reason})
        else:
            result["candidates"].append(candidate)

    # Stable ties retain the project's (possibly adaptive) order within each mode.
    candidates = result["candidates"]
    metric = f"estimated_{objective}"
    candidates.sort(key=lambda c: (c[metric], c["estimated_wait_ms"], c["mode"] != "api"))
    if not candidates:
        reasons = {item["reason"] for item in result["excluded"]} - {"other_route"}
        return retain(reasons.pop() if len(reasons) == 1 else "no_eligible_route")
    best = candidates[0]
    if best[metric] >= strategy["solo_tokens"]:
        return retain("no_total_savings" if objective == "total_tokens" else "no_main_savings")
    result.update(
        selected=best["id"],
        mode=best["mode"],
        delegate=True,
        reason=f"lower_{metric}",
        estimated_main_tokens=best["estimated_main_tokens"],
        estimated_external_tokens=best["estimated_external_tokens"],
        estimated_total_tokens=best["estimated_total_tokens"],
        estimated_total_tokens_delta=best["estimated_total_tokens_delta"],
    )
    if persistent:
        result["persistence"] = "local_transcript"
    result["token_summary"] = _token_summary(result)
    return result


def add_delegation_commands(
    commands: "argparse._SubParsersAction[argparse.ArgumentParser]",
) -> None:
    parser = commands.add_parser("decide", help="离线比较主模型独做与授权路线的预计开销，不建单")
    parser.add_argument("--type", dest="kind", required=True)
    parser.add_argument("--policy", type=Path, required=True)
    parser.add_argument(
        "--objective", choices=_OBJECTIVES, help="仅本次预览按主模型或全部模型预计 token 比较"
    )
    parser.add_argument("--compact", action="store_true", help="仅看建议和最优方案的预计用量")
    parser.add_argument("--route")
    parser.add_argument("--retry-on-reject", action="store_true", help="按最多两次尝试预估")


def delegation_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "decide":
        return None
    policy = read_config(args.policy)
    if args.objective is not None:
        policy = _validate(policy) | {"objective": args.objective}
    result = decide(
        load_project(args.project),
        Queue(args.db),
        args.kind,
        policy,
        route=args.route,
        retry_on_reject=args.retry_on_reject,
    )
    if args.compact:
        result["schema"] = "agent-dispatch.decision-summary/v1"
        candidates = result.pop("candidates")
        result.pop("excluded")
        if candidates and not result["delegate"]:
            # Keep the cost of the declined route distinct from the selected solo plan.
            result["alternative"] = {
                k: candidates[0][k]
                for k in (
                    "id",
                    "estimated_main_tokens",
                    "estimated_external_tokens",
                    "estimated_total_tokens",
                    "estimated_total_tokens_delta",
                )
            }
    return result, True
