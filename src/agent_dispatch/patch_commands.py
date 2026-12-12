"""Operator-only patch checks. No model can choose a repository or a check command."""

import argparse
from pathlib import Path

from .feedback import FeedbackQueue
from .patch_check import check_patch
from .patch_verify import patch_plan, verify_patch
from .private_files import read_regular
from .queue import Queue


def add_patch_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    plan = commands.add_parser("patch-plan", help="预先固定独立 Git 参考、路径与验收摘要")
    verify = commands.add_parser("patch-verify", help="复算工单或文件补丁的独立目标验收")
    for parser in (plan, verify):
        parser.add_argument("--repo", type=Path, required=True, help="受信 Git 仓库根目录")
        parser.add_argument("--base", required=True, help="基线提交完整 ID")
        parser.add_argument("--reference", required=True, help="独立审核的参考提交完整 ID")
        parser.add_argument("--allow", action="append", required=True, help="授权路径，可重复")
        parser.add_argument("--mode", choices=["bytes", "python-ast"], default="bytes")
    source = verify.add_mutually_exclusive_group(required=True)
    source.add_argument("--task", help="使用本地工单的交付原文，须同时提供 --if-brief")
    source.add_argument("--patch", type=Path, help="本地独立补丁文件")
    verify.add_argument("--if-brief", help="预先登记的工单任务书 SHA-256")
    verify.add_argument("--if-plan", required=True, help="预先核对的计划摘要")
    verify.add_argument("--if-evidence", help="要求复算证据摘要与先前记录一致")
    cmd = commands.add_parser(
        "patch-check", help="在指定提交的临时副本检查待复核补丁，不运行候选代码"
    )
    cmd.add_argument("task_id")
    cmd.add_argument("--repo", type=Path, required=True, help="受信 Git 仓库根目录")
    cmd.add_argument("--base", required=True, help="基线提交的完整对象 ID")
    cmd.add_argument("--reference", help="已独立审核并允许运行的参考提交完整 ID")
    cmd.add_argument(
        "--trusted-test",
        help="显式授权执行两个受信提交中相同的 tests/test_*.py，须指定精确路径",
    )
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
    if args.command == "patch-plan":
        return patch_plan(args.repo, args.base, args.reference, args.allow, mode=args.mode), True
    if args.command == "patch-verify":
        report = verify_patch(
            args.repo,
            args.base,
            args.reference,
            args.allow,
            mode=args.mode,
            plan_sha256=args.if_plan,
            queue=FeedbackQueue(args.db) if args.task is not None else None,
            task_id=args.task,
            brief_sha256=args.if_brief,
            patch=read_regular(args.patch, 65536, "invalid_patch_file")
            if args.patch is not None
            else None,
            expected_evidence=args.if_evidence,
        )
        return report, report["passed"]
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
        reference=args.reference,
        trusted_test=args.trusted_test,
    )
    return report, report["static_passed"] and report.get("behavior", {}).get("passed", True)
