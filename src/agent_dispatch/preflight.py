"""Read bounded task briefs, images and context under an operator-selected workspace."""

import os
import stat
from pathlib import Path, PureWindowsPath
from typing import Literal

MAX_BRIEF_BYTES = 64 * 1024
MAX_CONTEXT_BYTES = 1024 * 1024
MAX_IMAGE_BYTES = 4 * 1024 * 1024
_Input = Literal["brief", "context", "image"]
_HAS_SAFE_OPEN = (
    os.open in os.supports_dir_fd
    and os.stat in os.supports_dir_fd
    and os.stat in os.supports_follow_symlinks
    and hasattr(os, "O_DIRECTORY")
    and hasattr(os, "O_NOFOLLOW")
    and hasattr(os, "O_NONBLOCK")
)


def _snapshot(workspace: Path, parts: tuple[str, ...], kind: _Input) -> bytes:
    limit = {"brief": MAX_BRIEF_BYTES, "context": MAX_CONTEXT_BYTES, "image": MAX_IMAGE_BYTES}[kind]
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
            raise ValueError(f"{kind}_unavailable")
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
            raise ValueError(f"{kind}_changed")
        if opened.st_size > limit:
            raise ValueError(f"{kind}_too_large")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        after = os.fstat(fd)
        if len(data) > limit:
            raise ValueError(f"{kind}_too_large")
        if (
            len(data) != opened.st_size
            or opened.st_mtime_ns != after.st_mtime_ns
            or opened.st_ctime_ns != after.st_ctime_ns
            or after.st_nlink != 1
        ):
            raise ValueError(f"{kind}_changed")
        return data
    finally:
        os.close(fd)


def _is_windows_reparse_or_link(info: os.stat_result) -> bool:
    if stat.S_ISLNK(info.st_mode):
        return True
    attrs = getattr(info, "st_file_attributes", 0)
    reparse_flag = getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0x400)
    return bool(attrs & reparse_flag)


def _snapshot_windows(workspace: Path, parts: tuple[str, ...], kind: _Input) -> bytes:
    """Safe bounded workspace file snapshot on Windows without POSIX dir_fd."""
    limit = {"brief": MAX_BRIEF_BYTES, "context": MAX_CONTEXT_BYTES, "image": MAX_IMAGE_BYTES}[kind]
    ws_info = os.lstat(workspace)
    if _is_windows_reparse_or_link(ws_info) or not stat.S_ISDIR(ws_info.st_mode):
        raise ValueError(f"{kind}_unavailable")
    ws_real = str(workspace.resolve(strict=True))
    cur = workspace
    for part in parts[:-1]:
        cur = cur / part
        st = os.lstat(cur)
        if _is_windows_reparse_or_link(st) or not stat.S_ISDIR(st.st_mode):
            raise ValueError(f"{kind}_unavailable")
    target = cur / parts[-1]
    before = os.lstat(target)
    if (
        _is_windows_reparse_or_link(before)
        or not stat.S_ISREG(before.st_mode)
        or before.st_nlink != 1
    ):
        raise ValueError(f"{kind}_unavailable")
    target_real = str(target.resolve(strict=True))
    if os.path.commonpath([ws_real, target_real]) != ws_real:
        raise ValueError(f"{kind}_unavailable")
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0)
    fd = os.open(target, flags)
    try:
        opened = os.fstat(fd)
        if (
            not stat.S_ISREG(opened.st_mode)
            or opened.st_nlink != 1
            or not os.path.samestat(before, opened)
        ):
            raise ValueError(f"{kind}_changed")
        if opened.st_size > limit:
            raise ValueError(f"{kind}_too_large")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            data = stream.read(limit + 1)
        after = os.fstat(fd)
        if len(data) > limit:
            raise ValueError(f"{kind}_too_large")
        if (
            len(data) != opened.st_size
            or opened.st_mtime_ns != after.st_mtime_ns
            or opened.st_ctime_ns != after.st_ctime_ns
            or after.st_nlink != 1
        ):
            raise ValueError(f"{kind}_changed")
        return data
    finally:
        os.close(fd)


def _read_file(workspace: Path, relative_path: str, kind: _Input) -> bytes:
    """Snapshot a bounded regular file, never following child links."""
    use_windows = os.name == "nt" and not _HAS_SAFE_OPEN
    if not _HAS_SAFE_OPEN and not use_windows:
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
        raise ValueError(f"invalid_{kind}_path")
    parts = Path(relative_path).parts
    if ".." in parts:
        raise ValueError(f"invalid_{kind}_path")
    try:
        return (
            _snapshot_windows(workspace, parts, kind)
            if use_windows
            else _snapshot(workspace, parts, kind)
        )
    except (OSError, UnicodeError):
        raise ValueError(f"{kind}_unavailable") from None


def read_image(workspace: Path, relative_path: str) -> bytes:
    """Snapshot only the exact local image file selected by the operator."""
    return _read_file(workspace, relative_path, "image")


def _decode(raw: bytes, kind: _Input) -> str:
    invalid_text = "invalid_brief_text" if kind == "brief" else "invalid_context"
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError:
        raise ValueError(invalid_text) from None
    if not text.strip() or "\x00" in text:
        raise ValueError(invalid_text)
    return text


def decode_brief(raw: bytes) -> str:
    if len(raw) > MAX_BRIEF_BYTES:
        raise ValueError("brief_too_large")
    return _decode(raw, "brief")


def read_brief(workspace: Path, relative_path: str) -> str:
    return _decode(_read_file(workspace, relative_path, "brief"), "brief")


def read_context(workspace: Path, relative_path: str) -> str:
    """Read only the complete context file selected by the operator."""
    return _decode(_read_file(workspace, relative_path, "context"), "context")
