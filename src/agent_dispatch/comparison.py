"""Compare two already-executed jobs. Never start or retry either arm."""

import re
from typing import Any

from .evidence import _FIELDS, _Group
from .queue import Job, Queue, schema_features


def _contract(job: Job) -> tuple[object, ...]:
    return (
        job.brief,
        job.context,
        job.capability,
        job.expected_sha256,
        job.retry_on_reject,
        job.repair_json,
        job.acceptance,
        job.vision,
    )


def _side(queue: Queue, task: str, job: Job) -> dict[str, Any]:
    # Job specs are immutable. Only terminal results are usable, so an earlier
    # read cannot become stale while we collect the second side of the pair.
    with queue.read() as db:
        if job.repair_json:
            # Check the private repair source before trusting the summary flag.
            Queue._inspect(db, task)
        if (
            schema_features(db).has_decision
            and db.execute(
                "SELECT 1 FROM jobs WHERE task_id=? AND json_extract(decision,'$.probe')=1", (task,)
            ).fetchone()
        ):
            raise ValueError("comparison_probe")
        rows = db.execute(
            f"SELECT {_FIELDS} FROM jobs j JOIN attempts a USING(task_id) "  # noqa: S608
            "WHERE j.task_id=? ORDER BY a.rowid",
            (task,),
        ).fetchall()
    if not rows:
        raise ValueError("comparison_no_attempt")
    state = rows[0]["state"]
    if state not in ("accepted", "failed", "cancelled"):
        raise ValueError("comparison_not_terminal")
    stats = _Group()
    stats.add(rows)
    summary = stats.summary()
    # Only the configured model identifier can be shown. Provider replies
    # may contain arbitrary strings, including embedded credentials or URLs.
    model = job.requested_model
    if (
        not isinstance(model, str)
        or "://" in model
        or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:+\[\]-]{0,255}", model)
    ):
        model = None
    return {
        "task_id": task,
        "route": job.route,
        "kind": job.kind,
        "pool": job.pool,
        "requested_model": model,
        "state": state,
        "first_pass": bool(stats.first_pass),
        **({"locally_repaired": True} if stats.outcomes["locally_repaired"] else {}),
        "accepted": state == "accepted",
        **{
            key: summary[key]
            for key in (
                "attempts",
                "retries",
                "elapsed_ns",
                "usage",
                "coverage",
                "observed",
                "model_reports",
                "model_mismatches",
                "measured_cost",
                "diagnostics",
            )
        },
    }


def _delta(left: int | None, right: int | None) -> int | None:
    return None if left is None or right is None else right - left


def compare(queue: Queue, baseline: str, candidate: str) -> dict[str, Any]:
    """Deltas are candidate minus baseline. A token ratio is never a billing estimate."""
    if baseline == candidate:
        raise ValueError("comparison_same_task")
    first, second = queue.get_job(baseline), queue.get_job(candidate)
    if _contract(first) != _contract(second):
        raise ValueError("comparison_mismatch")
    left, right = _side(queue, baseline, first), _side(queue, candidate, second)
    sides = (left, right)
    tokens = left["usage"]["total_tokens"]
    change = _delta(tokens, right["usage"]["total_tokens"])
    ratio = None
    if (
        tokens
        and change is not None
        and left["requested_model"] == right["requested_model"]
        and all(
            side["accepted"]
            and side["requested_model"]
            and side["model_reports"] == side["attempts"]
            and not side["model_mismatches"]
            for side in sides
        )
    ):
        ratio = -change / tokens
    return {
        "schema": "agent-dispatch.comparison/v1",
        "capability": first.capability,
        "baseline": left,
        "candidate": right,
        "outcomes": {
            state: sum(s["state"] == state for s in sides)
            for state in ("accepted", "failed", "cancelled")
        },
        "elapsed_ns_delta": _delta(left["elapsed_ns"], right["elapsed_ns"]),
        "total_tokens_delta": change,
        "token_reduction_ratio": ratio,
    }
