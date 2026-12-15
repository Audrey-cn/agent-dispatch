"""Read-only, contract-pinned A/B/C trial accounting. No executor or scheduler calls."""

import argparse
import hashlib
import re
from collections import Counter
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import Any

from .acceptance import summary as acceptance_summary
from .comparison import _side
from .feedback import FeedbackQueue
from .http_api import _decode_json
from .private_files import encode_json, read_regular, write_bytes
from .queue import digest
from .routing import identifier

Json = dict[str, Any]
_SCHEMA = "agent-dispatch.trial/v1"
_ORDERS = ("ABC", "BCA", "CAB")
_TARGET = 20
_EXCLUSIONS = (
    "non_replayable",
    "privacy",
    "irreversible",
    "missing_baseline",
    "contract_changed",
    "other",
)
_SEVERE = ("severe_omission", "outside_scope", "duplicate_effect")
_CASE_KEYS = {
    "id",
    "capability",
    "baseline",
    "brief_sha256",
    "permissions_sha256",
    "acceptance_sha256",
    "arms",
}
_ARM_KEYS = {
    "arm",
    "contract_sha256",
    "errors",
    "takeover",
    "repaired",
    "effect",
    "within_budget",
    "elapsed_ms",
    "human_ms",
    "costs",
}


def add_trial_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    group = commands.add_parser("trial", help="只读核对 20 组 A/B/C 配对计划与成本")
    actions = group.add_subparsers(dest="trial_action", required=True)
    for action, help_text in (
        ("plan", "计算轮换顺序和合同摘要，不打开队列"),
        ("report", "仅汇总已完成的配对，按需只读核对 C 工单"),
    ):
        actions.add_parser(action, help=help_text).add_argument("file", type=Path)
    record = actions.add_parser("record", help="按顺序追加一条已核对结果，仅另存新文件")
    record.add_argument("file", type=Path)
    record.add_argument("--case", required=True)
    record.add_argument("--arm", type=Path, required=True)
    record.add_argument("--output", type=Path, required=True)


def _read(path: Path) -> object:
    try:
        return _decode_json(read_regular(path, 2 * 1024 * 1024, "trial_invalid"))
    except (ValueError, RecursionError):
        raise ValueError("trial_invalid") from None


def trial_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "trial":
        return None
    data = _read(args.file)
    if args.trial_action == "record":
        evaluate(data, db=None, plan=True)
        if not isinstance(data, dict):
            raise ValueError("trial_invalid")
        for case in data["cases"]:
            if case["id"] == args.case and "arms" in case:
                case["arms"].append(_read(args.arm))
                result = evaluate(data, db=None, plan=True)
                encoded = encode_json(data)
                _require(len(encoded) <= 2 * 1024 * 1024)
                write_bytes(args.output, encoded)
                return {**result, "saved": True}, True
        raise ValueError("trial_case")
    return evaluate(data, db=args.db, plan=args.trial_action == "plan"), True


def _require(condition: object, code: str = "trial_invalid") -> None:
    if not condition:
        raise ValueError(code)


def _number(value: object) -> bool:
    return type(value) is int and 0 <= value < 2**53


def _hash(value: object) -> bool:
    return isinstance(value, str) and bool(re.fullmatch("[a-f0-9]{64}", value))


def _sum(values: list[int | None]) -> int | None:
    if not values or None in values:
        return None
    return sum(v for v in values if v is not None)


@dataclass
class _Trial:
    cohort: str
    fields: list[str]
    units: Json
    queue: FeedbackQueue | None
    plan: bool
    seen: set[str] = field(default_factory=set)
    tasks: set[str] = field(default_factory=set)
    inputs: set[bytes] = field(default_factory=set)
    evidence: list[Json] = field(default_factory=list)

    def linked(self, case: Json, task: str) -> tuple[bool, int]:
        _require(
            isinstance(task, str) and re.fullmatch("[a-f0-9]{32}", task) and task not in self.tasks,
            "trial_task_conflict",
        )
        self.tasks.add(task)
        if self.plan:
            # Planning validates references but never opens the database.
            return False, 0
        if self.queue is None or not self.queue.path.is_file():
            raise ValueError("trial_queue_required")
        job = self.queue.get_job(task)
        criterion = (
            acceptance_summary(job.acceptance)["sha256"] if job.acceptance else job.expected_sha256
        )
        _require(
            job.capability == case["capability"]
            and digest(job.brief) == case["brief_sha256"]
            and (digest(job.context) if job.context is not None else None)
            == case.get("context_sha256")
            and (digest(job.vision) if job.vision is not None else None)
            == case.get("vision_sha256")
            and (criterion is None or criterion == case["acceptance_sha256"]),
            "trial_contract",
        )
        try:
            record = _side(self.queue, task, job)
        except ValueError as exc:
            if str(exc) == "comparison_probe":
                raise ValueError("trial_probe") from None
            raise ValueError("trial_unsettled") from None
        self.evidence.append(
            {
                "case": case["id"],
                "state": record["state"],
                "attempts": record["attempts"],
                "executor_tokens": record["usage"]["total_tokens"],
                "known_executor_tokens": record["observed"].get("total_tokens"),
                "measured_attempts": record["coverage"].get("total_tokens", 0),
                "executor_elapsed_ns": record["elapsed_ns"],
                "model_mismatches": record["model_mismatches"],
                "criterion_matched": criterion is not None,
                **({"locally_repaired": True} if record.get("locally_repaired") else {}),
            }
        )
        return record["accepted"], record["attempts"]

    def charges(self, rows: object) -> tuple[Json, Json, int]:
        _require(isinstance(rows, list) and len(rows) <= 512)
        if not isinstance(rows, list):
            raise ValueError("trial_invalid")
        unique: dict[str, Json] = {}
        for row in rows:
            _require(
                isinstance(row, dict) and row.keys() == {"id", "values"} and identifier(row["id"])
            )
            key, values = row["id"], row["values"]
            _require(
                isinstance(values, dict)
                and values.keys() <= set(self.fields)
                and all(v is None or _number(v) for v in values.values())
            )
            _require(
                key not in self.seen and unique.setdefault(key, values) == values,
                "trial_request_conflict",
            )
        self.seen.update(unique)
        metrics = {k: _sum([v.get(k) for v in unique.values()]) for k in self.fields}
        known = {
            k: _sum([v[k] for v in unique.values() if v.get(k) is not None]) for k in self.fields
        }
        return metrics, known, len(rows) - len(unique)

    def arm(self, case: Json, row: Json, arm: str, contract: str) -> Json:
        _require(isinstance(row, dict) and row.get("arm") == arm, "trial_order")
        _require(row.get("contract_sha256") == contract, "trial_contract")
        linked = "task_id" in row
        _require(row.keys() == _ARM_KEYS | ({"task_id"} if linked else {"attempts", "accepted"}))
        if linked:
            _require(arm == "C")
            accepted, attempts = self.linked(case, row["task_id"])
        else:
            accepted, attempts = row["accepted"], row["attempts"]
            _require(type(accepted) is bool and _number(attempts) and 1 <= attempts <= 10000)
        errors = row["errors"]
        _require(
            isinstance(errors, list)
            and all(e in _SEVERE for e in errors)
            and len(errors) == len(set(errors))
        )
        _require(type(row["takeover"]) is bool and type(row["repaired"]) is bool)
        _require(row["within_budget"] is None or type(row["within_budget"]) is bool)
        _require(row["effect"] in ("none", "simulated", "real"))
        _require(self.cohort == "real" or row["effect"] != "real")
        costs, known, removed = self.charges(row["costs"])
        for name in ("elapsed_ms", "human_ms"):
            _require(row[name] is None or _number(row[name]))
            costs[name] = known[name] = row[name]
        passed = accepted and not errors
        repaired = row["repaired"] or (
            linked and not self.plan and bool(self.evidence[-1].get("locally_repaired"))
        )
        return {
            "accepted": passed,
            "attempts": attempts,
            "errors": errors,
            "takeover": row["takeover"],
            "repaired": repaired,
            "budget": row["within_budget"],
            "first_pass": passed and attempts == 1 and not row["takeover"] and not repaired,
            "metrics": costs,
            "known": known,
            "duplicates": removed,
        }

    def case(self, case: Json, index: int) -> tuple[Json, Json]:
        _require(_CASE_KEYS <= case.keys() <= _CASE_KEYS | {"context_sha256", "vision_sha256"})
        _require(identifier(case["capability"]) and identifier(case["baseline"]))
        _require(all(_hash(v) for k, v in case.items() if k.endswith("_sha256")))
        arms = case["arms"]
        _require(isinstance(arms, list) and len(arms) <= 3)
        _require(self.plan or len(arms) == 3, "trial_incomplete")
        order = _ORDERS[index % 3]
        body = {k: v for k, v in case.items() if k != "arms"}
        identity = encode_json({k: v for k, v in body.items() if k != "id"})
        _require(identity not in self.inputs, "trial_duplicate")
        self.inputs.add(identity)
        contract = hashlib.sha256(
            encode_json({"cohort": self.cohort, "order": order, "case": body, "units": self.units})
        ).hexdigest()
        parsed = {
            name: self.arm(case, row, name, contract)
            for name, row in zip(order, arms, strict=False)
        }
        effects = [r["effect"] for r in arms]
        _require(
            effects.count("real") <= 1 and ("none" not in effects or set(effects) == {"none"}),
            "trial_effect",
        )
        return {
            "id": case["id"],
            "capability": case["capability"],
            "order": order,
            "contract_sha256": contract,
            "recorded": len(parsed),
        }, parsed


def _summary(rows: list[Json], fields: list[str]) -> Json:
    accepted = sum(r["accepted"] for r in rows)
    metrics = {}
    for name in fields:
        values = [r["metrics"][name] for r in rows]
        total = _sum(values)
        observed = [r["known"][name] for r in rows]
        metrics[name] = {
            "total": total,
            "known_total": _sum([v for v in observed if v is not None]),
            "missing_ratio": values.count(None) / len(values),
            "per_accepted": total / accepted if total is not None and accepted else None,
        }
    return {
        "accepted": accepted,
        "failed": len(rows) - accepted,
        "first_pass": sum(r["first_pass"] for r in rows),
        "attempts": sum(r["attempts"] for r in rows),
        "takeovers": sum(r["takeover"] for r in rows),
        "repairs": sum(r["repaired"] for r in rows),
        "severe_errors": dict(Counter(e for r in rows for e in r["errors"])),
        "over_budget": sum(r["budget"] is False for r in rows),
        "budget_unknown": sum(r["budget"] is None for r in rows),
        "duplicates_removed": sum(r["duplicates"] for r in rows),
        "metrics": metrics,
    }


def _pair(cases: list[Json], other: str, fields: list[str]) -> Json:
    shared = [(c[other], c["C"]) for c in cases if c[other]["accepted"] and c["C"]["accepted"]]
    changes = {}
    for name in fields:
        baseline = _sum([left["metrics"][name] for left, _ in shared])
        candidate = _sum([right["metrics"][name] for _, right in shared])
        changes[name] = None if baseline is None or candidate is None else candidate - baseline
    return {"joint_pass": len(shared), "totals_delta": changes}


def _main_reduction(summaries: dict[str, Json]) -> Fraction | None:
    # Keep exact ratios until the decision is made, even at the 40% boundary.
    a, c = summaries["A"], summaries["C"]
    base, used = (arm["metrics"]["main"]["total"] for arm in (a, c))
    if not base or used is None or not a["accepted"] or not c["accepted"]:
        return None
    return 1 - Fraction(used * a["accepted"], base * c["accepted"])


def _decision(result: Json, summaries: dict[str, Json], reduction: Fraction | None) -> str:
    if result["stop_capabilities"]:
        return "stop_and_review"
    if result["regressions"]:
        return "review_regressions"
    if result["cohort"] != "real":
        return "non_live_only"
    if result["completed"] < _TARGET:
        return "collect_more"
    if summaries["C"]["over_budget"]:
        return "over_budget"
    if (
        summaries["C"]["budget_unknown"]
        or any(
            m["per_accepted"] is None for arm in summaries.values() for m in arm["metrics"].values()
        )
        or any(v["model_mismatches"] for v in result["queue_evidence"])
    ):
        return "incomplete_evidence"
    if reduction is None or reduction < Fraction(2, 5):
        return "target_missed"
    c, b = summaries["C"], summaries["B"]
    if not any(
        c["metrics"][k]["total"] * b["accepted"] < b["metrics"][k]["total"] * c["accepted"]
        for k in ("main", "elapsed_ms")
    ):
        return "no_improvement_vs_manual"
    return "review_pilot"


def _diagnose(
    schedule: list[Json], groups: list[Json], evidence: list[Json], fields: list[str]
) -> list[Json]:
    """Stratify already validated arms. Ordinals follow admission, including failed cases."""
    by_case = {r["case"]: r for r in evidence}
    strata: dict[str, list[int]] = {}
    for i, item in enumerate(schedule):
        strata.setdefault(item["capability"], []).append(i)
    result = []
    for capability, indices in strata.items():
        rows = [groups[i] for i in indices]
        proof = [by_case.get(schedule[i]["id"]) for i in indices]
        patterns = Counter(
            "".join(a for a in "ABC" if row[a]["accepted"]) or "none" for row in rows
        )
        arms = {}
        for arm in "ABC":
            samples = [row[arm] for row in rows]
            failed = [s for s in samples if not s["accepted"]]
            arms[arm] = {
                **_summary(samples, fields),
                "failed_attempts": sum(s["attempts"] for s in failed),
                "failed_costs": {
                    k: _sum([r["metrics"][k] for r in failed]) if failed else 0 for k in fields
                },
            }
        result.append(
            {
                "capability": capability,
                "completed": len(rows),
                "pass_patterns": dict(patterns),
                "regression_ordinals": [
                    i + 1
                    for i in indices
                    if not groups[i]["C"]["accepted"]
                    and any(groups[i][a]["accepted"] for a in "AB")
                ],
                "linked_c": sum(p is not None for p in proof),
                "pinned_c": sum(bool(p and p["criterion_matched"]) for p in proof),
                "arms": arms,
                "pairs": {"C-" + a: _pair(rows, a, fields) for a in "AB"},
            }
        )
    return result


def evaluate(data: object, *, db: Path | None, plan: bool, diagnose: bool = False) -> Json:
    if not isinstance(data, dict) or data.keys() != {
        "schema",
        "cohort",
        "main_unit",
        "currencies",
        "pools",
        "cases",
    }:
        raise ValueError("trial_invalid")
    _require(
        data["schema"] == _SCHEMA
        and data["cohort"] in ("real", "replay", "synthetic")
        and identifier(data["main_unit"])
    )
    pools, currencies, cases = data["pools"], data["currencies"], data["cases"]
    _require(
        isinstance(pools, dict)
        and len(pools) <= 32
        and all(identifier(k) and identifier(v) for k, v in pools.items())
    )
    _require(
        isinstance(currencies, list)
        and len(currencies) <= 16
        and all(isinstance(v, str) and re.fullmatch("[A-Z]{3}", v) for v in currencies)
        and len(set(currencies)) == len(currencies)
    )
    _require(isinstance(cases, list) and 1 <= len(cases) <= 200)
    costs = ["main", *("cash_micros." + v for v in currencies), *("pool." + k for k in pools)]
    units = {k: data[k] for k in ("main_unit", "currencies", "pools")}
    trial = _Trial(
        data["cohort"], costs, units, FeedbackQueue(db) if db is not None else None, plan
    )
    ids: set[str] = set()
    excluded: Counter[str] = Counter()
    schedule = []
    groups: list[Json] = []
    for case in cases:
        _require(
            isinstance(case, dict) and identifier(case.get("id")) and case["id"] not in ids,
            "trial_case",
        )
        ids.add(case["id"])
        if "excluded" in case:
            _require(case.keys() == {"id", "excluded"} and case["excluded"] in _EXCLUSIONS)
            excluded[case["excluded"]] += 1
            continue
        _require(len(groups) < _TARGET, "trial_size")
        info, arms = trial.case(case, len(groups))
        schedule.append(info)
        groups.append(arms)
    _require(groups, "trial_empty")
    result: Json = {
        "schema": "agent-dispatch.trial-plan/v1" if plan else "agent-dispatch.trial-report/v1",
        "cohort": trial.cohort,
        "main_unit": data["main_unit"],
        "currencies": currencies,
        "pools": pools,
        "completed": sum(len(g) == 3 for g in groups),
        "target": _TARGET,
        "excluded": dict(excluded),
        "plan": schedule,
        "savings_verified": False,
    }
    if plan:
        return result
    fields = [*costs, "elapsed_ms", "human_ms"]
    summaries = {name: _summary([c[name] for c in groups], fields) for name in "ABC"}
    reduction = _main_reduction(summaries)
    result.update(
        arms=summaries,
        pairs={"C-" + name: _pair(groups, name, fields) for name in "AB"},
        queue_evidence=trial.evidence,
        relative_main_reduction=float(reduction) if reduction is not None else None,
        regressions=[
            info["id"]
            for info, group in zip(schedule, groups, strict=True)
            if not group["C"]["accepted"] and (group["A"]["accepted"] or group["B"]["accepted"])
        ],
        stop_capabilities=sorted(
            {
                info["capability"]
                for info, group in zip(schedule, groups, strict=True)
                if any(row["errors"] for row in group.values())
            }
        ),
    )
    result["decision"] = _decision(result, summaries, reduction)
    if diagnose:
        result["by_capability"] = _diagnose(schedule, groups, trial.evidence, fields)
    return result
