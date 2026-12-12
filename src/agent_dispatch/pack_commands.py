"""Explicit package installation and local-only research previews for operators."""

import argparse
from pathlib import Path

from .feedback import FeedbackQueue, feedback_preview
from .pack_store import inspect_pack, install, pull, read_pack
from .packs import parse_pack, starter_bytes
from .private_files import write_bytes
from .updates import manage_updates


def add_pack_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    preview = commands.add_parser("feedback-preview", help="仅在本机查看粗粒度统计，不上传")
    preview.add_argument("--mirage-stats", type=Path, help="只读指定的 Mirage usage-stats.json")
    pack = commands.add_parser("pack", help="检查、导出和导入可分发模板，不自动启用")
    actions = pack.add_subparsers(dest="action", required=True)
    subscribe = actions.add_parser("subscribe", help="一次绑定受信稳定源，查看模板或报告时自动检查")
    subscribe.add_argument("source", help="签名文件的 HTTPS 地址或本机文件")
    subscribe.add_argument("--public-key", required=True, help="独立核对过的 Ed25519 公钥")
    actions.add_parser("status", help="离线查看当前模板、更新状态及待确认的差异")
    actions.add_parser("update", help="立即检查已订阅的稳定源")
    approve = actions.add_parser("approve", help="按已查看的摘要接受待确认变更")
    approve.add_argument("--sha256", required=True)
    actions.add_parser("unsubscribe", help="停用订阅并恢复内置模板，保留本地版本记录")
    export = actions.add_parser("export", help="导出内置包或原样转存已核对的包")
    export.add_argument("--source", type=Path)
    export.add_argument("--output", type=Path, required=True)
    inspect = actions.add_parser("inspect", help="检查版本、跳过项与差异")
    inspect.add_argument("file", type=Path)
    inspect.add_argument("--against", type=Path)
    local = actions.add_parser("import", help="从本地文件导入到私有目录")
    local.add_argument("file", type=Path)
    local.add_argument("--sha256")
    remote = actions.add_parser("pull", help="无凭据 HTTPS 拉取，须预先提供可信文件摘要")
    remote.add_argument("url")
    remote.add_argument("--sha256", required=True)
    for parser in (local, remote):
        parser.add_argument("--store", type=Path, required=True)


def pack_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command == "feedback-preview":
        if args.mirage_stats is not None:
            return feedback_preview(mirage=args.mirage_stats), True
        return feedback_preview(queue=FeedbackQueue(args.db)), True
    if args.command != "pack":
        return None
    if args.action in ("subscribe", "status", "update", "approve", "unsubscribe"):
        return manage_updates(args)
    if args.action == "export":
        if args.source:
            raw = read_pack(args.source)
        else:
            raw = starter_bytes()
        pack = parse_pack(raw)
        write_bytes(args.output, raw)
        return {**pack.summary(), "saved": True}, True
    if args.action == "inspect":
        return inspect_pack(args.file, args.against), True
    if args.action == "pull":
        return install(pull(args.url, args.sha256), args.store), True
    return install(read_pack(args.file), args.store, args.sha256), True
