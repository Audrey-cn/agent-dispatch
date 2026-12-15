"""Reconstruct comparable initial attempts and conditional handoffs in one snapshot."""

import json
from collections import defaultdict
from dataclasses import dataclass, field
from typing import Any

from .cascade_plan import QUALITY
from .queue import Queue
from .task_grade import grade
from .token_usage import valid_counter, validated_executor_usage
from .worker import Binding

Json = dict[str, Any]


@dataclass
class Samples:
    count: int = 0
    passed: int = 0
    retryable: int = 0
    tokens: int = 0
    elapsed: int = 0
    blocked: str | None = None

    def observe(self, row: Json, binding: Binding) -> bool:
        self.count += 1
        ob = json.loads(row["observation"] or "{}")
        counts = validated_executor_usage(binding.kind, ob.get("usage"))
        tokens = (counts or {}).get("total_tokens")
        state, reason = row["state"], row["reason"]
        status = ob.get("http_status")
        if state not in ("failed", "accepted", "cancelled") or row["settled_at"] is None:
            self.blocked = "unresolved_history"
        elif ob.get("model") != binding.model or row["model"] != binding.model:
            self.blocked = "model_unverified"
        elif binding.metered_cli and (
            ob.get("reported_success") is not True
            or ob.get("exit_code") != 0
            or ob.get("http_status") != 200
            or ob.get("tool_receipt") is not None
            or ob.get("error") is not None
        ):
            self.blocked = "cli_receipt_unverified"
        elif tokens is None:
            self.blocked = "token_usage_unknown"
        elif not valid_counter(row["elapsed_ns"]):
            self.blocked = "timing_unknown"
        else:
            self.tokens += tokens
            self.elapsed += row["elapsed_ns"]
            if (
                ob.get("reported_success") is not False
                and ob.get("tool_receipt") is None
                and (status is None or type(status) is int and 200 <= status < 300)
            ):
                if "json_repair" in ob:
                    # This automatic strategy does not request local repair. Charge
                    # actual cost, but infer neither direct success nor retryability.
                    return False
                if state == "accepted" and reason == "verified" and not ob.get("error"):
                    self.passed += 1
                elif (
                    state == "failed"
                    and reason in QUALITY
                    and ob.get("error") == ("truncated" if reason == "truncated" else None)
                ):
                    self.retryable += 1
                    return True
        return False

    def stats(self, floor: int) -> Json:
        n = max(self.count, 1)
        return dict(
            samples=self.count,
            passed=self.passed,
            retryable=self.retryable,
            tokens=None if self.blocked else max(floor, (self.tokens + n - 1) // n),
            wait_ms=max(1, (self.elapsed + 10**6 * n - 1) // (10**6 * n)),
        )


@dataclass
class History:
    worker: Samples = field(default_factory=Samples)
    repair: Samples = field(default_factory=Samples)
    lead: Samples = field(default_factory=Samples)
    repair_lead: Samples = field(default_factory=Samples)

    def describe(self, binding: Binding, floor: int) -> Json:
        return dict(
            route=binding.route,
            output_cap=binding.max_tokens,
            **self.worker.stats(floor),
            repair=self.repair.stats(floor),
            lead=self.lead.stats(floor),
            repair_lead=self.repair_lead.stats(floor),
        )


def history(
    q: Queue, kind: str, target: Json, bindings: dict[str, Binding], lead: str | None
) -> dict[str, History]:
    """Never pool retry outcomes with first attempts or infer a missing prefix."""
    result = {name: History() for name in bindings}
    if not bindings:
        return result
    with q.read() as db:
        joined = db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cascade_steps'"
        ).fetchone()
        # Only read short API briefs and verifier metadata for the given capability.
        # The rowid window bounds work on large, shared journals. Truncated chains
        # are skipped unless their original first attempt is still present.
        stages = (
            """
            s.plan_sha, s.part, s.stage,
            EXISTS(SELECT 1 FROM cascade_steps p WHERE p.plan_sha=s.plan_sha
                  AND p.part=s.part AND p.stage='worker') has_worker,
            EXISTS(SELECT 1 FROM cascade_steps p WHERE p.plan_sha=s.plan_sha
                  AND p.part=s.part AND p.stage='repair') has_repair
        """
            if joined
            else "NULL plan_sha,NULL part,NULL stage,0 has_worker,0 has_repair"
        )
        query = (
            f""  # noqa: S608 - fragments are allowlisted columns
            f"""
            SELECT a.task_id,a.state,a.reason,a.elapsed_ns,a.observation,a.settled_at,a.pool,
                   json_extract(j.spec,'$.kind') kind,
                   json_extract(j.spec,'$.route') route, json_extract(j.spec,'$.binding_hash') binding,
                   json_extract(j.spec,'$.requested_model') model, json_extract(j.spec,'$.brief') body,
                   json_extract(j.spec,'$.acceptance') contract,json_extract(j.spec,'$.expected_sha256') expected,
                   EXISTS(SELECT 1 FROM attempts b WHERE b.task_id=a.task_id AND b.rowid<a.rowid) followup,
                   {stages}
            FROM attempts a JOIN jobs j ON a.task_id=j.task_id
            {"LEFT JOIN cascade_steps s ON s.task=j.task_id" if joined else ""}
            WHERE a.rowid IN (SELECT rowid FROM attempts ORDER BY rowid DESC LIMIT 512)
            AND json_extract(j.spec,'$.kind') IN ('api','cli') AND json_extract(j.spec,'$.capability')=?
            AND coalesce(json_extract(j.decision,'$.probe'),0)=0
            ORDER BY a.rowid
        """
        )
        paths: dict[tuple[Any, ...], list[Json]] = defaultdict(list)
        for r in db.execute(query, (kind,)):
            identity = (r["plan_sha"], r["part"]) if r["plan_sha"] else (r["task_id"],)
            paths[identity].append(dict(r))
    for rows in paths.values():
        row = rows[0]
        if (
            row["followup"]
            or row["stage"] == "repair"
            or (row["stage"] == "lead" and row["has_worker"])
        ):
            continue
        route = row["route"]
        binding = bindings.get(route)
        if (
            not binding
            or row["kind"] != binding.kind
            or row["binding"] != binding.fingerprint
            or row["pool"] != binding.pool
        ):
            continue
        shape = grade(kind, row["body"], contract=row["contract"], expected_sha256=row["expected"])
        if not shape["eligible"] or any(
            shape[k] != target[k] for k in ("verification", "complexity")
        ):
            continue
        stats = result[route]
        if not stats.worker.observe(row, binding) or binding.metered_cli:
            continue
        for i, later in enumerate(rows[1:], 1):
            stage = later["stage"] or "repair"
            if stage == "repair" and i == 1:
                expected_route, bucket = route, stats.repair
            elif stage == "lead" and lead:
                # The capability filter can hide an intervening repair. Require
                # the entire prefix recorded for this part before counting lead.
                if i != (2 if later["has_repair"] else 1):
                    break
                expected_route = lead
                bucket = stats.repair_lead if later["has_repair"] else stats.lead
            else:
                break
            next_binding = bindings.get(expected_route)
            if (
                not next_binding
                or next_binding.kind != "api"
                or later["kind"] != "api"
                or later["route"] != expected_route
                or later["pool"] != binding.pool
                or later["binding"] != next_binding.fingerprint
                or later["contract"] != row["contract"]
                or later["expected"] != row["expected"]
                or not bucket.observe(later, next_binding)
            ):
                break
    return result
