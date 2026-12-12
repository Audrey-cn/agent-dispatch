"""Export one terminal queue job as a UAEK task-cost ledger."""

from typing import Any

from .routing import identifier
from .token_usage import validated_executor_usage


def _count(value: object) -> int | None:
    if value is not None and (type(value) is not int or not 0 <= value < 2**63):
        raise ValueError("ledger_invalid_count")
    return value


def _usage(kind: str, observation: dict[str, Any] | None) -> dict[str, int | None]:
    # Only the built-in local execution path is known never to use a model.
    default = 0 if kind == "local" else None
    usage = {
        "input_tokens": default,
        "cache_read_input_tokens": default,
        "cache_creation_input_tokens": default,
        "output_tokens": default,
    }
    if observation is not None and not isinstance(observation, dict):
        raise ValueError("ledger_invalid_snapshot")
    raw = observation.get("usage") if observation and kind in ("api", "cli") else None
    if kind == "cli":
        values = validated_executor_usage(kind, raw)
        if values is None:
            raise ValueError("ledger_invalid_usage")
        if not values or not isinstance(raw, dict):
            return usage
        created = raw["cache_creation_input_tokens"]
        return dict(
            input_tokens=values["prompt_tokens"] - values["cached_tokens"] - created,
            cache_read_input_tokens=values["cached_tokens"],
            cache_creation_input_tokens=created,
            output_tokens=values["completion_tokens"],
        )
    if raw is None:
        return usage
    if not isinstance(raw, dict):
        raise ValueError("ledger_invalid_usage")

    # API prompt counts include cache reads. A missing breakdown is not a cache miss.
    prompt = _count(raw.get("prompt_tokens"))
    cached = _count(raw.get("cached_tokens"))
    if prompt is not None and cached is not None:
        if cached > prompt:
            raise ValueError("ledger_invalid_usage")
        usage["input_tokens"] = prompt - cached
    usage["cache_read_input_tokens"] = cached
    usage["output_tokens"] = _count(raw.get("completion_tokens"))
    return usage


def _terminal_attempts(snapshot: dict[str, Any]) -> list[dict[str, Any]]:
    attempts = snapshot.get("attempts")
    if not attempts:
        # UAEK requires a real terminal attempt even for a cancelled task.
        raise ValueError("ledger_no_attempt")
    if not isinstance(attempts, list) or len(attempts) > 2:
        raise ValueError("ledger_invalid_attempts")
    for item in attempts:
        if (
            not isinstance(item, dict)
            or not identifier(item.get("attempt_id"))
            or item.get("task_id") != snapshot["task_id"]
        ):
            raise ValueError("ledger_invalid_snapshot")

    first = attempts[0]
    retryable = (
        snapshot.get("retry_on_reject") is True
        and snapshot["kind"] != "local"
        and first.get("state") == "failed"
        and first.get("reason") in ("missing_artifact", "digest_mismatch", "check_failed")
    )
    if len(attempts) == 2 and (not retryable or first["attempt_id"] == attempts[1]["attempt_id"]):
        raise ValueError("ledger_invalid_attempts")
    if attempts[-1].get("state") != snapshot["state"]:
        # Cancellation can win after rejection but before the next reservation.
        # Leave the real first attempt failed. Never synthesize a cancelled attempt.
        events = snapshot.get("events")
        if not (
            len(attempts) == 1
            and retryable
            and snapshot["state"] == "cancelled"
            and isinstance(events, list)
            and any(isinstance(e, dict) and e.get("reason") == "retry_scheduled" for e in events)
        ):
            raise ValueError("ledger_invalid_snapshot")
    return attempts


def task_ledger(snapshot: dict[str, Any]) -> dict[str, object]:
    """Use the route as arm, mixed cohort, and only a whitelist of cost evidence."""
    state = snapshot.get("state")
    if state not in ("accepted", "failed", "cancelled"):
        raise ValueError("ledger_not_terminal")
    kind, route, task = snapshot.get("kind"), snapshot.get("route"), snapshot.get("task_id")
    if kind not in ("api", "cli", "local") or not identifier(route) or not identifier(task):
        raise ValueError("ledger_invalid_snapshot")
    identity = {"task_id": task, "cohort": "mixed", "arm": route}
    return {
        "schema": "uaek.task-cost-ledger/v1",
        "tasks": [{**identity, "outcome": state}],
        "attempts": [
            {
                **identity,
                "attempt_id": item["attempt_id"],
                "status": "completed" if item["state"] == "accepted" else item["state"],
                "phase": "execution" if index == 0 else "recovery",
                "parent_attempt_id": None,
                "cost_scope": "exclusive",
                "usage": _usage(kind, item.get("observation")),
                "model_calls": 0 if kind == "local" else None,
                "elapsed_ns": _count(item.get("elapsed_ns")),
                "human_seconds": None,
                "measured_cost": None,
                "currency": None,
            }
            for index, item in enumerate(_terminal_attempts(snapshot))
        ],
    }
