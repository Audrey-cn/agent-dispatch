"""Portable v1 routing policy and opt-in curated text. No executable bindings or live state."""

import hashlib
import json
import os
import shutil
from pathlib import Path
from typing import Any
from uuid import uuid4

from .preferences import render_preferences
from .preflight import read_context
from .private_files import encode_json, read_regular, write_directory, write_new
from .project import SCHEMA, Project, _validate_grants, load_project
from .registry import compile_registry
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


def _profile(data: object) -> dict[str, Any]:
    # plan validates all fields, including those in disabled or excluded routes.
    try:
        plan(data, "count", local_only=True)
    except ValueError:
        raise ValueError("invalid_profile") from None
    if not isinstance(data, dict) or len(encode_json(data)) > _PROFILE_LIMIT:
        raise ValueError("invalid_profile")
    return data


def _preferences(data: object) -> dict[str, Any]:
    render_preferences(data)
    if not isinstance(data, dict):
        raise ValueError("invalid_preferences")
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
        "sha256": hashlib.sha256(encode_json(payload)).hexdigest(),
        "route_count": len(payload["profile"]["routes"]),
        "includes_preferences": personal,
        "warning": _PRIVATE_TEXT if personal else None,
        "requires_revalidation": True,
    }


def export_backup(
    profile: Path, output: Path, *, preferences: Path | None = None
) -> dict[str, object]:
    """Save only explicitly selected declarative files. SHA-256 is not a signature."""
    policy = _profile(_read(profile))
    personal = _preferences(_read(preferences)) if preferences is not None else None
    payload = {"schema": _SCHEMA, "profile": policy, "preferences": personal}
    summary = _summary(payload)
    write_new(output, {**payload, "sha256": summary["sha256"]})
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
        write_directory(output, files)
    return {
        **summary,
        "preview": output is None,
        "restored": output is not None,
        "files": list(files),
        "changes": changes,
    }


_PROJECT_SCHEMA = "agent-dispatch.project-policy/v1"


def _sha(value: object) -> str:
    try:
        return hashlib.sha256(encode_json(value)).hexdigest()
    except (ValueError, RecursionError):
        raise ValueError("invalid_backup") from None


def _portable(project: Project) -> dict[str, Any]:
    """Bind portable route aliases to model identities, never to local files or secrets."""
    reg = project.registry
    routes = {}
    types = {}
    if reg:
        if reg.routes.keys() != reg.entries.keys() or not all(
            row["enabled"] for row in reg.routes.values()
        ):
            raise ValueError("project_binding_mismatch")
        for name, ref in reg.entries.items():
            row = reg.routes[name]
            routes[name] = {
                "pool": row["pool"],
                "kind": row["kind"],
                "scope": ref.scope,
                "model_sha256": _sha(ref.model),
                "capabilities": sorted(row["capabilities"]),
                "priority": row["priority"],
            }
            for cap in row["capabilities"]:
                types[cap] = project.grants.get(cap)
    data = dict(schema=_PROJECT_SCHEMA, routes=routes, types=types, adaptive=project.adaptive)
    return {**data, "sha256": _sha(data)}


def export_project(root: Path, output: Path) -> dict[str, object]:
    data = _portable(load_project(root))
    write_new(output, data)
    return dict(
        schema=_PROJECT_SCHEMA, sha256=data["sha256"], saved=True, requires_revalidation=True
    )


def _publish(
    project: Project,
    old: dict[str, Any],
    priorities: dict[str, int],
    grants: dict[str, dict[str, str | None]],
    adaptive: bool,
) -> str:
    """Swap only the pointer, so task identity and cumulative pool usage stay put."""
    root = project.root
    if root.is_symlink():
        raise ValueError("invalid_project")
    generation = uuid4().hex
    folder = root / generation
    lock = root / ".config-lock"
    try:
        lock.mkdir(mode=0o700)
    except FileExistsError:
        raise ValueError("project_busy") from None
    try:
        folder.mkdir(mode=0o700)
        try:
            reg = project.registry
            checksum = None
            if reg:
                path = folder / "resources.local.json"
                rows = [
                    {**reg.routes[k], "priority": priority} for k, priority in priorities.items()
                ]
                refs = [(ref.path, reg.resolve(k)) for k, ref in reg.entries.items()]
                manifest = compile_registry({"version": 1, "routes": rows}, refs, path)
                write_new(path, manifest)
                checksum = _sha(manifest)
            write_new(folder / "previous-policy.json", old)
            pointer = folder / "pending.json"
            write_new(
                pointer,
                dict(
                    schema=SCHEMA,
                    generation=generation,
                    grants=grants,
                    adaptive=adaptive,
                    registry_sha256=checksum,
                ),
            )
            project.require_current()
            pointer.replace(root / "agent.json")
        except BaseException:
            shutil.rmtree(folder)
            raise
    finally:
        lock.rmdir()
    return generation


def restore_project(
    root: Path,
    archive: Path,
    *,
    expected_sha256: str | None = None,
    apply_preview: str | None = None,
) -> dict[str, Any]:
    """Allow preferences only within the intersection of two independently granted policies."""
    try:
        data = json.loads(
            read_regular(archive, 1024 * 1024, "invalid_backup_input").decode(),
            object_pairs_hook=_unique,
        )
    except (ValueError, RecursionError):
        raise ValueError("invalid_backup_input") from None
    project = load_project(root)
    old = _portable(project)
    if not isinstance(data, dict) or data.keys() != old.keys():
        raise ValueError("invalid_backup")
    if data["schema"] != _PROJECT_SCHEMA:
        raise ValueError("unsupported_backup_version")
    checksum = data.pop("sha256")
    if checksum != _sha(data):
        raise ValueError("backup_checksum_mismatch")
    if expected_sha256 is not None and checksum != expected_sha256:
        raise ValueError("backup_pin_mismatch")
    routes, types = data["routes"], data["types"]
    if (
        type(data["adaptive"]) is not bool
        or not isinstance(types, dict)
        or not isinstance(routes, dict)
        or routes.keys() != old["routes"].keys()
        or types.keys() != old["types"].keys()
    ):
        raise ValueError("project_binding_mismatch")
    priorities = {}
    for k, row in routes.items():
        if (
            not isinstance(row, dict)
            or type(row.get("priority")) is not int
            or row["priority"] < 0
            or row != {**old["routes"][k], "priority": row["priority"]}
        ):
            raise ValueError("project_binding_mismatch")
        priorities[k] = row["priority"]
        if not project.registry:
            raise ValueError("project_binding_mismatch")
        project.registry.resolve(k)
    incoming = _validate_grants(project.registry, {k: v for k, v in types.items() if v is not None})
    grants = {}
    for cap in project.grants.keys() & incoming.keys():
        local, saved = project.grants[cap], incoming[cap]
        if (
            local["scope"] != saved["scope"]
            or local["pool"] != saved["pool"]
            or (local["route"] and saved["route"] and local["route"] != saved["route"])
        ):
            raise ValueError("grant_conflict")
        grants[cap] = local if local["route"] else saved
    fingerprints = (
        {name: ref.fingerprint for name, ref in project.registry.entries.items()}
        if project.registry
        else {}
    )
    preview = _sha([checksum, project.generation, old["sha256"], fingerprints])
    report = dict(
        schema=_PROJECT_SCHEMA,
        sha256=checksum,
        preview_sha256=preview,
        preview=apply_preview is None,
        restored=False,
        held_revocations=sorted(incoming.keys() - project.grants.keys()),
        changes={
            "adaptive": [project.adaptive, data["adaptive"]],
            "types": {
                k: [v, grants.get(k)] for k, v in project.grants.items() if grants.get(k) != v
            },
            "priorities": {
                k: [old["routes"][k]["priority"], p]
                for k, p in priorities.items()
                if old["routes"][k]["priority"] != p
            },
        },
    )
    if apply_preview is not None:
        if apply_preview != preview:
            raise ValueError("backup_preview_mismatch")
        generation = _publish(project, old, priorities, grants, data["adaptive"])
        report.update(restored=True, generation=generation, rollback_sha256=old["sha256"])
    return report
