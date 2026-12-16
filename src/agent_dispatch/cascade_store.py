"""Replay linked attempts in order, deciding the next authorized part under a write lock."""

import json
import re
import sqlite3
from dataclasses import dataclass, field
from typing import Any

from . import acceptance
from .cascade_cost import summarize
from .cascade_plan import QUALITY, Part, Plan, Stage
from .queue import Job, Queue, digest
from .token_usage import validated_executor_usage

Json = dict[str, Any]
_CHANGED = "cascade_evidence_changed"


class InitialApiWorker(dict[str, object]):
    """Transient provenance of a compiled brief-only worker, never a new stored field."""


def _setup(db: sqlite3.Connection) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS cascades(id TEXT PRIMARY KEY,plan_sha TEXT UNIQUE NOT NULL)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS cascade_steps("
        "plan_sha TEXT REFERENCES cascades(plan_sha),part TEXT,stage TEXT,"
        "task TEXT UNIQUE NOT NULL REFERENCES jobs(task_id),spec_sha TEXT NOT NULL,"
        "permit TEXT,PRIMARY KEY(plan_sha,part,stage))"
    )
    # Even an older client cannot run a pending cascade job as an ordinary task.
    db.execute(
        "CREATE TRIGGER IF NOT EXISTS require_cascade BEFORE INSERT ON attempts "
        "WHEN EXISTS(SELECT 1 FROM cascade_steps WHERE task=NEW.task_id AND "
        "(permit IS NOT NEW.attempt_id OR EXISTS(SELECT 1 FROM attempts WHERE task_id=NEW.task_id))) "
        "BEGIN SELECT RAISE(ABORT,'cascade_required'); END"
    )
    db.execute(
        "CREATE TRIGGER IF NOT EXISTS release_cascade AFTER INSERT ON attempts "
        "BEGIN UPDATE cascade_steps SET permit=NULL WHERE task=NEW.task_id; END"
    )


def _decision(plan: Plan, item: Part, stage: Stage) -> Json:
    return {"cascade": plan.sha, "part": item.id, "stage": stage.name}


def _hint(contract: str, evidence: Json) -> Json:
    checks = json.loads(contract)["checks"]
    failures = evidence["failed"]
    if not isinstance(failures, list) or not isinstance(failures[0], dict):
        raise ValueError(_CHANGED)
    first = failures[0]
    result = {"reason": first.get("reason")}
    if result["reason"] in ("missing_path", "value_mismatch"):
        number = first.get("check")
        if type(number) is not int or not 1 <= number <= len(checks):
            raise ValueError(_CHANGED)
        result["check"] = number
    elif result["reason"] != "invalid_json":
        raise ValueError(_CHANGED)
    if "mismatch_rows" in evidence or "length_mismatch" in evidence:
        expected = next(c["equals"] for c in checks if not c["path"])
        if not isinstance(expected, list) or result["reason"] == "invalid_json":
            raise ValueError(_CHANGED)
        if "length_mismatch" in evidence:
            if evidence["length_mismatch"] is not True or "mismatch_rows" in evidence:
                raise ValueError(_CHANGED)
            result["length_mismatch"] = True
        else:
            rows = evidence["mismatch_rows"]
            if (
                not isinstance(rows, list)
                or not 1 <= len(rows) <= 8
                or any(type(n) is not int or not 1 <= n <= len(expected) for n in rows)
                or rows != sorted(set(rows))
                or type(evidence.get("more_rows")) is not bool
            ):
                raise ValueError(_CHANGED)
            result.update(rows=rows, more_rows=evidence["more_rows"])
    return result


def _transport_conflict(stage: Stage, job: Job, observation: Json, http: object) -> bool:
    if observation.get("reported_success") is False:
        return True
    if stage.binding.metered_cli and (
        observation.get("reported_success") is not True
        or observation.get("exit_code") != 0
        or http != 200
        or (validated_executor_usage(job.kind, observation.get("usage")) or {}).get("total_tokens")
        is None
    ):
        return True
    if observation.get("tool_receipt") is not None:
        return True
    return http is not None and (type(http) is not int or not 200 <= http < 300)


def _accepted_settled(row: Json, attempt: Json, state: str, reason: str) -> bool:
    return (
        state == attempt["state"] == "accepted"
        and reason == "verified"
        and attempt["settled_at"] is not None
        and row["events"][-1]["reason"] == reason
    )


def _failed_settled(row: Json, attempt: Json, state: str, reason: str, observation: Json) -> bool:
    return (
        state == attempt["state"] == "failed"
        and reason in QUALITY
        and attempt["settled_at"] is not None
        and row["events"][-1]["reason"] == reason
        and not observation.get("tool_receipt")
        and row["artifact"] is None
    )


def _validate_accepted(
    item: Part, observation: Json, evidence: object, row: Json, body: object
) -> None:
    if (
        not isinstance(body, str)
        or digest(body) != row["artifact_sha256"]
        or digest(body) != observation.get("artifact_sha256")
        or not item.check(body)
        or (item.contract and evidence != acceptance.verify(item.contract, body))
        or observation.get("error")
        or observation.get("tool_receipt") is not None
        or observation.get("reported_success") is False
    ):
        raise ValueError(_CHANGED)


def _validate_rejected(
    item: Part,
    observation: Json,
    evidence: object,
    reason: str,
    body_hash: object,
) -> None:
    if (
        observation.get("error") != ("truncated" if reason == "truncated" else None)
        or (
            reason == "check_failed"
            and (
                not item.contract
                or not isinstance(evidence, dict)
                or evidence.get("passed") is not False
                or not evidence.get("failed")
                or evidence.get("sha256") != digest(item.contract)
            )
        )
        or (
            reason in ("check_failed", "digest_mismatch")
            and (not isinstance(body_hash, str) or not re.fullmatch("[a-f0-9]{64}", body_hash))
        )
        or (reason == "digest_mismatch" and (not item.expected or body_hash == item.expected))
    ):
        raise ValueError(_CHANGED)


@dataclass
class Snapshot:
    plan: Plan
    rows: list[Json] = field(default_factory=list)
    items: list[Json] = field(default_factory=list)
    bodies: dict[str, str] = field(default_factory=dict)
    todo: list[tuple[int, Part, Job, str | None]] = field(default_factory=list)
    input_bytes: int = 0
    registered: bool = False

    def _load_stored(
        self,
        db: sqlite3.Connection,
        ref: sqlite3.Row,
        item: Part,
        stage: Stage,
        job: Job,
    ) -> tuple[Any, Json]:
        task = ref["task"]
        row = Queue._inspect(db, task, show_artifact=True)
        spec = db.execute("SELECT spec,submit_key FROM jobs WHERE task_id=?", (task,)).fetchone()
        if (
            spec is None
            or spec["spec"] != job.serialize()
            or spec["submit_key"] != job.key
            or ref["spec_sha"] != digest(job.serialize())
            or row.get("decision") != _decision(self.plan, item, stage)
            or not row["events"]
            or row["events"][-1]["state"] != row["state"]
        ):
            raise ValueError(_CHANGED)
        return task, row

    def _observe(
        self, db: sqlite3.Connection, ref: sqlite3.Row, item: Part, stage: Stage, job: Job
    ) -> tuple[str, str, Json]:
        task, row = self._load_stored(db, ref, item, stage, job)
        trace: Json = dict(stage=stage.name, task_id=task)
        attempts, state = row["attempts"], row["state"]
        if not attempts and state in ("pending", "cancelled"):
            return ("ready" if state == "pending" else "failed"), state, trace
        if len(attempts) != 1 or attempts[0]["pool"] != job.pool:
            raise ValueError(_CHANGED)
        a = attempts[0]
        observation = a["observation"] or {}
        if not isinstance(observation, dict):
            raise ValueError(_CHANGED)
        http = observation.get("http_status")
        evidence = observation.get("verification") or {}
        body_hash = observation.get("artifact_sha256")
        model_ok = observation.get("model") == job.requested_model
        status, reason, passed, body = self._classify(
            item, stage, job, row, a, observation, evidence, state, http, body_hash, model_ok, trace
        )
        if body is not None:
            self.bodies[item.id] = body
        self.input_bytes += len(job.brief.encode())
        self.rows.append(
            dict(
                part=item.id,
                stage=stage.name,
                pool=job.pool,
                model=job.requested_model,
                model_verified=model_ok,
                kind=job.kind,
                elapsed_ns=a["elapsed_ns"],
                usage=observation.get("usage"),
                passed=passed,
                settled=a["settled_at"] is not None,
                output_cap=stage.binding.max_tokens,
            )
        )
        trace.update(reason=reason, attempt_id=a["attempt_id"])
        return status, reason, trace

    def _classify(
        self,
        item: Part,
        stage: Stage,
        job: Job,
        row: Json,
        attempt: Json,
        observation: Json,
        evidence: Json,
        state: str,
        http: object,
        body_hash: object,
        model_ok: bool,
        trace: Json,
    ) -> tuple[str, str, bool, str | None]:
        reason = attempt["reason"]
        if state in ("running", "cancelling", "uncertain"):
            return (
                ("reconcile" if state == "uncertain" else "running"),
                ("effect_unknown" if state == "uncertain" else state),
                False,
                None,
            )
        if state == "cancelled":
            return "failed", "cancelled", False, None
        if _transport_conflict(stage, job, observation, http):
            return "review", "transport_conflict", False, None
        if attempt["state"] == "review" or state == "review" or not model_ok:
            return (
                "review",
                ("identity_unverified" if not model_ok else "review_required"),
                False,
                None,
            )
        if _accepted_settled(row, attempt, state, reason):
            body = row["artifact"]
            _validate_accepted(item, observation, evidence, row, body)
            return "accepted", reason, True, body
        if _failed_settled(row, attempt, state, reason, observation):
            _validate_rejected(item, observation, evidence, reason, body_hash)
            if reason == "check_failed" and item.contract:
                trace["check"] = _hint(item.contract, evidence)
            return "rejected", reason, False, None
        # A settled transport failure, operator reconciliation, or cancellation
        # never licenses another provider request.
        return "review", "non_quality_stop", False, None

    def read(self, db: sqlite3.Connection) -> None:
        plan = self.plan
        refs = {}
        if db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cascades'"
        ).fetchone():
            current = db.execute("SELECT plan_sha FROM cascades WHERE id=?", (plan.id,)).fetchone()
            if current:
                if current[0] != plan.sha:
                    raise ValueError("cascade_conflict")
                self.registered = True
                refs = {
                    (r["part"], r["stage"]): r
                    for r in db.execute("SELECT * FROM cascade_steps WHERE plan_sha=?", (plan.sha,))
                }
        for item in plan.parts:
            reason = None
            hints: tuple[int, ...] = ()
            trace = []
            state = "failed"
            for index, stage in enumerate(plan.stages):
                job = plan.job(item, stage, reason, hints)
                ref = refs.pop((item.id, stage.name), None)
                if ref is None:
                    self.todo.append((index, item, job, None))
                    state = "ready"
                    break
                state, reason, event = self._observe(db, ref, item, stage, job)
                hints = tuple(event.get("check", {}).get("rows", []))
                trace.append(event)
                if state == "ready":
                    self.todo.append((index, item, job, ref["task"]))
                if state != "rejected":
                    break
            if state == "rejected":
                state = "failed"
            self.items.append(
                dict(
                    id=item.id,
                    state=state,
                    trace=trace,
                    artifact_sha256=digest(self.bodies[item.id])
                    if item.id in self.bodies
                    else None,
                )
            )
        if refs:
            raise ValueError(_CHANGED)
        # Process all first passes before spending scarce budget on the failed parts.
        self.todo.sort(key=lambda t: t[0])

    def _limit(self, cost: Json, stage: Stage, job: Job) -> str | None:
        b = self.plan.budget
        if cost["attempts"] >= b["max_attempts"]:
            return "attempt_limit"
        if cost["output_cap"] + stage.binding.max_tokens > b["max_output_tokens"]:
            return "output_limit"
        if "max_lead_attempts" in b:
            lead = next(s.binding for s in self.plan.stages if s.name == "lead")
            if (job.pool, job.requested_model) == (lead.pool, lead.model):
                group = cost["by_model"].get(lead.pool, {}).get(lead.model, {})
                if group.get("attempts", 0) >= b["max_lead_attempts"]:
                    return "lead_limit"
        if self.input_bytes + len(job.brief.encode()) > b.get("max_input_bytes", 10**9):
            return "input_limit"
        if "stop_after_tokens" in b:
            if cost["total_tokens"] is None:
                return "usage_unknown"
            if cost["total_tokens"] >= b["stop_after_tokens"]:
                return "token_stop"
        return None

    def report(self) -> Json:
        cost = summarize(self.rows)
        plan = self.plan
        next_item = None
        reason = None
        states = {s["state"] for s in self.items}
        state = next((s for s in ("reconcile", "running", "review") if s in states), None)
        if state is None:
            if any(
                x["state"] == "failed"
                and x["trace"]
                and x["trace"][-1].get("reason") not in QUALITY
                for x in self.items
            ):
                state = "failed"
            elif self.todo:
                i, item, job, _ = self.todo[0]
                stage = plan.stages[i]
                reason = self._limit(cost, stage, job)
                state = "blocked" if reason else ("ready" if self.registered else "preview")
                next_item = dict(part=item.id, stage=stage.name, route=stage.binding.route)
            else:
                state = "accepted" if len(self.bodies) == len(self.items) else "failed"
        lead = next((s.binding for s in plan.stages if s.name == "lead"), None)
        return dict(
            schema="agent-dispatch.cascade-report/v1",
            id=plan.id,
            contract_sha256=plan.contract,
            plan_sha256=plan.sha,
            stages=[s.describe() for s in plan.stages],
            lead_identity=dict(pool=lead.pool, model=lead.model) if lead else None,
            budget=plan.budget,
            input_bytes=self.input_bytes,
            cost=cost,
            state=state,
            registered=self.registered,
            blocked_by=reason,
            next=next_item,
            accepted=len(self.bodies),
            parts=self.items,
            savings_verified=False,
        )

    def reserve(self, db: sqlite3.Connection, q: Queue) -> tuple[str, Stage]:
        i, item, job, task = self.todo[0]
        stage = self.plan.stages[i]
        if task:
            return task, stage
        _setup(db)
        if not self.registered:
            db.execute("INSERT INTO cascades VALUES (?,?)", (self.plan.id, self.plan.sha))
        if db.execute("SELECT 1 FROM jobs WHERE submit_key=?", (job.key,)).fetchone():
            raise ValueError("cascade_key_conflict")
        decision = _decision(self.plan, item, stage)
        # Only a new primary worker carries this marker. Replayed JSON, repair and
        # takeover jobs must not turn into independent research observations.
        if i == 0 and stage.name == "worker" and stage.binding.kind == "api":
            decision = InitialApiWorker(decision)
        task = q._submit(db, job, decision=decision)
        db.execute(
            "INSERT INTO cascade_steps VALUES (?,?,?,?,?,NULL)",
            (self.plan.sha, item.id, stage.name, task, digest(job.serialize())),
        )
        return task, stage

    def part(self, name: str) -> Json:
        if name not in self.bodies:
            raise ValueError("cascade_part_unavailable")
        body = self.bodies[name]
        return dict(
            schema="agent-dispatch.cascade-part/v1",
            id=self.plan.id,
            plan_sha256=self.plan.sha,
            part=name,
            state="accepted",
            artifact_sha256=digest(body),
            untrusted_artifact=body,
        )
