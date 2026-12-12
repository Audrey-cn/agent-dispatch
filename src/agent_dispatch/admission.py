"""Transaction-local admission and effect checks for an operator-approved batch."""

import json
import sqlite3
import time
from typing import Any


def setup_sql(db: sqlite3.Connection) -> None:
    for ddl in (
        "CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY,manifest TEXT NOT NULL,"
        "plan TEXT NOT NULL,project TEXT NOT NULL,created REAL NOT NULL)",
        "CREATE TABLE IF NOT EXISTS batch_nodes(task TEXT PRIMARY KEY REFERENCES jobs(task_id),"
        "batch TEXT NOT NULL REFERENCES batches(id), name TEXT NOT NULL, deps TEXT NOT NULL,"
        "resources TEXT NOT NULL, effect_key TEXT UNIQUE, baseline TEXT, UNIQUE(batch,name))",
        "CREATE TABLE IF NOT EXISTS batch_tickets(seq INTEGER PRIMARY KEY AUTOINCREMENT,"
        "task TEXT UNIQUE NOT NULL REFERENCES batch_nodes(task), owner TEXT NOT NULL,"
        "pool TEXT, expires REAL NOT NULL)",
        "CREATE INDEX IF NOT EXISTS tickets_queue ON batch_tickets(pool,seq)",
        "CREATE TABLE IF NOT EXISTS batch_proofs(task TEXT PRIMARY KEY REFERENCES batch_nodes(task),"
        "attempt TEXT UNIQUE NOT NULL REFERENCES attempts(attempt_id),receipt TEXT UNIQUE NOT NULL,"
        "applied INTEGER NOT NULL,confirmed_at REAL NOT NULL)",
    ):
        db.execute(ddl)


def node(db: sqlite3.Connection, task: str) -> sqlite3.Row | None:
    row: sqlite3.Row | None = db.execute(
        "SELECT * FROM batch_nodes WHERE task=?", (task,)
    ).fetchone()
    return row


def conflict(left: dict[str, str], right: dict[str, str]) -> bool:
    return any(
        (a == b or a.startswith(b + "/") or b.startswith(a + "/")) and "w" in (x, y)
        for a, x in left.items()
        for b, y in right.items()
    )


def blocked(db: sqlite3.Connection, row: sqlite3.Row, *, tickets: bool = True) -> str | None:
    deps = json.loads(row["deps"])
    if deps:
        states = [
            r[0]
            for r in db.execute(
                "SELECT j.state FROM batch_nodes n JOIN jobs j ON j.task_id=n.task "
                "WHERE n.batch=? AND n.name IN (SELECT value FROM json_each(?))",
                (row["batch"], row["deps"]),
            )
        ]
        if any(state in ("failed", "cancelled") for state in states):
            return "dependency_failed"
        if len(states) != len(deps) or any(s != "accepted" for s in states):
            return "dependency_pending"
    resources = json.loads(row["resources"])
    if not resources:
        return None
    if row["effect_key"]:
        changed = db.execute(
            "SELECT n.resources FROM batch_nodes n JOIN batch_proofs p ON p.task=n.task "
            "WHERE p.applied=1 AND n.baseline=? AND n.task!=?",
            (row["baseline"], row["task"]),
        )
        writes = {k: v for k, v in resources.items() if v == "w"}
        if any(
            conflict(writes, {k: v for k, v in json.loads(x[0]).items() if v == "w"})
            for x in changed
        ):
            return "stale_baseline"
    active = db.execute(
        "SELECT n.resources FROM batch_nodes n JOIN jobs j ON j.task_id=n.task "
        "WHERE j.state IN ('running','cancelling','uncertain','review') AND n.task!=?",
        (row["task"],),
    )
    if any(conflict(resources, json.loads(r[0])) for r in active):
        return "resource_busy"
    if tickets:
        earlier = db.execute(
            "SELECT n.resources FROM batch_tickets q JOIN batch_nodes n ON n.task=q.task "
            "WHERE q.expires>? AND q.seq<(SELECT seq FROM batch_tickets WHERE task=?)",
            (time.time(), row["task"]),
        )
        if any(conflict(resources, json.loads(r[0])) for r in earlier):
            return "resource_busy"
    return None


def queued_ahead(db: sqlite3.Connection, pool: str, *, seq: int | None = None) -> int:
    return int(
        db.execute(
            "SELECT count(*) FROM batch_tickets q JOIN jobs j ON j.task_id=q.task "
            "WHERE q.pool=? AND q.expires>? AND j.state='pending' AND (? IS NULL OR q.seq<?)",
            (pool, time.time(), seq, seq),
        ).fetchone()[0]
    )


def check_claim(
    db: sqlite3.Connection, task: str, pool: str | None, permit: str | None, capacity: int
) -> None:
    item = node(db, task)
    seq = None
    now = time.time()
    if item:
        slot = db.execute(
            "SELECT seq FROM batch_tickets WHERE task=? AND owner=? AND expires>?",
            (task, permit, now),
        ).fetchone()
        if slot is None:
            raise ValueError("batch_required")
        seq = slot[0]
        gate = blocked(db, item)
        if gate:
            raise ValueError(gate)
    if pool and queued_ahead(db, pool, seq=seq) >= capacity:
        raise ValueError("pool_busy")
    if item:
        db.execute("DELETE FROM batch_tickets WHERE task=?", (task,))


def proof_required(db: sqlite3.Connection, task: str, *, accept: bool = False) -> None:
    item = node(db, task)
    if item and item["effect_key"]:
        proof = db.execute("SELECT applied FROM batch_proofs WHERE task=?", (task,)).fetchone()
        if not proof or (accept and not proof[0]):
            raise ValueError("effect_confirmation_required")


def confirm(
    db: sqlite3.Connection, task: str, attempt: str, effect_key: str, receipt: str, applied: bool
) -> dict[str, Any]:
    import re

    if type(applied) is not bool or not re.fullmatch("[a-f0-9]{64}", receipt):
        raise ValueError("invalid_effect_proof")
    row = db.execute(
        "SELECT n.effect_key FROM batch_nodes n JOIN attempts a ON a.task_id=n.task "
        "JOIN jobs j ON j.task_id=n.task WHERE n.task=? AND a.attempt_id=? "
        "AND j.state IN ('uncertain','review') AND a.state=j.state",
        (task, attempt),
    ).fetchone()
    if not row or not effect_key or row[0] != effect_key:
        raise ValueError("effect_mismatch")
    old = db.execute(
        "SELECT attempt,receipt,applied FROM batch_proofs WHERE task=?", (task,)
    ).fetchone()
    if old and tuple(old) != (attempt, receipt, int(applied)):
        raise ValueError("effect_conflict")
    if not old:
        try:
            db.execute(
                "INSERT INTO batch_proofs VALUES (?,?,?,?,?)",
                (task, attempt, receipt, applied, time.time()),
            )
        except sqlite3.IntegrityError:
            raise ValueError("effect_conflict") from None
    return dict(task_id=task, confirmed=True, applied=applied, already_recorded=bool(old))
