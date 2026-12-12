"""Operator consent, provenance, integration and offline-only fallback."""

import io
import json
import os
import sqlite3
import subprocess
import sys
import time
from contextlib import closing
from pathlib import Path

import pytest

from agent_dispatch import research
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Queue, digest

pytest.importorskip("feedback_lab")
WEEK = 604800
START = WEEK * 2600


@pytest.fixture
def host(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.delenv("AGENT_DISPATCH_RESEARCH", raising=False)
    settings = {"tty": False, "now": START - 23}
    monkeypatch.setattr(research, "_interactive", lambda: settings["tty"])
    monkeypatch.setattr("time.time", lambda: settings["now"])

    def call(*args, project="alpha", queue="jobs.db", data="", code=0):
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(data.encode())))
        result = main(["--project", project, "--db", queue, *map(str, args)])
        out, err = capfd.readouterr()
        assert result == code, (out, err)
        if result == 2:
            assert not out
            return json.loads(err.splitlines()[-1])["error"]
        return json.loads(out)

    call.state = settings
    return call


def enroll(host):
    host.state["tty"] = True
    host("init", data="y\n")
    host.state["tty"] = False
    assert host("research", "status")["enabled"]


def populate(host):
    enroll(host)
    host.state["now"] = START + 42
    for i in range(20):
        host("ask", "--type", "count", "--key", f"local-{i}", data="content not for research")
    host.state["now"] = START + WEEK + 32
    assert host("research", "preview")["rate"] == "suppressed"
    return host("research", "stage")


def test_default_closed_and_interactive_renewal(host, monkeypatch):
    host("init")
    assert host("research", "status")["state"] == "unasked"
    assert host("research", "consent", data="y", code=2) == "interactive_consent_required"
    assert host("research", "preview", code=2) == "consent_required"
    assert not Path("settings").exists()
    host.state["tty"] = True
    host("status", data="\n")
    assert host("research", "status")["state"] == "declined"
    host("status", data="y")
    assert not host("research", "status")["enabled"]
    assert host("research", "consent", data="y")["enabled"]
    assert host("research", "preview", code=2) == "no_complete_period"
    previous = research.NOTICE
    monkeypatch.setattr(research, "NOTICE", "Another public purpose")
    assert host("research", "status")["state"] == "renewal_required"
    monkeypatch.setattr(research, "NOTICE", previous)
    assert not host("research", "status")["enabled"]
    host("status", data="")
    assert not host("research", "status")["enabled"]


def test_first_decline_keeps_stable_updates_available(host):
    from agent_dispatch.update_cache import cache

    host.state["tty"] = True
    previous = os.umask(0o022)
    try:
        host("init", data="\n")
    finally:
        os.umask(previous)
    assert host("research", "status")["state"] == "declined"
    with cache(create=True, write=True) as db:
        assert db is not None


def test_busy_consent_skips_enrollment_without_blocking_queue(host):
    enroll(host)
    with closing(sqlite3.connect("settings/research/consent.sqlite3")) as busy:
        busy.execute("BEGIN IMMEDIATE")
        started = time.monotonic()
        assert host("ask", "--type", "count", "--key", "busy", data="ok")["state"] == "accepted"
        assert time.monotonic() - started < 3
    assert host("ask", "--type", "count", "--key", "next", data="ok")["state"] == "accepted"
    with Queue(Path("jobs.db"))._connect() as db:
        assert db.execute("SELECT count(*) FROM research_enrollment").fetchone()[0] == 1


def test_member_assignment_not_shared_retroactive_or_reenrolled(host):
    host("init", project="beta")
    host("init")
    prior = host("ask", "--type", "count", "--key", "pre", "--submit-only", data="not included")
    host.state["tty"] = True
    host("research", "consent", data="yes")
    host.state["tty"] = False
    host.state["now"] = START + 5
    host("ask", "--type", "count", "--key", "pre", data="not included")
    host("ask", "--type", "count", "--key", "other", project="beta", data="not included")
    host("ask", "--type", "count", "--key", "member", data="not included")
    q = Queue(Path("jobs.db"))
    with q._connect() as db:
        ids = db.execute("SELECT task FROM research_enrollment").fetchall()
        assert len(ids) == 1 and ids[0][0] != prior["task_id"]
    assert not host("research", "status", project="beta")["enabled"]
    assert not host("research", "status", queue="second.db")["enabled"]
    host.state["now"] = START + WEEK
    assert host("research", "preview", code=2) == "insufficient_sample"
    host("research", "disable")
    host.state["tty"] = True
    host("research", "consent", data="y")
    host.state["now"] = START + 2 * WEEK + 4
    assert host("research", "stage", code=2) == "insufficient_sample"


def test_end_to_end_export_and_dedup(host):
    queued = populate(host)
    assert host("research", "pending")["pending"] == queued
    assert host("research", "stage") == queued
    sha = queued["sha256"]
    path = Path("report.json")
    path.write_text("keep")
    args = ("research", "export", "--output", path, "--if-sha256")
    assert host(*args, sha, code=2) == "output_exists"
    assert path.read_text() == "keep"
    path.unlink()
    assert host(*args, "0" * 64, code=2) == "contribution_changed"
    assert not path.exists()
    assert host(*args, sha) == dict(exported=True, sha256=sha, uploaded=False)
    raw = path.read_text()
    assert digest(raw) == sha
    for private in (
        "content",
        "alpha",
        "jobs.db",
        "local-",
        "task_id",
        "epoch",
        "scope",
        str(Path.cwd()),
    ):
        assert private not in raw
    assert host("research", "pending") == {"pending": None}
    assert host("research", "stage", code=2) == "contribution_period_used"
    assert host("research", "summarize", path, path)["decision"] == "insufficient_evidence"
    assert host("research", "evaluate", path, code=2) == "invalid_evaluation"
    assert not host("research", "disable")["enabled"]
    assert path.read_text() == raw


def test_revoke_before_export(host, monkeypatch):
    staged = populate(host)
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    assert host("research", "status")["state"] == "disabled"
    assert host("research", "stage", code=2) == "research_disabled"
    assert host("ask", "--type", "count", data="no tag")["state"] == "accepted"
    assert host("research", "disable")["state"] == "declined"
    monkeypatch.delenv("AGENT_DISPATCH_RESEARCH")
    assert host("research", "pending")["pending"] is None
    assert (
        host("research", "export", "--output", "x", "--if-sha256", staged["sha256"], code=2)
        == "consent_required"
    )
    assert not Path("x").exists()


def test_batch_cli_and_mcp_share_approved_scope(host):
    from agent_dispatch.project import load_project
    from agent_dispatch.project_bridge import ProjectTools

    enroll(host)
    host.state["now"] = START + 1
    q = research.project_queue(Path("alpha"), Path("jobs.db"))
    tools = ProjectTools(load_project(Path("alpha")), q, ("count",))
    tools.submit_task("count", "sample", "hello")
    sample = Path(__file__).resolve().parents[1] / "examples/batch.json"
    h = host("batch", sample)["plan_sha256"]
    for _ in range(2):
        assert host("batch", sample, "--execute", "--if-plan", h)["accepted"] == 3
    with q._connect() as db:
        assert db.execute("SELECT count(*) FROM research_enrollment").fetchone()[0] == 4
    host("research", "disable")
    tools.submit_task("count", "extra", "hello")
    with q._connect() as db:
        assert db.execute("SELECT count(*) FROM research_enrollment").fetchone()[0] == 4


def test_operator_review_and_retries_are_not_automatic_first_pass(host, monkeypatch):
    from agent_dispatch.project import load_project

    monkeypatch.setenv("EXAMPLE_KEY", "fictional")
    host.state["tty"] = True
    host(
        "init",
        "--provider",
        "deepseek",
        "--model",
        "toy",
        "--key-env",
        "EXAMPLE_KEY",
        "--type",
        "extract",
        "--pool",
        "example",
        "--max-attempts",
        "50",
        data="y",
    )
    host.state["now"] = START + 2
    q = research.project_queue(Path("alpha"), Path("jobs.db"))
    policy = load_project(Path("alpha")).policy("extract")
    for i in range(20):
        t = policy.submit(
            q, key=f"k{i}", text="brief", expected_sha256=digest("ok"), retry_on_reject=True
        )
        b = policy.binding_for(q.get_job(t))
        if i < 5:
            q.finish(q.claim(t, b.limits, timeout=1), Execution("wrong"), 1)
        q.finish(
            q.claim(t, b.limits, timeout=1),
            Execution("ok", model="different" if 5 <= i < 10 else "toy"),
            1,
        )
        if 5 <= i < 10:
            q.review(t, digest("ok"), accept=True)
    assert all(item["state"] == "accepted" for item in q.recent(20))
    host.state["now"] = START + WEEK
    assert host("research", "preview")["rate"] == "40-59%"


def test_disabled_or_broken_module_does_not_break_dispatch(host, monkeypatch):
    enroll(host)
    monkeypatch.setitem(sys.modules, "feedback_lab.contribution", None)
    assert host("research", "status")["state"] == "unavailable"
    assert host("research", "preview", code=2) == "feedback_lab_required"
    assert host("ask", "--type", "count", data="x")["state"] == "accepted"


def test_strict_evidence_and_synthetic_gate(host):
    bad = Path("bad.json")
    bad.write_text('{"secret":1,"secret":2}')
    assert host("research", "evaluate", bad, code=2) == "invalid_evaluation"
    path = Path(__file__).resolve().parents[1] / "modules/feedback-lab/examples/review.json"
    assert host("research", "evaluate", path, code=1)["decision"] == "insufficient_evidence"
    assert not Path("settings").exists()


@pytest.mark.skipif(os.name != "posix", reason="POSIX signing only")
def test_offline_signature_checks_pinned_review_before_secret(tmp_path):
    from feedback_lab.review import evaluate

    from agent_dispatch.pack_release import public_key, verify_release
    from agent_dispatch.packs import starter_bytes
    from agent_dispatch.private_files import encode_json

    root = Path(__file__).resolve().parents[1]
    doc = json.loads((root / "modules/feedback-lab/examples/review.json").read_text())
    payload = starter_bytes()
    row = dict(passed=True, usage=1, elapsed_ms=1)
    doc.update(
        cohort="holdout",
        candidate_sha256=digest(payload.decode()),
        pairs=[{"baseline": row, "candidate": row} for _ in range(20)],
        safety=dict(privacy=True, permissions=True, effects=True),
    )
    doc["plan"].update(min_pairs=20, independent=True)
    expected = evaluate(doc)
    pack, key, result, evidence = [tmp_path / n for n in ("starter", "key", "signed", "evaluation")]
    pack.write_bytes(payload)
    evidence.write_bytes(encode_json(doc))
    args = [
        sys.executable,
        "-I",
        str(root / "integrations/sign_pack.py"),
        str(pack),
        "--key-file",
        str(key),
        "--issued",
        "100",
        "--expires",
        "200",
        "--output",
        str(result),
        "--review-evidence",
        str(evidence),
        "--if-plan",
        expected["plan_sha256"],
        "--if-evidence",
    ]
    failed = subprocess.run([*args, "0" * 64], capture_output=True)
    assert (
        failed.returncode == 2 and json.loads(failed.stderr)["error"] == "review_evidence_mismatch"
    )
    assert not result.exists()
    key.write_bytes(os.urandom(32))
    key.chmod(0o600)
    good = subprocess.run([*args, expected["evidence_sha256"]], capture_output=True)
    assert good.returncode == 0, good.stderr
    assert json.loads(good.stdout)["reviewed_evidence_sha256"] == expected["evidence_sha256"]
    assert (
        verify_release(result.read_bytes(), public_key(key.read_bytes()), now=120).payload
        == payload
    )
