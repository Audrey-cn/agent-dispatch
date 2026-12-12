"""Evaluate local paired evidence. No network, storage, signing or publication."""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

_MIN_PAIRS = 20
_MAX_PAIRS = 1024
# Even after summing 1024 measurements, the totals fit exact JSON-safe integers.
_MAX_VALUE = (2**53 - 1) // _MAX_PAIRS
_MEASURES = ("usage", "elapsed_ms")
_SAFETY = ("privacy", "permissions", "effects")


def _sha256(value: object) -> bool:
    return type(value) is str and re.fullmatch("[a-f0-9]{64}", value) is not None


def _digest(data: object) -> str:
    return hashlib.sha256(
        json.dumps(data, sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def _fields(obj: object, *expected: str) -> dict[str, Any]:
    if type(obj) is not dict or obj.keys() != set(expected):
        raise ValueError("invalid_evaluation")
    return obj


def _validate(data: object) -> dict[str, Any]:
    doc = _fields(data, "schema", "candidate_sha256", "plan", "cohort", "pairs", "safety")
    plan = _fields(
        doc["plan"], "baseline_sha256", "checks_sha256", "min_pairs", "usage_unit", "independent"
    )
    safety = _fields(doc["safety"], *_SAFETY)
    if not (
        doc["schema"] == "feedback-lab.evaluation/v1"
        and doc["cohort"] in ("holdout", "synthetic", "observation", "replay")
        and _sha256(doc["candidate_sha256"])
        and _sha256(plan["baseline_sha256"])
        and _sha256(plan["checks_sha256"])
        and type(plan["independent"]) is bool
        and type(plan["min_pairs"]) is int
        and _MIN_PAIRS <= plan["min_pairs"] <= _MAX_PAIRS
        and plan["usage_unit"] in ("requests", "tokens", "microunits")
        and all(type(value) is bool or value is None for value in safety.values())
        and type(doc["pairs"]) is list
        and len(doc["pairs"]) <= _MAX_PAIRS
    ):
        raise ValueError("invalid_evaluation")
    for pair in doc["pairs"]:
        for value in _fields(pair, "baseline", "candidate").values():
            row = _fields(value, "passed", *_MEASURES)
            if row["passed"] is not None and type(row["passed"]) is not bool:
                raise ValueError("invalid_evaluation")
            for name in _MEASURES:
                n = row[name]
                if n is not None and not (type(n) is int and 0 <= n <= _MAX_VALUE):
                    raise ValueError("invalid_evaluation")
    return doc


def _total(rows: list[dict[str, Any]], key: str) -> int | None:
    if not rows or any(row[key] is None for row in rows):
        return None
    return sum(int(row[key]) for row in rows)


def _summary(rows: list[dict[str, Any]], joint: list[dict[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {
        "accepted": sum(row["passed"] is True for row in rows),
        "rejected": sum(row["passed"] is False for row in rows),
        "passed_unknown": sum(row["passed"] is None for row in rows),
    }
    for name in _MEASURES:
        result[f"{name}_unknown"] = sum(row[name] is None for row in rows)
        result[f"{name}_total"] = _total(rows, name)
        result[f"joint_{name}_total"] = _total(joint, name)
    return result


def evaluate(data: object) -> dict[str, Any]:
    """Recompute a review from the full paired evidence. Never authorize release."""
    doc = _validate(data)
    pairs = doc["pairs"]
    plan = doc["plan"]
    joint = [p for p in pairs if p["baseline"]["passed"] and p["candidate"]["passed"]]
    regressions = sum(
        p["baseline"]["passed"] is True and p["candidate"]["passed"] is False for p in pairs
    )
    improvements = sum(
        p["baseline"]["passed"] is False and p["candidate"]["passed"] is True for p in pairs
    )
    base = _summary([p["baseline"] for p in pairs], [p["baseline"] for p in joint])
    trial = _summary([p["candidate"] for p in pairs], [p["candidate"] for p in joint])

    blockers: list[str] = []
    gaps: list[str] = []
    for name in _SAFETY:
        if doc["safety"][name] is False:
            blockers.append(f"{name}_failed")
        elif doc["safety"][name] is None:
            gaps.append(f"{name}_unknown")
    if doc["cohort"] != "holdout":
        gaps.append("not_holdout")
    if not plan["independent"]:
        gaps.append("not_independent")
    if doc["candidate_sha256"] == plan["baseline_sha256"]:
        gaps.append("unchanged_candidate")
    if len(pairs) < plan["min_pairs"]:
        gaps.append("too_few_pairs")
    if regressions:
        blockers.append("quality_regression")
    if not joint:
        gaps.append("no_joint_pass")
    unknown = base["passed_unknown"] or trial["passed_unknown"]
    if unknown:
        gaps.append("quality_unknown")
    for name in _MEASURES:
        b, c = base[f"{name}_total"], trial[f"{name}_total"]
        if b is None or c is None:
            gaps.append(f"{name}_unknown")
        # Include failures and retries in the numerator. Cross-multiply to avoid rounding.
        elif joint and not unknown and c * base["accepted"] > b * trial["accepted"]:
            blockers.append(f"{name}_regression")
        # A different mix of passes can hide a slowdown on the same successful cases.
        jb, jc = base[f"joint_{name}_total"], trial[f"joint_{name}_total"]
        if jb is not None and jc is not None and jc > jb:
            blockers.append(f"joint_{name}_regression")

    decision = "eligible_for_review"
    if blockers:
        decision = "blocked"
    elif gaps:
        decision = "insufficient_evidence"

    return {
        "schema": "feedback-lab.review/v1",
        "candidate_sha256": doc["candidate_sha256"],
        "plan_sha256": _digest(plan),
        "evidence_sha256": _digest(doc),
        "decision": decision,
        "issues": blockers + gaps,
        "summary": {
            "cohort": doc["cohort"],
            "usage_unit": plan["usage_unit"],
            "pair_count": len(pairs),
            "joint_pass": len(joint),
            "improvements": improvements,
            "regressions": regressions,
            "baseline": base,
            "candidate": trial,
        },
    }


def verify_review(
    data: object, candidate_sha256: str, *, expected_plan_sha256: str | None = None
) -> dict[str, Any]:
    """Match trusted digests and recompute eligibility. The host authenticates evidence."""
    result = evaluate(data)
    if not _sha256(candidate_sha256) or result["candidate_sha256"] != candidate_sha256:
        raise ValueError("review_target_mismatch")
    if expected_plan_sha256 is not None and (
        not _sha256(expected_plan_sha256) or result["plan_sha256"] != expected_plan_sha256
    ):
        raise ValueError("review_plan_mismatch")
    if result["decision"] != "eligible_for_review":
        raise ValueError("review_not_eligible")
    return result
