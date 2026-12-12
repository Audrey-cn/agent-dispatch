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

UNITS = ("percent", "requests", "tokens", "credits", "CNY", "USD")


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
