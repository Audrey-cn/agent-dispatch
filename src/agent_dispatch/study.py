"""Prospective registration for trial/v1. No execution, credentials or uploads."""

import argparse
import hashlib
import os
from collections import Counter
from pathlib import Path
from typing import Any
from uuid import uuid4

from .feedback import FeedbackQueue
from .http_api import _decode_json
from .private_files import encode_json, read_regular, write_new
from .queue import digest
from .routing import identifier
from .study_store import Journal, open_journal
from .trials import _TARGET, _Trial, evaluate

Json = dict[str, Any]
_SCHEMA = "agent-dispatch.study/v1"
_MODE = "host_directed"


def add_study_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    group = commands.add_parser("study", help="预登记、逐臂记录并复算连续 A/B/C 试点")
    actions = group.add_subparsers(dest="study_action", required=True)
    for kind, description in (
        ("init", "建立独立私有试点库并锁定来源、单位和队列"),
        ("add", "登记下一个空案例或排除原因"),
        ("record", "记录下一臂，C 必须提供同一队列的已结束工单"),
        ("status", "显示登记进度、暂停原因和下一臂"),
        ("review", "按当前暂停摘要确认已复核，恢复后续登记"),
        ("report", "从原队列核对证据并复算完整案例"),
        ("diagnose", "按任务类型核对三组通过组合、失败开销和回退序号"),
        ("export", "另存 trial/v1 私有快照，包含已登记的部分结果"),
    ):
        parser = actions.add_parser(kind, help=description)
        parser.add_argument("study", type=Path)
        if kind == "record":
            parser.add_argument("case_id")
            parser.add_argument("--manual-criterion", help="仅人工验收时确认原标准 SHA-256")
        if kind in ("init", "add", "record"):
            parser.add_argument("file", type=Path)
        if kind == "review":
            parser.add_argument("--resume", required=True)
            parser.add_argument("--reason", required=True, help="复核原因代号，禁止正文或凭据")
        if kind == "export":
            parser.add_argument("output", type=Path)


def _read(path: Path, kib: int) -> Json:
    try:
        value = _decode_json(read_regular(path, kib * 1024, "study_invalid"))
        if isinstance(value, dict):
            return value
    except (ValueError, RecursionError):
        pass
    raise ValueError("study_invalid")


def _plan(trial: Json) -> Json:
    try:
        # trial/v1 needs at least one item to validate the fields. Validate
        # empty-batch settings without persisting or counting a placeholder.
        probe = (
            trial if trial["cases"] else {**trial, "cases": [{"id": "check", "excluded": "other"}]}
        )
        return evaluate(probe, db=None, plan=True)
    except ValueError as error:
        # An empty pilot and a prefix of exclusions are valid registrations.
        if str(error) != "trial_empty":
            raise
        excluded = Counter(case["excluded"] for case in trial["cases"])
        return {"plan": [], "completed": 0, "target": _TARGET, "excluded": dict(excluded)}


def _init(file: Path, queue_id: str) -> Json:
    config = _read(file, 8)
    if (
        config.pop("schema", None) != _SCHEMA
        or config.pop("b_mode", _MODE) != _MODE
        or "cases" in config
    ):
        raise ValueError("study_invalid")
    trial = {**config, "schema": "agent-dispatch.trial/v1", "cases": []}
    _plan(trial)
    return {
        "kind": "init",
        "trial": trial,
        "queue": queue_id,
        "nonce": uuid4().hex,
        "b_mode": _MODE,
    }


def _evidence(db: Path, case: Json, row: Json, key: str, since: float, manual: str | None) -> Json:
    # Use the same linked-arm checks for C in any position, including partial
    # BCA and CAB groups that cannot yet be passed to trial report.
    queue = FeedbackQueue(db)
    verifier = _Trial("", [], {}, queue, False)
    task = row["task_id"]
    accepted, _ = verifier.linked(case, task)
    observed = verifier.evidence[0]
    if observed["criterion_matched"]:
        if manual is not None:
            raise ValueError("study_unexpected_manual")
    elif manual != case["acceptance_sha256"]:
        raise ValueError("study_manual_required")
    with queue._connect() as conn:
        job = conn.execute(
            "SELECT submit_key,created_at,spec,artifact_sha256,artifact FROM jobs WHERE task_id=?",
            (task,),
        ).fetchone()
    if job["submit_key"] != key or job["created_at"] < since:
        raise ValueError("study_wrong_submission")
    evidence = dict(job)
    artifact = evidence.pop("artifact")
    if accepted and (not isinstance(artifact, str) or digest(artifact) != job["artifact_sha256"]):
        raise ValueError("study_evidence_changed")
    return {
        "accepted": accepted,
        "key": key,
        "since": since,
        "manual": manual,
        "sha256": hashlib.sha256(encode_json([evidence, observed])).hexdigest(),
    }


class _Study:
    def __init__(self, journal: Journal, db: Path, queue_id: str):
        self.journal = journal
        self.db = db
        initial = journal.events[0]
        if initial["queue"] != queue_id:
            raise ValueError("study_wrong_queue")
        if initial.get("b_mode", _MODE) != _MODE:
            raise ValueError("study_corrupt")
        self.trial: Json = {**initial["trial"], "cases": []}
        self.cases: list[Json] = self.trial["cases"]
        self.times: dict[str, Json] = {}
        self.paused: Json | None = None
        self.evidence: dict[str, Json] = {}
        self.reviews: list[Json] = []
        for event in journal.events[1:]:
            if event["kind"] == "add":
                case = event["case"].copy()
                if "arms" in case:
                    case["arms"] = []
                    self.times[case["id"]] = {"registered_at": event["at"], "recorded_at": {}}
                self.cases.append(case)
            elif event["kind"] == "record":
                self.cases[-1]["arms"].append(event["row"])
                times = self.times[self.cases[-1]["id"]]
                times["recorded_at"][event["row"]["arm"]] = event["at"]
                if event["evidence"]:
                    self.evidence[self.cases[-1]["id"]] = event["evidence"]
                self.paused = event["pause"]
            elif event["kind"] == "review" and self.paused:
                self.reviews.append(
                    {
                        **self.paused,
                        "reason": event["reason"],
                        "at": event["at"],
                        "review_sha256": event["reviewed"],
                    }
                )
                self.paused = None
            else:
                raise ValueError("study_corrupt")
        self.plan = _plan(self.trial)

    def verify(self) -> None:
        for case in self.cases:
            for row in case.get("arms", []):
                if row["arm"] == "C":
                    proof = self.evidence[case["id"]]
                    if (
                        _evidence(self.db, case, row, proof["key"], proof["since"], proof["manual"])
                        != proof
                    ):
                        raise ValueError("study_evidence_changed")

    def pending(self) -> Json | None:
        if self.paused or self.plan["completed"] == len(self.plan["plan"]):
            return None
        info = self.plan["plan"][-1]
        arm = info["order"][info["recorded"]]
        result = {"case": info["id"], "arm": arm, "contract_sha256": info["contract_sha256"]}
        if arm == "C":
            result["submission_key"] = "study-" + self.journal.head[:32]
        return result

    def status(self) -> Json:
        pending = self.pending()
        full = self.plan["completed"] == _TARGET or (len(self.cases) == 200 and not pending)
        action = "review" if self.paused else "record" if pending else "closed" if full else "add"
        return {
            "schema": "agent-dispatch.study-status/v1",
            "cohort": self.trial["cohort"],
            "b_mode": _MODE,
            "main_unit": self.trial["main_unit"],
            "currencies": self.trial["currencies"],
            "pools": self.trial["pools"],
            **{k: self.plan[k] for k in ("completed", "target", "excluded")},
            "plan": [{**info, **self.times[info["id"]]} for info in self.plan["plan"]],
            "admitted": len(self.plan["plan"]),
            "next_action": action,
            "next": pending,
            "paused": {**self.paused, "review_sha256": self.journal.head} if self.paused else None,
            "reviews": self.reviews,
            "journal_sha256": self.journal.head,
            "savings_verified": False,
        }

    def _regression(self, case: Json) -> bool:
        passed = {
            r["arm"]: (not r["errors"])
            and (self.evidence[case["id"]]["accepted"] if r["arm"] == "C" else r["accepted"])
            for r in case["arms"]
        }
        return passed.get("C") is False and any(passed.values())

    def record(self, args: argparse.Namespace) -> Json:
        expected = self.pending()
        if not expected or expected["case"] != args.case_id:
            raise ValueError("study_wrong_case")
        case = self.cases[-1]
        prior = self._regression(case)
        row = _read(args.file, 30)
        case["arms"].append(row)
        _plan(self.trial)
        proof = None
        if expected["arm"] == "C":
            if "task_id" not in row:
                raise ValueError("study_task_required")
            proof = _evidence(
                self.db,
                case,
                row,
                expected["submission_key"],
                self.journal.at,
                args.manual_criterion,
            )
            self.evidence[case["id"]] = proof
        elif args.manual_criterion is not None:
            raise ValueError("study_unexpected_manual")
        causes = list(row["errors"])
        if not prior and self._regression(case):
            causes.append("regression")
        pause = None
        if causes:
            pause = {"case": case["id"], "arm": row["arm"], "causes": causes}
        return {"kind": "record", "row": row, "evidence": proof, "pause": pause}

    def change(self, args: argparse.Namespace) -> Json:
        if args.study_action == "review":
            if not self.paused or args.resume != self.journal.head or not identifier(args.reason):
                raise ValueError("study_review_required")
            return {"kind": "review", "reason": args.reason, "reviewed": args.resume}
        if self.paused:
            raise ValueError("study_paused")
        if args.study_action == "add":
            if self.pending():
                raise ValueError("study_incomplete")
            if self.plan["completed"] == _TARGET:
                raise ValueError("trial_size")
            case = _read(args.file, 2)
            if "excluded" not in case and case.get("arms") != []:
                raise ValueError("study_empty_arms_required")
            self.cases.append(case)
            _plan(self.trial)
            return {"kind": "add", "case": case}
        return self.record(args)

    def report(self, *, diagnose: bool = False) -> Json:
        complete = [c for c in self.cases if "excluded" in c or len(c["arms"]) == 3]
        report = None
        if self.plan["completed"]:
            report = evaluate(
                {**self.trial, "cases": complete}, db=self.db, plan=False, diagnose=diagnose
            )
        if diagnose:
            status = self.status()
            return {
                "schema": "agent-dispatch.study-diagnosis/v1",
                **{
                    key: status[key]
                    for key in (
                        "cohort",
                        "b_mode",
                        "main_unit",
                        "currencies",
                        "pools",
                        "completed",
                        "target",
                        "excluded",
                        "admitted",
                        "journal_sha256",
                        "savings_verified",
                    )
                },
                "pending": status["admitted"] - status["completed"],
                "paused": self.paused is not None,
                "reviews": len(self.reviews),
                "decision": report["decision"] if report else None,
                "by_capability": report["by_capability"] if report else [],
            }
        return {
            **self.status(),
            "schema": "agent-dispatch.study-report/v1",
            "report": report,
        }


def _separate_files(*paths: Path) -> None:
    # Never create an export or another database where SQLite expects its
    # rollback log or shared state, even before the queue has been provisioned.
    reserved: set[str] = set()
    for path in paths:
        if path.drive.startswith("\\"):
            raise ValueError("study_unsafe_path")
        name = os.path.normcase(str(path.resolve()))
        names = {name + suffix for suffix in ("", "-journal", "-shm", "-wal")}
        if names & reserved:
            raise ValueError("study_wrong_database")
        reserved.update(names)


def study_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "study":
        return None
    action = args.study_action
    db = args.db
    _separate_files(db, args.study)
    queue_id = digest(os.path.normcase(str(db.resolve())))
    create = action == "init"
    initial = _init(args.file, queue_id) if create else None
    write = action in ("init", "add", "record", "review")
    with open_journal(args.study, create=create, write=write) as journal:
        if initial:
            journal.append(initial)
        study = _Study(journal, db, queue_id)
        if action == "status" or create:
            return study.status(), True
        study.verify()
        if action in ("report", "diagnose"):
            return study.report(diagnose=action == "diagnose"), True
        if action == "export":
            if not study.plan["plan"]:
                raise ValueError("trial_empty")
            _separate_files(db, args.study, args.output)
            write_new(args.output, study.trial)
            return {**study.status(), "saved": True}, True
        event = study.change(args)
        journal.append(event)
        return _Study(journal, db, queue_id).status(), True
