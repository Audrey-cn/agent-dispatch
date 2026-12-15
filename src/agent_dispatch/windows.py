"""Per-pool observations, independent of the local budget for execution attempts.

All operations use the caller's queue transaction. No provider reads happen here.
"""

import json
import re
import sqlite3
from decimal import Decimal
from typing import Any

from .quota import _timestamp
from .routing import identifier
from .token_usage import validated_executor_usage

UNITS = ("percent", "requests", "tokens", "credits", "CNY", "USD")
OPTIMIZED_LIMIT = "window_cost_unknown_or_insufficient"


def pin_optimized_costs(db: sqlite3.Connection, plan: str, costs: dict[str, int]) -> None:
    """Pin all stages with the first pending task. Pending tasks do not spend a window."""
    db.execute(
        "CREATE TABLE IF NOT EXISTS optimized_window_costs_v1("
        "plan_sha TEXT REFERENCES cascades(plan_sha), stage TEXT NOT NULL,"
        "token_charge INTEGER NOT NULL CHECK(token_charge>0), PRIMARY KEY(plan_sha,stage))"
    )
    db.executemany(
        "INSERT INTO optimized_window_costs_v1 VALUES(?,?,?) "
        "ON CONFLICT(plan_sha,stage) DO NOTHING",
        ((plan, stage, charge) for stage, charge in costs.items()),
    )
    saved = db.execute(
        "SELECT stage,token_charge FROM optimized_window_costs_v1 WHERE plan_sha=?", (plan,)
    )
    if dict(saved) != costs:
        raise ValueError("optimized_evidence_changed")


def _has_costs(db: sqlite3.Connection) -> bool:
    return bool(
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='optimized_window_costs_v1'"
        ).fetchone()
    )


def optimized_charge(db: sqlite3.Connection, task: str) -> int | None:
    if not _has_costs(db):
        return None
    row = db.execute(
        "SELECT token_charge FROM cascade_steps JOIN optimized_window_costs_v1 "
        "USING(plan_sha,stage) WHERE task=?",
        (task,),
    ).fetchone()
    return row[0] if row else None


def optimized_capacity(db: sqlite3.Connection, view: dict[str, Any], token_charge: int) -> int:
    """Fit up to three automatic steps against the same snapshot, without changing it."""
    if type(token_charge) is not int or token_charge <= 0:
        raise ValueError("invalid_window_cost")
    if view["reason"]:
        return 0
    limits: dict[str, int] = {}
    for r in view.get("windows", {}).values():
        if r["status"] == "unlimited":
            continue
        unit = r["unit"]
        if unit not in ("requests", "tokens") or r["remaining"] is None:
            return 0
        value = int(r["remaining"])
        limits[unit] = min(value, limits.get(unit, value))
    if not limits:
        return 3
    # As in quota.record, a late snapshot may omit work still in flight when it
    # was observed. Count each attempt once, including failures and other callers.
    observed = view["observed_at"]
    affected = (
        "WHERE a.pool=? AND (a.state IN ('running','uncertain') "
        "OR a.started_at>=? OR a.settled_at>=?)"
    )
    args = (view["pool"], observed, observed)
    if "tokens" not in limits:
        used = int(db.execute("SELECT count(*) FROM attempts a " + affected, args).fetchone()[0])  # noqa: S608
        return max(0, min(3, limits["requests"] - used))
    costed = _has_costs(db)
    join = (
        "LEFT JOIN cascade_steps s ON s.task=a.task_id "
        "LEFT JOIN optimized_window_costs_v1 c ON c.plan_sha=s.plan_sha AND c.stage=s.stage "
        if costed
        else ""
    )
    rows = db.execute(
        f"SELECT {'c.token_charge' if costed else 'NULL'}, a.observation, "  # noqa: S608
        "json_extract(j.spec,'$.kind') FROM attempts a JOIN jobs j ON j.task_id=a.task_id "
        f"{join}{affected}",
        args,
    )
    for reserved, observation, kind in rows:
        if "requests" in limits:
            limits["requests"] -= 1
            if limits["requests"] < 1:
                return 0
        try:
            data = json.loads(observation) if observation else {}
        except (TypeError, ValueError, RecursionError):
            return 0
        if not isinstance(data, dict):
            return 0
        measured = (validated_executor_usage(kind, data.get("usage")) or {}).get("total_tokens")
        if measured is None and reserved is None:
            return 0
        limits["tokens"] -= max(reserved or 0, measured or 0)
        if limits["tokens"] < token_charge:
            return 0
    return min(3, limits.get("requests", 3), limits["tokens"] // token_charge)


def upgrade_v2(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE pool_windows (pool TEXT PRIMARY KEY,policy TEXT NOT NULL,"
        "readings TEXT NOT NULL,observed_at REAL,minimum REAL NOT NULL DEFAULT 0,"
        "closed TEXT,error TEXT,generation INTEGER NOT NULL DEFAULT 0)"
    )


def reading(
    unit: str, remaining: str | None, reset_at: float | None = None, *, state: str = "normal"
) -> dict[str, Any]:
    """Represent numeric values as bounded decimals, never as a count of attempts."""
    if unit not in UNITS or (reset_at is not None and not _timestamp(reset_at)):
        raise ValueError("invalid_window")
    if remaining is not None:
        pattern = (
            r"[0-9]{1,32}" if unit in ("requests", "tokens") else r"-?[0-9]{1,32}(?:\.[0-9]{1,32})?"
        )
        if not isinstance(remaining, str) or not re.fullmatch(pattern, remaining):
            raise ValueError("invalid_window")
        value = Decimal(remaining)
        if unit == "percent" and not 0 <= value <= 100:
            raise ValueError("invalid_window")
        if state == "normal" and value <= 0:
            state = "exhausted"
    elif state == "normal":
        state = "unknown"
    if state not in ("unknown", "normal", "unlimited", "exhausted"):
        raise ValueError("invalid_window")
    return {"unit": unit, "remaining": remaining, "status": state, "reset_at": reset_at}


def bind(db: sqlite3.Connection, policy: dict[str, Any], now: float) -> dict[str, Any]:
    """An identical bind is a no-op. It cannot clear a closed or in-flight gate."""
    pool = policy["pool"]
    existing = status(db, pool, now)
    if existing["configured"]:
        if any(existing[k] != v for k, v in policy.items()):
            raise ValueError("window_binding_conflict")
        return existing
    empty = {name: reading(unit, None) for name, unit in policy["units"].items()}
    db.execute(
        "INSERT INTO pool_windows (pool,policy,readings) VALUES (?,?,?)",
        (pool, json.dumps(policy), json.dumps(empty)),
    )
    return status(db, pool, now)


def status(db: sqlite3.Connection, pool: str, now: float) -> dict[str, Any]:
    """Latch time boundaries so a clock rollback never reopens an old observation."""
    if not identifier(pool):
        raise ValueError("invalid_pool")
    if not _timestamp(now):
        raise ValueError("invalid_window_time")
    row = db.execute(
        "SELECT policy,readings,observed_at,minimum,closed,error,generation "
        "FROM pool_windows WHERE pool=?",
        (pool,),
    ).fetchone()
    if row is None:
        return {"pool": pool, "configured": False, "reason": None}
    raw, data, observed, minimum, closed, error, generation = row
    policy, readings = json.loads(raw), json.loads(data)
    expiry = observed + policy["ttl"] if observed is not None else None
    resets = [r["reset_at"] for r in readings.values() if r["reset_at"] is not None]
    boundaries = resets + ([expiry] if expiry is not None else [])
    due = [t for t in boundaries if t <= now]
    if due or (observed is not None and now < observed):
        if due:
            minimum = max(minimum, *due)
            reset_due = closed == "window_reset_due" or any(t <= now for t in resets)
            closed = "window_reset_due" if reset_due else "window_expired"
        else:
            closed = closed or "window_future"
        if (minimum, closed) != (row[3], row[4]):
            db.execute(
                "UPDATE pool_windows SET minimum=?,closed=? WHERE pool=?", (minimum, closed, pool)
            )
    states = {entry["status"] for entry in readings.values()}
    reason = closed
    if error == "refreshing":
        reason = "window_refreshing"
    elif error or observed is None:
        reason = "window_unknown"
    elif not closed:
        if "exhausted" in states:
            reason = "window_exhausted"
        elif not states or not states <= {"normal", "unlimited"}:
            reason = "window_unknown"
    return {
        **policy,
        "configured": True,
        "windows": readings,
        "observed_at": observed,
        "valid_until": expiry,
        "recheck_at": min(boundaries, default=None),
        "minimum_observed_at": minimum,
        "generation": generation,
        "error": error,
        "reason": reason,
    }


def start_refresh(db: sqlite3.Connection, view: dict[str, Any], now: float) -> int:
    """Close the gate before releasing the write lock for network I/O."""
    if now < view["minimum_observed_at"] or (
        view["observed_at"] is not None and now < view["observed_at"]
    ):
        raise ValueError("stale_window_observation")
    db.execute(
        "UPDATE pool_windows SET generation=generation+1, error='refreshing', minimum=? WHERE pool=?",
        (now, view["pool"]),
    )
    return int(view["generation"]) + 1


def record(
    db: sqlite3.Connection,
    pool: str,
    readings: dict[str, Any],
    observed: float | None,
    now: float,
    *,
    generation: int | None = None,
    error: str | None = None,
) -> dict[str, Any]:
    view = status(db, pool, now)
    if not view["configured"]:
        raise ValueError("windows_not_configured")
    if generation is not None:
        if generation != view["generation"] or view["error"] != "refreshing":
            raise ValueError("stale_window_observation")
    elif view["source"] != "manual":
        raise ValueError("window_binding_conflict")
    invalid = None
    if observed is None or not _timestamp(observed) or observed > now:
        invalid = "invalid_window_time"
    elif observed < view["minimum_observed_at"] or (
        view["observed_at"] is not None and observed <= view["observed_at"]
    ):
        invalid = "stale_window_observation"
    elif {k: v["unit"] for k, v in readings.items()} != view["units"]:
        invalid = "invalid_window"
    if invalid:
        if generation is None:
            raise ValueError(invalid)
        error = error or "invalid_response"
    if error is not None:
        readings = {name: reading(unit, None) for name, unit in view["units"].items()}
        observed = None
    db.execute(
        "UPDATE pool_windows SET readings=?,observed_at=?,error=?,closed=NULL WHERE pool=?",
        (json.dumps(readings), observed, error, pool),
    )
    return status(db, pool, now)
