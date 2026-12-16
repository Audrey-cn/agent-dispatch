import os
from concurrent.futures import ThreadPoolExecutor

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue


def job(key="k", body="a\nb"):
    return Job(key=key, brief=body, capability="count", route="local-count", kind="local")


def external(key):
    return Job(
        key=key,
        brief="try",
        capability="summarize",
        route="mock-cli",
        kind="cli",
        pool="example",
        binding_hash="f" * 64,
    )


def test_duplicate_submission_and_conflict_across_connections(tmp_path):
    db = tmp_path / "queue.db"
    store = Queue(db)
    with ThreadPoolExecutor(6) as workers:
        ids = list(workers.map(lambda _: Queue(db).submit(job()), range(12)))
    assert len(set(ids)) == 1
    assert store.submit(job(key="new")) != ids[0]
    with pytest.raises(ValueError, match="key_conflict"):
        store.submit(job(body="other"))
    if os.name == "posix":
        assert db.stat().st_mode & 0o077 == 0
    assert "brief" not in store.inspect(ids[0])


def test_atomic_pool_and_recovery_fence(tmp_path):
    store = Queue(tmp_path / "db")
    ids = [store.submit(external(str(i))) for i in range(3)]
    limits = Pool(1, 2)

    def try_claim(i):
        try:
            return store.claim(i, limits, timeout=2)
        except ValueError as error:
            assert str(error) == "pool_busy"
            return None

    with ThreadPoolExecutor(3) as workers:
        claims = list(workers.map(try_claim, ids))
    (claimed,) = [c for c in claims if c]
    active = claimed.task_id
    other, last = sorted(set(ids) - {active})
    assert store.recover() == []
    assert store.recover(now=10**12) == [active]
    assert store.inspect(active)["state"] == "uncertain"
    with pytest.raises(ValueError, match="pool_busy"):
        store.claim(other, limits, timeout=2)
    with pytest.raises(ValueError, match="stale_attempt"):
        store.finish(claimed, Execution("late"), 4)
    with pytest.raises(ValueError):
        store.resolve(active, "wrong")
    store.resolve(active, claimed.attempt_id)
    assert store.inspect(active)["state"] == "failed"
    with pytest.raises(ValueError, match="pool_limits_changed"):
        store.claim(other, Pool(3, 4), timeout=1)
    second = store.claim(other, limits, timeout=1)
    store.finish(second, Execution("proposal", reported_success=True), 20)
    assert store.inspect(other)["state"] == "review"
    with pytest.raises(ValueError, match="pool_exhausted"):
        store.claim(last, limits, timeout=1)
    assert store.inspect(last)["attempts"] == []


def test_cancel_before_or_during_work_cannot_be_undone(tmp_path):
    store = Queue(tmp_path / "db")
    task = store.submit(job())
    store.cancel(task)
    store.cancel(task)
    with pytest.raises(ValueError, match="not_pending"):
        store.claim(task, None, timeout=1)
    task = store.submit(job(key="another"))
    claim = store.claim(task, None, timeout=1)
    store.cancel(task)
    assert store.cancelled(claim)
    store.finish(claim, Execution("2"), 10)
    assert store.inspect(task)["state"] == "cancelled"
    assert store.inspect(task, show_artifact=True)["artifact"] is None


@pytest.mark.skipif(os.name != "posix", reason="POSIX permissions")
def test_database_permissions_and_identity(tmp_path):
    import sqlite3

    f = tmp_path / "queue"
    f.touch(mode=0o600)
    f.chmod(0o644)
    with pytest.raises(ValueError, match="unsafe_db_permissions"):
        Queue(f)
    assert f.stat().st_size == 0
    f.chmod(0o600)
    link = tmp_path / "alias"
    link.symlink_to(f)
    with pytest.raises(ValueError, match="invalid_db_path"):
        Queue(link)
    db = sqlite3.connect(f)
    db.execute("CREATE TABLE unrelated(x TEXT)")
    db.close()
    before = f.read_bytes()
    with pytest.raises(ValueError, match="unsupported_db_version"):
        Queue(f)
    assert f.read_bytes() == before


def test_last_budget_taken_between_rejection_and_reclaim(tmp_path):
    from dataclasses import replace

    from agent_dispatch.ledger import task_ledger

    q = Queue(tmp_path / "db")
    a = q.submit(replace(external("a"), retry_on_reject=True))
    b = q.submit(external("b"))
    limits = Pool(1, 2)
    assert q.finish(q.claim(a, limits, timeout=1), Execution(reported_success=True), 12)
    q.claim(b, limits, timeout=1)
    with pytest.raises(ValueError, match="pool_exhausted"):
        q.claim(a, limits, timeout=1)
    snapshot = q.inspect(a)
    assert snapshot["state"] == "failed"
    assert snapshot["events"][-1]["reason"] == "retry_budget_exhausted"
    assert len(task_ledger(snapshot)["attempts"]) == 1
    assert q.pools()[0]["reserved_total"] == 2


def test_api_cancellation_without_upstream_receipt_keeps_uncertain_slot(tmp_path):
    store = Queue(tmp_path / "db")
    limits = Pool(1, 5)
    task = store.submit(Job("fixture", "try", "summarize", "fixture", "api", "pool", "d" * 64))
    claim = store.claim(task, limits, timeout=2)
    store.cancel(task)
    assert not store.finish(claim, Execution(error="cancelled"), 1)
    record = store.inspect(task)
    assert record["state"] == "uncertain"
    assert record["attempts"][0]["observation"]["http_status"] is None
    pool = store.pool_status("pool", limits)
    assert pool["held"] == 1 and pool["reason"] == "pool_busy"


def test_operator_limit_supersedes_grants_not_usage(tmp_path):
    from dataclasses import replace

    from agent_dispatch.queue import digest, update_pool_limits

    q = Queue(tmp_path / "db")
    for key in ("a", "b"):
        task = q.submit(external(key))
        q.finish(q.claim(task, Pool(1, 2), timeout=1), Execution("ok"), 1)
    q.extend_pool("example", 2, expected=2, execute=True)
    with q.write() as db:
        update_pool_limits(db, "example", 1, 2, False)
    assert q.pools()[0]["max_attempts"] == 4
    task = q.submit(replace(external("c"), expected_sha256=digest("right"), retry_on_reject=True))
    with q.write() as db:
        update_pool_limits(db, "example", 1, 1, True)
    assert q.pool_status("example", Pool(1, 1))["reason"] == "pool_exhausted"
    with pytest.raises(ValueError, match="pool_exhausted"):
        q.claim(task, Pool(1, 1), timeout=1)
    assert q.pools()[0]["reserved_total"] == 2
    with q.write() as db:
        update_pool_limits(db, "example", 1, 10, True)
        row = db.execute("SELECT * FROM pool_extension_history").fetchone()
        assert (row["previous_limit"], row["new_limit"], row["replacement_limit"]) == (2, 4, 1)
    assert q.pools()[0]["max_attempts"] == 10
    claim = q.claim(task, Pool(1, 10), timeout=1)
    with q.write() as db:
        update_pool_limits(db, "example", 1, 3, True)
    assert not q.finish(claim, Execution("wrong"), 1)
    assert q.inspect(task)["state"] == "failed"
    assert q.inspect(task)["events"][-1]["reason"] == "digest_mismatch"
    assert q.pools()[0]["reserved_total"] == 3


def test_read_connection_is_read_only_and_schema_features_are_centralized(tmp_path):
    import sqlite3

    from agent_dispatch.queue import schema_features

    q = Queue(tmp_path / "db")
    with q.read() as db:
        features = schema_features(db)
        assert features.supported and features.has_decision and features.is_current
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            db.execute("INSERT INTO pools VALUES ('example', 1, 1)")
    with q.write() as db:
        db.execute("INSERT INTO pools VALUES ('example', 1, 1)")
