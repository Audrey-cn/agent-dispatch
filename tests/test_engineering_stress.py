"""Offline acceptance of the source inventory and contention rehearsal."""

import json
import os
import runpy
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.queue import digest

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "engineering_stress.py"


@pytest.fixture(scope="module")
def stress():
    return SimpleNamespace(**runpy.run_path(str(SCRIPT)))


def test_extract_is_inert_and_does_not_include_nested_or_private_names(stress):
    source = '''
raise RuntimeError("never execute a specimen")
"""class NotCode: ..."""
class Entry:
    async def method(self): ...
def _private(): ...
def public():
    def local(): ...
# class Comment: ...
@some_decorator
async def fetch(): ...
'''
    assert stress.extract(source) == stress.public_names(source) == ["Entry", "public", "fetch"]


def test_cases_have_independent_exact_answers(stress):
    cases = stress.workload(2)
    assert len({c.expected["sha256"] for c in cases}) == 32
    assert len({c.key for c in cases}) == 64
    for c in cases:
        source = json.loads(c.brief)["source"]
        assert c.expected["sha256"] == digest(source)
        assert c.expected["names"] == stress.extract(source)
        assert c.expected["key"] == c.key


@pytest.mark.parametrize("args", [(0, 4, 2), (13, 4, 2), (1, 1, 1), (1, 33, 4), (2, 20, 9)])
def test_invalid_load_stops_before_server_start(stress, args):
    with pytest.raises(ValueError, match="invalid_load"):
        stress.run(*args)


def test_audit_refuses_same_state_different_content_or_replay(stress):
    case = stress.workload(1)[0]
    fixture = stress.Fixture([case], 1)
    fixture.calls[case.key] = 1
    crossed = json.dumps({**case.expected, "key": "another-case"})
    record = {
        "attempts": [{"reason": "verified"}],
        "state": "accepted",
        "pool": stress.POOL,
        "route": case.route,
        "brief_sha256": digest(case.brief),
        "artifact": crossed,
        "artifact_sha256": digest(crossed),
    }
    with pytest.raises(RuntimeError, match="crossed_output"):
        stress.audit(case, record, fixture)
    fixture.calls[case.key] += 1
    with pytest.raises(RuntimeError, match="unexpected_attempts"):
        stress.audit(case, record, fixture)


def test_stress_cli_exercises_gates_and_receipts_in_a_private_queue(stress, tmp_path):
    out = tmp_path / "report.json"
    p = subprocess.run(
        [
            sys.executable,
            "-I",
            str(SCRIPT),
            "--rounds",
            "1",
            "--workers",
            "6",
            "--capacity",
            "3",
            "--output",
            str(out),
        ],
        env={**os.environ, stress.TOKEN_ENV: "never-send-the-user-key"},
        capture_output=True,
        cwd=tmp_path,
        timeout=80,
    )
    assert p.returncode == 0, (p.stdout, p.stderr)
    report = json.loads(out.read_bytes())
    rows = report.pop("rows")
    assert report == json.loads(p.stdout)
    assert report["passed"] and report["cohort"] == "synthetic" and report["fixture"] == "loopback"
    assert report["measured_cost"] is report["model_tokens"] is None
    assert report["concurrent_submissions"] == 64
    assert report["intents"] == report["deduplicated"] == 32 == len(rows)
    assert report["host_restart_verified"] and report["overflow_denied"]
    assert report["requests"] == report["reservations"] == 36
    assert report["peak_held"] == report["peak_http_work"] == 3
    assert report["pool_busy_denials"] >= 1 and report["held_final"] == 0
    assert report["first_pass"] == 24 and report["accepted"] == 26
    assert report["unsuccessful"] == 6 and report["reconciled"] == 2 and report["retries"] == 4
    assert set(row["route"] for row in rows) == set(stress.ROUTES)
    assert all(row["artifact_sha256"] is None for row in rows if row["state"] == "failed")
    for key in ("attempt_latency", "submit_latency", "submission_to_terminal"):
        times = report[key]
        assert 0 <= times["p50_ms"] <= times["p95_ms"] <= times["p99_ms"] <= times["p100_ms"]
    for secret in (str(tmp_path), "never-send-the-user-key", stress.TOKEN, "import argparse"):
        assert secret not in out.read_text()


def test_worker_comparison_uses_order_rotation_and_medians(stress):
    counts = {6: 0, 16: 0, 32: 0}

    def sample(*, rounds, workers, capacity):
        assert rounds == capacity == 4
        counts[workers] += 1
        number = {1: 3, 2: 100, 3: 1}[counts[workers]]
        return dict(
            passed=True,
            source_set_sha256="sample",
            workers=workers,
            intents_per_second=number,
            accepted_per_second=number,
            pool_busy_denials=number,
            submit_latency={"p95_ms": number},
            rows=[1],
        )

    report = stress.compare(sample)
    assert [item["workers"] for item in report["samples"]] == [6, 16, 32, 16, 32, 6, 32, 6, 16]
    assert all("rows" not in item for item in report["samples"])
    assert [item["submit_p95_ms"] for item in report["medians"]] == [3] * 3


def test_comparison_refuses_changed_workloads(stress):
    def sample(*, rounds, workers, capacity):
        return dict(passed=True, source_set_sha256=str(workers))

    with pytest.raises(RuntimeError, match="workload_changed"):
        stress.compare(sample)


@pytest.mark.parametrize(
    "stderr, code",
    [
        (b'{"error":"storage_unavailable"}', "storage_unavailable"),
        (b"Traceback:\nImportError: confidential-string\n", "ImportError"),
        (b"Unexpected confidential-string", "unknown"),
    ],
)
def test_host_exit_excludes_untrusted_diagnostics(monkeypatch, stress, tmp_path, stderr, code):
    def fail(*args, **kwargs):
        return SimpleNamespace(returncode=2, stderr=stderr)

    monkeypatch.setattr(subprocess, "run", fail)
    with pytest.raises(RuntimeError) as failure:
        stress.cli(tmp_path, "wait")
    assert str(failure.value) == f"host_wait_exit_2_{code}"


def test_resume_only_verified_pending_retry_after_another_job_takes_slot(
    stress, tmp_path, monkeypatch
):
    import time
    from unittest.mock import patch

    from agent_dispatch.execution import Execution

    monkeypatch.setenv(stress.TOKEN_ENV, stress.TOKEN)
    case = next(c for c in stress.workload(1) if c.fault == "repair")
    q = stress.Queue(tmp_path / "queue")
    registry = stress.configure(tmp_path, 12345, 1, 3)
    policy = stress.Selection(registry, stress.POOL, "extract", route=case.route)
    task = policy.submit(
        q, key=case.key, text=case.brief, acceptance=case.contract, retry_on_reject=True
    )
    sibling = policy.submit(q, key="competitor", text="competing task")
    binding = policy.binding_for(q.get_job(task))
    original = q.claim
    claims = []

    def compete(task_id, limits, *, timeout, permit=None, credential_refs=None):
        assert permit is None
        assert credential_refs == binding.credential_refs
        assert task_id == task
        if len(claims) == 1:
            claims.append(
                original(sibling, limits, timeout=timeout, credential_refs=credential_refs)
            )
        elif len(claims) == 2:
            check = q.inspect(task, with_gate=True)
            assert check["blocked_by"] == "pool_busy" and check["state"] == "pending"
            q.finish(claims[-1], Execution("other"), 100)
        item = original(task_id, limits, timeout=timeout, credential_refs=credential_refs)
        claims.append(item)
        return item

    monkeypatch.setattr(q, "claim", compete)
    with patch(
        "agent_dispatch.worker.run_api",
        side_effect=[Execution("{}"), Execution(json.dumps(case.expected))],
    ) as api:
        assert stress.run_with_contention(q, task, binding, case, time.perf_counter_ns()) == (0, 1)
    assert api.call_count == 2 and "value_mismatch" in api.call_args.args[3]
    result = q.inspect(task)
    assert result["state"] == "accepted"
    assert [a["reason"] for a in result["attempts"]] == ["check_failed", "verified"]
    assert q.pools()[0]["reserved_total"] == 3 and q.pools()[0]["held"] == 0


def test_mismatched_attempt_diagnostic_hides_unknown_text(stress):
    case = stress.workload(1)[0]
    fixture = stress.Fixture([case], 1)
    snapshot = {"attempts": [{"reason": "sensitive-text"}], "state": "private-status"}
    with pytest.raises(RuntimeError) as err:
        stress.audit(case, snapshot, fixture)
    assert str(err.value) == "unexpected_attempts/none/other/0/other"


def test_compare_admission_changes_only_execution_gate(stress):
    sequence = []

    def sample(*, rounds, workers, capacity, admission):
        assert (rounds, workers, capacity) == (4, 32, 4)
        sequence.append(int(admission))
        number = [2, 3, 9, 100][sequence.count(admission) - 1] + int(admission)
        return {
            "passed": True,
            "source_set_sha256": "fixed",
            "rows": [{"case": "omit-me"}],
            "accepted_per_second": number,
            "execution_seconds": number + 1,
            "pool_busy_denials": number + 2,
            "wall_seconds": number + 3,
            "deferred_retry_resumptions": number + 4,
            "submission_to_terminal": {"p95_ms": number + 5},
            "submit_latency": {"p95_ms": number + 6},
        }

    report = stress.compare_admission(sample)
    assert sequence == [0, 1, 1, 0, 0, 1, 1, 0]
    assert [item["admission"] for item in report["samples"]] == sequence
    assert report["source_set_sha256"] == "fixed" and "omit-me" not in json.dumps(report)
    assert report["medians"] == [
        dict(
            admission=bool(i),
            runs=4,
            accepted_per_second=6 + i,
            execution_seconds=7 + i,
            pool_busy_denials=8 + i,
            wall_seconds=9 + i,
            deferred_retry_resumptions=10 + i,
            terminal_p95_ms=11 + i,
            submit_p95_ms=12 + i,
        )
        for i in (0, 1)
    ]


def test_compare_admission_refuses_mixed_snapshots(stress):
    def sample(**opts):
        return dict(passed=True, source_set_sha256=str(opts["admission"]))

    with pytest.raises(RuntimeError, match="workload_changed"):
        stress.compare_admission(sample)


def test_single_host_admission_preserves_overflow_and_reconciliation(stress):
    result = stress.run(rounds=1, workers=6, capacity=3, admission=True)
    assert result["concurrent_submissions"] == 64
    assert result["requests"] == result["reservations"] == 36
    assert result["pool_busy_denials"] >= 1 and result["overflow_denied"]
    assert result["peak_http_work"] == result["peak_held"] == 3
    assert result["reconciled"] == 2 and result["held_final"] == 0
