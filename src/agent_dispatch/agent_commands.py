"""An operator-configured dispatch front end, using the same queue as the low-level CLI."""

import argparse
import json
import re
import sys
import unicodedata
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4

from .acceptance import read_contract
from .background import start_authorized
from .briefing import brief as dispatch_brief
from .inheritance import WARNING
from .local_tools import LOCAL_TYPES
from .project import Project, initialize_project, load_project
from .project_wizard import next_steps
from .queue import TRANSIENT_GATES, Pool, Queue
from .receipt import receipt
from .research import first_use, project_queue
from .selection import history_reader
from .task_grade import restricted_text
from .vision import read_vision
from .worker import LOCAL_PROFILE, prepare_text, run_job


def add_agent_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    commands.add_parser("skill", help="导出精简宿主 Skill 到新目录").add_argument(
        "--output", required=True, type=Path
    )
    init = commands.add_parser("init", help="初始化本地 Agent，--wizard 引导添加常用服务")
    init.add_argument(
        "--wizard", action="store_true", help="选择本地、供应商或已安装的受管客户端，不试跑模型"
    )
    init.add_argument("--add", action="store_true", help="保留已授权的池，追加其他资源或调整映射")
    init.add_argument(
        "--registry", type=Path, default=[], action="append", help="合并已审核的登记库，可重复"
    )
    mode = init.add_mutually_exclusive_group()
    mode.add_argument("--provider")
    mode.add_argument("--client", choices=["codex", "claude"])
    mode.add_argument("--endpoint", help="自定义兼容 Chat Completions 完整地址")
    init.add_argument("--model", action="append", default=[])
    init.add_argument(
        "--type", dest="types", action="append", default=[], help="允许的外部能力，可重复"
    )
    init.add_argument("--pool")
    init.add_argument("--key-env")
    init.add_argument("--workspace-id")
    init.add_argument("--base-url", help="仅供受管 CLI")
    init.add_argument("--mode", choices=["empty", "inherit"], help=WARNING)
    init.add_argument(
        "--metered-cli",
        action="store_true",
        help="仅在受管空状态 Claude Code 中启用可核对的单轮计量",
    )
    init.add_argument("--prefix")
    init.add_argument("--timeout", type=int, default=60)
    init.add_argument("--max-attempts", type=int, default=5)
    init.add_argument("--max-parallel", type=int, default=1)
    init.add_argument(
        "--max-tokens", type=int, help="仅 API 或 --metered-cli 可限制输出；省略时为 4096"
    )
    init.add_argument("--progress-timeout", type=float)
    init.add_argument("--reasoning-limit", type=int)
    init.add_argument(
        "--map", dest="maps", action="append", default=[], metavar="TYPE=POOL[:SCOPE[:ROUTE]]"
    )
    init.add_argument(
        "--revoke", action="append", default=[], metavar="TYPE", help="撤销该类型的项目授权"
    )
    init.add_argument("--adaptive", action=argparse.BooleanOptionalAction, default=None)
    commands.add_parser("status", help="查看已配置能力、当前可选路线和未结任务，不联网")
    ask = commands.add_parser("ask", help="从管道或工作区读取任务，按预先授权的类型派工")
    types = ask.add_mutually_exclusive_group()
    types.add_argument("--type", dest="kind")
    types.add_argument(
        "--auto",
        action="store_true",
        help="按首行明确请求择型，全文含保密或本地限定提示时拒绝自动派工",
    )
    ask.add_argument("--key", help="同一意图重复提交须复用，省略会生成新键")
    ask.add_argument("--optimize", type=Path, help="使用固定策略比较独做和可验收的派工组合")
    ask.add_argument("--if-plan", help="优化模式只接受和预览相同的计划")
    ask.add_argument("--route", help="在当前任务类型的授权范围内锁定路线")
    ask.add_argument("--workspace", type=Path)
    ask.add_argument("--brief")
    ask.add_argument("--context")
    ask.add_argument("--image")
    ask.add_argument("--region")
    check = ask.add_mutually_exclusive_group()
    check.add_argument("--acceptance", type=Path)
    check.add_argument("--expect-sha256")
    ask.add_argument("--retry-on-reject", action="store_true")
    ask.add_argument(
        "--repair-json",
        action="store_true",
        help="纯文本 API 任务按完整验收条件在本地尝试去除 JSON 围栏和尾逗号",
    )
    actions = ask.add_mutually_exclusive_group()
    actions.add_argument("--preview", action="store_true", help="只检查路线和预算，不建单")
    actions.add_argument("--submit-only", action="store_true", help="只建单，使用 resume 执行")
    actions.add_argument("--background", action="store_true")
    resume = commands.add_parser("resume", help="核对原授权并运行待执行工单，其他状态仅回收")
    resume.add_argument("task_id")
    resume.add_argument("--background", action="store_true")
    for name, desc in (
        ("serve", "按当前项目授权启动多任务类型 MCP"),
        ("mcp-config", "生成 MCP 宿主配置片段，不写入宿主"),
    ):
        server = commands.add_parser(name, help=desc)
        server.add_argument("--batch", type=Path, help="仅开放操作者事先核准的一份只读批次")
        server.add_argument(
            "--optimize", type=Path, help="只提供指定类型的自动委派预览与按摘要执行"
        )
        server.add_argument("--workflow", type=Path, help="仅开放一份已批准的只读工程工作流")
        server.add_argument("--cascade", type=Path, help="仅开放已核准的一份多模型接管计划")
        server.add_argument("--if-plan", help="指定批次、工作流或接管计划的已审核预览摘要")
        server.add_argument(
            "--type", dest="types", action="append", default=[], help="限定提供的任务类型，可重复"
        )


_INTENTS = {
    "summarize": r"总结|摘要|概括|归纳|\b(?:summari[sz]e|summary)\b",
    "extract": r"提取|抽取|\bextract\b",
    "translate": r"翻译|译成|\btranslate\b",
    "review": r"审查|审阅|评审|\breview\b",
    "patch": r"生成补丁|修复代码|\bpatch\b",
    "draft": r"起草|草拟|\bdraft\b",
}


# --auto accepts a direct request only. Material can veto automatic dispatch,
# never select a route. This heuristic does not grant permission to share data.
_POLITE = re.compile(r"^(?:(?:请|麻烦)你?\s*)?(?:帮我|为我|please\b)?\s*")


def classify(text: str, project: Project) -> str:
    normalized = unicodedata.normalize("NFKC", text).casefold().strip()
    head = _POLITE.sub("", normalized.splitlines()[0] if normalized else "", count=1)
    matches = [k for k, p in _INTENTS.items() if re.search(p, head)]
    if (
        len(matches) != 1
        or not re.match(_INTENTS[matches[0]], head)
        or len(head) > 512
        or "?" in head
        or restricted_text(text)
    ):
        raise ValueError("task_type_required")
    kind = matches[0]
    policy = project.policy(kind)
    if not policy or policy.scope != "brief":
        raise ValueError("explicit_type_required")
    return kind


def preview(
    project: Project,
    queue: Queue,
    kind: str,
    route: str | None = None,
    *,
    history: Callable[[], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    policy = project.policy(kind, route)
    if not policy:
        try:
            queue.require_executor_access("local")
        except ValueError as exc:
            return dict(
                preview=True,
                type=kind,
                scope="local",
                kind="local",
                selected=None,
                pool=None,
                model=None,
                excluded=[dict(id="local-" + kind, reason=str(exc))],
            )
        return dict(
            preview=True,
            type=kind,
            scope="local",
            kind="local",
            selected="local-" + kind,
            dispatch_notice=dispatch_brief(kind, "local", "local-" + kind, None, None),
            pool=None,
            model=None,
        )
    info, b = policy.choose(queue, history=history)
    return dict(
        preview=True,
        type=kind,
        scope=policy.scope,
        pool=policy.pool,
        selected=info["selected"],
        kind=b.kind if b else None,
        model=b.model if b else None,
        max_seconds_per_attempt=b.timeout if b else None,
        **(
            {
                "dispatch_notice": dispatch_brief(
                    kind, b.kind, b.route, b.model, policy.pool, info["dispatch_timing"]
                )
            }
            if b
            else {}
        ),
        adaptive=policy.adaptive,
        excluded=[r for r in info["excluded"] if r["reason"] not in ("unsupported", "other_pool")],
        **({"warning": WARNING} if policy.scope == "inherit" else {}),
    )


def status(project: Project, queue: Queue) -> dict[str, Any]:
    # Only the historical summary is shared. Every route rechecks live gates.
    history = history_reader(queue)
    types = {
        cap: preview(project, queue, cap, history=history)
        for cap in (*LOCAL_TYPES, *project.grants)
    }
    with queue.read() as db:
        open_tasks = {
            row[0]: row[1]
            for row in db.execute(
                "SELECT state,count(*) FROM jobs WHERE state NOT IN ('failed','accepted','cancelled') GROUP BY state"
            )
        }
        verified = {
            (row[0], row[1])
            for row in db.execute(
                """
                SELECT DISTINCT json_extract(j.spec,'$.capability'),
                                json_extract(j.spec,'$.binding_hash')
                FROM jobs j
                WHERE j.state='accepted' AND coalesce(json_extract(j.decision,'$.probe'),0)=0
                  AND NOT EXISTS (
                      SELECT 1 FROM attempts a
                      WHERE a.task_id=j.task_id
                        AND json_extract(a.observation,'$.model') IS NOT NULL
                        AND json_extract(a.observation,'$.model') IS NOT json_extract(j.spec,'$.requested_model')
                  )
                """
            )
        }
    reg = project.registry
    for info in types.values():
        if info["kind"] != "local":
            info["previously_accepted"] = bool(
                info["selected"]
                and reg
                and (info["type"], reg.entries[info["selected"]].fingerprint) in verified
            )
    return dict(
        schema="agent-dispatch.status/v1",
        live_probe=False,
        types=types,
        ready=sum(bool(i["selected"]) for i in types.values()),
        open_tasks=open_tasks,
        registry=str(reg.path) if reg else None,
        resources=list(reg.entries) if reg else [],
    )


def _response(
    queue: Queue, task: str, *, deliver: bool = True, limits: Pool | None = None
) -> tuple[dict[str, Any], bool]:
    record = queue.inspect(task, show_artifact=deliver, with_gate=True, initial_limits=limits)
    result = receipt(record)
    if deliver and record["state"] == "accepted":
        result["artifact"] = record["artifact"]
    return result, record["state"] == "accepted"


def _run(
    project: Project, queue: Queue, task: str, background: bool
) -> tuple[dict[str, Any], bool]:
    job = queue.get_job(task)
    if job.origin != "cli":
        raise ValueError("outside_project")
    policy = project.policy(job.capability)
    if policy:
        policy.authorized(job)
    limits = policy.registry.entries[job.route].limits if policy else None
    pending = queue.inspect(task, with_gate=True, initial_limits=limits)
    if pending.get("decision", {}).get("probe"):
        raise ValueError("outside_project")
    if (policy is None) != (job.kind == "local") or (policy and "decision" not in pending):
        raise ValueError("outside_project")
    project.require_current()
    if pending["state"] != "pending" or "blocked_by" in pending:
        return _response(queue, task, limits=limits)
    binding = policy.registry.resolve(job.route) if policy else None
    if binding:
        notice = {
            "task_id": task,
            "executor": binding.kind,
            "model": binding.model,
            "pool": job.pool,
            "type": job.capability,
            "timeout_seconds": binding.timeout,
            "max_retries": int(job.retry_on_reject),
        }
        if binding.inherits:
            notice["warning"] = WARNING
        print(json.dumps(notice, ensure_ascii=False), file=sys.stderr, flush=True)
    try:
        if background:
            return start_authorized(queue, task, None, policy), True
        run_job(queue, task, binding)
    except ValueError as exc:
        # Another host may claim the last slot or this exact job after preflight.
        if str(exc) not in TRANSIENT_GATES and str(exc) != "not_pending":
            raise
    return _response(queue, task, limits=limits)


def _skill_command(args: argparse.Namespace) -> tuple[object, bool]:
    import shutil

    source = Path(__file__).parent / "skills" / "agent-dispatch"
    try:
        shutil.copytree(source, args.output)
    except FileExistsError:
        raise ValueError("output_exists") from None
    return {"saved": True, "name": "agent-dispatch"}, True


def _init_command(args: argparse.Namespace) -> tuple[object, bool]:
    initialized = initialize_project(args)
    first_use(args.project, args.db)
    next_steps(args, initialized)
    return initialized, True


def _workflow_pin(
    args: argparse.Namespace, project: Project, allowed: tuple[str, ...]
) -> tuple[Any, list[str]]:
    from .workflow_bridge import pinned_workflow

    flags: list[str] = []
    if any(v is not None for v in (args.optimize, args.cascade, args.batch)):
        raise ValueError("conflicting_plans")
    if not args.if_plan:
        raise ValueError("workflow_plan_required")
    path = args.workflow.absolute()
    pin = pinned_workflow(
        project, project_queue(project.root, args.db), allowed, path, args.if_plan
    )
    flags.extend(("--workflow", str(path), "--if-plan", args.if_plan))
    return pin, flags


def _optimize_serve(
    args: argparse.Namespace, project: Project
) -> tuple[None, list[str] | None, bool]:
    from .optimized_bridge import optimized_types, serve_optimized
    from .optimizer import load_policy

    if args.batch is not None or args.cascade is not None or args.if_plan is not None:
        raise ValueError("conflicting_plans")
    allowed = optimized_types(project, args.types)
    strategy = load_policy(args.optimize)
    if (
        strategy["effect"] != "read_only"
        or not strategy["allow_external"]
        or strategy.get("allow_managed_cli")
    ):
        raise ValueError("optimized_api_required")
    if args.command == "serve":
        serve_optimized(
            project,
            project_queue(project.root, args.db),
            allowed,
            strategy,
            policy_path=args.optimize.absolute(),
        )
        return None, None, True
    return None, ["--optimize", str(args.optimize.absolute())], False


def _cascade_pin(
    args: argparse.Namespace, project: Project, allowed: tuple[str, ...]
) -> tuple[Any, list[str]]:
    from .project_bridge import pinned_cascade

    if args.batch is not None:
        raise ValueError("conflicting_plans")
    if not args.if_plan:
        raise ValueError("cascade_plan_required")
    path = args.cascade.absolute()
    pin = pinned_cascade(project, project_queue(project.root, args.db), allowed, path, args.if_plan)
    return pin, ["--cascade", str(path), "--if-plan", args.if_plan]


def _batch_pin(
    args: argparse.Namespace, project: Project, allowed: tuple[str, ...]
) -> tuple[Any, list[str]]:
    from .project_bridge import pinned_batch

    if args.batch is None or not args.if_plan:
        raise ValueError("batch_plan_required")
    pin = pinned_batch(
        project, project_queue(project.root, args.db), allowed, args.batch.absolute(), args.if_plan
    )
    return pin, ["--batch", str(args.batch.absolute()), "--if-plan", args.if_plan]


def _serve_plans(
    args: argparse.Namespace, project: Project, allowed: tuple[str, ...], flags: list[str]
) -> tuple[Any, bool]:
    if args.workflow is not None:
        pin, extra = _workflow_pin(args, project, allowed)
        flags.extend(extra)
        return pin, False
    if args.optimize is not None:
        pin, opt_flags, handled = _optimize_serve(args, project)
        if opt_flags:
            flags.extend(opt_flags)
        return pin, handled
    if args.cascade is not None:
        pin, extra = _cascade_pin(args, project, allowed)
        flags.extend(extra)
        return pin, False
    if args.batch is not None or args.if_plan is not None:
        pin, extra = _batch_pin(args, project, allowed)
        flags.extend(extra)
        return pin, False
    return None, False


def _serve_command(args: argparse.Namespace, project: Project) -> tuple[object, bool] | None:
    from .project_bridge import exposed, serve_project

    allowed = exposed(project, args.types)
    flags = [v for c in args.types for v in ("--type", c)]
    pin, handled = _serve_plans(args, project, allowed, flags)
    if handled:
        return None
    if args.command == "serve":
        queue = pin.q if pin else project_queue(project.root, args.db)
        serve_project(project, queue, allowed, pin)
        return None
    return {
        "mcpServers": {
            "agent-dispatch": {
                "command": sys.executable,
                "args": [
                    "-I",
                    "-B",
                    "-m",
                    "agent_dispatch",
                    "--project",
                    str(project.root),
                    "--db",
                    str(args.db.absolute()),
                    "serve",
                    *flags,
                ],
            }
        }
    }, True


def _ask_optimize(
    args: argparse.Namespace,
    project: Project,
    queue: Queue,
    read_input: Callable[[argparse.Namespace, bool], tuple[str, str | None]],
) -> tuple[object, bool]:
    from .optimizer import load_policy, optimize

    if args.repair_json:
        raise ValueError("invalid_json_repair_policy")
    if args.context or args.image or args.region or args.submit_only or args.background:
        raise ValueError("invalid_optimized_action")
    if not args.key:
        raise ValueError("optimization_key_required")
    args.stdin = args.brief is None
    text, _ = read_input(args, False)
    kind = args.kind
    if args.auto:
        try:
            kind = classify(text, project)
        except ValueError:
            if args.if_plan is not None:
                raise ValueError("stale_optimized_plan") from None
            return dict(state="retain_main", delegate=False, reason="explicit_type_required"), True
    if not kind:
        raise ValueError("task_type_required")
    result = optimize(
        project,
        queue,
        load_policy(args.optimize),
        key=args.key,
        kind=kind,
        text=text,
        contract=read_contract(args.acceptance),
        expected_sha256=args.expect_sha256,
        retry=args.retry_on_reject,
        route=args.route,
        preview=args.preview,
        approved=args.if_plan,
    )
    return result, args.preview or result["state"] in ("accepted", "retain_main")


def _ask_preview(
    args: argparse.Namespace,
    project: Project,
    queue: Queue,
    policy: Any,
    kind: str,
    text: str,
    context: str | None,
    vision: object,
    job_args: dict[str, Any],
) -> tuple[object, bool]:
    info = preview(project, queue, kind, args.route)
    if args.repair_json:
        info["repair_json"] = True
    if info["selected"]:
        prepare_text(
            profile=policy.registry.profile if policy else LOCAL_PROFILE,
            capability=kind,
            pool=policy.pool if policy else None,
            route_id=info["selected"],
            binding=policy.registry.resolve(info["selected"]) if policy else None,
            **job_args,
        )
    info.update(
        input_bytes=len(text.encode()),
        context_bytes=len(context.encode()) if context else 0,
        max_retries=int(args.retry_on_reject),
        image=vision is not None,
    )
    return info, info["selected"] is not None


def _ask_command(
    args: argparse.Namespace,
    project: Project,
    queue: Queue,
    read_input: Callable[[argparse.Namespace, bool], tuple[str, str | None]],
) -> tuple[object, bool]:
    if args.optimize is not None:
        return _ask_optimize(args, project, queue, read_input)
    if args.if_plan is not None:
        raise ValueError("optimization_policy_required")
    kind = args.kind or ("vision" if args.image else None)
    args.stdin = args.brief is None
    if args.auto:
        if args.image or args.region or args.context:
            raise ValueError("explicit_type_required")
        text, context = read_input(args, False)
        kind = classify(text, project)
    elif not kind:
        raise ValueError("task_type_required")
    policy = project.policy(kind, args.route)
    if not args.auto:
        text, context = read_input(args, bool(policy and policy.scope == "inherit"))
    vision = read_vision(args.workspace, args.image, args.region)
    if (kind == "vision") != (vision is not None):
        raise ValueError("invalid_vision_policy")
    criteria = read_contract(args.acceptance)
    key = uuid4().hex if args.key is None else args.key
    job_args = dict(
        key=key,
        text=text,
        context=context,
        vision=vision,
        acceptance=criteria,
        retry_on_reject=args.retry_on_reject,
        repair_json=args.repair_json,
        expected_sha256=args.expect_sha256,
    )
    if args.preview:
        return _ask_preview(args, project, queue, policy, kind, text, context, vision, job_args)
    project.require_current()
    if policy:
        task = policy.submit(queue, **job_args)
    else:
        task = queue.submit(prepare_text(profile=LOCAL_PROFILE, capability=kind, **job_args))
    if args.submit_only:
        return _response(queue, task, deliver=False)[0], True
    return _run(project, queue, task, args.background)


def agent_command(
    args: argparse.Namespace,
    read_input: Callable[[argparse.Namespace, bool], tuple[str, str | None]],
) -> tuple[object, bool] | None:
    if args.command == "skill":
        return _skill_command(args)
    if args.command == "init":
        return _init_command(args)
    if args.command not in ("status", "ask", "resume", "mcp-config", "serve"):
        return None
    project = load_project(args.project)
    if args.command in ("serve", "mcp-config"):
        return _serve_command(args, project)
    queue = project_queue(project.root, args.db)
    if args.command == "status":
        first_use(project.root, args.db)
        return status(project, queue), True
    if args.command == "resume":
        return _run(project, queue, args.task_id, args.background)
    return _ask_command(args, project, queue, read_input)
