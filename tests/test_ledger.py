import json

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.ledger import task_ledger
from agent_dispatch.queue import Job, Pool, Queue


def _submit(queue, kind):
    if kind == "local":
        return queue.submit(Job("k", "a\nb", "count", "local-count", "local"))
    return queue.submit(Job("k", "private-brief", "summarize", "example", kind, "pool", "d" * 64))


def test_local_execution_has_positive_duration_and_confirmed_zero_model_use(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "local")
    claim = queue.claim(task, None, timeout=1)
    queue.finish(claim, Execution("2"), 42)
    ledger = task_ledger(queue.inspect(task))
    assert ledger["schema"] == "uaek.task-cost-ledger/v1"
    identity = {"task_id": task, "cohort": "mixed", "arm": "local-count"}
    assert ledger["tasks"] == [{**identity, "outcome": "accepted"}]
    (row,) = ledger["attempts"]
    assert row["attempt_id"] == claim.attempt_id
    assert row["status"] == "completed" and row["elapsed_ns"] == 42
    assert row["model_calls"] == 0
    assert list(row["usage"].values()) == [0] * 4
    assert row["human_seconds"] is row["currency"] is row["measured_cost"] is None


@pytest.mark.parametrize("accept", [True, False])
def test_api_usage_retained_after_independent_review(tmp_path, accept):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "api")
    claim = queue.claim(task, Pool(1, 2), timeout=5)
    observation = Execution(
        "private-output",
        tool_receipt="private-tool",
        model="private-model",
        usage={
            "prompt_tokens": 25,
            "cached_tokens": 10,
            "completion_tokens": 8,
            "total_tokens": 33,
            "reasoning_tokens": 2,
        },
    )
    queue.finish(claim, observation, 5000)
    with pytest.raises(ValueError, match="ledger_not_terminal"):
        task_ledger(queue.inspect(task))
    queue.review(task, queue.inspect(task)["artifact_sha256"], accept=accept)
    ledger = task_ledger(queue.inspect(task, show_artifact=True))
    assert "private-" not in json.dumps(ledger)
    assert ledger["tasks"][0]["outcome"] == ("accepted" if accept else "failed")
    (row,) = ledger["attempts"]
    assert row["status"] == ("completed" if accept else "failed")
    assert row["model_calls"] is None
    assert row["usage"] == {
        "input_tokens": 15,
        "cache_read_input_tokens": 10,
        "cache_creation_input_tokens": None,
        "output_tokens": 8,
    }


def test_cli_cancelled_after_start_has_unknown_usage(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "cli")
    claim = queue.claim(task, Pool(1, 1), timeout=5)
    queue.cancel(task)
    queue.finish(claim, Execution("ignored"), 5)
    ledger = task_ledger(queue.inspect(task))
    assert ledger["tasks"][0]["outcome"] == "cancelled"
    (row,) = ledger["attempts"]
    assert row["status"] == "cancelled" and row["elapsed_ns"] == 5
    assert row["model_calls"] is None and all(n is None for n in row["usage"].values())


def test_prestart_cancellation_does_not_invent_an_attempt(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "api")
    with pytest.raises(ValueError, match="ledger_not_terminal"):
        task_ledger(queue.inspect(task))
    queue.cancel(task)
    with pytest.raises(ValueError, match="ledger_no_attempt"):
        task_ledger(queue.inspect(task))


def test_lost_receipt_keeps_unknowns_after_reconciliation(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "api")
    claim = queue.claim(task, Pool(1, 1), timeout=1)
    with pytest.raises(ValueError, match="ledger_not_terminal"):
        task_ledger(queue.inspect(task))
    queue.recover(now=10**12)
    with pytest.raises(ValueError, match="ledger_not_terminal"):
        task_ledger(queue.inspect(task))
    queue.resolve(task, claim.attempt_id)
    (row,) = task_ledger(queue.inspect(task))["attempts"]
    assert row["status"] == "failed" and row["elapsed_ns"] is row["model_calls"] is None
    assert all(n is None for n in row["usage"].values())


def test_partial_api_usage_does_not_assume_a_cache_miss(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "api")
    claim = queue.claim(task, Pool(1, 1), timeout=1)
    queue.finish(claim, Execution(usage={"prompt_tokens": 25, "completion_tokens": 0}), 1)
    (row,) = task_ledger(queue.inspect(task))["attempts"]
    assert row["usage"]["input_tokens"] is row["usage"]["cache_read_input_tokens"] is None
    assert row["usage"]["output_tokens"] == 0
    assert row["status"] == "failed"


@pytest.mark.parametrize("n", [None, 0])
def test_api_usage_distinguishes_missing_from_zero(retry_snapshot, n):
    observation = retry_snapshot["attempts"][1]["observation"]
    observation["usage"] = (
        None
        if n is None
        else {
            "total_tokens": 0,
            "prompt_tokens": 0,
            "cached_tokens": 0,
            "completion_tokens": 0,
            "reasoning_tokens": 0,
        }
    )
    assert task_ledger(retry_snapshot)["attempts"][1]["usage"] == {
        "input_tokens": n,
        "cache_read_input_tokens": n,
        "cache_creation_input_tokens": None,
        "output_tokens": n,
    }


@pytest.mark.parametrize(
    "usage",
    [
        {"completion_tokens": 2**63},
        {"cached_tokens": True},
        {"prompt_tokens": -1},
        {"cached_tokens": 10, "prompt_tokens": 5},
        {"total_tokens": 5, "prompt_tokens": 3, "completion_tokens": 3},
        {"completion_tokens": 3, "reasoning_tokens": 4},
        "private-invalid-value",
    ],
)
def test_malformed_usage_cannot_generate_invalid_ledger(tmp_path, usage):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "api")
    claim = queue.claim(task, Pool(1, 1), timeout=1)
    queue.finish(claim, Execution(), 100)
    snapshot = queue.inspect(task)
    snapshot["attempts"][0]["observation"]["usage"] = usage
    with pytest.raises(ValueError, match="^ledger_invalid_(usage|count)$"):
        task_ledger(snapshot)


def test_terminal_attempt_must_match_its_job_and_not_be_duplicated(tmp_path):
    queue = Queue(tmp_path / "db")
    task = _submit(queue, "local")
    queue.finish(queue.claim(task, None, timeout=1), Execution("2"), 100)
    snapshot = queue.inspect(task)
    snapshot["attempts"] *= 2
    with pytest.raises(ValueError, match="^ledger_invalid_attempts$"):
        task_ledger(snapshot)
    snapshot["attempts"].pop()
    snapshot["attempts"][0]["task_id"] = "different"
    with pytest.raises(ValueError, match="^ledger_invalid_snapshot$"):
        task_ledger(snapshot)


@pytest.fixture
def retry_snapshot():
    return {
        "task_id": "job",
        "state": "accepted",
        "route": "mock-api",
        "kind": "api",
        "retry_on_reject": True,
        "events": [{"state": "pending", "reason": "retry_scheduled"}],
        "attempts": [
            {
                "task_id": "job",
                "attempt_id": "first",
                "state": "failed",
                "reason": "missing_artifact",
                "elapsed_ns": 21,
                "observation": {"usage": {"completion_tokens": 3}},
            },
            {
                "task_id": "job",
                "attempt_id": "next",
                "state": "accepted",
                "reason": "verified",
                "elapsed_ns": 34,
                "observation": {"usage": {"completion_tokens": 5}},
            },
        ],
    }


@pytest.mark.parametrize("reason", ["missing_artifact", "digest_mismatch"])
@pytest.mark.parametrize("state", ["accepted", "failed", "cancelled"])
def test_retry_preserves_both_attempts_and_separate_costs(retry_snapshot, reason, state):
    retry_snapshot["attempts"][0]["reason"] = reason
    retry_snapshot["state"] = retry_snapshot["attempts"][1]["state"] = state
    ledger = task_ledger(retry_snapshot)
    assert ledger["tasks"][0]["outcome"] == state
    first, second = ledger["attempts"]
    assert first["status"] == "failed" and first["phase"] == "execution"
    assert second["status"] == ("completed" if state == "accepted" else state)
    assert second["phase"] == "recovery"
    assert [a["attempt_id"] for a in ledger["attempts"]] == ["first", "next"]
    assert [a["elapsed_ns"] for a in ledger["attempts"]] == [21, 34]
    assert [a["usage"]["output_tokens"] for a in ledger["attempts"]] == [3, 5]


@pytest.mark.parametrize(
    ("index", "change"),
    [
        (0, {"state": "accepted"}),
        (0, {"reason": "timeout"}),
        (0, {"task_id": "another"}),
        (1, {"state": "failed"}),
        (1, {"state": "review"}),
        (1, {"task_id": "another"}),
        (1, {"attempt_id": "first"}),
    ],
)
def test_retry_rejects_contradictory_attempts(retry_snapshot, index, change):
    retry_snapshot["attempts"][index].update(change)
    with pytest.raises(ValueError):
        task_ledger(retry_snapshot)


def test_only_one_retry_allowed(retry_snapshot):
    retry_snapshot["attempts"].append({**retry_snapshot["attempts"][1], "attempt_id": "third"})
    with pytest.raises(ValueError, match="^ledger_invalid_attempts$"):
        task_ledger(retry_snapshot)


@pytest.mark.parametrize("permission", [False, 1, "true", None])
def test_retry_requires_an_explicit_permission_in_snapshot(retry_snapshot, permission):
    retry_snapshot["retry_on_reject"] = permission
    with pytest.raises(ValueError, match="^ledger_invalid_attempts$"):
        task_ledger(retry_snapshot)


def test_cancel_before_retry_keeps_one_failure_only_with_schedule_evidence(retry_snapshot):
    retry_snapshot["attempts"].pop()
    retry_snapshot["state"] = "cancelled"
    ledger = task_ledger(retry_snapshot)
    assert ledger["tasks"][0]["outcome"] == "cancelled"
    (row,) = ledger["attempts"]
    assert row["status"] == "failed" and row["phase"] == "execution"
    retry_snapshot["attempts"][0]["reason"] = "timeout"
    with pytest.raises(ValueError):
        task_ledger(retry_snapshot)
    retry_snapshot["attempts"][0]["reason"] = "digest_mismatch"
    retry_snapshot["events"] = [{"state": "cancelled", "reason": "cancel_requested"}]
    with pytest.raises(ValueError):
        task_ledger(retry_snapshot)
