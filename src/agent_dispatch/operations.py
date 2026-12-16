"""CLI management operations. They cannot start a worker or call a provider."""

import argparse
import time
from pathlib import Path

from .backup import export_backup, export_project, restore_backup, restore_project
from .comparison import compare
from .evidence import report
from .pack_store import load_pack
from .queue import Queue
from .registry import SCOPES, load_registry, register
from .selection import Selection
from .updates import automatic_update


def _remaining(raw: str) -> int | None:
    if raw == "unknown":
        return None
    return int(raw)


def selection_options(command: argparse.ArgumentParser) -> None:
    command.add_argument("--scope", choices=SCOPES, help="只允许指定的资料范围，默认 brief")
    command.add_argument("--adaptive", action="store_true", help="应用历史证据建议，最多调一级")


def add_operations(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    register_cmd = commands.add_parser("register", help="将可信绑定与路线清单登记为本地资源")
    register_cmd.add_argument("profile", type=Path)
    register_cmd.add_argument("--binding", type=Path, action="append", required=True)
    register_cmd.add_argument("--output", type=Path, required=True)
    inventory = commands.add_parser("resources", help="本地检查资源、额度和就绪条件，不连接服务")
    inventory.add_argument("registry", type=Path)
    select = commands.add_parser("recommend", help="在授权池内预检和推荐路线，不启动执行器")
    select.add_argument("registry", type=Path)
    select.add_argument("--capability", required=True)
    select.add_argument("--pool", required=True)
    select.add_argument("--route")
    selection_options(select)
    commands.add_parser("quota", help="查看池的尝试预算快照").add_argument("pool")
    quota = commands.add_parser("set-quota", help="录入有时效的本地尝试预算，时间为 Unix 秒")
    quota.add_argument("pool")
    quota.add_argument(
        "--remaining", type=_remaining, required=True, help="剩余可派工次数，或 unknown"
    )
    quota.add_argument("--reserve", type=int, required=True)
    quota.add_argument("--source", required=True, help="来源标识，不填凭据")
    quota.add_argument("--observed-at", type=float, help="观测时刻，默认现在")
    expiry = quota.add_mutually_exclusive_group(required=True)
    expiry.add_argument("--valid-until", type=float)
    expiry.add_argument("--ttl", type=int, help="从观测时刻开始的有效秒数")
    quota.add_argument("--reset-at", type=float, help="到达重置时间即暂停，等待新观测")
    stats = commands.add_parser("report", help="按执行组合统计验收、返工、用量和故障建议")
    stats.add_argument("--limit", type=int, default=200)
    stats.add_argument("--pack", type=Path, help="按错误码附加包内建议，仅用于人工阅读")
    pair = commands.add_parser("compare", help="对照同一任务合同下的两张已结束工单，不重复执行")
    pair.add_argument("baseline", help="基线任务 ID")
    pair.add_argument("candidate", help="候选任务 ID")
    backup = commands.add_parser("backup", help="导出路线策略，可选附带个人精选偏好")
    backup.add_argument("profile", nargs="?", type=Path)
    backup.add_argument("--project-policy", action="store_true", help="仅导出当前项目可迁移策略")
    backup.add_argument("--preferences", type=Path)
    backup.add_argument("--output", type=Path, required=True)
    restore = commands.add_parser("restore", help="检查备份与差异，指定输出时只恢复到新目录")
    restore.add_argument("archive", type=Path)
    restore.add_argument("--project-policy", action="store_true", help="与当前本地授权求交集")
    restore.add_argument("--apply-preview", help="使用已核对的项目预览摘要，原库切换配置代")
    restore.add_argument("--profile", type=Path)
    restore.add_argument("--preferences", type=Path)
    restore.add_argument("--expected-sha256")
    restore.add_argument("--output", type=Path)


def selection_for(args: argparse.Namespace) -> Selection | None:
    if not args.registry:
        if args.scope or args.adaptive:
            raise ValueError("registry_required")
        return None
    if getattr(args, "binding", None) or getattr(args, "profile", None):
        raise ValueError("conflicting_selection")
    return Selection(
        load_registry(args.registry),
        args.pool,
        args.capability,
        args.scope or "brief",
        getattr(args, "route", None),
        args.adaptive,
    )


def operation(args: argparse.Namespace) -> tuple[object, bool] | None:
    cmd = args.command
    if cmd == "register":
        return register(args.profile, args.binding, args.output), True
    if cmd == "resources":
        return load_registry(args.registry).inventory(Queue(args.db)), True
    if cmd == "recommend":
        policy = selection_for(args)
        if policy is None:
            raise ValueError("registry_required")
        preview, binding = policy.choose(Queue(args.db))
        return preview, binding is not None
    if cmd == "quota":
        return Queue(args.db).quota(args.pool), True
    if cmd == "set-quota":
        observed = time.time() if args.observed_at is None else args.observed_at
        try:
            valid = observed + args.ttl if args.ttl is not None else args.valid_until
        except OverflowError:
            raise ValueError("invalid_quota") from None
        return Queue(args.db).set_quota(
            args.pool,
            remaining=args.remaining,
            reserve=args.reserve,
            source=args.source,
            observed_at=observed,
            valid_until=valid,
            reset_at=args.reset_at,
        ), True
    if cmd == "report":
        pack = load_pack(args.pack) if args.pack else None
        summary = report(Queue(args.db), limit=args.limit)
        if pack is None:
            pack, notice = automatic_update()
            if notice:
                summary["notice"] = notice
        if pack is not None:
            summary["pack"] = pack.reference()
            for group in summary["groups"]:
                for diagnostic in group["diagnostics"]:
                    entry = pack.entries["diagnostic"].get(diagnostic["code"])
                    if entry:
                        diagnostic["untrusted_pack_hint"] = entry["hint"]
        return summary, True
    if cmd == "compare":
        return compare(Queue(args.db), args.baseline, args.candidate), True
    if cmd == "backup":
        if args.project_policy:
            if args.preferences or args.profile:
                raise ValueError("invalid_backup_options")
            return export_project(args.project, args.output), True
        if not args.profile:
            raise ValueError("invalid_backup_options")
        return export_backup(args.profile, args.output, preferences=args.preferences), True
    if cmd == "restore":
        if args.project_policy:
            if args.preferences or args.profile or args.output:
                raise ValueError("invalid_backup_options")
            return restore_project(
                args.project,
                args.archive,
                expected_sha256=args.expected_sha256,
                apply_preview=args.apply_preview,
            ), True
        if args.apply_preview is not None:
            raise ValueError("invalid_backup_options")
        return restore_backup(
            args.archive,
            output=args.output,
            profile=args.profile,
            preferences=args.preferences,
            expected_sha256=args.expected_sha256,
        ), True
    return None
