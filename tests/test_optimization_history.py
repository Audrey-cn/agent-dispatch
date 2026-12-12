"""Check conditional history against actual queue, cascade and verifier records."""

import io
from dataclasses import replace
from types import SimpleNamespace

import pytest

from agent_dispatch.cascade import cascade
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.optimization_history import Samples, history
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.task_grade import grade

WORKER, LEAD = "demo-01", "demo-02"
OK = "version-1"
TARGET = grade("extract", "Extract version", expected_sha256=digest(OK))


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    root = tmp_path / "project"
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "config"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("DEMO_KEY", "test-credential")
    responses = []

    def api(endpoint, model, env, prompt, **kwargs):
        reply = responses.pop(0)
        if isinstance(reply, Execution):
            return reply
        return Execution(artifact=reply, model=model, usage={"total_tokens": 43})

    monkeypatch.setattr("agent_dispatch.worker.run_api", api)

    def cli(*args, code=0):
        status = main(["--project", str(root), *args])
        output = capfd.readouterr()
        assert status == code, output

    cli(
        "init",
        "--endpoint",
        "http://127.0.0.1:65530/chat",
        "--type",
        "extract",
        "--type",
        "translate",
        "--key-env",
        "DEMO_KEY",
        "--pool",
        "sample",
        "--prefix",
        "demo",
        "--model",
        "worker",
        "--model",
        "lead",
        "--max-attempts",
        "80",
        "--max-tokens",
        "256",
    )
    project = load_project(root)
    q = Queue(root / "jobs.sqlite3")
    bindings = {name: project.policy("extract").registry.resolve(name) for name in (WORKER, LEAD)}

    def group(target=TARGET, available=bindings, lead=LEAD):
        return history(q, "extract", target, available, lead)

    def chain(name, stages, answers, *, size=1, kinds=None, text="Extract version"):
        responses.extend(answer for answer in answers for _ in range(size))
        data = dict(
            schema="agent-dispatch.cascade/v1",
            id=name,
            replayable=True,
            stages={
                stage: dict(
                    type=(kinds or {}).get(stage, "extract"),
                    route=LEAD if stage == "lead" else WORKER,
                )
                for stage in stages
            },
            parts=[dict(id=f"p{i}", text=text, expected_sha256=digest(OK)) for i in range(size)],
            budget=dict(max_attempts=3 * size, max_output_tokens=3 * size * 256),
        )
        pin = cascade(project, q, data)["plan_sha256"]
        result = cascade(project, q, data, approved=pin, execute=True)
        assert not responses
        return result

    return SimpleNamespace(
        chain=chain, group=group, cli=cli, responses=responses, bindings=bindings
    )


def test_filtered_repair_never_creates_direct_handoffs(lab):
    report = lab.chain(
        "mixed",
        ["worker", "repair", "lead"],
        ["bad", "bad", OK],
        size=5,
        kinds={"repair": "translate"},
    )
    assert report["accepted"] == 5 and report["cost"]["attempts"] == 15
    results = lab.group()
    worker = results[WORKER]
    assert worker.worker.count == worker.worker.retryable == 5
    assert worker.repair.count == worker.repair_lead.count == worker.lead.count == 0
    assert results[LEAD].worker.count == 0


def test_distinct_cascade_paths_and_solo_lead(lab):
    lab.chain("solo", ["lead"], [OK])
    lab.chain("single", ["worker"], [OK])
    lab.chain("repair", ["worker", "repair"], ["wrong", OK])
    lab.chain("direct", ["worker", "lead"], ["wrong", OK], size=2)
    lab.chain("triple", ["worker", "repair", "lead"], ["wrong", "wrong", OK])
    results = lab.group()
    assert results[LEAD].worker.count == results[LEAD].worker.passed == 1
    summary = results[WORKER].describe(lab.bindings[WORKER], 10)
    assert (summary["samples"], summary["passed"], summary["retryable"]) == (5, 1, 4)
    assert summary["tokens"] == 43 and summary["output_cap"] == 256
    assert summary["repair"]["samples"] == 2 and summary["repair"]["retryable"] == 1
    assert summary["lead"]["samples"] == summary["lead"]["passed"] == 2
    assert summary["repair_lead"]["samples"] == summary["repair_lead"]["passed"] == 1
    assert lab.group(lead=None)[WORKER].lead.count == 0
    assert lab.group(available={WORKER: lab.bindings[WORKER]})[WORKER].repair_lead.count == 0


def test_plain_ask_repair_before_any_cascade(lab, monkeypatch):
    lab.responses.extend(["wrong", OK])
    monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(b"Extract version")))
    lab.cli(
        "ask",
        "--type",
        "extract",
        "--key",
        "demo",
        "--route",
        WORKER,
        "--retry-on-reject",
        "--expect-sha256",
        digest(OK),
    )
    worker = lab.group()[WORKER]
    assert (
        worker.worker.count
        == worker.worker.retryable
        == worker.repair.count
        == worker.repair.passed
        == 1
    )
    assert worker.describe(lab.bindings[WORKER], 100)["tokens"] == 100


def test_nonmatching_history(lab):
    assert lab.group(available={}) == {}
    lab.chain("long", ["worker"], [OK], text="extract " + "x" * 2048)
    lab.chain("blocked", ["worker"], [OK], text="local only")
    lab.chain("mixed", ["worker", "repair", "lead"], ["x", "y", OK], kinds={"worker": "translate"})
    lab.chain("other", ["worker", "lead"], ["wrong", OK], kinds={"worker": "translate"})
    assert lab.group()[WORKER].worker.count == lab.group()[LEAD].worker.count == 0
    lab.chain("current", ["worker"], [OK])
    assert lab.group()[WORKER].worker.count == 1
    changed = replace(lab.bindings[WORKER], model="changed")
    assert lab.group(available={WORKER: changed})[WORKER].worker.count == 0
    assert lab.group(target=dict(TARGET, verification="json"))[WORKER].worker.count == 0


def test_missing_usage_blocks_only_the_affected_stage(lab):
    lab.chain("repair", ["worker", "repair"], ["wrong", Execution(artifact=OK, model="worker")])
    stats = lab.group()[WORKER]
    assert stats.worker.retryable == 1 and stats.worker.tokens == 43
    assert stats.repair.blocked == "token_usage_unknown"
    assert stats.repair.stats(100)["tokens"] is None


def test_terminal_rejections_count_even_without_followup(lab):
    lab.chain("end", ["worker", "lead"], ["wrong", "wrong"])
    stats = lab.group()[WORKER]
    assert stats.worker.retryable == stats.lead.retryable == 1
    assert stats.lead.tokens == 43 and stats.lead.passed == 0


def test_nonquality_failures_cost_tokens_but_cannot_trigger_replay(lab):
    bucket = Samples()
    row = dict(state="failed", reason="timeout", settled_at=1, elapsed_ns=1, model="worker")
    for ob in (
        '{"model":"worker","usage":{"total_tokens":43}}',
        '{"model":"worker","http_status":503,"usage":{"total_tokens":10}}',
    ):
        assert not bucket.observe(dict(row, observation=ob), lab.bindings[WORKER])
    assert bucket.stats(0) == dict(samples=2, passed=0, retryable=0, tokens=27, wait_ms=1)


@pytest.mark.parametrize(
    "changes,reason",
    [
        (dict(state="running"), "unresolved_history"),
        (dict(settled_at=None), "unresolved_history"),
        (dict(model="different"), "model_unverified"),
        (
            dict(observation='{"model":"worker","usage":{"completion_tokens":30}}'),
            "token_usage_unknown",
        ),
        (dict(elapsed_ns=None), "timing_unknown"),
    ],
)
def test_unusable_examples_cannot_be_imputed(lab, changes, reason):
    bucket = Samples()
    row = dict(
        state="accepted",
        reason="verified",
        settled_at=1,
        elapsed_ns=1,
        model="worker",
        observation='{"model":"worker","usage":{"total_tokens":43}}',
    )
    assert not bucket.observe(row | changes, lab.bindings[WORKER])
    assert bucket.blocked == reason and bucket.stats(100)["tokens"] is None
    assert bucket.passed == bucket.retryable == 0
