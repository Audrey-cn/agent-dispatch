import json
import subprocess
import sys
from pathlib import Path

import pytest

from agent_dispatch.cli import main

PROFILE = str(Path(__file__).resolve().parents[1] / "examples" / "profile.json")


@pytest.mark.parametrize(
    ("scenario", "code", "outcome", "statuses"),
    [
        ("ok", 0, "accepted", ["completed"]),
        ("recover", 0, "accepted", ["failed", "completed"]),
        ("exhausted", 1, "failed", ["failed", "failed"]),
    ],
)
def test_demo_ledger_retains_all_attempts(capsys, scenario, code, outcome, statuses):
    assert main(["demo", "--scenario", scenario, "--format", "ledger"]) == code
    ledger = json.loads(capsys.readouterr().out)
    assert ledger["schema"] == "uaek.task-cost-ledger/v1"
    (task,) = ledger["tasks"]
    assert task["outcome"] == outcome
    attempts = ledger["attempts"]
    assert [row["status"] for row in attempts] == statuses
    assert len({row["attempt_id"] for row in attempts}) == len(attempts)
    for row in attempts:
        assert row["task_id"] == task["task_id"]
        assert row["model_calls"] == 0
        assert row["measured_cost"] is None
        assert row["elapsed_ns"] >= 0


def test_cli_recovers_by_default(capsys):
    assert main(["demo"]) == 0
    receipt = json.loads(capsys.readouterr().out)
    assert receipt["demo"] and receipt["artifact"] == "2"
    assert [a["reason"] for a in receipt["attempts"]] == ["missing_artifact", "verified"]


def test_cli_no_eligible_route(capsys):
    assert main(["plan", PROFILE, "--capability", "summarize", "--local-only"]) == 1
    assert json.loads(capsys.readouterr().out)["selected"] is None


@pytest.mark.parametrize(
    "data",
    [
        b'{"version":1,"routes":[],"token":"sensitive"}',
        b'{"version":1,"routes":[],"routes":["sensitive"]}',
        b"sensitive",
        b"sensitive\xff",
    ],
)
def test_invalid_input_is_not_echoed(tmp_path, capsys, data):
    path = tmp_path / "profile.json"
    path.write_bytes(data)
    assert main(["plan", str(path), "--capability", "count"]) == 2
    output = capsys.readouterr()
    assert not output.out
    assert output.err and "sensitive" not in output.err


def test_installed_module_works_outside_project(tmp_path):
    result = subprocess.run(
        [sys.executable, "-m", "agent_dispatch", "plan", PROFILE, "--capability", "count"],
        cwd=tmp_path,
        capture_output=True,
        check=True,
        timeout=10,
    )
    assert json.loads(result.stdout)["selected"] == "local-count"
    assert not list(tmp_path.iterdir())
