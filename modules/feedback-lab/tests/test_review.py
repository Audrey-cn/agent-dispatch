"""Offline host-independent release review contract."""

import hashlib
import json
from copy import deepcopy
from pathlib import Path

import pytest

from feedback_lab.review import evaluate, verify_review

CANDIDATE = "a" * 64


def example():
    return json.loads((Path(__file__).parents[1] / "examples" / "review.json").read_text("utf-8"))


@pytest.fixture
def case():
    data = example()
    data["cohort"] = "holdout"
    data["plan"]["independent"] = True
    data["pairs"] = [deepcopy(row) for _ in range(10) for row in data["pairs"]]
    return data


def test_review_is_deterministic_and_bound_to_plan_and_candidate(case):
    initial = deepcopy(case)
    plan = json.dumps(initial["plan"], sort_keys=True, separators=(",", ":")).encode()
    checksum = hashlib.sha256(plan).hexdigest()
    result = verify_review(case, CANDIDATE, expected_plan_sha256=checksum)
    assert result["schema"] == "feedback-lab.review/v1"
    assert result["decision"] == "eligible_for_review" and not result["issues"]
    assert result["plan_sha256"] == checksum
    assert result["candidate_sha256"] == CANDIDATE
    assert result["summary"]["joint_pass"] == 10
    assert result["summary"]["improvements"] == 10
    assert result["summary"]["baseline"]["usage_total"] == 40
    assert result["summary"]["candidate"]["usage_total"] == 20
    assert result["summary"]["candidate"]["elapsed_ms_total"] == 5420
    assert "pairs" not in result and '"passed":' not in json.dumps(result)
    assert case == initial
    assert evaluate(dict(reversed(list(case.items())))) == result
    with pytest.raises(ValueError):
        verify_review(case, "b" * 64)
    with pytest.raises(ValueError):
        verify_review(result, CANDIDATE)
    case["plan"]["usage_unit"] = "tokens"
    with pytest.raises(ValueError):
        verify_review(case, CANDIDATE, expected_plan_sha256=checksum)
    case["plan"]["usage_unit"] = "requests"
    case["pairs"][0]["candidate"]["elapsed_ms"] += 1
    assert evaluate(case)["evidence_sha256"] != result["evidence_sha256"]


def test_failures_not_offset_by_improvements(case):
    # Identical overall acceptance. Every success switched sides.
    for row in case["pairs"]:
        row["candidate"]["passed"] = not row["baseline"]["passed"]
    result = evaluate(case)
    assert result["decision"] == "blocked"
    assert result["summary"]["regressions"] == 10
    assert result["summary"]["improvements"] == 10
    assert "quality_regression" in result["issues"]
    with pytest.raises(ValueError):
        verify_review(case, CANDIDATE)


@pytest.mark.parametrize("measure", ["usage", "elapsed_ms"])
def test_per_accepted_includes_failures_and_joint_uses_paired_successes(case, measure):
    case["pairs"][1]["candidate"]["passed"] = False
    case["pairs"][1]["candidate"][measure] = 500_000
    assert evaluate(case)["decision"] == "blocked"
    case["pairs"][1]["candidate"][measure] = 0
    assert evaluate(case)["decision"] == "eligible_for_review"
    # Overall cost per accepted delivery improves but common tasks regress.
    for row in case["pairs"]:
        if row["baseline"]["passed"]:
            row["candidate"][measure] = row["baseline"][measure] + 1
    result = evaluate(case)
    assert result["decision"] == "blocked"
    assert "joint_" + measure + "_regression" in result["issues"]


@pytest.mark.parametrize("kind", ["privacy", "permissions", "effects"])
def test_safety_is_mandatory(case, kind):
    case["safety"][kind] = None
    assert evaluate(case)["decision"] == "insufficient_evidence"
    case["safety"][kind] = False
    case["plan"]["independent"] = False
    assert evaluate(case)["decision"] == "blocked"


@pytest.mark.parametrize("cohort", ["observation", "synthetic", "replay"])
def test_non_holdout_evidence_cannot_approve(case, cohort):
    case["cohort"] = cohort
    assert evaluate(case)["decision"] == "insufficient_evidence"
    with pytest.raises(ValueError):
        verify_review(case, CANDIDATE)


def test_baseline_cannot_be_its_own_candidate(case):
    case["candidate_sha256"] = case["plan"]["baseline_sha256"]
    result = evaluate(case)
    assert result["decision"] == "insufficient_evidence"
    assert "unchanged_candidate" in result["issues"]


def test_explicit_zeros_and_ties_are_valid(case):
    for row in case["pairs"]:
        for arm in row.values():
            arm.update(passed=True, usage=0, elapsed_ms=0)
    assert verify_review(case, CANDIDATE)["summary"]["candidate"]["usage_total"] == 0


def test_do_not_promote_unverifiable_cases(case):
    assert evaluate(example())["decision"] == "insufficient_evidence"
    assert evaluate(dict(case, pairs=[]))["decision"] == "insufficient_evidence"
    case["plan"]["independent"] = False
    assert evaluate(case)["decision"] == "insufficient_evidence"
    case["plan"]["independent"] = True
    case["plan"]["min_pairs"] = 21
    assert evaluate(case)["decision"] == "insufficient_evidence"
    case["plan"]["min_pairs"] = 20
    for row in case["pairs"]:
        row["baseline"]["passed"] = False
    assert evaluate(case)["decision"] == "insufficient_evidence"


@pytest.mark.parametrize("arm", ["candidate", "baseline"])
@pytest.mark.parametrize("key", ["passed", "elapsed_ms", "usage"])
def test_preserve_unknown_even_if_other_pairs_pass(case, arm, key):
    case["pairs"][1][arm][key] = None
    result = evaluate(case)
    assert result["decision"] == "insufficient_evidence"
    assert result["summary"][arm][key + "_unknown"] == 1
    if key != "passed":
        assert result["summary"][arm][key + "_total"] is None
    with pytest.raises(ValueError):
        verify_review(case, CANDIDATE)


@pytest.mark.parametrize(
    ("path", "value"),
    [
        (("cohort",), "production"),
        (("candidate_sha256",), "bad"),
        (("candidate_sha256",), "a" * 64 + "\n"),
        (("schema",), "feedback-lab.evaluation/v9"),
        (("raw",), "secret"),
        (("pairs",), [None] * 1025),
        (("pairs", 1, "candidate", "raw"), "secret"),
        (("pairs", 1, "candidate", "elapsed_ms"), True),
        (("pairs", 1, "candidate", "elapsed_ms"), 1.0),
        (("pairs", 1, "candidate", "usage"), -1),
        (("pairs", 1, "candidate", "usage"), 2**56),
        (("pairs", 1, "baseline", "passed"), 1),
        (("plan", "checks_sha256"), []),
        (("plan", "min_pairs"), 1),
        (("plan", "min_pairs"), 1025),
        (("plan", "independent"), 1),
        (("plan", "usage_unit"), "secret"),
        (("safety", "privacy"), 0),
    ],
)
def test_strict_contract_no_free_text(case, path, value):
    scope = case
    for name in path[:-1]:
        scope = scope[name]
    scope[path[-1]] = value
    with pytest.raises(ValueError, match="^invalid_evaluation$"):
        evaluate(case)
