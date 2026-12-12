"""Automatic planning at the CLI boundary, using an isolated project and fake model."""

import io
import json
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.cascade import cascade
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.optimization_plan import load_policy, policy_for
from agent_dispatch.optimizer import optimize
from agent_dispatch.project import load_project
from agent_dispatch.queue import Job, Queue, digest

DEFAULT = json.loads((Path(__file__).parents[1] / "examples/optimize.json").read_text())
EXPECTED = digest("17")
TEXT = "Extract number from sample 17"


@pytest.fixture
def lab(tmp_path, monkeypatch, capfd):
    root = tmp_path / "lab"
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "cfg"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("DEMO_KEY", "fixture-only")
    f = tmp_path / "policy.json"
    f.write_text(json.dumps(DEFAULT))
    calls = []
    replies = []

    def model(url, model, env, prompt, **kwargs):
        calls.append(model)
        return (
            replies.pop(0) if replies else Execution("17", model=model, usage={"total_tokens": 240})
        )

    monkeypatch.setattr("agent_dispatch.worker.run_api", model)

    def cli(*args, text=TEXT, rc=0):
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(text.encode())))
        actual = main(["--project", str(root), *map(str, args)])
        out, err = capfd.readouterr()
        assert actual == rc, (out, err)
        return json.loads(err if rc == 2 else out)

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
        "test",
        "--model",
        "large",
        "--model",
        "small",
        "--max-attempts",
        "100",
        "--max-tokens",
        "256",
    )
    project = load_project(root)
    q = Queue(root / "jobs.sqlite3")

    def seed(route="test-02", cost=100, count=5, repair=False, offset=0):
        b = project.registry.resolve(route)
        for i in range(offset, offset + count):
            job = Job(
                f"seed-{route}-{i}",
                TEXT,
                "extract",
                route,
                "api",
                pool=b.pool,
                binding_hash=b.fingerprint,
                expected_sha256=EXPECTED,
                requested_model=b.model,
                retry_on_reject=repair,
            )
            t = q.submit(job)
            for body in ["0", "17"] if repair else ["17"]:
                claim = q.claim(t, b.limits, timeout=10, credential_refs=b.credential_refs)
                usage = {"total_tokens": cost} if cost is not None else None
                q.finish(claim, Execution(body, usage=usage, model=b.model), 12_000_000)

    def run(policy=DEFAULT, **kw):
        opts = dict(
            key="trial",
            kind="extract",
            text=TEXT,
            contract=None,
            expected_sha256=EXPECTED,
            preview=True,
            approved=None,
        )
        return optimize(project, q, policy, **(opts | kw))

    return SimpleNamespace(
        cli=cli, seed=seed, run=run, calls=calls, replies=replies, q=q, f=f, project=project
    )


@pytest.mark.parametrize(
    "changes",
    [
        {"max_attempts": True},
        {"effect": "read"},
        {"max_wait_ms": 0},
        {"max_attempts": 4},
        {"allow_external": 1},
        {"context_tokens": 1.5},
        {"min_final_bps": 10001},
        {"schema": "v2"},
        {"foo": False},
        {"lead_route": "../fake"},
        {"calibrate": 1},
        {"min_savings_bps": False},
        {"min_savings_bps": 0},
        {"min_savings_bps": 10001},
    ],
)
def test_policy_is_closed(changes):
    with pytest.raises(ValueError, match="invalid_optimization_policy"):
        policy_for(DEFAULT | changes)


def test_unreadable_or_duplicate_policy(tmp_path):
    path = tmp_path / "policy"
    for body in ('{"effect": "write",' + json.dumps(DEFAULT)[1:], "[]", "x" * 17000):
        path.write_text(body)
        with pytest.raises(ValueError, match="invalid_optimization_policy"):
            load_policy(path)


def test_cold_and_unsafe_requests_have_no_side_effects(lab):
    assert lab.run()["state"] == "retain_main"
    lab.seed()
    for change, kw, reason in [
        ({"allow_external": False}, {}, "external_not_approved"),
        ({"effect": "write"}, {}, "effect_requires_review"),
        ({"requires_persistent": True}, {}, "requires_persistent"),
        ({}, {"text": "run the script"}, "requires_tools"),
        ({}, {"expected_sha256": None}, "independent_check_required"),
        ({}, {"text": "Extract private results"}, "restricted_text"),
        ({"solo_tokens": 196}, {}, "no_total_savings"),
        ({"max_total_tokens": 195}, {}, "budget_tokens"),
    ]:
        r = lab.run(DEFAULT | change, preview=False, **kw)
        assert not r["delegate"] and r["reason"] == reason
        assert r["token_summary"] != "建议由主模型处理"
    for change, reason in [
        ({"max_wait_ms": 5}, "wait_limit"),
        ({"context_tokens": 256}, "context_limit"),
        ({"max_output_tokens": 128}, "output_limit"),
    ]:
        r = lab.run(DEFAULT | change, preview=False)
        assert not r["delegate"] and reason in {x["reason"] for x in r["excluded"]}
    assert not lab.calls and not lab.cli("forecast")["plans"]


def test_route_comparison_and_solo_history(lab):
    policy = DEFAULT | {"lead_route": "test-01"}
    del policy["solo_tokens"]
    lab.seed()
    assert lab.run(policy)["reason"] == "solo_baseline_unknown"
    lab.seed("test-01", 700)
    r = lab.run(policy)
    assert (r["solo_source"], r["solo_tokens"]) == ("lead_history", 700)
    assert r["selected"]["route"] == "test-02"
    assert "宿主开销 96 Token，执行器 100 Token" in r["token_summary"]
    assert "计划内接管" not in r["token_summary"]
    assert lab.run(route="test-01")["selected"]["route"] == "test-01"
    choices = lab.run()["candidates"]
    assert [c["estimated_total_tokens"] for c in choices] == [196, 796]
    assert not lab.calls


def test_missing_usage_prevents_automatic_execution(lab):
    lab.seed()
    lab.seed(count=1, offset=5, cost=None)
    result = lab.run(preview=False)
    assert result["state"] == "retain_main"
    assert "token_usage_unknown" in {e["reason"] for e in result["excluded"]}
    assert not lab.calls


def test_stale_preview_and_replay(lab):
    lab.seed()
    plan = lab.run()["plan_sha256"]
    with pytest.raises(ValueError, match="stale_optimized_plan"):
        lab.run(text="Extract another 17", preview=False, approved=plan)
    assert not lab.calls
    r = lab.run(preview=False, approved=plan)
    assert r["state"] == "accepted" and r["untrusted_artifact"] == "17"
    assert r["forecast"]["external_tokens_delta"] == 140
    assert r["forecast"]["total_tokens_delta"] is None
    assert lab.run(preview=False, approved=plan)["forecast"] == r["forecast"]
    with pytest.raises(ValueError, match="key_conflict"):
        lab.run(preview=False, text="Extract another 17")
    with pytest.raises(ValueError, match="key_conflict"):
        lab.run(preview=False, key="seed-test-02-0")
    assert lab.calls == ["small"] and lab.cli("forecast")["plans"] == 1
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE optimized_plans_v1 SET checksum='broken'")
    with pytest.raises(ValueError, match="optimized_evidence_changed"):
        lab.run()


def test_local_replay_reverifies_original_bytes(lab):
    args = ["ask", "--type", "count", "--key", "local", "--optimize", lab.f]
    pre = lab.cli(*args, "--preview")
    assert pre["estimated_external_tokens"] == 0
    r = lab.cli(*args, "--if-plan", pre["plan_sha256"])
    assert r["untrusted_artifact"] == "1"
    with lab.q._connect(write=True) as db:
        db.execute("UPDATE jobs SET artifact='another' WHERE submit_key='local'")
    assert "optimized_evidence_changed" in str(lab.cli(*args, rc=2))
    assert not lab.calls


def test_automatic_type_and_untrusted_failure(lab):
    lab.seed()
    args = ["ask", "--auto", "--key", "trial", "--optimize", lab.f, "--expect-sha256", EXPECTED]
    assert lab.cli(*args, text="unknown")["state"] == "retain_main"
    pre = lab.cli(*args, "--preview")
    assert pre["selected"]["route"] == "test-02"
    lab.replies.append(Execution("hidden", model="small", usage={"total_tokens": 45}))
    r = lab.cli(*args, "--if-plan", pre["plan_sha256"], rc=1)
    assert r["state"] == "failed" and "hidden" not in str(r)
    assert r["forecast"]["failed_attempts"] == 1
    assert lab.cli("forecast")["actual_external_tokens"] == 45
    assert "key_conflict" in str(lab.cli("ask", "--type", "extract", "--key", "trial", rc=2))


def test_no_unapproved_combinations_and_early_token_stop(lab):
    lab.seed()
    lab.seed(offset=5, repair=True)
    p = DEFAULT | {"min_first_pass_bps": 5000}
    assert lab.run(p)["state"] == "retain_main"
    r = lab.run(p, retry=True)
    assert r["selected"]["stages"] == ["worker", "repair"]
    assert r["selected"]["estimated_external_tokens"] == 150
    assert lab.run(p | {"stop_after_tokens": 100}, retry=True)["state"] == "retain_main"
    assert not lab.calls


def test_bias_correction_is_bounded_and_host_values_are_separate(lab):
    lab.seed()
    for i in range(5):
        r = lab.run(key=f"repeat-{i}", preview=False)
        assert r["selected"]["calibration"]["factor_bps"] == 10000
        lab.cli(
            "forecast", r["plan_sha256"], "--coordination-tokens", 400, "--acceptance-tokens", 1
        )
    best = lab.run()["selected"]
    assert best["calibration"]["factor_bps"] == 12000
    assert best["raw_external_tokens"] == 170
    assert best["estimated_external_tokens"] == 204
    assert best["coordination_tokens"] == 76
    assert best["expected_acceptance_tokens"] == 26
    assert lab.cli("forecast")["paired_accepted_plans"] == 5
    raw = lab.run(DEFAULT | {"calibrate": False})["selected"]
    assert raw["estimated_external_tokens"] == 170
    assert lab.calls == ["small"] * 5


def test_required_cli_flags(lab):
    for flags, err in [
        (["--type", "extract", "--optimize", lab.f], "optimization_key_required"),
        (["--if-plan", EXPECTED, "--type", "extract"], "optimization_policy_required"),
        (["--optimize", lab.f, "--key", "trial"], "task_type_required"),
        (["--optimize", lab.f, "--background"], "invalid_optimized_action"),
    ]:
        assert err in str(lab.cli("ask", *flags, rc=2))
    lab.f.write_text(json.dumps(DEFAULT | {"allow_external": False}))
    assert "optimized_api_required" in str(
        lab.cli("mcp-config", "--type", "extract", "--optimize", lab.f, rc=2)
    )
    assert not lab.calls


def test_paired_host_overhead_keeps_expensive_work_in_host(lab):
    # Synthetic reproduction of the 401 vs 980 engineering case. No model calls.
    p = DEFAULT | {"solo_tokens": 401}
    lab.seed(cost=272)
    approvals = []
    for i in range(5):
        previous = lab.run(p)
        assert previous["selected"]["estimated_total_tokens"] == 368
        lab.replies.append(Execution("17", model="small", usage={"total_tokens": 272}))
        done = lab.run(p, key=f"measured-{i}", preview=False)
        approvals.append(done["plan_sha256"])
        lab.cli(
            "forecast",
            done["plan_sha256"],
            "--coordination-tokens",
            295,
            "--acceptance-tokens",
            413,
        )
    held = lab.run(p, preview=False)
    assert held["state"] == "retain_main" and held["reason"] == "no_total_savings"
    item = held["candidates"][0]
    assert item["calibration"]["host_total_p90_tokens"] == 708
    assert item["host_reserve_tokens"] == 708 - 76 - 38
    assert item["estimated_main_tokens"] == 708 and item["estimated_total_tokens"] == 980
    assert "预留" in held["token_summary"]
    with pytest.raises(ValueError, match="stale_optimized_plan"):
        lab.run(p, approved=previous["plan_sha256"], preview=False)
    # A stricter threshold cannot drop the guard by accidentally forking the cohort.
    assert lab.run(p | {"min_savings_bps": 1})["reason"] == "no_total_savings"
    # An already admitted task is pinned, even if future tasks would be retained.
    original = lab.run(p, key="measured-0", approved=approvals[0], preview=False)
    assert original["state"] == "accepted" and original["plan_sha256"] == approvals[0]
    assert original["forecast"]["measured_tokens"] == 980
    assert lab.calls == ["small"] * 5


def test_small_paired_host_values_do_not_create_a_negative_reserve(lab):
    lab.seed()
    for i in range(5):
        done = lab.run(key=f"scripted-{i}", preview=False)
        lab.cli(
            "forecast", done["plan_sha256"], "--coordination-tokens", 0, "--acceptance-tokens", 0
        )
    item = lab.run()["selected"]
    assert item["calibration"]["host_total_p90_tokens"] == item["host_reserve_tokens"] == 0
    # Keep the old 80% lower limits on both estimates, even with a scripted sample.
    assert item["estimated_main_tokens"] == 52 + 26
    assert "host_reserve_tokens" not in lab.run(DEFAULT | {"calibrate": False})["selected"]


def test_minimum_total_savings_gate_is_exact_and_covered_by_approval(lab):
    lab.seed()
    p = DEFAULT | {"solo_tokens": 231}
    # 231 - 196 = 35. A threshold of 15.15% clears by less than one Token.
    ok = lab.run(p | {"min_savings_bps": 1515})
    assert ok["delegate"] and ok["required_savings_tokens"] == 35
    assert "至少节省 35" in ok["token_summary"]
    assert "预计节省 35" in ok["token_summary"]
    assert ok["plan_sha256"] != lab.run(p)["plan_sha256"]
    with pytest.raises(ValueError, match="stale_optimized_plan"):
        lab.run(p, approved=ok["plan_sha256"], preview=False)
    rejected = lab.run(p | {"min_savings_bps": 1516}, preview=False)
    assert rejected["reason"] == "savings_below_minimum" and not rejected["delegate"]
    assert rejected["required_savings_tokens"] == 36
    assert "至少节省 36" in rejected["token_summary"]
    assert not lab.calls


def test_planned_takeover_is_counted_once_on_executor_side(lab):
    lab.seed()
    lab.seed("test-01", 700)
    data = dict(
        schema="agent-dispatch.cascade/v1",
        id="handoff",
        replayable=True,
        stages={
            "worker": dict(type="extract", route="test-02"),
            "lead": dict(type="extract", route="test-01"),
        },
        parts=[dict(id=f"p{i}", text=TEXT, expected_sha256=EXPECTED) for i in range(5)],
        budget=dict(max_attempts=10, max_output_tokens=2560),
    )
    for body, model, cost in [("wrong", "small", 100), ("17", "large", 700)]:
        lab.replies.extend(
            Execution(body, model=model, usage={"total_tokens": cost}) for _ in range(5)
        )
    pin = cascade(lab.project, lab.q, data)["plan_sha256"]
    assert cascade(lab.project, lab.q, data, approved=pin, execute=True)["accepted"] == 5
    result = lab.run(DEFAULT | {"lead_route": "test-01", "min_first_pass_bps": 5000}, retry=True)
    selected = result["selected"]
    assert selected["stages"] == ["worker", "lead"]
    assert selected["estimated_main_tokens"] == 64 + 32 + 16
    assert selected["estimated_external_tokens"] == 100 + 350
    assert selected["estimated_total_tokens"] == 562
    assert "宿主开销 112 Token，执行器（含计划内接管） 450 Token" in result["token_summary"]
