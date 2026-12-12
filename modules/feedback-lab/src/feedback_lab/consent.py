"""Private, scoped permission and bounded local staging. No transport or event log."""

import hashlib
import os
import re
import secrets
import sqlite3
import stat
import tempfile
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any

_WEEK = 604800
_MAX_BYTES = 16 * 1024
_APP_ID = 0x464C4142  # FLAB
_HEX = re.compile("[0-9a-f]{64}")
_LOCK = threading.RLock()
_SCHEMA = (
    "CREATE TABLE choices(app TEXT, scope TEXT, policy TEXT NOT NULL, "
    "state TEXT NOT NULL, since INTEGER, epoch TEXT, PRIMARY KEY(app,scope))",
    "CREATE TABLE slots(app TEXT PRIMARY KEY, period INTEGER NOT NULL, "
    "scope TEXT, epoch TEXT, digest TEXT, payload BLOB)",
)
_CLEAR = "UPDATE slots SET scope=NULL,epoch=NULL,digest=NULL,payload=NULL WHERE app=? AND scope=?"


def _valid_hash(value: object) -> bool:
    return type(value) is str and _HEX.fullmatch(value) is not None


def _check_period(value: object) -> None:
    if type(value) is not int or not 0 <= value <= 2**31:
        raise ValueError("invalid_contribution_period")


def _check(app: str, scope: str, policy: str) -> None:
    if (
        type(app) is not str
        or not re.fullmatch("[a-z][a-z0-9_-]{0,63}", app)
        or not _valid_hash(scope)
        or not _valid_hash(policy)
    ):
        raise ValueError("invalid_consent_scope")


def _create(path: Path) -> None:
    # Publish a complete database, never an empty file another process might adopt.
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(dir=path.parent)
    os.close(fd)
    try:
        with closing(sqlite3.connect(name)) as db, db:
            db.execute("BEGIN IMMEDIATE")
            db.execute(f"PRAGMA application_id={_APP_ID}")
            db.execute("PRAGMA user_version=1")
            for ddl in _SCHEMA:
                db.execute(ddl)
        try:
            os.link(name, path)
        except FileExistsError:
            pass  # The concurrently created file is checked below.
    finally:
        os.unlink(name)


def _file(path: Path) -> None:
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_nlink != 1
        or (os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077))
    ):
        raise ValueError("unsafe_consent_file")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        header = stream.read(72)
        if (
            not os.path.samestat(info, os.fstat(stream.fileno()))
            or header[:16] != b"SQLite format 3\0"
            or header[18:20] != b"\x01\x01"
            or int.from_bytes(header[68:72], "big") != _APP_ID
        ):
            raise ValueError("invalid_consent_store")


@contextmanager
def _database(
    path: Path, *, create: bool = False, wait: bool = True
) -> Iterator[sqlite3.Connection]:
    # Opening and closing an independent header fd must not release a sibling
    # thread's POSIX locks. SQLite serializes competing processes.
    if not _LOCK.acquire(blocking=wait):
        raise ValueError("consent_store_unavailable")
    try:
        if create and not path.exists():
            _create(path)
        _file(path)
        uri = path.as_uri() + "?mode=rw"
        timeout = 5.0 if wait else 0.0
        with (
            closing(sqlite3.connect(uri, uri=True, isolation_level=None, timeout=timeout)) as db,
            db,
        ):
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            db.execute("PRAGMA secure_delete=ON")
            db.execute("BEGIN IMMEDIATE")
            if (
                db.execute("PRAGMA application_id").fetchone()[0] != _APP_ID
                or db.execute("PRAGMA user_version").fetchone()[0] != 1
                or tuple(
                    row[0]
                    for row in db.execute(
                        "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name"
                    )
                )
                != _SCHEMA
            ):
                raise ValueError("invalid_consent_store")
            yield db
    except (OSError, sqlite3.Error):
        raise ValueError("consent_store_unavailable") from None
    finally:
        _LOCK.release()


def _status(state: str, since: int | None = None, epoch: str | None = None) -> dict[str, Any]:
    return dict(state=state, enabled=state == "enabled", since=since, epoch=epoch)


def _current(db: sqlite3.Connection, app: str, scope: str, policy: str) -> dict[str, Any]:
    row = db.execute(
        "SELECT policy,state,since,epoch FROM choices WHERE app=? AND scope=?", (app, scope)
    ).fetchone()
    if row is None:
        return _status("unasked")
    prior, state, since, epoch = row
    if state in ("declined", "renewal_required"):
        return _status(state)
    if (
        state != "enabled"
        or not _valid_hash(prior)
        or type(since) is not int
        or since < 0
        or type(epoch) is not str
        or not re.fullmatch("[0-9a-f]{32}", epoch)
    ):
        raise ValueError("invalid_consent_store")
    if policy == prior:
        return _status(state, since, epoch)
    # A reader using the old policy must not resurrect the previous grant.
    db.execute(_CLEAR, (app, scope))
    db.execute(
        "UPDATE choices SET state='renewal_required',since=NULL,epoch=NULL WHERE app=? AND scope=?",
        (app, scope),
    )
    return _status("renewal_required")


class ConsentStore:
    """One per installation in an operator-owned directory. Payloads are prevalidated."""

    def __init__(self, path: Path, *, clock: Callable[[], float] | None = None):
        self.path = path.absolute()
        if self.path.drive.startswith("\\"):
            raise ValueError("unsafe_consent_file")
        self._clock = clock if clock is not None else time.time

    def status(self, app: str, scope: str, policy: str, *, wait: bool = True) -> dict[str, Any]:
        _check(app, scope, policy)
        if not os.path.lexists(self.path):
            return _status("unasked")
        with _database(self.path, wait=wait) as db:
            return _current(db, app, scope, policy)

    def choose(self, app: str, scope: str, policy: str, *, enabled: bool) -> dict[str, Any]:
        _check(app, scope, policy)
        if type(enabled) is not bool:
            raise ValueError("invalid_consent_choice")
        with _database(self.path, create=True) as db:
            state = "enabled" if enabled else "declined"
            since = int(self._clock()) if enabled else None
            epoch = secrets.token_hex(16) if enabled else None
            db.execute(_CLEAR, (app, scope))
            db.execute(
                "INSERT OR REPLACE INTO choices VALUES (?,?,?,?,?,?)",
                (app, scope, policy, state, since, epoch),
            )
            return _status(state, since, epoch)

    @contextmanager
    def _authorized(
        self, app: str, scope: str, policy: str
    ) -> Iterator[tuple[sqlite3.Connection, dict[str, Any], int]]:
        _check(app, scope, policy)
        if os.path.lexists(self.path):
            with _database(self.path) as db:
                grant = _current(db, app, scope, policy)
                if grant["enabled"]:
                    yield db, grant, int(self._clock()) // _WEEK - 1
                    return
        # Commit a policy invalidation before reporting a denied operation.
        raise ValueError("consent_required")

    def stage(
        self, app: str, scope: str, policy: str, *, epoch: str, period: int, payload: bytes
    ) -> str:
        """Seal one prevalidated report, scoped to the last complete UTC block."""
        if type(payload) is not bytes or not 0 < len(payload) <= _MAX_BYTES:
            raise ValueError("invalid_contribution_size")
        digest = hashlib.sha256(payload).hexdigest()
        with self._authorized(app, scope, policy) as (db, grant, latest):
            if type(epoch) is not str or epoch != grant["epoch"]:
                raise ValueError("stale_consent")
            _check_period(period)
            if period != latest or period * _WEEK < grant["since"]:
                raise ValueError("invalid_contribution_period")
            row = db.execute(
                "SELECT period,scope,epoch,digest,payload FROM slots WHERE app=?", (app,)
            ).fetchone()
            if row:
                _check_period(row[0])
            if row and row[0] >= period:
                if row != (period, scope, epoch, digest, payload):
                    raise ValueError("contribution_period_used")
                return digest
            db.execute(
                "INSERT OR REPLACE INTO slots VALUES (?,?,?,?,?,?)",
                (app, period, scope, epoch, digest, payload),
            )
        return digest

    @staticmethod
    def _read(
        db: sqlite3.Connection, app: str, scope: str, grant: dict[str, Any], latest: int
    ) -> bytes | None:
        row = db.execute(
            "SELECT period,epoch,digest,payload FROM slots WHERE app=? AND scope=?", (app, scope)
        ).fetchone()
        if row is None:
            return None
        period, epoch, digest, payload = row
        if (
            type(period) is not int
            or period * _WEEK < grant["since"]
            or epoch != grant["epoch"]
            or type(payload) is not bytes
            or not 0 < len(payload) <= _MAX_BYTES
            or hashlib.sha256(payload).hexdigest() != digest
        ):
            raise ValueError("invalid_contribution")
        if period != latest:
            db.execute(_CLEAR, (app, scope))
            return None
        return payload

    def pending(self, app: str, scope: str, policy: str) -> bytes | None:
        _check(app, scope, policy)
        if not os.path.lexists(self.path):
            return None
        with _database(self.path) as db:
            grant = _current(db, app, scope, policy)
            if not grant["enabled"]:
                return None
            return self._read(db, app, scope, grant, int(self._clock()) // _WEEK - 1)

    def availability(self, app: str, scope: str, policy: str, *, epoch: str, period: int) -> str:
        """Describe the last period's app-wide slot without exposing another scope."""
        with self._authorized(app, scope, policy) as (db, grant, latest):
            if grant["epoch"] != epoch or period != latest:
                raise ValueError("stale_consent")
            row = db.execute("SELECT period FROM slots WHERE app=?", (app,)).fetchone()
            if row:
                _check_period(row[0])
            if row is None or row[0] < latest:
                return "available"
            if row[0] == latest and self._read(db, app, scope, grant, latest) is not None:
                return "pending"
            return "period_used"

    def take(self, app: str, scope: str, policy: str, *, expected_sha256: str) -> bytes:
        """Consume exactly once, after checking that consent and preview still match."""
        with self._authorized(app, scope, policy) as (db, grant, latest):
            payload = self._read(db, app, scope, grant, latest)
            if payload is not None:
                if (
                    not _valid_hash(expected_sha256)
                    or expected_sha256 != hashlib.sha256(payload).hexdigest()
                ):
                    raise ValueError("contribution_changed")
                db.execute(_CLEAR, (app, scope))
                return payload
        raise ValueError("no_pending_contribution")
