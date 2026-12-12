"""Synthetic observations and isolated CLI projects. No network or real credentials."""

import json
from copy import deepcopy
from pathlib import Path

import pytest

from agent_dispatch.cascade_cost import compare, summarize
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import digest


def attempt(stage="worker", part="parse", tokens=10, passed=True, **extra):
    return {
        "part": part,
        "stage": stage,
        "pool": "main" if stage == "lead" else "external",
        "model": "lead-1" if stage == "lead" else "fast-2",
        "elapsed_ns": 10,
        "usage": {"total_tokens": tokens} if tokens is not None else None,
        "output_cap": 512,
        "model_verified": True,
        "settled": True,
        "passed": passed,
        **extra,
    }


def report(name, rows, state="accepted", **parts):
    return {
        "schema": "agent-dispatch.cascade-report/v1",
        "id": name,
        "contract_sha256": "c" * 64,
        "plan_sha256": name * 64,
        "lead_identity": {"pool": "main", "model": "lead-1"},
        "state": state,
        "parts": [
            {"id": name, "state": status, "unexpected": "private-text"}
            for name, status in (parts or {"parse": state}).items()
        ],
        "cost": summarize(rows),
        "artifact": "private-text",
    }


def test_failed_and_repair_costs_not_erased_or_double_charged():
    rows = [
        attempt("worker", tokens=1, passed=False),
        attempt("repair", tokens=2, passed=False),
        attempt("lead", tokens=3),
        attempt("worker", "write", 5, False),
        attempt("repair", "write", 7, pool="other"),
        attempt("lead", "check", 11),
    ]
    before = deepcopy(rows)
    cost = summarize(rows)
    assert rows == before
    assert cost["total_tokens"] == 29 and cost["elapsed_ns"] == 60
    assert cost["attempts"] == 6 and cost["output_cap"] == 6 * 512
    assert cost["failed_attempts"] == cost["passed"] == 3
    assert cost["failed_cost"]["total_tokens"] == 8
    assert cost["by_stage"]["repair"]["total_tokens"] == 9
    assert cost["by_stage"]["lead"]["total_tokens"] == 14
    assert cost["takeover_cost"]["total_tokens"] == 3
    assert cost["by_model"]["external"]["fast-2"]["total_tokens"] == 8
    assert cost["by_model"]["other"]["fast-2"]["total_tokens"] == 7
    assert sum(item["attempts"] for item in cost["by_pool"].values()) == 6
    assert all(
        cost[k] is None for k in ("host_tokens", "human_ms", "measured_cost", "quota_consumed")
    )


def test_unknown_attempts_and_zero_observations_are_distinct():
    cost = summarize(
        [
            attempt(tokens=0, elapsed_ns=0),
            attempt("worker", "write", None, False),
            attempt("repair", "write", 7, False),
            attempt("lead", "write", None, False, elapsed_ns=None, settled=False),
        ]
    )
    assert cost["known"] == {"elapsed_ns": 20, "total_tokens": 7}
    assert cost["coverage"]["total_tokens"] == 2
    assert cost["elapsed_ns"] is cost["total_tokens"] is None
    assert cost["failed_cost"]["attempts"] == 2
    assert cost["unsettled_attempts"] == cost["by_pool"]["main"]["unsettled_attempts"] == 1
    assert cost["failed_cost"]["total_tokens"] is None
    assert cost["by_stage"]["repair"]["total_tokens"] == 7
    assert cost["by_stage"]["worker"]["known"]["total_tokens"] == 0
    assert cost["by_stage"]["worker"]["coverage"]["total_tokens"] == 1
    empty = summarize([])
    assert empty["attempts"] == empty["total_tokens"] == empty["elapsed_ns"] == 0
    assert empty["measured_cost"] is None


def test_provider_totals_are_not_synthesized_or_recounted():
    details = {
        "prompt_tokens": 7,
        "completion_tokens": 10,
        "cached_tokens": 4,
        "reasoning_tokens": 8,
        "payload": "private-text",
    }
    partial = summarize([attempt(usage=details)])
    assert partial["total_tokens"] is None
    assert partial["known"]["completion_tokens"] == 10
    assert partial["coverage"]["reasoning_tokens"] == 1
    cost = summarize([attempt(usage={**details, "total_tokens": 17})])
    assert cost["total_tokens"] == 17
    assert "private-text" not in json.dumps(cost)


@pytest.mark.parametrize(
    "bad",
    [
        {"total_tokens": True},
        {"cached_tokens": 4, "prompt_tokens": 3},
        {"total_tokens": 4, "completion_tokens": 5},
        {"prompt_tokens": -1},
        {"total_tokens": 2**63},
        {"completion_tokens": 0, "reasoning_tokens": 4},
        {"total_tokens": 1, "cached_tokens": 1, "reasoning_tokens": 1},
        ["untrusted"],
        {"prompt_tokens": 1.5},
    ],
)
def test_invalid_counters_never_turn_into_zero_cost(bad):
    cost = summarize([attempt(usage=bad, elapsed_ns=True, passed=False)])
    assert cost["invalid_usage"] == cost["attempts"] == cost["failed_attempts"] == 1
    assert cost["elapsed_ns"] is cost["total_tokens"] is None
    assert cost["failed_cost"]["known"] == {}


@pytest.mark.parametrize(
    "field",
    [
        {"part": "../bad"},
        {"pool": "demo/private"},
        {"stage": "hidden"},
        {"model": "https://private.invalid"},
        {"passed": 1},
        {"model_verified": 0},
        {"settled": False},
        {"output_cap": False},
        {"output_cap": 0},
    ],
)
def test_invalid_attempt_projection_is_not_a_label(field):
    with pytest.raises(ValueError, match="^invalid_cascade_cost$"):
        summarize([attempt(**field)])


def test_cost_and_quality_deltas_use_whole_contract_and_full_attempts():
    baseline = report("a", [attempt("lead", tokens=50)])
    other = report("b", [attempt(tokens=30, passed=False), attempt("lead", tokens=25)])
    result = compare(baseline, other)
    assert result["joint_pass"] and not result["savings_verified"]
    assert result["baseline"]["lead_only"] and not result["candidate"]["lead_only"]
    assert result["candidate"]["takeover_attempts"] == 1
    assert result["candidate"]["failed_tokens"] == 30
    assert result["candidate"]["takeover_tokens"] == 25
    assert result["attempts_delta"] == 1 and result["elapsed_ns_delta"] == 10
    assert result["total_tokens_delta"] == 5
    assert result["total_reduction_ratio"] == -0.1
    assert result["token_summary"] == (
        "两组均通过，派工 50 → 55 Token，增加 5（10.0%），主模型减少 25"
    )
    assert result["lead_tokens_delta"] == -25 and result["lead_reduction_ratio"] == 0.5
    assert "private-text" not in json.dumps(result)


def test_pair_percentages_are_signed_and_require_nonzero_baseline():
    base = report("a", [attempt("lead", tokens=100)])
    candidate = report("b", [attempt(tokens=70)])
    result = compare(base, candidate)
    assert result["total_reduction_ratio"] == 0.3
    assert result["token_summary"].endswith("减少 30（30.0%），主模型减少 100")
    zero = report("a", [attempt(tokens=0)])
    result = compare(zero, candidate)
    assert result["total_reduction_ratio"] is None
    assert "增加 70，主模型持平" in result["token_summary"]
    assert "%" not in result["token_summary"]
    same = compare(base, report("b", [attempt(tokens=100, model_verified=False)]))
    assert same["total_reduction_ratio"] == 0
    assert "持平，主模型不可比" in same["token_summary"]
    tiny = compare(report("a", [attempt(tokens=10000)]), report("b", [attempt(tokens=9999)]))
    assert "减少 1（<0.1%）" in tiny["token_summary"]


def test_missing_worker_usage_blocks_total_even_when_lead_is_comparable():
    base = report("a", [attempt("lead", tokens=80)])
    candidate = report("b", [attempt(tokens=None, passed=False), attempt("repair", tokens=0)])
    diff = compare(base, candidate)
    assert diff["lead_reduction_ratio"] == 1
    assert diff["total_reduction_ratio"] is None
    assert diff["candidate"]["known_tokens"] == 0
    assert diff["candidate"]["metered_attempts"] == 1
    assert diff["token_summary"] == "两组均通过，派工 Token 记录不全，不比较总量"


def test_lead_model_as_worker_or_repair_still_counts_and_zero_is_undefined():
    base = report("a", [attempt("lead", tokens=10)])
    unassisted = report("b", [attempt()])
    assert compare(base, unassisted)["lead_reduction_ratio"] == 1.0
    assert compare(unassisted, base)["lead_reduction_ratio"] is None
    main = dict(pool="main", model="lead-1")
    other = report("b", [attempt(passed=False, **main), attempt("repair", **main)])
    result = compare(base, other)
    assert result["candidate"]["lead_attempts"] == 0
    assert result["candidate"]["lead_tokens"] == 20
    assert result["lead_reduction_ratio"] == -1.0


def test_unknown_or_incompatible_identity_cannot_demonstrate_savings():
    base = report("a", [attempt("lead", tokens=20)])
    candidate = report("b", [attempt()])
    for right in [
        {**candidate, "lead_identity": None},
        {**candidate, "lead_identity": {"pool": "other", "model": "lead-1"}},
        {**candidate, "lead_identity": {"pool": "main", "model": "other-1"}},
        report("b", [attempt(model_verified=False)]),
        report("b", [attempt("lead", tokens=None)]),
        report("b", [attempt(model="lead-1", pool="other")]),
    ]:
        result = compare(base, right)
        assert result["lead_tokens_delta"] is None and result["lead_reduction_ratio"] is None
        assert result["savings_verified"] is False


def test_incomplete_right_or_left_produces_regressions_without_claiming_reduction():
    base = report(
        "a", [attempt("lead"), attempt("lead", "save")], parse="accepted", save="accepted"
    )
    pending = report("b", [attempt()], "blocked", save="ready", parse="accepted")
    assert compare(base, pending)["regressions"] == []
    assert compare(base, pending)["nonterminal_parts"] == ["save"]
    part = report(
        "b",
        [attempt(), attempt(part="save", passed=False)],
        "failed",
        save="failed",
        parse="accepted",
    )
    result = compare(base, part)
    assert not result["joint_pass"] and result["regressions"] == ["save"]
    assert result["token_summary"] == "未全部通过（基线 2/2，候选 1/2），不比较 Token"
    assert result["improvements"] == []
    assert compare(part, base)["improvements"] == ["save"]
    assert result["candidate"]["attempts"] == 2 and result["candidate"]["accepted"] == 1
    for k in (
        "total_tokens_delta",
        "total_reduction_ratio",
        "elapsed_ns_delta",
        "lead_tokens_delta",
        "lead_reduction_ratio",
    ):
        assert result[k] is None


@pytest.mark.parametrize(
    "change",
    [
        {"id": "a"},
        {"plan_sha256": "a" * 64},
        {"contract_sha256": "d" * 64},
        {"contract_sha256": 3},
        {"lead_identity": {"pool": "demo", "model": "bad/../path"}},
        {"schema": "wrong"},
        {"parts": [{"id": "other", "state": "accepted"}]},
        {"parts": []},
        {"parts": [{"id": "parse", "state": "accepted"}] * 2},
        {"parts": [{"id": "parse", "state": "failed"}]},
        {"cost": summarize([])},
    ],
)
def test_comparison_cannot_mix_or_repeat_plans_or_ignore_missing_delivery(change):
    base = report("a", [attempt("lead")])
    other = report("b", [attempt()])
    with pytest.raises(ValueError, match="cascade"):
        compare(base, {**other, **change})


@pytest.fixture
def pilot(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    calls = []
    meters = {"worker": 15, "lead": 25}

    def stub(endpoint, model, key, brief, **kwargs):
        calls.append(model)
        usage = {"total_tokens": meters[model]} if meters[model] is not None else None
        return Execution(
            "fixture-accepted" if model == "lead" else "fixture-rejected", model=model, usage=usage
        )

    monkeypatch.setattr("agent_dispatch.worker.run_api", stub)

    def cli(*args, code=0):
        result = main(["--project", "app", *args])
        out, err = capfd.readouterr()
        assert code == result, (out, err)
        assert not any(
            t in out + err
            for t in ("fixture-key-", "fixture-brief", "fixture-accepted", "fixture-rejected")
        )
        return json.loads(err if code == 2 else out)

    for role in ("lead", "worker"):
        name = "DEMO_" + role.upper()
        monkeypatch.setenv(name, "fixture-key-" + role)
        cli(
            "init",
            *(["--add"] if role == "worker" else []),
            "--endpoint",
            "http://127.0.0.1:1/chat",
            "--prefix",
            role,
            "--type",
            role,
            "--model",
            role,
            "--key-env",
            name,
            "--pool",
            role,
            "--max-tokens",
            "512",
        )

    def plan(name, stages=("worker", "lead"), brief="fixture-brief"):
        data = {
            "schema": "agent-dispatch.cascade/v1",
            "id": name,
            "replayable": True,
            "budget": {"max_attempts": 2, "max_output_tokens": 1024, "max_lead_attempts": 1},
            "stages": {role: {"type": role, "route": role + "-01"} for role in stages},
            "parts": [{"id": "one", "text": brief, "expected_sha256": digest("fixture-accepted")}],
        }
        Path(name).write_text(json.dumps(data))
        return cli("cascade", name)["plan_sha256"]

    base = plan("base", ("lead",))
    result = cli("cascade", "base", "--if-plan", base, "--execute")
    assert result["state"] == "accepted" and calls == ["lead"]
    return (
        cli,
        plan,
        calls,
        meters,
        ("cascade-compare", "base", "candidate", "--if-base", base, "--if-plan"),
    )


def test_cli_compares_the_two_pinned_journals_without_sending_a_request(pilot):
    cli, plan, calls, _, cmd = pilot
    sha = plan("candidate")
    result = cli("cascade", "candidate", "--if-plan", sha, "--execute")
    assert result["state"] == "accepted"
    diff = cli(*cmd, sha)
    assert cli(*cmd, sha) == diff
    assert diff["joint_pass"] and diff["lead_tokens_delta"] == 0
    assert diff["total_tokens_delta"] == 15
    assert diff["total_reduction_ratio"] == -0.6
    assert "增加 15（60.0%）" in diff["token_summary"]
    receipt = cli("cascade", "candidate", "--if-plan", sha, "--compact")
    assert receipt["token_summary"] == (
        "验收 1/1，派工 40 Token，主模型 25，未通过 15，返工 0，接管 25"
    )
    assert diff["candidate"]["failed_tokens"] == 15 and diff["candidate"]["takeover_attempts"] == 1
    assert calls == ["lead", "worker", "lead"]


def test_cli_requires_both_approvals_and_registration(pilot, capfd):
    cli, plan, calls, _, cmd = pilot
    sha = plan("candidate")
    for args in (cmd[:-1], (*cmd[:3], "--if-plan", sha)):
        with pytest.raises(SystemExit) as caught:
            cli(*args)
        assert caught.value.code == 2
        capfd.readouterr()
    assert cli(*cmd, "0" * 64, code=2)["error"] == "stale_cascade_plan"
    assert cli(*cmd[:-2], "0" * 64, "--if-plan", sha, code=2)["error"] == "stale_cascade_plan"
    assert cli(*cmd, sha, code=2)["error"] == "cascade_registration_required"
    assert calls == ["lead"]


def test_cli_compares_only_matching_contracts(pilot):
    cli, plan, calls, _, cmd = pilot
    sha = plan("candidate", brief="fixture-brief-changed")
    cli("cascade", "candidate", "--if-plan", sha, "--execute")
    assert cli(*cmd, sha, code=2)["error"] == "cascade_contract_mismatch"
    assert calls == ["lead", "worker", "lead"]


def test_cli_incomplete_or_missing_usage_preserves_the_failed_charge(pilot):
    cli, plan, calls, meters, cmd = pilot
    sha = plan("candidate")
    meters["lead"] = None
    cli("cascade", "candidate", "--if-plan", sha, "--execute", "--steps", "1", code=1)
    partial = cli(*cmd, sha)
    assert not partial["joint_pass"] and partial["nonterminal_parts"] == ["one"]
    assert partial["total_tokens_delta"] is None and calls == ["lead", "worker"]
    cli("cascade", "candidate", "--if-plan", sha, "--execute")
    diff = cli(*cmd, sha)
    assert diff["joint_pass"] and diff["candidate"]["failed_tokens"] == 15
    assert diff["candidate"]["total_tokens"] is None
    assert diff["total_reduction_ratio"] is None
    assert diff["candidate"]["known_tokens"] == 15
    assert diff["candidate"]["metered_attempts"] == 1
    assert diff["token_summary"] == "两组均通过，派工 Token 记录不全，不比较总量"
    receipt = cli("cascade", "candidate", "--if-plan", sha, "--compact")
    assert "派工总量未知，已知 15 Token（1/2 次）" in receipt["token_summary"]
    assert receipt["cost"]["lead_tokens"] is receipt["cost"]["takeover_tokens"] is None
    assert receipt["cost"]["known_tokens"] == 15 and receipt["cost"]["metered_attempts"] == 1
    assert (
        diff["lead_tokens_delta"]
        is diff["lead_reduction_ratio"]
        is diff["total_tokens_delta"]
        is None
    )
    assert calls == ["lead", "worker", "lead"]
