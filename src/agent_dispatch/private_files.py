"""Create private JSON files without overwriting an existing operator profile."""

import json
import os
import stat
from contextlib import suppress
from pathlib import Path


def encode_json(data: object) -> bytes:
    return json.dumps(
        data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()


def write_new(path: Path, data: object) -> None:
    write_bytes(path, encode_json(data))


def write_bytes(path: Path, encoded: bytes) -> None:
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError("output_exists") from None
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(encoded)
    except BaseException:
        with suppress(OSError):
            path.unlink()
        raise


def write_directory(directory: Path, files: dict[str, object]) -> None:
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("output_exists") from None
    created: list[Path] = []
    try:
        for name, data in files.items():
            path = directory / name
            write_new(path, data)
            created.append(path)
    except BaseException:
        for path in created:
            with suppress(OSError):
                path.unlink()
        with suppress(OSError):
            directory.rmdir()
        raise


def read_regular(path: Path, limit: int, error: str) -> bytes:
    """Check both sides of open. Don't follow a symlink or block on a FIFO."""
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
    flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NOCTTY", 0)
    try:
        if path.drive.startswith("\\"):
            raise ValueError
        before = path.lstat()
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError
        with os.fdopen(os.open(path, flags), "rb") as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(before, opened) or not stat.S_ISREG(opened.st_mode):
                raise ValueError
            if opened.st_size > limit:
                raise ValueError
            raw = stream.read(limit + 1)
            after = os.fstat(stream.fileno())
            if (
                len(raw) != opened.st_size
                or after.st_size != opened.st_size
                or after.st_mtime_ns != opened.st_mtime_ns
                or after.st_ctime_ns != opened.st_ctime_ns
                or after.st_nlink != 1
            ):
                raise ValueError
            return raw
    except (OSError, ValueError):
        raise ValueError(error) from None
