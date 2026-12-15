"""Replay a matched A/B/C engineering cohort from explicitly named read-only journals."""

import argparse
import json
import sqlite3
from contextlib import ExitStack
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import acceptance, forecast
from .cascade_plan import QUALITY
from .feedback import FeedbackQueue
from .json_repair import is_repaired
from .local_tools import verified
from .optimization_plan import sha
from .optimizer import _pin
from .private_files import read_regular
from .providers import model_identifier
from .queue import Job, Queue, digest, schema_features
from .routing import identifier
from .token_usage import valid_counter, validated_executor_usage

SCHEMA = "agent-dispatch.delivery/v1"
_INVALID = "invalid_delivery"
_CHANGED = "delivery_evidence_changed"
Json = dict[str, Any]


def _require(condition: object, code: str = _INVALID) -> None:
    if not condition:
        raise ValueError(code)


def _sum(values: list[int | None]) -> int | None:
    if None in values:
        return None
    return sum(v for v in values if v is not None)


@dataclass(frozen=True)
class _Attempt:
    tokens: int | None
    elapsed_ns: int | None
    model_verified: bool
    state: str
    reason: str
    stage: str
    model: str | None
    repaired: bool


@dataclass
class _Work:
    job: Job
    attempts: list[_Attempt]
    accepted: bool
    directed: bool
    host_readings: tuple[int, int] | None = None

    def contract(self) -> tuple[object, ...]:
        j = self.job
        return j.capability, j.brief, j.context, j.vision, j.expected_sha256, j.acceptance

    def can_redo(self) -> bool:
        last = self.attempts[-1]
        return last.state == "failed" and last.reason in QUALITY and last.model_verified


def _accepted(job: Job, row: Json) -> bool:
    """Only complete deterministic checks count, never approvals or model self-reports."""
    last = row["attempts"][-1]
    if row["state"] != "accepted" or last["reason"] != "verified":
        return False
    proof, body = last["observation"], row["artifact"]
    _require(
        isinstance(body, str)
        and digest(body) == row["artifact_sha256"] == proof.get("artifact_sha256")
        and row["events"][-1]["reason"] == "verified",
        _CHANGED,
    )
    http = proof.get("http_status")
    if (
        proof.get("error")
        or proof.get("reported_success") is False
        or proof.get("tool_receipt") is not None
        or (http is not None and (type(http) is not int or not 200 <= http < 300))
        or (job.kind == "cli" and proof.get("exit_code") != 0)
    ):
        return False
    if job.acceptance:
        checks = acceptance.verify(job.acceptance, body)
        _require(checks["passed"] and checks == proof.get("verification"), _CHANGED)
        return bool(checks["complete"])
    if job.expected_sha256:
        _require(job.expected_sha256 == digest(body), _CHANGED)
    if job.kind == "local":
        _require(verified(job.capability, job.brief, body), _CHANGED)
        return True
    return job.expected_sha256 is not None


def _table(db: sqlite3.Connection, name: str) -> bool:
    return (
        db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (name,)).fetchone()
        is not None
    )


@dataclass
class _Reader:
    stack: ExitStack
    paths: dict[str, Path]
    opened: dict[Path, sqlite3.Connection] = field(default_factory=dict)
    jobs: set[str] = field(default_factory=set)
    attempts: set[str] = field(default_factory=set)

    def db(self, alias: str) -> sqlite3.Connection:
        _require(identifier(alias) and alias in self.paths, "delivery_unknown_queue")
        path = self.paths[alias]
        if path not in self.opened:
            try:
                db = self.stack.enter_context(FeedbackQueue(path).read())
            except FileNotFoundError:
                raise ValueError("queue_not_found") from None
            _require(schema_features(db).is_current, "unsupported_db_version")
            self.opened[path] = db
        return self.opened[path]

    def _job(self, db: sqlite3.Connection, key: str, step: sqlite3.Row | None = None) -> _Work:
        rec = db.execute("SELECT task_id,spec FROM jobs WHERE submit_key=?", (key,)).fetchone()
        _require(rec, "delivery_missing_task")
        task = rec["task_id"]
        _require(task not in self.jobs, "delivery_duplicate")
        self.jobs.add(task)
        job = Job(**json.loads(rec["spec"]))
        row = Queue._inspect(db, task, show_artifact=True)
        decision = row.get("decision", {})
        _require(job.key == key and job.serialize() == rec["spec"], _CHANGED)
        _require(not decision.get("probe"), "delivery_probe")
        if step is None:
            _require("cascade" not in decision, "delivery_requires_whole_chain")
        else:
            _require(
                step["task"] == task
                and digest(rec["spec"]) == step["spec_sha"]
                and decision == dict(cascade=step["plan_sha"], part="result", stage=step["stage"]),
                _CHANGED,
            )
        _require(
            row["state"] in ("accepted", "failed", "cancelled") and row["attempts"],
            "delivery_not_terminal",
        )
        _require(
            row["events"][-1]["state"] == row["state"] == row["attempts"][-1]["state"]
            and len(row["attempts"]) <= (2 if job.retry_on_reject and step is None else 1),
            _CHANGED,
        )
        attempts: list[_Attempt] = []
        for i, a in enumerate(row["attempts"]):
            _require(a["attempt_id"] not in self.attempts, "delivery_duplicate")
            self.attempts.add(a["attempt_id"])
            _require(
                a["pool"] == job.pool
                and a["settled_at"] is not None
                and (not i or attempts[0].state == "failed" and attempts[0].reason in QUALITY),
                _CHANGED,
            )
            proof = a["observation"] or {}
            local = job.kind == "local"
            total = (validated_executor_usage(job.kind, proof.get("usage")) or {}).get(
                "total_tokens"
            )
            # A failed CLI may still have a complete upstream meter (e.g. truncation).
            if job.kind == "cli" and total is not None and a["state"] == "accepted":
                _require(
                    proof.get("reported_success") is True
                    and proof.get("http_status") == 200
                    and proof.get("exit_code") == 0
                    and proof.get("tool_receipt") is None,
                    _CHANGED,
                )
            model_ok = (
                model_identifier(job.requested_model) and proof.get("model") == job.requested_model
            )
            repaired = is_repaired(proof)
            if repaired:
                # _inspect also verifies the original content and the repair proof.
                _require(job.repair_json and a["reason"] == "verified", _CHANGED)
            attempts.append(
                _Attempt(
                    0 if local else total,
                    a["elapsed_ns"] if valid_counter(a["elapsed_ns"]) else None,
                    local or model_ok,
                    a["state"],
                    a["reason"],
                    step["stage"] if step else ("repair" if i else "worker"),
                    job.requested_model if model_ok and not local else None,
                    repaired,
                )
            )
        directed = (
            not decision
            or decision.get("pinned") is True
            or len(decision.get("candidates", [])) == 1
        )
        return _Work(job, attempts, _accepted(job, row), directed)

    def direct(self, ref: Json) -> _Work:
        _require(
            isinstance(ref, dict)
            and {"key"} <= ref.keys() <= {"queue", "key"}
            and identifier(ref["key"])
        )
        return self._job(self.db(ref.get("queue", "default")), ref["key"])

    def auto(self, db: sqlite3.Connection, key: str) -> _Work:
        # Derive every stage from the optimized intent. A caller may not name just the last step.
        required = "delivery_optimized_required"
        _require(_table(db, "optimized_plans_v1"), required)
        row = db.execute(
            "SELECT intent FROM optimized_plans_v1 WHERE submit_key=?", (key,)
        ).fetchone()
        _require(row, required)
        intent = row[0]
        pin = _pin(db, key, intent)
        if pin is None:
            raise ValueError(required)
        plan, option = pin["cascade_sha256"], pin["selected"]
        _require(pin["approval"] == sha([intent, plan, option, pin["solo_tokens"]]), _CHANGED)
        _require(
            _table(db, "cascades")
            and db.execute(
                "SELECT 1 FROM cascades WHERE id=? AND plan_sha=?", ("opt-" + intent[:56], plan)
            ).fetchone(),
            "delivery_not_terminal",
        )
        steps = db.execute(
            "SELECT * FROM cascade_steps WHERE plan_sha=? ORDER BY rowid", (plan,)
        ).fetchall()
        _require(steps and len(steps) <= 3, _CHANGED)
        work = None
        for i, step in enumerate(steps):
            stage = step["stage"]
            _require(stage == option["stages"][i] and step["part"] == "result", _CHANGED)
            job_key = "cs-" + sha([plan, "result", stage])[:60]
            part = self._job(db, job_key, step)
            j = part.job
            _require(
                j.route == option["lead_route" if stage == "lead" else "route"]
                and j.pool == pin["pool"]
                and j.kind in ("api", "cli")
                and j.context is None
                and j.vision is None,
                _CHANGED,
            )
            if work is None:
                work = part
            else:
                _require(
                    work.can_redo()
                    and j.capability == work.job.capability
                    and j.acceptance == work.job.acceptance
                    and j.expected_sha256 == work.job.expected_sha256
                    and j.brief.startswith(work.job.brief + "\n\nIndependent check: "),
                    _CHANGED,
                )
                work.attempts.extend(part.attempts)
                work.accepted = part.accepted
        if work is None:
            raise ValueError(_CHANGED)
        # The forecast binds independently stored counts and the terminal outcome to this plan.
        group, saved = forecast._get(db, pin["approval"])
        attempts = work.attempts
        _require(
            group == option["cohort"]
            and saved["state"] == attempts[-1].state
            and saved["attempts"] == len(attempts)
            and saved["actual_external_tokens"] == _sum([a.tokens for a in attempts])
            and saved["failed_attempts"] == sum(a.state != "accepted" for a in attempts)
            and saved["repairs"] == sum(a.stage == "repair" for a in attempts)
            and saved["takeovers"] == sum(a.stage == "lead" for a in attempts)
            and (work.accepted or len(steps) == len(option["stages"])),
            _CHANGED,
        )
        if saved["coordination_tokens"] is not None:
            work.host_readings = (saved["coordination_tokens"], saved["acceptance_tokens"])
        return work


def _host(
    reader: _Reader, host: object
) -> tuple[list[_Attempt] | None, list[_Attempt] | None, bool]:
    if host == "script":
        return [], [], True
    _require(
        host is None or isinstance(host, dict) and host.keys() <= {"coordination", "acceptance"}
    )

    def reads(role: str) -> list[_Work] | None:
        if not isinstance(host, dict) or role not in host:
            return None
        refs = host[role]
        _require(isinstance(refs, list) and len(refs) <= 16)
        return [reader.direct(ref) for ref in refs]

    def attempts(items: list[_Work] | None) -> list[_Attempt] | None:
        return None if items is None else [a for task in items for a in task.attempts]

    coord, check = reads("coordination"), reads("acceptance")
    valid = coord is not None and check is not None and all(w.accepted for w in coord + check)
    return attempts(coord), attempts(check), valid


def _tokens(attempts: list[_Attempt] | None) -> int | None:
    return None if attempts is None else _sum([a.tokens for a in attempts])


def _arm_primary(
    reader: _Reader, role: str, spec: Json, retained: bool, alias: str
) -> _Work | None:
    if retained:
        _require(
            role == "C" and spec["retained"] is True and "key" not in spec and identifier(alias)
        )
        return None
    key = spec.get("key", "")
    _require(identifier(key))
    db = reader.db(alias)
    return reader.auto(db, key) if role == "C" else reader._job(db, key)


def _arm_redo(reader: _Reader, role: str, spec: Json, primary: _Work | None) -> _Work | None:
    if "redo" not in spec:
        return None
    _require(role != "A" and (primary is None or primary.can_redo()), "delivery_invalid_redo")
    redo = reader.direct(spec["redo"])
    _require(not primary or primary.contract() == redo.contract(), "delivery_case_mismatch")
    return redo


def _check_host_readings(
    primary: _Work | None, coord: list[_Attempt] | None, review: list[_Attempt] | None
) -> None:
    if not primary or not primary.host_readings:
        return
    for stored, measured in zip(
        primary.host_readings, (_tokens(coord), _tokens(review)), strict=True
    ):
        _require(measured is None or measured == stored, "delivery_host_conflict")


def _arm_main_tokens(
    role: str,
    executor: list[_Attempt],
    all_attempts: list[_Attempt],
    main_model: str | None,
    complete: bool,
    total: int | None,
) -> int | None:
    if role == "A":
        main_model = executor[0].model
    if main_model is None or not complete or total is None:
        return None
    return _tokens([a for a in all_attempts if a.model == main_model])


def _arm_complete(attempts: list[_Attempt]) -> bool:
    return bool(attempts) and all(a.model_verified for a in attempts)


def _arm_assigned(primary: _Work | None, role: str) -> bool:
    return bool(primary and (role == "C" or primary.directed))


def _arm_first_pass(primary: _Work | None, executor: list[_Attempt]) -> bool:
    return bool(primary and primary.accepted and len(executor) == 1 and not executor[0].repaired)


def _arm_json_repairs(attempts: list[_Attempt]) -> int:
    return sum(a.repaired for a in attempts)


def _arm_comparable(
    accepted: bool, total: int | None, complete: bool, assigned: bool, host_ok: bool
) -> bool:
    return accepted and total is not None and complete and assigned and host_ok


def _arm_role_attempts(attempts: list[_Attempt] | None) -> int | None:
    return len(attempts) if attempts is not None else None


def _arm_stage_tokens(attempts: list[_Attempt], stage: str) -> int | None:
    return _tokens([a for a in attempts if a.stage == stage])


def _arm_stage_count(attempts: list[_Attempt], stage: str) -> int:
    return sum(a.stage == stage for a in attempts)


def _arm_elapsed(attempts: list[_Attempt]) -> int | None:
    return _sum([a.elapsed_ns for a in attempts]) if attempts else None


def _arm_metered(attempts: list[_Attempt]) -> int:
    return sum(a.tokens is not None for a in attempts)


def _arm_known_tokens(attempts: list[_Attempt]) -> int | None:
    if not any(a.tokens is not None for a in attempts):
        return None
    return sum(a.tokens or 0 for a in attempts)


def _arm(
    reader: _Reader, role: str, spec: Json, main_model: str | None
) -> tuple[Json, _Work | None]:
    _require(isinstance(spec, dict) and spec.keys() <= {"key", "queue", "host", "retained", "redo"})
    alias = spec.get("queue", "default")
    retained = "retained" in spec
    primary = _arm_primary(reader, role, spec, retained, alias)
    redo = _arm_redo(reader, role, spec, primary)
    coord, review, host_ok = _host(reader, spec.get("host"))
    executor = primary.attempts if primary else []
    extra = redo.attempts if redo else []
    all_attempts = executor + extra + (coord or []) + (review or [])
    final = redo or primary
    failed = [a for a in all_attempts if a.state != "accepted"]
    accepted = bool(final and final.accepted)
    costs = dict(
        executor_tokens=_tokens(executor),
        coordination_tokens=_tokens(coord),
        acceptance_tokens=_tokens(review),
        redo_tokens=_tokens(extra),
    )
    _check_host_readings(primary, coord, review)
    total = _sum(list(costs.values())) if final else None
    complete = _arm_complete(all_attempts)
    # Retention is a host declaration. Without an optimizer pin it cannot prove a routing gain.
    assigned = _arm_assigned(primary, role)
    # Match A's verified model across *all* roles. Changing an API client, stage
    # or pool must never by itself earn a main-model saving.
    main_tokens = _arm_main_tokens(role, executor, all_attempts, main_model, complete, total)
    stats: Json = dict(
        retained=retained,
        first_pass=_arm_first_pass(primary, executor),
        json_repairs=_arm_json_repairs(all_attempts),
        main_model_tokens=main_tokens,
        accepted=accepted,
        assignment_verified=assigned,
        models_verified=complete,
        host_checks_passed=host_ok,
        comparable=_arm_comparable(accepted, total, complete, assigned, host_ok),
        attempts=len(all_attempts),
        executor_attempts=len(executor),
        failed_attempts=len(failed),
        failed_tokens=_tokens(failed),
        coordination_attempts=_arm_role_attempts(coord),
        acceptance_attempts=_arm_role_attempts(review),
        repair_tokens=_arm_stage_tokens(executor, "repair"),
        takeover_tokens=_arm_stage_tokens(executor, "lead"),
        repairs=_arm_stage_count(executor, "repair"),
        takeovers=_arm_stage_count(executor, "lead"),
        redo_attempts=len(extra),
        host_redo=bool(redo),
        elapsed_ns=_arm_elapsed(all_attempts),
        metered_attempts=_arm_metered(all_attempts),
        known_tokens=_arm_known_tokens(all_attempts),
        total_tokens=total,
        **costs,
    )
    return stats, primary or redo


def _delta(base: Json, auto: Json) -> Json:
    comparable = base["comparable"] and auto["comparable"]
    initial = base["total_tokens"]
    change = auto["total_tokens"] - initial if comparable else None
    return dict(
        comparable=comparable,
        total_tokens_delta=change,
        reduction_ratio=-change / initial if change is not None and initial else None,
    )


def _paired(arms: Json) -> Json:
    return {**arms, **{f"C_vs_{name}": _delta(arms[name], arms["C"]) for name in "AB"}}


def _totals(rows: list[Json]) -> Json:
    result = {
        key: _sum([r[key] for r in rows]) for key in rows[0] if type(rows[0][key]) is not bool
    }
    if any(r["known_tokens"] is not None for r in rows):
        result["known_tokens"] = sum(r["known_tokens"] or 0 for r in rows)
    for key in ("accepted", "first_pass", "retained", "host_redo"):
        result[key] = sum(r[key] for r in rows)
    for key in ("assignment_verified", "models_verified", "host_checks_passed", "comparable"):
        result[key] = all(r[key] for r in rows)
    return result


def _compare(data: object, reader: _Reader) -> Json:
    if not isinstance(data, dict) or data.keys() != {"schema", "cases"} or data["schema"] != SCHEMA:
        raise ValueError(_INVALID)
    _require(isinstance(data["cases"], list) and 1 <= len(data["cases"]) <= 256)
    ids: set[str] = set()
    cases = []
    for item in data["cases"]:
        _require(
            isinstance(item, dict)
            and item.keys() == {"id", "A", "B", "C"}
            and identifier(item["id"])
        )
        _require(item["id"] not in ids, "delivery_duplicate")
        ids.add(item["id"])
        arms: Json = {}
        contracts = set()
        main_model = None
        for role in "ABC":
            arms[role], work = _arm(reader, role, item[role], main_model)
            if work:
                contracts.add(work.contract())
                if role == "A" and arms[role]["models_verified"]:
                    main_model = work.attempts[0].model
        _require(len(contracts) == 1, "delivery_case_mismatch")
        cases.append(dict(id=item["id"], **_paired(arms)))
    totals = _paired({k: _totals([c[k] for c in cases]) for k in "ABC"})
    return dict(
        schema="agent-dispatch.delivery-report/v1",
        case_count=len(cases),
        cases=cases,
        totals=totals,
        human_ms=None,
        subscription_debit=None,
        measured_cost=None,
    )


def compare(data: object, queues: dict[str, Path]) -> Json:
    """Read one snapshot per journal. Aliases never resolve paths from the manifest."""
    _require(
        len(queues) <= 32 and all(identifier(k) and isinstance(v, Path) for k, v in queues.items())
    )
    with ExitStack() as stack:
        try:
            return _compare(data, _Reader(stack, queues))
        except (TypeError, IndexError, KeyError, AttributeError, OverflowError, RecursionError):
            raise ValueError(_CHANGED) from None


def add_delivery_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser("delivery", help="只读复算同题独做、宿主指定、自动委派与宿主补做")
    cmd.add_argument("file", type=Path)
    cmd.add_argument(
        "--queue",
        action="append",
        default=[],
        metavar="NAME=DB",
        help="绑定只读任务库，可多次指定。default 对应全局 --db",
    )


def from_manifest(file: Path, db: Path, bindings: list[str]) -> Json:
    """Use identical input validation and evidence replay for every comparison view."""
    queues = {"default": db}
    for raw in bindings:
        name, _, path = raw.partition("=")
        _require(identifier(name) and name not in queues and path, "invalid_delivery_queue")
        queues[name] = Path(path)
    try:
        data = acceptance._json(read_regular(file, 1024 * 1024, _INVALID).decode())
    except (ValueError, RecursionError, OverflowError):
        raise ValueError(_INVALID) from None
    return compare(data, queues)


def delivery_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "delivery":
        return None
    return from_manifest(args.file, args.db, args.queue), True
