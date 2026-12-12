"""Offline ranking checks with real project bindings and synthetic attempt receipts."""

import json
import time
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch.cli import main
from agent_dispatch.delegation import decide
from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.model_profiles import execution_estimate
from agent_dispatch.optimization_history import history
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.task_grade import grade


@pytest.fixture
def host(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("EXAMPLE_KEY", "fixture-credential")

    def call(*args, code=0):
        with patch("agent_dispatch.worker.run_api", side_effect=AssertionError("external call")):
            rc = main(["--project", "app", *args])
        out, err = capfd.readouterr()
        assert rc == code, (out, err)
        assert all(
            value not in out + err
            for value in ("fixture-credential", "secret-brief", "unexpected-provider-id")
        )
        return json.loads(err if rc == 2 else out)

    call(
        "init",
        "--provider",
        "deepseek",
        "--prefix",
        "sample",
        "--model",
        "model-a",
        "--model",
        "model-b",
        "--type",
        "draft",
        "--type",
        "classify",
        "--pool",
        "demo",
        "--max-attempts",
        "90",
        "--key-env",
        "EXAMPLE_KEY",
    )
    return call, load_project(Path("app")), Queue(Path("app/jobs.sqlite3"))


def observe(host, key, *, route="sample-01", retry=False, manual=False, outcome=None, elapsed=15):
    _, project, q = host
    selected = project.policy("draft", route)
    task = selected.submit(
        q,
        key=str(key),
        text="secret-brief",
        expected_sha256=None if manual else digest("correct"),
        retry_on_reject=retry,
    )
    binding = selected.binding_for(q.get_job(task))

    def finish(receipt, elapsed):
        claim = q.claim(task, binding.limits, timeout=3, credential_refs=binding.credential_refs)
        return q.finish(claim, receipt, elapsed)

    if retry:
        assert finish(Execution("wrong", model=binding.model, usage={"total_tokens": 10}), 10)
    assert not finish(
        outcome or Execution("correct", model=binding.model, usage={"total_tokens": 30}), elapsed
    )
    return task


def test_retry_cost_and_bounded_reordering_for_new_jobs_only(host):
    call, _, q = host
    for i in range(5):
        observe(host, i, retry=True)
        observe(host, i + 5, route="sample-02")
    args = ("profiles", "--type", "draft")
    preview = call(*args)
    assert preview["schema"] == "agent-dispatch.profiles/v1" and not preview["live_probe"]
    assert preview["selected"] == preview["default"] == "sample-01"
    assert preview["suggested"] == "sample-02"
    first, second = preview["profiles"]
    assert first["advice"] == dict(samples=5, priority_delta=1, reason="low_first_pass")
    assert first["quality"]["first_verified_bps"] == 0
    assert first["quality"]["verified_after_retry"] == first["quality"]["retries"] == 5
    assert first["cost"]["tokens_per_accepted"] == 40
    assert first["cost"]["total_tokens"] == 200
    assert first["cost"]["elapsed_ns"] == 125
    assert first["cost"]["task_execution_p95_ns"] == 25
    assert first["cost"]["measured_cost"] is None
    assert second["quality"]["first_verified_bps"] == 10_000
    assert second["advice"]["priority_delta"] == -1
    simulated = call(*args, "--adaptive")
    assert simulated["selected"] == "sample-02" and not simulated["configured_adaptive"]
    assert preview == call(*args)
    assert report(q)["attempts"] == 15

    call("init", "--add", "--adaptive")
    assert call(*args, "--no-adaptive")["selected"] == "sample-01"
    policy = load_project(Path("app")).policy("draft")
    task = policy.submit(q, key="new", text="secret-brief")
    assert q.get_job(task).route == "sample-02"
    assert q.inspect(task)["decision"]["candidates"][0]["advice"] == second["advice"]
    pinned = call(*args, "--route", "sample-01")
    assert pinned["pinned"] and pinned["selected"] == "sample-01" and len(pinned["profiles"]) == 1

    call("init", "--add", "--no-adaptive")
    policy = load_project(Path("app")).policy("draft")
    assert policy.submit(q, key="new", text="secret-brief") == task
    assert q.get_job(policy.submit(q, key="next", text="secret-brief")).route == "sample-01"


def test_manual_approval_missing_usage_and_review_do_not_inflate_quality(host):
    call, _, q = host
    args = ("profiles", "--type", "draft", "--route", "sample-01")
    for index in range(5):
        task = observe(host, index, manual=True)
        q.review(task, digest("correct"), accept=True)
    row = call(*args)["profiles"][0]
    assert row["quality"]["manual_approved"] == 5 and row["quality"]["samples"] == 0
    assert row["quality"]["first_verified_bps"] is None
    assert row["advice"]["reason"] == "insufficient_samples"
    assert report(q)["groups"][0]["advice"]["priority_delta"] == -1

    task = observe(host, 6, manual=True, outcome=Execution("correct", model="model-a"))
    row = call(*args)["profiles"][0]
    assert row["unresolved"] == 1 and row["advice"]["reason"] == "unresolved"
    assert row["cost"]["total_token_samples"] == 5
    assert row["cost"]["observed_total_tokens"] == 150
    assert row["cost"]["total_tokens"] is None and row["cost"]["tokens_per_accepted"] is None
    assert row["cost"]["task_execution_p95_ns"] is None
    q.cancel(task)
    assert call(*args)["profiles"][0]["quality"]["cancelled"] == 1


def test_delegation_charges_manual_takeover_and_requires_verified_identity(host):
    _, project, q = host
    policy = json.loads((Path(__file__).parents[1] / "examples" / "delegation.json").read_text())
    policy["routes"]["sample-01"] = policy["routes"].pop("mock-api")

    def evaluate():
        return decide(project, q, "draft", policy, route="sample-01")

    for index in range(5):
        task = observe(host, index, manual=True)
        q.review(task, digest("correct"), accept=True)
    assert evaluate()["reason"] == "insufficient_history"
    for index in range(5, 10):
        observe(host, index)
    candidate = evaluate()["candidates"][0]
    assert candidate["samples"] == candidate["accepted"] == 10
    assert candidate["quality_samples"] == candidate["first_verified"] == 5
    assert candidate["failure_bps"] == 5000
    observe(host, 10, outcome=Execution("correct", usage={"total_tokens": 30}))
    assert evaluate()["reason"] == "model_unreported"


def test_eighty_percent_holds_and_manual_rejection_stops_promotion(host):
    call, _, q = host
    for i in range(5):
        observe(host, i, retry=i == 4)
        observe(host, i + 5, route="sample-02")
    task = observe(host, 10, route="sample-02", manual=True)
    q.review(task, digest("correct"), accept=False)
    first, second = call("profiles", "--type", "draft")["profiles"]
    assert first["advice"] == dict(samples=5, priority_delta=0, reason="hold")
    assert first["quality"]["first_verified_bps"] == 8000
    assert first["diagnostics"][0]["code"] == "digest_mismatch"
    assert second["quality"]["manual_rejected"] == 1
    assert second["advice"] == dict(samples=5, priority_delta=0, reason="delivery_risk")
    assert "人工拒收" in second["explanation"]


@pytest.mark.parametrize(
    ("outcome", "reason"),
    [
        (Execution("correct"), "model_unreported"),
        (Execution("correct", model="unexpected-provider-id"), "model_mismatch"),
        (Execution(error="http_error", model="model-a", http_status=400), "delivery_risk"),
        (Execution(error="network_error", model="model-a"), "unresolved"),
    ],
)
def test_unknown_or_inconsistent_receipts_block_promotion(host, outcome, reason):
    call, project, q = host
    for i in range(5):
        observe(host, i)
    task = observe(host, 6, outcome=outcome)
    if reason == "model_mismatch":
        q.review(task, digest("correct"), accept=True)
    row = call("profiles", "--type", "draft", "--route", "sample-01")["profiles"][0]
    assert row["advice"]["reason"] == reason
    assert row["advice"]["priority_delta"] == 0
    if reason == "delivery_risk":
        assert row["quality"]["samples"] == 5 and row["quality"]["technical_failures"] == 1
    if not row["blocked_by"]:
        assert project.policy("draft").choose(q)[0]["candidates"][0]["advice"] == row["advice"]


def test_history_isolated_by_type_binding_and_declared_model_excludes_probes(host):
    call, project, q = host
    job = q.get_job(observe(host, 0))
    binding = project.policy("draft").binding_for(job)
    for key, change in [
        ("probe", {}),
        ("different", {"binding_hash": digest("different")}),
        ("other-pool", {"pool": "different"}),
    ]:
        task = q.submit(replace(job, key=key, **change), decision={"probe": key == "probe"})
        claim = q.claim(task, binding.limits, timeout=3)
        q.finish(claim, Execution("correct", model="model-a"), 5)
    args = ("profiles", "--type", "draft")
    assert call(*args)["profiles"][0]["tasks"] == 1
    assert all(not row["tasks"] for row in call("profiles", "--type", "classify")["profiles"])
    task = q.submit(replace(job, key="wrong", requested_model="unexpected-provider-id"))
    claim = q.claim(task, binding.limits, timeout=3)
    q.finish(claim, Execution("correct", model="unexpected-provider-id"), 5)
    row = call(*args)["profiles"][0]
    assert row["tasks"] == 0 and row["advice"]["reason"] == "binding_model_changed"


def test_profiles_do_not_bypass_budget_or_project_authorization(host):
    call, _, q = host
    for index in range(5):
        observe(host, index)
    now = time.time()
    q.set_quota(
        "demo", remaining=None, reserve=0, source="fixture", observed_at=now, valid_until=now + 60
    )
    preview = call("profiles", "--type", "draft", "--adaptive")
    assert preview["selected"] is None and preview["suggested"] is None
    assert all(row["blocked_by"] == "quota_unknown" for row in preview["profiles"])
    assert preview["profiles"][0]["tasks"] == 5
    assert report(q)["attempts"] == 5
    call("init", "--add", "--map", "draft=demo:brief:sample-02")
    assert (
        call("profiles", "--type", "draft", "--route", "sample-01", code=2)["error"]
        == "route_pinned"
    )
    call("init", "--add", "--revoke", "draft")
    assert call("profiles", "--type", "draft", code=2)["error"] == "task_type_not_authorized"
    local = call("profiles", "--type", "count", "--adaptive")
    assert local["selected"] == "local-count" and not local["adaptive"]
    assert local["profiles"][0]["advice"]["reason"] == "deterministic_local"
    assert (
        call("profiles", "--type", "count", "--route", "sample-01", code=2)["error"]
        == "invalid_local_route"
    )


def test_adaptive_advice_cannot_override_pool_identity(host, monkeypatch):
    call, _, q = host
    args = ("pool-guard", "bind", "demo", "--account", "fictional")
    plan = call(*args)
    call(*args, "--if-plan", plan["plan_sha256"])
    for i in range(5):
        observe(host, i, retry=True)
        observe(host, i + 5, route="sample-02")
    preview = ("profiles", "--type", "draft", "--adaptive")
    assert call(*preview)["selected"] == "sample-02"
    monkeypatch.setenv("EXAMPLE_KEY", "rotated-test-value")
    blocked = call(*preview)
    assert blocked["selected"] is None and blocked["suggested"] is None
    assert {r["blocked_by"] for r in blocked["profiles"]} == {"pool_identity_changed"}
    assert call(*preview, "--route", "sample-02")["selected"] is None
    assert len(report(q)["groups"]) == 2


def test_execution_median_and_profile_distinguish_bindings_and_incomplete_history(host):
    call, project, q = host
    b = project.registry.resolve("sample-01")
    lookup = dict(
        capability="draft",
        route=b.route,
        pool=b.pool,
        binding_hash=b.fingerprint,
        kind="api",
        model=b.model,
    )
    elapsed = [1, 100, 2, 3, 29, 13]
    for i, ms in enumerate(elapsed):
        # Each successful call takes ms, plus the original (10 ns) rejected attempt.
        observe(host, i, retry=True, elapsed=ms * 1_000_000)
        if i == 3:
            assert execution_estimate(report(q), **lookup) is None
        if i == 4:
            assert execution_estimate(report(q), **lookup) == 4
    data = report(q)
    assert execution_estimate(data, **lookup) == 9
    for key in lookup:
        assert execution_estimate(data, **(lookup | {key: "other"})) is None
    profile = call("profiles", "--type", "draft")["profiles"][0]
    assert profile["identity"]["binding_sha256"] == b.fingerprint
    assert profile["identity"]["provider_preset"] == "deepseek"
    assert profile["identity"]["harness"] == "direct"
    assert profile["identity"]["context_mode"] == "brief"
    assert profile["cost"]["verified_task_median_ms"] == 9
    assert profile["cost"]["verified_timing_samples"] == 6
    assert profile["cost"]["reasoning_share_bps"] is None
    assert "https://" not in json.dumps(profile)
    observe(host, 7, manual=True)
    assert execution_estimate(report(q), **lookup) is None


def test_local_json_repair_counts_delivery_cost_but_cannot_promote_model(host):
    from agent_dispatch.acceptance import SCHEMA, compile_contract
    from agent_dispatch.queue import Job

    call, project, q = host
    b = project.registry.resolve("sample-01")
    text = "Draft a single count as a JSON object."
    contract = compile_contract(
        json.dumps({"schema": SCHEMA, "checks": [{"path": [], "equals": {"n": 3}}]}).encode()
    )
    for i in range(5):
        job = Job(
            f"fixed-{i}",
            text,
            "draft",
            b.route,
            "api",
            pool=b.pool,
            binding_hash=b.fingerprint,
            requested_model=b.model,
            acceptance=contract,
            repair_json=True,
        )
        t = q.submit(job)
        q.finish(
            q.claim(t, b.limits, timeout=3, credential_refs=b.credential_refs),
            Execution(
                '{"n":3,}',
                reported_success=True,
                model=b.model,
                usage={"total_tokens": 30, "completion_tokens": 10, "reasoning_tokens": 4},
                progress={"first_output_ms": 11, "reasoning_chars": 8},
            ),
            12000000,
        )
    row = call("profiles", "--type", "draft", "--route", b.route)["profiles"][0]
    assert row["quality"]["verified"] == row["quality"]["locally_repaired"] == 5
    assert row["quality"]["verified_after_retry"] == row["quality"]["first_verified"] == 0
    assert row["quality"]["first_verified_bps"] == 0 and row["quality"]["verified_bps"] == 10000
    assert row["cost"]["tokens_per_verified"] == 30
    assert row["cost"]["reasoning_share_bps"] == 4000
    assert row["progress"]["first_output_ms"] == {"samples": 5, "mean": 11.0}
    assert row["advice"]["priority_delta"] == 1
    assert report(q)["groups"][0]["first_pass"] == 0
    shape = grade("draft", text, contract=contract)
    worker = history(q, "draft", shape, {b.route: b}, None)[b.route].worker
    assert worker.count == 5 and worker.tokens == 150
    assert worker.passed == worker.retryable == 0
    for i in range(5):
        observe(host, f"direct-{i}", route="sample-02")
    assert call("profiles", "--type", "draft", "--adaptive")["selected"] == "sample-02"
    policy = json.loads((Path(__file__).parents[1] / "examples" / "delegation.json").read_text())
    policy["routes"][b.route] = policy["routes"].pop("mock-api")
    assert decide(project, q, "draft", policy, route=b.route)["reason"] == "insufficient_history"


def test_supervision_advice_only_uses_complete_first_pass_progress(host):
    call, _, q = host
    call(
        "init",
        "--add",
        "--provider",
        "deepseek",
        "--prefix",
        "watched",
        "--model",
        "model-c",
        "--type",
        "draft",
        "--pool",
        "demo",
        "--max-attempts",
        "90",
        "--key-env",
        "EXAMPLE_KEY",
        "--progress-timeout",
        "1",
        "--reasoning-limit",
        "1000",
    )
    watched = call, load_project(Path("app")), q
    args = ("profiles", "--type", "draft", "--route")
    assert call(*args, "sample-01")["profiles"][0]["supervision_advice"] is None

    def advice():
        return call(*args, "watched-01")["profiles"][0]["supervision_advice"]

    def record(i, *, retry=False, first=850, reasoning=250):
        progress = dict(
            first_byte_ms=5, first_output_ms=first, last_progress_ms=max(first, 900), output_chars=7
        )
        if reasoning is not None:
            progress["reasoning_chars"] = reasoning
        observe(
            watched,
            i,
            route="watched-01",
            retry=retry,
            outcome=Execution("correct", reported_success=True, model="model-c", progress=progress),
            elapsed=1_100_000_000,
        )

    for i in range(4):
        record(i)
    record(4, retry=True)
    assert advice()["first_output_ms"] == dict(
        samples=4, limit=1000, p90=None, reason="insufficient_history"
    )
    record(5)
    report = advice()
    assert report["first_output_ms"] == dict(samples=5, limit=1000, p90=850, reason="near_limit")
    assert report["reasoning_chars"] == dict(samples=5, limit=1000, p90=250, reason="observed")
    assert not report["applied"] and "不能推断" in report["note"]
    record(6, reasoning=None)
    assert advice()["reasoning_chars"] == dict(
        samples=5, limit=1000, p90=None, reason="incomplete_progress"
    )
    assert advice()["first_output_ms"]["p90"] == 850
    record(7, first=1010)
    assert advice()["first_output_ms"] == dict(
        samples=7, limit=1000, p90=None, reason="inconsistent_progress"
    )
    watched[1].require_current()
