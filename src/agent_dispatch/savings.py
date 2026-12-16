"""Account for activity in one queue or compare an explicitly matched cohort."""

import argparse
import sqlite3
from collections import Counter
from collections.abc import Iterator
from pathlib import Path
from typing import Any

from . import delivery, queue_views, tokens
from .feedback import FeedbackQueue
from .queue import schema_features

Json = dict[str, Any]
SCHEMA = "agent-dispatch.savings/v1"


def add_savings(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("savings", help="只读查看交付、恢复和实际用量，用三组清单核算节省")
    mode = cmd.add_mutually_exclusive_group()
    mode.add_argument("--days", type=int, help="含今天在内的本机自然日，默认 7 天")
    mode.add_argument("--manifest", type=Path, help="按 delivery 同题清单独立核算，不按日期筛选")
    cmd.add_argument(
        "--queue", action="append", default=[], metavar="NAME=DB", help="清单中的任务库，可重复"
    )
    cmd.add_argument("--json", action="store_true", help="输出汇总 JSON，不含任务和模型标识")


def _activity(path: Path, days: int) -> Json:
    period, bounds = tokens._window(days)
    # The last attempt in rowid order determines the current outcome for a
    # part. The same part may use three jobs, with separate model charges.
    latest: dict[tuple[str | None, str], tuple[str, str, str, str | None, str]] = {}
    reasons: Counter[str] = Counter()

    def observe(rows: sqlite3.Cursor) -> Iterator[sqlite3.Row]:
        for row in rows:
            if row["stage"] != "probe":
                key = (row["plan_sha"], row["part"] or row["task_id"])
                outcome = row["job_state"]
                # A cancelled pending retry leaves the first attempt failed.
                # A later success cannot promote a different in-window attempt.
                if outcome != row["state"] and outcome != "cancelled":
                    outcome = "unsettled"
                latest[key] = (
                    outcome,
                    row["reason"],
                    row["stage"],
                    row["repair_type"],
                    row["kind"],
                )
                reasons[row["reason"]] += 1
            # Keep all charges including probes, cancelled work and prior failures.
            yield row

    try:
        with FeedbackQueue(path).read() as db:
            if not schema_features(db).is_current:
                raise ValueError("unsupported_db_version")
            rows = queue_views.attempts(db, "queue", None, bounds, activity=True)
            usage = tokens._aggregate(observe(rows), "queue", period, None)
    except FileNotFoundError:
        raise ValueError("queue_not_found") from None

    jobs: Counter[str] = Counter()
    for state, reason, stage, repair_type, kind in latest.values():
        if state == "accepted" and reason == "verified":
            jobs["verified"] += 1
            jobs[f"{kind}_verified"] += 1
            jobs["json_repairs"] += repair_type == "object"
            jobs["verified_after_retry"] += stage == "repair"
            jobs["verified_after_takeover"] += stage == "takeover"
            jobs["first_pass"] += stage not in ("repair", "takeover") and repair_type is None
        elif state == "accepted" and reason == "approved":
            jobs["manual_approved"] += 1
        elif state in ("failed", "cancelled"):
            jobs[state] += 1
        else:
            jobs["unsettled"] += 1

    def attempts(stage: str) -> int:
        return int(usage["by_stage"].get(stage, {}).get("attempts", 0))

    return dict(
        schema=SCHEMA,
        mode="activity",
        days=days,
        period=period,
        tasks=len(latest),
        first_pass=jobs["first_pass"],
        verified=jobs["verified"],
        local_verified=jobs["local_verified"],
        api_verified=jobs["api_verified"],
        cli_verified=jobs["cli_verified"],
        manual_approved=jobs["manual_approved"],
        failed=jobs["failed"],
        cancelled=jobs["cancelled"],
        unsettled=jobs["unsettled"],
        recovery=dict(
            json_repairs=jobs["json_repairs"],
            repairs=attempts("repair"),
            verified_after_retry=jobs["verified_after_retry"],
            takeovers=attempts("takeover"),
            verified_after_takeover=jobs["verified_after_takeover"],
            progress_timeouts=reasons["progress_timeout"],
            reasoning_limits=reasons["reasoning_limit"],
            rate_limited=reasons["rate_limited"],
            permission_required=reasons["permission_required"],
        ),
        probes=attempts("probe"),
        usage={
            k: usage[k]
            for k in (
                "attempts",
                "external_attempts",
                "metered_attempts",
                "invalid_usage",
                "total_tokens",
                "known_tokens",
                "by_outcome",
                "by_stage",
            )
        },
        comparison=None,
    )


def _comparison(file: Path, db: Path, bindings: list[str]) -> Json:
    report = delivery.from_manifest(file, db, bindings)
    totals = report["totals"]
    # Compare complete cohorts only. Never average per-task percentages, drop
    # the expensive failures or infer a baseline from an optimizer forecast.
    for group in "AB":
        pair = totals[f"C_vs_{group}"]
        baseline = totals[group]["main_model_tokens"]
        automatic = totals["C"]["main_model_tokens"]
        delta = None
        if pair["comparable"] and baseline is not None and automatic is not None:
            delta = automatic - baseline
        pair["main_model_tokens_delta"] = delta
        pair["main_model_reduction_ratio"] = (
            -delta / baseline if delta is not None and baseline else None
        )
    return dict(
        schema=SCHEMA, mode="comparison", case_count=report["case_count"], comparison=totals
    )


def savings_command(args: argparse.Namespace) -> Json:
    if args.manifest is not None:
        return _comparison(args.manifest, args.db, args.queue)
    if args.queue:
        raise ValueError("savings_manifest_required")
    return _activity(args.db, 7 if args.days is None else args.days)


def _amount(count: int | None) -> str:
    return f"{count:,}" if count is not None else "未知"


def _change(delta: int | None, ratio: float | None) -> str:
    if delta is None:
        return "未知"
    if not delta:
        return "持平"
    value = f"{'少' if delta < 0 else '多'}用 {abs(delta):,} Token"
    return value if ratio is None else f"{value}（{abs(ratio):.2%}）"


def render_savings(report: Json) -> str:
    arms = report["comparison"]
    if arms is not None:
        lines = [f"同题对照 · {report['case_count']} 项 · 主模型按各题 A 组核实型号计"]
        for k, label in (("A", "主模型独做"), ("B", "宿主指定"), ("C", "自动派工")):
            arm = arms[k]
            lines.append(
                f"{k} {label} · 首过 {arm['first_pass']} · 验收 {arm['accepted']} · "
                f"总 Token {_amount(arm['total_tokens'])} · 主模型 {_amount(arm['main_model_tokens'])}"
            )
        for k in "AB":
            pair = arms[f"C_vs_{k}"]
            if not pair["comparable"]:
                lines.append(f"C 对 {k} · 证据不完整或交付不可比，节省未知")
                continue
            all_change = _change(pair["total_tokens_delta"], pair["reduction_ratio"])
            main_change = _change(
                pair["main_model_tokens_delta"], pair["main_model_reduction_ratio"]
            )
            lines.append(f"C 对 {k} · 全部模型{all_change} · 主模型{main_change}")
        return "\n".join(lines)

    usage, recovery = report["usage"], report["recovery"]
    amount = _amount(usage["total_tokens"])
    if usage["total_tokens"] is None:
        known = _amount(usage["known_tokens"])
        amount += f"（已知小计 {known}，外部计量 {usage['metered_attempts']}/{usage['external_attempts']}）"
    return "\n".join(
        [
            f"近 {report['days']} 天 · {report['tasks']} 项有执行记录 · 独立首过 {report['first_pass']} · "
            f"最终核验通过 {report['verified']}（本地工具 {report['local_verified']}、"
            f"API {report['api_verified']}、CLI {report['cli_verified']}）",
            f"人工批准 {report['manual_approved']} · 失败 {report['failed']} · 取消 {report['cancelled']} · "
            f"待定 {report['unsettled']}",
            f"本地 JSON 修复 {recovery['json_repairs']} · 返工 {recovery['repairs']} · "
            f"接管 {recovery['takeovers']} · 无进展超时 {recovery['progress_timeouts']} · "
            f"思考超限 {recovery['reasoning_limits']}",
            f"执行器 Token {amount} · {usage['attempts']} 次尝试（含探测 {report['probes']} 次）",
            "节省未知 · 使用 savings --manifest FILE 按同题三组交付核算",
        ]
    )
