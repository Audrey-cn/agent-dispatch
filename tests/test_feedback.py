"""Only synthetic queue rows and explicitly selected, synthetic usage totals."""

import json
import os
import sqlite3
from contextlib import closing

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.feedback import FeedbackQueue, feedback_preview
from agent_dispatch.queue import _SCHEMA, Job, Pool, Queue, digest

POSIX = pytest.mark.skipif(os.name != "posix", reason="FIFO and symlink fixtures")
SECRET = "private-do-not-include"
DAY = "2026-02-14"


def _finish(queue, index, outcome):
    task = queue.submit(
        Job(
            key=f"item-{index}",
            brief=SECRET,
            capability=SECRET,
            route=f"{SECRET}-{index % 3}",
            pool=SECRET,
            binding_hash="a" * 64,
            kind="api",
            requested_model=SECRET,
            expected_sha256=digest(SECRET),
            retry_on_reject=outcome == "retry",
        )
    )
    limits = Pool(40, 1000)
    claim = queue.claim(task, limits, timeout=5)
    if outcome == "retry":
        assert queue.finish(claim, Execution(reported_success=True), 1)
        claim = queue.claim(task, limits, timeout=5)
    observed = {
        "failed": Execution(error="rate_limited"),
        "uncertain": Execution(error="timeout"),
    }.get(outcome, Execution(SECRET, model=SECRET, usage={"total_tokens": 1987987}))
    queue.finish(claim, observed, 242342)


def test_dispatch_is_one_read_only_group_across_routes_and_counts_rework_per_job(tmp_path):
    path = tmp_path / "jobs #1.db"
    queue = Queue(path)
    for i in range(19):
        _finish(queue, i, ("retry", "failed", "uncertain", "accepted")[i % 4])
    assert feedback_preview(queue=queue)["groups"] == {}
    _finish(queue, 19, "accepted")
    before = path.read_bytes()
    preview = feedback_preview(queue=queue)
    assert preview == {
        "schema": "agent-dispatch.feedback/v1",
        "source": "dispatch",
        "local_only": True,
        "groups": {
            "attempted_jobs": {
                "sample_band": "20-49",
                "rates": {
                    "first_pass": "20-39%",
                    "failed": "20-39%",
                    "retries": "20-39%",
                    "uncertain": "20-39%",
                },
            }
        },
    }
    assert preview == feedback_preview(queue=FeedbackQueue(path))
    assert path.read_bytes() == before and list(tmp_path.iterdir()) == [path]


def test_dispatch_only_uses_last_200_attempted_tasks(tmp_path):
    queue = Queue(tmp_path / "jobs")
    for i in range(205):
        _finish(queue, i, "failed" if i < 5 else "accepted")
    group = feedback_preview(queue=queue)["groups"]["attempted_jobs"]
    assert group["sample_band"] == "100-499"
    assert set(group["rates"].values()) == {"suppressed"}


def test_no_implicit_source_or_new_queue(tmp_path):
    absent = tmp_path / "absent" / "queue.db"
    queue = FeedbackQueue(absent)
    with pytest.raises(ValueError, match="choose_one_feedback_source"):
        feedback_preview()
    with pytest.raises(ValueError, match="choose_one_feedback_source"):
        feedback_preview(queue=queue, mirage=absent)
    with pytest.raises(ValueError, match="invalid_feedback_queue"):
        feedback_preview(queue=queue)
    with pytest.raises(ValueError, match="read_only_queue"):
        queue.cancel("example")
    assert not list(tmp_path.iterdir())


def test_read_old_schema_without_migration(tmp_path):
    path = tmp_path / "queue.db"
    path.touch(mode=0o600)
    with closing(sqlite3.connect(path)) as db:
        db.executescript(_SCHEMA)
    original = path.read_bytes()
    assert feedback_preview(queue=FeedbackQueue(path))["groups"] == {}
    assert path.read_bytes() == original


def test_reject_network_drive_before_lookup(tmp_path):
    class Share(type(tmp_path)):
        @property
        def drive(self):
            return r"\\example.invalid\share"

        def lstat(self):
            pytest.fail("network path lookup")

    with pytest.raises(ValueError, match="^invalid_db_path$"):
        FeedbackQueue(Share(tmp_path)).pools()


@pytest.mark.parametrize("kind", ["unrelated", "wal", "directory", "permissions"])
def test_no_sidecars_or_user_data_on_unsupported_database(tmp_path, kind):
    path = tmp_path / "db"
    queue = Queue(path)
    if kind == "permissions":
        if os.name != "posix":
            pytest.skip("POSIX file modes")
        path.chmod(0o644)
    elif kind == "directory":
        path = tmp_path
    else:
        with closing(sqlite3.connect(path)) as db:
            db.execute("PRAGMA journal_mode=WAL" if kind == "wal" else "PRAGMA application_id=0")
    before = list(tmp_path.iterdir())
    with pytest.raises(ValueError, match="invalid_feedback_queue"):
        feedback_preview(queue=FeedbackQueue(path))
    assert before == list(tmp_path.iterdir()) and queue.path.exists()


def _day(requests, errors=0, day=DAY, **outcomes):
    return {
        "date": day,
        "requests": requests,
        "success": requests - errors,
        "errors": errors,
        "models": {SECRET: {"requests": 100000}, "__proto__": {"outcomes": {"answer": 1000}}},
        "fixes": {SECRET: 12345678},
        "failovers": 9999999,
        "promptTokens": 12345678,
        "completionTokens": 100,
        "totalTokens": 12345778,
        "totalLatencyMs": 183737,
        **({"outcomes": outcomes} if outcomes else {}),
    }


def _mirage(tmp_path, *days):
    path = tmp_path / f"{SECRET}.json"
    payload = {"version": 1, "days": {row["date"]: row for row in days}}
    path.write_text(json.dumps(payload))
    before = path.read_bytes()
    result = feedback_preview(mirage=path)
    assert path.read_bytes() == before and list(tmp_path.iterdir()) == [path]
    return result


def test_mirage_distinct_denominators_skip_legacy_outcomes_and_never_expose_identifiers(tmp_path):
    # The first day includes 10 requests made before outcome recording began.
    stats = _day(
        50,
        10,
        answer=20,
        failed=10,
        unconfirmed=10,
        resultRequests=30,
        receipts=120,
        rateLimited=16,
        cooldownSkipped=1,
        rescueAttempts=20,
        rescueAnswers=14,
        rescueFailed=6,
        rescueSlow=10,
    )
    assert _mirage(tmp_path, stats, _day(110, 0, "2026-02-13")) == {
        "schema": "agent-dispatch.feedback/v1",
        "source": "mirage",
        "local_only": True,
        "groups": {
            "gateway_requests": {"sample_band": "100-499", "rates": {"http_errors": "0-19%"}},
            "observed_outcomes": {
                "sample_band": "20-49",
                "rates": {
                    "rate_limited": "40-59%",
                    "cooldown_skipped": "suppressed",
                    "tool_result_requests": "60-79%",
                    "unconfirmed": "20-39%",
                    "rescue_attempts": "40-59%",
                },
            },
            "rescue_attempts": {
                "sample_band": "20-49",
                "rates": {"rescue_slow": "40-59%", "rescue_failed": "20-39%"},
            },
        },
    }


@pytest.mark.parametrize("count", [0, 1, 4, 16, 19, 20])
def test_suppress_small_numerators_and_complements_indistinguishably(tmp_path, count):
    assert _mirage(tmp_path, _day(19, 5))["groups"] == {}
    result = _mirage(tmp_path, _day(20, count, answer=19))
    assert result["groups"] == {
        "gateway_requests": {"sample_band": "20-49", "rates": {"http_errors": "suppressed"}}
    }


@pytest.mark.parametrize("n,band", [(50, "50-99"), (100, "100-499"), (500, "500+")])
def test_small_rescue_subset_never_reveals_a_rate(tmp_path, n, band):
    result = _mirage(tmp_path, _day(n, answer=n, rescueAttempts=19, rescueAnswers=19))
    assert "rescue_attempts" not in result["groups"]
    assert result["groups"]["observed_outcomes"]["sample_band"] == band


@pytest.mark.parametrize(
    "data",
    [
        {"version": True, "days": {}},
        {"version": 2, "days": {}},
        {"version": 1, "days": [], "unknown": SECRET},
        {"version": 1, "days": {str(i): {} for i in range(401)}},
        {"version": 1, "days": {"2026-02-31": _day(20)}},
        {"version": 1, "days": {DAY: {"requests": 20, "success": 20, "errors": 0}}},
        {"version": 1, "days": {DAY: {**_day(20), "errors": True}}},
        {"version": 1, "days": {DAY: {**_day(20), "errors": 1}}},
        {"version": 1, "days": {DAY: {**_day(20), "outcomes": []}}},
        {"version": 1, "days": {DAY: _day(20, answer=21)}},
        {"version": 1, "days": {DAY: _day(20, answer=20, rateLimited=-1)}},
        {"version": 1, "days": {DAY: _day(20, answer=20, rateLimited=21)}},
        {"version": 1, "days": {DAY: _day(20, answer=20, rescueSlow=1)}},
        {"version": 1, "days": {DAY: _day(20, answer=20, rescueFailed=1)}},
        b'{"version":1,"version":1,"days":{}}',
        b'{"version":1,"days":NaN}',
        b"\xff",
        b"[" * 10000,
        b" " * (1024 * 1024 + 1),
    ],
)
def test_invalid_or_oversize_input_is_rejected_without_echo(tmp_path, data):
    path = tmp_path / SECRET
    path.write_bytes(data if isinstance(data, bytes) else json.dumps(data).encode())
    with pytest.raises(ValueError, match="^invalid_mirage_stats$"):
        feedback_preview(mirage=path)


@POSIX
def test_refuse_special_files_and_aliases(tmp_path):
    data = tmp_path / "summary"
    data.write_text('{"version":1,"days":{}}')
    link = tmp_path / "alias"
    link.symlink_to(data)
    fifo = tmp_path / "pipe"
    os.mkfifo(fifo)
    for invalid in (tmp_path, fifo, link, tmp_path / "missing"):
        with pytest.raises(ValueError, match="invalid_mirage_stats"):
            feedback_preview(mirage=invalid)
