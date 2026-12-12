"""A private, bounded append-only SQLite journal, separate from the dispatch queue."""

import hashlib
import os
import sqlite3
import stat
import threading
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any

from .http_api import _decode_json
from .private_files import encode_json, write_bytes

_APP_ID = 0x41445354  # ADST
_MAX_EVENTS = 1 + 200 + 60 + 60  # init, admissions, arms, reviews
_MAX_EVENT = 34 * 1024
_LOCK = threading.RLock()
_ERROR = "study_corrupt"


class Journal:
    def __init__(self, db: sqlite3.Connection):
        self.db = db
        self.head = "0" * 64
        self.events: list[dict[str, Any]] = []
        self.at = 0.0
        rows = db.execute("SELECT seq, payload, checksum FROM entries ORDER BY seq")
        try:
            for seq, payload, checksum in rows:
                if (
                    seq != len(self.events) + 1
                    or seq > _MAX_EVENTS
                    or not isinstance(payload, bytes)
                    or len(payload) > _MAX_EVENT
                    or checksum != self._checksum(payload)
                ):
                    raise ValueError
                item = _decode_json(payload)
                if not isinstance(item, dict):
                    raise ValueError
                self.at = item["at"]
                self.events.append(item)
                self.head = checksum
        except (KeyError, ValueError, RecursionError):
            raise ValueError(_ERROR) from None

    def _checksum(self, payload: bytes) -> str:
        return hashlib.sha256(bytes.fromhex(self.head) + payload).hexdigest()

    def append(self, event: dict[str, Any]) -> None:
        self.at = time.time()
        entry = {**event, "at": self.at}
        payload = encode_json(entry)
        if len(payload) > _MAX_EVENT or len(self.events) >= _MAX_EVENTS:
            raise ValueError("study_full")
        self.head = self._checksum(payload)
        self.db.execute(
            "INSERT INTO entries(seq,payload,checksum) VALUES (?,?,?)",
            (len(self.events) + 1, payload, self.head),
        )
        self.events.append(entry)


def _check_file(path: Path) -> None:
    info = path.lstat()
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_nlink != 1
        or info.st_size > 16 * 1024 * 1024
        or (os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077))
    ):
        raise ValueError("study_unsafe_path")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        header = stream.read(72)
        if (
            not os.path.samestat(info, os.fstat(stream.fileno()))
            or header[:16] != b"SQLite format 3\0"
            or header[18:20] != b"\x01\x01"
            or int.from_bytes(header[68:72], "big") != _APP_ID
        ):
            raise ValueError("study_wrong_database")


@contextmanager
def open_journal(path: Path, *, create: bool, write: bool) -> Iterator[Journal]:
    # Serialize header inspection too. Closing an independent fd can release
    # another thread's POSIX SQLite locks. BEGIN IMMEDIATE covers other processes.
    with _LOCK:
        if path.drive.startswith("\\"):
            raise ValueError("study_unsafe_path")
        if create:
            write_bytes(path, b"")
        else:
            _check_file(path)
        uri = path.absolute().as_uri() + ("?mode=rw" if write else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db, db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            if create:
                db.execute(f"PRAGMA application_id={_APP_ID}")
                db.execute("PRAGMA user_version=1")
                db.execute(
                    "CREATE TABLE entries (seq INTEGER PRIMARY KEY, payload BLOB NOT NULL,"
                    "checksum TEXT NOT NULL)"
                )
                for action in ("UPDATE", "DELETE"):
                    db.execute(
                        f"CREATE TRIGGER no_{action} BEFORE {action} ON entries "
                        "BEGIN SELECT RAISE(ABORT,'study_immutable'); END"
                    )
            if db.execute("PRAGMA application_id").fetchone()[0] != _APP_ID or (
                db.execute("PRAGMA user_version").fetchone()[0] != 1
            ):
                raise ValueError("study_wrong_database")
            journal = Journal(db)
            if not create and not journal.events:
                raise ValueError(_ERROR)
            yield journal
