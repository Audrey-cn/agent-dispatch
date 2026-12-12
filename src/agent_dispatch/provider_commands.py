"""Operator-only tooling for reviewed API presets and explicit read-only queries."""

import argparse
from pathlib import Path

from .balance import read_balance
from .discovery import discover_models, discover_provider
from .http_api import LIMIT_FIELDS
from .model_info import model_info
from .onboarding import initialize
from .pack_store import load_pack
from .packs import LIMITS
from .plan_usage import plan_usage
from .providers import describe, provider
from .updates import automatic_update, selected_pack
from .worker import read_binding


def add_provider_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    providers = commands.add_parser("providers", help="查看供应商和模板，已订阅时按日检查更新")
    providers.add_argument("provider", nargs="?")

    init = commands.add_parser(
        "init-provider", help="预览同池多模型配置，指定 --output 时写入新目录"
    )
    init.add_argument("provider")
    init.add_argument("--pack", type=Path, help="显式使用已审查的分发包")
    init.add_argument("--template", help="模板 ID，优先使用 --pack，否则使用已订阅的当前模板")
    init.add_argument(
        "--model", required=True, action="append", help="精确模型 ID，按优先顺序重复传入"
    )
    init.add_argument("--pool", required=True)
    init.add_argument(
        "--capability", required=True, action="append", help="操作者授权的任务类型，可重复"
    )
    init.add_argument("--route-prefix")
    init.add_argument("--max-tokens", type=int, default=4096)
    init.add_argument("--limit-field", choices=LIMIT_FIELDS, help="实际发送的输出上限字段")
    init.add_argument("--timeout", type=int, default=60)
    init.add_argument(
        "--progress-timeout", type=float, help="流式有效正文停滞上限，秒。与思考字符上限一起提供"
    )
    init.add_argument(
        "--reasoning-limit", type=int, help="流式思考字符上限，须同时提供 --progress-timeout"
    )
    init.add_argument("--max-parallel", type=int, default=1)
    init.add_argument("--max-attempts", type=int, default=5)
    init.add_argument("--output", type=Path)

    discover = commands.add_parser("discover", help="显式读取 API 模型目录，不修改现有绑定")
    source = discover.add_mutually_exclusive_group(required=True)
    source.add_argument("--binding", type=Path)
    source.add_argument("--provider", help="在选择模型前使用内置预设")
    for command in (init, discover):
        command.add_argument("--workspace-id", help="百炼工作空间 ID")
        command.add_argument("--key-env", help="覆盖预设的凭据环境变量名，不要填密钥值")

    info = commands.add_parser("model-info", help="从 models.dev 本地或公开快照查询参考资料")
    info.add_argument("provider", help="内置供应商 ID")
    metadata = info.add_mutually_exclusive_group(required=True)
    metadata.add_argument("--catalog", type=Path, help="离线读取本地 api.json")
    metadata.add_argument("--fetch", action="store_true", help="不带凭据请求公开快照，不写文件")
    info.add_argument("--model", action="append", default=[], help="可重复，不填则仅列出可选 ID")

    balance = commands.add_parser("balance", help="查询官方账户余额或单 Key 限额，不改预算")
    balance.add_argument("--binding", type=Path, required=True)

    usage = commands.add_parser("plan-usage", help="显式读取订阅窗口，使用独立的订阅环境变量")
    usage.add_argument("provider", choices=["minimax-cn"])
    usage.add_argument("--key-env", default="MINIMAX_PLAN_KEY")


def provider_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command == "providers":
        details = describe(args.provider)
        stable, notice = automatic_update()
        if stable:
            details["stable"] = {
                **stable.reference(),
                "templates": sorted(
                    name
                    for name, template in stable.entries["template"].items()
                    if args.provider is None or template["provider"] == args.provider
                ),
            }
        if notice:
            details["notice"] = notice
        return details, True
    if args.command == "init-provider":
        limits = {field: getattr(args, field) for field in LIMITS}
        use_template = args.pack is not None or args.template is not None
        if use_template:
            pack = load_pack(args.pack) if args.pack else selected_pack()
            template = args.provider if args.template is None else args.template
            limits = pack.apply(template, args.provider, args.capability, args.model, limits)
        result = initialize(
            args.provider,
            models=args.model,
            pool=args.pool,
            capabilities=args.capability,
            workspace_id=args.workspace_id,
            key_env=args.key_env,
            route_prefix=args.route_prefix,
            output=args.output,
            max_tokens=limits["max_tokens"],
            timeout=limits["timeout"],
            max_parallel=limits["max_parallel"],
            max_attempts=limits["max_attempts"],
            limit_field=args.limit_field,
            progress_timeout=args.progress_timeout,
            reasoning_limit=args.reasoning_limit,
        )
        if use_template:
            result["pack"] = {**pack.reference(), "template": template}
        return result, True
    if args.command == "model-info":
        metadata_id = provider(args.provider).metadata_id
        if metadata_id is None:
            raise ValueError("no_metadata_mapping")
        info = model_info(args.catalog, metadata_id, args.model)
        return {"template": args.provider, **info}, not info["missing"]
    if args.command == "discover":
        if args.binding is not None:
            if args.workspace_id is not None or args.key_env is not None:
                raise ValueError("conflicting_discovery_source")
            result = discover_models(read_binding(args.binding))
        else:
            result = discover_provider(args.provider, args.key_env, args.workspace_id)
    elif args.command == "balance":
        result = read_balance(read_binding(args.binding))
    elif args.command == "plan-usage":
        result = plan_usage(args.provider, args.key_env)
    else:
        return None
    return result, result["error"] is None
