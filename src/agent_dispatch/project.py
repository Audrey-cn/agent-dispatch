"""Local operator configuration. New generations never mutate running jobs or credentials."""

import argparse
import hashlib
import os
import re
import shutil
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

from .discovery import discover_provider
from .inheritance import WARNING, ContextProfile
from .local_tools import LOCAL_TYPES
from .private_files import encode_json, write_new
from .providers import PROVIDERS, model_identifier, provider
from .registry import Registry, compile_registry, load_registry
from .routing import identifier
from .selection import Selection
from .setup import choices
from .worker import Binding, check_tier, parse_binding, read_config

SCHEMA = "agent-dispatch.project/v1"
MIMO = "https://token-plan-cn.xiaomimimo.com/v1/chat/completions"


@dataclass(frozen=True)
class Project:
    root: Path
    registry: Registry | None
    grants: dict[str, dict[str, str | None]]
    adaptive: bool
    generation: str

    def policy(self, kind: str, route: str | None = None) -> Selection | None:
        if kind in LOCAL_TYPES:
            if route and route != "local-" + kind:
                raise ValueError("invalid_local_route")
            return None
        grant = self.grants.get(kind)
        if not grant or not self.registry:
            raise ValueError("task_type_not_authorized")
        if grant["route"] and route and grant["route"] != route:
            raise ValueError("route_pinned")
        return Selection(
            self.registry,
            str(grant["pool"]),
            kind,
            str(grant["scope"]),
            route or grant["route"],
            self.adaptive,
        )

    def require_current(self) -> None:
        if self != load_project(self.root):
            raise ValueError("project_changed")


def _validate_grants(reg: Registry | None, grants: object) -> dict[str, dict[str, str | None]]:
    if not isinstance(grants, dict) or len(grants) > 128:
        raise ValueError("invalid_grant")
    for cap, g in grants.items():
        if (
            not reg
            or not identifier(cap)
            or cap in LOCAL_TYPES
            or not isinstance(g, dict)
            or g.keys() != {"pool", "scope", "route"}
            or not any(
                (g["route"] is None or g["route"] == r)
                and ref.scope == g["scope"]
                and reg.routes[r]["pool"] == g["pool"]
                and reg.routes[r]["enabled"]
                and cap in reg.routes[r]["capabilities"]
                and (cap != "vision" or reg.routes[r]["kind"] == "api")
                for r, ref in reg.entries.items()
            )
        ):
            raise ValueError("invalid_grant")
    return grants


def load_project(root: Path) -> Project:
    root = root.absolute()
    path = root / "agent.json"
    if not path.exists():
        raise ValueError("init_required")
    data = read_config(path)
    if (
        not isinstance(data, dict)
        or data.keys() != {"schema", "generation", "registry_sha256", "grants", "adaptive"}
        or data["schema"] != SCHEMA
        or type(data["adaptive"]) is not bool
        or not isinstance(data["generation"], str)
        or not re.fullmatch("[a-f0-9]{32}", data["generation"])
    ):
        raise ValueError("invalid_project")
    generation = data["generation"]
    reg = None
    if data["registry_sha256"] is not None:
        regpath = root / generation / "resources.local.json"
        if hashlib.sha256(encode_json(read_config(regpath))).hexdigest() != data["registry_sha256"]:
            raise ValueError("registry_changed")
        reg = load_registry(regpath)
    return Project(root, reg, _validate_grants(reg, data["grants"]), data["adaptive"], generation)


def _prompt(s: str, default: str = "") -> str:
    print(s + (f" [{default}]" if default else "") + " > ", file=sys.stderr, end="", flush=True)
    raw = sys.stdin.readline()
    if not raw:
        raise ValueError("choice_required")
    return raw.strip() or default


def _wizard(args: argparse.Namespace) -> None:
    if any(
        (
            args.provider,
            args.client,
            args.endpoint,
            args.registry,
            args.model,
            args.types,
            args.maps,
            args.revoke,
        )
    ):
        raise ValueError("wizard_conflict")
    available = [x for x in ("codex", "claude") if shutil.which(x)]
    print("本地工具随时可用。已发现受管客户端", ", ".join(available) or "无", file=sys.stderr)
    print("API 预设", ", ".join([*PROVIDERS, "mimo-plan-cn"]), file=sys.stderr)
    source = _prompt("选择预设或客户端，local 为纯本地", "local")
    if source == "local":
        return
    models: list[str] = []
    if source in available:
        args.client = source
        args.base_url = _prompt("可信服务 Base URL")
        args.key_env = _prompt("凭据环境变量名，请勿输入密钥")
        report = choices(source)
        print("检测到 Skill 数量", report.get("skill_count"), file=sys.stderr)
        if not report.get("error"):
            print(WARNING, file=sys.stderr)
            args.mode = _prompt("会话模式 empty 或 inherit", "empty")
    else:
        args.provider = source
        if source == "mimo-plan-cn":
            args.key_env = _prompt("订阅凭据环境变量名", "MIMO_PLAN_KEY")
        else:
            p = provider(source)
            args.key_env = _prompt("凭据环境变量名，请勿输入密钥", p.key_env)
            if p.discovery == "dashscope":
                args.workspace_id = _prompt("工作空间 ID")
            if (
                p.discovery != "manual"
                and _prompt("现在联网查询该供应商模型目录？y/N", "n").lower() == "y"
            ):
                result = discover_provider(source, args.key_env, args.workspace_id)
                raw = result.get("models")
                if isinstance(raw, list):
                    models = sorted(x for x in raw if isinstance(x, str) and model_identifier(x))[
                        :100
                    ]
                for i, name in enumerate(models, 1):
                    print(f"{i}. {name}", file=sys.stderr)
                if not models:
                    print("目录暂不可用，可手填模型 ID", file=sys.stderr)
    items = _prompt("常用模型，逗号分隔，使用目录序号或手填 ID").split(",")
    args.model = [
        models[int(v) - 1]
        if len(v) < 4 and v.isascii() and v.isdecimal() and 1 <= int(v) <= len(models)
        else v
        for v in map(str.strip, items)
    ]
    args.pool = _prompt("实际额度池别名")
    args.types = [
        v.strip() for v in _prompt("允许的任务类型，逗号分隔", "summarize,extract").split(",")
    ]
    limit = _prompt("该池累计允许的执行次数", "5")
    if not re.fullmatch("[1-9][0-9]{0,8}", limit):
        raise ValueError("invalid_pool_limit")
    args.max_attempts = int(limit)


def _generate(args: argparse.Namespace, folder: Path) -> list[tuple[Path, Binding, list[str], int]]:
    if args.metered_cli and (args.client != "claude" or args.mode not in (None, "empty")):
        raise ValueError("invalid_metered_cli")
    if not any((args.provider, args.client, args.endpoint)):
        if any(
            (
                args.model,
                args.types,
                args.pool,
                args.key_env,
                args.base_url,
                args.workspace_id,
                args.mode,
                args.prefix,
                args.progress_timeout is not None,
                args.reasoning_limit is not None,
            )
        ):
            raise ValueError("source_required")
        return []
    if (
        not args.pool
        or not args.types
        or not args.model
        or len(args.model) > 32
        or len(set(args.model)) != len(args.model)
        or len(args.types) > 16
        or any(not identifier(c) or c in LOCAL_TYPES for c in args.types)
        or not all(model_identifier(v) for v in args.model)
    ):
        raise ValueError("invalid_source")
    prefix = args.prefix or args.client or args.provider or "custom"
    if not identifier(prefix):
        raise ValueError("invalid_source")
    if args.client:
        if (
            not args.base_url
            or not args.key_env
            or args.workspace_id
            or args.mode not in (None, "inherit", "empty")
            or "vision" in args.types
            or args.progress_timeout is not None
            or args.reasoning_limit is not None
        ):
            raise ValueError("invalid_client")
        binary = shutil.which(args.client)
        if not binary or os.name != "posix":
            raise ValueError("cli_unavailable")
        profile = ContextProfile.capture(args.client, args.mode or "empty")
    else:
        if args.mode or args.base_url:
            raise ValueError("invalid_context_mode")
        if args.provider and args.provider != "mimo-plan-cn":
            preset = provider(args.provider)
            endpoint = preset.endpoint(args.workspace_id)
            key = args.key_env or preset.key_env
            field = preset.limit_field
        else:
            if args.workspace_id:
                raise ValueError("unexpected_workspace_id")
            endpoint = args.endpoint or MIMO
            key = args.key_env or ("MIMO_PLAN_KEY" if not args.endpoint else None)
            field = "max_tokens"
    result = []
    for i, m in enumerate(args.model, 1):
        config: dict[str, Any] = dict(
            version=1,
            kind="cli" if args.client else "api",
            route=f"{prefix}-{i:02}",
            pool=args.pool,
            model=m,
            timeout=args.timeout,
            max_attempts=args.max_attempts,
            max_parallel=args.max_parallel,
        )
        if args.client:
            check_tier(args.base_url)
            config.update(
                argv=[binary],
                session=dict(client=args.client, base_url=args.base_url, key_env=args.key_env),
            )
            if args.metered_cli:
                config["cli_output_tokens"] = args.max_tokens
            config["context"] = profile.declaration(parse_binding(config, folder).fingerprint)
        else:
            check_tier(endpoint)
            config.update(
                endpoint=endpoint, key_env=key, max_tokens=args.max_tokens, limit_field=field
            )
            if args.progress_timeout is not None or args.reasoning_limit is not None:
                config["supervision"] = dict(
                    progress_timeout=args.progress_timeout, reasoning_limit=args.reasoning_limit
                )
        binding = parse_binding(config, folder)
        path = folder / f"resource-{i:02}.json"
        write_new(path, config)
        result.append((path, binding, args.types, i))
    return result


def _assemble(args: argparse.Namespace, folder: Path, previous: Project | None) -> dict[str, Any]:
    rows = []
    refs = []
    old_grants = previous.grants.copy() if previous else {}
    for cap in args.revoke:
        if cap not in old_grants:
            raise ValueError("invalid_grant")
        del old_grants[cap]
    # A previously registered but unauthorized capability needs a new explicit map.
    known = (
        {cap for row in previous.registry.routes.values() for cap in row["capabilities"]}
        if previous and previous.registry
        else set()
    )
    groups = [load_registry(p) for p in args.registry]
    if previous and previous.registry:
        groups.insert(0, previous.registry)
    for group in groups:
        for name, ref in group.entries.items():
            row = group.routes[name]
            if not row["enabled"]:
                continue
            b = group.resolve(name)
            if b.kind == "api" or b.session:
                check_tier(b.session.base_url if b.session else b.endpoint)
            rows.append(row)
            refs.append((ref.path, b))
    for path, b, types, priority in _generate(args, folder):
        rows.append(
            dict(
                id=b.route,
                pool=b.pool,
                kind=b.kind,
                enabled=True,
                capabilities=types,
                priority=priority,
            )
        )
        refs.append((path, b))
    reg = None
    checksum = None
    if rows:
        target = folder / "resources.local.json"
        manifest = compile_registry({"version": 1, "routes": rows}, refs, target)
        write_new(target, manifest)
        checksum = hashlib.sha256(encode_json(manifest)).hexdigest()
        reg = load_registry(target)
        choices_by_type: dict[str, set[tuple[str, str]]] = {}
        for name, ref in reg.entries.items():
            for cap in reg.routes[name]["capabilities"]:
                if cap not in LOCAL_TYPES:
                    choices_by_type.setdefault(cap, set()).add(
                        (reg.routes[name]["pool"], ref.scope)
                    )
        for cap, options in choices_by_type.items():
            if cap in old_grants or cap in known:
                continue
            if len(options) == 1:
                pool, scope = next(iter(options))
                if scope == "brief" or (
                    args.client
                    and args.mode == "inherit"
                    and scope == "inherit"
                    and cap in args.types
                    and pool == args.pool
                ):
                    old_grants[cap] = dict(pool=pool, scope=scope, route=None)
    seen = set()
    for spec in args.maps:
        cap, sep, raw = spec.partition("=")
        parts = raw.split(":")
        if not sep or len(parts) > 3 or cap in seen or cap in args.revoke:
            raise ValueError("invalid_grant")
        seen.add(cap)
        old_grants[cap] = dict(
            pool=parts[0],
            scope=parts[1] if len(parts) > 1 else "brief",
            route=parts[2] if len(parts) > 2 else None,
        )
    grants = _validate_grants(reg, old_grants)
    if reg and not grants and not previous:
        raise ValueError("explicit_map_required")
    return dict(
        schema=SCHEMA,
        registry_sha256=checksum,
        generation=folder.name,
        grants=grants,
        adaptive=args.adaptive
        if args.adaptive is not None
        else bool(previous and previous.adaptive),
    )


def initialize_project(args: argparse.Namespace) -> dict[str, Any]:
    root = args.project.absolute()
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    if root.is_symlink():
        raise ValueError("invalid_project")
    target = root / "agent.json"
    if target.exists() and not args.add:
        raise ValueError("already_initialized")
    previous = load_project(root) if args.add else None
    if args.wizard:
        _wizard(args)
    generation = uuid4().hex
    folder = root / generation
    folder.mkdir(mode=0o700)
    tmp = root / (generation + ".tmp")
    published = False
    try:
        data = _assemble(args, folder, previous)
        write_new(tmp, data)
        # Serialize the short pointer swap only, never the interactive wizard or file reads.
        lock = root / ".config-lock"
        try:
            lock.mkdir(mode=0o700)
        except FileExistsError:
            raise ValueError("project_busy") from None
        try:
            if previous:
                previous.require_current()
            elif target.exists():
                raise ValueError("already_initialized")
            os.replace(tmp, target)
            published = True
        finally:
            lock.rmdir()
    except BaseException:
        tmp.unlink(missing_ok=True)
        if not published:
            shutil.rmtree(folder)
        raise
    return {
        "saved": True,
        "schema": SCHEMA,
        "generation": generation,
        "local": list(LOCAL_TYPES),
        "types": data["grants"],
        "adaptive": data["adaptive"],
        "live_probe": False,
        **(
            {"warning": WARNING}
            if any(g["scope"] == "inherit" for g in data["grants"].values())
            else {}
        ),
    }
