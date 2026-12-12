"""Local, append-only data distribution. Pulling and using a pack are separate operations."""

import hashlib
import os
import re
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .execution import Execution
from .http_api import _request, validate_api
from .packs import Pack, pack_identity, parse_pack
from .preflight import MAX_CONTEXT_BYTES
from .private_files import read_regular, write_bytes

_FILE = re.compile(r"r([1-9][0-9]{0,9})-([a-f0-9]{64})\.json")


def read_pack(path: Path) -> bytes:
    raw = read_regular(path, MAX_CONTEXT_BYTES, "invalid_pack_file")
    match = _FILE.fullmatch(path.name)
    if match and hashlib.sha256(raw).hexdigest() != match[2]:
        raise ValueError("pack_checksum_mismatch")
    if match:
        name, revision = pack_identity(raw)
        if int(match[1]) != revision or (
            path.parent.name.startswith("pack-") and path.parent.name != "pack-" + name
        ):
            raise ValueError("pack_identity_mismatch")
    return raw


def load_pack(path: Path) -> Pack:
    return parse_pack(read_pack(path))


def _pin(raw: bytes, sha: str) -> None:
    if not re.fullmatch("[a-f0-9]{64}", sha) or hashlib.sha256(raw).hexdigest() != sha:
        raise ValueError("pack_checksum_mismatch")


def pull(url: str, sha: str) -> bytes:
    """A pin must come from the operator, never from the response itself."""
    if not re.fullmatch("[a-f0-9]{64}", sha):
        raise ValueError("invalid_pack_pin")
    validate_api(url, "pack", "DISPATCH_UNUSED", 1)
    if urlsplit(url).scheme != "https":
        raise ValueError("https_required")
    raw = _request(url, None, timeout=10, cancelled=lambda: False)
    if isinstance(raw, Execution):
        raise ValueError(raw.error or "invalid_pack_file")
    _pin(raw, sha)
    return raw


def _changes(old: Pack, new: Pack) -> dict[str, Any]:
    if old.id != new.id:
        raise ValueError("different_pack_id")

    def keyed(pack: Pack) -> dict[str, object]:
        return {
            f"{kind}/{name}": value
            for kind, items in pack.entries.items()
            for name, value in items.items()
        }

    a, b = keyed(old), keyed(new)
    return {
        "from_revision": old.revision,
        "from_sha256": old.sha256,
        "from_skipped": old.skipped,
        "from_required_entries": old.required_entries,
        "from_requires": old.requires,
        "added": sorted(b.keys() - a.keys()),
        "removed": sorted(a.keys() - b.keys()),
        "changed": sorted(k for k in a.keys() & b.keys() if a[k] != b[k]),
    }


def inspect_pack(path: Path, against: Path | None = None) -> dict[str, object]:
    pack = load_pack(path)
    result = pack.summary()
    if against is not None:
        result["changes"] = _changes(load_pack(against), pack)
    return result


def install(raw: bytes, store: Path, sha: str | None = None) -> dict[str, object]:
    if sha is not None:
        _pin(raw, sha)
    pack = parse_pack(raw)
    if store.is_symlink():
        raise ValueError("invalid_pack_store")
    directory = store / ("pack-" + pack.id)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    if directory.is_symlink():
        raise ValueError("invalid_pack_store")
    if os.name == "posix":
        info = directory.stat()
        if info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError("unsafe_pack_store")
    name = f"r{pack.revision}-{pack.sha256}.json"
    target = directory / name
    result = {
        **pack.summary(),
        "file": f"{directory.name}/{name}",
        "activated": False,
        "saved": False,
    }
    lock = directory / ".import"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("pack_store_busy") from None
    try:
        revisions = [(int(m[1]), p) for p in directory.iterdir() if (m := _FILE.fullmatch(p.name))]
        if revisions:
            if len({number for number, _ in revisions}) != len(revisions):
                raise ValueError("pack_revision_conflict")
            # Only retain the latest bytes, but check *all* archived identities.
            revisions.sort()
            for _, path in revisions[:-1]:
                read_pack(path)
            n, previous = revisions[-1]
            old_raw = read_pack(previous)
            if n > pack.revision:
                raise ValueError("pack_rollback")
            if n == pack.revision:
                if previous != target or old_raw != raw:
                    raise ValueError("pack_revision_conflict")
                return result
            try:
                result["changes"] = _changes(parse_pack(old_raw), pack)
            except ValueError as error:
                if str(error) not in (
                    "unsupported_pack_requirements",
                    "unsupported_required_entry",
                ):
                    raise
                result["changes"] = {"from_revision": n, "unavailable": str(error)}
        # Persist original bytes, including unknown optional data. A directory
        # rename cannot select this pack for any existing job or binding.
        stage = lock / "incoming"
        write_bytes(stage, raw)
        try:
            os.link(stage, target)
        finally:
            stage.unlink()
        result["saved"] = True
        return result
    finally:
        lock.rmdir()
