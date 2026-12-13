"""Operator-only project bootstrap for the bundled desktop. Never an MCP tool."""

import argparse
import os
import sys
from pathlib import Path

from . import access
from .agent_commands import add_agent_commands
from .project import initialize_project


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
        parser = argparse.ArgumentParser()
        add_agent_commands(parser.add_subparsers(dest="command"))
        options = ["init", "--wizard"]
        if (root / "agent.json").exists():
            options.append("--add")
        args = parser.parse_args(options)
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
