"""Compare pinned estimates with terminal receipts. No prompts or identifiers in reports."""

import argparse
import hashlib
import re
import sqlite3
from collections import Counter
from collections.abc import Iterator
from typing import Any

from .feedback import FeedbackQueue
from .http_api import _decode_json
from .private_files import encode_json
from .queue import Queue
from .token_usage import valid_counter

Json = dict[str, Any]
_WINDOW = 32
_MINIMUM = 5
_BPS = 10_000
_FIELDS = {
    "state",
    "raw_external_tokens",
    "estimated_external_tokens",
    "estimated_main_tokens",
    "actual_external_tokens",
    "attempts",
    "failed_attempts",
    "repairs",
    "takeovers",
    "coordination_tokens",
    "acceptance_tokens",
}


def _sha(value: object) -> bool:
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


def _valid(data: Json) -> bool:
    if data.keys() != _FIELDS or data["state"] not in ("accepted", "failed"):
        return False
    for k in _FIELDS - {
        "state",
        "actual_external_tokens",
        "coordination_tokens",
        "acceptance_tokens",
    }:
        if not valid_counter(data[k]):
            return False
    host = data["coordination_tokens"], data["acceptance_tokens"]
    actual = data["actual_external_tokens"]
    attempts = data["attempts"]
    return (
        (host == (None, None) or all(map(valid_counter, host)))
        and (actual is None or (type(actual) is int and 0 <= actual <= attempts * (2**63 - 1)))
        and data["repairs"] <= 1
        and data["takeovers"] <= 1
        and attempts == 1 + data["repairs"] + data["takeovers"]
        and attempts == data["failed_attempts"] + int(data["state"] == "accepted")
    )


def _signature(plan: str, cohort: str, payload: bytes) -> str:
    return hashlib.sha256((plan + cohort).encode() + payload).hexdigest()


def _rows(
    db: sqlite3.Connection, *, plan: str | None = None, cohort: str | None = None
) -> Iterator[tuple[str, Json]]:
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='forecasts_v1'"
    ).fetchone():
        return
    sql = "SELECT plan_sha,cohort,payload,checksum FROM forecasts_v1"
    args: tuple[object, ...] = ()
    if cohort is not None:
        sql += " WHERE cohort=? ORDER BY seq DESC LIMIT ?"
        args = (cohort, _WINDOW)
    elif plan is not None:
        sql += " WHERE plan_sha=?"
        args = (plan,)
    for key, group, raw, checksum in db.execute(sql, args):
        try:
            if (
                not _sha(key)
                or not _sha(group)
                or not isinstance(raw, bytes)
                or len(raw) > 1024
                or checksum != _signature(key, group, raw)
            ):
                raise ValueError
            row = _decode_json(raw)
            if not isinstance(row, dict) or not _valid(row):
                raise ValueError
        except (ValueError, RecursionError):
            raise ValueError("forecast_corrupt") from None
        yield group, row


def _get(db: sqlite3.Connection, key: str) -> tuple[str, Json]:
    result = next(_rows(db, plan=key), None)
    if result is None:
        raise ValueError("unknown_forecast")
    return result


def _detail(row: Json) -> Json:
    external = row["actual_external_tokens"]
    expected = row["estimated_external_tokens"]
    estimated = expected + row["estimated_main_tokens"]
    delta = external - expected if external is not None else None
    measured = None
    if external is not None and row["coordination_tokens"] is not None:
        measured = external + row["coordination_tokens"] + row["acceptance_tokens"]
    # The final host redo after failure is outside the queue and the host supplement.
    total_delta = (
        measured - estimated if row["state"] == "accepted" and measured is not None else None
    )
    outcome = "通过" if row["state"] == "accepted" else "未通过"
    usage = "未知" if delta is None else f"{external:,}（偏差 {delta:+,}）"
    return dict(
        schema="agent-dispatch.forecast/v1",
        **row,
        estimated_total_tokens=estimated,
        external_tokens_delta=delta,
        measured_tokens=measured,
        total_tokens_delta=total_delta,
        savings_verified=False,
        token_summary=f"{outcome}，执行器预估 {expected:,} Token，实测 {usage}",
    )


def record(
    q: Queue,
    *,
    plan_sha: str,
    cohort: str,
    state: str,
    raw_external_tokens: int,
    estimated_external_tokens: int,
    estimated_main_tokens: int,
    actual_external_tokens: int | None,
    attempts: int,
    failed_attempts: int,
    repairs: int,
    takeovers: int,
) -> Json:
    """Called only after the dispatch layer has verified the pinned plan and receipt."""
    data: Json = dict(
        state=state,
        raw_external_tokens=raw_external_tokens,
        estimated_external_tokens=estimated_external_tokens,
        estimated_main_tokens=estimated_main_tokens,
        actual_external_tokens=actual_external_tokens,
        attempts=attempts,
        failed_attempts=failed_attempts,
        repairs=repairs,
        takeovers=takeovers,
        coordination_tokens=None,
        acceptance_tokens=None,
    )
    if not _sha(plan_sha) or not _sha(cohort) or not _valid(data):
        raise ValueError("invalid_forecast")
    raw = encode_json(data)
    with q._connect(write=True) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS forecasts_v1 (seq INTEGER PRIMARY KEY,"
            "plan_sha TEXT NOT NULL UNIQUE, cohort TEXT NOT NULL,"
            "payload BLOB NOT NULL, checksum TEXT NOT NULL)"
        )
        db.execute("CREATE INDEX IF NOT EXISTS forecast_recent ON forecasts_v1(cohort, seq)")
        db.execute(
            "INSERT INTO forecasts_v1(plan_sha,cohort,payload,checksum) VALUES(?,?,?,?) "
            "ON CONFLICT(plan_sha) DO NOTHING",
            (plan_sha, cohort, raw, _signature(plan_sha, cohort, raw)),
        )
        group, saved = _get(db, plan_sha)
        if group != cohort or dict(saved, coordination_tokens=None, acceptance_tokens=None) != data:
            raise ValueError("forecast_conflict")
        return _detail(saved)


def _median(values: list[int]) -> int:
    values.sort()
    n = len(values)
    return (values[(n - 1) // 2] + values[n // 2] + 1) // 2


def calibration(q: Queue, cohort: str, *, enabled: bool = True) -> Json:
    """Multiplier relative to raw predictions only. Never train a factor on itself."""
    if not _sha(cohort) or type(enabled) is not bool:
        raise ValueError("invalid_forecast")
    out: Json = dict(
        factor_bps=_BPS,
        samples=0,
        host_samples=0,
        coordination_tokens=None,
        acceptance_tokens=None,
        reason="disabled",
    )
    if not enabled:
        return out
    with q._connect() as db:
        rows = [r for _, r in _rows(db, cohort=cohort)]
    ratios, coordination, acceptance, host_totals = [], [], [], []
    for row in rows:
        raw = row["raw_external_tokens"]
        actual = row["actual_external_tokens"]
        if not raw or actual is None:
            continue
        ratios.append((actual * _BPS + raw - 1) // raw)
        if row["coordination_tokens"] is not None:
            coordination.append(row["coordination_tokens"])
            # Host supplements cover a whole plan, including any repeated checks.
            # Keep paired observations together rather than adding two percentiles.
            host_totals.append(row["coordination_tokens"] + row["acceptance_tokens"])
            n = row["attempts"]
            acceptance.append((row["acceptance_tokens"] + n - 1) // n)
    out.update(samples=len(ratios), host_samples=len(coordination))
    if len(ratios) != len(rows):
        out.update(reason="incomplete_usage")
    elif len(ratios) < _MINIMUM:
        out.update(reason="insufficient_samples")
    else:
        out.update(reason="calibrated", factor_bps=max(8000, min(12000, _median(ratios))))
        if len(coordination) >= _MINIMUM:
            out.update(
                coordination_tokens=_median(coordination),
                acceptance_tokens=_median(acceptance),
                host_total_p90_tokens=sorted(host_totals)[(9 * len(host_totals) - 1) // 10],
            )
    return out


def _summary(db: sqlite3.Connection) -> Json:
    counts: Counter[str] = Counter()
    fields = (
        "attempts",
        "failed_attempts",
        "repairs",
        "takeovers",
        "estimated_external_tokens",
        "estimated_main_tokens",
    )
    for _, row in _rows(db):
        counts["plans"] += 1
        counts[row["state"]] += 1
        for name in fields:
            counts[name] += row[name]
        if row["coordination_tokens"] is not None:
            counts["host_samples"] += 1
        actual = row["actual_external_tokens"]
        if actual is None:
            continue
        counts["known_external_tokens"] += actual
        counts["metered_plans"] += 1
        counts["abs_error"] += abs(actual - row["estimated_external_tokens"])
        if row["coordination_tokens"] is not None:
            measured = actual + row["coordination_tokens"] + row["acceptance_tokens"]
            counts["measured_tokens"] += measured
            if row["state"] == "accepted":
                counts["paired_accepted_plans"] += 1
                estimated = row["estimated_main_tokens"] + row["estimated_external_tokens"]
                counts["paired_total_tokens_delta"] += measured - estimated
    n = counts["plans"]
    metered = counts["metered_plans"]
    total = counts.get("known_external_tokens") if metered == n else None
    est = counts["estimated_external_tokens"]
    message = (
        f"共 {n} 份计划，通过 {counts['accepted']} 份，执行器计量完整 {metered}/{n} 份"
        if n
        else "暂无已结计划"
    )
    if n:
        message += f"，执行器预估 {est:,} Token，实测"
        message += "未知" if total is None else f"{total:,}（偏差 {total - est:+,}）"
    summary = (
        *fields,
        "plans",
        "accepted",
        "failed",
        "metered_plans",
        "host_samples",
        "paired_accepted_plans",
    )
    return dict(
        schema="agent-dispatch.forecasts/v1",
        scope="queue",
        **{name: counts[name] for name in summary},
        known_external_tokens=counts.get("known_external_tokens"),
        actual_external_tokens=total,
        external_tokens_delta=total - est if total is not None else None,
        mean_absolute_error_tokens=counts["abs_error"] / metered if metered else None,
        measured_tokens=counts.get("measured_tokens")
        if metered == counts["host_samples"] == n
        else None,
        paired_total_tokens_delta=counts.get("paired_total_tokens_delta"),
        token_summary=message,
        savings_verified=False,
    )


def add_forecast_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("forecast", help="查看已结计划的预估偏差，或一次性补录宿主额外用量")
    cmd.add_argument("plan_sha", nargs="?", metavar="PLAN_SHA", help="自动计划摘要，省略时汇总全库")
    cmd.add_argument("--coordination-tokens", type=int, help="整单宿主协调量，不含执行器和最终重做")
    cmd.add_argument("--acceptance-tokens", type=int, help="整单宿主额外验收量，与协调量同时填报")


def forecast_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "forecast":
        return None
    key = args.plan_sha
    host = args.coordination_tokens, args.acceptance_tokens
    supplement = host != (None, None)
    if (key is not None and not _sha(key)) or (
        supplement and (key is None or not all(map(valid_counter, host)))
    ):
        raise ValueError("invalid_forecast")
    try:
        with FeedbackQueue(args.db)._connect() as db:
            if key is None:
                return _summary(db), True
            _, row = _get(db, key)
            if not supplement:
                return _detail(row), True
    except FileNotFoundError:
        raise ValueError("queue_not_found") from None
    with Queue(args.db)._connect(write=True) as db:
        cohort, row = _get(db, key)
        if row["coordination_tokens"] is not None:
            if host != (row["coordination_tokens"], row["acceptance_tokens"]):
                raise ValueError("forecast_host_conflict")
        else:
            row.update(coordination_tokens=host[0], acceptance_tokens=host[1])
            raw = encode_json(row)
            db.execute(
                "UPDATE forecasts_v1 SET payload=?,checksum=? WHERE plan_sha=?",
                (raw, _signature(key, cohort, raw), key),
            )
        return _detail(row), True
