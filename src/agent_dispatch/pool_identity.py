"""Transaction-local checks for optional, explicit account locks on a single queue."""

import hashlib
import hmac
import re
import secrets
import sqlite3
from collections.abc import Iterable
from typing import Any

from .environment import credential_value

ERRORS = frozenset(
    {
        "pool_binding_unconfirmed",
        "pool_identity_changed",
        "pool_identity_unavailable",
        "credential_pool_conflict",
        "identity_check_required",
    }
)


def available(db: sqlite3.Connection) -> bool:
    return (
        db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='guard_state'"
        ).fetchone()
        is not None
    )


def initialize(db: sqlite3.Connection) -> None:
    if available(db):
        return
    db.execute(
        "CREATE TABLE guard_state(id INTEGER PRIMARY KEY CHECK(id=1), salt BLOB NOT NULL, permit TEXT)"
    )
    db.execute("INSERT INTO guard_state VALUES (1,?,NULL)", (secrets.token_bytes(32),))
    db.execute(
        "CREATE TABLE guarded_pools(pool TEXT PRIMARY KEY, account TEXT UNIQUE NOT NULL,"
        " revision TEXT NOT NULL, confirmed_at REAL NOT NULL)"
    )
    db.execute(
        "CREATE TABLE guarded_bindings(binding TEXT PRIMARY KEY, pool TEXT NOT NULL REFERENCES guarded_pools,"
        " tag TEXT NOT NULL)"
    )
    # Retired credentials must not become an alternate way around this pool's
    # cumulative ceiling when an old worker inherits a pre-rotation environment.
    db.execute(
        "CREATE TABLE guard_keys(tag TEXT PRIMARY KEY, pool TEXT NOT NULL REFERENCES guarded_pools)"
    )


def salt(db: sqlite3.Connection) -> bytes:
    row = db.execute("SELECT salt FROM guard_state WHERE id=1").fetchone()
    if not row or not isinstance(row[0], bytes) or len(row[0]) != 32:
        raise ValueError("pool_identity_unavailable")
    return bytes(row[0])


def credential(key: bytes, name: str) -> str | None:
    value = credential_value(name)
    if not re.fullmatch(r"[!-~]{1,8192}", value):
        return None
    return hmac.digest(key, b"credential\0" + value.encode("ascii"), hashlib.sha256).hex()


def account_tag(key: bytes, alias: str) -> str:
    return hmac.digest(key, b"account\0" + alias.encode(), hashlib.sha256).hex()


def tags(db: sqlite3.Connection, pool: str) -> dict[str, str]:
    return dict(db.execute("SELECT binding,tag FROM guarded_bindings WHERE pool=?", (pool,)))


def install_fence(db: sqlite3.Connection) -> None:
    # Guard every external attempt. Older clients have no way to check whether
    # a seemingly unrelated pool points to a protected credential.
    db.execute(
        "CREATE TRIGGER IF NOT EXISTS require_fresh_quota BEFORE INSERT ON quota_snapshots "
        "WHEN NEW.observed_at < (SELECT confirmed_at FROM guarded_pools WHERE pool=NEW.pool) "
        "BEGIN SELECT RAISE(ABORT,'stale_quota'); END"
    )
    db.execute(
        "CREATE TRIGGER IF NOT EXISTS require_pool_identity BEFORE INSERT ON attempts "
        "WHEN NEW.pool IS NOT NULL AND "
        "(SELECT permit FROM guard_state WHERE id=1) IS NOT NEW.attempt_id "
        "BEGIN SELECT RAISE(ABORT,'identity_check_required'); END"
    )
    db.execute(
        "CREATE TRIGGER IF NOT EXISTS clear_pool_identity AFTER INSERT ON attempts "
        "WHEN NEW.pool IS NOT NULL BEGIN UPDATE guard_state SET permit=NULL WHERE id=1; END"
    )


def reason(
    db: sqlite3.Connection,
    pool: str,
    binding: str | None,
    refs: tuple[str, ...] | None,
    *,
    claiming: bool = False,
) -> str | None:
    """Read-only status checks without a concrete binding never grant execution."""
    if not available(db) or not db.execute("SELECT 1 FROM guarded_pools LIMIT 1").fetchone():
        return None
    if claiming and (refs is None or binding is None):
        return "identity_check_required"
    if binding is None:
        return None
    protected = db.execute("SELECT 1 FROM guarded_pools WHERE pool=?", (pool,)).fetchone()
    member = db.execute(
        "SELECT tag FROM guarded_bindings WHERE pool=? AND binding=?", (pool, binding)
    ).fetchone()
    if protected and not member:
        return "pool_binding_unconfirmed"
    if refs is None:
        # A generic receipt does not open credentials. The selected executor
        # passes its exact environment references again on admission.
        return None
    key = salt(db)
    values = [credential(key, name) for name in refs]
    if member:
        if len(values) != 1 or values[0] is None:
            return "pool_identity_unavailable"
        if not hmac.compare_digest(values[0], member[0]):
            return "pool_identity_changed"
    elif collision(db, pool, values):
        return "credential_pool_conflict"
    return None


def collision(db: sqlite3.Connection, pool: str, values: Iterable[str | None]) -> bool:
    return any(
        value
        and db.execute(
            "SELECT 1 FROM guard_keys WHERE tag=? AND pool<>? LIMIT 1", (value, pool)
        ).fetchone()
        is not None
        for value in values
    )


def permit(db: sqlite3.Connection, attempt_id: str) -> None:
    if available(db) and db.execute("SELECT 1 FROM guarded_pools LIMIT 1").fetchone():
        db.execute("UPDATE guard_state SET permit=? WHERE id=1", (attempt_id,))


def check_observation(db: sqlite3.Connection, pool: str, observed: float) -> None:
    if available(db):
        row = db.execute("SELECT confirmed_at FROM guarded_pools WHERE pool=?", (pool,)).fetchone()
        if row and type(observed) in (float, int) and observed < row[0]:
            raise ValueError("stale_quota")


def check_reader(
    db: sqlite3.Connection,
    window: dict[str, Any],
    *,
    binding_sha: str | None = None,
    key_env: str | None = None,
) -> None:
    """Only the approved reader may update the whole pool's visible headroom."""
    if not available(db):
        return
    pool = window["pool"]
    group = db.execute("SELECT account FROM guarded_pools WHERE pool=?", (pool,)).fetchone()
    key = salt(db)
    alias = account_tag(key, window["account"])
    if not group:
        if db.execute("SELECT 1 FROM guarded_pools WHERE account=?", (alias,)).fetchone():
            raise ValueError("window_binding_conflict")
        if key_env and collision(db, pool, (credential(key, key_env),)):
            raise ValueError("credential_pool_conflict")
        return
    if alias != group[0]:
        raise ValueError("window_binding_conflict")
    if window["source"] == "manual":
        return
    approved = tags(db, pool)
    if window["scope"] == "key" and len(set(approved.values())) != 1:
        raise ValueError("key_window_not_shared")
    value = credential(key, key_env or "")
    if (
        value is None
        or (binding_sha and approved.get(binding_sha) != value)
        or value not in approved.values()
    ):
        raise ValueError("pool_reader_unconfirmed")
