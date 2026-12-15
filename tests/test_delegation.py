"""Decision tests use fictional registrations and direct, isolated journal fixtures."""

import argparse
import json
import os
import sys
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch import evidence, windows
from agent_dispatch.agent_commands import add_agent_commands
from agent_dispatch.batch import plan_batch
from agent_dispatch.delegation import add_delegation_commands, decide, delegation_command
from agent_dispatch.execution import Execution
from agent_dispatch.project import initialize_project, load_project
from agent_dispatch.project_bridge import ProjectTools
from agent_dispatch.queue import Queue, digest
from agent_dispatch.registry import register
from agent_dispatch.worker import read_config

EXAMPLE = Path(__file__).parents[1] / "examples" / "delegation.json"


def _init(tmp_path, *args):
    parser = argparse.ArgumentParser()
    add_agent_commands(parser.add_subparsers())
    ns = parser.parse_args(["init", *args])
    ns.project = tmp_path / "app"
    initialize_project(ns)
    return load_project(ns.project)


def _model(prefix="sample", pool="same", limit="50"):
    return [
        "--endpoint",
        "https://fictional.invalid/v1/chat/completions",
        "--pool",
        pool,
        "--prefix",
        prefix,
        "--model",
        "fictional",
        "--key-env",
        "FICTIONAL_KEY",
        "--max-attempts",
        limit,
        "--type",
        "extract",
    ]


@pytest.fixture
def case(tmp_path, monkeypatch):
    monkeypatch.setenv("FICTIONAL_KEY", "fixture-not-a-credential")
    project = _init(tmp_path, *_model())
    policy = read_config(EXAMPLE)
    policy["routes"]["sample-01"] = policy["routes"].pop("mock-api")
    return project, Queue(tmp_path / "journal"), policy


def _history(project, queue, outcomes="yyyyy", *, route="sample-01", tokens=100, probe=False):
    selection = project.policy("extract", route)
    binding = selection.registry.resolve(route)
    for n, outcome in enumerate(outcomes):
        task = selection.submit(
            queue,
            key=f"{route}-{n}-{outcome}",
            text="private-brief",
            expected_sha256=digest("private-result"),
            retry_on_reject=outcome == "r",
            context="private-context" if binding.inherits else None,
        )
        if probe:
            with queue._connect(write=True) as db:
                db.execute("UPDATE jobs SET decision=? WHERE task_id=?", ('{"probe":true}', task))
        for state in "ny" if outcome == "r" else outcome:
            claim = queue.claim(task, binding.limits, timeout=1)
            queue.finish(
                claim,
                Execution(
                    "wrong" if state == "n" else "private-result",
                    model="other" if state == "m" else binding.model,
                    usage={"total_tokens": tokens} if tokens is not None else None,
                    error="timeout" if state == "u" else None,
                    tool_receipt="ok" if binding.supervision and state == "y" else None,
                ),
                3_000_000_000,
            )


def test_offline_cli_local_and_main_do_not_submit(tmp_path):
    project = _init(tmp_path)
    parser = argparse.ArgumentParser()
    add_delegation_commands(parser.add_subparsers(dest="command"))
    args = parser.parse_args(["decide", "--type", "count", "--policy", str(EXAMPLE)])
    args.project = project.root
    args.db = tmp_path / "db"
    result, ok = delegation_command(args)
    assert ok and result["selected"] == "local-count" and result["mode"] == "local"
    assert result["estimated_main_tokens"] == 25 and result["measured_savings"] is None
    assert result["objective"] == "main_tokens"
    assert not result["live_probe"] and result["preview"]
    args.kind = "extract"
    result, ok = delegation_command(args)
    assert ok and result["reason"] == "task_type_not_authorized"
    assert not result["delegate"] and result["mode"] == "main"
    assert not Queue(args.db).recent()
    assert delegation_command(argparse.Namespace(command="other")) is None


def test_total_example_and_cli_override_are_preview_only(tmp_path):
    project = _init(tmp_path)
    parser = argparse.ArgumentParser()
    add_delegation_commands(parser.add_subparsers(dest="command"))
    example = EXAMPLE.with_name("delegation-total.json")
    for policy, override in [(example, []), (EXAMPLE, ["--objective", "total_tokens"])]:
        args = parser.parse_args(["decide", "--type", "count", "--policy", str(policy), *override])
        args.project, args.db = project.root, tmp_path / "db"
        result, ok = delegation_command(args)
        assert ok and result["objective"] == "total_tokens"
        assert result["reason"] == "lower_estimated_total_tokens"
        assert result["estimated_total_tokens"] == 25
        assert result["estimated_external_tokens"] == 0
        assert result["estimated_total_tokens_delta"] == -1975
        assert "少 1,975" in result["token_summary"]
        assert not Queue(args.db).recent()


def test_compact_preview_shows_best_rejected_alternative(case, tmp_path):
    project, queue, policy = case
    _history(project, queue)
    path = tmp_path / "policy.json"
    path.write_text(json.dumps(policy))
    parser = argparse.ArgumentParser()
    add_delegation_commands(parser.add_subparsers(dest="command"))
    args = parser.parse_args(
        [
            "decide",
            "--type",
            "extract",
            "--policy",
            str(path),
            "--compact",
            "--objective",
            "total_tokens",
        ]
    )
    args.project, args.db = project.root, tmp_path / "journal"
    result, ok = delegation_command(args)
    assert ok and result["reason"] == "no_total_savings"
    assert "candidates" not in result and "excluded" not in result
    assert result["estimated_total_tokens"] == 2000
    assert result["alternative"]["id"] == "sample-01"
    assert result["alternative"]["estimated_total_tokens"] == 2100
    assert result["alternative"]["estimated_total_tokens_delta"] == 100
    assert "多 100" in result["token_summary"] and "按总量建议独做" in result["token_summary"]
    args.objective = None
    accepted, ok = delegation_command(args)
    assert ok and accepted["objective"] == "main_tokens" and accepted["delegate"]
    assert "alternative" not in accepted and "candidates" not in accepted
    assert accepted["estimated_total_tokens_delta"] == 100
    assert "按主模型用量建议委派" in accepted["token_summary"]
    args.kind = "unauthorized"
    denied, _ = delegation_command(args)
    assert not denied["delegate"] and "alternative" not in denied
    assert "暂无合格路线" in denied["token_summary"]
    assert evidence.report(queue)["attempts"] == 5


def test_distinguish_saving_main_tokens_from_saving_tokens_overall(case):
    project, queue, policy = case
    _history(project, queue, "yyyrn")
    legacy = decide(project, queue, "extract", policy, retry_on_reject=True)
    assert legacy["delegate"] and legacy["estimated_main_tokens"] == 636
    assert legacy["estimated_external_tokens"] == 2160
    assert legacy["estimated_total_tokens"] == 2796
    policy["objective"] = "total_tokens"
    retained = decide(project, queue, "extract", policy, retry_on_reject=True)
    assert retained["reason"] == "no_total_savings" and not retained["delegate"]
    assert retained["estimated_total_tokens"] == 2000
    assert retained["estimated_total_tokens_delta"] == 0
    assert retained["measured_savings"] is None
    best = retained["candidates"][0]
    assert best["estimated_total_tokens_delta"] == 796
    assert best["estimated_external_tokens_per_attempt"] == 1800
    assert best["expected_external_rework_tokens"] == 360
    assert best["estimated_external"]["tokens"] == 10240  # ceiling still covers both attempts
    tighter = policy | {"budget": policy["budget"] | {"tokens": 10239}}
    assert (
        decide(project, queue, "extract", tighter, retry_on_reject=True)["reason"]
        == "budget_tokens"
    )
    single = ProjectTools(project, queue, ("extract",)).check_delegation("extract", policy)
    assert not single["delegate"] and single["candidates"][0]["estimated_total_tokens"] == 2800
    assert evidence.report(queue)["attempts"] == 6


def test_total_objective_prioritizes_lower_combined_usage_and_rejects_ties(case, tmp_path):
    _, queue, policy = case
    project = _init(tmp_path, "--add", *_model("second"))
    _history(project, queue, tokens=100)
    _history(project, queue, route="second-01", tokens=1400)
    first = policy["routes"]["sample-01"]
    policy["routes"]["second-01"] = first | {
        "coordination_tokens": 90,
        "external": first["external"] | {"tokens": 1300},
    }
    assert decide(project, queue, "extract", policy)["selected"] == "sample-01"
    policy["objective"] = "total_tokens"
    selected = decide(project, queue, "extract", policy)
    assert selected["selected"] == "second-01" and selected["estimated_total_tokens"] == 1710
    assert selected["estimated_total_tokens_delta"] == -290
    assert selected["estimated_external_tokens"] == 1400
    policy["solo_tokens"] = 1610
    policy["routes"]["second-01"]["failure_bps"] = 0
    tie = decide(project, queue, "extract", policy)
    assert tie["reason"] == "no_total_savings"
    assert tie["candidates"][0]["estimated_total_tokens_delta"] == 0
    assert "持平" in tie["token_summary"]


@pytest.mark.parametrize("tokens", [None, 0])
def test_total_objective_even_without_hard_token_cap(case, tokens):
    project, queue, policy = case
    _history(project, queue, tokens=tokens)
    del policy["budget"]["tokens"], policy["routes"]["sample-01"]["external"]["tokens"]
    legacy = decide(project, queue, "extract", policy)
    assert legacy["delegate"]
    policy["objective"] = "total_tokens"
    result = decide(project, queue, "extract", policy)
    if tokens is None:
        assert legacy["estimated_total_tokens"] is None
        assert legacy["estimated_total_tokens_delta"] is None
        assert legacy["estimated_external_tokens"] is None
        assert "合计未知" in legacy["token_summary"]
        assert not result["delegate"] and result["reason"] == "token_usage_unknown"
    else:
        assert result["delegate"] and result["estimated_external_tokens"] == 1024 + 256


def test_total_objective_rounds_up_retry_and_preserves_independent_check(case, tmp_path):
    project, queue, policy = case
    _history(project, queue)
    policy.update(objective="total_tokens", solo_tokens=3000)
    estimate = policy["routes"]["sample-01"]
    estimate.update(rework_bps=1, failure_bps=0)
    result = decide(project, queue, "extract", policy, retry_on_reject=True)
    assert result["estimated_main_tokens"] == 201
    assert result["estimated_external_tokens"] == 1801
    assert result["estimated_total_tokens"] == 2002
    policy["solo_tokens"] = 2000
    task = dict(id="cost", type="extract", policy=policy, text="test", expected_sha256=digest("ok"))
    manifest = tmp_path / "batch.json"
    manifest.write_text(
        json.dumps(dict(schema="agent-dispatch.batch/v1", id="total", tasks=[task]))
    )
    with pytest.raises(ValueError, match="retain_main:no_total_savings"):
        plan_batch(project, queue, manifest)
    policy["independent_check"] = False
    assert decide(project, queue, "extract", policy)["reason"] == "independent_check_required"


def test_local_explicitly_private_and_higher_cost(case):
    project, queue, policy = case
    policy.update(scope="local", allow_external=False, budget={}, solo_tokens=25)
    result = decide(project, queue, "count", policy)
    assert result["reason"] == "no_main_savings" and result["selected"] is None
    policy["solo_tokens"] += 1
    assert decide(project, queue, "count", policy)["selected"] == "local-count"
    assert not decide(project, queue, "count", policy, retry_on_reject=True)["delegate"]
    assert not decide(project, queue, "count", policy, route="sample-01")["delegate"]


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"scope": "custom"}, "scope_mismatch"),
        ({"allow_external": False}, "external_not_approved"),
        ({"independent_check": False}, "independent_check_required"),
        ({"effect": "write"}, "effect_requires_review"),
        ({"effect": "unknown"}, "effect_requires_review"),
        ({"requires_persistent": True}, "persistent_adapter_unavailable"),
    ],
)
def test_permissions_before_preflight(case, changes, reason):
    project, queue, policy = case
    with patch("agent_dispatch.selection.Selection.choose", side_effect=AssertionError):
        result = decide(project, queue, "extract", policy | changes)
    assert result["reason"] == reason and result["mode"] == "main"


@pytest.mark.parametrize(
    "changes",
    [
        {"allow_external": 1},
        {"solo_tokens": True},
        {"max_wait_ms": 0},
        {"min_first_pass_bps": False},
        {"min_first_pass_bps": -1},
        {"min_first_pass_bps": 10001},
        {"min_first_pass_bps": 9000.0},
        {"min_first_pass_bps": None},
        {"objective": False},
        {"objective": []},
        {"objective": None},
        {"objective": "USD"},
        {"input_tokens": -1},
        {"output_tokens": 1.0},
        {"budget": {"requests": False}},
        {"budget": {"unknown": 1}},
        {"arbitrary_command": "untrusted"},
        {"routes": {"invalid id": {}}},
        {"scope": "broader"},
        {"effect": "execute"},
    ],
)
def test_malformed_policy(case, changes):
    project, queue, policy = case
    with pytest.raises(ValueError, match="invalid_delegation"):
        decide(project, queue, "extract", policy | changes)


def test_malformed_estimates_and_request(case):
    project, queue, policy = case
    with pytest.raises(ValueError, match="invalid_delegation_request"):
        decide(project, queue, "extract", policy, retry_on_reject=1)
    policy["routes"]["sample-01"]["failure_bps"] = 10001
    with pytest.raises(ValueError, match="invalid_delegation_estimate"):
        decide(project, queue, "extract", policy)
    del policy["routes"]["sample-01"]["failure_bps"]
    with pytest.raises(ValueError, match="invalid_delegation_estimate"):
        decide(project, queue, "extract", policy)


def test_requires_non_probe_history_and_credentials(case, monkeypatch):
    project, queue, policy = case
    _history(project, queue, probe=True)
    result = decide(project, queue, "extract", policy)
    assert result["reason"] == "insufficient_history" and result["excluded"][0]["samples"] == 0
    monkeypatch.delenv("FICTIONAL_KEY")
    assert decide(project, queue, "extract", policy)["reason"] == "missing_credential"


@pytest.mark.parametrize(
    ("outcomes", "reason"),
    [
        ("yyyy", "insufficient_history"),
        ("nnnnn", "insufficient_history"),
        ("yyyym", "model_mismatch"),
        ("yyyyu", "pool_busy"),
    ],
)
def test_evidence_stops_unsafe_optimism(case, outcomes, reason):
    project, queue, policy = case
    _history(project, queue, outcomes)
    assert decide(project, queue, "extract", policy)["reason"] == reason


def test_optional_first_pass_floor_is_shared_with_mcp_and_batch(case, tmp_path):
    project, queue, policy = case
    _history(project, queue, "y" * 17 + "nrn")
    assert decide(project, queue, "extract", policy)["delegate"]
    for floor in [0, 8500]:
        result = decide(project, queue, "extract", policy | {"min_first_pass_bps": floor})
        assert result["delegate"] and result["candidates"][0]["observed_first_pass_bps"] == 8500
    policy["min_first_pass_bps"] = 9000
    denied = decide(project, queue, "extract", policy, retry_on_reject=True)
    assert not denied["delegate"] and denied["reason"] == "first_pass_below_minimum"
    row = denied["excluded"][0]
    assert (row["first_verified"], row["samples"]) == (17, 20)
    assert (row["observed_first_pass_bps"], row["min_first_pass_bps"]) == (8500, 9000)
    assert ProjectTools(project, queue, ("extract",)).check_delegation("extract", policy) == denied
    manifest = tmp_path / "batch.json"
    task = dict(
        id="quality", type="extract", policy=policy, text="test", expected_sha256=digest("ok")
    )
    manifest.write_text(
        json.dumps(dict(schema="agent-dispatch.batch/v1", id="floor", tasks=[task]))
    )
    with pytest.raises(ValueError, match="retain_main:first_pass_below_minimum"):
        plan_batch(project, queue, manifest)
    assert evidence.report(queue)["attempts"] == 21


def test_floor_counts_technical_failures_and_cancellation_as_missed_deliveries(case):
    project, queue, policy = case
    _history(project, queue)
    policy["min_first_pass_bps"] = 10000
    assert decide(project, queue, "extract", policy)["delegate"]
    selection = project.policy("extract")
    for key in ("error", "cancel"):
        task = selection.submit(queue, key=key, text="test", expected_sha256=digest("ok"))
        binding = selection.binding_for(queue.get_job(task))
        claim = queue.claim(task, binding.limits, timeout=1)
        if key == "cancel":
            queue.cancel(task)
        receipt = Execution(model=binding.model, error="http_error" if key == "error" else None)
        queue.finish(claim, receipt, 10)
    denied = decide(project, queue, "extract", policy)
    row = denied["excluded"][0]
    assert row["quality_samples"] == 5 and row["samples"] == 7
    assert row["observed_first_pass_bps"] == 7142 and row["reason"] == "first_pass_below_minimum"
    assert decide(project, queue, "count", policy)["mode"] == "local"


def test_feedback_includes_retries_and_failures_without_leaking_text(case):
    project, queue, policy = case
    _history(project, queue, "yyyrn")
    before = queue.pools()
    with patch("agent_dispatch.worker.run_api", side_effect=AssertionError):
        result = decide(project, queue, "extract", policy, retry_on_reject=True)
    assert queue.pools() == before
    assert result["mode"] == "api" and result["selected"] == "sample-01"
    assert "private-" not in json.dumps(result) and "fixture-not" not in json.dumps(result)
    row = result["candidates"][0]
    assert (row["samples"], row["first_pass"], row["accepted"], row["retries"]) == (5, 3, 4, 1)
    assert row["estimated_main_tokens"] == 80 + 120 + 400 + 36
    assert row["observed_ms_per_attempt"] == 3000 and row["estimated_wait_ms"] == 6000
    assert row["observed_tokens_per_attempt"] == 100
    assert row["estimated_external"] == {"requests": 2, "tokens": 10240, "USD": 4000}
    no_retry = decide(project, queue, "extract", policy)["candidates"][0]
    assert no_retry["estimated_main_tokens"] == 80 + 120 + 800
    assert no_retry["rework_bps"] == 0 and no_retry["failure_bps"] == 4000
    policy["solo_tokens"] = 250
    assert decide(project, queue, "extract", policy)["reason"] == "no_main_savings"


def test_lower_cost_only_in_authorized_pool_and_recheck_grant(case, tmp_path):
    _, queue, policy = case
    _init(tmp_path, "--add", *_model("second"))
    project = _init(tmp_path, "--add", *_model("elsewhere", "other"))
    _history(project, queue)
    _history(project, queue, route="second-01")
    first = policy["routes"]["sample-01"]
    policy["routes"].update(
        {
            "second-01": first | {"coordination_tokens": 45},
            "elsewhere-01": first | {"coordination_tokens": 1},
        }
    )
    result = decide(project, queue, "extract", policy)
    assert result["selected"] == "second-01" and result["pool"] == "same"
    assert [r["id"] for r in result["candidates"]] == ["second-01", "sample-01"]
    pinned = _init(tmp_path, "--add", "--map", "extract=same:brief:sample-01")
    with pytest.raises(ValueError, match="project_changed"):
        decide(project, queue, "extract", policy)
    assert decide(pinned, queue, "extract", policy)["selected"] == "sample-01"
    assert decide(pinned, queue, "extract", policy, route="second-01")["reason"] == "route_pinned"


def test_estimate_limits_wait_and_capability(case):
    project, queue, policy = case
    _history(project, queue)
    for change, reason in [
        ({"max_wait_ms": 2999}, "wait_limit"),
        ({"output_tokens": 4097}, "output_limit"),
        ({"input_tokens": 12289}, "context_limit"),
        ({"requires_tools": True}, "tools_unavailable"),
        ({"routes": {}}, "missing_estimate"),
    ]:
        assert decide(project, queue, "extract", policy | change)["reason"] == reason


def test_costs_cannot_cross_subsidize_and_windows_checked(case):
    project, queue, policy = case
    _history(project, queue, tokens=6000)
    for changes, reason in [
        ({"tokens": 11999}, "budget_tokens"),
        ({"requests": 1}, "budget_requests"),
        ({"USD": 3999}, "budget_USD"),
        ({"USD": None}, "external_cost_unknown"),
        ({"CNY": 5000}, "external_cost_unknown"),
    ]:
        small = policy | {"budget": policy["budget"] | changes}
        assert decide(project, queue, "extract", small, retry_on_reject=True)["reason"] == reason
    now = time.time()
    with queue._connect(write=True) as db:
        windows.bind(
            db, {"pool": "same", "units": {"cash": "USD", "allowance": "percent"}, "ttl": 60}, now
        )
        db.execute(
            "UPDATE pool_windows SET readings=?,observed_at=?",
            (
                json.dumps(
                    {
                        "cash": windows.reading("USD", "0.003999"),
                        "allowance": windows.reading("percent", None, state="unlimited"),
                    }
                ),
                now,
            ),
        )
    assert decide(project, queue, "extract", policy)["delegate"]
    assert (
        decide(project, queue, "extract", policy, retry_on_reject=True)["reason"]
        == "window_budget_USD"
    )
    del policy["budget"]["USD"]
    del policy["routes"]["sample-01"]["external"]["USD"]
    assert decide(project, queue, "extract", policy)["reason"] == "window_cost_unknown"


def test_no_unknown_usage_as_zero_and_budget_holds(case):
    project, queue, policy = case
    _history(project, queue, tokens=None)
    assert decide(project, queue, "extract", policy)["reason"] == "token_usage_unknown"
    now = time.time()
    queue.set_quota(
        "same", remaining=1, reserve=0, source="fixture", observed_at=now, valid_until=now + 60
    )
    assert (
        decide(project, queue, "extract", policy, retry_on_reject=True)["reason"]
        == "insufficient_quota"
    )


def test_retry_requires_two_attempts(tmp_path, monkeypatch):
    monkeypatch.setenv("FICTIONAL_KEY", "fixture")
    project = _init(tmp_path, *_model(limit="6"))
    queue = Queue(tmp_path / "db")
    _history(project, queue)
    policy = read_config(EXAMPLE)
    policy["routes"]["sample-01"] = policy["routes"].pop("mock-api")
    assert decide(project, queue, "extract", policy)["delegate"]
    assert (
        decide(project, queue, "extract", policy, retry_on_reject=True)["reason"]
        == "insufficient_attempts"
    )


@pytest.mark.skipif(os.name != "posix", reason="POSIX managed client")
@pytest.mark.parametrize("mode", ["empty", "inherit"])
def test_cli_and_explicit_local_continuation(tmp_path, monkeypatch, mode):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("CODEX_HOME", str(tmp_path / "synthetic-home"))
    monkeypatch.setenv("FICTIONAL_KEY", "fixture")
    monkeypatch.setattr("shutil.which", lambda name: sys.executable)
    project = _init(
        tmp_path,
        "--client",
        "codex",
        "--pool",
        "same",
        "--prefix",
        "sample",
        "--mode",
        mode,
        "--base-url",
        "https://fictional.invalid/v1",
        "--model",
        "fictional",
        "--key-env",
        "FICTIONAL_KEY",
        "--max-attempts",
        "30",
        "--type",
        "extract",
    )
    queue = Queue(tmp_path / "db")
    _history(project, queue)
    policy = read_config(EXAMPLE)
    policy["scope"] = "inherit" if mode == "inherit" else "brief"
    estimate = policy["routes"]["sample-01"] = policy["routes"].pop("mock-api")
    assert decide(project, queue, "extract", policy)["reason"] == "unbounded_cli_tokens"
    del policy["budget"]["tokens"], estimate["external"]["tokens"]
    assert decide(project, queue, "extract", policy)["mode"] == "cli"
    assert not decide(project, queue, "extract", policy, continued_route="sample-01")["delegate"]
    policy["requires_persistent"] = True
    assert not decide(project, queue, "extract", policy)["delegate"]
    assert not decide(project, queue, "extract", policy, continued_route="other")["delegate"]
    result = decide(project, queue, "extract", policy, continued_route="sample-01")
    if mode == "inherit":
        assert result["mode"] == "persistent" and result["persistence"] == "local_transcript"
        _history(project, queue, "n")
        limited = decide(
            project,
            queue,
            "extract",
            policy | {"min_first_pass_bps": 9000},
            continued_route="sample-01",
        )
        assert limited["reason"] == "first_pass_below_minimum"
        mismatch = decide(
            project, queue, "extract", policy, route="sample-01", continued_route="other"
        )
        assert mismatch["reason"] == "continuation_mismatch"
        assert "warning" in result and "private-" not in json.dumps(result)
    else:
        assert result["mode"] == "main"


@pytest.mark.skipif(os.name != "posix", reason="POSIX CLI")
def test_tools_require_a_registered_receipt_enforcing_custom_cli(tmp_path):
    source, binding, registry = (tmp_path / name for name in ("source", "binding", "registry"))
    source.write_text(
        json.dumps(
            {
                "version": 1,
                "routes": [
                    {
                        "id": "mock-cli",
                        "kind": "cli",
                        "pool": "same",
                        "enabled": True,
                        "priority": 1,
                        "capabilities": ["extract"],
                    }
                ],
            }
        )
    )
    binding.write_text(
        json.dumps(
            {
                "version": 1,
                "kind": "cli",
                "pool": "same",
                "route": "mock-cli",
                "max_parallel": 2,
                "max_attempts": 30,
                "model": "fixture",
                "timeout": 10,
                "argv": [sys.executable],
                "env_names": [],
                "supervision": {
                    "progress_timeout": 5,
                    "reasoning_limit": 512,
                    "require_tool_receipt": True,
                },
            }
        )
    )
    register(source, [binding], registry)
    project = _init(tmp_path, "--registry", str(registry), "--map", "extract=same:custom")
    queue = Queue(tmp_path / "db")
    _history(project, queue, route="mock-cli")
    policy = read_config(EXAMPLE)
    policy.update(scope="custom", requires_tools=True)
    estimate = policy["routes"]["mock-cli"] = policy["routes"].pop("mock-api")
    del policy["budget"]["tokens"], estimate["external"]["tokens"]
    assert decide(project, queue, "extract", policy)["mode"] == "cli"
    _history(project, queue, outcomes="u", route="mock-cli")
    assert decide(project, queue, "extract", policy)["reason"] == "unresolved_history"


@pytest.mark.skipif(os.name != "posix", reason="POSIX managed client")
def test_direct_and_managed_cli_compete_on_the_same_terms(case, tmp_path, monkeypatch):
    _, queue, policy = case
    monkeypatch.setattr("shutil.which", lambda name: sys.executable)
    project = _init(
        tmp_path,
        "--add",
        "--client",
        "codex",
        "--prefix",
        "earlier",
        "--pool",
        "same",
        "--base-url",
        "https://fictional.invalid/v1",
        "--model",
        "fictional",
        "--key-env",
        "FICTIONAL_KEY",
        "--max-attempts",
        "50",
        "--type",
        "extract",
    )
    _history(project, queue)
    _history(project, queue, route="earlier-01")
    direct = policy["routes"]["sample-01"]
    del policy["budget"]["tokens"], direct["external"]["tokens"]
    policy["routes"]["earlier-01"] = dict(direct)
    with patch("agent_dispatch.selection.report", wraps=evidence.report) as report:
        tied = decide(project, queue, "extract", policy)
        assert report.call_count == 1
    assert [r["mode"] for r in tied["candidates"]] == ["api", "cli"]
    direct["coordination_tokens"] += 5
    result = decide(project, queue, "extract", policy)
    assert result["selected"] == "earlier-01" and result["candidates"][0]["client"] == "codex"


def test_disabled_local_preview_matches_mcp_and_decision(case, tmp_path, monkeypatch):
    from agent_dispatch.agent_commands import preview

    project, queue, policy = case
    tools = ProjectTools(project, queue, ("count",))
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path))
    assert tools.dispatch_info("count")["route"] == "local-count"
    (tmp_path / "dispatch-access.json").write_text(
        json.dumps(dict(version=1, enabled=False, api=True, agents=True))
    )
    decision = decide(project, queue, "count", policy)
    assert not decision["delegate"] and decision["reason"] == "dispatch_disabled"
    info = tools.dispatch_info("count")
    assert info["route"] is None
    ask = preview(project, queue, "count")
    assert ask["selected"] is None and ask["excluded"] == info["excluded"]
    assert not queue.recent()
