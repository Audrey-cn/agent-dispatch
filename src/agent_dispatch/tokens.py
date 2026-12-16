"""On-demand, read-only executor usage. One queue snapshot, one row per claim."""

import argparse
import json
import sqlite3
from collections import Counter, defaultdict
from collections.abc import Iterable
from datetime import date, datetime, time, timedelta
from typing import Any

from . import queue_views
from .feedback import FeedbackQueue
from .providers import model_identifier
from .routing import identifier
from .token_usage import TOKEN_FIELDS, TokenMeter, valid_counter, validated_executor_usage

Json = dict[str, Any]


def add_tokens(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    parser = commands.add_parser("tokens", help="只读汇总任务库的 Token 用量，默认一行中文")
    period = parser.add_mutually_exclusive_group()
    period.add_argument("--today", action="store_const", const=1, dest="days", help="本机今天")
    period.add_argument("--days", type=int, help="含今天在内的最近 N 个本机自然日")
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument("--task", help="单张工单 ID")
    scope.add_argument("--batch", help="已登记批次 ID")
    scope.add_argument("--cascade", help="已登记组合计划 ID")
    parser.add_argument(
        "--host-tokens", type=int, help="另报同一范围内、未计入队列的宿主用量，不保存"
    )
    view = parser.add_mutually_exclusive_group()
    view.add_argument("--by-model", action="store_true", help="另列各池请求型号的用量")
    view.add_argument("--json", action="store_true", help="输出含分组和覆盖度的 JSON")


def _window(days: int | None) -> tuple[dict[str, str], list[float]]:
    if days is None:
        return {}, []
    if not 1 <= days <= 3660:
        raise ValueError("invalid_days")
    end = date.today() + timedelta(days=1)
    # Resolve the local UTC offsets separately, including across DST changes.
    bounds = [datetime.combine(d, time.min).astimezone() for d in (end - timedelta(days=days), end)]
    return {"start": bounds[0].isoformat(), "end_exclusive": bounds[1].isoformat()}, [
        d.timestamp() for d in bounds
    ]


def _attempts(
    db: sqlite3.Connection,
    scope: str,
    key: str | None,
    bounds: list[float],
    *,
    activity: bool = False,
) -> sqlite3.Cursor:
    return queue_views.attempts(db, scope, key, bounds, activity=activity)


def _aggregate(
    rows: Iterable[sqlite3.Row], scope: str, period: dict[str, str], host: int | None
) -> Json:
    meter = TokenMeter()
    stages: dict[str, TokenMeter] = defaultdict(TokenMeter)
    outcomes: dict[str, TokenMeter] = defaultdict(TokenMeter)
    models: dict[tuple[str, str, str], TokenMeter] = defaultdict(TokenMeter)
    unverified: Counter[tuple[str, str, str]] = Counter()
    known: Counter[str] = Counter()
    coverage: Counter[str] = Counter()
    invalid = 0
    for row in rows:
        kind = row["kind"]
        local = kind == "local"
        usage = {}
        if not local and row["usage"] is not None:
            reading = validated_executor_usage(row["kind"], json.loads(row["usage"]))
            if reading is None:
                invalid += 1
            else:
                usage = reading
                known.update(usage)
                coverage.update(usage.keys())
        total = usage.get("total_tokens")
        state = row["state"]
        outcome = state if state in ("accepted", "failed", "cancelled") else "unsettled"
        for group in (meter, stages[row["stage"]], outcomes[outcome]):
            group.add(total, local=local)
        if not local:
            key = (
                row["pool"] if identifier(row["pool"]) else "",
                kind if kind in ("api", "cli") else "unknown",
                row["model"] if model_identifier(row["model"]) else "",
            )
            models[key].add(total, local=False)
            if not row["verified"] or not key[2]:
                unverified[key] += 1

    combined = (
        host + meter.total_tokens if host is not None and meter.total_tokens is not None else None
    )
    label = {"queue": "任务库", "task": "工单", "batch": "批次", "cascade": "组合计划"}[scope]
    if period:
        label += " " + period["start"][:10]
        last = date.fromisoformat(period["end_exclusive"][:10]) - timedelta(days=1)
        if last.isoformat() != period["start"][:10]:
            label += " 至 " + last.isoformat()
    else:
        label += "累计"
    parts = [label, meter.summary()]
    if meter.attempts:
        passed = outcomes.get("accepted")
        parts.append(f"{meter.attempts} 次尝试，{passed.attempts if passed else 0} 次通过")
    for value, title in (
        (outcomes.get("failed"), "失败"),
        (outcomes.get("cancelled"), "取消"),
        (outcomes.get("unsettled"), "待定"),
        (stages.get("repair"), "返工"),
        (stages.get("takeover"), "接管"),
        (stages.get("probe"), "探测"),
    ):
        if value:
            amount = (
                f"{value.total_tokens:,} Token" if value.total_tokens is not None else "用量未知"
            )
            parts.append(f"{title} {value.attempts} 次（{amount}）")
    if host is not None:
        parts.append(f"宿主自报 {host:,} Token")
        parts.append(f"合计 {combined:,} Token" if combined is not None else "合计未知")
    return {
        "schema": "agent-dispatch.tokens/v1",
        "scope": scope,
        "period": period or None,
        "token_summary": " · ".join(parts),
        **meter.counts(),
        "invalid_usage": invalid,
        "coverage": {k: coverage[k] for k in TOKEN_FIELDS},
        "known": dict(known),
        "declared_host_tokens": host,
        "combined_tokens": combined,
        "by_stage": {name: group.counts() for name, group in sorted(stages.items())},
        "by_outcome": {name: group.counts() for name, group in sorted(outcomes.items())},
        "by_model": [
            {
                "pool": pool or None,
                "kind": kind,
                "requested_model": model or None,
                "unverified_models": unverified[pool, kind, model],
                **group.counts(),
                "token_summary": group.summary(),
            }
            for (pool, kind, model), group in sorted(models.items())
        ],
    }


def token_command(args: argparse.Namespace) -> Json:
    if args.host_tokens is not None and not valid_counter(args.host_tokens):
        raise ValueError("invalid_host_tokens")
    period, bounds = _window(args.days)
    scope = next((k for k in ("task", "batch", "cascade") if getattr(args, k) is not None), "queue")
    try:
        with FeedbackQueue(args.db).read() as db:
            rows = _attempts(db, scope, getattr(args, scope, None), bounds)
            return _aggregate(rows, scope, period, args.host_tokens)
    except FileNotFoundError:
        raise ValueError("queue_not_found") from None


def render(report: Json, by_model: bool) -> str:
    lines = [report["token_summary"]]
    if by_model:
        for item in report["by_model"]:
            label = f"{item['pool'] or '?'} / {item['requested_model'] or '?'}"
            detail = (
                f"  {label}（{item['kind']}） · {item['token_summary']} · {item['attempts']} 次尝试"
            )
            if item["unverified_models"]:
                detail += f" · 型号未核实 {item['unverified_models']} 次"
            lines.append(detail)
    return "\n".join(lines)
