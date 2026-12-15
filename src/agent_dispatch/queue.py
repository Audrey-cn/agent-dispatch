"""Single-host job journal. No external calls are made inside a transaction."""

import copy
import hashlib
import json
import os
import sqlite3
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any
from uuid import uuid4

from . import acceptance, access, admission, json_repair, pool_identity, quota, remedies, windows
from .execution import Execution
from .local_tools import LOCAL_TYPES, verified
from .preflight import MAX_BRIEF_BYTES, MAX_CONTEXT_BYTES
from .routing import identifier

TRANSIENT_GATES = frozenset({"pool_busy", "pool_cooldown", "route_cooldown", "window_refreshing"})


class RetryBudgetExhausted(ValueError):
    """A pending retry was terminalized and committed before claim returned."""


_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    task_id TEXT PRIMARY KEY, submit_key TEXT UNIQUE NOT NULL,
    spec TEXT NOT NULL, state TEXT NOT NULL, created_at REAL NOT NULL,
    artifact TEXT, artifact_sha256 TEXT
);
CREATE TABLE IF NOT EXISTS pools (
    pool TEXT PRIMARY KEY, max_parallel INTEGER NOT NULL, max_attempts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
    attempt_id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES jobs,
    pool TEXT REFERENCES pools, state TEXT NOT NULL,
    started_at REAL NOT NULL, deadline REAL NOT NULL, elapsed_ns INTEGER,
    reason TEXT, observation TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS active_job ON attempts(task_id)
    WHERE state IN ('running','uncertain');
CREATE INDEX IF NOT EXISTS attempts_pool ON attempts(pool,state);
CREATE INDEX IF NOT EXISTS attempts_job ON attempts(task_id);
CREATE TABLE IF NOT EXISTS events (
    seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES jobs,
    state TEXT NOT NULL, reason TEXT NOT NULL, at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events(task_id,seq);
PRAGMA application_id=1094995012;
PRAGMA user_version=1;
"""


SCHEMA_VERSION = 5
SUPPORTED_SCHEMA_VERSIONS = frozenset({1, 2, 3, 4, 5})


def digest(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class SchemaFeatures:
    version: int

    @property
    def supported(self) -> bool:
        return self.version in SUPPORTED_SCHEMA_VERSIONS

    @property
    def has_decision(self) -> bool:
        return self.version >= 2

    @property
    def is_current(self) -> bool:
        return self.version == SCHEMA_VERSION


def schema_features(db: sqlite3.Connection) -> SchemaFeatures:
    return SchemaFeatures(int(db.execute("PRAGMA user_version").fetchone()[0]))


@dataclass(frozen=True)
class Job:
    key: str
    brief: str
    capability: str
    route: str
    kind: str
    pool: str | None = None
    binding_hash: str | None = None
    expected_sha256: str | None = None
    requested_model: str | None = None
    retry_on_reject: bool = False
    origin: str = "cli"
    context: str | None = field(default=None, repr=False)
    acceptance: str | None = field(default=None, repr=False)
    vision: str | None = field(default=None, repr=False)
    repair_json: bool = False

    def __post_init__(self) -> None:
        self._validate_vision()
        self._validate_acceptance()
        self._validate_policies()
        self._validate_text()
        self._validate_binding()

    def _validate_vision(self) -> None:
        if self.vision is None:
            return
        from .vision import validate_snapshot

        if (
            self.kind != "api"
            or self.capability != "vision"
            or self.acceptance is not None
            or self.expected_sha256 is not None
            or self.retry_on_reject
        ):
            raise ValueError("invalid_vision_policy")
        validate_snapshot(self.vision)

    def _validate_acceptance(self) -> None:
        if self.acceptance is None:
            return
        if (
            self.kind == "local"
            or self.expected_sha256 is not None
            or not isinstance(self.acceptance, str)
        ):
            raise ValueError("invalid_acceptance")
        if acceptance.compile_contract(self.acceptance.encode()) != self.acceptance:
            raise ValueError("invalid_acceptance")

    def _validate_policies(self) -> None:
        if self.origin not in ("cli", "mcp"):
            raise ValueError("invalid_origin")
        if type(self.repair_json) is not bool or (
            self.repair_json
            and (
                self.kind != "api"
                or self.origin != "cli"
                or self.capability == "vision"
                or self.acceptance is None
                or not acceptance.summary(self.acceptance)["complete"]
            )
        ):
            raise ValueError("invalid_json_repair_policy")
        if type(self.retry_on_reject) is not bool or (
            self.kind == "local" and self.retry_on_reject
        ):
            raise ValueError("invalid_retry_permission")

    def _validate_text(self) -> None:
        if not all(identifier(x) for x in (self.key, self.capability, self.route)):
            raise ValueError("invalid_job_identifier")
        if (
            not self.brief.strip()
            or "\0" in self.brief
            or len(self.brief.encode()) > MAX_BRIEF_BYTES
        ):
            raise ValueError("invalid_brief")
        if self.context is None:
            return
        if (
            self.kind != "cli"
            or not isinstance(self.context, str)
            or len(self.context) > MAX_CONTEXT_BYTES
            or not self.context.strip()
            or "\0" in self.context
        ):
            raise ValueError("invalid_context")
        try:
            if len(self.context.encode()) > MAX_CONTEXT_BYTES:
                raise ValueError("invalid_context")
        except UnicodeEncodeError:
            raise ValueError("invalid_context") from None

    def _validate_binding(self) -> None:
        if self.kind == "local":
            if (
                self.capability not in LOCAL_TYPES
                or self.pool is not None
                or self.binding_hash is not None
            ):
                raise ValueError("invalid_local_job")
        elif self.kind not in ("cli", "api") or not identifier(self.pool) or not self.binding_hash:
            raise ValueError("unbound_route")
        for value in (self.binding_hash, self.expected_sha256):
            if value is not None and (
                len(value) != 64 or any(c not in "0123456789abcdef" for c in value)
            ):
                raise ValueError("invalid_sha256")

    def serialize(self) -> str:
        fields = asdict(self)
        if not self.repair_json:
            del fields["repair_json"]
        if self.vision is None:
            del fields["vision"]
        if self.acceptance is None:
            del fields["acceptance"]
        if self.context is None:
            # Older queues compare the serialized job byte for byte on resubmission.
            del fields["context"]
        return json.dumps(fields, sort_keys=True, ensure_ascii=self.context is None)


@dataclass(frozen=True)
class Pool:
    max_parallel: int
    max_attempts: int

    def __post_init__(self) -> None:
        if not all(
            type(n) is int and 1 <= n <= 10**9 for n in (self.max_parallel, self.max_attempts)
        ):
            raise ValueError("invalid_pool_limit")


@dataclass(frozen=True)
class Claim:
    task_id: str
    attempt_id: str
    job: Job
    correction: str = ""


def _event(db: sqlite3.Connection, task: str, state: str, reason: str) -> None:
    db.execute("UPDATE jobs SET state=? WHERE task_id=?", (state, task))
    db.execute(
        "INSERT INTO events(task_id,state,reason,at) VALUES (?,?,?,?)",
        (task, state, reason, time.time()),
    )


def _row(db: sqlite3.Connection, task: str) -> sqlite3.Row:
    row: sqlite3.Row | None = db.execute("SELECT * FROM jobs WHERE task_id=?", (task,)).fetchone()
    if row is None:
        raise ValueError("unknown_task")
    return row


def _gates(db: sqlite3.Connection, name: str) -> dict[str, Any]:
    now = time.time()
    snapshot = quota.status(db, name, now)
    observed = windows.status(db, name, now)
    row = db.execute("SELECT until FROM pool_cooldowns WHERE pool=?", (name,)).fetchone()
    until = row[0] if row and row[0] > now else None
    return {
        "quota": snapshot,
        "windows": observed,
        "cooldown_until": until,
        "reason": snapshot["reason"] or observed["reason"] or ("pool_cooldown" if until else None),
    }


def _identity(job: Job, decision: str | None) -> str | None:
    # A probe tightens the registered route's limits, which changes its binding hash.
    saved = json.loads(decision) if decision else {}
    approved = saved.get("registered_sha256")
    if saved.get("probe") is True and isinstance(approved, str) and len(approved) == 64:
        return approved
    return job.binding_hash


def _track_route(db: sqlite3.Connection, key: str | None, obs: Execution) -> None:
    if not key:
        return
    now = time.time()
    if obs.error == "http_error" and type(obs.http_status) is int and 500 <= obs.http_status <= 599:
        # Only two consecutive server errors in a short window trigger a pause.
        db.execute(
            "INSERT INTO route_health(binding,failed_at,until) VALUES(?,?,0) "
            "ON CONFLICT(binding) DO UPDATE SET "
            "until=CASE WHEN excluded.failed_at-failed_at BETWEEN 0 AND 60 "
            "THEN max(until,excluded.failed_at+30) ELSE until END,failed_at=excluded.failed_at",
            (key, now),
        )
    else:
        # A late response from an already running sibling cannot lift an active pause.
        db.execute("DELETE FROM route_health WHERE binding=? AND until<=?", (key, now))


def update_pool_limits(
    db: sqlite3.Connection, pool: str, max_parallel: int, max_attempts: int, explicit: bool
) -> None:
    """Rotate active grants on a desktop edit in the caller's write transaction."""
    Pool(max_parallel, max_attempts)
    if not db.in_transaction:
        raise ValueError("pool_transaction_required")
    row = db.execute("SELECT max_attempts FROM pools WHERE pool=?", (pool,)).fetchone()
    if row is None:
        # Legacy managed pools initialized on first claim. A grant can carry
        # forward only when its chain was created for the same base limit.
        row = db.execute(
            "SELECT min(previous_limit) FROM pool_extensions WHERE pool=?", (pool,)
        ).fetchone()
    if explicit or (row[0] is not None and row[0] != max_attempts):
        db.execute(
            "CREATE TABLE IF NOT EXISTS pool_extension_history("
            "pool TEXT, previous_limit INTEGER, new_limit INTEGER, granted_at REAL, "
            "retired_at REAL, replacement_limit INTEGER)"
        )
        db.execute(
            "INSERT INTO pool_extension_history "
            "SELECT pool,previous_limit,new_limit,granted_at,?,? FROM pool_extensions WHERE pool=?",
            (time.time(), max_attempts, pool),
        )
        db.execute("DELETE FROM pool_extensions WHERE pool=?", (pool,))
    db.execute(
        "INSERT INTO pools(pool,max_parallel,max_attempts) VALUES (?,?,?) "
        "ON CONFLICT(pool) DO UPDATE SET max_parallel=excluded.max_parallel,"
        "max_attempts=excluded.max_attempts",
        (pool, max_parallel, max_attempts),
    )


def _extended_limit(db: sqlite3.Connection, name: str, initial: int) -> int:
    row = db.execute("SELECT max(new_limit) FROM pool_extensions WHERE pool=?", (name,)).fetchone()
    return int(row[0]) if row[0] is not None else initial


def _pool_status(
    db: sqlite3.Connection,
    name: str,
    limits: Pool,
    binding_hash: str | None = None,
    *,
    credential_refs: tuple[str, ...] | None = None,
    claiming: bool = False,
) -> dict[str, Any]:
    if not identifier(name):
        raise ValueError("invalid_pool")
    current = db.execute(
        "SELECT max_parallel,max_attempts FROM pools WHERE pool=?", (name,)
    ).fetchone()
    total, held = db.execute(
        "SELECT count(*),count(*) FILTER(WHERE state IN ('running','uncertain')) "
        "FROM attempts WHERE pool=?",
        (name,),
    ).fetchone()
    gates = _gates(db, name)
    effective = _extended_limit(
        db, name, current["max_attempts"] if current else limits.max_attempts
    )
    guard = pool_identity.reason(db, name, binding_hash, credential_refs, claiming=claiming)
    reason = gates["reason"]
    if guard:
        reason = guard
    elif current and tuple(current) != (limits.max_parallel, limits.max_attempts):
        reason = "pool_limits_changed"
    elif total >= effective:
        reason = "pool_exhausted"
    elif reason in (None, "pool_cooldown") and binding_hash:
        pause = db.execute(
            "SELECT until FROM route_health WHERE binding=? AND until>?",
            (binding_hash, time.time()),
        ).fetchone()
        manual = remedies.pause_until(db, name, binding_hash, time.time())
        if pause or manual is not None:
            reason = "route_cooldown"
            gates["cooldown_until"] = max(
                gates["cooldown_until"] or 0, pause[0] if pause else 0, manual or 0
            )
    if not reason and held >= limits.max_parallel:
        reason = "pool_busy"
    return {
        "pool": name,
        "max_parallel": current["max_parallel"] if current else limits.max_parallel,
        "max_attempts": effective,
        "reserved_total": total,
        "held": held,
        **gates,
        "reason": reason,
    }


def _verdict(
    job: Job, obs: Execution, cancelling: bool, evidence: dict[str, Any], *, row_hints: bool = False
) -> tuple[str, str]:
    # A later failure or permission prompt cannot undo earlier tool effects.
    if (
        job.kind == "cli"
        and obs.tool_receipt == "ok"
        and obs.error in {"permission_required", "cli_failed"}
    ):
        return "uncertain", obs.error
    if job.kind == "api" and obs.confirmed_http_429 and (cancelling or obs.error == "cancelled"):
        # The upstream rejected this request. Local cancellation can settle the
        # attempt without holding a slot; Retry-After is accounted separately.
        return "cancelled", "cancel_requested"
    # With no transport acknowledgement a remote effect may already have happened.
    if job.pool and obs.error in {
        "cancelled",
        "timeout",
        "network_error",
        "execution_error",
        "output_limit",
        "invalid_output",
        "nonzero_exit",
        "invalid_response",
        "response_too_large",
        "reasoning_limit",
        "progress_timeout",
        "tool_failed",
        "missing_tool_receipt",
    }:
        return "uncertain", obs.error
    if cancelling:
        return "cancelled", "cancel_requested"
    if obs.error:
        return "failed", obs.error
    if obs.artifact is None or not obs.artifact.strip():
        return "failed", "missing_artifact"
    if job.vision is not None:
        from .vision import verify

        result = verify(obs.artifact)
        evidence["verification"] = result
        if not result["passed"]:
            return "failed", "invalid_vision_evidence"
        return "review", "independent_review_required"
    if job.acceptance:
        result = acceptance.verify(job.acceptance, obs.artifact, row_hints=row_hints)
        evidence["verification"] = result
        if not result["passed"]:
            return "failed", "check_failed"
        if result["complete"]:
            return "accepted", "verified"
        return "review", "independent_review_required"
    if job.expected_sha256 is not None and digest(obs.artifact) != job.expected_sha256:
        return "failed", "digest_mismatch"
    if job.kind == "local":
        if not verified(job.capability, job.brief, obs.artifact):
            return "failed", "count_mismatch" if job.capability == "count" else "local_mismatch"
    elif job.expected_sha256 is None:
        return "review", "independent_review_required"
    return "accepted", "verified"


def _repair_transport(job: Job, evidence: dict[str, Any]) -> bool:
    """Require the same API acknowledgement at settlement and readback."""
    status = evidence.get("http_status", -1)
    return (
        bool(job.requested_model)
        and evidence.get("model") == job.requested_model
        and evidence.get("reported_success") is True
        and evidence.get("error", "") is None
        and evidence.get("tool_receipt", "") is None
        and (status is None or (type(status) is int and status == 200))
    )


def _finalize_verdict(
    job: Job,
    observed: Execution,
    state: str,
    reason: str,
    batch_node: sqlite3.Row | None,
) -> tuple[str, str, bool]:
    mismatch = bool(
        job.requested_model and observed.model and job.requested_model != observed.model
    )
    if mismatch and state in ("accepted", "review"):
        state, reason = "review", "model_mismatch"
    if job.kind == "cli" and observed.tool_receipt == "ok" and state in ("cancelled", "failed"):
        state = "uncertain"
    if batch_node and batch_node["effect_key"]:
        # A declared write always needs a separate target-side check.
        if state == "accepted":
            state, reason = "review", "independent_review_required"
        elif state not in ("review", "uncertain"):
            state = "uncertain"
    return state, reason, mismatch


def _extract_artifact(
    job: Job,
    observed: Execution,
    evidence: dict[str, Any],
    state: str,
    reason: str,
    batch_node: sqlite3.Row | None,
) -> tuple[str, str, str | None, Any]:
    artifact = observed.artifact if state in ("accepted", "review") else None
    raw = evidence.pop("artifact")
    evidence["artifact_sha256"] = digest(raw) if raw is not None else None
    if job.vision is not None and artifact is not None:
        from .vision import unwrap_json_fence

        artifact = unwrap_json_fence(artifact)
        evidence["artifact_sha256"] = digest(artifact)
    if (
        job.repair_json
        and job.acceptance
        and state == "failed"
        and reason == "check_failed"
        and evidence["verification"]["failed"] == [{"reason": "invalid_json"}]
        and _repair_transport(job, evidence)
        and not batch_node
    ):
        fixed = json_repair.repair(job.acceptance, raw)
        if fixed:
            artifact = fixed.artifact
            evidence["json_repair"] = fixed.evidence
            evidence["verification"] = fixed.verification
            evidence["artifact_sha256"] = fixed.evidence["repaired_sha256"]
            state, reason = "accepted", "verified"
    return state, reason, artifact, raw


def _settle_attempt(
    db: sqlite3.Connection,
    claim: Claim,
    task: str,
    job: Job,
    observed: Execution,
    evidence: dict[str, Any],
    state: str,
    reason: str,
    artifact: str | None,
    raw: Any,
    elapsed_ns: int,
) -> None:
    changed = db.execute(
        "UPDATE attempts SET state=?,reason=?,observation=?,elapsed_ns=?,settled_at=? "
        "WHERE task_id=? AND attempt_id=? AND state='running'",
        (
            state,
            reason,
            json.dumps(evidence),
            elapsed_ns,
            time.time() if state != "uncertain" else None,
            task,
            claim.attempt_id,
        ),
    )
    if changed.rowcount != 1:
        raise ValueError("stale_attempt")
    if json_repair.is_repaired(evidence):
        json_repair.preserve(db, claim.attempt_id, raw)
    seconds = observed.retry_after
    if (
        job.kind in ("api", "cli")
        and (
            observed.error == "rate_limited" or (job.kind == "api" and observed.confirmed_http_429)
        )
        and type(seconds) is int
        and 0 < seconds <= 86400
    ):
        db.execute(
            "INSERT INTO pool_cooldowns VALUES (?,?) ON CONFLICT(pool) DO UPDATE "
            "SET until=max(pool_cooldowns.until,excluded.until)",
            (job.pool, time.time() + seconds),
        )
    db.execute(
        "UPDATE jobs SET artifact=?,artifact_sha256=? WHERE task_id=?",
        (artifact, digest(artifact) if artifact else None, task),
    )
    if not observed.error and state != "cancelled":
        _event(db, task, "verifying", "response_received")


def _schedule_retry(
    db: sqlite3.Connection,
    task: str,
    job: Job,
    row: sqlite3.Row,
    state: str,
    reason: str,
    observed: Execution,
    mismatch: bool,
    batch_node: sqlite3.Row | None,
) -> bool:
    if not (
        job.retry_on_reject
        and not mismatch
        and state == "failed"
        and reason in {"missing_artifact", "digest_mismatch", "check_failed"}
    ):
        _event(db, task, state, reason)
        return False
    count = db.execute("SELECT count(*) FROM attempts WHERE task_id=?", (task,)).fetchone()[0]
    available = db.execute(
        "SELECT coalesce((SELECT max(new_limit) FROM pool_extensions WHERE pool=?),max_attempts) "
        "> (SELECT count(*) FROM attempts WHERE pool=?) FROM pools WHERE pool=?",
        (job.pool, job.pool, job.pool),
    ).fetchone()
    gate = _gates(db, job.pool)["reason"] if job.pool else None
    if not (
        count == 1
        and available
        and available[0]
        and job.pool
        and gate in (None, "pool_cooldown", "window_refreshing")
    ):
        _event(db, task, state, reason)
        return False
    _event(db, task, "pending", "retry_scheduled")
    return not (
        batch_node
        or gate
        or remedies.pause_until(db, job.pool, _identity(job, row["decision"]), time.time())
        is not None
        or db.execute(
            "SELECT 1 FROM route_health WHERE binding=? AND until>?",
            (_identity(job, row["decision"]), time.time()),
        ).fetchone()
    )


class Queue:
    def __init__(self, path: Path, *, headless: bool = True):
        self._headless = headless
        self._approved_queue: str | None = None
        self.path = path.absolute()
        path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
                raise ValueError("invalid_db_path") from None
            info = path.stat()
            if os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077):
                raise ValueError("unsafe_db_permissions") from None
        with self.write() as db:
            app = db.execute("PRAGMA application_id").fetchone()[0]
            features = schema_features(db)
            version = features.version
            if (app, version) == (0, 0) and not db.execute(
                "SELECT 1 FROM sqlite_master"
            ).fetchone():
                for statement in _SCHEMA.split(";"):
                    if statement.strip():
                        db.execute(statement)
                version = 1
            elif app != 1094995012 or not features.supported:
                raise ValueError("unsupported_db_version")
            if version == 1:
                db.execute("ALTER TABLE jobs ADD COLUMN decision TEXT")
                quota.upgrade_v1(db)
                version = 2
            if version == 2:
                if "decision" not in {r[1] for r in db.execute("PRAGMA table_info(jobs)")}:
                    db.execute("ALTER TABLE jobs ADD COLUMN decision TEXT")
                windows.upgrade_v2(db)
                db.execute(
                    "CREATE TABLE pool_cooldowns(pool TEXT PRIMARY KEY, until REAL NOT NULL)"
                )
                version = 3
            if version == 3:
                db.execute("DROP TRIGGER require_budget_check")
                # Old processes can settle existing work but cannot bypass window checks.
                db.execute(
                    "CREATE TRIGGER require_budget_check BEFORE INSERT ON attempts "
                    "WHEN NEW.pool IS NOT NULL AND NEW.claim_version != 4 "
                    "BEGIN SELECT RAISE(ABORT,'unsupported_db_version'); END"
                )
                db.execute(
                    "CREATE TABLE IF NOT EXISTS route_health("
                    "binding TEXT PRIMARY KEY,failed_at REAL NOT NULL,until REAL NOT NULL)"
                )
                db.execute(
                    "CREATE TABLE IF NOT EXISTS pool_extensions("
                    "pool TEXT REFERENCES pools, previous_limit INTEGER NOT NULL,"
                    "new_limit INTEGER NOT NULL, granted_at REAL NOT NULL,"
                    "PRIMARY KEY(pool,previous_limit),UNIQUE(pool,new_limit))"
                )
                version = 4
            if version == 4:
                admission.setup_sql(db)
                remedies.setup_sql(db)
                db.execute("DROP TRIGGER require_budget_check")
                db.execute(
                    "CREATE TRIGGER require_budget_check BEFORE INSERT ON attempts "
                    "WHEN NEW.claim_version != 5 "
                    "BEGIN SELECT RAISE(ABORT,'unsupported_db_version'); END"
                )
                db.execute("PRAGMA user_version=5")
            # An additive, transaction-local identity also covers existing v5 queues.
            db.execute(
                "CREATE TABLE IF NOT EXISTS queue_identity("
                "singleton INTEGER PRIMARY KEY CHECK(singleton=1), nonce TEXT NOT NULL)"
            )
            if db.execute("SELECT 1 FROM queue_identity WHERE singleton=1").fetchone() is None:
                db.execute("INSERT INTO queue_identity VALUES (1,?)", (uuid4().hex,))

    @staticmethod
    def database_identity(db: sqlite3.Connection) -> str:
        """Bind authorization to this SQLite queue instance without exposing its path."""
        path = Path(next(row[2] for row in db.execute("PRAGMA database_list") if row[1] == "main"))
        info = path.stat()
        nonce = db.execute("SELECT nonce FROM queue_identity WHERE singleton=1").fetchone()
        if nonce is None or not isinstance(nonce[0], str) or len(nonce[0]) != 32:
            raise ValueError("invalid_queue_identity")
        return digest(
            json.dumps(
                [
                    "queue/v2",
                    os.path.normcase(str(path.resolve())),
                    info.st_dev,
                    info.st_ino,
                    nonce[0],
                ]
            )
        )

    def for_batch(self, queue_sha: str) -> "Queue":
        """Use a per-run identity pin without mutating the queue shared by other callers."""
        bound = copy.copy(self)
        bound._approved_queue = queue_sha
        return bound

    @contextmanager
    def read(self) -> Iterator[sqlite3.Connection]:
        with self._connect() as db:
            yield db

    @contextmanager
    def write(self) -> Iterator[sqlite3.Connection]:
        with self._connect(write=True) as db:
            yield db

    @contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        if write:
            db = sqlite3.connect(self.path, isolation_level=None, timeout=5)
        else:
            db = sqlite3.connect(
                self.path.as_uri() + "?mode=ro", uri=True, isolation_level=None, timeout=5
            )
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if (
                self._approved_queue is not None
                and self.database_identity(db) != self._approved_queue
            ):
                raise ValueError("stale_batch_plan")
            yield db
            db.commit()
        finally:
            db.close()  # Automatically roll back on exceptions.

    def submit(self, job: Job, *, decision: dict[str, object] | None = None) -> str:
        with self.write() as db:
            return self._submit(db, job, decision=decision)

    def require_executor_access(self, kind: str) -> None:
        if self._headless:
            access.require(kind)

    def require_access(self, job: Job) -> None:
        self.require_executor_access(job.kind)

    def _submit(
        self, db: sqlite3.Connection, job: Job, *, decision: dict[str, object] | None = None
    ) -> str:
        spec = job.serialize()
        row = db.execute("SELECT task_id,spec FROM jobs WHERE submit_key=?", (job.key,)).fetchone()
        if row:
            if row["spec"] != spec:
                raise ValueError("key_conflict")
            return str(row["task_id"])
        self.require_access(job)
        if (
            db.execute(
                "SELECT 1 FROM sqlite_master WHERE type='table' AND name='optimized_plans_v1'"
            ).fetchone()
            and db.execute(
                "SELECT 1 FROM optimized_plans_v1 WHERE submit_key=?", (job.key,)
            ).fetchone()
        ):
            raise ValueError("key_conflict")
        task = uuid4().hex
        db.execute(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at,decision) "
            "VALUES (?,?,?,'pending',?,?)",
            (task, job.key, spec, time.time(), json.dumps(decision) if decision else None),
        )
        _event(db, task, "pending", "submitted")
        return task

    def lookup(self, key: str) -> tuple[str, Job] | None:
        with self.read() as db:
            row = db.execute("SELECT task_id,spec FROM jobs WHERE submit_key=?", (key,)).fetchone()
            if row is None:
                return None
            return row["task_id"], Job(**json.loads(row["spec"]))

    def set_quota(
        self,
        pool: str,
        *,
        remaining: int | None,
        reserve: int,
        source: str,
        observed_at: float,
        valid_until: float,
        reset_at: float | None = None,
    ) -> dict[str, Any]:
        with self.write() as db:
            pool_identity.check_observation(db, pool, observed_at)
            return quota.record(
                db,
                pool,
                remaining=remaining,
                reserve=reserve,
                source=source,
                observed_at=observed_at,
                valid_until=valid_until,
                reset_at=reset_at,
                now=time.time(),
            )

    def quota(self, pool: str) -> dict[str, Any]:
        with self.write() as db:
            return quota.status(db, pool, time.time())

    def optimized_capacity(self, pool: str, token_charge: int) -> int:
        """Non-reserving preview for an automatic plan. Claim checks the live snapshot."""
        with self.write() as db:
            view = windows.status(db, pool, time.time())
            return windows.optimized_capacity(db, view, token_charge)

    def pool_status(
        self,
        pool: str,
        limits: Pool,
        *,
        binding_hash: str | None = None,
        credential_refs: tuple[str, ...] | None = None,
    ) -> dict[str, Any]:
        """Non-reserving preview. claim() rechecks under the writer lock."""
        with self.write() as db:
            return _pool_status(db, pool, limits, binding_hash, credential_refs=credential_refs)

    def check_pool_identity(
        self, pool: str, binding_hash: str, credential_refs: tuple[str, ...]
    ) -> str | None:
        with self.read() as db:
            return pool_identity.reason(db, pool, binding_hash, credential_refs)

    def get_job(self, task: str) -> Job:
        with self.read() as db:
            return Job(**json.loads(_row(db, task)["spec"]))

    def claim(
        self,
        task: str,
        limits: Pool | None,
        *,
        timeout: float,
        permit: str | None = None,
        credential_refs: tuple[str, ...] | None = None,
    ) -> Claim:
        retry_budget_exhausted = False
        if not 0 < timeout <= 3600:
            raise ValueError("invalid_timeout")
        with self.write() as db:
            row = _row(db, task)
            if row["state"] != "pending":
                raise ValueError("not_pending")
            node = admission.node(db, task)
            if node:
                if permit is None:
                    raise ValueError("batch_required")
                key = (node["batch"],)
                plan = db.execute("SELECT plan FROM batches WHERE id=?", key).fetchone()
                info = json.loads(plan[0]) if plan else {}
                identity = self._approved_queue or self.database_identity(db)
                if not isinstance(info, dict) or info.get("queue_sha256") != identity:
                    raise ValueError("stale_batch_plan")
            job = Job(**json.loads(row["spec"]))
            chain = json.loads(row["decision"]).get("cascade") if row["decision"] else None
            if chain is not None and (not permit or permit != chain):
                raise ValueError("cascade_required")
            # Recheck every attempt, including retries and jobs submitted before a switch
            # changed. No claim, ticket consumption or budget reservation on denial.
            self.require_access(job)
            reason = None
            capacity = 1
            if job.pool:
                if limits is None:
                    raise ValueError("missing_pool_limits")
                status = _pool_status(
                    db,
                    job.pool,
                    limits,
                    _identity(job, row["decision"]),
                    credential_refs=credential_refs,
                    claiming=True,
                )
                reason = status["reason"]
                if not reason and chain is not None and status["windows"]["configured"]:
                    charge = windows.optimized_charge(db, task)
                    if charge is not None and not windows.optimized_capacity(
                        db, status["windows"], charge
                    ):
                        reason = windows.OPTIMIZED_LIMIT
                capacity = status["max_parallel"] - status["held"]
                if (
                    reason in pool_identity.ERRORS
                    or reason in TRANSIENT_GATES
                    or reason == "pool_limits_changed"
                ):
                    raise ValueError(reason)
                if not reason:
                    db.execute(
                        "INSERT OR IGNORE INTO pools VALUES (?,?,?)",
                        (job.pool, limits.max_parallel, limits.max_attempts),
                    )
                    db.execute(
                        "UPDATE quota_snapshots SET charged=charged+1 WHERE pool=?", (job.pool,)
                    )
            if reason:
                # The budget can change between a rejection and reclaiming its retry.
                if db.execute("SELECT 1 FROM attempts WHERE task_id=?", (task,)).fetchone():
                    code = "retry_budget_exhausted" if reason == "pool_exhausted" else reason
                    _event(db, task, "failed", code)
                    retry_budget_exhausted = code == "retry_budget_exhausted"
            else:
                admission.check_claim(db, task, job.pool, permit, capacity)
                feedback = ""
                if job.acceptance and job.retry_on_reject:
                    previous = db.execute(
                        "SELECT observation FROM attempts WHERE task_id=? AND reason='check_failed'",
                        (task,),
                    ).fetchone()
                    if previous:
                        feedback = acceptance.correction(previous["observation"])
                claim = Claim(task, uuid4().hex, job, feedback)
                now = time.time()
                if job.pool:
                    pool_identity.permit(db, claim.attempt_id)
                if chain is not None:
                    # Released by the INSERT trigger, or by rolling back this claim.
                    updated = db.execute(
                        "UPDATE cascade_steps SET permit=? WHERE task=? AND plan_sha=? AND spec_sha=?",
                        (claim.attempt_id, task, chain, digest(row["spec"])),
                    )
                    if updated.rowcount != 1:
                        raise ValueError("cascade_evidence_changed")
                db.execute(
                    "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline,claim_version) "
                    "VALUES (?,?,?,'running',?,?,5)",
                    (claim.attempt_id, task, job.pool, now, now + timeout + 5),
                )
                _event(db, task, "running", "reserved")
                return claim
        if retry_budget_exhausted:
            raise RetryBudgetExhausted("pool_exhausted")
        raise ValueError(reason)

    def cancelled(self, claim: Claim) -> bool:
        with self.read() as db:
            # The supervisor polls frequently. Avoid loading the entire context each time.
            row = db.execute("SELECT state FROM jobs WHERE task_id=?", (claim.task_id,)).fetchone()
            if row is None:
                raise ValueError("unknown_task")
            return bool(row["state"] != "running")

    def finish(
        self, claim: Claim, observed: Execution, elapsed_ns: int, *, cli_client: str | None = None
    ) -> bool:
        """Record this attempt. Return True only for an explicitly replayable rejection."""
        with self.write() as db:
            task = claim.task_id
            row = _row(db, task)
            if row["state"] not in ("running", "cancelling"):
                raise ValueError("stale_attempt")
            job = Job(**json.loads(row["spec"]))
            evidence = asdict(observed)
            if job.kind == "cli" and cli_client in ("claude", "codex"):
                evidence["cli_client"] = cli_client
            state, reason = _verdict(
                job,
                observed,
                row["state"] == "cancelling",
                evidence,
                row_hints=bool(row["decision"] and json.loads(row["decision"]).get("cascade")),
            )
            if job.kind == "api":
                _track_route(db, _identity(job, row["decision"]), observed)
            batch_node = admission.node(db, task)
            state, reason, mismatch = _finalize_verdict(job, observed, state, reason, batch_node)
            state, reason, artifact, raw = _extract_artifact(
                job, observed, evidence, state, reason, batch_node
            )
            _settle_attempt(
                db,
                claim,
                task,
                job,
                observed,
                evidence,
                state,
                reason,
                artifact,
                raw,
                elapsed_ns,
            )
            return _schedule_retry(
                db, task, job, row, state, reason, observed, mismatch, batch_node
            )

    def cancel(self, task: str) -> None:
        with self.write() as db:
            state = _row(db, task)["state"]
            if state in ("cancelling", "cancelled"):
                return
            if state not in ("pending", "running", "review"):
                raise ValueError("cannot_cancel")
            db.execute("DELETE FROM batch_tickets WHERE task=?", (task,))
            if state == "review":
                admission.proof_required(db, task)
                db.execute(
                    "UPDATE jobs SET artifact=NULL,artifact_sha256=NULL WHERE task_id=?", (task,)
                )
                db.execute(
                    "UPDATE attempts SET state='cancelled' WHERE task_id=? AND state='review'",
                    (task,),
                )
            _event(
                db, task, "cancelling" if state == "running" else "cancelled", "cancel_requested"
            )

    def review(self, task: str, sha256: str, *, accept: bool) -> None:
        with self.write() as db:
            row = _row(db, task)
            if row["state"] != "review" or type(accept) is not bool:
                raise ValueError("not_in_review")
            if sha256 != row["artifact_sha256"] or digest(row["artifact"]) != sha256:
                raise ValueError("digest_mismatch")
            admission.proof_required(db, task, accept=accept)
            state, reason = ("accepted", "approved") if accept else ("failed", "rejected")
            if not accept:
                db.execute(
                    "UPDATE jobs SET artifact=NULL,artifact_sha256=NULL WHERE task_id=?", (task,)
                )
            db.execute(
                "UPDATE attempts SET state=?,reason=? WHERE task_id=? AND state='review'",
                (state, reason, task),
            )
            _event(db, task, state, reason)

    def recover(self, *, now: float | None = None) -> list[str]:
        """Fence expired workers. Never start a new attempt on ambiguous state."""
        with self.write() as db:
            expired = db.execute(
                "SELECT * FROM attempts WHERE state='running' AND deadline<=?",
                (time.time() if now is None else now,),
            ).fetchall()
            for item in expired:
                db.execute(
                    "UPDATE attempts SET state='uncertain',reason='receipt_lost' WHERE attempt_id=?",
                    (item["attempt_id"],),
                )
                _event(db, item["task_id"], "uncertain", "receipt_lost")
            return [item["task_id"] for item in expired]

    def resolve(self, task: str, attempt: str) -> None:
        """Operator has reconciled effects and confirmed the worker has stopped."""
        with self.write() as db:
            admission.proof_required(db, task)
            changed = db.execute(
                "UPDATE attempts SET state='failed',settled_at=? "
                "WHERE task_id=? AND attempt_id=? AND state='uncertain'",
                (time.time(), task, attempt),
            )
            if changed.rowcount != 1:
                raise ValueError("not_uncertain")
            _event(db, task, "failed", "reconciled_without_acceptance")

    def inspect(
        self,
        task: str,
        *,
        show_artifact: bool = False,
        with_gate: bool = False,
        initial_limits: Pool | None = None,
    ) -> dict[str, Any]:
        # A receipt can latch a stale observation, but never reserves budget.
        with self.write() if with_gate else self.read() as db:
            return self._inspect(
                db,
                task,
                show_artifact=show_artifact,
                with_gate=with_gate,
                initial_limits=initial_limits,
            )

    @staticmethod
    def _inspect(
        db: sqlite3.Connection,
        task: str,
        *,
        show_artifact: bool = False,
        with_gate: bool = False,
        initial_limits: Pool | None = None,
    ) -> dict[str, Any]:
        row = _row(db, task)
        job = Job(**json.loads(row["spec"]))
        attempts = []
        for attempt in db.execute("SELECT * FROM attempts WHERE task_id=? ORDER BY rowid", (task,)):
            data = dict(attempt)
            del data["claim_version"]
            data["observation"] = json.loads(data["observation"]) if data["observation"] else None
            proof = data["observation"] or {}
            if "json_repair" in proof or (
                job.repair_json and json_repair.has_source(db, data["attempt_id"])
            ):
                if (
                    not job.repair_json
                    or job.acceptance is None
                    or not _repair_transport(job, proof)
                    or data["reason"] != "verified"
                    or data["state"] != "accepted"
                    or row["state"] != "accepted"
                    or row["artifact_sha256"] != proof.get("artifact_sha256")
                ):
                    raise ValueError("invalid_json_repair_evidence")
                json_repair.validate(db, data["attempt_id"], job.acceptance, row["artifact"], proof)
            attempts.append(data)
        result: dict[str, Any] = {
            "task_id": task,
            "state": row["state"],
            "capability": job.capability,
            "route": job.route,
            "kind": job.kind,
            "pool": job.pool,
            "requested_model": job.requested_model,
            "origin": job.origin,
            "retry_on_reject": job.retry_on_reject,
            "expected_sha256": job.expected_sha256,
            "brief_sha256": digest(job.brief),
            "artifact_sha256": row["artifact_sha256"],
            "attempts": attempts,
            "events": [
                dict(e)
                for e in db.execute(
                    "SELECT state,reason,at FROM events WHERE task_id=? ORDER BY seq", (task,)
                )
            ],
        }
        if with_gate and row["state"] == "pending" and job.pool:
            limits = db.execute(
                "SELECT max_parallel,max_attempts FROM pools WHERE pool=?", (job.pool,)
            ).fetchone()
            known_limits = Pool(*limits) if limits else initial_limits
            budget = (
                _pool_status(db, job.pool, known_limits, _identity(job, row["decision"]))
                if known_limits
                else _gates(db, job.pool)
            )
            if known_limits and not budget["reason"]:
                ticket = db.execute(
                    "SELECT seq FROM batch_tickets WHERE task=? AND expires>?", (task, time.time())
                ).fetchone()
                ahead = admission.queued_ahead(db, job.pool, seq=ticket[0] if ticket else None)
                if ahead >= known_limits.max_parallel - budget["held"]:
                    budget["reason"] = "pool_busy"
            if budget["reason"]:
                result["blocked_by"] = budget["reason"]
                if budget["cooldown_until"]:
                    result["cooldown_until"] = budget["cooldown_until"]
        if with_gate and row["state"] == "pending":
            current = admission.node(db, task)
            if current:
                result["blocked_by"] = (
                    admission.blocked(db, current) or result.get("blocked_by") or "batch_required"
                )
        if row["decision"]:
            result["decision"] = json.loads(row["decision"])
        if job.acceptance:
            result["acceptance"] = acceptance.summary(job.acceptance)
        if job.repair_json:
            result["repair_json"] = True
        if job.vision is not None:
            from .vision import request_summary

            result["vision"] = request_summary(
                job.vision, job.brief, job.binding_hash, job.requested_model
            )
        if job.context is not None:
            result["context_bytes"] = len(job.context.encode())
            result["context_sha256"] = digest(job.context)
        if show_artifact:
            result["artifact"] = row["artifact"]
        return result

    def recent(self, limit: int = 25) -> list[dict[str, Any]]:
        if not 1 <= limit <= 200:
            raise ValueError("invalid_limit")
        with self.read() as db:
            return [
                dict(row)
                for row in db.execute(
                    "SELECT task_id,state,created_at FROM jobs ORDER BY rowid DESC LIMIT ?",
                    (limit,),
                )
            ]

    def extend_pool(
        self, name: str, amount: int, *, expected: int | None = None, execute: bool = False
    ) -> dict[str, Any]:
        """Explicit operator grant. Never reset usage, reservations or external windows."""
        if (
            not identifier(name)
            or type(amount) is not int
            or amount <= 0
            or type(execute) is not bool
        ):
            raise ValueError("invalid_pool_extension")
        if (execute or expected is not None) and type(expected) is not int:
            raise ValueError("expected_max_required")
        with self.write() if execute else self.read() as db:
            row = db.execute(
                "SELECT max_parallel,max_attempts FROM pools WHERE pool=?", (name,)
            ).fetchone()
            if not row:
                raise ValueError("unknown_pool")
            limits = Pool(*row)
            status = _pool_status(db, name, limits)
            current = status["max_attempts"]
            if expected is not None and expected != current:
                raise ValueError("pool_extension_stale")
            if amount > limits.max_attempts or current + amount > 10**9:
                raise ValueError("invalid_pool_extension")
            if status["held"]:
                raise ValueError("unsettled_attempts")
            if status["reserved_total"] != current:
                raise ValueError("pool_not_exhausted")
            if execute:
                db.execute(
                    "INSERT INTO pool_extensions VALUES (?,?,?,?)",
                    (name, current, current + amount, time.time()),
                )
            return dict(
                pool=name,
                applied=execute,
                initial_limit=limits.max_attempts,
                previous_limit=current,
                new_limit=current + amount,
                reserved_total=current,
                other_gate=_gates(db, name)["reason"],
            )

    def pools(self) -> list[dict[str, Any]]:
        with self.read() as db:
            return [
                dict(row)
                for row in db.execute(
                    "SELECT p.pool,p.max_parallel,coalesce((SELECT max(new_limit) FROM pool_extensions "
                    "WHERE pool=p.pool),p.max_attempts) AS max_attempts,count(a.attempt_id) AS reserved_total, "
                    "count(*) FILTER (WHERE a.state IN ('running','uncertain')) AS held "
                    "FROM pools p LEFT JOIN attempts a USING(pool) GROUP BY p.pool ORDER BY p.pool"
                )
            ]
