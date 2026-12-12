"""Mixed workload regressions with deterministic local executors and isolated queues."""

import json
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch import batch
from agent_dispatch.cli import main
from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest


@pytest.fixture
def host(tmp_path, capfd, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")

    def call(*args, code=0):
        rc = main(["--project", "app", *map(str, args)])
        out, err = capfd.readouterr()
        assert rc == code, (out, err)
        return json.loads(err if rc == 2 else out)

    for i, pool in enumerate(("alpha", "beta")):
        key = "FAKE_" + pool.upper()
        monkeypatch.setenv(key, "placeholder")
        call(
            "init",
            *(["--add"] if i else []),
            "--provider",
            "deepseek",
            "--pool",
            pool,
            "--prefix",
            pool,
            "--type",
            pool,
            "--model",
            pool + "-one",
            "--model",
            pool + "-two",
            "--key-env",
            key,
            "--max-attempts",
            "90",
        )
    project = load_project(Path("app"))
    q = Queue(Path("app/jobs.sqlite3"))
    calls = []

    def execute(endpoint, model, env, prompt, **kwargs):
        calls.append(prompt)
        return Execution("ok", model=model)

    monkeypatch.setattr("agent_dispatch.worker.run_api", execute)
    return call, project, q, calls


def manifest(*names, retry=False):
    path = Path("plan.json")
    tasks = []
    for key in names:
        kind = {"a": "alpha", "b": "beta", "l": "count"}[key[0]]
        item = dict(id=key, type=kind, text=key)
        if kind != "count":
            item["expected_sha256"] = digest("ok")
            if retry:
                item["retry_on_reject"] = True
        tasks.append(item)
    path.write_text(json.dumps(dict(schema=batch.SCHEMA, id="sample", tasks=tasks)))
    return path


def register(project, q, path):
    sha = batch.plan_batch(project, q, path)["plan_sha256"]
    batch.plan_batch(project, q, path, sha)
    return sha


def test_rotates_eligible_pools_including_local_and_shares_history(host):
    call, project, q, calls = host
    path = manifest("a1", "a2", "a3", "a4", "b1", "b2", "l1", "l2")
    with patch("agent_dispatch.selection.report", wraps=report) as history:
        sha = batch.plan_batch(project, q, path)["plan_sha256"]
        assert history.call_count == 1
    result = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=0)
    assert result["accepted"] == 8
    assert calls == ["a1", "b1", "a2", "b2", "a3", "a4"]
    with q._connect() as db:
        order = [
            r[0]
            for r in db.execute(
                "SELECT name FROM attempts a JOIN batch_nodes n ON n.task=a.task_id ORDER BY a.rowid"
            )
        ]
    assert order == ["a1", "b1", "l1", "a2", "b2", "l2", "a3", "a4"]
    assert [t["id"] for t in result["tasks"]] == ["a1", "a2", "a3", "a4", "b1", "b2", "l1", "l2"]
    assert call("batch-status", "sample")["accepted"] == 8


def test_retry_never_traps_older_pending_sibling_behind_own_ticket(host, monkeypatch):
    _, project, q, calls = host
    path = manifest("a1", "a2", retry=True)
    sha = register(project, q, path)
    queued = threading.Event()
    original = batch._ticket

    def mark(*args, **kwargs):
        result = original(*args, **kwargs)
        if result == "pool_busy":
            queued.set()
        return result

    def run(endpoint, model, env, prompt, **opts):
        calls.append(prompt)
        if len(calls) == 1:
            assert queued.wait(2)
            return Execution("wrong", model=model)
        return Execution("ok", model=model)

    monkeypatch.setattr(batch, "_ticket", mark)
    monkeypatch.setattr("agent_dispatch.worker.run_api", run)
    result = batch.run_batch(project, q, path, sha, workers=2, wait_seconds=0.5)
    assert queued.is_set()
    assert calls == ["a1", "a2", "a1"]
    assert result["attempts"] == 3 and result["accepted"] == 2
    assert q.pools()[0]["held"] == 0


def test_cooling_pool_does_not_block_ready_branches_and_keeps_original_job(host):
    call, project, q, calls = host
    path = manifest("a1", "a2", "b1", "l1")
    with q._connect(write=True) as db:
        db.execute("INSERT INTO pool_cooldowns VALUES (?,?)", ("alpha", time.time() + 60))
    sha = call("batch", path)["plan_sha256"]
    result = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=0)
    assert calls == ["b1"] and result["accepted"] == 2
    for t in result["tasks"][:2]:
        assert t["blocked_by"] == "pool_cooldown" and t["attempts"] == 0
    assert not any(p["pool"] == "alpha" for p in q.pools())
    with q._connect(write=True) as db:
        db.execute("DELETE FROM pool_cooldowns")
    resumed = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=0)
    assert [t["task_id"] for t in result["tasks"]] == [t["task_id"] for t in resumed["tasks"]]
    assert calls == ["b1", "a1", "a2"] and resumed["accepted"] == 4


def test_missing_credential_after_registration_keeps_independent_branch(host, monkeypatch):
    _, project, q, calls = host
    path = manifest("a1", "b1", "l1")
    sha = register(project, q, path)
    monkeypatch.delenv("FAKE_ALPHA")
    result = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=0)
    assert result["accepted"] == 2 and calls == ["b1"]
    first = result["tasks"][0]
    assert first["state"] == "pending" and first["attempts"] == 0
    assert first["blocked_by"] == "missing_credential" and first["next_action"] == "check_executor"
    monkeypatch.setenv("FAKE_ALPHA", "placeholder")
    resumed = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=0)
    assert resumed["accepted"] == 3 and calls == ["b1", "a1"]
    assert resumed["tasks"][0]["task_id"] == first["task_id"]


def test_ordinary_resume_behind_ticket_returns_task_receipt_even_before_pool_created(host):
    call, project, q, calls = host
    path = manifest("a1")
    register(project, q, path)
    task = batch._summary(q, "sample")["tasks"][0]["task_id"]
    policy = project.policy("alpha")
    binding = policy.binding_for(q.get_job(task))
    regular = policy.submit(q, key="ordinary", text="a2", expected_sha256=digest("ok"))
    assert batch._ticket(q, task, binding, "first") == "ready"
    result = call("resume", regular, code=1)
    assert result["task_id"] == regular and result["blocked_by"] == "pool_busy"
    assert result["next_action"] == "wait" and not calls and not q.pools()
    q.cancel(task)
    assert call("resume", regular)["state"] == "accepted" and calls == ["a2"]


def test_busy_pool_prefers_healthy_route_to_paused_route(host):
    _, project, q, _ = host
    policy = project.policy("alpha")
    other = policy.submit(q, key="other", text="other")
    b = policy.binding_for(q.get_job(other))
    claim = q.claim(other, b.limits, timeout=3)
    now = time.time()
    with q._connect(write=True) as db:
        db.execute("INSERT INTO route_health VALUES (?,?,?)", (b.fingerprint, now, now + 30))
    path = manifest("a1")
    chosen = batch.plan_batch(project, q, path)
    assert chosen["tasks"][0]["route"] == "alpha-02"
    q.finish(claim, Execution("ok", model=b.model), 10)
    assert batch.plan_batch(project, q, path)["plan_sha256"] == chosen["plan_sha256"]


@pytest.mark.parametrize("race", [True, False])
def test_single_retry_keeps_original_ticket_across_temporary_quota_gate(host, monkeypatch, race):
    from agent_dispatch.worker import run_job

    call, project, q, calls = host
    policy = project.policy("alpha")
    task = policy.submit(
        q, key="retry", text="a1", expected_sha256=digest("ok"), retry_on_reject=True
    )
    b = policy.binding_for(q.get_job(task))

    def cool():
        with q._connect(write=True) as db:
            db.execute("INSERT INTO pool_cooldowns VALUES (?,?)", ("alpha", time.time() + 120))

    original = q.finish

    def reject(claim, ob, elapsed):
        if not race:
            cool()
        should_retry = original(claim, Execution("wrong", model=b.model), elapsed)
        if race:
            cool()
        return should_retry

    monkeypatch.setattr(q, "finish", reject)
    run_job(q, task, b)
    record = call("resume", task, code=1)
    assert record["state"] == "pending" and record["attempts"] == 1
    assert record["blocked_by"] == "pool_cooldown" and record["reason"] == "retry_scheduled"
    assert calls == ["a1"]
    with q._connect(write=True) as db:
        db.execute("DELETE FROM pool_cooldowns")
    assert call("resume", task)["attempts"] == 2 and calls == ["a1", "a1"]
    assert call("resume", task)["state"] == "accepted" and len(calls) == 2


def test_no_new_approval_with_unknown_budget_or_missing_credentials(host, monkeypatch):
    _, project, q, calls = host
    path = manifest("a1", "b1")
    with monkeypatch.context() as m:
        m.delenv("FAKE_ALPHA")
        with pytest.raises(ValueError, match="no_eligible_route"):
            batch.plan_batch(project, q, path)
    now = time.time()
    q.set_quota(
        "alpha", remaining=None, reserve=0, source="example", observed_at=now, valid_until=now + 60
    )
    with pytest.raises(ValueError, match="no_eligible_route"):
        batch.plan_batch(project, q, path)
    assert not calls and not q.recent()


def test_recheck_after_short_cooldown_and_never_treat_timer_as_quota(host):
    _, project, q, calls = host
    path = manifest("a1", "b1")
    sha = register(project, q, path)
    with q._connect(write=True) as db:
        db.execute("INSERT INTO pool_cooldowns VALUES (?,?)", ("alpha", time.time() + 0.15))
    result = batch.run_batch(project, q, path, sha, workers=1, wait_seconds=2)
    assert result["accepted"] == 2 and calls == ["b1", "a1"]


def test_compact_mixed_result_and_cooldown_does_not_poll_per_node(host):
    call, project, q, calls = host
    path = manifest("a1", "a2", "a3", "b1", "l1")
    sha = register(project, q, path)
    with q._connect(write=True) as db:
        db.execute("INSERT INTO pool_cooldowns VALUES (?,?)", ("alpha", time.time() + 60))
    with patch.object(batch, "_ticket", wraps=batch._ticket) as tickets:
        short = call(
            "batch", path, "--execute", "--if-plan", sha, "--compact", "--wait", "0.12", code=1
        )
        assert tickets.call_count == 3
    assert short["total"] == 5 and short["accepted"] == short["attempts"] == 2
    assert "tasks" not in short and "artifact" not in json.dumps(short)
    assert short["pools"][0] == dict(
        pool="alpha", tasks=3, attempts=0, states={"pending": 3}, blocked_by={"pool_cooldown": 3}
    )
    assert [row["id"] for row in short["next"]] == ["a1", "a2", "a3"]
    assert all(row["next_action"] == "wait" for row in short["next"])
    assert call("batch-status", "sample", "--compact")["pools"] == short["pools"]
    assert calls == ["b1"]


def test_mcp_observes_priority_of_registered_batch_before_first_claim(host):
    import asyncio

    from agent_dispatch.project_bridge import ProjectTools

    _, project, q, calls = host
    path = manifest("a1")
    register(project, q, path)
    task = batch._summary(q, "sample")["tasks"][0]["task_id"]
    policy = project.policy("alpha")
    binding = policy.binding_for(q.get_job(task))
    server = ProjectTools(project, q, ("alpha",))
    other = server.submit_task("alpha", "ordinary", "a2")["task_id"]
    assert batch._ticket(q, task, binding, "otherhost") == "ready"
    result = asyncio.run(server.run_task(other))
    assert result["task_id"] == other and result["blocked_by"] == "pool_busy"
    assert result["next_action"] == "wait" and not calls and not q.pools()
    assert server.inspect_task(other)["blocked_by"] == "pool_busy"
    q.cancel(task)
    assert asyncio.run(server.run_task(other))["state"] == "review"
    assert calls == ["a2"]
