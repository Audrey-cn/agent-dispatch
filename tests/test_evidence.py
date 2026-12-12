"""Read-only evidence from isolated SQLite journals, without launching executors."""

import json
from dataclasses import replace

import pytest

from agent_dispatch.evidence import advice, report
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest

EXACT = dict(capability="summarize", route="worker", pool="shared", binding_hash="a" * 64)
LIMITS = Pool(16, 100)
USAGE = {
    "prompt_tokens": 20,
    "cached_tokens": 10,
    "completion_tokens": 8,
    "reasoning_tokens": 5,
    "total_tokens": 28,
}


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / "db")


def _task(queue, key, **options):
    job = Job(
        key=str(key),
        brief="private-brief",
        kind="api",
        requested_model="private-model",
        expected_sha256=digest("private-delivery"),
        **EXACT,
    )
    return queue.submit(replace(job, **options))


def _finish(queue, task, result=None, elapsed=100):
    claim = queue.claim(task, LIMITS, timeout=1)
    return queue.finish(claim, result or Execution("private-delivery", usage=USAGE), elapsed)


def _group(queue):
    summary = report(queue)
    (group,) = summary["groups"]
    assert summary["tasks"] == group["tasks"]
    assert summary["attempts"] == group["attempts"]
    assert group["advice"] == advice(summary, **EXACT)
    return group


@pytest.mark.parametrize("limit", [0, -1, True, 1001, "1", 1.0])
def test_bounded_view(queue, limit):
    with pytest.raises(ValueError, match="invalid_limit"):
        report(queue, limit=limit)


def test_unattempted_work_does_not_inflate_samples(queue):
    _task(queue, "pending")
    queue.cancel(_task(queue, "never-started"))
    summary = report(queue, limit=1000)
    assert summary["tasks"] == summary["attempts"] == 0
    assert summary["groups"] == []
    assert advice(summary, **EXACT) == {
        "priority_delta": 0,
        "reason": "insufficient_samples",
        "samples": 0,
    }


def test_interleaved_retry_keeps_both_attempts_even_at_window_boundary(queue):
    task = _task(queue, "retry", retry_on_reject=True)
    assert _finish(queue, task, Execution(reported_success=True, usage=USAGE), 23)
    assert _group(queue)["in_progress"] == 1
    for i in range(4):
        _finish(queue, _task(queue, i))
    _finish(queue, task, elapsed=40)
    summary = report(queue, limit=1)
    group = summary["groups"][0]
    assert (summary["tasks"], summary["attempts"]) == (1, 2)
    assert group["first_pass"] == 0 and group["accepted"] == 1 and group["failed"] == 0
    assert group["retries"] == 1 and group["elapsed_ns"] == 63
    assert group["usage"] == {key: count * 2 for key, count in USAGE.items()}
    assert group["tokens_per_accepted"] == 56 and group["measured_cost"] is None
    assert group["diagnostics"][0]["code"] == "missing_artifact"
    assert group["diagnostics"][0]["count"] == 1 and group["diagnostics"][0]["action"]
    assert report(queue, limit=3)["attempts"] == 4


def test_positive_exit_is_not_review_and_failed_attempts_still_cost_tokens(queue):
    task = _task(queue, "needs-review", expected_sha256=None)
    _finish(queue, task, Execution("data", reported_success=True, usage=USAGE))
    group = _group(queue)
    assert group["review"] == 1 and not group["accepted"] and not group["advice"]["samples"]
    assert group["advice"]["reason"] == "unresolved"
    queue.review(task, digest("data"), accept=False)
    _finish(queue, _task(queue, "accepted"))
    another = _task(queue, "approved", expected_sha256=None)
    _finish(queue, another)
    queue.review(another, digest("private-delivery"), accept=True)
    group = _group(queue)
    assert group["review"] == 0 and group["failed"] == 1
    assert group["accepted"] == group["first_pass"] == 2
    assert group["diagnostics"][0]["code"] == "rejected"
    assert group["tokens_per_accepted"] == 42
    assert group["advice"]["samples"] == 3


def test_missing_usage_keeps_known_subtotals_and_never_creates_savings(queue):
    _finish(queue, _task(queue, 1))
    _finish(queue, _task(queue, 2), Execution(error="rate_limited"))
    _finish(queue, _task(queue, 3), Execution(error="truncated", usage={"completion_tokens": 0}))
    group = _group(queue)
    assert group["accepted"] == 1 and group["failed"] == 2
    assert all(value is None for value in group["usage"].values())
    assert group["observed"] == {**USAGE, "elapsed_ns": 300}
    assert group["coverage"]["completion_tokens"] == 2
    assert group["coverage"]["total_tokens"] == 1
    assert group["tokens_per_accepted"] is group["measured_cost"] is None


@pytest.mark.parametrize(
    "invalid",
    [
        {"completion_tokens": -1},
        {"prompt_tokens": True},
        {"total_tokens": 2**63},
        {"prompt_tokens": 10, "cached_tokens": 11},
        {"reasoning_tokens": 9, "completion_tokens": 8},
        {"total_tokens": 1, "prompt_tokens": 1, "completion_tokens": 1},
    ],
)
def test_contradictory_usage_is_not_counted(queue, invalid):
    _finish(queue, _task(queue, 1), Execution(error="truncated", usage=invalid))
    group = _group(queue)
    assert group["observed"] == {"elapsed_ns": 100}
    assert {d["code"] for d in group["diagnostics"]} == {"invalid_usage", "truncated"}


def test_only_local_execution_implies_zero_usage(queue):
    task = queue.submit(Job("local", "a\nb", "count", "count", "local"))
    queue.finish(queue.claim(task, None, timeout=1), Execution("2"), 1)
    _finish(queue, _task(queue, "cli", kind="cli", context="private-context"))
    groups = {g["kind"]: g for g in report(queue)["groups"]}
    assert set(groups["local"]["usage"].values()) == {0}
    assert set(groups["cli"]["usage"].values()) == {None}
    assert groups["cli"]["tokens_per_accepted"] is None


def test_unknown_result_freezes_ranking_until_reconciled(queue):
    for i in range(5):
        _finish(queue, _task(queue, i))
    task = _task(queue, "lost")
    claim = queue.claim(task, LIMITS, timeout=10)
    group = _group(queue)
    assert group["in_progress"] == 1 and group["elapsed_ns"] is None
    assert group["advice"] == {"priority_delta": 0, "reason": "unresolved", "samples": 5}
    assert queue.recover(now=10**12) == [task]
    group = _group(queue)
    assert group["uncertain"] == 1 and group["failed"] == 0
    assert group["diagnostics"][0]["code"] == "receipt_lost"
    assert group["advice"]["reason"] == "unresolved"
    queue.resolve(task, claim.attempt_id)
    group = _group(queue)
    assert group["uncertain"] == 0 and group["failed"] == 1
    assert group["observed"]["elapsed_ns"] == 500 and group["elapsed_ns"] is None
    assert group["advice"]["reason"] == "hold"


def test_cancelled_attempts_are_measured_without_inventing_acceptance(queue):
    task = _task(queue, "cancel")
    claim = queue.claim(task, LIMITS, timeout=1)
    queue.cancel(task)
    assert _group(queue)["in_progress"] == 1
    queue.finish(claim, Execution("ignored", usage=USAGE), 63)
    group = _group(queue)
    assert group["cancelled"] == 1 and group["advice"]["samples"] == 0
    assert group["elapsed_ns"] == 63 and group["usage"] == USAGE


def test_report_is_read_only_and_suppresses_untrusted_text(queue):
    marker = "https://private-upstream.invalid/"
    task = _task(queue, "private-key", kind="cli", context="private-context")
    _finish(queue, task, Execution("private-delivery", model=marker, tool_receipt="private-tool"))
    _finish(queue, _task(queue, "private-error", kind="cli"), Execution(error=marker))
    before = queue.path.read_bytes()
    summary = report(queue)
    assert queue.path.read_bytes() == before
    assert "private-" not in json.dumps(summary) and task not in json.dumps(summary)
    group = summary["groups"][0]
    assert {item["code"] for item in group["diagnostics"]} == {"model_mismatch", "other"}
    assert group["advice"]["reason"] == "model_mismatch"


@pytest.mark.parametrize(
    ("first_pass", "samples", "delta"), [(4, 4, 0), (5, 5, -1), (4, 5, 0), (3, 5, 1), (0, 10, 1)]
)
def test_quality_thresholds_ignore_other_bindings_pools_and_capabilities(
    queue, first_pass, samples, delta
):
    for i in range(samples):
        task = _task(queue, i, retry_on_reject=True)
        if i >= first_pass:
            assert _finish(queue, task, Execution("wrong"))
        _finish(queue, task)
    for field, value in (
        ("pool", "other"),
        ("capability", "extract"),
        ("route", "another"),
        ("binding_hash", "b" * 64),
    ):
        _finish(queue, _task(queue, field, **{field: value}))
    summary = report(queue)
    assert len(summary["groups"]) == 5
    assert advice(summary, **EXACT)["priority_delta"] == delta
    assert advice(summary, **EXACT)["samples"] == samples
    assert advice(summary, **{**EXACT, "binding_hash": "b" * 64})["samples"] == 1
    assert advice(summary, **{**EXACT, "binding_hash": "c" * 64})["samples"] == 0
    assert report(queue) == summary


def test_infrastructure_failures_are_charged_without_distorting_model_quality(queue):
    for i, reason in enumerate(
        ("rate_limited", "permission_required", "auth_error", "spawn_failed", "redirect")
    ):
        _finish(queue, _task(queue, i), Execution(error=reason, usage=USAGE))
    group = _group(queue)
    assert group["failed"] == group["attempts"] == group["excluded_from_advice"] == 5
    assert group["advice"] == {"priority_delta": 0, "reason": "insufficient_samples", "samples": 0}
    assert len(group["diagnostics"]) == 5
    _finish(queue, _task(queue, "ok"))
    assert _group(queue)["tokens_per_accepted"] == 6 * USAGE["total_tokens"]
