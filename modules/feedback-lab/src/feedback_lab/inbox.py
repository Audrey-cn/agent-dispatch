"""One offline inbox per public question and period. No account or consent database."""

from __future__ import annotations

import hashlib
import json
import os
import stat
import sys
import time
from collections.abc import Iterable, Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Any

from .contribution import Question, _encode, _validate, summarize

_LIMIT = 4096
_MAX_BYTES = 320 * 1024
_HEADER = b"feedback-lab.inbox/v1 "
_LOCK = ".feedback-lab-writing"
_Rows = dict[str, list[str]]


def _private(info: os.stat_result, *, directory: bool = False) -> None:
    if (
        not (stat.S_ISDIR(info.st_mode) if directory else stat.S_ISREG(info.st_mode))
        or (not directory and info.st_nlink != 1)
        or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        or (os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077))
    ):
        raise ValueError("unsafe_inbox")


def _location(path: Path) -> Path:
    if (
        path.drive.startswith("\\")
        or ".." in path.parts
        or not path.name
        or any(p.casefold() == _LOCK or "\0" in p for p in path.parts)
        or (path.drive and not path.is_absolute())
        or (
            os.name == "nt"
            and any(":" in p or p.endswith((" ", ".")) for p in path.parts if p != path.anchor)
        )
    ):
        raise ValueError("unsafe_inbox")
    path = path.absolute()
    # Walk from the root so we reject junctions before descending into them.
    for parent in reversed(path.parents):
        info = parent.lstat()
        if parent == path.parent:
            _private(info, directory=True)
        elif sys.platform == "darwin" and info.st_uid == 0 and str(parent) in ("/tmp", "/var"):  # noqa: S108 - whitelisted macOS aliases
            continue  # System aliases of /private/tmp and /private/var.
        elif (
            not stat.S_ISDIR(info.st_mode)
            or getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        ):
            raise ValueError("unsafe_inbox")
    return path


def _read(path: Path) -> bytes | None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return None
    _private(info)
    if not 0 < info.st_size <= _MAX_BYTES:
        raise ValueError("invalid_inbox")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    with os.fdopen(os.open(path, flags | getattr(os, "O_NOFOLLOW", 0)), "rb") as stream:
        opened = os.fstat(stream.fileno())
        _private(opened)
        if not os.path.samestat(info, opened):
            raise ValueError("unsafe_inbox")
        raw = stream.read(_MAX_BYTES + 1)
        after = os.fstat(stream.fileno())
        if (
            len(raw) != opened.st_size
            or len(raw) > _MAX_BYTES
            or after.st_size != opened.st_size
            or after.st_mtime_ns != opened.st_mtime_ns
            or after.st_ctime_ns != opened.st_ctime_ns
            or after.st_nlink != 1
        ):
            raise ValueError("invalid_inbox")
        return raw


@contextmanager
def _writer(directory: Path) -> Iterator[Path]:
    # A lock on the inbox inode would be lost on replacement. Never break a stale lock.
    lock = directory / _LOCK
    deadline = time.monotonic() + 5
    while True:
        try:
            lock.mkdir(mode=0o700)
            break
        except FileExistsError:
            if time.monotonic() >= deadline:
                raise ValueError("inbox_busy") from None
            time.sleep(0.02)
    try:
        yield lock
    finally:
        lock.rmdir()


def _publish(path: Path, lock: Path, prior: bytes | None, raw: bytes) -> None:
    if len(raw) > _MAX_BYTES:
        raise ValueError("invalid_inbox")
    staged = lock / "pending"
    fd = os.open(staged, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(raw)
            stream.flush()
            os.fsync(stream.fileno())
        if prior is None:
            os.link(staged, path)  # Never overwrite a file created by an unrelated process.
        else:
            if _read(path) != prior:
                raise ValueError("inbox_changed")
            staged.replace(path)
    finally:
        staged.unlink(missing_ok=True)


def _pack(question: Question, period: int, rows: _Rows) -> bytes:
    body = _encode([question.policy, period, rows])
    return _HEADER + hashlib.sha256(body).hexdigest().encode() + b"\n" + body


def _summary(question: Question, period: int | None, rows: _Rows) -> dict[str, Any]:
    # Reuse the public report checks and both suppression thresholds, including on reads.
    public = question.public()
    return summarize(
        question,
        (
            _encode(dict(public, period=period, report_id=key, size=size, rate=rate))
            for key, (size, rate) in rows.items()
        ),
    )


def _unpack(question: Question, raw: bytes | None) -> tuple[int | None, _Rows, dict[str, Any]]:
    if raw is None:
        return None, {}, summarize(question, ())
    try:
        payload = json.loads(raw.partition(b"\n")[2].decode("ascii"))
        if type(payload) is list and len(payload) == 3:
            _, period, rows = payload
            if (
                type(rows) is dict
                and 1 <= len(rows) <= _LIMIT
                and all(type(v) is list and len(v) == 2 for v in rows.values())
                and _pack(question, period, rows) == raw
            ):
                return period, rows, _summary(question, period, rows)
    except (ValueError, RecursionError, OverflowError):
        pass
    raise ValueError("invalid_inbox")


def _receipt(summary: dict[str, Any], added: int, duplicates: int) -> dict[str, Any]:
    return dict(
        schema="feedback-lab.inbox-receipt/v1",
        added=added,
        duplicates=duplicates,
        summary=summary,
        uploaded=False,
        release_authorized=False,
    )


def inspect(question: Question, path: Path) -> dict[str, Any]:
    """Read without creating anything. A missing inbox has an empty summary."""
    try:
        _, _, summary = _unpack(question, _read(_location(path)))
        return _receipt(summary, 0, 0)
    except OSError:
        raise ValueError("inbox_unavailable") from None


def ingest(question: Question, path: Path, reports: Iterable[bytes]) -> dict[str, Any]:
    """Atomically add a bounded batch. A repeated ID must carry the same fields."""
    try:
        # Validate and consume external input before taking the local writer lock.
        batch: _Rows = {}
        period = None
        count = 0
        for count, raw in enumerate(reports, 1):
            if count > _LIMIT:
                raise ValueError("too_many_contributions")
            doc = _validate(raw, question)
            if period is not None and doc["period"] != period:
                raise ValueError("mixed_periods")
            period = doc["period"]
            # Scope the deduplication key to this policy and period. Never retain raw IDs.
            identity = _encode([question.policy, period, doc["report_id"]])
            key = hashlib.blake2b(identity, digest_size=16).hexdigest()
            fields = [doc["size"], doc["rate"]]
            if batch.setdefault(key, fields) != fields:
                raise ValueError("contribution_conflict")
        if period is None:
            return inspect(question, path)
        path = _location(path)
        with _writer(path.parent) as lock:
            prior = _read(path)
            stored_period, rows, previous = _unpack(question, prior)
            if stored_period is not None and stored_period != period:
                raise ValueError("mixed_periods")
            before = len(rows)
            for key, fields in batch.items():
                if rows.setdefault(key, fields) != fields:
                    raise ValueError("contribution_conflict")
                if len(rows) > _LIMIT:
                    raise ValueError("too_many_contributions")
            added = len(rows) - before
            if not added:
                return _receipt(previous, 0, count)
            result = _receipt(_summary(question, period, rows), added, count - added)
            _publish(path, lock, prior, _pack(question, period, rows))
            return result
    except OSError:
        raise ValueError("inbox_unavailable") from None
