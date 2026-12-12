"""Synthetic planning evidence, with no queue or provider calls."""

import copy
import json

import pytest

from agent_dispatch.strategy import choose


def stats(samples=10, passed=8, retryable=2, tokens=100, wait_ms=80):
    return dict(samples=samples, passed=passed, retryable=retryable, tokens=tokens, wait_ms=wait_ms)


def worker(**changes):
    return {**stats(), "route": "worker-one", "output_cap": 128, **changes}


def lead(**changes):
    return worker(route="main", **changes)


def compare(*rows, **options):
    settings = dict(
        lead=None,
        solo_tokens=1000,
        coordination_tokens=15,
        acceptance_tokens=10,
        max_attempts=3,
        max_output_tokens=512,
        max_wait_ms=500,
        min_first_pass_bps=8000,
        min_final_bps=8000,
    )
    return choose(list(rows), **{**settings, **options})


def test_expected_cost_includes_host_redo_and_external_tokens():
    result = compare(worker())
    best = result["selected"]
    assert result["delegate"] and best["stages"] == ["worker"]
    assert best["first_pass_bps"] == best["final_bps"] == 8000
    assert best["estimated_main_tokens"] == 225
    assert best["estimated_external_tokens"] == 100
    assert best["estimated_total_tokens"] == 325
    assert best["estimated_wait_ms"] == best["worst_wait_ms"] == 80
    assert best["lead_route"] is None
    assert json.loads(json.dumps(result)) == result


@pytest.mark.parametrize("cost", [775, 776, 1000])
def test_solo_wins_ties_and_expensive_options_remain_visible(cost):
    result = compare(worker(tokens=cost))
    assert not result["delegate"] and result["selected"] is None
    assert result["reason"] == "no_total_savings"
    assert result["candidates"][0]["estimated_total_tokens"] == cost + 225


def test_each_additional_stage_needs_matching_evidence_even_for_a_perfect_lead():
    result = compare(
        worker(repair=stats(4, 4, 0)),
        lead=lead(passed=10, retryable=0),
        min_final_bps=9000,
    )
    assert result["selected"] is None and not result["candidates"]
    assert {"worker", "repair", "lead"} == {
        role for row in result["excluded"] for role in row["stages"]
    }
    assert any(row["reason"] == "insufficient_history" for row in result["excluded"])


def test_non_replayable_failures_do_not_reach_the_next_stage():
    # 10% of initial attempts and 20% of repairs are terminal technical failures.
    result = compare(worker(retryable=1, repair=stats(10, 8, 0, 130, 95)))
    selected = result["selected"]
    assert selected["stages"] == ["worker", "repair"]
    assert selected["final_bps"] == 8800
    assert selected["estimated_external_tokens"] == 113
    assert selected["estimated_main_tokens"] == 15 + 10 + 1 + 120
    assert selected["estimated_wait_ms"] == 90
    assert selected["worst_wait_ms"] == 175
    assert selected["max_output_tokens"] == 256
    assert selected["max_attempts"] == 2


def test_takeover_after_repair_is_distinct_from_direct_takeover():
    row = worker(
        repair=stats(10, 5, 4),
        lead=stats(10, 6, 4),
        repair_lead=stats(10, 9, 1),
    )
    baseline = copy.deepcopy(row)
    result = compare(row, lead=lead(tokens=200), min_final_bps=9700)
    assert baseline == row
    best = result["selected"]
    assert best["stages"] == ["worker", "repair", "lead"] and best["lead_route"] == "main"
    assert best["max_output_tokens"] == 384
    assert best["estimated_external_tokens"] == 100 + 20 + 16
    assert best["estimated_main_tokens"] == 15 + 10 + 2 + 1 + 28
    assert best["estimated_total_tokens"] == 192
    assert best["final_bps"] == 9720
    last = best["stage_costs"]["lead"]
    assert (last["reach_numerator"], last["reach_denominator"]) == (2, 25)
    assert last["tokens"] == 200 and last["expected_tokens"] == 16
    assert last["samples"] == 10 and last["passed"] == 9
    row.pop("repair_lead")
    assert compare(row, lead=lead(), min_final_bps=9700)["selected"] is None


def test_direct_takeover_can_dominate_expensive_repair():
    row = worker(repair=stats(tokens=800), lead=stats(tokens=70))
    result = compare(row, lead=lead(tokens=150, wait_ms=120))
    best = result["selected"]
    assert best["stages"] == ["worker", "lead"]
    assert best["estimated_external_tokens"] == 130
    assert best["final_bps"] == 9600 and best["estimated_wait_ms"] == 104
    assert best["worst_wait_ms"] == 200
    assert compare(row, lead=None)["selected"]["stages"] == ["worker"]


@pytest.mark.parametrize(
    ("change", "reason"),
    [
        ({"max_attempts": 1}, "attempt_limit"),
        ({"max_output_tokens": 255}, "output_limit"),
        ({"max_wait_ms": 159}, "wait_limit"),
        ({"min_final_bps": 9601}, "final_below_minimum"),
        ({"max_total_tokens": 186}, "budget_tokens"),
    ],
)
def test_hard_limits_are_not_probability_weighted(change, reason):
    # Expected 120 external + 67 host; worst case 2 attempts, 256 output, 160 ms.
    candidate = worker(repair=stats())
    allowed = compare(candidate, min_final_bps=9600, max_total_tokens=187)
    assert allowed["selected"]["estimated_total_tokens"] == 187
    result = compare(candidate, **{"min_final_bps": 9600, **change})
    assert result["selected"] is None
    assert any(item["reason"] == reason for item in result["excluded"])


def test_quality_gate_is_not_bypassed_by_repair_and_fractional_costs_round_up():
    row = worker(samples=6, passed=5, retryable=1, repair=stats(6, 5, 1, 101, 100))
    held = compare(row, min_first_pass_bps=8334)
    assert held["selected"] is None
    assert held["reason"] == "first_pass_below_minimum"
    best = compare(row, min_first_pass_bps=8333)["selected"]
    assert best["final_bps"] == 9722
    assert best["estimated_external_tokens"] == 100 + 17
    assert best["estimated_main_tokens"] == 15 + 10 + 2 + 28
    assert best["estimated_wait_ms"] == 80 + 17


def test_stable_order_after_cost_time_and_quality():
    cheap = worker(route="first")
    other = worker(route="other")
    assert compare(other, cheap)["selected"]["route"] == "other"
    assert compare(cheap, other)["selected"]["route"] == "first"
    faster = worker(route="third", wait_ms=60)
    assert compare(cheap, faster)["selected"]["route"] == "third"
    better = worker(route="third", tokens=200, passed=9, retryable=1)
    assert compare(cheap, better)["selected"]["route"] == "third"


@pytest.mark.parametrize(
    "change",
    [
        {"tokens": None},
        {"wait_ms": None},
        {"samples": 0, "passed": 0, "retryable": 0},
        {"passed": 9, "retryable": 2},
        {"passed": True},
        {"output_cap": False},
        {"samples": 4, "passed": 4, "retryable": 0},
        {"passed": 0, "retryable": 10},
    ],
)
def test_unknown_or_insufficient_evidence_never_grants_work(change):
    assert not compare(worker(**change), min_first_pass_bps=0, min_final_bps=0)["delegate"]


def test_missing_cost_on_repair_or_worker_limit_does_not_disable_a_valid_single():
    for row in [worker(repair=stats(tokens=None)), worker(max_attempts=1, repair=stats())]:
        assert compare(row)["selected"]["stages"] == ["worker"]


@pytest.mark.parametrize(
    "change",
    [
        {"max_attempts": True},
        {"max_attempts": 4},
        {"max_wait_ms": 0},
        {"min_final_bps": 10001},
        {"solo_tokens": 0},
        {"acceptance_tokens": -1},
    ],
)
def test_reject_bad_settings(change):
    with pytest.raises(ValueError, match="invalid_strategy"):
        compare(worker(), **change)


def test_invalid_route_and_unreachable_stage():
    with pytest.raises(ValueError, match="invalid_strategy"):
        compare(worker(max_attempts=-1))
    with pytest.raises(ValueError, match="invalid_strategy"):
        compare(worker(), worker())
    result = compare(worker(retryable=0, lead=stats()), lead=lead(wait_ms=None))
    assert result["selected"]["stages"] == ["worker"]
    assert {r["reason"] for r in result["excluded"]} == {"unreachable_stage", "timing_unknown"}
    assert compare()["reason"] == "no_eligible_route"
