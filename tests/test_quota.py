"""No providers or real credentials. Each quota unit is one reserved local attempt."""

import asyncio
import json
import sqlite3
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from unittest.mock import patch

import pytest

from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import _SCHEMA, Job, Pool, Queue
from agent_dispatch.worker import Binding

LIMITS = Pool(4, 20)


@pytest.fixture
def store(tmp_path):
    return Queue(tmp_path / "budget.db")


def job(key="work", *, pool="demo", kind="cli", retry=False):
    return Job(
        key=key,
        brief="sample",
        capability="read",
        route=f"sample-{kind}",
        kind=kind,
        pool=pool,
        binding_hash="d" * 64,
        retry_on_reject=retry,
    )


def update(q, **changes):
    values = dict(
        pool="demo",
        remaining=3,
        reserve=1,
        source="manual",
        observed_at=90,
        valid_until=120,
        reset_at=None,
    )
    return q.set_quota(**{**values, **changes})


def test_preview_and_lookup_do_not_reserve_or_create_pool(store):
    assert store.lookup("work") is None
    assert not store.quota("demo")["configured"]
    assert store.pool_status("demo", LIMITS)["reason"] is None
    assert store.pools() == []
    task = store.submit(job())
    assert Queue(store.path).lookup("work") == (task, job())
    store.claim(task, LIMITS, timeout=10)
    assert store.pool_status("demo", Pool(1, 2))["reason"] == "pool_limits_changed"
    assert store.quota("demo")["available"] is None


@pytest.mark.parametrize(
    "changes",
    [
        {"source": "not a label"},
        {"source": None},
        {"reserve": -1},
        {"reserve": True},
        {"remaining": False},
        {"remaining": 1.0},
        {"remaining": 10**9 + 1},
        {"remaining": -1},
        {"observed_at": float("inf")},
        {"observed_at": False},
        {"observed_at": -1},
        {"observed_at": 101},
        {"observed_at": 10**1000},
        {"valid_until": "soon"},
        {"valid_until": 90},
        {"valid_until": float("nan")},
        {"reset_at": True},
        {"reset_at": float("inf")},
        {"reset_at": 89},
    ],
)
def test_invalid_snapshot_preserves_old_observation(store, changes):
    with patch("time.time", return_value=100):
        before = update(store)
        with pytest.raises(ValueError, match="^invalid_quota$"):
            update(store, **changes)
        assert before == store.quota("demo")


def test_invalid_pool_names(store):
    for bad in ("", "a path", None):
        with pytest.raises(ValueError, match="invalid_pool"):
            store.quota(bad)
        with pytest.raises(ValueError, match="invalid_pool"):
            store.pool_status(bad, LIMITS)
        with pytest.raises(ValueError, match="invalid_pool"):
            update(store, pool=bad)


@pytest.mark.parametrize(
    ("changes", "reason"),
    [
        ({"remaining": None}, "quota_unknown"),
        ({"remaining": 1}, "quota_reserve"),
        ({"remaining": 0}, "quota_reserve"),
        ({"valid_until": 100}, "quota_expired"),
        ({"reset_at": 95}, "quota_reset_due"),
    ],
)
def test_rejection_does_not_charge_or_switch_pools(store, changes, reason):
    with patch("time.time", return_value=100):
        status = update(store, **changes)
        assert status["reason"] == reason and status["configured"]
        assert status["available"] == (0 if reason == "quota_reserve" else None)
        assert store.pool_status("demo", LIMITS)["reason"] == reason
        task = store.submit(job())
        with pytest.raises(ValueError, match=reason):
            Queue(store.path).claim(task, LIMITS, timeout=1)
        assert store.inspect(task)["state"] == "pending"
        assert not store.inspect(task)["attempts"]
        assert store.quota("demo") == status
        assert store.pools() == []
        other = store.submit(job("other", pool="other"))
        store.claim(other, LIMITS, timeout=1)
        assert store.quota("demo") == status


def test_new_snapshot_has_to_postdate_the_reset(store):
    with patch("time.time", return_value=100):
        update(store, reset_at=105)
    with patch("time.time", return_value=88):
        assert store.quota("demo")["reason"] == "quota_future"
    with patch("time.time", return_value=105):
        assert store.quota("demo")["reason"] == "quota_reset_due"
        for t in (89, 90, 104):
            with pytest.raises(ValueError, match="^stale_quota$"):
                update(store, observed_at=t, remaining=42)
        assert store.quota("demo")["remaining"] == 3
        assert update(store, observed_at=105, remaining=42)["available"] == 41


def test_refresh_accounts_for_delayed_observation_and_unsettled_work(store):
    with patch("time.time", return_value=90):
        a, b, c = [store.claim(store.submit(job(k)), LIMITS, timeout=10) for k in ("a", "b", "c")]
        store.finish(a, Execution("finished"), 1)
    with patch("time.time", return_value=100):
        # b was completed after the operator checked the balance, prior to import.
        store.finish(b, Execution("late"), 2)
        assert update(store, observed_at=95)["charged"] == 2
        assert store.quota("demo")["reason"] == "quota_reserve"
        store.recover(now=1000)
    with patch("time.time", return_value=101):
        # c is still uncertain even though its original claim predates both snapshots.
        assert update(store, observed_at=101)["charged"] == 1
        assert store.pool_status("demo", LIMITS)["held"] == 1
        store.resolve(c.task_id, c.attempt_id)
        assert store.quota("demo")["charged"] == 1
        claim = store.claim(store.submit(job("after")), LIMITS, timeout=10)
        store.finish(claim, Execution(error="network_error"), 3)
        # Same snapshot replay must not refill the budget or discard charges.
        assert update(store, observed_at=101)["charged"] == 2
        assert store.quota("demo")["available"] == 0
    with patch("time.time", return_value=102):
        assert update(store, observed_at=102)["charged"] == 1
        assert store.pool_status("demo", LIMITS)["reserved_total"] == 4


def test_pool_concurrency_and_total_are_independent_of_snapshot(store):
    limits = Pool(1, 2)
    with patch("time.time", return_value=100):
        update(store, remaining=20)
        first = store.claim(store.submit(job("first")), limits, timeout=5)
        second = store.submit(job("second"))
        assert store.pool_status("demo", limits)["reason"] == "pool_busy"
        with pytest.raises(ValueError, match="pool_busy"):
            store.claim(second, limits, timeout=2)
        assert store.quota("demo")["charged"] == 1
        store.finish(first, Execution("ok"), 1)
        store.finish(store.claim(second, limits, timeout=2), Execution("ok"), 2)
    with patch("time.time", return_value=110):
        assert update(store, observed_at=110, remaining=100)["available"] == 99
        assert store.pool_status("demo", limits)["reason"] == "pool_exhausted"
        with pytest.raises(ValueError, match="pool_exhausted"):
            store.claim(store.submit(job("third")), limits, timeout=2)


def test_only_one_of_several_parallel_claims_gets_the_last_attempt(store):
    now = time.time()
    update(store, remaining=2, observed_at=now, valid_until=now + 30)
    tasks = [store.submit(job(str(i), kind="api" if i % 2 else "cli")) for i in range(8)]

    def compete(task):
        try:
            return Queue(store.path).claim(task, LIMITS, timeout=15)
        except ValueError as exc:
            assert str(exc) == "quota_reserve"
            return None

    with ThreadPoolExecutor(8) as pool:
        winners = [claim for claim in pool.map(compete, tasks) if claim]
    assert len(winners) == 1
    assert store.quota("demo")["charged"] == 1
    assert store.pools()[0]["reserved_total"] == 1


def test_atomic_charge_rollback_on_failed_insert(store):
    with patch("time.time", return_value=100):
        before = update(store)
        task = store.submit(job())
        with store._connect(write=True) as db:
            db.execute(
                "CREATE TRIGGER inject BEFORE INSERT ON attempts "
                "BEGIN SELECT RAISE(ABORT,'fixture'); END;"
            )
        with pytest.raises(sqlite3.IntegrityError, match="fixture"):
            store.claim(task, LIMITS, timeout=1)
        assert store.quota("demo") == before
        assert store.pools() == [] and not store.inspect(task)["attempts"]


@pytest.mark.parametrize("remaining", [2, 3])
def test_retry_is_reserved_separately_and_cannot_touch_the_reserve(store, remaining):
    with patch("time.time", return_value=100):
        update(store, remaining=remaining)
        task = store.submit(job(retry=True))
        first = store.claim(task, LIMITS, timeout=2)
        assert store.finish(first, Execution(reported_success=True), 1) is (remaining == 3)
        if remaining == 3:
            store.finish(store.claim(task, LIMITS, timeout=2), Execution("proposal"), 2)
        assert store.quota("demo")["charged"] == remaining - 1
        assert store.quota("demo")["available"] == 0
        assert store.inspect(task)["state"] == ("review" if remaining == 3 else "failed")


def test_expiry_between_rejection_and_retry_stops_delivery(store):
    with patch("time.time", return_value=100):
        update(store)
        task = store.submit(job(retry=True))
        assert store.finish(
            store.claim(task, LIMITS, timeout=1), Execution(reported_success=True), 2
        )
    with patch("time.time", return_value=120):
        with pytest.raises(ValueError, match="quota_expired"):
            store.claim(task, LIMITS, timeout=1)
        assert store.inspect(task)["state"] == "failed"
        assert store.inspect(task)["events"][-1]["reason"] == "quota_expired"
        assert len(store.inspect(task)["attempts"]) == 1
        assert store.quota("demo")["charged"] == 1


def test_legacy_fixed_mcp_binding_cannot_skip_gate(store, monkeypatch):
    monkeypatch.setenv("EXAMPLE_KEY", "fixture-secret")
    binding = Binding(
        route="a",
        kind="api",
        pool="demo",
        limits=LIMITS,
        timeout=2,
        model="fake",
        endpoint="https://example.invalid/v1/chat/completions",
        key_env="EXAMPLE_KEY",
        max_tokens=2,
    )
    profile = {
        "version": 1,
        "routes": [
            {
                "id": "a",
                "pool": "demo",
                "kind": "api",
                "enabled": True,
                "priority": 1,
                "capabilities": ["read"],
            }
        ],
    }
    tools = DispatchTools(store, profile, "read", binding)
    task = tools.submit_task("x", "text")["task_id"]
    now = time.time()
    update(store, remaining=None, observed_at=now, valid_until=now + 60)
    with patch("agent_dispatch.worker.run_api", side_effect=AssertionError("unexpected")) as send:
        with pytest.raises(ValueError, match="quota_unknown"):
            asyncio.run(tools.run_task(task))
        send.assert_not_called()
    assert store.inspect(task)["attempts"] == []


def _v1_spec(original):
    spec = asdict(original)
    del spec["context"]
    del spec["acceptance"]
    del spec["vision"]
    del spec["repair_json"]
    return spec


def test_v1_upgrade_preserves_historical_work_and_unknown_claims(tmp_path):
    path = tmp_path / "legacy.db"
    path.touch(mode=0o600)
    original = job()
    spec = _v1_spec(original)
    db = sqlite3.connect(path)
    try:
        db.executescript(_SCHEMA)
        db.execute("INSERT INTO pools VALUES('demo',4,20)")
        db.execute(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at) "
            "VALUES ('old','work',?,'uncertain',80)",
            (json.dumps(spec, sort_keys=True),),
        )
        db.execute(
            "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline) "
            "VALUES ('a','old','demo','failed',80,90),('b','old','demo','uncertain',85,95)"
        )
        db.execute(
            "INSERT INTO events(task_id,state,reason,at) VALUES('old','uncertain','timeout',99)"
        )
        db.commit()
    finally:
        db.close()
    with patch("time.time", return_value=100):
        store = Queue(path)
        assert store.lookup("work") == ("old", original)
        assert store.submit(original) == "old"
        assert store.inspect("old")["attempts"][0]["settled_at"] == 99
        assert update(store, observed_at=98)["charged"] == 2
        assert update(store, observed_at=100)["charged"] == 1
        assert Queue(path).quota("demo")["available"] == 1


def test_cli_quota_unknown_ttl_and_refresh_after_expiration(store, capsys):
    def call(command, *args, code=0):
        assert main(["--db", str(store.path), command, "demo", *args]) == code
        out, err = capsys.readouterr()
        assert not (out if code else err)
        return json.loads(err if code else out)

    def save(remaining, *args, code=0):
        return call(
            "set-quota",
            "--source",
            "operator",
            "--remaining",
            remaining,
            "--reserve",
            "1",
            *args,
            code=code,
        )

    assert not call("quota")["configured"]
    with patch("time.time", return_value=100):
        snapshot = save("unknown", "--ttl", "5")
        assert snapshot == call("quota")
        assert snapshot["reason"] == "quota_unknown" and snapshot["remaining"] is None
        assert snapshot["observed_at"] == 100 and snapshot["valid_until"] == 105
    with patch("time.time", return_value=104):
        # The TTL starts at observation, not at the later time it is registered.
        fresh = save("4", "--observed-at", "102", "--ttl", "4")
        assert fresh["available"] == 3 and fresh["valid_until"] == 106
        assert fresh["source"] == "operator"
    with patch("time.time", return_value=106):
        assert call("quota")["reason"] == "quota_expired"
        assert save("3", "--ttl", "0", code=2) == {"error": "invalid_quota"}
        assert save("4", "--observed-at", "101", "--ttl", "30", code=2) == {"error": "stale_quota"}
        assert call("quota")["reason"] == "quota_expired"
        new = save("5", "--valid-until", "150", "--reset-at", "120")
        assert new["available"] == 4 and new["reason"] is None
        assert call("quota") == new
    with patch("time.time", return_value=120):
        assert call("quota")["reason"] == "quota_reset_due"
    assert not store.pools()


@pytest.mark.parametrize(
    "changes,reason", [({}, "quota_expired"), ({"reset_at": 110}, "quota_reset_due")]
)
def test_an_observed_closed_window_does_not_reopen_on_clock_rollback(store, changes, reason):
    with patch("time.time", return_value=100):
        update(store, **changes)
        task = store.submit(job())
    with patch("time.time", return_value=121):
        assert store.pool_status("demo", LIMITS)["reason"] == reason
    with patch("time.time", return_value=101):
        assert Queue(store.path).quota("demo")["reason"] == reason
        with pytest.raises(ValueError, match=reason):
            store.claim(task, LIMITS, timeout=1)
        if changes:
            with pytest.raises(ValueError, match="stale_quota"):
                update(store, observed_at=101)
    with patch("time.time", return_value=125):
        assert update(store, observed_at=125, valid_until=150)["available"] == 2


def test_preexisting_v1_worker_cannot_bypass_gate_after_upgrade(tmp_path):
    path = tmp_path / "old.db"
    path.touch(mode=0o600)
    insert = (
        "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline) "
        "VALUES (?,?,'demo','running',80,90)"
    )
    db = sqlite3.connect(path)
    try:
        db.executescript(_SCHEMA)
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("INSERT INTO pools VALUES('demo',4,20)")
        db.execute(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at) "
            "VALUES ('old','old',?,'running',80)",
            (json.dumps(_v1_spec(job("old")), sort_keys=True),),
        )
        db.execute(insert, ("started", "old"))
        db.commit()
        store = Queue(path)
        update(store, remaining=0)
        new = store.submit(job("new"))
        with pytest.raises(sqlite3.IntegrityError, match="unsupported_db_version"):
            db.execute(insert, ("attempt", new))
        db.rollback()
        assert not store.inspect(new)["attempts"]
        db.execute("UPDATE attempts SET state='failed' WHERE attempt_id='started'")
        db.commit()
        assert store.inspect("old")["attempts"][0]["settled_at"] > 80
        assert update(store, observed_at=95)["charged"] == 1
    finally:
        db.close()
