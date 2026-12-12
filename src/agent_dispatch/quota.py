"""Optional operator-observed attempt budgets. All writes share the queue transaction."""

import sqlite3
from typing import Any

from .routing import identifier


def upgrade_v1(db: sqlite3.Connection) -> None:
    """Upgrade under BEGIN IMMEDIATE. Older clients must not silently ignore the gate."""
    db.execute("ALTER TABLE attempts ADD COLUMN settled_at REAL")
    # A v1 daemon checks user_version only at startup. Block its old INSERT
    # before any external execution, even if it survived an in-place upgrade.
    db.execute("ALTER TABLE attempts ADD COLUMN claim_version INTEGER NOT NULL DEFAULT 1")
    db.execute(
        "CREATE TRIGGER require_budget_check BEFORE INSERT ON attempts "
        "WHEN NEW.pool IS NOT NULL AND NEW.claim_version != 2 "
        "BEGIN SELECT RAISE(ABORT,'unsupported_db_version'); END"
    )
    # A pre-upgrade worker may still deliver its receipt without a settled_at.
    # Round the fallback timestamp upwards for delayed balance reconciliation.
    db.execute(
        "CREATE TRIGGER legacy_settlement AFTER UPDATE OF state ON attempts "
        "WHEN NEW.claim_version=1 AND NEW.settled_at IS NULL "
        "AND NEW.state NOT IN ('running','uncertain') "
        "BEGIN UPDATE attempts SET settled_at=CAST(strftime('%s','now') AS INTEGER)+1 "
        "WHERE attempt_id=NEW.attempt_id; END"
    )
    db.execute("CREATE INDEX events_task_at ON events(task_id,at)")
    # v1 only recorded task-level event times. The final event is a conservative
    # upper bound for a completed attempt, including multi-attempt jobs.
    db.execute(
        "UPDATE attempts SET settled_at=COALESCE("
        "(SELECT max(at) FROM events e WHERE e.task_id=attempts.task_id),started_at) "
        "WHERE state NOT IN ('running','uncertain')"
    )
    db.execute(
        "CREATE TABLE quota_snapshots (pool TEXT PRIMARY KEY,remaining INTEGER,"
        "reserve INTEGER NOT NULL,source TEXT NOT NULL,observed_at REAL NOT NULL,"
        "valid_until REAL NOT NULL,reset_at REAL,charged INTEGER NOT NULL,closed TEXT)"
    )
    db.execute("PRAGMA user_version=2")


def _timestamp(value: float) -> bool:
    # The range rejects infinities, NaN, booleans and integers too large for SQLite.
    return type(value) in (float, int) and 0 <= value < 2**53


def _count(value: object) -> bool:
    return type(value) is int and 0 <= value <= 10**9


def record(
    db: sqlite3.Connection,
    pool: str,
    *,
    remaining: int | None,
    reserve: int,
    source: str,
    observed_at: float,
    valid_until: float,
    reset_at: float | None,
    now: float,
) -> dict[str, Any]:
    if not identifier(pool):
        raise ValueError("invalid_pool")
    if (
        not identifier(source)
        or (remaining is not None and not _count(remaining))
        or not _count(reserve)
        or not _timestamp(observed_at)
        or observed_at > now
        or not _timestamp(valid_until)
        or valid_until <= observed_at
        or (reset_at is not None and (not _timestamp(reset_at) or reset_at <= observed_at))
    ):
        raise ValueError("invalid_quota")
    values = (remaining, reserve, source, observed_at, valid_until, reset_at)
    previous = db.execute(
        "SELECT remaining,reserve,source,observed_at,valid_until,reset_at,closed "
        "FROM quota_snapshots WHERE pool=?",
        (pool,),
    ).fetchone()
    if previous:
        if tuple(previous)[:-1] == values:
            return status(db, pool, now)
        reset = previous["reset_at"]
        if observed_at <= previous["observed_at"] or (
            reset is not None
            and observed_at < reset
            and (reset <= now or previous["closed"] == "quota_reset_due")
        ):
            raise ValueError("stale_quota")

    # A delayed balance observation might not include in-flight attempts, or any
    # completed since observation. Hold each exactly once until fresh evidence.
    charged = db.execute(
        "SELECT count(*) FROM attempts WHERE pool=? AND ("
        "state IN ('running','uncertain') OR started_at>=? OR settled_at>=?)",
        (pool, observed_at, observed_at),
    ).fetchone()[0]
    db.execute(
        "INSERT OR REPLACE INTO quota_snapshots "
        "(pool,remaining,reserve,source,observed_at,valid_until,reset_at,charged) "
        "VALUES (?,?,?,?,?,?,?,?)",
        (pool, *values, charged),
    )
    return status(db, pool, now)


def status(db: sqlite3.Connection, pool: str, now: float) -> dict[str, Any]:
    """Latch observed window closures even if the system clock later moves back."""
    if not identifier(pool):
        raise ValueError("invalid_pool")
    row = db.execute("SELECT * FROM quota_snapshots WHERE pool=?", (pool,)).fetchone()
    if row is None:
        return {
            "pool": pool,
            "configured": False,
            "remaining": None,
            "reserve": None,
            "source": None,
            "observed_at": None,
            "valid_until": None,
            "reset_at": None,
            "charged": None,
            "available": None,
            "reason": None,
        }
    available = None
    reason = None
    if row["closed"] == "quota_reset_due" or (
        row["reset_at"] is not None and now >= row["reset_at"]
    ):
        reason = "quota_reset_due"
    elif row["closed"] == "quota_expired" or now >= row["valid_until"]:
        reason = "quota_expired"
    elif now < row["observed_at"]:
        reason = "quota_future"
    elif row["remaining"] is None:
        reason = "quota_unknown"
    else:
        available = max(0, row["remaining"] - row["reserve"] - row["charged"])
        if not available:
            reason = "quota_reserve"
    if reason in ("quota_reset_due", "quota_expired") and reason != row["closed"]:
        db.execute("UPDATE quota_snapshots SET closed=? WHERE pool=?", (reason, pool))
    snapshot = dict(row)
    del snapshot["closed"]
    return {**snapshot, "configured": True, "available": available, "reason": reason}
