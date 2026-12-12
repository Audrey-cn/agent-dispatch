"""Synthetic queue activity, including failures which must not turn into savings."""

import json
from dataclasses import replace
from datetime import date, datetime, time

import pytest

from agent_dispatch import acceptance
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue, digest

LIMITS = Pool(12, 64)
SECRET = "private-material"
MODEL = "unlisted-sample-model"
JOB = Job(
    "private-key",
    SECRET,
    "extract",
    "route",
    "api",
    pool="demo",
    binding_hash="a" * 64,
    requested_model=MODEL,
    expected_sha256=digest(SECRET),
)


@pytest.fixture
def q(tmp_path):
    return Queue(tmp_path / "jobs.sqlite3")


@pytest.fixture
def report(q, capsys):
    def read(*args, human=False, error=False):
        status = main(["--db", str(q.path), "savings", *args, *([] if human else ["--json"])])
        out, err = capsys.readouterr()
        assert status == (2 if error else 0), err
        assert all(v not in out + err for v in (SECRET, MODEL, JOB.key, str(q.path)))
        if error:
            assert not out
            return json.loads(err)["error"]
        assert not err
        return out if human else json.loads(out)

    return read


def finish(q, task, amount, body=SECRET, error=None):
    result = Execution(
        body,
        usage={"total_tokens": amount} if amount is not None else None,
        model=MODEL,
        error=error,
        reported_success=error is None,
    )
    return q.finish(q.claim(task, LIMITS, timeout=10), result, 22)


def test_read_only_counts_and_zero_baseline(q, report):
    job = replace(JOB, retry_on_reject=True)
    task = q.submit(job)
    assert finish(q, task, 10, "no")
    finish(q, task, 6)
    assert q.submit(job) == task
    probe = q.submit(replace(JOB, key="test"), decision={"probe": True})
    finish(q, probe, 3)
    local = q.submit(Job("count", SECRET, "count", "local-count", "local"))
    q.finish(q.claim(local, None, timeout=10), Execution("1"), 10)
    review = q.submit(replace(JOB, key="review", expected_sha256=None))
    finish(q, review, 8)
    q.review(review, digest(SECRET), accept=True)
    q.submit(replace(JOB, key="not-started"))
    before = q.path.read_bytes()
    r = report()
    assert r == report("--days", "7")
    assert r["schema"] == "agent-dispatch.savings/v1" and r["comparison"] is None
    assert r["tasks"] == 3 and r["first_pass"] == r["local_verified"] == 1
    assert r["verified"] == 2 and r["manual_approved"] == 1
    assert r["api_verified"] == 1 and r["cli_verified"] == 0
    assert r["probes"] == 1 and r["failed"] == 0
    assert r["recovery"]["repairs"] == r["recovery"]["verified_after_retry"] == 1
    u = r["usage"]
    assert u["attempts"] == 5 and u["total_tokens"] == 27
    assert u["by_outcome"]["failed"]["total_tokens"] == 10
    assert u["by_stage"]["probe"]["total_tokens"] == 3
    assert "节省未知" in report(human=True)
    assert before == q.path.read_bytes()


def test_local_fix_is_not_model_first_pass(q, report):
    contract = acceptance.compile_contract(
        json.dumps(dict(schema=acceptance.SCHEMA, checks=[dict(path=[], equals={"n": 1})])).encode()
    )
    task = q.submit(replace(JOB, expected_sha256=None, acceptance=contract, repair_json=True))
    finish(q, task, 6, '{"n":1,}')
    r = report()
    assert r["tasks"] == r["verified"] == r["recovery"]["json_repairs"] == 1
    assert r["first_pass"] == r["recovery"]["repairs"] == 0
    assert r["usage"]["total_tokens"] == 6 and r["usage"]["attempts"] == 1


def test_executions_over_midnight_do_not_become_first_passes(q, report):
    task = q.submit(replace(JOB, retry_on_reject=True))
    finish(q, task, 11, "wrong")
    finish(q, task, 5)
    cutoff = datetime.combine(date.today(), time.min).timestamp()
    with q._connect(write=True) as db:
        db.execute("UPDATE attempts SET started_at=? WHERE state='failed'", (cutoff - 1,))
        db.execute("UPDATE attempts SET started_at=? WHERE state='accepted'", (cutoff,))
    today = report("--days", "1")
    assert today["usage"]["total_tokens"] == 5 and today["first_pass"] == 0
    assert today["recovery"]["verified_after_retry"] == 1
    assert report("--days", "2")["usage"]["total_tokens"] == 16


def test_stalls_outcomes_and_untrusted_measurements(q, report):
    for error in ["reasoning_limit", "progress_timeout", "rate_limited", "permission_required"]:
        task = q.submit(replace(JOB, key=error))
        finish(q, task, 4, error=error)
    q.claim(q.submit(replace(JOB, key="running")), LIMITS, timeout=4)
    finish(q, q.submit(replace(JOB, key="bad")), True)
    finish(q, q.submit(replace(JOB, key="missing")), None)
    r = report()
    assert r["unsettled"] == 3 and r["verified"] == 2 and r["failed"] == 2
    assert r["recovery"]["reasoning_limits"] == r["recovery"]["progress_timeouts"] == 1
    assert r["recovery"]["permission_required"] == r["recovery"]["rate_limited"] == 1
    assert r["usage"]["known_tokens"] == 16 and r["usage"]["total_tokens"] is None
    assert r["usage"]["invalid_usage"] == 1
    assert "4/7" in report(human=True)
    assert r["comparison"] is None


def test_empty_queue_no_invalid_usage_savings(q, report):
    r = report()
    assert r["tasks"] == r["usage"]["total_tokens"] == 0
    assert r["comparison"] is None
    assert report("--queue", "unused=other", error=True) == "savings_manifest_required"
    for value in ("-1", "0", "3661"):
        assert report("--days", value, error=True) == "invalid_days"


def test_cancelled_retry_and_cli_without_meter(q, report):
    pending = q.submit(replace(JOB, retry_on_reject=True))
    assert finish(q, pending, 9, "wrong")
    assert report()["unsettled"] == 1
    q.cancel(pending)
    task = q.submit(replace(JOB, kind="cli", key="client"))
    finish(q, task, 99)
    row = report()
    assert row["unsettled"] == 0 and row["cancelled"] == 1
    assert row["first_pass"] == row["cli_verified"] == 1
    assert row["usage"]["total_tokens"] is None and row["usage"]["known_tokens"] == 9


def test_days_and_cohort_have_separate_scopes(q, capsys):
    with pytest.raises(SystemExit, match="2"):
        main(["--db", str(q.path), "savings", "--days", "7", "--manifest", "test.json"])
    assert not capsys.readouterr().out


def test_does_not_create_or_migrate(tmp_path, capsys):
    path = tmp_path / "not-created" / "queue"
    assert main(["--db", str(path), "savings"]) == 2
    assert not path.parent.exists()
    assert json.loads(capsys.readouterr().err)["error"] == "queue_not_found"
    q = Queue(path)
    with q._connect(write=True) as db:
        db.execute("PRAGMA user_version=4")
    before = path.read_bytes()
    assert main(["--db", str(path), "savings"]) == 2
    assert json.loads(capsys.readouterr().err)["error"] == "unsupported_db_version"
    assert before == path.read_bytes()
