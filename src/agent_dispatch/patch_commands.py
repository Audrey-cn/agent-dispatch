"""Operator-only patch checks. No model can choose a repository or a check command."""

import argparse
from pathlib import Path

from .patch_check import check_patch
from .queue import Queue


def add_patch_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser(
        "patch-check", help="在指定提交的临时副本检查待复核补丁，不运行候选代码"
    )
    cmd.add_argument("task_id")
    cmd.add_argument("--repo", type=Path, required=True, help="受信 Git 仓库根目录")
    cmd.add_argument("--base", required=True, help="基线提交的完整对象 ID")
    cmd.add_argument(
        "--allow",
        action="append",
        required=True,
        metavar="FILE",
        help="允许修改的精确相对路径，可重复",
    )
    cmd.add_argument(
        "--expect-file",
        action="append",
        default=[],
        metavar="FILE=SHA256",
        help="候选文件的独立预期摘要",
    )
    cmd.add_argument(
        "--accept-json",
        action="append",
        default=[],
        metavar="FILE=CONTRACT",
        help="JSON 文件的独立验收条件路径",
    )


def _pairs(items: list[str]) -> dict[str, str]:
    result = {}
    for item in items:
        name, _, value = item.partition("=")
        if not name or not value or name in result:
            raise ValueError("invalid_patch_policy")
        result[name] = value
    return result


def patch_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "patch-check":
        return None
    report = check_patch(
        Queue(args.db),
        args.task_id,
        args.repo,
        args.base,
        args.allow,
        expected=_pairs(args.expect_file),
        contracts={k: Path(v) for k, v in _pairs(args.accept_json).items()},
    )
    return report, report["static_passed"]
