"""Distinct outcomes for provider availability, authorization, and model quality."""

from dataclasses import replace
from unittest.mock import patch

import pytest

from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest
from agent_dispatch.receipt import receipt

LIMITS = Pool(4, 30)
BASE = Job(
    "original",
    "example",
    "extract",
    "primary",
    "api",
    pool="demo",
    binding_hash="a" * 64,
    requested_model="sample",
    expected_sha256=digest("ok"),
)


@pytest.fixture
def queue(tmp_path):
    return Queue(tmp_path / "queue.sqlite3")


def test_identity_difference_blocks_automatic_delivery_and_retry(queue):
    task = queue.submit(replace(BASE, retry_on_reject=True))
    assert not queue.finish(
        queue.claim(task, LIMITS, timeout=5), Execution("ok", model="unexpected"), 32
    )
    r = receipt(queue.inspect(task))
    assert r["state"] == "review" and r["reason"] == "model_mismatch"
    assert r["evidence"][0]["model_matches"] is False
    queue.review(task, digest("ok"), accept=True)
    assert queue.inspect(task)["state"] == "accepted"
    t = queue.submit(replace(BASE, key="wrong", retry_on_reject=True))
    assert not queue.finish(queue.claim(t, LIMITS, timeout=5), Execution("bad", model="wrong"), 32)
    assert queue.inspect(t)["state"] == "failed"


@pytest.mark.parametrize("body", [None, "", "incorrect"])
def test_tool_effect_outweighs_permission_to_replay(queue, body):
    task = queue.submit(replace(BASE, kind="cli", retry_on_reject=True))
    assert not queue.finish(
        queue.claim(task, LIMITS, timeout=5), Execution(body, tool_receipt="ok"), 32
    )
    r = receipt(queue.inspect(task))
    assert r["state"] == "uncertain" and r["next_action"] == "reconcile"
    assert queue.pool_status("demo", LIMITS)["held"] == 1


def test_server_unavailable_is_not_output_quality(queue):
    for n in range(5):
        t = queue.submit(replace(BASE, key=str(n)))
        queue.finish(queue.claim(t, LIMITS, timeout=4), Execution(error="http_error"), 100)
    g = report(queue)["groups"][0]
    assert g["advice"]["samples"] == 0 and g["excluded_from_advice"] == 5


def test_route_only_pauses_after_repeated_5xx_then_expires(queue):
    with patch("agent_dispatch.queue.time.time", return_value=100):
        waiting = queue.submit(BASE)
        for n in range(2):
            t = queue.submit(replace(BASE, key=str(n)))
            queue.finish(
                queue.claim(t, LIMITS, timeout=4),
                Execution(error="http_error", http_status=503),
                100,
            )
            r = receipt(queue.inspect(t))
            assert r["evidence"][0]["http_status"] == 503
        other = queue.submit(replace(BASE, key="next", route="second", binding_hash="b" * 64))
        queue.finish(queue.claim(other, LIMITS, timeout=2), Execution("ok"), 5)
        with pytest.raises(ValueError, match="route_cooldown"):
            queue.claim(waiting, LIMITS, timeout=3)
        pending = receipt(queue.inspect(waiting, with_gate=True))
        assert pending["blocked_by"] == "route_cooldown" and pending["next_action"] == "wait"
        assert pending["cooldown_until"] == 130
        assert queue.pool_status("demo", LIMITS)["reserved_total"] == 3
        assert (
            queue.pool_status("demo", LIMITS, binding_hash=BASE.binding_hash)["reason"]
            == "route_cooldown"
        )
        assert queue.pool_status("demo", LIMITS)["reason"] is None
    with patch("agent_dispatch.queue.time.time", return_value=130):
        queue.finish(queue.claim(waiting, LIMITS, timeout=3), Execution("ok"), 5)
        assert queue.inspect(waiting)["state"] == "accepted"


def test_different_4xx_and_success_break_failure_streak(queue):
    for i, status in enumerate([503, 400, 503, None, 502]):
        t = queue.submit(replace(BASE, key=str(i)))
        result = Execution(error="http_error", http_status=status) if status else Execution("ok")
        queue.finish(queue.claim(t, LIMITS, timeout=2), result, 23)
    assert not queue.pool_status("demo", LIMITS, binding_hash=BASE.binding_hash)["reason"]


def test_probe_uses_registered_fingerprint_for_health_not_scoring(queue):
    for n in range(2):
        t = queue.submit(
            replace(BASE, key=str(n), binding_hash="c" * 64),
            decision={"probe": True, "registered_sha256": BASE.binding_hash},
        )
        queue.finish(
            queue.claim(t, LIMITS, timeout=2), Execution(error="http_error", http_status=500), 23
        )
    assert (
        queue.pool_status("demo", LIMITS, binding_hash=BASE.binding_hash)["reason"]
        == "route_cooldown"
    )
    assert report(queue)["tasks"] == 0


def test_extension_keeps_ledger_and_limits(queue):
    from concurrent.futures import ThreadPoolExecutor

    initial = Pool(1, 2)
    for i in range(2):
        t = queue.submit(replace(BASE, key=str(i)))
        queue.finish(queue.claim(t, initial, timeout=5), Execution("ok"), 12)
    assert queue.extend_pool("demo", 1)["new_limit"] == 3
    assert queue.pools()[0]["max_attempts"] == 2
    with pytest.raises(ValueError, match="expected_max_required"):
        queue.extend_pool("demo", 1, execute=True)
    with pytest.raises(ValueError, match="invalid_pool_extension"):
        queue.extend_pool("demo", 3, execute=True, expected=2)

    def approve(_):
        try:
            return queue.extend_pool("demo", 2, execute=True, expected=2)["new_limit"]
        except ValueError as e:
            return str(e)

    with ThreadPoolExecutor(max_workers=6) as pool:
        out = list(pool.map(approve, range(6)))
    assert out.count(4) == 1 and out.count("pool_extension_stale") == 5
    q = Queue(queue.path)
    assert q.pool_status("demo", Pool(1, 4))["reason"] == "pool_limits_changed"
    with pytest.raises(ValueError, match="pool_not_exhausted"):
        q.extend_pool("demo", 1, expected=4, execute=True)
    t = q.submit(replace(BASE, retry_on_reject=True))
    assert q.finish(q.claim(t, initial, timeout=3), Execution("bad"), 10)
    q.finish(q.claim(t, initial, timeout=3), Execution("ok"), 10)
    assert q.pools()[0]["reserved_total"] == 4
    assert q.pool_status("demo", initial)["reason"] == "pool_exhausted"


def test_extension_protects_held_and_never_lifts_account_window(queue):
    initial = Pool(1, 1)
    t = queue.submit(BASE)
    claim = queue.claim(t, initial, timeout=3)
    with pytest.raises(ValueError, match="unsettled_attempts"):
        queue.extend_pool("demo", 1, execute=True, expected=1)
    queue.finish(claim, Execution(error="timeout"), 52)
    with pytest.raises(ValueError, match="unsettled_attempts"):
        queue.extend_pool("demo", 1, execute=True, expected=1)
    queue.resolve(t, claim.attempt_id)
    import time

    now = time.time()
    queue.set_quota(
        "demo", remaining=0, reserve=0, observed_at=now, valid_until=now + 60, source="fixture"
    )
    assert queue.extend_pool("demo", 1, execute=True, expected=1)["other_gate"] == "quota_reserve"
    assert queue.pool_status("demo", initial)["reason"] == "quota_reserve"


def test_extension_cli_compare_and_swap(queue, capsys):
    import json

    from agent_dispatch.cli import main

    t = queue.submit(BASE)
    queue.finish(queue.claim(t, Pool(1, 1), timeout=3), Execution("ok"), 15)
    args = ["--db", str(queue.path), "extend-pool", "demo", "--by", "1"]
    assert main(args) == 0 and not json.loads(capsys.readouterr().out)["applied"]
    assert main(args + ["--execute", "--if-max", "1"]) == 0
    assert json.loads(capsys.readouterr().out)["applied"]
    assert main(args + ["--execute", "--if-max", "1"]) == 2
    assert "stale" in capsys.readouterr().err


def test_existing_v3_database_is_migrated_and_denies_legacy_claim(queue):
    import sqlite3

    task = queue.submit(BASE)
    with queue._connect(write=True) as db:
        db.execute("DROP TABLE pool_extensions")
        db.execute("DROP TABLE route_health")
        db.execute("DROP TRIGGER require_budget_check")
        db.execute(
            "CREATE TRIGGER require_budget_check BEFORE INSERT ON attempts WHEN NEW.claim_version!=3 BEGIN SELECT RAISE(ABORT,'unsupported_db_version'); END"
        )
        db.execute("PRAGMA user_version=3")
    q = Queue(queue.path)
    assert q.submit(BASE) == task
    with q._connect(write=True) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 4
        with pytest.raises(sqlite3.IntegrityError, match="unsupported_db_version"):
            db.execute(
                "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline,claim_version) VALUES('a',?,'demo','running',1,10,3)",
                (task,),
            )
    assert q.finish(q.claim(task, LIMITS, timeout=3), Execution("ok"), 41) is False
    assert q.inspect(task)["state"] == "accepted"


def test_late_rejection_keeps_the_same_task_pending_until_health_recovers(queue):
    jobs = [queue.submit(replace(BASE, key=str(i), retry_on_reject=True)) for i in range(3)]
    claims = [queue.claim(t, LIMITS, timeout=5) for t in jobs]
    for claim in claims[:2]:
        queue.finish(claim, Execution(error="http_error", http_status=503), 101)
    assert queue.finish(claims[2], Execution("bad"), 120) is False
    snap = receipt(queue.inspect(jobs[-1], with_gate=True))
    assert snap["blocked_by"] == "route_cooldown" and snap["state"] == "pending"
    assert snap["attempts"] == 1 and snap["next_action"] == "wait"


def test_cancelled_tool_effect_needs_reconciliation_not_a_quality_penalty(queue):
    t = queue.submit(replace(BASE, kind="cli"))
    claim = queue.claim(t, LIMITS, timeout=2)
    queue.cancel(t)
    queue.finish(claim, Execution("ok", tool_receipt="ok"), 101)
    assert queue.inspect(t)["state"] == "uncertain"
    queue.resolve(t, claim.attempt_id)
    assert report(queue)["groups"][0]["advice"]["samples"] == 0


def test_competing_host_takes_last_slot_before_rework(queue, monkeypatch):
    from agent_dispatch.worker import Binding, run_job

    binding = Binding(
        BASE.route,
        "api",
        BASE.pool,
        Pool(1, 4),
        10,
        "sample",
        endpoint="http://127.0.0.1:8080/v1/chat/completions",
        key_env="FIXTURE_KEY",
    )
    monkeypatch.setenv("FIXTURE_KEY", "offline")
    job = replace(BASE, binding_hash=binding.fingerprint, retry_on_reject=True)
    task = queue.submit(job)
    other = queue.submit(replace(job, key="other"))
    finish = queue.finish
    claims = []

    def compete(claim, observed, elapsed):
        scheduled = finish(claim, observed, elapsed)
        if scheduled:
            claims.append(queue.claim(other, binding.limits, timeout=10))
        return scheduled

    with patch(
        "agent_dispatch.worker.run_api", side_effect=[Execution("bad"), Execution("ok")]
    ) as api:
        with patch.object(queue, "finish", side_effect=compete):
            run_job(queue, task, binding)
        pending = receipt(queue.inspect(task, with_gate=True))
        assert pending["task_id"] == task and pending["blocked_by"] == "pool_busy"
        assert pending["state"] == "pending" and pending["reason"] == "retry_scheduled"
        assert pending["next_action"] == "wait" and api.call_count == 1
        finish(claims[0], Execution("ok"), 1)
        run_job(queue, task, binding)
        assert api.call_count == 2
        assert queue.inspect(task)["state"] == "accepted"
        assert queue.pools()[0]["reserved_total"] == 3
