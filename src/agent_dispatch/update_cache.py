"""One private subscription per operator. Never infer a trust root from a workspace."""

import os
import sqlite3
import stat
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Subscription:
    source: str
    key: str
    enabled: int = 1
    checked: int = 0
    active: bytes | None = None
    pending: bytes | None = None
    error: str | None = None


def _path() -> Path:
    override = os.environ.get("AGENT_DISPATCH_CONFIG_DIR")
    root = Path(override) if override is not None else Path.home() / ".config" / "agent-dispatch"
    if not root.is_absolute() or root.drive.startswith("\\"):
        raise ValueError("invalid_update_directory")
    return root / "stable.sqlite3"


def _private(path: Path, *, directory: bool = False) -> None:
    info = path.lstat()
    mode = info.st_mode
    if not (stat.S_ISDIR(mode) if directory else stat.S_ISREG(mode) and info.st_nlink == 1):
        raise ValueError("unsafe_update_cache")
    if os.name == "posix" and (info.st_uid != os.geteuid() or mode & 0o077):
        raise ValueError("unsafe_update_cache")


@contextmanager
def cache(*, write: bool = False, create: bool = False) -> Iterator[sqlite3.Connection | None]:
    path = _path()
    if create:
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        _private(path.parent, directory=True)
        try:
            os.close(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
        except FileExistsError:
            pass
    try:
        _private(path)
    except FileNotFoundError:
        yield None
        return
    _private(path.parent, directory=True)
    mode = "rw" if write else "ro"
    with closing(
        sqlite3.connect(
            path.as_uri() + "?mode=" + mode, uri=True, timeout=0.1, isolation_level=None
        )
    ) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        # This writer lock is independent of all job databases. Readers keep
        # using the previous commit during a refresh. Process exit releases it.
        with db:
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if create:
                db.execute("""CREATE TABLE IF NOT EXISTS stable (
                id INTEGER PRIMARY KEY CHECK(id=1), source TEXT NOT NULL, key TEXT NOT NULL,
                enabled INTEGER NOT NULL, checked INTEGER NOT NULL, active BLOB,
                pending BLOB, error TEXT) STRICT""")
            yield db


def read(db: sqlite3.Connection | None) -> Subscription | None:
    if db is None:
        return None
    row = db.execute(
        "SELECT source,key,enabled,checked,active,pending,error FROM stable WHERE id=1"
    ).fetchone()
    return Subscription(*row) if row else None


def save(db: sqlite3.Connection, sub: Subscription) -> None:
    db.execute(
        "INSERT OR REPLACE INTO stable VALUES (1,?,?,?,?,?,?,?)",
        (sub.source, sub.key, sub.enabled, sub.checked, sub.active, sub.pending, sub.error),
    )
