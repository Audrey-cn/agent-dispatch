"""One local setup session. Model discovery is the only optional network step."""

import argparse
import os
import re
import shutil
import sys
from collections.abc import Callable
from pathlib import Path
from typing import TYPE_CHECKING, Any, TypeVar
from urllib.parse import urlsplit

from .discovery import discover_provider
from .http_api import validate_api
from .inheritance import MODES
from .local_tools import LOCAL_TYPES
from .providers import CHAT_SUFFIX, PROVIDERS, model_identifier, provider
from .routing import identifier
from .sessions import ClientSession
from .setup import choices

if TYPE_CHECKING:
    from .project import Project

T = TypeVar("T")
MIMO = "https://token-plan-cn.xiaomimimo.com/v1/chat/completions"


def _interactive() -> bool:
    return sys.stdin.isatty() and sys.stdout.isatty() and sys.stderr.isatty()


def _prompt(label: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    print(f"{label}{suffix} > ", file=sys.stderr, end="", flush=True)
    raw = sys.stdin.readline()
    if not raw or not sys.stdin.isatty():
        # With redirected input there is no terminal echo to finish the prompt line.
        print(file=sys.stderr)
    if not raw:
        raise ValueError("choice_required")
    return raw.strip() or default


def _field(label: str, parse: Callable[[str], T], hint: str, default: str = "") -> T:
    while True:
        raw = _prompt(label, default)
        try:
            return parse(raw)
        except ValueError:
            # Never echo operator input or advance a piped script on an invalid field.
            print(hint, file=sys.stderr)
            if not _interactive():
                raise


def _name(value: str) -> str:
    if not identifier(value):
        raise ValueError("invalid_source")
    return value


def _models(value: str, catalog: list[str]) -> list[str]:
    result: list[str] = []
    for item in value.replace("，", ",").split(","):
        model = item.strip()
        if catalog and model.isascii() and model.isdecimal():
            if len(model) > 3 or not 1 <= int(model) <= len(catalog):
                raise ValueError("invalid_model_index")
            model = catalog[int(model) - 1]
        elif model.startswith("="):
            model = model[1:]
        if not model_identifier(model) or model in result or len(result) >= 32:
            raise ValueError("invalid_model_group")
        result.append(model)
    return result


def _types(value: str, client: bool) -> list[str]:
    items = [_name(item.strip()) for item in value.replace("，", ",").split(",")]
    if (
        len(items) > 16
        or len(set(items)) != len(items)
        or any(item in LOCAL_TYPES for item in items)
        or (client and "vision" in items)
    ):
        raise ValueError("invalid_source")
    return items


def _limit(value: str) -> int:
    if not re.fullmatch(r"[1-9][0-9]{0,8}|1000000000", value):
        raise ValueError("invalid_pool_limit")
    return int(value)


def _credential(default: str, endpoint: str) -> str:
    def check(name: str) -> str:
        validate_api(endpoint, "setup", name, 1)
        return name

    return _field(
        "凭据环境变量名，请勿输入密钥",
        check,
        "只填环境变量名，例如 EXAMPLE_KEY。请勿粘贴凭据或赋值表达式。",
        default,
    )


def _client(args: argparse.Namespace, source: str) -> None:
    def base_url(value: str) -> str:
        ClientSession(source, value, "EXAMPLE_KEY", "setup")
        return value

    args.client = source
    args.base_url = _field("可信服务 Base URL", base_url, "请使用可信 HTTPS 地址，末尾不加斜杠。")
    args.key_env = _credential("", args.base_url + "/setup")
    if args.metered_cli or args.mode == "empty":
        print("已指定空状态，不扫描个人配置。", file=sys.stderr)
        args.mode = "empty"
        return
    report = choices(source)
    if report["error"]:
        print(f"暂不能继承（{report['error']}），可用空状态。", file=sys.stderr)
        if args.mode == "inherit":
            raise ValueError(str(report["error"]))
        args.mode = "empty"
        return
    print(
        f"检测到 {report['skill_count']} 个 Skill，含全局指令共 {report['source_bytes']} 字节。",
        file=sys.stderr,
    )
    options = report["choices"]
    if not isinstance(options, dict):
        raise ValueError("invalid_source")
    for index, name in enumerate(("empty", "inherit"), 1):
        print(f"{index}. {name} · {options[name]}", file=sys.stderr)

    def mode(value: str) -> str:
        selected = {"1": "empty", "2": "inherit"}.get(value, value)
        if selected not in MODES:
            raise ValueError("invalid_context_mode")
        return selected

    if args.mode is None:
        args.mode = _field("会话模式", mode, "请输入 1 或 2。", "empty")


def _api(args: argparse.Namespace, source: str) -> list[str]:
    args.provider = source
    if source == "mimo-plan-cn":
        args.key_env = _credential("MIMO_PLAN_KEY", MIMO)
        return []
    preset = provider(source)
    args.key_env = _credential(preset.key_env, preset.base_url + CHAT_SUFFIX)
    if preset.discovery == "dashscope":

        def workspace(value: str) -> str:
            preset.endpoint(value)
            return value

        args.workspace_id = _field("工作空间 ID", workspace, "请输入有效的工作空间 ID。")
    if preset.discovery == "manual":
        return []
    destination = urlsplit(preset.endpoint(args.workspace_id)).netloc
    access = "匿名" if preset.discovery == "public" else "使用所选凭据"
    if _prompt(f"现在{access}联网查询 {destination} 的模型目录？y/N", "n").lower() not in (
        "y",
        "yes",
    ):
        return []
    result = discover_provider(source, args.key_env, args.workspace_id)
    raw = result.get("models")
    models = (
        sorted(x for x in raw if isinstance(x, str) and model_identifier(x))
        if isinstance(raw, list)
        else []
    )
    for i, name in enumerate(models[:100], 1):
        print(f"{i}. {name}", file=sys.stderr)
    if len(models) > 100:
        print("仅列前 100 个，其他型号可直接输入完整 ID。", file=sys.stderr)
    if not models:
        print("目录暂不可用，可手填模型 ID。", file=sys.stderr)
    return models[:100]


def wizard(args: argparse.Namespace, previous: "Project | None") -> None:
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
            args.pool,
            args.key_env,
            args.base_url,
            args.workspace_id,
        )
    ):
        raise ValueError("wizard_conflict")
    clients = [x for x in ("codex", "claude") if os.name == "posix" and shutil.which(x)]
    print("本地工具随时可用。已发现受管客户端", ", ".join(clients) or "无", file=sys.stderr)
    if os.name != "posix":
        print("受管客户端请在 WSL 里使用。", file=sys.stderr)
    print("API 预设", ", ".join([*PROVIDERS, "mimo-plan-cn"]), file=sys.stderr)

    def choose(value: str) -> str:
        if value not in ["local", "mimo-plan-cn", *clients, *PROVIDERS]:
            raise ValueError("unknown_provider")
        return value

    label = "local 保留现有配置，不撤销授权" if previous else "local 为纯本地"
    source = _field(
        "选择预设或客户端，" + label, choose, "请从上方列表中选择，或输入 local。", "local"
    )
    if args.metered_cli and (source != "claude" or args.mode == "inherit"):
        raise ValueError("invalid_metered_cli")
    if source == "local":
        if (
            args.mode
            or args.prefix
            or args.progress_timeout is not None
            or args.reasoning_limit is not None
            or args.max_tokens is not None
        ):
            raise ValueError("source_required")
        return
    if source in clients:
        if not args.metered_cli and args.max_tokens is not None:
            raise ValueError("max_tokens_requires_metered_cli")
        _client(args, source)
        catalog: list[str] = []
    else:
        if args.mode:
            raise ValueError("invalid_context_mode")
        catalog = _api(args, source)
    if args.key_env not in os.environ:
        print("当前进程未获得凭据。可以先保存，稍后注入环境变量，再运行 status。", file=sys.stderr)
    label = "模型目录序号或 ID，纯数字 ID 前加 =" if catalog else "请手填已开通的模型 ID"
    args.model = _field(
        label + "，逗号分隔",
        lambda value: _models(value, catalog),
        "请核对序号或型号，最多 32 个，不能为空或重复。",
    )
    registry = previous.registry if previous else None
    if registry and not args.prefix:
        suffix = 1
        prefix = source
        while any(f"{prefix}-{i:02}" in registry.routes for i in range(1, len(args.model) + 1)):
            suffix += 1
            prefix = f"{source}-{suffix}"
        if prefix != source:
            args.prefix = prefix
            print(f"保留已有路线，新路线前缀为 {prefix}。", file=sys.stderr)
    args.pool = _field(
        "实际额度池别名，已确认共用额度时填相同别名",
        _name,
        "请用字母或数字开头，限英文、数字、点、下划线和短横线，最多 64 字符。",
    )
    args.types = _field(
        "允许外发的任务类型，逗号分隔",
        lambda value: _types(value, bool(args.client)),
        "请输入 1 至 16 个不同的外部类型。CLI 不接收 vision。",
        "summarize,extract",
    )
    limit = None
    if registry:
        for route, ref in registry.entries.items():
            if registry.routes[route]["pool"] == args.pool:
                limit = ref.limits.max_attempts
                if args.max_parallel != ref.limits.max_parallel:
                    print(
                        f"同池并行上限须一致，请带 --max-parallel {ref.limits.max_parallel} 重新配置。",
                        file=sys.stderr,
                    )
                    raise ValueError("pool_limits_changed")
                print(
                    f"沿用池内限制，累计 {limit} 次，并行 {ref.limits.max_parallel}。追加资源不重置用量。",
                    file=sys.stderr,
                )
                break

    def attempts(value: str) -> int:
        count = _limit(value)
        if limit is not None and count != limit:
            raise ValueError("pool_limits_changed")
        return count

    args.max_attempts = _field(
        "同池累计尝试次数，失败、探测和返工均计入",
        attempts,
        f"已登记的池请填 {limit}。追加预算请另用 extend-pool。"
        if limit is not None
        else "请填 1 至 1000000000 的整数。",
        str(limit if limit is not None else args.max_attempts),
    )


def review_bindings(args: argparse.Namespace, grants: dict[str, Any]) -> None:
    """Tell operators which of the newly registered routes can actually be selected."""
    if not (args.client or args.provider):
        return
    scope = "inherit" if args.mode == "inherit" else "brief"
    excluded = [
        name
        for name in args.types
        if grants.get(name) != {"pool": args.pool, "scope": scope, "route": None}
    ]
    if excluded:
        print(
            f"{', '.join(excluded)} 保留原映射或撤销状态，新路线不会自动接单。"
            "请先用 status 核对，需要切换时再显式使用 init --add --map。",
            file=sys.stderr,
        )
    if not _interactive():
        return
    print(
        f"登记 {args.client or args.provider} · {len(args.model)} 个模型 · 额度池 {args.pool} · "
        f"{args.mode or 'brief'} · 累计上限 {args.max_attempts} 次 · 并行 {args.max_parallel}。"
        f"任务类型 {', '.join(args.types)}。",
        file=sys.stderr,
    )
    if _prompt("保存这组路线和授权？本次不试跑模型。y/N", "n").lower() not in ("y", "yes"):
        raise ValueError("setup_cancelled")


def next_steps(args: argparse.Namespace, result: dict[str, Any]) -> None:
    if not _interactive():
        return
    if args.project != Path(".agent-dispatch") or args.db != args.project / "jobs.sqlite3":
        print("后续命令请继续指定同一 --project 和 --db。", file=sys.stderr)
    print(
        "本地工具已就绪。用 agent-dispatch demo --scenario recover 离线体验失败恢复。",
        file=sys.stderr,
    )
    if result["types"]:
        print(
            "用 agent-dispatch status 检查授权与可用性，外发前先用 ask --preview 核对路线。",
            file=sys.stderr,
        )
    else:
        print(
            "尚未授权外发。用 agent-dispatch init --add --wizard 添加模型或客户端。",
            file=sys.stderr,
        )
    if os.environ.get("AGENT_DISPATCH_RESEARCH", "on") == "on":
        print(
            "使用可选研究模块时，用 agent-dispatch research progress 查看状态与进度。",
            file=sys.stderr,
        )
