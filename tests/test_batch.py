"""Joint queue / graph acceptance without external services."""

import json
import os
import sqlite3
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch.batch import SCHEMA, _ticket, plan_batch
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.registry import register


def file(path, data):
    path.write_text(json.dumps(data))
    return path


@pytest.fixture
def call(tmp_path, capfd, monkeypatch):
    monkeypatch.chdir(tmp_path)

    def run(*args, rc=0):
        code = main(["--project", "app", *map(str, args)])
        out, err = capfd.readouterr()
        assert code == rc, (out, err)
        return json.loads(err if rc == 2 else out)

    return run


def local(name, **kw):
    return {"id": name, "type": "count", "text": "x\ny", **kw}


def spec(*tasks, name="one"):
    return file(Path(name + ".json"), {"schema": SCHEMA, "id": name, "tasks": tasks})


def go(call, f, rc=0):
    h = call("batch", f)["plan_sha256"]
    return call("batch", f, "--if-plan", h, "--execute", "--wait", "0", rc=rc)


def test_local_cli(call):
    call("init")
    sample = Path(__file__).resolve().parents[1] / "examples/batch.json"
    result = call("batch", sample)
    assert not result["registered"] and not call("list")["tasks"]
    assert call("batch", sample, "--execute", rc=2)["error"] == "batch_plan_required"
    assert call("batch", sample, "--if-plan", "x", "--execute", rc=2)["error"] == "stale_batch_plan"
    assert not call("list")["tasks"]
    a = go(call, sample)
    assert a["accepted"] == 3 and a["attempts"] == 3
    assert a["total_tokens"] == a["external_attempts"] == 0
    assert call("tokens", "--batch", "guide-check", "--json")["attempts"] == 3
    assert go(call, sample)["tasks"] == a["tasks"]
    assert call("batch-status", "guide-check")["attempts"] == 3
    assert all("artifact" not in r for r in a["tasks"])
    spec(local("different"), name="guide-check")
    assert call("batch", "guide-check.json", rc=2)["error"] == "batch_conflict"


@pytest.mark.parametrize(
    "nodes",
    [
        [],
        [local("a")] * 2,
        [local("x", after=["y"])],
        [local("x", after=["y"]), local("y", after=["x"])],
        [local("x", after=["x"])],
        [local("x", after=[{}])],
        [local("x", after=None)],
        [local("x", route={})],
        [local("x", expected_sha256=False)],
        [local("x", context=4)],
        [local("x", text=1)],
        [local("x", extra="unknown")],
        [local("x", reads=["../root"])],
        [local("x", reads=["X", "x"])],
        [local("x", reads=["a//b"])],
        [local("x", writes=["docs"])],
        [local("x", writes=["a"], effect_key="e", baseline=digest("a"))],
        [local("x", baseline=digest("a"))],
        [local("x", effect_key="k")],
        [local("x", reads=["bad."])],
        [local(str(n)) for n in range(65)],
        [local("a", text="")],
        [local("a", reads=["x"], writes=["X"])],
    ],
)
def test_invalid_graph_never_creates_jobs(call, nodes):
    call("init")
    call("batch", spec(*nodes), rc=2)
    assert call("list")["tasks"] == []


def test_failed_dependency_and_independent_branch(call):
    call("init")
    path = spec(
        local("depends", after=["bad"]), local("bad", expected_sha256=digest("4")), local("ok")
    )
    res = go(call, path, 1)
    dep, bad, ok = res["tasks"]
    assert dep["blocked_by"] == "dependency_failed" and dep["attempts"] == 0
    assert bad["state"] == "failed" and ok["state"] == "accepted"
    assert call("resume", dep["task_id"], rc=1)["attempts"] == 0
    with pytest.raises(ValueError, match="batch_required"):
        Queue(Path("app/jobs.sqlite3")).claim(dep["task_id"], None, timeout=1)
    call("cancel", dep["task_id"])
    assert go(call, path, 1)["tasks"][0]["state"] == "cancelled"


def api(call, monkeypatch, n=2):
    monkeypatch.setenv("EXAMPLE_KEY", "offline")
    call(
        "init",
        "--provider",
        "deepseek",
        "--key-env",
        "EXAMPLE_KEY",
        "--model",
        "sample",
        "--pool",
        "demo",
        "--type",
        "draft",
        "--max-attempts",
        n,
    )
    return Queue(Path("app/jobs.sqlite3"))


def test_registered_plan_integrity_and_single_claim_guard(call, monkeypatch):
    q = api(call, monkeypatch)
    path = spec(local("fix", type="draft"))
    project = load_project(Path("app"))
    approval = plan_batch(project, q, path)["plan_sha256"]
    plan_batch(project, q, path, approval)
    task = call("batch-status", "one")["tasks"][0]["task_id"]
    with pytest.raises(ValueError, match="batch_required"):
        q.claim(task, None, timeout=1)
    with q._connect(write=True) as db:
        db.execute("UPDATE batches SET plan=json_set(plan,'$.tasks',json('[]'))")
    assert call("batch", path, rc=2)["error"] == "stale_batch_plan"
    assert not q.inspect(task)["attempts"]


@pytest.mark.parametrize(
    "change",
    [
        "UPDATE jobs SET spec=json_remove(spec,'$.expected_sha256')",
        "UPDATE batch_nodes SET resources='{}'",
        "DELETE FROM batch_nodes",
    ],
)
def test_changed_job_or_resources_cannot_resume(call, change):
    call("init")
    q = Queue(Path("app/jobs.sqlite3"))
    path = spec(local("fix", expected_sha256=digest("wrong"), reads=["docs"]))
    project = load_project(Path("app"))
    approval = plan_batch(project, q, path)["plan_sha256"]
    plan_batch(project, q, path, approval)
    with q._connect(write=True) as db:
        db.execute(change)
    assert (
        call("batch", path, "--execute", "--if-plan", approval, rc=2)["error"] == "stale_batch_plan"
    )
    with q._connect() as db:
        assert db.execute("SELECT count(*) FROM attempts").fetchone()[0] == 0


def test_original_task_resumes_after_explicit_extension_and_review(call, monkeypatch):
    q = api(call, monkeypatch, 1)
    path = spec(
        local("a", type="draft"),
        local("b", type="draft", after=["a"], expected_sha256=digest("ok")),
    )
    with patch(
        "agent_dispatch.worker.run_api", return_value=Execution("ok", model="sample")
    ) as run:
        res = go(call, path, 1)
        a, b = res["tasks"]
        assert a["state"] == "review"
        assert run.call_count == 1 and b["attempts"] == 0
        q.review(a["task_id"], digest("ok"), accept=True)
        assert go(call, path, 1)["tasks"][1]["blocked_by"] == "pool_exhausted"
        q.extend_pool("demo", 1, execute=True, expected=1)
        assert go(call, path)["accepted"] == 2 and run.call_count == 2


@pytest.mark.parametrize("reason", ["unsupported_platform", "free_tier_unconfirmed"])
def test_preflight_gate_marks_batch_node_unavailable(call, monkeypatch, reason):
    api(call, monkeypatch)
    path = spec(local("fix", type="draft"))

    def fail(*_args, **_kwargs):
        raise ValueError(reason)

    monkeypatch.setattr("agent_dispatch.batch._attempt", fail)
    result = go(call, path, 1)
    task = result["tasks"][0]
    assert task["state"] == "pending"
    assert task["blocked_by"] == reason and task["next_action"] == "check_executor"
    assert result["accepted"] == 0 and result["attempts"] == 0


def test_retry_scoped_to_original_claim(call, monkeypatch):
    q = api(call, monkeypatch)
    path = spec(local("fix", type="draft", expected_sha256=digest("ok"), retry_on_reject=True))
    with patch(
        "agent_dispatch.worker.run_api",
        side_effect=[Execution("wrong", usage={"total_tokens": 8}), Execution("ok")],
    ) as run:
        result = go(call, path)
        assert result["attempts"] == 2 and run.call_count == 2
        assert result["total_tokens"] is None and result["known_tokens"] == 8
        assert "1/2" in result["token_summary"] and "1/2" in result["tasks"][0]["token_summary"]
        assert q.pools()[0]["held"] == 0
        assert go(call, path)["attempts"] == 2


def test_ticket_lease_and_fairness(call, monkeypatch):
    q = api(call, monkeypatch)
    project = load_project(Path("app"))
    path = spec(local("first", type="draft"), local("next", type="draft"))
    approve = plan_batch(project, q, path)["plan_sha256"]
    plan_batch(project, q, path, approve)
    one, two = [s["task_id"] for s in call("batch-status", "one")["tasks"]]
    binding = project.policy("draft").binding_for(q.get_job(one))
    with patch("time.time", return_value=100):
        assert _ticket(q, one, binding, "older") == "ready"
        assert _ticket(q, two, binding, "later") == "pool_busy"
        assert _ticket(q, one, binding, "later") == "other_host"
        with pytest.raises(ValueError, match="pool_busy"):
            q.claim(two, binding.limits, timeout=1, permit="later")
        assert not q.pools()
    with patch("time.time", return_value=103):
        assert _ticket(q, two, binding, "later") == "pool_busy"
    with patch("time.time", return_value=105):
        assert _ticket(q, two, binding, "later") == "ready"
        claim = q.claim(two, binding.limits, timeout=1, permit="later")
        q.finish(claim, Execution("ok"), 10)
    call("init", "--add", "--revoke", "draft")
    assert call("batch", path, rc=2)["error"] == "batch_conflict"


@pytest.fixture
def writer(call, request):
    if os.name != "posix":
        pytest.skip("CLI worker requires POSIX")
    argv = [sys.executable, "-I", "-c", "import sys;sys.stdin.read();print('ok',end='')"]
    if getattr(request, "param", None) == "lost_receipt":
        argv = [
            sys.executable,
            "-I",
            "-c",
            "import sys,json,pathlib; data=json.load(sys.stdin); "
            "target=pathlib.Path(sys.argv[1]) / data['effect_key']; "
            "target.open('x').write(data['baseline']); sys.exit(1)",
            str(Path.cwd()),
        ]
    adapter = Path("adapter.json")
    profile = Path("profile.json")
    file(
        adapter,
        dict(
            version=1,
            route="writer",
            kind="cli",
            pool="sample",
            max_parallel=3,
            max_attempts=10,
            timeout=10,
            model="demo",
            argv=argv,
            env_names=[],
        ),
    )
    file(
        profile,
        dict(
            version=1,
            routes=[
                dict(
                    id="writer",
                    kind="cli",
                    pool="sample",
                    priority=1,
                    enabled=True,
                    capabilities=["update"],
                )
            ],
        ),
    )
    register(profile, [adapter], Path("registered.json"))
    call("init", "--registry", "registered.json", "--map", "update=sample:custom:writer")
    return Queue(Path("app/jobs.sqlite3"))


def write(key, path="src/Code", **kw):
    return local(
        key,
        type="update",
        writes=[path],
        route="writer",
        effect_key=key,
        baseline=digest("version1"),
        **kw,
    )


def confirm(call, item, applied=True, rc=0, proof=None):
    return call(
        "confirm-effect",
        item["task_id"],
        "--attempt",
        item["attempt_id"],
        "--effect-key",
        item["effect_key"],
        "--receipt-sha256",
        proof or digest(item["task_id"]),
        "--outcome",
        "applied" if applied else "absent",
        rc=rc,
    )


def test_actual_write_adapter_locks_and_reconciles(call, writer):
    path = spec(
        write("change"),
        local("read", reads=["SRC"]),
        write("other", "lib"),
        local("unrelated", reads=["docs"]),
    )
    result = go(call, path, 1)
    change, read, other, unrelated = result["tasks"]
    assert change["state"] == "review" and other["state"] == "review"
    assert change["next_action"] == "check_effect" and read["blocked_by"] == "resource_busy"
    assert unrelated["state"] == "accepted"
    t = change["task_id"]
    with pytest.raises(ValueError, match="effect_confirmation_required"):
        writer.review(t, change["artifact_sha256"], accept=True)
    with pytest.raises(ValueError, match="effect_confirmation_required"):
        writer.cancel(t)
    assert confirm(call, dict(change, effect_key="wrong"), rc=2)["error"] == "effect_mismatch"
    assert not confirm(call, change)["already_recorded"]
    assert confirm(call, change)["already_recorded"]
    assert confirm(call, change, False, rc=2)["error"] == "effect_conflict"
    assert confirm(call, other, rc=2, proof=digest(t))["error"] == "effect_conflict"
    writer.review(t, change["artifact_sha256"], accept=True)
    confirm(call, other, False)
    with pytest.raises(ValueError, match="effect_confirmation_required"):
        writer.review(other["task_id"], other["artifact_sha256"], accept=True)
    writer.review(other["task_id"], other["artifact_sha256"], accept=False)
    assert go(call, path, 1)["tasks"][1]["state"] == "accepted"
    again = spec(write("again", "src/code/file.py"), name="two")
    assert go(call, again, 1)["tasks"][0]["blocked_by"] == "stale_baseline"


def test_effect_uncertainty_and_atomic_duplicate_key(call, writer):
    with patch(
        "agent_dispatch.worker.run_cli", return_value=Execution(error="cli_failed")
    ) as invoke:
        path = spec(write("x"))
        failed = go(call, path, 1)["tasks"][0]
        assert failed["state"] == "uncertain"
        with pytest.raises(ValueError, match="effect_confirmation_required"):
            writer.resolve(failed["task_id"], failed["attempt_id"])
        assert go(call, path, 1)["attempts"] == 1 and invoke.call_count == 1
        confirm(call, failed, False)
        writer.resolve(failed["task_id"], failed["attempt_id"])
        assert writer.pools()[0]["held"] == 0
        repeat = spec(local("unused"), write("x"), name="two")
        assert go(call, repeat, 2)["error"] == "effect_key_conflict"
        assert len(writer.recent()) == 1


@pytest.mark.parametrize("writer", ["lost_receipt"], indirect=True)
def test_target_applies_once_before_worker_loses_receipt(call, writer):
    path = spec(write("effect-first"))
    # Preview only, failed transport after application, restart, then a distinct intent.
    call("batch", path)
    assert not list(Path.cwd().glob("effect-*"))
    first = go(call, path, 1)["tasks"][0]
    assert first["state"] == "uncertain"
    assert Path("effect-first").read_text() == digest("version1")
    assert go(call, path, 1)["attempts"] == 1
    assert len(list(Path.cwd().glob("effect-*"))) == 1
    confirm(call, first, proof=digest("effect-first:" + Path("effect-first").read_text()))
    writer.resolve(first["task_id"], first["attempt_id"])
    assert go(call, path, 1)["tasks"][0]["state"] == "failed"
    second = write("effect-next")
    second["baseline"] = digest("version2")
    later = go(call, spec(second, name="later"), 1)["tasks"][0]
    assert later["state"] == "uncertain"
    assert Path("effect-next").read_text() == digest("version2")
    assert len(list(Path.cwd().glob("effect-*"))) == 2
    confirm(call, later, proof=digest("effect-next:" + Path("effect-next").read_text()))
    writer.resolve(later["task_id"], later["attempt_id"])
    assert writer.pools()[0]["held"] == 0


def test_v4_upgrade_rejects_pre_upgrade_workers(tmp_path):
    q = Queue(tmp_path / "q")
    with q._connect(write=True) as db:
        for table in ("batch_proofs", "batch_tickets", "batch_nodes", "batches", "remedy_patches"):
            db.execute("DROP TABLE " + table)
        db.execute("PRAGMA user_version=4")
    q = Queue(q.path)
    with q._connect(write=True) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 5
        with pytest.raises(sqlite3.IntegrityError, match="unsupported_db_version"):
            db.execute(
                "INSERT INTO attempts(attempt_id,task_id,state,started_at,deadline,claim_version) VALUES('a','x','running',1,2,4)"
            )


def test_mcp_host_pin_and_stdio_recovery(call):
    import asyncio

    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    call("init")
    path = spec(local("a"))
    h = call("batch", path)["plan_sha256"]
    assert call("mcp-config", "--batch", path, rc=2)["error"] == "batch_plan_required"
    assert (
        call("mcp-config", "--batch", path, "--if-plan", h, "--type", "json", rc=2)["error"]
        == "outside_batch_scope"
    )
    cfg = call("mcp-config", "--batch", path, "--if-plan", h, "--type", "count")["mcpServers"][
        "agent-dispatch"
    ]

    async def scenario():
        for i in range(2):
            async with asyncio.timeout(25):
                async with (
                    stdio_client(mcp.StdioServerParameters(**cfg), errlog=sys.stderr) as streams,
                    mcp.ClientSession(*streams) as host,
                ):
                    await host.initialize()
                    names = {t.name for t in (await host.list_tools()).tools}
                    assert names == {
                        "run_planned_batch",
                        "inspect_planned_batch",
                        "read_planned_result",
                        "read_planned_results",
                    }
                    denied = await host.call_tool(
                        "submit_task", {"capability": "count", "key": "other", "text": "extra"}
                    )
                    assert denied.isError
                    status = (await host.call_tool("inspect_planned_batch", {})).structuredContent
                    bad = await host.call_tool("read_planned_result", {"node_id": "unknown"})
                    assert bad.isError
                    if i:
                        assert status["attempts"] == 1
                    result = await host.call_tool("run_planned_batch", {})
                    assert result.structuredContent["attempts"] == 1
                    for name in ("inspect_planned_batch", "run_planned_batch"):
                        brief = (await host.call_tool(name, {"compact": True})).structuredContent
                        assert brief["accepted"] == brief["total"] == 1 and not brief["next"]
                        assert "tasks" not in brief and brief["attempts"] == 1
                        assert brief["total_tokens"] == 0 and "0 Token" in brief["token_summary"]
                    plain = await host.call_tool("read_planned_result", {"node_id": "a"})
                    assert plain.structuredContent["untrusted_artifact"] == "2"
                    page = await host.call_tool("read_planned_results", {"node_ids": ["a"]})
                    assert page.structuredContent["results"] == [
                        dict(plain.structuredContent, state="accepted")
                    ]
                    refused = await host.call_tool("read_planned_results", {"node_ids": ["other"]})
                    assert refused.isError

    asyncio.run(scenario())


def test_batch_approval_cannot_resume_against_a_different_queue_or_copy(call):
    import shutil

    call("init")
    project = load_project(Path("app"))
    original = Queue(Path("app/jobs.sqlite3"))
    other = Queue(Path("app/other.sqlite3"))
    path = spec(local("fix"))
    plan = plan_batch(project, original, path)
    with pytest.raises(ValueError, match="^stale_batch_plan$"):
        plan_batch(project, other, path, plan["plan_sha256"])
    assert not other.recent()

    plan_batch(project, original, path, plan["plan_sha256"])
    assert plan_batch(project, Queue(original.path), path, plan["plan_sha256"])["registered"]
    copied = original.path.with_name("copied.sqlite3")
    shutil.copy2(original.path, copied)
    with pytest.raises(ValueError, match="^stale_batch_plan$"):
        plan_batch(project, Queue(copied), path, plan["plan_sha256"])


def test_batch_approval_rejects_same_path_replacement_and_unbound_registered_plan(call):
    from agent_dispatch.batch import _hash

    call("init")
    project = load_project(Path("app"))
    queue = Queue(Path("app/jobs.sqlite3"))
    path = spec(local("fix"))
    approved = plan_batch(project, queue, path)["plan_sha256"]
    queue.path.rename(queue.path.with_suffix(".original"))
    queue = Queue(queue.path)
    with pytest.raises(ValueError, match="^stale_batch_plan$"):
        plan_batch(project, queue, path, approved)

    approved = plan_batch(project, queue, path)["plan_sha256"]
    plan_batch(project, queue, path, approved)
    with queue._connect(write=True) as db:
        info = json.loads(db.execute("SELECT plan FROM batches").fetchone()[0])
        info.pop("queue_sha256")
        del info["plan_sha256"]
        info["plan_sha256"] = _hash(info)
        db.execute("UPDATE batches SET plan=?", (json.dumps(info),))
    with pytest.raises(ValueError, match="^stale_batch_plan$"):
        plan_batch(project, queue, path, info["plan_sha256"])
    assert call("batch-status", "one")["attempts"] == 0


def test_copy_after_ticket_before_first_claim_never_executes(call, monkeypatch):
    import shutil

    from agent_dispatch.batch import run_batch

    call("init")
    project = load_project(Path("app"))
    queue = Queue(Path("app/jobs.sqlite3"))
    path = spec(local("unit"))
    approved = plan_batch(project, queue, path)["plan_sha256"]
    original = Queue.claim
    swapped = []

    def swap(self, *args, **kwargs):
        copied = self.path.with_suffix(".copy")
        shutil.copy2(self.path, copied)
        copied.replace(self.path)
        swapped.append(True)
        return original(self, *args, **kwargs)

    monkeypatch.setattr(Queue, "claim", swap)
    with patch("agent_dispatch.worker.transform") as execute:
        with pytest.raises(ValueError, match="^stale_batch_plan$"):
            run_batch(project, queue, path, approved, workers=1)
        execute.assert_not_called()
    assert swapped == [True]
    assert call("batch-status", "one")["attempts"] == 0
