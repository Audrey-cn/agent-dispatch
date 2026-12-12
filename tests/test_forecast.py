"""Bounded post-execution accounting on synthetic, isolated queue snapshots."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor

import pytest

from agent_dispatch import forecast
from agent_dispatch.queue import Queue, digest


@pytest.fixture
def q(tmp_path):
    return Queue(tmp_path / "queue")


GROUP = digest("generation, binding, task type, grade and policy")


def plan(n):
    return digest(f"trial {n}")


def record(q, n=1, actual=120, **opts):
    sample = dict(
        plan_sha=plan(n),
        cohort=GROUP,
        state="accepted",
        raw_external_tokens=100,
        estimated_external_tokens=110,
        estimated_main_tokens=50,
        actual_external_tokens=actual,
        attempts=1,
        failed_attempts=0,
        repairs=0,
        takeovers=0,
    )
    return forecast.record(q, **(sample | opts))


def run(q, *args):
    parser = argparse.ArgumentParser()
    forecast.add_forecast_commands(parser.add_subparsers(dest="command"))
    options = parser.parse_args(["forecast", *args])
    options.db = q.path
    result, ok = forecast.forecast_command(options)
    assert ok
    assert not any(x in json.dumps(result) for x in (str(q.path), GROUP, plan(1)))
    return result


def host(q, n=1, coordination=30, acceptance=10):
    return run(
        q,
        plan(n),
        "--coordination-tokens",
        str(coordination),
        "--acceptance-tokens",
        str(acceptance),
    )


def test_empty_does_not_provision_or_upgrade(q):
    before = q.path.read_bytes()
    summary = run(q)
    assert summary["plans"] == 0
    assert summary["actual_external_tokens"] is None
    assert summary["mean_absolute_error_tokens"] is None
    assert forecast.calibration(q, GROUP)["factor_bps"] == 10_000
    with pytest.raises(ValueError, match="unknown_forecast"):
        host(q)
    assert q.path.read_bytes() == before
    assert forecast.forecast_command(argparse.Namespace(command="other")) is None


def test_actual_is_separate_from_estimated_and_unknown_host_is_not_zero(q):
    first = record(q)
    assert first == run(q, plan(1))
    assert first["estimated_total_tokens"] == 160
    assert first["actual_external_tokens"] == 120 and first["external_tokens_delta"] == 10
    assert first["measured_tokens"] is first["total_tokens_delta"] is None
    assert first["savings_verified"] is False
    both = host(q)
    assert both["measured_tokens"] == 160 and both["total_tokens_delta"] == 0
    assert both == host(q) == record(q) == run(q, plan(1))
    with pytest.raises(ValueError, match="forecast_host_conflict"):
        host(q, acceptance=11)
    with pytest.raises(ValueError, match="forecast_conflict"):
        record(q, actual=121)
    assert run(q)["plans"] == 1


def test_keep_failures_and_missing_usage_in_denominators(q):
    record(q)
    record(q, 2, 200, state="failed", attempts=3, failed_attempts=3, repairs=1, takeovers=1)
    second = host(q, 2, coordination=11, acceptance=0)
    assert second["measured_tokens"] == 211
    assert second["total_tokens_delta"] is None  # Host redo is unmeasured on failure.
    both = run(q)
    assert both["attempts"] == 4 and both["failed_attempts"] == 3
    assert both["repairs"] == both["takeovers"] == both["failed"] == 1
    assert both["external_tokens_delta"] == 100
    assert both["mean_absolute_error_tokens"] == 50
    record(q, 3, None)
    missing = host(q, 3, coordination=5)
    assert missing["measured_tokens"] is missing["external_tokens_delta"] is None
    assert "未知" in missing["token_summary"]
    result = run(q)
    assert result["plans"] == 3 and result["metered_plans"] == 2
    assert result["known_external_tokens"] == 320
    assert result["actual_external_tokens"] is result["external_tokens_delta"] is None
    assert result["mean_absolute_error_tokens"] == 50


def test_calibration_requires_independent_cohort_evidence_and_is_bounded(q):
    for n in range(4):
        record(q, n, 900)
        host(q, n)
    record(q, 4, 9999, cohort=digest("different task"))
    assert forecast.calibration(q, GROUP)["factor_bps"] == 10_000
    record(q, 5, 1000)
    assert forecast.calibration(q, GROUP)["factor_bps"] == 12_000
    assert forecast.calibration(q, GROUP)["coordination_tokens"] is None
    host(q, 5)
    c = forecast.calibration(q, GROUP)
    assert c["samples"] == c["host_samples"] == 5
    assert c["coordination_tokens"] == 30 and c["acceptance_tokens"] == 10
    assert forecast.calibration(q, GROUP, enabled=False)["factor_bps"] == 10_000
    assert forecast.calibration(q, GROUP, enabled=False)["acceptance_tokens"] is None
    record(q, 6, None)
    assert forecast.calibration(q, GROUP)["factor_bps"] == 10_000
    for n in range(7, 39):
        record(q, n, 0)
    resumed = forecast.calibration(q, GROUP)
    assert resumed["samples"] == 32 and resumed["factor_bps"] == 8000
    assert resumed["coordination_tokens"] is None and run(q)["plans"] == 39


def test_no_compounding_or_picking_only_first_pass_successes(q):
    for i in range(5):
        final_failure = i < 3
        record(
            q,
            i,
            115 if final_failure else 100,
            estimated_external_tokens=115,
            state="failed" if final_failure else "accepted",
            attempts=2,
            failed_attempts=2 if final_failure else 1,
            repairs=1,
        )
        host(q, i, coordination=21, acceptance=11)
    c = forecast.calibration(q, GROUP)
    assert c["factor_bps"] == 11500  # compare with unadjusted 100, not adjusted 115
    assert c["coordination_tokens"] == 21 and c["acceptance_tokens"] == 6
    assert c["host_total_p90_tokens"] == 32


def test_host_guard_uses_paired_p90_including_failures_without_imputing_missing(q):
    for i in range(10):
        record(q, i, 100, state="failed" if i == 8 else "accepted", failed_attempts=int(i == 8))
        host(q, i, coordination=100 if i < 8 else 1, acceptance=1 if i < 8 else 150 + i)
    record(q, 10, 100)  # no paired host supplement
    c = forecast.calibration(q, GROUP)
    assert (c["samples"], c["host_samples"], c["host_total_p90_tokens"]) == (11, 10, 159)
    assert "host_total_p90_tokens" not in forecast.calibration(q, GROUP, enabled=False)
    record(q, 11, None)
    assert "host_total_p90_tokens" not in forecast.calibration(q, GROUP)


def test_concurrent_replay_and_conflicting_host_data(q):
    with ThreadPoolExecutor(5) as pool:
        results = list(pool.map(lambda _: record(q), range(8)))
        assert all(r == results[0] for r in results)
        results = list(pool.map(lambda _: host(q), range(8)))
        assert all(r == results[0] for r in results)
    assert run(q)["plans"] == 1


@pytest.mark.parametrize(
    "params",
    [
        {"state": "running"},
        {"cohort": "secret"},
        {"plan_sha": "private"},
        {"raw_external_tokens": -1},
        {"estimated_external_tokens": False},
        {"estimated_main_tokens": 0.5},
        {"actual_external_tokens": True},
        {"attempts": 0},
        {"failed_attempts": 2},
        {"takeovers": 2},
        {"repairs": True},
    ],
)
def test_invalid_results_excluded(q, params):
    with pytest.raises(ValueError, match="invalid_forecast"):
        record(q, **params)
    assert run(q)["plans"] == 0


@pytest.mark.parametrize(
    "args",
    [
        ["--coordination-tokens", "1", "--acceptance-tokens", "5"],
        [plan(1), "--acceptance-tokens", "2"],
        [plan(1), "--coordination-tokens", "2"],
        [plan(1), "--coordination-tokens", "-1", "--acceptance-tokens", "1"],
        ["bad"],
    ],
)
def test_invalid_supplement_is_not_persisted(q, args):
    record(q)
    with pytest.raises(ValueError, match="invalid_forecast"):
        run(q, *args)
    assert run(q, plan(1))["coordination_tokens"] is None


def test_summary_includes_only_paired_totals_and_does_not_drop_whole_failures(q):
    record(q, 1, 90)
    record(q, 2, 100)
    record(q, 3, 160, state="failed", failed_attempts=1)
    host(q, 1, coordination=20, acceptance=10)
    host(q, 3, coordination=15, acceptance=20)
    report = run(q)
    assert report["measured_tokens"] is None
    assert report["paired_accepted_plans"] == 1
    assert report["paired_total_tokens_delta"] == -40
    assert report["external_tokens_delta"] == 20
    assert report["mean_absolute_error_tokens"] == pytest.approx(80 / 3)
    host(q, 2, coordination=5, acceptance=12)
    report = run(q)
    assert report["measured_tokens"] == 432
    assert report["paired_accepted_plans"] == 2
    assert report["paired_total_tokens_delta"] == -83


def test_detect_storage_damage_before_calibrating_or_attaching_inputs(q):
    record(q)
    with q._connect(write=True) as db:
        db.execute("UPDATE forecasts_v1 SET payload=?", (b"{}",))
    with pytest.raises(ValueError, match="forecast_corrupt"):
        run(q)
    with pytest.raises(ValueError, match="forecast_corrupt"):
        forecast.calibration(q, GROUP)
    with pytest.raises(ValueError, match="forecast_corrupt"):
        host(q)
    with pytest.raises(ValueError, match="invalid_forecast"):
        forecast.calibration(q, "mismatched")
    with pytest.raises(ValueError, match="invalid_forecast"):
        forecast.calibration(q, GROUP, enabled=1)


def test_existing_record_zero_is_valid_missing_database_not_created(q):
    record(q, 1, 0)
    assert run(q)["known_external_tokens"] == 0
    q.path.unlink()
    with pytest.raises(ValueError, match="queue_not_found"):
        run(q)
    assert not q.path.exists()


def test_invalid_payload_even_with_recomputed_checksum_is_rejected(q):
    record(q)
    payload = b'{"unknown":"irrelevant"}'
    with q._connect(write=True) as db:
        checksum = forecast._signature(plan(1), GROUP, payload)
        db.execute("UPDATE forecasts_v1 SET payload=?,checksum=?", (payload, checksum))
    with pytest.raises(ValueError, match="forecast_corrupt"):
        run(q)


def test_installed_cli_collects_one_host_supplement(q, capsys):
    from agent_dispatch.cli import main

    record(q)
    cmd = ["--db", str(q.path), "forecast"]
    assert main([*cmd, plan(1), "--coordination-tokens", "10", "--acceptance-tokens", "12"]) == 0
    assert json.loads(capsys.readouterr().out)["measured_tokens"] == 142
    assert main(cmd) == 0
    report = json.loads(capsys.readouterr().out)
    assert report["measured_tokens"] == 142
    assert report["paired_total_tokens_delta"] == -18
    assert main([*cmd, plan(1), "--coordination-tokens", "10", "--acceptance-tokens", "13"]) == 2
    assert json.loads(capsys.readouterr().err)["error"] == "forecast_host_conflict"
