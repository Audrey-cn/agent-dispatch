"""Operator-only project bootstrap for the bundled desktop. Never an MCP tool."""

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat
import sys
from contextlib import closing, suppress
from pathlib import Path
from typing import Any
from uuid import uuid4

from . import access
from .agent_commands import add_agent_commands
from .inheritance import ContextProfile
from .local_tools import LOCAL_TYPES
from .private_files import encode_json, read_regular, write_new
from .project import SCHEMA as PROJECT_SCHEMA
from .project import Project, initialize_project, load_project
from .providers import model_identifier
from .queue import Queue
from .registry import compile_registry
from .routing import identifier
from .worker import _unique_fields, parse_binding

_PERSONAL_ENV = "MIRAGE_DISPATCH_PERSONAL_TOKEN"
_POOL_KEY_PREFIX = "MIRAGE_DISPATCH_POOL_KEY_"
_KEY = "dispatch-personal-key.json"
_POOL = "mirage-personal"
_SYNC_POOL = "mirage-pool"
_SYNC_MAX_PARALLEL = 6
_SYNC_MAX_TOKENS = 8192
_SYNC_TIMEOUT = 120
_ROUTE = _POOL + "-01"
_CAPABILITIES = {"summarize", "review", "extract"}
_POOL_CAPABILITIES = {
    "docs",
    "summarize",
    "extract",
    "draft",
    "frontend",
    "code",
    "patch",
    "review",
    "vision",
}
_FIELDS = {"endpoint", "model", "routeKey", "token"}
_INVALID = "personal_project_invalid"
_CONFLICT = "personal_project_conflict"


def _trusted_path(path: Path, *, directory: bool = False, private: bool = False) -> None:
    meta = path.lstat()
    if (
        not (stat.S_ISDIR if directory else stat.S_ISREG)(meta.st_mode)
        or getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        or (os.name == "posix" and (meta.st_uid != os.geteuid() or meta.st_mode & 0o022))
        or (directory and private and os.name == "posix" and meta.st_mode & 0o077)
        or (not directory and meta.st_nlink != 1)
    ):
        raise ValueError("invalid_project")


def _validate_cli_executable(executable: object) -> str:
    if (
        not isinstance(executable, str)
        or not os.path.isabs(executable)
        or not executable.isprintable()
    ):
        raise ValueError("invalid_personal_request")
    try:
        resolved = os.path.realpath(executable)
        info = os.lstat(resolved)
        if not stat.S_ISREG(info.st_mode) or not (info.st_mode & 0o111):
            raise ValueError
        if os.name == "posix":
            if info.st_uid not in (0, os.getuid()) or info.st_mode & 0o6022:
                raise ValueError
            parent = os.lstat(os.path.dirname(resolved))
            if (
                not stat.S_ISDIR(parent.st_mode)
                or parent.st_uid not in (0, os.getuid())
                or parent.st_mode & 0o022
            ):
                raise ValueError
        else:
            raise ValueError
    except (OSError, ValueError):
        raise ValueError("invalid_personal_request") from None
    return resolved


def bound_project(value: str, pin: str | None) -> tuple[Project, tuple[str, ...], str]:
    """Resolve an explicit operator selection. Inspection must not open or migrate a DB."""
    from .project_bridge import exposed

    root = Path(value)
    if not root.is_absolute() or ".." in root.parts or value.startswith(("//", "\\")):
        raise ValueError("invalid_project")
    # A working folder may contain unrelated files named agent.json. Prefer its private
    # directory. Registration passes the canonical directory back, never the caller cwd.
    if pin is None:
        if root.is_symlink():
            raise ValueError("invalid_project")
        nested = root / ".agent-dispatch"
        if nested.exists() or nested.is_symlink():
            root = nested
    _trusted_path(root, directory=True)
    canonical = root.resolve(strict=True)
    if pin is not None and root != canonical:
        raise ValueError("invalid_project")
    root = canonical
    config = root / "agent.json"
    _trusted_path(config)
    raw = read_regular(config, 256 * 1024, "invalid_project")
    data = json.loads(raw.decode(), object_pairs_hook=_unique_fields)
    if not isinstance(data, dict) or not re.fullmatch("[a-f0-9]{32}", str(data.get("generation"))):
        raise ValueError("invalid_project")
    # Two copies can have identical grants but distinct queues, results and budgets.
    fingerprint = hashlib.sha256(encode_json([str(root), data])).hexdigest()
    if pin is not None and pin != fingerprint:
        raise ValueError("project_changed")
    if data.get("registry_sha256") is not None:
        generation = root / data["generation"]
        _trusted_path(generation, directory=True)
        _trusted_path(generation / "resources.local.json")
    project = load_project(root)
    allowed = exposed(project, [])
    if project.registry:
        for name, ref in project.registry.entries.items():
            row = project.registry.routes[name]
            if (
                ref.scope == "brief"
                and row["enabled"]
                and any(task in allowed for task in row["capabilities"])
            ):
                _trusted_path(ref.path)
                project.registry.resolve(name)
    if raw != read_regular(config, 256 * 1024, "invalid_project"):
        raise ValueError("project_changed")
    return project, allowed, fingerprint


def _request(data: object) -> dict[str, Any]:
    if (
        not isinstance(data, dict)
        or data.keys() != _FIELDS | {"capabilities", "limit"}
        or not all(isinstance(data[k], str) for k in _FIELDS)
        or not (
            match := re.fullmatch(
                r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1/chat/completions", data["endpoint"]
            )
        )
        or int(match[1]) > 65535
        or not model_identifier(data["model"])
        or not re.fullmatch("[a-f0-9]{64}", data["routeKey"])
        or not re.fullmatch("mdp_[a-f0-9]{64}", data["token"])
        or data["token"] in data["model"]
        or type(data["limit"]) is not int
        or not 1 <= data["limit"] <= 1000
        or not isinstance(data["capabilities"], list)
        or not 1 <= len(data["capabilities"]) <= len(_CAPABILITIES)
        or not all(isinstance(c, str) and c in _CAPABILITIES for c in data["capabilities"])
        or len(set(data["capabilities"])) != len(data["capabilities"])
    ):
        raise ValueError("invalid_personal_request")
    return {**data, "capabilities": sorted(data["capabilities"])}


def _personal_request(project: Project, pin: str) -> dict[str, Any]:
    """Match a local, private grant to exactly one pinned, task-brief-only API route."""
    path = project.root.parent / _KEY
    try:
        _trusted_path(project.root.parent, directory=True, private=True)
        _trusted_path(path)
        if os.name == "posix" and (
            stat.S_IMODE(path.lstat().st_mode) != 0o600 or project.root.lstat().st_mode & 0o077
        ):
            raise ValueError
        raw = read_regular(path, 4096, _INVALID)
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
        reg = project.registry
        if (
            not isinstance(record, dict)
            or record.keys() != _FIELDS | {"pin"}
            or encode_json(record) != raw
            or record.pop("pin") != pin
            or project.adaptive
            or not reg
            or reg.entries.keys() != {_ROUTE}
            or reg.routes.keys() != {_ROUTE}
            or reg.entries[_ROUTE].path != project.root / project.generation / "resource-01.json"
        ):
            raise ValueError
        binding = reg.resolve(_ROUTE)
        capabilities = reg.routes[_ROUTE]["capabilities"]
        if (
            binding.kind != "api"
            or binding.endpoint != record["endpoint"]
            or binding.model != record["model"]
            or binding.key_env != _PERSONAL_ENV
            or binding.max_tokens != 1024
            or binding.limit_field != "max_tokens"
            or binding.supervision is not None
            or binding.pool != _POOL
            or binding.limits.max_parallel != 1
            or project.grants
            != {c: dict(pool=_POOL, scope="brief", route=None) for c in capabilities}
        ):
            raise ValueError
        return _request(dict(record, capabilities=capabilities, limit=binding.limits.max_attempts))
    except (OSError, ValueError, RecursionError):
        raise ValueError(_INVALID) from None


def _validate_pool_v2(project: Project, pin: str, record: dict[str, Any]) -> dict[str, str]:
    """Validate a v2 multi-route Mirage pool binding and return {key_env: token}."""
    reg = project.registry
    if (
        record.keys() != {"version", "endpoint", "pin", "routes"}
        or record.get("version") != 2
        or record.get("pin") != pin
        or not isinstance(record.get("endpoint"), str)
        or not re.fullmatch(
            r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1/chat/completions", record["endpoint"]
        )
        or not isinstance(record.get("routes"), list)
        or len(record["routes"]) > 48
    ):
        raise ValueError(_INVALID)
    routes = record["routes"]
    if not routes:
        if reg is not None or project.grants:
            raise ValueError(_INVALID)
        return {}
    if not reg or len(reg.entries) != len(routes):
        raise ValueError(_INVALID)
    tokens: dict[str, str] = {}
    base_url = record["endpoint"].removesuffix("/v1/chat/completions")
    codex_base_url = record["endpoint"].removesuffix("/chat/completions")
    for idx, entry in enumerate(routes, 1):
        if (
            not isinstance(entry, dict)
            or not {"id", "kind", "upstreamId", "provider", "model", "token", "routeKey", "keyEnv"}
            <= entry.keys()
            or not entry.keys()
            <= {
                "id",
                "kind",
                "upstreamId",
                "provider",
                "model",
                "token",
                "routeKey",
                "keyEnv",
                "client",
                "capabilities",
                "executable",
            }
        ):
            raise ValueError(_INVALID)
        route_id = entry["id"]
        key_env = entry["keyEnv"]
        token = entry["token"]
        kind = entry["kind"]
        model = entry["model"]
        if (
            not isinstance(route_id, str)
            or route_id not in reg.entries
            or not isinstance(key_env, str)
            or key_env != f"{_POOL_KEY_PREFIX}{idx:02}"
            or not isinstance(token, str)
            or not re.fullmatch("mdp_[a-f0-9]{64}", token)
            or not isinstance(entry["routeKey"], str)
            or not re.fullmatch("[a-f0-9]{64}", entry["routeKey"])
            or not isinstance(model, str)
            or not model_identifier(model)
            or token in model
        ):
            raise ValueError(_INVALID)
        binding = reg.resolve(route_id)
        if binding.pool != _SYNC_POOL or binding.model != model:
            raise ValueError(_INVALID)
        if "capabilities" in entry:
            caps = entry["capabilities"]
            if (
                not isinstance(caps, list)
                or not all(isinstance(c, str) and c in _POOL_CAPABILITIES for c in caps)
                or len(set(caps)) != len(caps)
                or sorted(caps) != sorted(reg.routes[route_id]["capabilities"])
            ):
                raise ValueError(_INVALID)
        if kind == "api":
            if (
                binding.kind != "api"
                or binding.endpoint != record["endpoint"]
                or binding.key_env != key_env
                or "executable" in entry
            ):
                raise ValueError(_INVALID)
        elif kind == "cli":
            client = entry.get("client")
            expected_base = codex_base_url if client == "codex" else base_url
            executable = entry.get("executable")
            if (
                client not in ("claude", "codex")
                or binding.kind != "cli"
                or not binding.session
                or binding.session.client != client
                or binding.session.base_url != expected_base
                or binding.session.key_env != key_env
                or (
                    executable is not None
                    and (
                        not isinstance(executable, str)
                        or not os.path.isabs(executable)
                        or not binding.argv
                        or executable != binding.argv[0]
                    )
                )
            ):
                raise ValueError(_INVALID)
        else:
            raise ValueError(_INVALID)
        tokens[key_env] = token
    return tokens


def authorize_personal(project: Project, pin: str) -> list[str]:
    # Never trust a host-supplied value. A detached child only gets its binding's
    # credential through the existing private stdin packet after scope checks.
    os.environ.pop(_PERSONAL_ENV, None)
    for k in [key for key in os.environ if key.startswith(_POOL_KEY_PREFIX)]:
        os.environ.pop(k, None)
    base = access.directory()
    if project.root != base.resolve() / "dispatch-project":
        return []
    if (project.root / ".config-lock").exists() or (project.root / ".pool-pending").exists():
        raise ValueError("project_busy")
    key = base / _KEY
    if not key.exists() and not key.is_symlink():
        # Legacy terminal projects use their own credentials, never reserved names.
        if project.registry:
            for name in project.registry.entries:
                binding = project.registry.resolve(name)
                env_name = binding.session.key_env if binding.session else binding.key_env
                if env_name and (
                    env_name == _PERSONAL_ENV or env_name.startswith(_POOL_KEY_PREFIX)
                ):
                    raise ValueError(_INVALID)
        return []
    try:
        _trusted_path(base, directory=True, private=True)
        _trusted_path(key)
        if os.name == "posix" and (
            stat.S_IMODE(key.lstat().st_mode) != 0o600 or project.root.lstat().st_mode & 0o077
        ):
            raise ValueError
        raw = read_regular(key, 65536, _INVALID)
        record = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_fields)
        if not isinstance(record, dict) or encode_json(record) != raw:
            raise ValueError
    except (OSError, ValueError, RecursionError):
        raise ValueError(_INVALID) from None
    if record.get("version") == 2:
        tokens = _validate_pool_v2(project, pin, record)
        for env_name, value in tokens.items():
            os.environ[env_name] = value
        return list(tokens)
    os.environ[_PERSONAL_ENV] = _personal_request(project, pin)["token"]
    return [_PERSONAL_ENV]


def authorize_project_env(project_root: Path) -> list[str]:
    """Best-effort strict credential binding when CLI targets the Mirage dispatch-project."""
    base = access.directory()
    try:
        resolved_base = base.resolve(strict=True)
        resolved_root = project_root.resolve(strict=True)
    except OSError:
        return []
    if resolved_root != resolved_base / "dispatch-project":
        return []
    if not (resolved_root / "agent.json").exists():
        return []
    project, _, pin = bound_project(str(resolved_root), None)
    return authorize_personal(project, pin)


def clear_authorized_env(keys: list[str]) -> None:
    for key in keys:
        os.environ.pop(key, None)


def _validate_sync_pool(data: object) -> dict[str, Any]:
    if (
        not isinstance(data, dict)
        or data.keys() != {"endpoint", "capabilities", "limit", "adaptive", "routes"}
        or not isinstance(data["endpoint"], str)
        or not (
            match := re.fullmatch(
                r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1/chat/completions", data["endpoint"]
            )
        )
        or int(match[1]) > 65535
        or type(data["limit"]) is not int
        or not 1 <= data["limit"] <= 10000
        or type(data["adaptive"]) is not bool
        or not isinstance(data["capabilities"], list)
        or len(data["capabilities"]) > len(_POOL_CAPABILITIES)
        or not all(isinstance(c, str) and c in _POOL_CAPABILITIES for c in data["capabilities"])
        or len(set(data["capabilities"])) != len(data["capabilities"])
        or not isinstance(data["routes"], list)
        or len(data["routes"]) > 48
    ):
        raise ValueError("invalid_personal_request")
    cleaned_routes: list[dict[str, Any]] = []
    seen_tokens: set[str] = set()
    seen_ids: set[str] = set()
    for item in data["routes"]:
        if not isinstance(item, dict):
            raise ValueError("invalid_personal_request")
        kind = item.get("kind")
        if kind not in ("api", "cli"):
            raise ValueError("invalid_personal_request")
        required = {"kind", "upstreamId", "provider", "model", "token", "routeKey"}
        if kind == "cli":
            required = required | {"client", "executable"}
        optional = {"id", "capabilities", "priority"}
        if not required <= item.keys() <= (required | optional):
            raise ValueError("invalid_personal_request")
        model = item["model"]
        token = item["token"]
        route_key = item["routeKey"]
        upstream_id = item["upstreamId"]
        provider = item["provider"]
        if (
            not isinstance(model, str)
            or not model_identifier(model)
            or not isinstance(token, str)
            or not re.fullmatch("mdp_[a-f0-9]{64}", token)
            or token in seen_tokens
            or token in model
            or not isinstance(route_key, str)
            or not re.fullmatch("[a-f0-9]{64}", route_key)
            or not isinstance(upstream_id, str)
            or not re.fullmatch(r"[a-zA-Z0-9._-]{1,128}", upstream_id)
            or not isinstance(provider, str)
            or not provider.strip()
            or not provider.isprintable()
            or len(provider) > 128
        ):
            raise ValueError("invalid_personal_request")
        seen_tokens.add(token)
        entry: dict[str, Any] = {
            "kind": kind,
            "upstreamId": upstream_id,
            "provider": provider,
            "model": model,
            "token": token,
            "routeKey": route_key,
        }
        if "id" in item:
            custom_id = item["id"]
            if not isinstance(custom_id, str) or not identifier(custom_id) or custom_id in seen_ids:
                raise ValueError("invalid_personal_request")
            seen_ids.add(custom_id)
            entry["id"] = custom_id
        if "capabilities" in item:
            item_caps = item["capabilities"]
            if (
                not isinstance(item_caps, list)
                or not 1 <= len(item_caps) <= len(_POOL_CAPABILITIES)
                or not all(isinstance(c, str) and c in _POOL_CAPABILITIES for c in item_caps)
                or len(set(item_caps)) != len(item_caps)
            ):
                raise ValueError("invalid_personal_request")
            entry["capabilities"] = sorted(item_caps)
        if "priority" in item:
            priority = item["priority"]
            if type(priority) is not int or not 1 <= priority <= 1000:
                raise ValueError("invalid_personal_request")
            entry["priority"] = priority
        if kind == "cli":
            client = item["client"]
            if client not in ("claude", "codex"):
                raise ValueError("invalid_personal_request")
            entry["client"] = client
            entry["executable"] = _validate_cli_executable(item["executable"])
        cleaned_routes.append(entry)
    return {
        "endpoint": data["endpoint"],
        "capabilities": sorted(data["capabilities"]),
        "limit": data["limit"],
        "adaptive": data["adaptive"],
        "routes": cleaned_routes,
    }


def _atomic_write_private(path: Path, payload: object) -> None:
    encoded = payload if isinstance(payload, bytes) else encode_json(payload)
    tmp = path.parent / f".{path.name}.{uuid4().hex}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(encoded)
            handle.flush()
            os.fsync(handle.fileno())
        if os.name == "posix":
            os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except BaseException:
        with suppress(OSError):
            tmp.unlink()
        raise


def _pool_files(root: Path) -> tuple[Path, ...]:
    return root / "agent.json", root.parent / _KEY, root.parent / "dispatch-pool.json"


def _snapshot(path: Path) -> str | None:
    try:
        _trusted_path(path)
    except FileNotFoundError:
        return None
    return read_regular(path, 262144, _INVALID).hex()


def _recover(root: Path, db: sqlite3.Connection) -> None:
    db.execute("CREATE TABLE IF NOT EXISTS mirage_sync(generation TEXT, attempts INT, digest TEXT)")
    lock = root / ".config-lock"
    if lock.is_dir():
        raise ValueError("project_busy")
    pending = root / ".pool-pending"
    if pending.exists() or pending.is_symlink():
        _trusted_path(pending)
        log = json.loads(read_regular(pending, 2000000, _INVALID))
        committed = db.execute(
            "SELECT 1 FROM mirage_sync WHERE generation=?", (log["generation"],)
        ).fetchone()
        if not committed:
            for path, old in zip(_pool_files(root), log["before"], strict=True):
                if _snapshot(path) != old:
                    if old is None:
                        path.unlink(missing_ok=True)
                    else:
                        _atomic_write_private(path, bytes.fromhex(old))
        pending.unlink()
    if lock.exists() or lock.is_symlink():
        _trusted_path(lock)
        if lock.stat().st_size:
            raise ValueError(_INVALID)
        lock.unlink()


def _verify(root: Path, db: sqlite3.Connection, pin: str, config: Any) -> dict[str, Any]:
    from .queue import _extended_limit

    project, _, _ = bound_project(str(root), pin)
    _, key, desktop = _pool_files(root)
    binding = json.loads(read_regular(key, 65536, _INVALID))
    _validate_pool_v2(project, pin, binding)
    if config is not None:
        saved = json.loads(read_regular(desktop, 65536, _INVALID))
        if saved != config:
            raise ValueError(_INVALID)
    record = db.execute(
        "SELECT attempts, digest FROM mirage_sync WHERE generation=?", (project.generation,)
    ).fetchone()
    if not record or record[1] != hashlib.sha256(encode_json([binding, config])).hexdigest():
        raise ValueError(_INVALID)
    limit = record[0]
    limits = db.execute(
        "SELECT max_parallel,max_attempts FROM pools WHERE pool=?", (_SYNC_POOL,)
    ).fetchone()
    if limits is None or tuple(limits) != (_SYNC_MAX_PARALLEL, limit):
        raise ValueError(_INVALID)
    if project.registry:
        for ref in project.registry.entries.values():
            if ref.limits.max_attempts != limit or ref.limits.max_parallel != _SYNC_MAX_PARALLEL:
                raise ValueError(_INVALID)
    return {"pin": pin, "effectiveLimit": _extended_limit(db, _SYNC_POOL, limit)}


def _sync_queue(root: Path) -> Queue:
    path = root / "jobs.sqlite3"
    if path.exists() or path.is_symlink():
        _trusted_path(path)
    return Queue(path)


def _publish(
    root: Path,
    manifest: dict[str, Any],
    key: dict[str, Any],
    config: Any,
    limit: int,
    explicit: bool,
) -> None:
    from .queue import update_pool_limits

    generation = manifest["generation"]
    lock = root / ".config-lock"
    pending = root / ".pool-pending"
    queue = _sync_queue(root)
    with queue._connect(write=True) as db:
        _recover(root, db)
        os.close(os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
        try:
            paths = _pool_files(root)
            before = [_snapshot(p) for p in paths]
            _atomic_write_private(pending, dict(generation=generation, before=before))
            update_pool_limits(db, _SYNC_POOL, _SYNC_MAX_PARALLEL, limit, explicit)
            db.execute("DELETE FROM mirage_sync")
            digest = hashlib.sha256(encode_json([key, config])).hexdigest()
            db.execute("INSERT INTO mirage_sync VALUES (?,?,?)", (generation, limit, digest))
            for path, new in zip(paths, (manifest, key, config), strict=True):
                if new is not None:
                    _atomic_write_private(path, new)
            _verify(root, db, key["pin"], config)
            db.commit()
        finally:
            db.rollback()
            db.execute("BEGIN IMMEDIATE")
            _recover(root, db)


def sync_pool(data: object) -> dict[str, Any]:
    """Create or atomically update the Mirage multi-model & local-agent dispatch pool."""
    if not isinstance(data, dict):
        raise ValueError(_INVALID)
    payload = dict(data)
    desktop = payload.pop("desktop", None)
    explicit = payload.pop("explicit", False)
    if type(explicit) is not bool:
        raise ValueError(_INVALID)
    if desktop is not None:
        if not isinstance(desktop, dict):
            raise ValueError(_INVALID)
        desktop = {**desktop, "schema": 2}
    inspect = payload.keys() == {"verify"} or payload == {"recover": True}
    req = {} if inspect else _validate_sync_pool(payload)
    if not inspect and desktop is not None:
        if (
            desktop.get("limit") != req["limit"]
            or desktop.get("adaptive") != req["adaptive"]
            or sorted(desktop.get("capabilities", [])) != req["capabilities"]
            or len(encode_json(desktop)) > 65536
        ):
            raise ValueError(_INVALID)
    base = access.directory()
    if ".." in base.parts or str(base).startswith(("//", "\\")) or base.is_symlink():
        raise ValueError(_INVALID)
    if not inspect:
        base.mkdir(mode=0o700, parents=True, exist_ok=True)
    _trusted_path(base, directory=True, private=True)
    root = base.resolve(strict=True) / "dispatch-project"
    key_path = root.parent / _KEY
    if root.is_symlink() or key_path.is_symlink():
        raise ValueError(_INVALID)
    if not inspect:
        root.mkdir(mode=0o700, exist_ok=True)
    _trusted_path(root, directory=True, private=True)

    if inspect:
        if "verify" in payload:
            path = root / "jobs.sqlite3"
            _trusted_path(path)
            with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as db:
                db.execute("BEGIN")
                if (root / ".config-lock").exists() or (root / ".pool-pending").exists():
                    raise ValueError("project_busy")
                return _verify(root, db, payload["verify"], desktop)
        with _sync_queue(root)._connect(write=True) as db:
            _recover(root, db)
        return {}

    generation = uuid4().hex
    folder = root / generation
    folder.mkdir(mode=0o700)
    published = False
    base_url = req["endpoint"].removesuffix("/v1/chat/completions")
    codex_base_url = req["endpoint"].removesuffix("/chat/completions")
    capabilities: list[str] = req["capabilities"] if req["routes"] else []
    try:
        rows: list[dict[str, Any]] = []
        refs: list[tuple[Path, Any]] = []
        key_routes: list[dict[str, Any]] = []
        for idx, item in enumerate(req["routes"], 1):
            base_caps = item.get("capabilities", capabilities)
            row_caps = [
                c
                for c in base_caps
                if c in capabilities and (c != "vision" or item["kind"] == "api")
            ]
            if not row_caps:
                continue
            route_id = item.get("id") or f"{_SYNC_POOL}-{idx:02}"
            key_env = f"{_POOL_KEY_PREFIX}{len(rows) + 1:02}"
            priority = item.get("priority", idx)
            config: dict[str, Any] = {
                "version": 1,
                "kind": item["kind"],
                "route": route_id,
                "pool": _SYNC_POOL,
                "model": item["model"],
                "timeout": _SYNC_TIMEOUT,
                "max_attempts": req["limit"],
                "max_parallel": _SYNC_MAX_PARALLEL,
            }
            if item["kind"] == "api":
                config.update(
                    endpoint=req["endpoint"],
                    key_env=key_env,
                    max_tokens=_SYNC_MAX_TOKENS,
                    limit_field="max_tokens",
                )
            else:
                client = item["client"]
                session_base = codex_base_url if client == "codex" else base_url
                config.update(
                    argv=[item["executable"]],
                    session={"client": client, "base_url": session_base, "key_env": key_env},
                )
                if client == "claude":
                    config["cli_output_tokens"] = _SYNC_MAX_TOKENS
                profile = ContextProfile.capture(client, "empty")
                config["context"] = profile.declaration(parse_binding(config, folder).fingerprint)
            binding = parse_binding(config, folder)
            binding_path = folder / f"resource-{idx:02}.json"
            write_new(binding_path, config)
            rows.append(
                {
                    "id": route_id,
                    "pool": _SYNC_POOL,
                    "kind": item["kind"],
                    "enabled": True,
                    "capabilities": row_caps,
                    "priority": priority,
                }
            )
            refs.append((binding_path, binding))
            key_entry: dict[str, Any] = {
                "id": route_id,
                "kind": item["kind"],
                "upstreamId": item["upstreamId"],
                "provider": item["provider"],
                "model": item["model"],
                "token": item["token"],
                "routeKey": item["routeKey"],
                "keyEnv": key_env,
                "capabilities": row_caps,
            }
            if item["kind"] == "cli":
                key_entry["client"] = item["client"]
                key_entry["executable"] = item["executable"]
            key_routes.append(key_entry)

        checksum: str | None = None
        granted_caps = [
            cap
            for cap in capabilities
            if any(
                cap in row["capabilities"] and (cap != "vision" or row["kind"] == "api")
                for row in rows
            )
        ]
        if rows and granted_caps:
            reg_path = folder / "resources.local.json"
            manifest_reg = compile_registry({"version": 1, "routes": rows}, refs, reg_path)
            write_new(reg_path, manifest_reg)
            checksum = hashlib.sha256(encode_json(manifest_reg)).hexdigest()
            grants = {
                cap: {"pool": _SYNC_POOL, "scope": "brief", "route": None} for cap in granted_caps
            }
        else:
            grants = {}
            key_routes = []

        manifest = {
            "schema": PROJECT_SCHEMA,
            "registry_sha256": checksum,
            "generation": generation,
            "grants": grants,
            "adaptive": req["adaptive"],
        }
        pin = hashlib.sha256(encode_json([str(root), manifest])).hexdigest()
        key = dict(version=2, endpoint=req["endpoint"], pin=pin, routes=key_routes)
        _publish(root, manifest, key, desktop, req["limit"], explicit)
        published = True
        with suppress(OSError, ValueError):
            from . import connect as connect_module

            connect_module.refresh_skills()
        external_grants = sorted(grants)
        return {
            "root": str(root),
            "pin": pin,
            "capabilities": [*LOCAL_TYPES, *external_grants],
            "external": external_grants,
            "adaptive": req["adaptive"],
            "limit": req["limit"],
            "routes": [
                {
                    "id": r["id"],
                    "kind": r["kind"],
                    "upstreamId": r["upstreamId"],
                    "provider": r["provider"],
                    "model": r["model"],
                    **({"client": r["client"]} if "client" in r else {}),
                }
                for r in key_routes
            ],
        }
    except BaseException:
        if not published and not (root / ".pool-pending").exists():
            shutil.rmtree(folder, ignore_errors=True)
        raise


def _init_options(*flags: str) -> argparse.Namespace:
    parser = argparse.ArgumentParser()
    add_agent_commands(parser.add_subparsers(dest="command"))
    return parser.parse_args(["init", *flags])


def create_personal(data: object) -> bool:
    """Only create in a new directory. Never amend a grant, rotate a key or open the queue."""
    request = _request(data)
    base = access.directory()
    if ".." in base.parts or str(base).startswith(("//", "\\")) or base.is_symlink():
        raise ValueError(_INVALID)
    base.mkdir(mode=0o700, parents=True, exist_ok=True)
    _trusted_path(base, directory=True, private=True)
    root = base.resolve(strict=True) / "dispatch-project"
    key = root.parent / _KEY
    if root.is_symlink() or key.is_symlink():
        raise ValueError(_INVALID)
    if root.exists() or key.exists():
        if not (root.is_dir() and key.is_file()):
            raise ValueError(_CONFLICT)
        project, _, pin = bound_project(str(root), None)
        if project.root != root or _personal_request(project, pin) != request:
            raise ValueError(_CONFLICT)
        return False

    args = _init_options()
    args.project = root
    args.endpoint = request["endpoint"]
    args.model = [request["model"]]
    args.key_env = _PERSONAL_ENV
    args.types = request["capabilities"]
    args.pool = args.prefix = _POOL
    args.max_tokens = 1024
    args.max_attempts = request["limit"]
    generation = None
    root.mkdir(mode=0o700)
    created = root.lstat()
    try:
        generation = initialize_project(args)["generation"]
        project, _, pin = bound_project(str(root), None)
        if project.root != root or project.generation != generation:
            raise ValueError(_INVALID)
        # Exclusive publication last. The route is unusable until this succeeds.
        write_new(key, {**{k: request[k] for k in _FIELDS}, "pin": pin})
        return True
    except BaseException:
        # Do not follow a replaced directory or remove a concurrently published grant.
        with suppress(OSError, ValueError):
            if os.path.samestat(created, root.lstat()):
                if generation is not None:
                    folder = root / generation
                    _trusted_path(folder, directory=True)
                    manifest = root / "agent.json"
                    current = json.loads(read_regular(manifest, 256 * 1024, _INVALID))
                    if isinstance(current, dict) and current.get("generation") == generation:
                        manifest.unlink()
                        (folder / "resources.local.json").unlink()
                        (folder / "resource-01.json").unlink()
                        folder.rmdir()
                root.rmdir()
        raise


def _project_root() -> Path:
    base = access.directory()
    root = base / "dispatch-project"
    for directory in (base, root):
        if directory.is_symlink() or ".." in directory.parts:
            raise ValueError("invalid_project")
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = directory.lstat()
        if os.name == "posix" and (info.st_uid != os.getuid() or info.st_mode & 0o077):
            raise ValueError("unsafe_project_directory")
    return root


def initialize_here() -> None:
    """Use an explicit, operator-confirmed wizard in a private user directory."""
    if not all(stream.isatty() for stream in (sys.stdin, sys.stdout, sys.stderr)):
        raise SystemExit("Run the Mirage project wizard in an interactive terminal.")
    os.umask(0o077)
    try:
        root = _project_root()
        if (root.parent / _KEY).exists() or (root.parent / _KEY).is_symlink():
            raise ValueError(_CONFLICT)
        options = ["--wizard"]
        if (root / "agent.json").exists():
            options.append("--add")
        args = _init_options(*options)
        args.project = root
        print(
            "Mirage 个人派工项目 · 保存到本机用户目录。只填凭据的环境变量名，不要粘贴密钥。\n"
            "接入后仅允许派发已授权的任务书。若选择受管 Agent，请使用空会话。",
            file=sys.stderr,
        )
        result = initialize_project(args)
        if not result["types"]:
            print("当前项目仅启用本地工具。可再次运行向导添加模型。", file=sys.stderr)
        print("请返回 Mirage「接入 Agent」，在个人项目中点「已完成，继续接入」。")
    except (EOFError, KeyboardInterrupt, OSError, ValueError) as exc:
        reason = (
            str(exc) if isinstance(exc, ValueError) and str(exc).isidentifier() else "cancelled"
        )
        raise SystemExit(f"未完成配置（{reason}）。请核对输入后重试。") from None
