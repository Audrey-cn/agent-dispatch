"""Probes are opt-in and synthetic; this suite never contacts any provider."""

import argparse
import json
import re
import sqlite3
import threading
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.feedback import FeedbackQueue
from agent_dispatch.probe import add_probe_commands, probe_command
from agent_dispatch.queue import _SCHEMA, Job, Pool, Queue, digest
from agent_dispatch.registry import register

TOKEN = "sample-synthetic-bearer"
MODEL = "fixture-model"
URL = "https://api.deepseek.com/chat/completions"


def answer(question):
    a, b = re.search(r"(\d+) \+ (\d+)", question).groups()
    return str(int(a) + int(b))


@pytest.fixture
def lab(tmp_path, monkeypatch):
    db = tmp_path / "queue"
    reg = tmp_path / "routes.json"
    monkeypatch.setenv("EXAMPLE_KEY", TOKEN)

    def api(*args, **kwargs):
        raise AssertionError("unexpected HTTP")

    monkeypatch.setattr("agent_dispatch.worker.run_api", api)

    def make(url=URL, *, model=MODEL, parallel=2, attempts=10, capabilities=None, enabled=True):
        b = tmp_path / "model.json"
        b.write_text(
            json.dumps(
                dict(
                    version=1,
                    kind="api",
                    model=model,
                    endpoint=url,
                    route="sample",
                    pool="shared",
                    key_env="EXAMPLE_KEY",
                    timeout=120,
                    max_tokens=8192,
                    max_parallel=parallel,
                    max_attempts=attempts,
                )
            )
        )
        p = tmp_path / "profile.json"
        p.write_text(
            json.dumps(
                dict(
                    version=1,
                    routes=[
                        dict(
                            id="sample",
                            kind="api",
                            capabilities=capabilities or ["extract"],
                            pool="shared",
                            priority=0,
                            enabled=enabled,
                        )
                    ],
                )
            )
        )
        register(p, [b], reg)

    parser = argparse.ArgumentParser()
    add_probe_commands(parser.add_subparsers(dest="command"))

    def call(*args):
        opts = parser.parse_args(["probe", str(reg), "--route", "sample", *args])
        opts.db = db
        result, ok = probe_command(opts)
        assert TOKEN not in repr(result) and str(tmp_path) not in repr(result)
        return result, ok

    return db, make, call


@pytest.mark.parametrize(
    "url,model,allowed",
    [
        (URL, MODEL, True),
        ("https://token-plan-cn.xiaomimimo.com/v1/chat/completions", MODEL, True),
        ("https://openrouter.ai/api/v1/chat/completions", "sample/sample:free", True),
        ("https://openrouter.ai/api/v1/chat/completions", "sample/sample", False),
        ("https://openrouter.ai/api/v1/chat/completions", "sample/sample:other:free", False),
        ("https://openrouter.ai.invalid/api/v1/chat/completions", "sample/sample:free", False),
        ("https://example.invalid/api/v1/chat/completions", "sample/sample:free", False),
        ("https://opencode.ai/zen/v1/chat/completions", "fixture-free", False),
        ("https://agnes.example.invalid/v1/chat/completions", MODEL, False),
    ],
)
def test_preview_never_requests_or_creates_queue(lab, url, model, allowed):
    db, make, call = lab
    make(url, model=model)
    plan, ok = call("--parallel", "2")
    assert ok is allowed and plan["preview"] is True and not db.exists()
    assert plan["max_requests"] == (3 if allowed else 0)
    assert plan["pool"] == "shared" and plan["requested_model"] == model
    if not allowed:
        denied, ok = call("--execute")
        assert not ok and not denied["samples"] and not db.exists()


def test_real_loopback_single_then_pair_share_budget_and_never_pollute_evidence(lab, monkeypatch):
    from agent_dispatch.http_api import run_api

    monkeypatch.setattr("agent_dispatch.worker.run_api", run_api)
    db, make, call = lab
    barrier = threading.Barrier(2, timeout=4)
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            question = request["messages"][0]["content"]
            calls.append(request)
            if len(calls) > 1:
                barrier.wait()
            payload = json.dumps(
                dict(
                    model=MODEL,
                    choices=[dict(finish_reason="stop", message=dict(content=answer(question)))],
                    usage=dict(total_tokens=22),
                )
            ).encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    q = Queue(db)
    prev = q.submit(
        Job(
            "normal",
            "work",
            "extract",
            "sample",
            "api",
            "shared",
            "a" * 64,
            expected_sha256=digest("done"),
        )
    )
    q.finish(q.claim(prev, Pool(2, 10), timeout=2), Execution("done"), 1)
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        make(f"http://127.0.0.1:{server.server_port}/v1/chat/completions")
        thread = threading.Thread(target=server.serve_forever, args=(0.025,), daemon=True)
        thread.start()
        try:
            out, ok = call("--execute", "--parallel", "2")
        finally:
            server.shutdown()
            thread.join(timeout=2)
    assert ok and len(calls) == out["attempts"] == 3 and out["total_tokens"] == 66
    assert out["observed_parallel"] == 2 and out["account_parallel_limit"] is None
    assert all(r["max_tokens"] <= 128 and r["model"] == MODEL for r in calls)
    assert len({r["messages"][0]["content"] for r in calls}) == 3
    assert q.pools()[0]["reserved_total"] == 4 and q.pools()[0]["held"] == 0
    for row in out["samples"]:
        snap = q.inspect(row["task_id"])
        assert (
            snap["decision"]["probe"]
            and not snap["retry_on_reject"]
            and snap["state"] == "accepted"
        )
    assert (
        report(q)["tasks"] == report(q, limit=1)["tasks"] == report(FeedbackQueue(db))["tasks"] == 1
    )
    assert report(q)["attempts"] == 1


@pytest.mark.parametrize(
    "failure,code",
    [
        (Execution(error="rate_limited", retry_after=60), "rate_limited"),
        (Execution(error="auth_error"), "auth_error"),
        (Execution(error="reasoning_limit"), "reasoning_limit"),
        (Execution("private-reply"), "check_failed"),
        (Execution(error="network_error"), "network_error"),
    ],
)
def test_failure_keeps_unknown_cost_and_blocks_extra_calls(lab, monkeypatch, failure, code):
    db, make, call = lab
    make()
    monkeypatch.setattr("agent_dispatch.worker.run_api", lambda *a, **k: failure)
    out, ok = call("--execute", "--parallel", "2")
    assert not ok and out["reason"] == code and out["attempts"] == 1
    assert "private-reply" not in repr(out)
    assert out["total_tokens"] is None and not report(Queue(db))["tasks"]
    if code == "rate_limited":
        paused, ok = call("--execute")
        assert not ok and paused["reason"] == "pool_cooldown" and paused["attempts"] == 0


def test_model_mismatch_stops_pair_does_not_echo(lab, monkeypatch):
    db, make, call = lab
    make()
    monkeypatch.setattr(
        "agent_dispatch.worker.run_api",
        lambda *a, **k: Execution(answer(a[3]), model="private-reported"),
    )
    out, ok = call("--execute", "--parallel", "2")
    assert not ok and out["reason"] == "model_mismatch" and out["attempts"] == 1
    assert "private-reported" not in repr(out)


@pytest.mark.parametrize("attempts,parallel", [(10, 1), (2, 2)])
def test_limits_cannot_be_exceeded_by_pair(lab, monkeypatch, attempts, parallel):
    db, make, call = lab
    make(attempts=attempts, parallel=parallel)
    monkeypatch.setattr(
        "agent_dispatch.worker.run_api", lambda *a, **k: Execution(answer(a[3]), model=MODEL)
    )
    out, ok = call("--execute", "--parallel", "2")
    assert not ok and out["attempts"] <= 1 and out["observed_parallel"] != 2


def test_missing_credential_or_invalid_route_does_not_start(lab, monkeypatch):
    db, make, call = lab
    make()
    monkeypatch.delenv("EXAMPLE_KEY")
    out, ok = call("--execute")
    assert not ok and out["reason"] == "missing_credential" and out["attempts"] == 0


def test_vision_only_route_rejected(lab):
    db, make, call = lab
    make(capabilities=["vision"])
    with pytest.raises(ValueError, match="probe_text_api_required"):
        call("--execute")
    assert not db.exists()


def test_old_feedback_queue_without_decision_column_still_reads(tmp_path):
    db = tmp_path / "v1"
    db.touch(mode=0o600)
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.executescript(_SCHEMA)
    assert report(FeedbackQueue(db))["tasks"] == 0


def test_cli_preview_and_restricted_dynamic_claim(lab, monkeypatch, capsys):
    import time

    from agent_dispatch.cli import main

    db, make, call = lab
    make()
    assert (
        main(["--db", str(db), "probe", str(db.parent / "routes.json"), "--route", "sample"]) == 0
    )
    assert json.loads(capsys.readouterr().out)["max_requests"] == 1 and not db.exists()
    q = Queue(db)
    now = time.time()
    q.set_quota(
        "shared",
        remaining=2,
        reserve=0,
        source="manual",
        observed_at=now - 1,
        valid_until=now + 120,
    )
    monkeypatch.setattr(
        "agent_dispatch.worker.run_api", lambda *a, **k: Execution(answer(a[3]), model=MODEL)
    )
    out, ok = call("--execute", "--parallel", "2")
    assert not ok and out["attempts"] == 1 and out["reason"] == "quota_reserve"
    assert out["elapsed_ns"] > 0 and q.quota("shared")["available"] == 1


def test_lost_claim_confirmation_preserves_uncertain_sample(lab, monkeypatch):
    db, make, call = lab
    make()

    def lost(*a, **k):
        Queue(db).recover(now=10**12)
        return Execution(answer(a[3]), model=MODEL)

    monkeypatch.setattr("agent_dispatch.worker.run_api", lost)
    result, ok = call("--execute", "--parallel", "2")
    assert not ok and result["reason"] == "receipt_lost" and result["attempts"] == 1
    assert result["samples"][0]["next_action"] == "reconcile"
    assert Queue(db).pools()[0]["held"] == 1


def test_registry_change_stops_second_round(lab, monkeypatch):
    db, make, call = lab
    make()

    def changed(*a, **k):
        path = db.parent / "routes.json"
        data = json.loads(path.read_text())
        data["profile"]["routes"][0]["enabled"] = False
        path.write_text(json.dumps(data))
        return Execution(answer(a[3]), model=MODEL)

    monkeypatch.setattr("agent_dispatch.worker.run_api", changed)
    out, ok = call("--execute", "--parallel", "2")
    assert not ok and out["attempts"] == 1 and out["reason"] == "registry_changed"
    assert Queue(db).pools()[0]["reserved_total"] == 1


def test_supervised_variant_cannot_expand_limits(lab, monkeypatch):
    from agent_dispatch.probe import _narrow
    from agent_dispatch.worker import parse_binding

    db, make, call = lab
    make()
    data = json.loads((db.parent / "model.json").read_text())
    data["supervision"] = {"progress_timeout": 95, "reasoning_limit": 100}
    binding = _narrow(parse_binding(data, db.parent))
    assert (
        binding.timeout == binding.supervision.progress_timeout == 30 and binding.max_tokens == 128
    )
    data.update(max_tokens=48, timeout=4, supervision={"progress_timeout": 1, "reasoning_limit": 7})
    smaller = parse_binding(data, db.parent)
    assert _narrow(smaller) == smaller


def test_previous_journal_v2_excludes_nothing_without_probe_marker(tmp_path):
    from agent_dispatch.quota import upgrade_v1

    db = tmp_path / "v2"
    db.touch(mode=0o600)
    with closing(sqlite3.connect(db)) as conn, conn:
        conn.executescript(_SCHEMA)
        conn.execute("ALTER TABLE jobs ADD COLUMN decision TEXT")
        upgrade_v1(conn)
    assert report(FeedbackQueue(db))["tasks"] == 0


def test_no_ad_hoc_savings_comparison_on_probe_tasks(lab, monkeypatch):
    from agent_dispatch.comparison import compare

    db, make, call = lab
    make()
    monkeypatch.setattr(
        "agent_dispatch.worker.run_api", lambda *a, **k: Execution(answer(a[3]), model=MODEL)
    )
    ids = [call("--execute")[0]["samples"][0]["task_id"] for _ in range(2)]
    with pytest.raises(ValueError, match="comparison_probe"):
        compare(Queue(db), *ids)
