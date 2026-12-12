"""Portable v1 routing policy and opt-in curated text. No executable bindings or live state."""

import hashlib
import json
import os
from contextlib import suppress
from pathlib import Path
from typing import Any

from .preferences import render_preferences
from .preflight import read_context
from .routing import plan

_SCHEMA = "agent-dispatch.policy-backup/v1"
_PROFILE_LIMIT = 256 * 1024
_PRIVATE_TEXT = "精选偏好和技能摘要属于个人资料，备份为明文。请检查正文是否包含凭据或个人路径。"


def _unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("duplicate_field")
    return result


def _read(path: Path) -> object:
    """Use the descriptor-based 1 MiB reader even for operator-selected input."""
    if os.name != "posix":
        raise ValueError("unsupported_platform")
    try:
        text = read_context(path.parent, path.name)
        return json.loads(text, object_pairs_hook=_unique)
    except (ValueError, RecursionError):
        raise ValueError("invalid_backup_input") from None


def _encode(data: object) -> bytes:
    return json.dumps(
        data, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode()


def _profile(data: object) -> dict[str, Any]:
    # plan validates all fields, including those in disabled or excluded routes.
    try:
        plan(data, "count", local_only=True)
    except ValueError:
        raise ValueError("invalid_profile") from None
    if not isinstance(data, dict) or len(_encode(data)) > _PROFILE_LIMIT:
        raise ValueError("invalid_profile")
    return data


def _preferences(data: object) -> dict[str, Any]:
    render_preferences(data)
    assert isinstance(data, dict)
    return data


def _payload(profile: object, preferences: object | None) -> dict[str, Any]:
    return {
        "schema": _SCHEMA,
        "profile": _profile(profile),
        "preferences": _preferences(preferences) if preferences is not None else None,
    }


def _summary(payload: dict[str, Any]) -> dict[str, object]:
    personal = payload["preferences"] is not None
    return {
        "schema": _SCHEMA,
        "sha256": hashlib.sha256(_encode(payload)).hexdigest(),
        "route_count": len(payload["profile"]["routes"]),
        "includes_preferences": personal,
        "warning": _PRIVATE_TEXT if personal else None,
        "requires_revalidation": True,
    }


def _write_new(path: Path, data: object) -> None:
    encoded = _encode(data)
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


def export_backup(
    profile: Path, output: Path, *, preferences: Path | None = None
) -> dict[str, object]:
    """Save only explicitly selected declarative files. SHA-256 is not a signature."""
    policy = _profile(_read(profile))
    personal = _preferences(_read(preferences)) if preferences is not None else None
    payload = {"schema": _SCHEMA, "profile": policy, "preferences": personal}
    summary = _summary(payload)
    _write_new(output, {**payload, "sha256": summary["sha256"]})
    return {**summary, "saved": True}


def _changes(
    payload: dict[str, Any], profile: Path | None, preferences: Path | None
) -> dict[str, object]:
    """Describe a new copy relative to existing files. Omitted files are never deleted."""
    changes: dict[str, object] = {"routes": None, "preferences": None}
    if profile is not None:
        current = {r["id"]: r for r in _profile(_read(profile))["routes"]}
        incoming = {r["id"]: r for r in payload["profile"]["routes"]}
        changes["routes"] = {
            "added": sorted(incoming.keys() - current.keys()),
            "omitted": sorted(current.keys() - incoming.keys()),
            "changed": {
                name: sorted(k for k, v in incoming[name].items() if current[name][k] != v)
                for name in sorted(current.keys() & incoming.keys())
                if current[name] != incoming[name]
            },
        }
    if preferences is not None:
        previous = _preferences(_read(preferences))
        if payload["preferences"] is None:
            changes["preferences"] = "omitted"
        else:
            changes["preferences"] = (
                "unchanged" if previous == payload["preferences"] else "changed"
            )
    return changes


def _restore_to_new_directory(directory: Path, files: dict[str, object]) -> None:
    try:
        directory.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("output_exists") from None
    created: list[Path] = []
    try:
        for name, data in files.items():
            path = directory / name
            _write_new(path, data)
            created.append(path)
    except BaseException:
        for path in created:
            with suppress(OSError):
                path.unlink()
        with suppress(OSError):
            directory.rmdir()
        raise


def restore_backup(
    archive: Path,
    *,
    output: Path | None = None,
    profile: Path | None = None,
    preferences: Path | None = None,
    expected_sha256: str | None = None,
) -> dict[str, object]:
    """Preview by default. Verify structure and optional independent pin before writing."""
    data = _read(archive)
    if not isinstance(data, dict) or data.keys() != {"schema", "profile", "preferences", "sha256"}:
        raise ValueError("invalid_backup")
    if data["schema"] != _SCHEMA:
        raise ValueError("unsupported_backup_version")
    payload = _payload(data["profile"], data["preferences"])
    summary = _summary(payload)
    if data["sha256"] != summary["sha256"]:
        raise ValueError("backup_checksum_mismatch")
    if expected_sha256 is not None and expected_sha256 != summary["sha256"]:
        raise ValueError("backup_pin_mismatch")

    changes = _changes(payload, profile, preferences)
    files = {"profile.json": payload["profile"]}
    if payload["preferences"] is not None:
        files["preferences.json"] = payload["preferences"]
    if output is not None:
        _restore_to_new_directory(output, files)
    return {
        **summary,
        "preview": output is None,
        "restored": output is not None,
        "files": list(files),
        "changes": changes,
    }
