"""Read one bounded task brief under an operator-selected workspace."""

import os
import stat
from pathlib import Path, PureWindowsPath

MAX_BRIEF_BYTES = 64 * 1024
_HAS_SAFE_OPEN = (
    os.open in os.supports_dir_fd
    and os.stat in os.supports_dir_fd
    and os.stat in os.supports_follow_symlinks
    and hasattr(os, "O_DIRECTORY")
    and hasattr(os, "O_NOFOLLOW")
    and hasattr(os, "O_NONBLOCK")
)


def _snapshot(workspace: Path, parts: tuple[str, ...]) -> bytes:
    # Anchor each lookup to the open parent. Re-resolving the string path would
    # let a changed directory entry redirect the read after validation.
    directory = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(workspace, directory)
    try:
        for part in parts[:-1]:
            child = os.open(part, directory, dir_fd=parent)
            os.close(parent)
            parent = child

        name = parts[-1]
        before = os.stat(name, dir_fd=parent, follow_symlinks=False)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError("brief_unavailable")
        # O_NONBLOCK also covers a FIFO substituted between stat and open.
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | getattr(os, "O_NOCTTY", 0)
        fd = os.open(name, flags, dir_fd=parent)
    finally:
        os.close(parent)

    try:
        opened = os.fstat(fd)
        if (
            not stat.S_ISREG(opened.st_mode)
            or opened.st_nlink != 1
            or not os.path.samestat(before, opened)
        ):
            raise ValueError("brief_changed")
        if opened.st_size > MAX_BRIEF_BYTES:
            raise ValueError("brief_too_large")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(MAX_BRIEF_BYTES + 1)
        after = os.fstat(fd)
        if len(data) > MAX_BRIEF_BYTES:
            raise ValueError("brief_too_large")
        if (
            len(data) != opened.st_size
            or opened.st_mtime_ns != after.st_mtime_ns
            or opened.st_ctime_ns != after.st_ctime_ns
            or after.st_nlink != 1
        ):
            raise ValueError("brief_changed")
        return data
    finally:
        os.close(fd)


def read_brief(workspace: Path, relative_path: str) -> str:
    """Snapshot a non-empty UTF-8 regular file, never following child links."""
    if not _HAS_SAFE_OPEN:
        raise ValueError("unsupported_platform")
    if (
        not isinstance(relative_path, str)
        or not relative_path
        or "\x00" in str(workspace)
        or "\x00" in relative_path
        or "\\" in relative_path
        or PureWindowsPath(relative_path).anchor
        or relative_path.rpartition("/")[2] in ("", ".")
    ):
        raise ValueError("invalid_brief_path")
    parts = Path(relative_path).parts
    if ".." in parts:
        raise ValueError("invalid_brief_path")
    try:
        raw = _snapshot(workspace, parts)
    except (OSError, UnicodeError):
        raise ValueError("brief_unavailable") from None
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError("invalid_brief_text") from None
    if not text.strip() or "\x00" in text:
        raise ValueError("invalid_brief_text")
    return text
