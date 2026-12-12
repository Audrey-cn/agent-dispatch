"""Pinned independent JSON checks and minimal feedback on an authorized retry."""

import json
from dataclasses import replace
from unittest.mock import patch

import pytest

from agent_dispatch.cli import main
from agent_dispatch.comparison import compare
from agent_dispatch.execution import Execution
from agent_dispatch.ledger import task_ledger
from agent_dispatch.queue import Job, Pool, Queue
from agent_dispatch.worker import parse_binding, run_job

EXPECTED = {"start": 0, "replay": 1, "repeat": 2}
FULL = [{"path": [], "equals": EXPECTED}]
PART = [{"path": ["replay"], "equals": 1}]


def encode(checks):
    return json.dumps({"schema": "agent-dispatch.acceptance/v1", "checks": checks})


def contract(checks):
    from agent_dispatch.acceptance import compile_contract

    return compile_contract(encode(checks).encode())


def job(checks=FULL):
    return Job(
        "work",
        "compute",
        "extract",
        "route",
        "api",
        "shared",
        "b" * 64,
        acceptance=contract(checks),
    )


@pytest.mark.parametrize(
    "body,status,reason",
    [
        ('{"repeat":2,"replay":1, "start":0}', "accepted", "verified"),
        ('{"start":0,"replay":true,"repeat":2}', "failed", "check_failed"),
        ('{"start":0,"replay":1,"repeat":2,"unexpected":1}', "failed", "check_failed"),
        ('{"replay":0,"replay":1}', "failed", "check_failed"),
        ('{"start":0,"replay":1.0,"repeat":2}', "failed", "check_failed"),
        ('{"start":0,"replay":1,"repeat":NaN}', "failed", "check_failed"),
        ("not-json", "failed", "check_failed"),
    ],
)
def test_exact_json_is_typed_and_strict(tmp_path, body, status, reason):
    q = Queue(tmp_path / "db")
    task = q.submit(job())
    q.finish(q.claim(task, Pool(1, 5), timeout=1), Execution(body), 2)
    snapshot = q.inspect(task)
    assert snapshot["state"] == status and snapshot["events"][-1]["reason"] == reason
    assert snapshot["acceptance"]["complete"] is True
    assert snapshot["attempts"][0]["observation"]["verification"]["passed"] == (
        status == "accepted"
    )
    assert "replay" not in json.dumps(snapshot)


def test_partial_contract_keeps_human_review_and_preserves_intent(tmp_path):
    q = Queue(tmp_path / "db")
    j = job(PART)
    task = q.submit(j)
    q.finish(q.claim(task, Pool(1, 5), timeout=1), Execution('{"replay":1}'), 9)
    assert q.inspect(task)["state"] == "review"
    assert Queue(q.path).submit(j) == task
    with pytest.raises(ValueError, match="key_conflict"):
        q.submit(job())
    other = q.submit(replace(job(), key="other"))
    with pytest.raises(ValueError, match="comparison_mismatch"):
        compare(q, task, other)


@pytest.mark.parametrize(
    "bad",
    [
        [],
        [{"path": [], "equals": 0, "exec": "run"}],
        [{"path": [-1], "equals": 0}],
        [{"path": [True], "equals": None}],
        [{"path": [], "equals": 1.5}],
        FULL + PART + PART,
        FULL + [{"path": ["replay"], "equals": 0}],
        [{"path": ["x"], "equals": {}}, {"path": ["x", "field"], "equals": "no"}],
        [{"path": ["a"] * 33, "equals": 2}],
    ],
)
def test_reject_bad_and_contradictory_contracts(bad):
    with pytest.raises(ValueError, match="invalid_acceptance"):
        contract(bad)


def test_check_failures_retry_once_with_index_only_and_original_acceptance(tmp_path, monkeypatch):
    q = Queue(tmp_path / "db")
    cfg = {
        "version": 1,
        "kind": "api",
        "model": "mock",
        "pool": "shared",
        "route": "route",
        "max_parallel": 1,
        "max_attempts": 3,
        "timeout": 1,
        "max_tokens": 200,
        "endpoint": "https://example.invalid/chat/completions",
        "key_env": "EXAMPLE_ONLY",
    }
    b = parse_binding(cfg, tmp_path)
    monkeypatch.setenv("EXAMPLE_ONLY", "synthetic")
    j = replace(
        job([{"path": ["hidden_case", 0], "equals": "hidden_answer"}]),
        binding_hash=b.fingerprint,
        retry_on_reject=True,
    )
    task = q.submit(j)
    prompts = []

    def fake(*args, **kwargs):
        prompts.append(args[3])
        return Execution('{"hidden_case":["untrusted_message"]}')

    with patch("agent_dispatch.worker.run_api", side_effect=fake):
        run_job(q, task, b)
    assert prompts[0] == "compute" and prompts[1].startswith("compute")
    assert "1" in prompts[1] and "value_mismatch" in prompts[1]
    assert all(s not in prompts[1] for s in ("hidden_answer", "hidden_case", "untrusted_message"))
    record = q.inspect(task)
    assert record["state"] == "failed" and len(task_ledger(record)["attempts"]) == 2
    assert "hidden_case" not in json.dumps(record)
    assert record["attempts"][0]["observation"]["verification"]["failed"] == [
        {"check": 1, "reason": "value_mismatch"}
    ]


def test_cli_acceptance_loaded_at_submit_only(tmp_path, monkeypatch, capsys):
    import io

    cfg = {
        "version": 1,
        "kind": "api",
        "model": "mock",
        "pool": "shared",
        "route": "route",
        "max_parallel": 1,
        "max_attempts": 3,
        "timeout": 1,
        "max_tokens": 200,
        "endpoint": "https://example.invalid/chat/completions",
        "key_env": "EXAMPLE_ONLY",
    }
    binding = tmp_path / "binding"
    binding.write_text(json.dumps(cfg))
    profile = tmp_path / "profile"
    profile.write_text(
        json.dumps(
            {
                "version": 1,
                "routes": [
                    {
                        "id": "route",
                        "kind": "api",
                        "pool": "shared",
                        "enabled": True,
                        "priority": 0,
                        "capabilities": ["extract"],
                    }
                ],
            }
        )
    )
    checks = tmp_path / "checks"
    checks.write_text(encode(FULL))
    monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(b"compute")))
    monkeypatch.setenv("EXAMPLE_ONLY", "synthetic")
    common = ["--db", str(tmp_path / "db")]
    assert (
        main(
            [
                *common,
                "submit",
                "--key",
                "case",
                "--capability",
                "extract",
                "--binding",
                str(binding),
                "--pool",
                "shared",
                "--profile",
                str(profile),
                "--stdin",
                "--acceptance",
                str(checks),
            ]
        )
        == 0
    )
    record = json.loads(capsys.readouterr().out)
    checks.write_text("changed")
    with patch("agent_dispatch.worker.run_api", return_value=Execution(json.dumps(EXPECTED))):
        assert main([*common, "run", record["task_id"], "--binding", str(binding)]) == 0
    assert json.loads(capsys.readouterr().out)["state"] == "accepted"


def test_mcp_contract_is_pinned_and_its_private_text_never_returned(tmp_path, monkeypatch):
    import asyncio

    from agent_dispatch.bridge import DispatchTools

    profile = {
        "version": 1,
        "routes": [
            {
                "id": "route",
                "kind": "api",
                "pool": "shared",
                "enabled": True,
                "priority": 0,
                "capabilities": ["extract"],
            }
        ],
    }
    cfg = {
        "version": 1,
        "kind": "api",
        "model": "mock",
        "pool": "shared",
        "route": "route",
        "max_parallel": 1,
        "max_attempts": 3,
        "timeout": 1,
        "max_tokens": 200,
        "endpoint": "https://example.invalid/chat/completions",
        "key_env": "EXAMPLE_ONLY",
    }
    binding = parse_binding(cfg, tmp_path)
    monkeypatch.setenv("EXAMPLE_ONLY", "fixture")
    q = Queue(tmp_path / "db")
    tools = DispatchTools(q, profile, "extract", binding, acceptance=contract(FULL))
    assert not tools.dispatch_info()["requires_review"]
    t = tools.submit_task("id", "compute")["task_id"]
    with patch("agent_dispatch.worker.run_api", return_value=Execution(json.dumps(EXPECTED))):
        info = asyncio.run(tools.run_task(t))
    assert info["state"] == "accepted" and info["next_action"] == "deliver"
    assert info["evidence"][0]["verification"]["passed"]
    assert "replay" not in json.dumps(info)
    for other in [contract(PART), None]:
        changed = DispatchTools(q, profile, "extract", binding, acceptance=other)
        with pytest.raises(ValueError, match="unknown_task"):
            changed.inspect_task(t, True)
