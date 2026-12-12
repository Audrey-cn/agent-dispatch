"""Exercise the optional release review with synthetic evidence and local packs only."""

import hashlib
import json
import sys

import pytest

from agent_dispatch.packs import starter_bytes, starter_pack
from agent_dispatch.private_files import encode_json
from agent_dispatch.research_pack import review_pack, review_pack_bytes


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


@pytest.fixture
def evaluation():
    # A local fixture emulates the shape of an independent holdout. No real review is issued.
    return {
        "schema": "feedback-lab.evaluation/v1",
        "candidate_sha256": digest(starter_bytes()),
        "plan": {
            "baseline_sha256": "b" * 64,
            "checks_sha256": "c" * 64,
            "min_pairs": 20,
            "usage_unit": "requests",
            "independent": True,
        },
        "cohort": "holdout",
        "pairs": [
            {
                "baseline": {"passed": True, "usage": 2, "elapsed_ms": 300 + n},
                "candidate": {"passed": True, "usage": 1, "elapsed_ms": 250 + n},
            }
            for n in range(20)
        ],
        "safety": {"privacy": True, "permissions": True, "effects": True},
    }


def test_read_only_receipt_pins_plan_and_exact_bytes(tmp_path, evaluation):
    pytest.importorskip("feedback_lab.review")
    path = tmp_path / "private-name.json"
    raw = starter_bytes()
    path.write_bytes(raw)
    plan = digest(encode_json(evaluation["plan"]))
    receipt = review_pack(evaluation, path, plan_sha256=plan)
    assert receipt == {
        "schema": "agent-dispatch.release-review/v1",
        "decision": "eligible_for_review",
        "pack_sha256": digest(raw),
        "revision": 1,
        "plan_sha256": plan,
        "evidence_sha256": digest(encode_json(evaluation)),
        "signed": False,
        "activated": False,
    }
    assert list(tmp_path.iterdir()) == [path] and path.read_bytes() == raw
    assert review_pack_bytes(evaluation, raw, plan_sha256=plan) == receipt
    path.write_bytes(raw + b"\n")
    with pytest.raises(ValueError, match="review_target_mismatch"):
        review_pack(evaluation, path, plan_sha256=plan)
    evaluation["plan"]["checks_sha256"] = "d" * 64
    with pytest.raises(ValueError, match="review_plan_mismatch"):
        review_pack_bytes(evaluation, raw, plan_sha256=plan)


def test_recompute_does_not_trust_receipt_or_failed_evidence(evaluation):
    pytest.importorskip("feedback_lab.review")
    raw = starter_bytes()
    plan = digest(encode_json(evaluation["plan"]))
    receipt = review_pack_bytes(evaluation, raw, plan_sha256=plan)
    with pytest.raises(ValueError):
        review_pack_bytes(receipt, raw, plan_sha256=plan)
    evaluation["pairs"][-1]["candidate"]["passed"] = False
    with pytest.raises(ValueError, match="review_not_eligible"):
        review_pack_bytes(evaluation, raw, plan_sha256=plan)


def test_incompatible_review_protocol_fails_closed(monkeypatch, evaluation):
    reviewer = pytest.importorskip("feedback_lab.review")
    plan = digest(encode_json(evaluation["plan"]))
    future = dict(reviewer.evaluate(evaluation), schema="feedback-lab.review/v2")
    monkeypatch.setattr(reviewer, "verify_review", lambda *args, **kwargs: future)
    with pytest.raises(ValueError, match="invalid_review_receipt"):
        review_pack_bytes(evaluation, starter_bytes(), plan_sha256=plan)


@pytest.mark.parametrize(
    "changes",
    [
        {"id": "private"},
        {"extensions": {"extra": True}},
        {"entries": [dict(starter_pack()["entries"][0], extensions={"extra": True})]},
        {"entries": [dict(starter_pack()["entries"][0], version=2)]},
        {"entries": [dict(starter_pack()["entries"][0], data={"command": "forbidden"})]},
    ],
)
def test_pack_must_be_understood_before_review(changes):
    raw = json.dumps({**starter_pack(), **changes}).encode()
    with pytest.raises(
        ValueError, match="release_identity_mismatch|unsupported_review_pack|invalid_pack_rule"
    ):
        review_pack_bytes({}, raw, plan_sha256="a" * 64)


def test_no_unpinned_plan_or_unverified_fallback(monkeypatch, tmp_path):
    raw = starter_bytes()
    with pytest.raises(ValueError, match="invalid_review_plan"):
        review_pack_bytes({}, raw, plan_sha256=None)
    path = tmp_path / f"r1-{'0' * 64}.json"
    path.write_bytes(raw)
    with pytest.raises(ValueError, match="pack_checksum_mismatch"):
        review_pack({}, path, plan_sha256="a" * 64)
    monkeypatch.setitem(sys.modules, "feedback_lab.review", None)
    with pytest.raises(ValueError, match="feedback_lab_required"):
        review_pack_bytes({}, raw, plan_sha256="a" * 64)
