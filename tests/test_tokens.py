"""Token rollups count attempts once, without looking up accounts or reading artifacts."""

import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing
from datetime import date, datetime, time, timedelta

import pytest

from agent_dispatch.cli import main
from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest
from agent_dispatch.receipt import receipt

LIMITS = Pool(8, 2000)
SECRET = "private-text-never-echo"


def submit(q, key, *, kind="api", retry=False, decision=None, model="example-v1"):
    if kind == "local":
        return q.submit(Job(key, SECRET, "count", "local-count", "local"))
    return q.submit(
        Job(
            key,
            SECRET,
            "extract",
            "route",
            kind,
            pool="demo",
            binding_hash="a" * 64,
            expected_sha256=digest(SECRET),
            requested_model=model,
            retry_on_reject=retry,
        ),
        decision=decision,
    )


def finish(q, task, usage, *, ok=True, kind="api", model="example-v1"):
    claim = q.claim(task, None if kind == "local" else LIMITS, timeout=30)
    value = "1" if kind == "local" else SECRET if ok else "wrong"
    return q.finish(claim, Execution(value, model=model, usage=usage), 50)


@pytest.fixture
def q(tmp_path):
    return Queue(tmp_path / "queue")


@pytest.fixture
def tokens(q, capsys):
    def call(*args, text=False, error=False):
        code = main(["--db", str(q.path), "tokens", *args, *([] if text else ["--json"])])
        out, err = capsys.readouterr()
        assert code == (2 if error else 0), err
        assert SECRET not in out + err
        return json.loads(err)["error"] if error else out.strip() if text else json.loads(out)

    return call


def test_counts_attempts_once_across_replay_probes_and_local_tasks(q, tokens):
    task = submit(q, "retry", retry=True)
    assert finish(
        q,
        task,
        dict(
            total_tokens=30,
            prompt_tokens=10,
            cached_tokens=5,
            completion_tokens=20,
            reasoning_tokens=14,
        ),
        ok=False,
    )
    finish(q, task, {"total_tokens": 20})
    finish(q, submit(q, "probe", decision={"probe": True}), {"total_tokens": 3})
    finish(q, submit(q, "local", kind="local"), None, kind="local", model=None)
    submit(q, "pending")
    before = q.path.read_bytes()
    result = tokens()
    assert result == tokens()
    assert q.path.read_bytes() == before
    assert result["scope"] == "queue"
    assert result["attempts"] == 4 and result["external_attempts"] == 3
    assert result["total_tokens"] == result["known_tokens"] == 53
    assert result["metered_attempts"] == 3
    assert result["by_stage"]["probe"]["total_tokens"] == 3
    assert result["by_outcome"]["failed"]["total_tokens"] == 30
    assert result["by_stage"]["repair"]["total_tokens"] == 20
    assert result["known"]["reasoning_tokens"] == 14
    assert result["coverage"]["prompt_tokens"] == 1
    assert result["combined_tokens"] is None
    assert result["by_model"][0]["requested_model"] == "example-v1"
    assert "example-v1" not in tokens(text=True)
    assert "example-v1" in tokens("--by-model", text=True)
    selected = tokens("--task", task, "--host-tokens", "8")
    assert selected["total_tokens"] == 50 and selected["combined_tokens"] == 58
    assert selected["declared_host_tokens"] == 8 and tokens()["declared_host_tokens"] is None
    assert selected["token_summary"] == tokens("--task", task, "--host-tokens", "8", text=True)
    assert "50" in receipt(q.inspect(task))["token_summary"]


@pytest.mark.parametrize(
    "bad",
    [
        {"total_tokens": True},
        {"total_tokens": -1},
        {"total_tokens": 2**63},
        {"total_tokens": 1, "cached_tokens": 2},
        {"total_tokens": 2, "reasoning_tokens": 3},
        {"total_tokens": 5, "prompt_tokens": 3, "completion_tokens": 3},
        {"total_tokens": 50, "completion_tokens": 3, "reasoning_tokens": 4},
    ],
)
def test_invalid_counters_do_not_leak_into_reports(q, tokens, bad):
    t = submit(q, "bad")
    finish(q, t, bad)
    assert receipt(q.inspect(t))["total_tokens"] is None
    assert report(q)["groups"][0]["usage"]["total_tokens"] is None
    result = tokens()
    assert result["total_tokens"] is result["known_tokens"] is None
    assert result["invalid_usage"] == 1 and result["metered_attempts"] == 0
    assert "未知" in result["token_summary"]


def test_cli_unmetered_incomplete_and_mismatched_model(q, tokens):
    finish(q, submit(q, "cli", kind="cli"), {"total_tokens": 100}, kind="cli")
    finish(q, submit(q, "missing"), {"prompt_tokens": 3, "completion_tokens": 2})
    t = submit(q, "mismatch", model="https://example.invalid/" + SECRET)
    finish(q, t, {"total_tokens": 17}, model=SECRET)
    q.claim(submit(q, "busy"), LIMITS, timeout=30)
    result = tokens("--host-tokens", "9")
    assert result["total_tokens"] is result["combined_tokens"] is None
    assert result["known_tokens"] == 17 and result["metered_attempts"] == 1
    assert result["by_outcome"]["unsettled"]["attempts"] == 2
    assert result["external_attempts"] == 4
    assert "17" in result["token_summary"] and "1/4" in result["token_summary"]
    assert "未知" in result["token_summary"]
    assert "https" not in tokens("--by-model", text=True)
    assert tokens("--task", t)["by_model"][0]["unverified_models"] == 1


def test_window_is_calendar_based_and_second_attempt_remains_repair(q, tokens):
    task = submit(q, "retry", retry=True)
    finish(q, task, {"total_tokens": 9}, ok=False)
    finish(q, task, {"total_tokens": 0})
    midnight = datetime.combine(date.today(), time.min).timestamp()
    with q._connect(write=True) as db:
        db.execute("UPDATE attempts SET started_at=? WHERE state='failed'", (midnight - 1,))
        db.execute("UPDATE attempts SET started_at=? WHERE state='accepted'", (midnight,))
    one = tokens("--today")
    assert one == tokens("--days", "1")
    assert one["attempts"] == 1 and one["total_tokens"] == 0
    assert one["by_stage"]["repair"]["metered_attempts"] == 1
    assert tokens("--days", "2")["total_tokens"] == 9
    next_day = datetime.combine(date.today() + timedelta(days=1), time.min).timestamp()
    with q._connect(write=True) as db:
        db.execute("UPDATE attempts SET started_at=?", (next_day,))
    assert tokens("--today")["attempts"] == 0


def test_empty_unknown_and_unmetered_distinct(q, tokens):
    assert tokens()["attempts"] == tokens()["total_tokens"] == 0
    task = submit(q, "not-started")
    assert "暂无" in tokens("--task", task, text=True)
    finish(q, task, None)
    assert tokens()["known_tokens"] is None
    for scope in ("task", "batch", "cascade"):
        assert tokens("--" + scope, "never", error=True) == "unknown_" + scope
    assert tokens("--days", "0", error=True) == "invalid_days"
    assert tokens("--host-tokens", "-1", error=True) == "invalid_host_tokens"


def test_no_provision_or_upgrade(tmp_path, capsys):
    for path in [tmp_path / "missing" / "db", tmp_path / "zero"]:
        if path.name == "zero":
            path.touch(mode=0o600)
        assert main(["--db", str(path), "tokens"]) == 2
        assert not path.parent.exists() or path.read_bytes() == b""
    capsys.readouterr()
    db = tmp_path / "old"
    db.touch(mode=0o600)
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.executescript("""
        PRAGMA application_id=1094995012;
        PRAGMA user_version=1;
        CREATE TABLE jobs(task_id TEXT, spec TEXT);
        CREATE TABLE attempts(task_id TEXT, state TEXT, observation TEXT, pool TEXT, started_at REAL);
        INSERT INTO jobs VALUES ('t','{"kind":"api"}');
        INSERT INTO attempts VALUES ('t','failed','{"usage":{"total_tokens":4}}','demo',1);
        """)
    before = db.read_bytes()
    assert main(["--db", str(db), "tokens", "--json"]) == 0
    assert json.loads(capsys.readouterr().out)["total_tokens"] == 4
    assert before == db.read_bytes()


def test_not_truncated_by_profile_limit_or_signed_sql_integer(q, tokens):
    # Bulk insert synthetic receipts to exceed even the largest quality-profile window.
    t = submit(q, "first")
    finish(q, t, {"total_tokens": 2**62})
    with q._connect(write=True) as db:
        db.executemany(
            "INSERT INTO jobs(task_id,submit_key,spec,state,created_at) "
            "SELECT ?,?,spec,state,created_at FROM jobs WHERE task_id=?",
            ((str(i), str(i), t) for i in range(1000)),
        )
        db.execute(
            "INSERT INTO attempts(attempt_id,task_id,pool,state,started_at,deadline,observation,claim_version) "
            "SELECT j.task_id,j.task_id,a.pool,a.state,a.started_at,a.deadline,a.observation,5 "
            "FROM jobs j JOIN attempts a ON a.task_id=? WHERE j.task_id<>?",
            (t, t),
        )
    result = tokens()
    assert result["metered_attempts"] == result["attempts"] == 1001
    assert result["total_tokens"] == 1001 * 2**62


def test_keep_cancelled_and_uncertain_attempts_without_assuming_outcome(q, tokens):
    t = submit(q, "timeout")
    q.finish(
        q.claim(t, LIMITS, timeout=5), Execution(error="timeout", usage={"total_tokens": 6}), 800
    )
    b = submit(q, "cancel")
    claim = q.claim(b, LIMITS, timeout=5)
    q.cancel(b)
    q.finish(claim, Execution("result", usage={"total_tokens": 9}), 900)
    result = tokens()
    assert result["total_tokens"] == 15
    assert result["by_outcome"]["unsettled"]["total_tokens"] == 6
    assert result["by_outcome"]["cancelled"]["total_tokens"] == 9
    assert "failed" not in result["by_outcome"]
    q.resolve(t, q.inspect(t)["attempts"][0]["attempt_id"])
    result = tokens()
    assert result["attempts"] == 2 and result["total_tokens"] == 15
    assert result["by_outcome"]["failed"]["total_tokens"] == 6


def test_read_only_report_when_project_configuration_is_missing(q, tokens):
    finish(q, submit(q, "sample"), {"total_tokens": 13})
    assert tokens("--days", "7", text=True).count("13 Token") == 1
    assert tokens("--task", "../injected", error=True) == "unknown_task"
    assert tokens("--days", "3661", error=True) == "invalid_days"


def test_command_line_pipe_is_utf8_even_on_ascii_host(q):
    task = submit(q, "ascii")
    finish(q, task, {"total_tokens": 17})
    for args in [["tokens"], ["receipt", task]]:
        result = subprocess.run(
            [sys.executable, "-m", "agent_dispatch", "--db", str(q.path), *args],
            env=dict(os.environ, PYTHONIOENCODING="ascii"),
            capture_output=True,
            check=True,
            timeout=10,
        )
        assert "执行器 17 Token" in result.stdout.decode("utf-8")
