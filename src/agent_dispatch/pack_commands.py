"""Explicit package installation and local-only research previews for operators."""

import argparse
import json
from pathlib import Path

from .feedback import FeedbackQueue, feedback_preview
from .pack_store import inspect_pack, install, pull, read_pack
from .packs import parse_pack, starter_pack
from .private_files import write_bytes


def add_pack_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    preview = commands.add_parser("feedback-preview", help="仅在本机查看粗粒度统计，不上传")
    preview.add_argument("--mirage-stats", type=Path, help="只读指定的 Mirage usage-stats.json")
    pack = commands.add_parser("pack", help="检查、导出和导入可分发模板，不自动启用")
    actions = pack.add_subparsers(dest="action", required=True)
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
    if args.action == "export":
        if args.source:
            raw = read_pack(args.source)
        else:
            raw = (
                json.dumps(starter_pack(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"
            ).encode()
        pack = parse_pack(raw)
        write_bytes(args.output, raw)
        return {**pack.summary(), "saved": True}, True
    if args.action == "inspect":
        return inspect_pack(args.file, args.against), True
    if args.action == "pull":
        return install(pull(args.url, args.sha256), args.store), True
    return install(read_pack(args.file), args.store, args.sha256), True
