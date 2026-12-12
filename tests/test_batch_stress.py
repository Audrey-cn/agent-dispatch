"""The fairness oracle is based on ticket order and HTTP arrivals, not elapsed time."""

import json
import runpy
import subprocess
import sys
from collections import Counter
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.queue import digest

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "batch_stress.py"


@pytest.fixture(scope="module")
def stress():
    return SimpleNamespace(**runpy.run_path(str(SCRIPT)))


@pytest.mark.parametrize("jobs", [True, 0, 7, 65, 9.5])
def test_invalid_size_rejected_before_any_child_or_listener(stress, jobs):
    with pytest.raises(ValueError, match="invalid_jobs"):
        stress.run(jobs)


def test_batch_answers_are_distinct_independent_and_exact(stress):
    answers = set()
    for name in stress.HOSTS:
        case = stress.manifest(name, 64)
        assert case["id"] == name and len(case["tasks"]) == 64
        for item in case["tasks"]:
            body = json.loads(item["text"])
            assert body["host"] == name and body["item"] == item["id"]
            expected = digest(f"{name}/{item['id']}/{sum(body['values'])}")
            assert expected == item["expected_sha256"]
            answers.add(expected)
    assert len(answers) == 128


@pytest.mark.parametrize(
    ("order", "tickets", "reason"),
    [
        ("AABA", "AB", "ticket_overtaken"),
        ("AAAB", "BA", "ticket_overtaken"),
        ("AAAAB", "AB", "ticket_overtaken"),
        ("AAAAAAAA" + "B" * 8, "AB", "late_host_starved"),
        ("ABAB", "AB", "first_wave_wrong_host"),
        ("AAAA", "AB", "late_host_absent"),
        ("AAAB", "AAB", "missing_or_excess_tickets"),
        ("AAAB", "A", "missing_or_excess_tickets"),
    ],
)
def test_oracle_rejects_overtaking_starvation_and_invalid_setup(stress, order, tickets, reason):
    def decode(s):
        return ["early" if c == "A" else "late" for c in s]

    with pytest.raises(stress.Failed, match=reason):
        stress.fairness(decode(order), decode(tickets), 8)


def test_oracle_uses_actual_place_in_line(stress):
    order = ["early", "early", "late", "early"]
    verdict = stress.fairness(order, ["late", "early"], 8)
    assert verdict["first_late_position"] == 3 and verdict["early_unsent_at_first_late"] == 6


def test_host_failure_does_not_relay_cli_output(stress):
    failed = SimpleNamespace(
        returncode=1, communicate=lambda timeout: (b"private-result", b"private-info")
    )
    with pytest.raises(stress.Failed, match="^host_exit$"):
        stress.result(failed)


def test_real_multi_process_loopback_and_restart(tmp_path, stress):
    result = subprocess.run(
        [sys.executable, "-I", "-B", str(SCRIPT), "--jobs", "8"],
        cwd=tmp_path,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=120,
    )
    assert result.returncode == 0, result.stdout
    assert not result.stderr
    report = json.loads(result.stdout)
    assert report["passed"] and report["cohort"] == "synthetic"
    assert (
        report["requests"]
        == report["reservations"]
        == report["accepted"]
        == report["quota_charged"]
        == 16
    )
    assert report["capacity"] == report["peak_held"] == report["peak_http"] == 2
    assert report["overflow_denied"] and report["writer_contention"]
    assert report["held_final"] == report["replay_requests"] == 0
    assert report["pending_reused"] == 8 and report["completed_reused"] == 16
    assert report["model_tokens"] is None and report["measured_cost"] is None
    measures = report["latency_ms"]
    for part in ("submitted_to_row", "row_to_claim", "claim_to_settle"):
        assert measures[part]["samples"] == 16
        assert 0 <= measures[part]["p95"] <= measures["submitted_to_settle"]["p95"]
    order = report["received_order"]
    assert Counter(order) == {"A": 8, "B": 8}
    fair = report["fairness"]
    assert (
        3 <= fair["first_late_position"] == order.index("B") + 1 == 3 + fair["earlier_tickets"] <= 4
    )
    assert fair["early_unsent_at_first_late"] == 8 - order.index("B") >= 5
    for sensitive in (
        stress.TOKEN,
        stress.TOKEN_ENV,
        "127.0.0.1",
        str(tmp_path),
        "task_id",
        "item-",
        "fixture-sum",
    ):
        assert sensitive not in result.stdout.decode()


def test_same_total_does_not_hide_duplicated_http_work(stress):
    cases = [stress.manifest(name, 8) for name in stress.HOSTS]
    recorder = stress.Recorder(cases)
    recorder.peak = 2
    recorder.seen = [(m["id"], row["id"]) for m in cases for row in m["tasks"]]
    recorder.seen[-1] = recorder.seen[0]
    with pytest.raises(stress.Failed, match="duplicate_or_missing_request"):
        stress.audit(cases, {}, recorder, None)
