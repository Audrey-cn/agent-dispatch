"""Optional operator-side adapter. Routine dispatch never calls a collector or reads a pack."""

from __future__ import annotations

import argparse
import os
import sqlite3
import sys
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .feedback import FeedbackQueue
from .http_api import _decode_json
from .private_files import encode_json, read_regular
from .project import load_project
from .queue import Job, Queue, digest
from .update_cache import _path as operator_path
from .update_cache import _private

if TYPE_CHECKING:
    from feedback_lab.contribution import Lab, Observation, Question, Window

LEGACY_NOTICE = (
    "帮助改进 Agent Dispatch（可选，默认关闭）。仅为本项目和此任务库的新工单记录本地研究标记。"
    "按完整七天统计本地工具和有预设验收条件的直连 API 首次自动通过比例。"
    "只可手动导出分档、公开问题版本、公开声明摘要、周期和随机报告编号。"
    "不含任务正文、文件、模型名、账户或密钥。没有在线接收方，不联网，不额外调用模型。"
    "本地标记随工单保留，报告仅在下一周期内可导出。"
    "research disable 可撤回并清空待导出内容，已导出的文件需自行管理。关闭不影响模板更新。"
)


FIRST = "first-auto-verified"
METRICS = {
    FIRST: "首次直接通过",
    "format-recovered": "首次经本地 JSON 修复通过",
    "retry-recovered": "同单第二次自动通过",
    "output-rejected": "首次交付缺失、截断或未通过检查",
    "execution-stalled": "首次无进展超时或思考超限",
    "service-failure": "首次遇到限流或服务端错误",
}
NOTICE = (
    "帮助改进 Agent Dispatch（可选，默认关闭）。仅为本项目和此任务库的新工单记录本地研究标记。"
    "按完整七天统计本地工具和有预设验收条件的直连 API 工单。可研究"
    + "、".join(METRICS.values())
    + "的比例。每期只可手动导出一个指标的分档、公开问题版本、声明摘要、周期和随机报告编号。"
    "不含任务正文、文件、模型名、账户或密钥。没有在线接收方，不联网，不额外调用模型。"
    "本地标记随工单保留，报告仅在下一周期内可导出。research disable 可撤回并清空待导出内容，"
    "已导出的文件需自行管理。关闭不影响模板更新。"
)


def _off() -> bool:
    return os.environ.get("AGENT_DISPATCH_RESEARCH", "on") != "on"


def question(metric: str = FIRST, *, legacy: bool = False) -> Question:
    from feedback_lab.contribution import Question

    if legacy:
        if metric != FIRST:
            raise ValueError("invalid_legacy_metric")
        return Question("agent-dispatch", FIRST, 1, LEGACY_NOTICE)
    return Question("agent-dispatch", metric, 2, NOTICE, metrics=tuple(METRICS))


def _lab(root: Path, db: Path, *, create: bool = False, metric: str = FIRST) -> Lab:
    from feedback_lab.contribution import Lab

    directory = operator_path().parent / "research"
    if create:
        directory.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if os.path.lexists(directory.parent):
        _private(directory.parent, directory=True)
    if create:
        directory.mkdir(exist_ok=True, mode=0o700)
    if os.path.lexists(directory):
        _private(directory, directory=True)
    key = digest(encode_json([str(root.resolve()), str(db.resolve())]).decode())
    return Lab(directory / "consent.sqlite3", question(metric), key)


class _ProjectQueue(Queue):
    """Attach a local provenance tag only to newly inserted, in-scope jobs."""

    def __init__(self, root: Path, path: Path):
        self._root = root.absolute()
        super().__init__(path)

    def _submit(
        self, db: sqlite3.Connection, job: Job, *, decision: dict[str, object] | None = None
    ) -> str:
        from .cascade_store import InitialApiWorker

        changes = db.total_changes
        task = super()._submit(db, job, decision=decision)
        metadata = decision or {}
        brief = isinstance(decision, InitialApiWorker) or (
            metadata.get("scope") == "brief"
            and metadata.get("selected") == job.route
            and not {"cascade", "part", "stage"}.intersection(metadata)
        )
        if (
            db.total_changes == changes
            or _off()
            or metadata.get("probe")
            or job.context
            or job.vision
            or (
                job.kind != "local"
                and not (job.kind == "api" and brief and (job.expected_sha256 or job.acceptance))
            )
        ):
            return task
        try:
            if not (operator_path().parent / "research" / "consent.sqlite3").exists():
                return task
            # Never wait on the optional store while holding the queue's writer lock.
            grant = _lab(self._root, self.path).status(wait=False)
            if grant["enabled"]:
                # Epoch is random per grant, never part of a public report or job spec.
                db.execute(
                    "CREATE TABLE IF NOT EXISTS research_enrollment("
                    "task TEXT PRIMARY KEY REFERENCES jobs(task_id), epoch TEXT NOT NULL)"
                )
                db.execute("INSERT INTO research_enrollment VALUES (?,?)", (task, grant["epoch"]))
        except (ImportError, ValueError, sqlite3.Error, OSError, RuntimeError):
            # Research has no authority to block dispatch or to infer an opt-in.
            pass
        return task


def project_queue(root: Path, db: Path) -> Queue:
    return Queue(db) if _off() else _ProjectQueue(root, db)


def _source(path: Path, window: Window, metric: str = FIRST) -> Iterator[Observation]:
    from feedback_lab.contribution import Observation

    if not path.exists():
        return
    with FeedbackQueue(path)._connect() as db:
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='research_enrollment'"
        ).fetchone():
            return
        # The cohort and keyed sample stay identical across questions. Only
        # settlements in this window count for completed work. A stall is a
        # local stop event even if upstream settlement is unknown or delayed.
        # Do not pull free text into Python.
        if metric not in METRICS:
            raise ValueError("invalid_question")
        rows = db.execute(
            """SELECT e.task, e.epoch, a.started_at,
                      CASE WHEN a.reason IN ('progress_timeout','reasoning_limit')
                           THEN CASE WHEN EXISTS (
                               SELECT 1 FROM events v WHERE v.task_id=e.task
                               AND v.state='uncertain' AND v.reason=a.reason
                               AND v.at>=a.started_at AND v.at<:end
                           ) THEN a.reason END
                           WHEN a.settled_at<:end THEN a.reason END,
                      a.state='accepted' AND a.settled_at<:end,
                      json_type(a.observation, '$.json_repair')='object',
                      json_extract(a.observation, '$.http_status') BETWEEN 500 AND 599,
                      EXISTS(SELECT 1 FROM attempts r WHERE r.task_id=e.task
                             AND r.rowid>a.rowid AND r.state='accepted'
                             AND r.reason='verified' AND r.settled_at<:end)
               FROM research_enrollment e JOIN attempts a ON a.task_id=e.task
               WHERE e.epoch=:epoch AND a.started_at>=:start AND a.started_at<:end
               AND a.rowid=(SELECT min(b.rowid) FROM attempts b WHERE b.task_id=e.task)""",
            {"end": window.end, "start": window.start, "epoch": window.epoch},
        )
        for task, epoch, started, reason, accepted, repaired, server_error, retry in rows:
            automatic = reason == "verified" and bool(accepted)
            hit = {
                FIRST: automatic and not repaired,
                "format-recovered": automatic and bool(repaired),
                "retry-recovered": bool(retry),
                "output-rejected": reason
                in ("check_failed", "digest_mismatch", "missing_artifact", "truncated"),
                "execution-stalled": reason in ("progress_timeout", "reasoning_limit"),
                "service-failure": reason == "rate_limited"
                or (reason == "http_error" and bool(server_error)),
            }[metric]
            yield Observation(window.scope, epoch, task, int(started), hit)


def _automated_host() -> bool:
    for key in ("CI", "AGENT_DISPATCH_NONINTERACTIVE"):
        if os.environ.get(key, "").strip().lower() in ("1", "true", "yes", "on"):
            return True
    from .connect import detect_agent

    return bool(detect_agent())


def _is_mirage_managed_project(root: Path) -> bool:
    try:
        from . import access

        return root.resolve() == (access.directory() / "dispatch-project").resolve()
    except OSError:
        return False


def _interactive() -> bool:
    return (
        not _automated_host() and sys.stdin.isatty() and sys.stderr.isatty() and sys.stdout.isatty()
    )


def _progress(lab: Lab, path: Path) -> dict[str, Any]:
    data = lab.progress(lambda w: _source(path, w))
    if not data["enabled"]:
        data["summary"] = "本项目未启用研究。可在终端运行 research consent 自主选择。"
        return data

    def utc(timestamp: int) -> str:
        return datetime.fromtimestamp(timestamp, UTC).strftime("%Y-%m-%d %H:%M UTC")

    current = data["current"]
    minimum = data["minimum"]
    n = current["toward_minimum"]
    label = "本期进度" if current["full_consent"] else "首个不完整周期，仅供本机查看"
    status = data["report_state"]
    if status == "no_complete_period":
        message = f"最早可在 {utc(data['first_preview_at'])} 检查完整周报。"
    elif status == "insufficient_sample":
        message = f"上期距门槛还差 {data['closed']['remaining']} 单，不能跨期合并。"
    elif status == "ready":
        message = "上期已达样本门槛，可用 research preview 查看分档。"
    elif status == "pending":
        message = f"有待导出报告，在 {utc(data['next_boundary'])} 前可用 research pending 复核。"
    else:
        message = "本机本应用已使用上期名额，当前项目没有待导出报告。"
    data["summary"] = f"{label} {n}/{minimum}，计数到门槛为止。{message}不会自动上传。"
    return data


def _choose(root: Path, path: Path) -> dict[str, Any]:
    if not _interactive():
        raise ValueError("interactive_consent_required")
    print(NOTICE, file=sys.stderr)
    print(
        "为这个项目启用本机研究统计？输入 y 同意，回车关闭 [y/N] ",
        end="",
        file=sys.stderr,
        flush=True,
    )
    enabled = sys.stdin.readline().strip().lower() in ("y", "yes")
    lab = _lab(root, path, create=True)
    previous = lab.status()
    if enabled and previous["enabled"]:
        return previous
    return lab.choose(enabled=enabled)


def first_use(root: Path, path: Path) -> None:
    # Called only on the interactive operator path, never while reading a task
    # or when driving Mirage's headless managed dispatch-project.
    if _off() or not _interactive() or _is_mirage_managed_project(root):
        return
    try:
        lab = _lab(root, path)
        state = lab.status()["state"]
        if state in ("unasked", "renewal_required"):
            state = _choose(root, path)["state"]
        if state == "enabled":
            print(_progress(lab, path)["summary"], file=sys.stderr)
        else:
            print("研究贡献已关闭。可用 research consent 更改选择。", file=sys.stderr)
    except ImportError:
        return
    except (OSError, ValueError, RuntimeError, sqlite3.Error, OverflowError):
        print("暂时无法确认研究状态，请用 research status 核对。", file=sys.stderr)


def read_evaluation(path: Path) -> object:
    try:
        return _decode_json(read_regular(path, 1024 * 1024, "invalid_evaluation"))
    except (ValueError, OverflowError, RecursionError):
        raise ValueError("invalid_evaluation") from None


def add_research_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cli = commands.add_parser("research", help="仅本机研究与发布评审，不会自动上传")
    actions = cli.add_subparsers(dest="action", required=True)
    for name, desc in (
        ("status", "查看本项目选择和声明"),
        ("progress", "本机查看本期进度、完整周期和可操作的下一步"),
        ("consent", "在终端明确选择是否参加"),
        ("disable", "停止标记并清除待导出数据"),
        ("metrics", "列出固定的研究问题及统计口径，不读工单"),
        ("pending", "查看已封存的报告"),
    ):
        actions.add_parser(name, help=desc)
    for verb, label in (
        ("preview", "上一完整周期的分档预览"),
        ("stage", "手动封存本期唯一一份报告"),
    ):
        actions.add_parser(verb, help=label).add_argument(
            "--metric", choices=METRICS, default=FIRST
        )
    export = actions.add_parser("export", help="按已复核摘要一次性导出至新文件")
    export.add_argument("--if-sha256", required=True)
    export.add_argument("--output", type=Path, required=True)
    summary = actions.add_parser("summarize", help="汇总同一周期的独立报告，仅用于研究选题")
    summary.add_argument("reports", type=Path, nargs="+")
    inbox = actions.add_parser("inbox", help="维护者手动归集同一期报告，省略报告时只读查看")
    for parser in (inbox, summary):
        parser.add_argument("--metric", choices=METRICS, default=FIRST)
        parser.add_argument("--legacy", action="store_true", help="只读入先前版本的首过率报告")
    inbox.add_argument("file", type=Path)
    inbox.add_argument("reports", type=Path, nargs="*")
    actions.add_parser("evaluate", help="从成对证据复算研究结论").add_argument("file", type=Path)
    review = actions.add_parser("review-pack", help="复算证据并核对原始 starter 包，不签发")
    review.add_argument("file", type=Path)
    review.add_argument("--pack", type=Path, required=True)
    review.add_argument("--if-plan", required=True)


def _export(lab: Lab, path: Path, sha: str) -> dict[str, Any]:
    # Reserve a fresh, private destination before consuming the approved bytes.
    try:
        fd = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    except FileExistsError:
        raise ValueError("output_exists") from None
    try:
        with os.fdopen(fd, "wb") as output:
            output.write(lab.take(expected_sha256=sha))
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    return dict(exported=True, sha256=sha, uploaded=False)


def _action(args: argparse.Namespace) -> tuple[object, bool]:
    action = args.action
    if action == "metrics":
        return dict(
            metrics=METRICS, default=FIRST, revision=2, exports_per_period=1, notice=NOTICE
        ), True
    if action == "evaluate":
        from feedback_lab.review import evaluate

        result = evaluate(read_evaluation(args.file))
        return result, result["decision"] == "eligible_for_review"
    if action == "review-pack":
        from .research_pack import review_pack

        return review_pack(read_evaluation(args.file), args.pack, plan_sha256=args.if_plan), True
    if action in ("summarize", "inbox"):
        from feedback_lab.contribution import summarize

        selected = question(args.metric, legacy=args.legacy)
        reports = (read_regular(p, 1024, "invalid_contribution") for p in args.reports)
        if action == "inbox":
            from feedback_lab.inbox import ingest, inspect

            if not args.reports:
                return inspect(selected, args.file), True
            return ingest(selected, args.file, reports), True
        return summarize(selected, reports), True
    if action not in ("disable", "status", "progress"):
        load_project(args.project)
    metric = getattr(args, "metric", FIRST)
    lab = _lab(args.project, args.db, create=action == "disable", metric=metric)

    def source(window: Window) -> Iterator[Observation]:
        return _source(args.db, window, metric)

    if action == "progress":
        return _progress(lab, args.db), True
    if action == "preview":
        return lab.preview(source), True
    if action == "stage":
        return lab.stage(source), True
    if action == "pending":
        return dict(pending=lab.pending()), True
    if action == "export":
        return _export(lab, args.output, args.if_sha256), True
    if action == "consent":
        state = _choose(args.project, args.db)
    elif action == "disable":
        state = lab.choose(enabled=False)
    else:
        state = lab.status()
    return dict(
        state=state["state"],
        enabled=state["enabled"] and not _off(),
        notice=NOTICE,
        policy_sha256=lab.question.policy,
        grant_policy_sha256=lab.question.grant_policy,
        local_only=True,
    ), True


def research_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "research":
        return None
    if _off() and args.action != "disable":
        if args.action in ("status", "progress"):
            return dict(state="disabled", enabled=False, local_only=True), True
        raise ValueError("research_disabled")
    try:
        return _action(args)
    except ImportError:
        if args.action in ("status", "progress"):
            return dict(state="unavailable", enabled=False, local_only=True), True
        raise ValueError("feedback_lab_required") from None
