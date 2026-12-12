"""Check isolated progress, recovery, and exact HTTP work with two constrained pools."""

import json
import runpy
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "mixed_pool_stress.py"


@pytest.fixture(scope="module")
def stress():
    return SimpleNamespace(**runpy.run_path(str(SCRIPT)))


@pytest.mark.parametrize("rounds,jobs", [(True, 4), (1, 4), (33, 2), (2, 1), (4, 33), (3, 2.0)])
def test_reject_unbounded_load_before_init(stress, rounds, jobs):
    with pytest.raises(ValueError, match="invalid_load"):
        stress.run(rounds, jobs)


@pytest.mark.parametrize(
    "index,changes",
    [
        (0, {"attempts": 1}),
        (0, {"blocked_by": "pool_exhausted"}),
        (1, {"pool": "west"}),
        (2, {"state": "pending"}),
        (3, {"id": "west-1"}),
    ],
)
def test_progress_requires_untouched_waiters_and_accepted_peer(stress, index, changes):
    rows = [
        dict(id=f"east-{i}", pool="east", state="pending", attempts=0, blocked_by="pool_busy")
        for i in (1, 2)
    ] + [dict(id=f"west-{i}", pool="west", state="accepted", attempts=1) for i in (1, 2)]
    stress.check_partial(rows, "east", "west", 2)
    rows[index].update(changes)
    with pytest.raises(stress.base.Failed, match="independent_pool_stalled"):
        stress.check_partial(rows, "east", "west", 2)


def test_same_total_and_wrong_endpoint_fail_independently(stress):
    tasks = stress.manifest("a-0", "east", "west", 2, True)["tasks"]
    recorder = stress.Recorder("east")
    recorder.prompts.update(row["text"] for row in tasks if row["type"] == "east")
    wrong_pool = {"model": stress.base.MODEL, "messages": [{"content": tasks[-1]["text"]}]}
    with pytest.raises(stress.base.Failed, match="wrong_destination"):
        recorder.reply(wrong_pool)
    recorder.seen = [("a-0", "east-1")] * 2
    with pytest.raises(stress.base.Failed, match="http_mismatch"):
        stress.audit(None, recorder, 0)


def test_two_processes_alternate_saturated_pool_and_recover(tmp_path, stress):
    child = subprocess.run(
        [sys.executable, "-I", "-B", str(SCRIPT), "--rounds", "2", "--jobs", "2"],
        cwd=tmp_path,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=120,
    )
    assert child.returncode == 0, child.stdout
    assert not child.stderr
    result = json.loads(child.stdout)
    assert result["passed"] and result["cohort"] == "synthetic"
    assert result["pending_reused"] == 4
    assert result["completed_reused"] == 16
    assert result["replay_requests"] == 0
    assert result["measured_cost"] is result["model_tokens"] is None
    assert set(result["pools"]) == {"east", "west"}
    for report in result["pools"].values():
        assert report["requests"] == report["accepted"] == report["quota_charged"] == 8
        assert report["reservations"] == 8
        assert report["accepted_during_peer_hold"] == 2
        assert report["peak_http"] == report["peak_held"] == 1
        assert report["held_final"] == 0
        assert 0 <= report["queue_p95_ms"] <= report["queue_max_ms"]
    for private in (stress.base.TOKEN, "127.0.0.1", str(tmp_path), "task_id", "east-1"):
        assert private not in child.stdout.decode()
