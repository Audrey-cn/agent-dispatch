"""Paired reports use already-recorded synthetic results and never invoke an agent."""

import json
from dataclasses import replace

import pytest

from agent_dispatch.comparison import compare
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest

MODEL = "example/model-2.0:v1"
JOB = Job(
    key="first",
    brief="private-brief",
    capability="summarize",
    route="direct",
    kind="api",
    pool="primary",
    binding_hash="a" * 64,
    expected_sha256=digest("private-output"),
    requested_model=MODEL,
    retry_on_reject=True,
)
OTHER = replace(JOB, key="second", route="delegate", pool="secondary", binding_hash="b" * 64)


@pytest.fixture
def q(tmp_path):
    return Queue(tmp_path / "db")


def _attempt(q, task, tokens, *, model=MODEL, output="private-output", error=None, elapsed=10):
    result = Execution(
        output,
        error=error,
        usage=None if tokens is None else {"total_tokens": tokens},
        model=model,
        tool_receipt="private-receipt",
    )
    return q.finish(q.claim(task, Pool(5, 10), timeout=1), result, elapsed)


def test_compatible_contracts_from_distinct_routes_include_all_rework(q):
    a, b = q.submit(JOB), q.submit(OTHER)
    _attempt(q, a, 20)
    assert _attempt(q, b, 3, output=None)
    _attempt(q, b, 5, elapsed=9)
    before = q.path.read_bytes()
    pair = compare(q, a, b)
    assert q.path.read_bytes() == before
    assert pair["outcomes"] == {"accepted": 2, "failed": 0, "cancelled": 0}
    left, right = pair["baseline"], pair["candidate"]
    assert left["route"] == "direct" and left["pool"] == "primary"
    assert right["route"] == "delegate" and right["pool"] == "secondary"
    assert left["first_pass"] and not right["first_pass"] and right["accepted"]
    assert right["attempts"] == 2 and right["retries"] == 1
    assert right["model_reports"] == 2 and right["model_mismatches"] == 0
    assert right["diagnostics"][0]["code"] == "missing_artifact"
    assert right["usage"]["total_tokens"] == 8 and right["coverage"]["total_tokens"] == 2
    assert right["elapsed_ns"] == 19 and pair["elapsed_ns_delta"] == 9
    assert pair["total_tokens_delta"] == -12 and pair["token_reduction_ratio"] == 0.6
    assert pair["candidate"]["measured_cost"] is None
    assert "private-" not in json.dumps(pair)
    assert compare(q, b, a)["token_reduction_ratio"] == -1.5


def test_failures_and_cancellations_are_kept_without_a_savings_claim(q):
    a, b = q.submit(JOB), q.submit(OTHER)
    _attempt(q, a, 40, error="truncated")
    claim = q.claim(b, Pool(5, 10), timeout=1)
    q.cancel(b)
    q.finish(claim, Execution("ignored", usage={"total_tokens": 5}, model=MODEL), 9)
    pair = compare(q, a, b)
    assert pair["outcomes"] == {"accepted": 0, "failed": 1, "cancelled": 1}
    assert pair["total_tokens_delta"] == -35 and pair["token_reduction_ratio"] is None


def test_protocol_difference_with_unknown_cli_usage_is_allowed(q):
    a, b = q.submit(JOB), q.submit(replace(OTHER, kind="cli"))
    _attempt(q, a, 40)
    _attempt(q, b, None, model=None)
    pair = compare(q, a, b)
    assert pair["candidate"]["kind"] == "cli"
    assert pair["total_tokens_delta"] is pair["token_reduction_ratio"] is None
    assert pair["elapsed_ns_delta"] == 0


@pytest.mark.parametrize(
    ("base", "value", "requested", "returned"),
    [
        (0, 0, MODEL, MODEL),
        (10, None, MODEL, MODEL),
        (10, 2, MODEL, None),
        (10, 2, MODEL, "private-untrusted-model"),
        (10, 2, "other", "other"),
        (10, 2, "https://private.invalid", "https://private.invalid"),
    ],
)
def test_unknown_invalid_or_unmatched_model_does_not_generate_ratio(
    q, base, value, requested, returned
):
    a, b = q.submit(JOB), q.submit(replace(OTHER, requested_model=requested))
    _attempt(q, a, base)
    _attempt(q, b, value, model=returned)
    if returned is not None and requested != returned:
        assert q.inspect(b)["attempts"][0]["reason"] == "model_mismatch"
        with pytest.raises(ValueError, match="^comparison_not_terminal$"):
            compare(q, a, b)
        q.review(b, digest("private-output"), accept=True)
    pair = compare(q, a, b)
    assert pair["candidate"]["model_mismatches"] == int(
        returned is not None and requested != returned
    )
    assert pair["token_reduction_ratio"] is None
    assert "private" not in json.dumps(pair)


@pytest.mark.parametrize(
    "change",
    [
        {"brief": "different"},
        {"capability": "other"},
        {"expected_sha256": None},
        {"retry_on_reject": False},
        {"kind": "cli", "context": "private-conversation"},
    ],
)
def test_unmatched_inputs_or_acceptance_rejected(q, change):
    a, b = q.submit(JOB), q.submit(replace(OTHER, **change))
    with pytest.raises(ValueError, match="^comparison_mismatch$"):
        compare(q, a, b)


def test_terminal_attempts_are_required_even_for_cancellation(q):
    a, b = q.submit(JOB), q.submit(OTHER)
    _attempt(q, a, 1)
    q.cancel(b)
    with pytest.raises(ValueError, match="^comparison_same_task$"):
        compare(q, a, a)
    with pytest.raises(ValueError, match="^comparison_no_attempt$"):
        compare(q, a, b)


def test_lost_execution_time_remains_unknown_after_reconciliation(q):
    a, b = q.submit(JOB), q.submit(OTHER)
    _attempt(q, a, 1)
    claim = q.claim(b, Pool(5, 10), timeout=1)
    q.recover(now=10**12)
    with pytest.raises(ValueError, match="^comparison_not_terminal$"):
        compare(q, a, b)
    q.resolve(b, claim.attempt_id)
    result = compare(q, a, b)
    assert result["candidate"]["state"] == "failed"
    assert result["elapsed_ns_delta"] is result["total_tokens_delta"] is None
