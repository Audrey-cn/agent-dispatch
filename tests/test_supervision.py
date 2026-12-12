"""Fault injection at claim and settlement boundaries. No account traffic."""

import json
import sqlite3
from dataclasses import asdict
from unittest.mock import patch

import pytest

from agent_dispatch import quota
from agent_dispatch.execution import Execution
from agent_dispatch.queue import _SCHEMA, Job, Pool, Queue
from agent_dispatch.worker import parse_binding

BUDGET = Pool(3, 20)
API = dict(
    kind="api",
    version=1,
    route="text",
    pool="pool",
    model="sample",
    max_tokens=500,
    endpoint="https://example.invalid/v1/chat/completions",
    key_env="EXAMPLE_ONLY",
    max_parallel=3,
    max_attempts=20,
    timeout=30,
)
WATCH = {"progress_timeout": 10, "reasoning_limit": 5000}


def task(key="first", pool="pool"):
    return Job(key, "sample", "summarize", "text", "api", pool, "a" * 64, retry_on_reject=True)


@pytest.mark.parametrize("reason", ["progress_timeout", "reasoning_limit"])
def test_no_replay_after_stopped_request(tmp_path, reason):
    q = Queue(tmp_path / "db")
    t = q.submit(task())
    info = {"first_byte_ms": 5, "reasoning_chars": 3000, "output_chars": 0}
    result = Execution(error=reason, progress=info)
    assert not q.finish(q.claim(t, BUDGET, timeout=2), result, 1)
    r = q.inspect(t)
    assert r["state"] == "uncertain" and len(r["attempts"]) == 1
    assert r["attempts"][0]["observation"]["progress"] == info
    assert q.pool_status("pool", BUDGET)["held"] == 1
    q.resolve(t, r["attempts"][0]["attempt_id"])
    assert q.pool_status("pool", BUDGET)["held"] == 0


def test_rate_limit_skips_only_matching_pool_without_charging_waiters(tmp_path):
    q = Queue(tmp_path / "db")
    with patch("time.time", return_value=100):
        first, another, waiting = [q.submit(task(k)) for k in ["one", "two", "waiting"]]
        a, b = [q.claim(t, BUDGET, timeout=3) for t in (first, another)]
        q.finish(a, Execution(error="rate_limited", retry_after=45), 1)
        q.finish(b, Execution(error="rate_limited", retry_after=5), 1)
        snapshot = q.pool_status("pool", BUDGET)
        assert snapshot["reason"] == "pool_cooldown" and snapshot["cooldown_until"] == 145
        assert q.pool_status("elsewhere", BUDGET)["reason"] is None
    with patch("time.time", return_value=144):
        with pytest.raises(ValueError, match="pool_cooldown"):
            Queue(q.path).claim(waiting, BUDGET, timeout=5)
        assert q.inspect(waiting)["attempts"] == []
    with patch("time.time", return_value=145):
        assert q.claim(waiting, BUDGET, timeout=5)
        assert q.pool_status("pool", BUDGET)["reserved_total"] == 3


def test_v2_migration_fences_old_workers_preserves_retry_and_spec(tmp_path):
    path = tmp_path / "old"
    path.touch(mode=0o600)
    original = task()
    spec = asdict(original)
    spec.pop("context")
    spec.pop("acceptance", None)
    spec.pop("vision", None)
    del spec["repair_json"]
    db = sqlite3.connect(path)
    try:
        db.executescript(_SCHEMA)
        quota.upgrade_v1(db)
        db.execute(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at) VALUES ('t','first',?,'pending',1)",
            (json.dumps(spec, sort_keys=True),),
        )
        db.commit()
        q = Queue(path)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 5
        assert q.submit(original) == "t"
        with pytest.raises(sqlite3.IntegrityError, match="unsupported_db_version"):
            db.execute(
                "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline,claim_version) "
                "VALUES('a','t','pool','running',1,10,2)"
            )
        db.rollback()
        q.claim("t", BUDGET, timeout=2)
    finally:
        db.close()


def test_supervision_is_explicit_and_pinned(tmp_path):
    old = parse_binding(API, tmp_path)
    watched = parse_binding({**API, "supervision": WATCH}, tmp_path)
    assert old.fingerprint != watched.fingerprint
    assert watched.session_info()["supervision"] == WATCH
    assert (
        parse_binding(
            {**API, "supervision": {**WATCH, "reasoning_limit": 999}}, tmp_path
        ).fingerprint
        != watched.fingerprint
    )


@pytest.mark.parametrize(
    "data",
    [
        False,
        None,
        {},
        dict(WATCH, progress_timeout=0),
        dict(WATCH, progress_timeout=31),
        dict(WATCH, reasoning_limit=True),
        dict(WATCH, reasoning_limit=1_000_001),
        dict(WATCH, reasoning_limit=0),
        dict(WATCH, command="tool"),
    ],
)
def test_bad_supervision_rejected(tmp_path, data):
    with pytest.raises(ValueError, match="invalid_supervision"):
        parse_binding({**API, "supervision": data}, tmp_path)


def test_receipt_summarizes_both_attempts_and_progress_without_copying_output(tmp_path, capsys):
    from agent_dispatch.cli import main
    from agent_dispatch.evidence import report

    q = Queue(tmp_path / "queue")
    t = q.submit(task())
    assert q.finish(q.claim(t, BUDGET, timeout=2), Execution(reported_success=True), 10)
    metrics = {
        "first_byte_ms": 4,
        "first_output_ms": 200,
        "reasoning_chars": 16,
        "output_chars": 6,
        "tool_receipts": 2,
    }
    q.finish(
        q.claim(t, BUDGET, timeout=2),
        Execution("private-output", model="private-reported", progress=metrics, tool_receipt="ok"),
        20,
    )
    assert main(["--db", str(q.path), "receipt", t]) == 0
    raw = capsys.readouterr().out
    assert "private-" not in raw
    record = json.loads(raw)
    assert (
        record["elapsed_ns"] == 30 and record["attempts"] == 2 and record["next_action"] == "review"
    )
    assert record["evidence"][0]["reason"] == "missing_artifact"
    assert record["evidence"][1]["progress"] == metrics
    assert record["evidence"][1]["tool_receipt"] == "ok"
    assert record["total_tokens"] is None
    assert report(q)["groups"][0]["progress"]["first_output_ms"] == {"samples": 1, "mean": 200}


def test_early_stops_are_diagnosable_and_never_touch_starter(tmp_path):
    from agent_dispatch.evidence import report

    q = Queue(tmp_path / "queue")
    t = q.submit(task())
    q.finish(
        q.claim(t, BUDGET, timeout=2),
        Execution(error="reasoning_limit", progress={"reasoning_chars": 199}),
        10,
    )
    diag = report(q)["groups"][0]["diagnostics"][0]
    assert diag["code"] == "reasoning_limit" and "思考" in diag["action"]


def test_init_provider_emits_supervised_group(tmp_path, capsys):
    from agent_dispatch.cli import main
    from agent_dispatch.registry import load_registry

    base = [
        "init-provider",
        "deepseek",
        "--key-env",
        "EXAMPLE_ONLY",
        "--pool",
        "sample-pool",
        "--model",
        "sample-first",
        "--capability",
        "summarize",
        "--progress-timeout",
        "10",
    ]
    assert main(base) == 2
    assert "invalid_supervision" in capsys.readouterr().err
    assert main([*base, "--reasoning-limit", "5000", "--output", str(tmp_path / "new")]) == 0
    binding = load_registry(tmp_path / "new/resources.local.json").resolve("deepseek-01")
    assert binding.session_info()["supervision"] == WATCH


def test_receipt_advises_wait_instead_of_running_blocked_task(tmp_path, capsys):
    from agent_dispatch.cli import main

    q = Queue(tmp_path / "db")
    first, other = q.submit(task("a")), q.submit(task("b"))

    def read():
        assert main(["--db", str(q.path), "receipt", other]) == 0
        return json.loads(capsys.readouterr().out)

    with patch("time.time", return_value=100):
        attempt = q.claim(first, Pool(1, 10), timeout=5)
        assert read()["blocked_by"] == "pool_busy"
        q.finish(attempt, Execution(error="rate_limited", retry_after=30), 5)
        result = read()
        assert result["reason"] == "submitted" and result["attempts"] == 0
        assert result["blocked_by"] == "pool_cooldown" and result["cooldown_until"] == 130
        assert result["next_action"] == "wait"
    with patch("time.time", return_value=130):
        assert read()["next_action"] == "run" and "blocked_by" not in read()
