"""JSON CLI. Submitting a task never runs a program or opens a network connection."""

import argparse
import io
import json
import os
import shutil
import sqlite3
import sys
from collections.abc import Callable
from dataclasses import asdict
from pathlib import Path

from . import __version__
from .acceptance import read_contract
from .agent_commands import add_agent_commands, agent_command
from .batch import add_batch_commands, batch_command
from .batch_results import add_batch_results, batch_results_command
from .cascade import add_cascade_commands, cascade_command
from .contract_tests import add_contract_tests, contract_test_command
from .delegation import add_delegation_commands, delegation_command
from .delivery import add_delivery_commands, delivery_command
from .demo import demo_ledger, run_demo
from .forecast import add_forecast_commands, forecast_command
from .free_models import add_free_commands, free_command
from .inheritance import MODES, WARNING
from .operations import add_operations, operation, selection_for, selection_options
from .pack_commands import add_pack_commands, pack_command
from .patch_commands import add_patch_commands, patch_command
from .preflight import MAX_BRIEF_BYTES, decode_brief, read_brief, read_context
from .private_files import encode_json
from .probe import add_probe_commands, probe_command
from .profile_commands import add_profile_commands, profile_command
from .provider_commands import add_provider_commands, provider_command
from .queue import Queue
from .registry import load_registry
from .remedies import add_remedy_commands, remedy_command
from .research import add_research_commands, research_command
from .routing import plan
from .savings import add_savings, render_savings, savings_command
from .selection import Selection
from .setup import choices, configure
from .shared_pools import add_shared_pool_commands, shared_pool_command
from .study import add_study_commands, study_command
from .tokens import add_tokens, render, token_command
from .trials import add_trial_commands, trial_command
from .vision import read_vision
from .window_commands import add_window_commands, window_command
from .worker import LOCAL_PROFILE, prepare_text, read_binding, read_config, run_job
from .workflow import add_workflow_commands, workflow_command


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="agent-dispatch", description="本地派工、独立验收和任务回收"
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=None,
        help="队列数据库路径，放在子命令前",
    )
    parser.add_argument(
        "--project", type=Path, default=Path(".agent-dispatch"), help="私有项目配置和队列目录"
    )
    parser.add_argument("--version", action="version", version=f"%(prog)s {__version__}")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("access-status", help="查看本机无头派工权限，不访问项目队列")
    check = commands.add_parser("verify", help="回传 Mirage 本机一次性验证，不访问项目或执行任务")
    check.add_argument("code", metavar="CODE")
    check.add_argument("--agent", default="", help="可选的自报客户端标识（如 codex、claude）")
    conn = commands.add_parser(
        "connect", help="一键完成 Agent Dispatch 接入：对齐 CLI、安装宿主 Skill 并回传验证"
    )
    conn.add_argument(
        "--code", default=None, metavar="CODE", help="Mirage 生成的一次性 24 位验证码"
    )
    conn.add_argument("--agent", default="", help="可选的自报客户端标识（如 claude、codex）")
    conn.add_argument("--no-skills", action="store_true", help="跳过自动安装宿主 Skill")
    conn.add_argument(
        "--no-cli-link", action="store_true", help="跳过对齐 ~/.local/bin/agent-dispatch"
    )
    add_agent_commands(commands)
    add_tokens(commands)
    add_savings(commands)
    add_forecast_commands(commands)
    add_delivery_commands(commands)
    add_workflow_commands(commands)
    add_contract_tests(commands)
    add_cascade_commands(commands)
    add_profile_commands(commands)
    add_shared_pool_commands(commands)
    extend = commands.add_parser("extend-pool", help="预览原池累计次数追加，确认原上限后才可写入")
    extend.add_argument("pool")
    extend.add_argument("--by", type=int, required=True)
    extend.add_argument("--if-max", type=int)
    extend.add_argument("--execute", action="store_true")
    add_research_commands(commands)
    add_remedy_commands(commands)
    add_study_commands(commands)
    add_delegation_commands(commands)
    add_batch_commands(commands)
    add_batch_results(commands)
    add_operations(commands)
    add_patch_commands(commands)
    add_trial_commands(commands)
    add_probe_commands(commands)
    add_free_commands(commands)
    add_window_commands(commands)
    doctor = commands.add_parser("doctor", help="检查 PATH 和可选绑定，不运行 Agent，不连接服务")
    checks = doctor.add_mutually_exclusive_group()
    checks.add_argument(
        "--scan", action="store_true", help="仅扫描 Agent 配置元数据，显示继承与空状态选项"
    )
    checks.add_argument("--binding", type=Path, help="可信绑定，仅检查配置和环境就绪情况")
    setup = commands.add_parser("setup", help="为 CLI 预设选择空状态或继承用户指令、Skill 和会话")
    setup.add_argument("--binding", type=Path, required=True, help="已审查的 CLI 会话预设")
    setup.add_argument("--output", type=Path, help="另存为新绑定。省略时仅预览")
    setup.add_argument(
        "--mode",
        choices=tuple(MODES),
        help="非交互保存。inherit 会增加上下文占用，向上游发送个人内容并明文保存会话",
    )
    add_provider_commands(commands)
    add_pack_commands(commands)
    preview = commands.add_parser("plan", help="预览静态排序，不调用执行器")
    preview.add_argument("profile", type=Path, help="v1 JSON 路线清单")
    preview.add_argument("--capability", required=True)
    demo = commands.add_parser("demo", help="运行离线计数演示")
    demo.add_argument("--scenario", choices=("ok", "recover", "exhausted"), default="recover")
    demo.add_argument("--format", choices=("receipt", "ledger"), default="receipt")

    submit = commands.add_parser("submit", help="预检、保存任务书快照并幂等建单，默认仅限本地")
    submit.add_argument("--workspace", type=Path, help="使用 --brief 时必需的可信工作区根目录")
    source = submit.add_mutually_exclusive_group(required=True)
    source.add_argument("--brief", help="工作区内的相对文件路径")
    source.add_argument(
        "--stdin", action="store_true", help="从管道读取 UTF-8 任务书，禁止附带会话"
    )
    submit.add_argument(
        "--context", help="仅继承模式必填，工作区内完整会话文本相对路径，原文进入任务库"
    )
    submit.add_argument("--key", required=True, help="同一意图重试时复用，重复委托时更换")
    submit.add_argument("--profile", type=Path)
    submit.add_argument("--capability", default="count")
    submit.add_argument(
        "--retry-on-reject",
        action="store_true",
        help="声明外部任务可安全重放，空结果、摘要或验收条件不符时最多再执行一次",
    )
    criteria = submit.add_mutually_exclusive_group()
    criteria.add_argument("--expect-sha256", help="事先给出的准确交付物摘要")
    criteria.add_argument("--acceptance", type=Path, help="固定本地 JSON 验收条件，不发送给模型")
    submit.add_argument(
        "--repair-json",
        action="store_true",
        help="纯文本 API 任务按完整验收条件在本地尝试去除 JSON 围栏和尾逗号",
    )
    for command in (preview, submit):
        group = command.add_mutually_exclusive_group()
        group.add_argument("--local-only", action="store_true", help="仅允许本地程序")
        group.add_argument("--pool", help="只选择指定池")
        command.add_argument("--route", help="锁定路线 ID")

    run = commands.add_parser("run", help="显式认领一项待处理任务并等待其结果")
    run.add_argument("task_id")
    start = commands.add_parser("start", help="独立进程认领一项任务，认领后立即返回回执")
    start.add_argument("task_id")
    for command in (submit, run, start):
        command.add_argument("--binding", type=Path, help="外部路线需要的可信执行配置")

    server = commands.add_parser("mcp", help="启动可选的 stdio MCP 服务，默认只允许本地计数")
    server.add_argument("--profile", type=Path)
    server.add_argument(
        "--binding", type=Path, help="由操作者固定执行器，不接受来自任务的命令或地址"
    )
    server.add_argument("--capability", default="count")
    server.add_argument("--acceptance", type=Path, help="由操作者固定的 JSON 验收条件")
    server.add_argument("--workspace", type=Path, help="仅用于操作者固定的图片快照")
    for command in (submit, server):
        command.add_argument("--image", help="允许完整发送的 PNG 或 JPEG，工作区内相对路径")
        command.add_argument("--region", help="图片关注区域，仅作提示，仍发送整图")
    for command in (submit, run, start, server):
        command.add_argument("--registry", type=Path, help="使用已登记的本地资源库")
    for command in (submit, server):
        selection_options(command)
    server.add_argument("--pool", help="使用资源库时由操作者固定额度池")
    recent = commands.add_parser("list", help="最近任务")
    recent.add_argument("--limit", type=int, default=25)
    commands.add_parser("pools", help="本地额度池预留总数与占位")
    commands.add_parser("recover", help="隔离超期未回收的尝试，不重放")
    inspect = commands.add_parser("inspect", help="读取任务、尝试和验收记录")
    inspect.add_argument("task_id")
    inspect.add_argument("--show-artifact", action="store_true", help="显示候选或已验收正文")
    ledger = commands.add_parser("ledger", help="导出 UAEK 终态成本账本")
    ledger.add_argument("task_id")
    commands.add_parser(
        "receipt", help="紧凑任务回执，含预算阻塞、进展、验收和下一步"
    ).add_argument("task_id")
    wait = commands.add_parser("wait", help="合并等待任务事件，仅返回变更回执，不启动执行器")
    wait.add_argument("cursors", nargs="+", metavar="ID@REV")
    wait.add_argument("--timeout", type=float, default=15, help="最长等待秒数，0 至 30")
    cancel = commands.add_parser("cancel", help="取消排队或待复核任务，或请求停止运行中的任务")
    cancel.add_argument("task_id")
    review = commands.add_parser("review", help="按摘要核对并裁决待复核产物")
    review.add_argument("task_id")
    verdict = review.add_mutually_exclusive_group(required=True)
    verdict.add_argument("--accept", metavar="SHA256")
    verdict.add_argument("--reject", metavar="SHA256")
    resolve = commands.add_parser("resolve", help="已核对外部效果并确认执行结束后，关闭未知尝试")
    resolve.add_argument("task_id")
    resolve.add_argument("--confirmed-stopped", metavar="ATTEMPT_ID", required=True)
    return parser


def _submission_input(args: argparse.Namespace, inherit: bool) -> tuple[str, str | None]:
    if not inherit and args.context is not None:
        raise ValueError("context_not_allowed")
    if inherit and args.context is None:
        raise ValueError("context_required")
    if args.stdin:
        if args.workspace is not None or args.context is not None:
            raise ValueError("stdin_conflicting_input")
        if sys.stdin is None or sys.stdin.isatty():
            raise ValueError("stdin_pipe_required")
        return decode_brief(sys.stdin.buffer.read(MAX_BRIEF_BYTES + 1)), None
    if args.workspace is None:
        raise ValueError("workspace_required")
    text = read_brief(args.workspace, args.brief)
    context = read_context(args.workspace, args.context) if args.context is not None else None
    return text, context


def _verify_command(args: argparse.Namespace) -> tuple[object, bool]:
    from .verification import verify

    return verify(args.code, args.agent), True


def _connect_command(args: argparse.Namespace) -> tuple[object, bool]:
    from .connect import connect

    return (
        connect(
            code=args.code,
            agent=args.agent,
            install_skills=not args.no_skills,
            align_cli=not args.no_cli_link,
        ),
        True,
    )


def _access_status_command(args: argparse.Namespace) -> tuple[object, bool]:
    from .access import status

    return status(), True


def _tokens_command(args: argparse.Namespace) -> tuple[object, bool]:
    return token_command(args), True


def _savings_command(args: argparse.Namespace) -> tuple[object, bool]:
    return savings_command(args), True


def _extend_pool_command(args: argparse.Namespace) -> tuple[object, bool]:
    return Queue(args.db).extend_pool(
        args.pool, args.by, expected=args.if_max, execute=args.execute
    ), True


_SIMPLE_COMMANDS: dict[str, Callable[[argparse.Namespace], tuple[object, bool]]] = {
    "verify": _verify_command,
    "connect": _connect_command,
    "access-status": _access_status_command,
    "tokens": _tokens_command,
    "savings": _savings_command,
    "extend-pool": _extend_pool_command,
}


def _managed_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    handlers: tuple[Callable[[], tuple[object, bool] | None], ...] = (
        lambda: agent_command(args, _submission_input),
        lambda: cascade_command(args),
        lambda: contract_test_command(args),
        lambda: profile_command(args),
        lambda: shared_pool_command(args),
        lambda: research_command(args),
        lambda: remedy_command(args),
        lambda: study_command(args),
        lambda: delegation_command(args),
        lambda: batch_command(args),
        lambda: batch_results_command(args),
        lambda: forecast_command(args),
        lambda: delivery_command(args),
        lambda: workflow_command(args),
        lambda: free_command(args),
        lambda: probe_command(args),
        lambda: trial_command(args),
        lambda: patch_command(args),
        lambda: pack_command(args),
        lambda: window_command(args),
        lambda: provider_command(args),
        lambda: operation(args),
    )
    for handler in handlers:
        result = handler()
        if result is not None:
            return result
    return None


def _doctor_command(args: argparse.Namespace) -> tuple[object, bool]:
    known = ("claude", "codex", "hermes", "agy", "gemini", "opencode", "pi")
    matches = [name for name in known if shutil.which(name)]
    info: dict[str, object] = {
        "path_matches": matches,
        "live_probe": False,
    }
    if args.scan:
        info["agents"] = {name: choices(name) for name in matches}
    if args.binding:
        binding = read_binding(args.binding)
        info.update(route=binding.route, pool=binding.pool, model=binding.model)
        info.update(binding.session_info())
        try:
            binding.preflight()
        except ValueError as error:
            return {**info, "preflight": str(error)}, False
        info["preflight"] = "ready"
    return info, True


def _setup_command(args: argparse.Namespace) -> tuple[object, bool]:
    configured = configure(args.binding, args.output, args.mode)
    return configured, args.output is None or bool(configured["saved"])


def _plan_command(args: argparse.Namespace) -> tuple[object, bool]:
    result = plan(
        read_config(args.profile),
        args.capability,
        local_only=args.local_only,
        pool=args.pool,
        route_id=args.route,
    )
    return result, result["selected"] is not None


def _demo_command(args: argparse.Namespace) -> tuple[object, bool]:
    receipt = run_demo(args.scenario)
    body = (
        demo_ledger(receipt)
        if args.format == "ledger"
        else {"demo": True, "scenario": args.scenario, **asdict(receipt)}
    )
    return body, receipt.outcome == "accepted"


def _submit_command(args: argparse.Namespace) -> tuple[object, bool]:
    vision = read_vision(args.workspace, args.image, args.region)
    acceptance = read_contract(args.acceptance)
    policy = selection_for(args)
    if policy is not None:
        text, context = _submission_input(args, policy.scope == "inherit")
        queue = Queue(args.db)
        task = policy.submit(
            queue,
            key=args.key,
            text=text,
            context=context,
            retry_on_reject=args.retry_on_reject,
            repair_json=args.repair_json,
            expected_sha256=args.expect_sha256,
            acceptance=acceptance,
            vision=vision,
        )
        record = queue.inspect(task)
        if policy.scope == "inherit":
            record["warning"] = WARNING
        return record, True
    selected = read_binding(args.binding) if args.binding else None
    text, context = _submission_input(args, bool(selected and selected.inherits))
    job = prepare_text(
        text=text,
        context=context,
        key=args.key,
        profile=read_config(args.profile) if args.profile else LOCAL_PROFILE,
        capability=args.capability,
        route_id=args.route,
        pool=args.pool,
        expected_sha256=args.expect_sha256,
        acceptance=acceptance,
        vision=vision,
        retry_on_reject=args.retry_on_reject,
        repair_json=args.repair_json,
        binding=selected,
    )
    queue = Queue(args.db)
    snapshot = queue.inspect(queue.submit(job))
    if selected and selected.inherits:
        snapshot.update(selected.session_info())
    return snapshot, True


def _run_task(args: argparse.Namespace, queue: Queue, task: str) -> None:
    if args.registry:
        if args.binding:
            raise ValueError("conflicting_selection")
        registry = load_registry(args.registry)
        job = queue.get_job(task)
        ref = registry.entries.get(job.route)
        if not job.pool or not ref:
            raise ValueError("unregistered")
        saved = Selection(registry, job.pool, job.capability, ref.scope)
        run_job(queue, task, saved.binding_for(job))
    else:
        if queue.inspect(task).get("decision"):
            raise ValueError("registry_required")
        run_job(queue, task, read_binding(args.binding) if args.binding else None)


def _task_command(args: argparse.Namespace, queue: Queue, cmd: str) -> tuple[object, bool]:
    if cmd == "list":
        return {"tasks": queue.recent(args.limit)}, True
    if cmd == "pools":
        return {"pools": queue.pools()}, True
    if cmd == "recover":
        return {"uncertain": queue.recover()}, True
    if cmd == "wait":
        import asyncio

        from .waiting import parse_cursors, wait_for_changes

        return asyncio.run(wait_for_changes(queue, parse_cursors(args.cursors), args.timeout)), True
    task = args.task_id
    if cmd == "receipt":
        from .receipt import receipt as task_receipt

        return task_receipt(queue.inspect(task, with_gate=True)), True
    if cmd == "ledger":
        from .ledger import task_ledger

        return task_ledger(queue.inspect(task)), True
    if cmd == "start":
        from .background import start_task

        return start_task(queue, task, binding=args.binding, registry=args.registry), True
    if cmd == "run":
        _run_task(args, queue, task)
    elif cmd == "cancel":
        queue.cancel(task)
    elif cmd == "review":
        queue.review(
            task,
            args.accept if args.accept is not None else args.reject,
            accept=args.accept is not None,
        )
    elif cmd == "resolve":
        queue.resolve(task, args.confirmed_stopped)
    snapshot = queue.inspect(task, show_artifact=cmd == "inspect" and args.show_artifact)
    # A review candidate is intentionally distinct from an accepted result.
    return snapshot, cmd != "run" or snapshot["state"] == "accepted"


def _basic_command(args: argparse.Namespace, cmd: str) -> tuple[object, bool]:
    if cmd == "doctor":
        return _doctor_command(args)
    if cmd == "setup":
        return _setup_command(args)
    if cmd == "plan":
        return _plan_command(args)
    if cmd == "demo":
        return _demo_command(args)
    if cmd == "submit":
        return _submit_command(args)
    return _task_command(args, Queue(args.db), cmd)


def _dispatch(args: argparse.Namespace) -> tuple[object, bool]:
    cmd = args.command
    simple = _SIMPLE_COMMANDS.get(cmd)
    if simple is not None:
        return simple(args)
    managed = _managed_command(args)
    if managed is not None:
        return managed
    return _basic_command(args, cmd)


def configure_stdio() -> None:
    """Keep CLI output UTF-8 on hosts with a legacy code page."""
    for stream in (sys.stdout, sys.stderr):
        if isinstance(stream, io.TextIOWrapper) and stream.encoding != "utf-8":
            stream.reconfigure(encoding="utf-8")


def main(argv: list[str] | None = None) -> int:
    # Receipts include Chinese text even for ASCII-only tasks. Keep pipes UTF-8
    # on hosts with a legacy code page, without changing an embedding caller's IO.
    if argv is None:
        configure_stdio()
    args = _parser().parse_args(argv)
    if args.db is None:
        args.db = args.project / "jobs.sqlite3"
    if argv is None and args.command in ("pack", "providers", "report", "init-provider"):
        # Limit the process setting to operator CLI invocations. Ed25519 does
        # not use the optional legacy OpenSSL provider.
        os.environ.setdefault("CRYPTOGRAPHY_OPENSSL_NO_LEGACY", "1")
    authorized_env: list[str] = []
    try:
        if args.command not in ("connect", "verify", "access-status", "demo", "skill"):
            from .mirage_setup import authorize_project_env

            authorized_env = authorize_project_env(args.project)
        if args.command == "serve":
            agent_command(args, _submission_input)
            return 0
        if args.command == "mcp":
            from .bridge import serve

            policy = selection_for(args)
            if policy is None and args.pool is not None:
                raise ValueError("registry_required")
            serve(
                Queue(args.db),
                read_config(args.profile) if args.profile else LOCAL_PROFILE,
                args.capability,
                read_binding(args.binding) if args.binding else None,
                selection=policy,
                acceptance=read_contract(args.acceptance),
                vision=read_vision(args.workspace, args.image, args.region),
            )
            return 0
        result, success = _dispatch(args)
    except ValueError as error:
        print(json.dumps({"error": str(error)}, ensure_ascii=False), file=sys.stderr)
        return 2
    except (OSError, sqlite3.Error):
        print('{"error": "storage_unavailable"}', file=sys.stderr)
        return 2
    finally:
        if authorized_env:
            from .mirage_setup import clear_authorized_env

            clear_authorized_env(authorized_env)
    if args.command == "tokens" and not args.json:
        if not isinstance(result, dict):
            raise ValueError("invalid_result")
        print(render(result, args.by_model))
    elif args.command == "savings" and not args.json:
        if not isinstance(result, dict):
            raise ValueError("invalid_result")
        print(render_savings(result))
    elif args.command == "batch-results":
        sys.stdout.buffer.write(encode_json(result) + b"\n")
    else:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if success else 1
