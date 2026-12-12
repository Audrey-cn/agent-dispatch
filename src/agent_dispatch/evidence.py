"""Read-only route evidence. A suggestion never grants consent or triggers another attempt."""

import json
import sqlite3
from collections import Counter
from dataclasses import dataclass, field
from itertools import groupby
from operator import itemgetter
from typing import Any, TypedDict

from .queue import Queue, digest
from .token_usage import TOKEN_FIELDS, validated_executor_usage

MIN_QUALITY_SAMPLES = 5
# Only these explicit first-attempt verifier failures are negative profile samples.
# Keep the legacy report's human-inclusive advice separate from automatic selection.
_CHECK_FAILURES = frozenset(
    {
        "digest_mismatch",
        "check_failed",
        "missing_artifact",
        "invalid_vision_evidence",
        "count_mismatch",
        "local_mismatch",
        "truncated",
    }
)
# Account, permission and transport failures still consume time and reservations.
# Only the first attempt determines whether we observed a model quality sample.
_INFRA_FAILURES = frozenset(
    {
        "rate_limited",
        "auth_error",
        "spawn_failed",
        "redirect",
        "permission_required",
        "tool_failed",
        "missing_tool_receipt",
        "network_error",
        "http_error",
        "invalid_response",
        "cancel_requested",
        "cancelled",
    }
)
_ACTIONS = {
    "missing_artifact": "检查任务书是否送达、输出预算与最终文本，核实是否只有思考内容。",
    "digest_mismatch": "对照原始验收样本核对内容、编码和换行，保留原验收标准。",
    "rejected": "对照验收意见核对任务拆分、执行能力与交付物。",
    "permission_required": "检查无头模式所需权限，无法满足时交回操作者，保持现有授权范围。",
    "truncated": "核对输出上限与思考用量，评估能否缩小任务。",
    "rate_limited": "核对共享池消耗、服务限流和重置窗口，暂停新增委托。",
    "auth_error": "检查凭据是否有效以及绑定账户是否有权使用请求模型。",
    "redirect": "检查服务地址是否准确，不向跳转地址转发凭据。",
    "http_error": "在上游核实请求状态、模型可用性和协议支持。",
    "content_filtered": "交回宿主复核任务范围和服务支持情况。",
    "unsupported_tool_call": "该路线仅接收文本，核对任务是否依赖工具。",
    "spawn_failed": "检查可信程序是否可启动及其运行环境是否完整。",
    "timeout": "核查超时前的进展、上游执行记录和本机进程状态。",
    "nonzero_exit": "检查退出原因与无头调用参数，核对执行器是否产生副作用。",
    "receipt_lost": "核查进程是否已结束和上游扣额，记录核销结果。",
    "network_error": "检查网络状态和上游请求记录。",
    "invalid_response": "检查上游协议、响应完整性与停止原因。",
    "invalid_output": "检查文本编码及敏感内容回显，避免记录原始输出。",
    "output_limit": "检查输出通道和交付物体积，避免接受被截断的内容。",
    "response_too_large": "检查响应大小和任务输出约束。",
    "model_mismatch": "核对请求模型、服务别名与实际路由，确认后再调整顺序。",
    "invalid_usage": "核对供应商用量字段与缓存、思考用量的包含关系。",
    "other": "核对执行记录与失败阶段，再决定是否需要修订配置。",
}

# Keep the starter v1 distribution frozen. These diagnoses require v3 runtime evidence.
_DIAGNOSTICS = {
    **_ACTIONS,
    "reasoning_limit": "思考字符数超限，核对上游是否已停止和是否扣费，再考虑缩小任务。",
    "progress_timeout": "未在时限内取得有效进展，先核对上游状态。心跳和思考内容不算交付。",
    "tool_failed": "工具报告失败，核对首个失败回执、输入位置、权限和外部效果。",
    "missing_tool_receipt": "缺少必需工具回执，核实实际操作与执行记录，禁止仅凭正文通过。",
    "cli_failed": "执行器明确报告失败，请核对执行条件与已有外部效果。",
    "check_failed": "核对未通过的 JSON 检查编号和数据类型，保留原验收条件。",
    "invalid_vision_evidence": "视觉回答缺失有效的区域证据或不确定项，请核对响应格式并独立查验原图。",
}
PROGRESS_FIELDS = (
    "first_byte_ms",
    "first_output_ms",
    "last_progress_ms",
    "reasoning_chars",
    "output_chars",
    "tool_receipts",
)

_FIELDS = """
j.task_id, j.state, json_extract(j.spec, '$.capability') AS capability,
       json_extract(j.spec, '$.route') AS route, json_extract(j.spec, '$.kind') AS kind,
       json_extract(j.spec, '$.binding_hash') AS binding_hash, a.pool,
       CASE WHEN json_type(j.spec,'$.requested_model')='text'
            THEN json_extract(j.spec,'$.requested_model') END AS requested_model,
       a.state AS attempt_state, a.reason, a.elapsed_ns,
       CASE WHEN json_type(a.observation, '$.progress') = 'object'
            THEN json_extract(a.observation, '$.progress') END AS progress,
       json_type(a.observation, '$.json_repair') IS NOT NULL AS local_repair,
       json_type(a.observation, '$.reported_success') = 'true' AS reported_success,
       json_type(a.observation, '$.model') = 'text' AS model_reported,
       json_extract(a.observation, '$.model') != json_extract(j.spec, '$.requested_model')
         AS mismatch,
       CASE WHEN json_type(a.observation, '$.usage') = 'object'
            THEN json_extract(a.observation, '$.usage') END AS usage
"""

# A task has at most one retry. Bound the first scan before touching jobs.spec
# (which may include a full conversation). Load *all* attempts of the selected
# tasks, even when a retry lies on the boundary or followed unrelated work.
_QUERY = f"""
WITH recent AS (
    SELECT task_id, max(seq) AS latest
    FROM (SELECT a.task_id, a.rowid AS seq FROM attempts a
          {{exclude_probes}} ORDER BY a.rowid DESC LIMIT ?)
    GROUP BY task_id ORDER BY latest DESC LIMIT ?
)
SELECT {_FIELDS}
FROM recent JOIN jobs j USING(task_id) JOIN attempts a USING(task_id)
ORDER BY recent.latest DESC, a.rowid
"""


class Advice(TypedDict):
    priority_delta: int
    samples: int
    reason: str


def _suggest(samples: int, first_pass: int, *, unresolved: bool, mismatch: bool) -> Advice:
    delta = 0
    if mismatch:
        reason = "model_mismatch"
    elif unresolved:
        reason = "unresolved"
    elif samples < MIN_QUALITY_SAMPLES:
        reason = "insufficient_samples"
    elif first_pass == samples:
        reason, delta = "consistent_first_pass", -1
    elif first_pass * 5 < samples * 4:
        reason, delta = "low_first_pass", 1
    else:
        reason = "hold"
    return {"priority_delta": delta, "samples": samples, "reason": reason}


def advice(
    summary: dict[str, Any],
    *,
    capability: str,
    route: str,
    pool: str | None,
    binding_hash: str | None,
) -> Advice:
    """Look up a bounded delta for an already eligible candidate in a local report."""
    for group in summary["groups"]:
        if (
            group["capability"] == capability
            and group["route"] == route
            and group["pool"] == pool
            and group["binding_hash"] == binding_hash
        ):
            return _suggest(
                group["accepted"] + group["failed"] - group.get("excluded_from_advice", 0),
                group["first_pass"],
                unresolved=bool(group["uncertain"] or group["review"] or group["in_progress"]),
                mismatch=bool(group["model_mismatches"]),
            )
    return _suggest(0, 0, unresolved=False, mismatch=False)


def _verified_metric(values: list[int], expected: int, trusted: bool) -> dict[str, int | None]:
    n = len(values)
    ordered = sorted(values) if trusted and n >= MIN_QUALITY_SAMPLES and n == expected else []
    return {
        "samples": n,
        "max": ordered[-1] if ordered else None,
        "p90": ordered[(9 * n - 1) // 10] if ordered else None,
    }


@dataclass
class _Group:
    states: Counter[str] = field(default_factory=Counter)
    diagnostics: Counter[str] = field(default_factory=Counter)
    observed: Counter[str] = field(default_factory=Counter)
    coverage: Counter[str] = field(default_factory=Counter)
    first_pass: int = 0
    excluded: int = 0
    attempts: int = 0
    model_reports: int = 0
    request_models: set[str | None] = field(default_factory=set)
    outcomes: Counter[str] = field(default_factory=Counter)
    execution_times: list[int] = field(default_factory=list)
    verified_times: list[int] = field(default_factory=list)
    verified_progress: dict[str, list[int]] = field(default_factory=dict)
    progress_totals: Counter[str] = field(default_factory=Counter)
    progress_samples: Counter[str] = field(default_factory=Counter)

    def _measure(self, field: str, value: object) -> None:
        if type(value) is int and 0 <= value < 2**63:
            self.observed[field] += value
            self.coverage[field] += 1

    def _usage(self, row: sqlite3.Row) -> None:
        if row["kind"] == "local":
            for name in TOKEN_FIELDS:
                self._measure(name, 0)
        elif row["usage"] is not None:
            known = validated_executor_usage(row["kind"], json.loads(row["usage"]))
            if known is None:
                self.diagnostics["invalid_usage"] += 1
                return
            for key, value in known.items():
                self._measure(key, value)

    def _first_output(self, row: sqlite3.Row) -> None:
        """Only single-attempt, independently verified API results with model receipts."""
        if row["kind"] != "api" or not row["progress"] or not row["reported_success"]:
            return
        values = json.loads(row["progress"])
        start, first, last, length = (
            values.get(name)
            for name in ("first_byte_ms", "first_output_ms", "last_progress_ms", "output_chars")
        )
        if (
            not all(type(v) is int for v in (start, first, last, length))
            or not 0 <= start <= first <= last <= row["elapsed_ns"] // 1_000_000
            or not 0 < length < 2**63
        ):
            return
        self.verified_progress.setdefault("first_output_ms", []).append(first)
        reasoning = values.get("reasoning_chars")
        if type(reasoning) is int and 0 <= reasoning < 2**63:
            self.verified_progress.setdefault("reasoning_chars", []).append(reasoning)

    def add(self, rows: list[sqlite3.Row]) -> None:
        state = rows[0]["state"]
        self.states[state] += 1
        self.excluded += int(state == "failed" and rows[0]["reason"] in _INFRA_FAILURES)
        # A locally corrected answer is deliverable but not a natural first pass.
        # Keep even malformed correction markers out of the model's numerator.
        corrected = any(row["local_repair"] for row in rows)
        natural_first = len(rows) == 1 and not corrected
        self.first_pass += int(state == "accepted" and natural_first)
        self.attempts += len(rows)
        model = rows[0]["requested_model"]
        self.request_models.add(digest(model) if model else None)
        if state in ("accepted", "failed", "cancelled"):
            last = rows[-1]["reason"]
            first = rows[0]["reason"]
            verified = state == "accepted" and last == "verified"
            self.outcomes["verified"] += int(verified)
            self.outcomes["first_verified"] += int(verified and natural_first)
            self.outcomes["verified_after_retry"] += int(verified and len(rows) > 1)
            self.outcomes["locally_repaired"] += int(verified and corrected)
            self.outcomes["manual_approved"] += int(state == "accepted" and last == "approved")
            self.outcomes["manual_rejected"] += int(state == "failed" and last == "rejected")
            self.outcomes["quality_samples"] += int(
                state != "cancelled" and (verified or first in _CHECK_FAILURES)
            )
            self.outcomes["technical_failures"] += int(
                state == "failed" and last not in _CHECK_FAILURES and last != "rejected"
            )
            times = [r["elapsed_ns"] for r in rows]
            if all(type(t) is int and 0 <= t < 2**63 for t in times):
                self.execution_times.append(sum(times))
                if (
                    verified
                    and model
                    and all(row["model_reported"] and not row["mismatch"] for row in rows)
                ):
                    self.verified_times.append(sum(times))
                    if natural_first:
                        self._first_output(rows[0])
        for row in rows:
            self._measure("elapsed_ns", row["elapsed_ns"])
            if row["progress"]:
                progress = json.loads(row["progress"])
                for key in PROGRESS_FIELDS:
                    value = progress.get(key)
                    if type(value) is int and 0 <= value < 2**63:
                        self.progress_totals[key] += value
                        self.progress_samples[key] += 1
            self._usage(row)
            self.model_reports += int(bool(row["model_reported"]))
            if row["mismatch"]:
                self.diagnostics["model_mismatch"] += 1
            if row["attempt_state"] in ("failed", "uncertain"):
                reason = row["reason"]
                self.diagnostics[reason if reason in _DIAGNOSTICS else "other"] += 1

    def _sum(self, name: str) -> int | None:
        return self.observed[name] if self.coverage[name] == self.attempts else None

    def summary(self) -> dict[str, Any]:
        tasks = self.states.total()
        accepted, failed = self.states["accepted"], self.states["failed"]
        samples = accepted + failed - self.excluded
        in_progress = self.states["pending"] + self.states["running"] + self.states["cancelling"]
        unresolved = bool(self.states["uncertain"] or self.states["review"] or in_progress)
        total = self._sum("total_tokens")
        times = sorted(self.verified_times)
        n = len(times)
        median_ms = None
        if (
            n >= MIN_QUALITY_SAMPLES
            and not unresolved
            and not self.diagnostics["model_mismatch"]
            and len(self.request_models) == 1
        ):
            # An even sample uses the two middle values. Round up only once.
            median_ms = (times[(n - 1) // 2] + times[n // 2] + 1_999_999) // 2_000_000
        return {
            "tasks": tasks,
            "attempts": self.attempts,
            "accepted": accepted,
            "first_pass": self.first_pass,
            "failed": failed,
            "excluded_from_advice": self.excluded,
            "cancelled": self.states["cancelled"],
            "review": self.states["review"],
            "uncertain": self.states["uncertain"],
            "in_progress": in_progress,
            "retries": self.attempts - tasks,
            "elapsed_ns": self._sum("elapsed_ns"),
            "usage": {name: self._sum(name) for name in TOKEN_FIELDS},
            "observed": dict(self.observed),
            "coverage": dict(self.coverage),
            "tokens_per_accepted": total / accepted
            if total is not None and accepted and not unresolved
            else None,
            "measured_cost": None,
            "model_mismatches": self.diagnostics["model_mismatch"],
            "model_reports": self.model_reports,
            "verification": {
                **dict(self.outcomes),
                "verified_timing_samples": n,
                "verified_task_median_ms": median_ms,
                "verified_progress": {
                    key: _verified_metric(
                        values, self.outcomes["first_verified"], median_ms is not None
                    )
                    for key, values in self.verified_progress.items()
                },
                "mixed_models": len(self.request_models) > 1,
                "model_sha256": next(iter(self.request_models))
                if len(self.request_models) == 1
                else None,
                "task_execution_p95_ns": sorted(self.execution_times)[(95 * tasks - 1) // 100]
                if tasks and len(self.execution_times) == tasks
                else None,
            },
            "progress": {
                k: {"samples": n, "mean": self.progress_totals[k] / n}
                for k, n in self.progress_samples.items()
            },
            "diagnostics": [
                {"code": code, "count": count, "action": _DIAGNOSTICS[code]}
                for code, count in self.diagnostics.most_common()
            ],
            "advice": _suggest(
                samples,
                self.first_pass,
                unresolved=unresolved,
                mismatch=bool(self.diagnostics["model_mismatch"]),
            ),
        }


def report(queue: Queue, *, limit: int = 200) -> dict[str, Any]:
    """Aggregate recent attempted jobs in a single SQLite read snapshot."""
    if type(limit) is not int or not 1 <= limit <= 1000:
        raise ValueError("invalid_limit")
    identity = ("capability", "route", "pool", "binding_hash", "kind")
    groups: dict[tuple[str | None, ...], _Group] = {}
    with queue._connect() as db:
        # Synthetic availability checks must not dilute quality, including at the
        # report limit boundary. Read-only v1 journals predate jobs.decision.
        exclude = ""
        if db.execute("PRAGMA user_version").fetchone()[0] >= 2:
            exclude = (
                "JOIN jobs AS probe ON probe.task_id=a.task_id "
                "WHERE json_extract(probe.decision, '$.probe') IS NOT 1"
            )
        cursor = db.execute(_QUERY.format(exclude_probes=exclude), (limit * 2, limit))
        for _, attempts in groupby(cursor, key=itemgetter("task_id")):
            rows = list(attempts)
            key = tuple(rows[0][name] for name in identity)
            groups.setdefault(key, _Group()).add(rows)
    return {
        "schema": "agent-dispatch.evidence/v1",
        "limit": limit,
        "tasks": sum(group.states.total() for group in groups.values()),
        "attempts": sum(group.attempts for group in groups.values()),
        "groups": [
            {**dict(zip(identity, key, strict=True)), **group.summary()}
            for key, group in groups.items()
        ],
    }
