"""Sequence, pin, meter, recover, and verify DAG delivery in an isolated queue."""

import copy
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.workflow import workflow

EXAMPLES = Path(__file__).parents[1] / "examples"
VALUE = "17"
TEXT = "Extract the version from release tag 17"
CHECK = {
    "schema": "agent-dispatch.acceptance/v1",
    "checks": [{"path": [], "equals": {"release": "17"}}],
}
NODE = dict(id="a", type="extract", text=TEXT, expected_sha256=digest(VALUE))
SECOND = dict(NODE, id="b", needs=["a"], text="Extract version from tag v17")
LOCAL = dict(id="c", type="sha256", input_from="b")
DATA = dict(
    schema="agent-dispatch.workflow/v1",
    id="release",
    policy=json.loads((EXAMPLES / "optimize.json").read_text()),
    budget=dict(max_attempts=2, max_output_tokens=512),
    nodes=[LOCAL, SECOND, NODE],
)


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    root = tmp_path / "project"
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("DEMO_KEY", "fixture-only")
    calls = []
    responses = []

    def api(endpoint, model, env, prompt, **kw):
        calls.append(prompt)
        return (
            responses.pop(0)
            if responses
            else Execution(VALUE, model=model, usage={"total_tokens": 200})
        )

    monkeypatch.setattr("agent_dispatch.worker.run_api", api)

    def cli(*args, rc=0):
        code = main(["--project", str(root), *map(str, args)])
        out, err = capfd.readouterr()
        assert code == rc, (out, err)
        return json.loads(err if code == 2 else out)

    cli(
        "init",
        "--endpoint",
        "https://service.invalid/v1/chat/completions",
        "--type",
        "extract",
        "--key-env",
        "DEMO_KEY",
        "--pool",
        "sample",
        "--prefix",
        "demo",
        "--model",
        "worker",
        "--max-attempts",
        "80",
        "--max-tokens",
        "256",
    )
    p = load_project(root)
    q = Queue(root / "jobs.sqlite3")

    def seed():
        b = p.registry.resolve("demo-01")
        for i in range(5):
            task = p.policy("extract").submit(
                q, key=f"seed-{i}", text=f"Extract number {i}", expected_sha256=digest(str(i))
            )
            claim = q.claim(task, b.limits, timeout=10, credential_refs=b.credential_refs)
            q.finish(
                claim, Execution(str(i), model=b.model, usage={"total_tokens": 100}), 12_000_000
            )

    def run(manifest=DATA, **kw):
        return workflow(p, q, manifest, **kw)

    return SimpleNamespace(
        cli=cli, p=p, q=q, run=run, seed=seed, calls=calls, responses=responses, root=root
    )


def test_static_pins_keep_second_node_after_first_changes_history(lab):
    lab.seed()
    pre = lab.run()
    assert pre["state"] == "preview" and not pre["registered"]
    assert pre["estimate"] == {
        "max_attempts": 2,
        "max_output_tokens": 512,
        "estimated_total_tokens": 392,
        "estimated_external_tokens": 200,
    }
    assert [n["id"] for n in pre["nodes"]] == ["a", "b", "c"]
    assert [n["source"] for n in pre["nodes"]] == ["auto", "auto", "local"]
    assert TEXT not in str(pre) and not lab.calls
    pin = pre["plan_sha256"]
    first = lab.run(approved=pin, execute=True, steps=1)
    assert first["state"] == "ready" and first["next"] == "b" and first["accepted"] == 1
    assert lab.calls == [TEXT]
    assert lab.run()["plan_sha256"] == pin
    with pytest.raises(ValueError, match="workflow_result_unavailable"):
        lab.run(approved=pin, result="b")
    assert lab.run(approved=pin, result="a")["untrusted_artifact"] == VALUE
    assert lab.calls == [TEXT]
    fresh = workflow(load_project(lab.root), Queue(lab.q.path), DATA, approved=pin, execute=True)
    assert fresh["state"] == "accepted" and fresh["accepted"] == 3
    assert "untrusted_artifact" not in fresh
    assert fresh["cost"]["attempts"] == 3 and fresh["cost"]["external_attempts"] == 2
    assert fresh["cost"]["total_tokens"] == 400 and fresh["cost"]["elapsed_ns"] > 0
    assert fresh["cost"]["host_tokens"] is None and fresh["cost"]["measured_total_tokens"] is None
    assert [r["plan_sha256"] for r in fresh["nodes"]] == [r["plan_sha256"] for r in pre["nodes"]]
    assert lab.run(approved=pin, result="c")["untrusted_artifact"] == digest(VALUE)
    assert lab.run(approved=pin, execute=True) == fresh
    assert lab.calls == [TEXT, SECOND["text"]]
    assert lab.cli("forecast")["plans"] == 2


def test_host_handoff_is_approved_exact_idempotent_and_inert(lab):
    m = DATA | {
        "nodes": [
            dict(id="one", type="extract", text=TEXT, acceptance=CHECK),
            dict(id="two", type="json", input_from="one"),
        ]
    }
    pre = lab.run(m)
    pin = pre["plan_sha256"]
    assert pre["nodes"][0]["source"] == "host"
    r = lab.run(m, approved=pin, execute=True)
    assert r["state"] == "retain_main" and r["can_supply"] and r["next"] == "one"
    with pytest.raises(ValueError, match="workflow_check_failed"):
        lab.run(m, approved=pin, supply="one", artifact='{"release":"17","extra":true}')
    body = '{ "release" : "17" }'
    accepted = lab.run(m, approved=pin, supply="one", artifact=body)
    assert accepted["next"] == "two" and accepted["state"] == "ready"
    assert lab.run(m, approved=pin, supply="one", artifact=body) == accepted
    with pytest.raises(ValueError, match="workflow_handoff_conflict"):
        lab.run(m, approved=pin, supply="one", artifact='{"release":"17"}')
    assert lab.run(m, approved=pin, execute=True)["state"] == "accepted"
    assert lab.run(m, approved=pin, result="two")["untrusted_artifact"] == '{"release":"17"}'
    assert not lab.calls
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE workflow_handoffs_v1 SET body='bad'")
    with pytest.raises(ValueError, match="workflow_evidence_changed"):
        lab.run(m, approved=pin, result="two")


def test_quality_failure_requires_explicit_verified_host_supply(lab):
    lab.seed()
    pin = lab.run()["plan_sha256"]
    lab.responses.append(Execution("wrong", model="worker", usage={"total_tokens": 88}))
    fail = lab.run(approved=pin, execute=True)
    assert fail["state"] == "failed" and fail["next"] == "a" and fail["can_supply"]
    assert "wrong" not in str(fail)
    assert lab.run(approved=pin, execute=True) == fail and lab.calls == [TEXT]
    with pytest.raises(ValueError, match="workflow_handoff_unavailable"):
        lab.run(approved=pin, supply="b", artifact=VALUE)
    with pytest.raises(ValueError, match="workflow_check_failed"):
        lab.run(approved=pin, supply="a", artifact="wrong")
    partial = lab.run(approved=pin, supply="a", artifact=VALUE)
    assert partial["nodes"][0]["replaced_failure"] and partial["next"] == "b"
    success = lab.run(approved=pin, execute=True)
    assert success["state"] == "accepted" and success["cost"]["failed_attempts"] == 1
    assert success["cost"]["total_tokens"] == 288 and success["nodes"][0]["failed_tokens"] == 88
    assert success["nodes"][0]["source"] == "host" and success["nodes"][0]["decision"] == "auto"
    assert len(lab.calls) == 2


def test_unknown_effect_stops_successors_and_cannot_be_overwritten(lab):
    lab.seed()
    pin = lab.run()["plan_sha256"]
    lab.responses.append(Execution(error="timeout"))
    out = lab.run(approved=pin, execute=True)
    assert out["state"] == "reconcile" and out["next"] == "a"
    assert out["cost"]["total_tokens"] is None and not out["can_supply"]
    with pytest.raises(ValueError, match="workflow_handoff_unavailable"):
        lab.run(approved=pin, supply="a", artifact=VALUE)
    assert lab.run(approved=pin, execute=True)["state"] == "reconcile"
    assert len(lab.calls) == 1


def test_missing_counters_stay_unknown(lab):
    lab.seed()
    pin = lab.run()["plan_sha256"]
    lab.responses.append(Execution(VALUE, model="worker"))
    r = lab.run(approved=pin, execute=True)
    assert r["state"] == "accepted" and r["cost"]["known_tokens"] == 200
    assert r["cost"]["total_tokens"] is None and r["cost"]["metered_attempts"] == 1


def test_competing_host_sees_running_and_does_not_start_next(lab, monkeypatch):
    lab.seed()
    pin = lab.run()["plan_sha256"]
    called = threading.Event()
    resume = threading.Event()

    def pause(endpoint, model, env, prompt, **kw):
        lab.calls.append(prompt)
        called.set()
        assert resume.wait(8)
        return Execution(VALUE, model=model, usage={"total_tokens": 123})

    monkeypatch.setattr("agent_dispatch.worker.run_api", pause)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(lab.run, approved=pin, execute=True)
        try:
            assert called.wait(8)
            second = lab.run(approved=pin, execute=True)
            assert second["state"] == "running" and second["next"] == "a" and lab.calls == [TEXT]
        finally:
            resume.set()
        assert first.result(timeout=8)["state"] == "accepted"
    assert lab.calls == [TEXT, SECOND["text"]]


@pytest.mark.parametrize(
    "key,limit", [("max_attempts", 1), ("max_output_tokens", 511), ("max_estimated_tokens", 391)]
)
def test_full_budget_before_first_node(lab, key, limit):
    lab.seed()
    m = DATA | {"budget": DATA["budget"] | {key: limit}}
    r = lab.run(m)
    assert r["state"] == "blocked" and r["blocked_by"] == key
    assert not lab.run(m, execute=True, approved=r["plan_sha256"])["registered"] and not lab.calls


def test_no_new_approval_without_new_id_or_new_preview(lab):
    pin = lab.run()["plan_sha256"]
    lab.seed()
    with pytest.raises(ValueError, match="stale_workflow_plan"):
        lab.run(approved=pin, execute=True)
    pin = lab.run()["plan_sha256"]
    lab.run(approved=pin, execute=True, steps=1)
    changed = copy.deepcopy(DATA)
    changed["nodes"][-1]["text"] = "Extract another number"
    with pytest.raises(ValueError, match="workflow_id_conflict"):
        lab.run(changed, approved=pin, execute=True)
    assert lab.calls == [TEXT]
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE workflows_v1 SET decisions='[]'")
    with pytest.raises(ValueError, match="workflow_evidence_changed"):
        lab.run(approved=pin, execute=True)


@pytest.mark.parametrize(
    "bad",
    [
        {"nodes": [dict(NODE, needs=["b"]), SECOND]},
        {"nodes": [dict(NODE, needs=["missing"])]},
        {"nodes": [dict(NODE, needs=["a"])]},
        {"nodes": [NODE, NODE]},
        {
            "nodes": [
                NODE,
                dict(id="b", type="extract", input_from="a", expected_sha256=digest(VALUE)),
            ]
        },
        {"nodes": [dict(NODE, input_from="other")]},
        {"nodes": [dict(NODE, route="../bad")]},
        {"nodes": [dict(NODE, retry=1)]},
        {"nodes": [dict(id="a", type="extract", text=TEXT)]},
        {
            "nodes": [
                dict(
                    id="a",
                    type="extract",
                    text=TEXT,
                    acceptance=CHECK | {"checks": [{"path": ["release"], "equals": "17"}]},
                )
            ]
        },
        {"nodes": [dict(NODE, extra="bad")]},
        {"nodes": [dict(LOCAL, retry=True)]},
        {"nodes": [dict(NODE, expected_sha256="bad")]},
        {"nodes": []},
        {"nodes": [NODE] * 33},
        {"budget": {"max_attempts": True, "max_output_tokens": 512}},
        {"policy": DATA["policy"] | {"requires_tools": True}},
        {"schema": "future"},
        {"expected_bundle_sha256": "bad"},
    ],
)
def test_closed_manifest(lab, bad):
    with pytest.raises(ValueError):
        lab.run(DATA | bad)
    assert not lab.calls


def test_bundle_check_and_local_revalidation(lab):
    m = json.loads((EXAMPLES / "workflow.json").read_text()) | {"expected_bundle_sha256": "0" * 64}
    pin = lab.run(m)["plan_sha256"]
    r = lab.run(m, execute=True, approved=pin)
    assert r["accepted"] == 3 and r["state"] == "failed" and r["blocked_by"] == "bundle_mismatch"
    partial = lab.run(m, approved=pin, result="count")
    assert partial["state"] == "failed" and partial["untrusted_artifact"] == "2"
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE jobs SET artifact='broken' WHERE submit_key=?", (r["nodes"][0]["key"],))
    with pytest.raises(ValueError, match="workflow_evidence_changed"):
        lab.run(m, approved=pin, result="count")


def test_host_estimates_only_raise_per_node_cost_and_pin_it(lab):
    lab.seed()
    m = DATA | {
        "policy": DATA["policy"] | {"solo_tokens": 401},
        "nodes": [
            NODE | {"host_estimate": {"coordination_tokens": 295, "acceptance_tokens": 413}},
            SECOND | {"host_estimate": {"coordination_tokens": 1, "acceptance_tokens": 1}},
        ],
    }
    pre = lab.run(m)
    a, b = pre["nodes"]
    assert a["source"] == "host" and a["reason"] == "no_total_savings"
    assert a["estimated_total_tokens"] == 401
    assert b["source"] == "auto" and b["estimated_total_tokens"] == 196
    assert b["host_estimate"] == {"coordination_tokens": 64, "acceptance_tokens": 32}
    assert pre["estimate"]["estimated_total_tokens"] == 597
    pin = pre["plan_sha256"]
    assert lab.run(m, approved=pin, execute=True)["state"] == "retain_main"
    assert not lab.calls
    lab.run(m, approved=pin, supply="a", artifact=VALUE)
    assert lab.run(m, approved=pin, execute=True)["state"] == "accepted"
    assert lab.calls == [SECOND["text"]]
    with pytest.raises(ValueError, match="workflow_id_conflict"):
        lab.run(approved=pin, execute=True)


@pytest.mark.parametrize(
    "estimate",
    [
        {"coordination_tokens": 1},
        None,
        {"coordination_tokens": 1, "acceptance_tokens": False},
        {"coordination_tokens": 0, "acceptance_tokens": 2},
        {"coordination_tokens": 1, "acceptance_tokens": 2, "override": True},
        {"coordination_tokens": 1, "acceptance_tokens": 10**9 + 1},
    ],
)
def test_invalid_host_estimate(lab, estimate):
    with pytest.raises(ValueError, match="invalid_workflow_host_estimate"):
        lab.run(DATA | {"nodes": [NODE | {"host_estimate": estimate}]})


def test_collect_from_verifies_a_real_local_json_bundle(lab):
    lab.seed()
    expected = '{"a":17,"b":17}'
    collect = dict(
        id="bundle", type="json", collect_from=["b", "a"], expected_sha256=digest(expected)
    )
    m = DATA | {"nodes": [collect, NODE, SECOND]}
    pin = lab.run(m)["plan_sha256"]
    report = lab.run(m, approved=pin, execute=True)
    assert report["state"] == "accepted"
    assert lab.run(m, approved=pin, result="bundle")["untrusted_artifact"] == expected
    assert lab.calls == [TEXT, SECOND["text"]]


def test_collect_from_cannot_feed_a_model_or_merge_ambiguous_json(lab):
    gather = dict(id="bundle", type="json", collect_from=["a"])
    for bad in [
        dict(gather, type="extract", expected_sha256=digest("1")),
        dict(gather, collect_from=["a", "a"]),
        dict(gather, text="17"),
    ]:
        with pytest.raises(ValueError):
            lab.run(DATA | {"nodes": [NODE, bad]})
    value = '{"a":1,"a":2}'
    m = DATA | {"nodes": [NODE | {"expected_sha256": digest(value)}, gather]}
    pin = lab.run(m)["plan_sha256"]
    lab.run(m, approved=pin, supply="a", artifact=value)
    r = lab.run(m, approved=pin, execute=True)
    assert r["state"] == "failed" and r["blocked_by"] == "invalid_workflow_collection"
    assert not lab.calls


def test_cli_local_example_and_explicit_approval(lab):
    cmd = ["workflow", EXAMPLES / "workflow.json"]
    pre = lab.cli(*cmd)
    assert pre["state"] == "preview" and not pre["registered"]
    assert lab.cli(*cmd, "--execute", rc=2)["error"] == "workflow_approval_required"
    assert lab.cli(*cmd, "--steps", "1", rc=2)["error"] == "invalid_workflow_action"
    assert lab.cli(*cmd, "--if-plan", "0" * 64, "--execute", rc=2)["error"] == "stale_workflow_plan"
    cmd.extend(["--if-plan", pre["plan_sha256"]])
    assert lab.cli(*cmd, "--execute", "--steps", 1)["state"] == "ready"
    assert lab.cli(*cmd)["accepted"] == 1
    r = lab.cli(*cmd, "--execute")
    assert r["state"] == "accepted" and r["cost"]["total_tokens"] == 0
    assert lab.cli(*cmd, "--result", "count")["untrusted_artifact"] == "2"
    assert not lab.calls


def test_cli_host_supply_and_invalid_file(lab, tmp_path):
    m = tmp_path / "plan.json"
    m.write_text('{"id":1,"id":2}')
    cmd = ["workflow", m]
    assert lab.cli(*cmd, rc=2)["error"] == "invalid_workflow"
    m.write_text(json.dumps(DATA | {"nodes": [NODE]}))
    pre = lab.cli(*cmd)
    cmd.extend(["--if-plan", pre["plan_sha256"]])
    f = tmp_path / "answer"
    f.write_bytes(b"\xff")
    assert (
        lab.cli(*cmd, "--supply", "a", "--artifact", f, rc=2)["error"]
        == "invalid_workflow_artifact"
    )
    f.write_bytes(b"invalid")
    assert lab.cli(*cmd, "--supply", "a", "--artifact", f, rc=2)["error"] == "workflow_check_failed"
    assert not lab.cli(*cmd)["registered"]
    f.write_bytes(VALUE.encode())
    assert lab.cli(*cmd, "--supply", "a", "--artifact", f)["state"] == "accepted"
    assert lab.cli(*cmd, "--result", "a")["untrusted_artifact"] == VALUE
    assert not lab.calls


def test_resume_recovers_missing_forecast_after_settlement(lab, monkeypatch):
    from agent_dispatch import forecast

    lab.seed()
    pin = lab.run()["plan_sha256"]

    def interrupted(*args, **kw):
        raise InterruptedError

    with monkeypatch.context() as patch:
        patch.setattr(forecast, "record", interrupted)
        with pytest.raises(InterruptedError):
            lab.run(approved=pin, execute=True)
    assert lab.calls == [TEXT]
    assert lab.run(approved=pin)["accepted"] == 1
    assert lab.cli("forecast")["plans"] == 0
    out = lab.run(approved=pin, execute=True)
    assert out["state"] == "accepted"
    assert lab.calls == [TEXT, SECOND["text"]]
    assert lab.cli("forecast")["plans"] == 2
