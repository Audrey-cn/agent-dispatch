"""Operator-only project bootstrap for the bundled desktop. Never an MCP tool."""

import argparse
import hashlib
import json
import os
import re
import stat
import sys
from contextlib import suppress
from pathlib import Path
from typing import Any

from . import access
from .agent_commands import add_agent_commands
from .private_files import encode_json, read_regular, write_new
from .project import Project, initialize_project, load_project
from .providers import model_identifier
from .worker import _unique_fields

_PERSONAL_ENV = "MIRAGE_DISPATCH_PERSONAL_TOKEN"
_KEY = "dispatch-personal-key.json"
_POOL = "mirage-personal"
_ROUTE = _POOL + "-01"
_CAPABILITIES = {"summarize", "review", "extract"}
_FIELDS = {"endpoint", "model", "routeKey", "token"}
_INVALID = "personal_project_invalid"
_CONFLICT = "personal_project_conflict"


def _trusted_path(path: Path, *, directory: bool = False) -> None:
    meta = path.lstat()
    if (
        not (stat.S_ISDIR if directory else stat.S_ISREG)(meta.st_mode)
        or getattr(meta, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
        or (os.name == "posix" and (meta.st_uid != os.geteuid() or meta.st_mode & 0o022))
        or (not directory and meta.st_nlink != 1)
    ):
        raise ValueError("invalid_project")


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
        _trusted_path(project.root.parent, directory=True)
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


def authorize_personal(project: Project, pin: str) -> None:
    # Never trust a host-supplied value. A detached child only gets its binding's
    # credential through the existing private stdin packet after scope checks.
    os.environ.pop(_PERSONAL_ENV, None)
    base = access.directory()
    if project.root != base.resolve() / "dispatch-project":
        return
    key = base / _KEY
    if not key.exists() and not key.is_symlink():
        # Legacy terminal projects use their own credentials, never the reserved name.
        if project.registry and _ROUTE in project.registry.entries:
            if project.registry.resolve(_ROUTE).key_env == _PERSONAL_ENV:
                raise ValueError(_INVALID)
        return
    _trusted_path(base, directory=True)
    os.environ[_PERSONAL_ENV] = _personal_request(project, pin)["token"]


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
    _trusted_path(base, directory=True)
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
        if os.name == "posix" and (
            info.st_uid != os.getuid() or info.st_mode & (0o077 if directory == root else 0o022)
        ):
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
