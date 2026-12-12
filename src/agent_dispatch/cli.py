"""CLI for offline previews and local acceptance exercises."""

import argparse
import json
import sys
from dataclasses import asdict
from pathlib import Path

from .demo import demo_ledger, run_demo
from .routing import plan


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("Duplicate JSON field")
    return obj


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="agent-dispatch", description="离线调度与验收演示")
    commands = parser.add_subparsers(dest="command", required=True)
    preview = commands.add_parser("plan", help="只预览路由，不调用执行器")
    preview.add_argument("profile", type=Path, help="无凭据的 v1 JSON 配置")
    preview.add_argument("--capability", required=True, help="所需能力")
    preview.add_argument("--local-only", action="store_true", help="仅允许本地程序")
    demo = commands.add_parser("demo", help="运行离线计数任务，验证失败处理")
    demo.add_argument("--scenario", choices=("ok", "recover", "exhausted"), default="recover")
    demo.add_argument("--format", choices=("receipt", "ledger"), default="receipt")
    args = parser.parse_args(argv)

    if args.command == "plan":
        try:
            profile = json.loads(
                args.profile.read_text(encoding="utf-8"), object_pairs_hook=_unique_fields
            )
        except (OSError, ValueError, RecursionError):
            print("无法读取配置，请确认文件为 UTF-8 JSON 且字段没有重复。", file=sys.stderr)
            return 2
        try:
            result = plan(profile, args.capability, local_only=args.local_only)
        except ValueError as error:
            print(f"配置或请求无效。{error}", file=sys.stderr)
            return 2
        success = result["selected"] is not None
    else:
        receipt = run_demo(args.scenario)
        if args.format == "ledger":
            result = demo_ledger(receipt)
        else:
            result = {"demo": True, "scenario": args.scenario, **asdict(receipt)}
        success = receipt.outcome == "accepted"

    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if success else 1
