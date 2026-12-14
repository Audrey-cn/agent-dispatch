"""A running agent must observe desktop changes without touching real profiles."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

from agent_dispatch import access, background
from agent_dispatch.batch import SCHEMA
from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Pool, Queue
from agent_dispatch.worker import LOCAL_PROFILE


@pytest.fixture(autouse=True)
def project(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)


def change(*, enabled=True, api=True, agents=True):
    directory = access.directory()
    directory.mkdir(exist_ok=True)
    staged = directory / "new"
    staged.write_text(json.dumps(dict(version=1, enabled=enabled, api=api, agents=agents)))
    staged.replace(directory / "dispatch-access.json")


def test_access_status_reads_without_creating_files(tmp_path, capsys, monkeypatch):
    assert main(["access-status"]) == 0
    assert json.loads(capsys.readouterr().out) == dict(
        version=1, enabled=True, api=True, agents=True, configured=False
    )
    assert not list(tmp_path.iterdir())
    assert access.directory() == tmp_path / ".agy-mirage"
    change(api=False)
    assert main(["access-status"]) == 0
    assert json.loads(capsys.readouterr().out) == dict(
        version=1, enabled=True, api=False, agents=True, configured=True
    )
    monkeypatch.setenv("MIRAGE_DATA_DIR", "relative")
    assert main(["access-status"]) == 2
    assert json.loads(capsys.readouterr().err)["error"] == "dispatch_access_invalid"
    assert not Path(".agent-dispatch").exists()


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"\xff",
        b"{}",
        b'{"version":true,"enabled":true,"api":true,"agents":true}',
        b'{"version":1,"enabled":false,"enabled":true,"api":true,"agents":true}',
        b'{"version":1,"enabled":true,"api":true,"agents":1}',
        b'{"version":2,"enabled":true,"api":true,"agents":true}',
        b" " * 4097,
    ],
)
def test_invalid_policy_blocks_new_attempts_but_never_locks_out_recovery(tmp_path, raw):
    queue = Queue(tmp_path / "db")
    job = Job("first", "abc", "count", "local-count", "local")
    task = queue.submit(job)
    change()
    (access.directory() / "dispatch-access.json").write_bytes(raw)
    with pytest.raises(ValueError, match="dispatch_access_invalid"):
        queue.claim(task, None, timeout=2)
    with pytest.raises(ValueError, match="dispatch_access_invalid"):
        queue.submit(Job("next", "abc", "count", "local-count", "local"))
    assert queue.submit(job) == task
    assert queue.inspect(task)["attempts"] == []
    queue.cancel(task)
    assert queue.inspect(task)["state"] == "cancelled"


def test_dangling_policy_link_does_not_fall_back_to_unconfigured(tmp_path):
    if sys.platform == "win32":
        pytest.skip("symlink creation requires additional permissions on Windows")
    access.directory().mkdir()
    (access.directory() / "dispatch-access.json").symlink_to(tmp_path / "missing")
    with pytest.raises(ValueError, match="dispatch_access_invalid"):
        access.status()


def test_persistent_mcp_live_changes_and_reopening(tmp_path):
    queue = Queue(tmp_path / "jobs.db")
    tools = DispatchTools(queue, LOCAL_PROFILE, "count", None)
    task = tools.submit_task("first", "hello")["task_id"]
    change(enabled=False)
    with pytest.raises(ValueError, match="dispatch_disabled"):
        tools.submit_task("next", "world")
    with pytest.raises(ValueError, match="dispatch_disabled"):
        asyncio.run(tools.run_task(task))
    assert tools.inspect_task(task)["state"] == "pending"
    assert tools.cancel_task(task)["state"] == "cancelled"
    change(api=False, agents=False)
    next_id = tools.submit_task("next", "world")["task_id"]
    assert asyncio.run(tools.run_task(next_id))["state"] == "accepted"


@pytest.mark.parametrize("mode", ["mcp", "serve"])
def test_real_stdio_process_observes_policy_changes_without_restart(tmp_path, mode):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    args = ["--db", str(tmp_path / "jobs.db"), "mcp"]
    submission = {"key": "before", "text": "abc"}
    if mode == "serve":
        assert main(["init"]) == 0
        args = ["serve"]
        submission["capability"] = "count"
    params = mcp.StdioServerParameters(
        command=sys.executable,
        args=["-m", "agent_dispatch", *args],
        cwd=str(tmp_path),
    )

    async def scenario():
        async with (
            asyncio.timeout(30),
            stdio_client(params, errlog=sys.stderr) as streams,
            mcp.ClientSession(*streams) as client,
        ):
            await client.initialize()
            task = await client.call_tool("submit_task", submission)
            lookup = {"task_id": task.structuredContent["task_id"]}
            change(enabled=False)
            blocked = await client.call_tool("run_task", lookup)
            assert blocked.isError and "dispatch_disabled" in blocked.content[0].text
            snapshot = (await client.call_tool("inspect_task", lookup)).structuredContent
            assert snapshot["state"] == "pending" and snapshot["attempts"] == 0
            change(api=False, agents=False)
            run = (await client.call_tool("run_task", lookup)).structuredContent
            assert run["state"] == "accepted" and run["attempts"] == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("kind,channel", [("cli", "agents"), ("api", "api")])
def test_disabled_executor_never_claims_or_charges_an_attempt(tmp_path, kind, channel):
    queue = Queue(tmp_path / "db")
    job = Job("k", "text", "summarize", "route", kind, "demo", "a" * 64)
    task = queue.submit(job)
    limits = Pool(1, 1)
    change(**{channel: False})
    with pytest.raises(ValueError, match=f"dispatch_{channel}_disabled"):
        queue.claim(task, limits, timeout=5)
    assert queue.inspect(task)["attempts"] == []
    # Re-enabling allows exactly the original single reservation and route.
    change(**{"api" if channel == "agents" else "agents": False})
    claim = queue.claim(task, limits, timeout=5)
    assert claim.job == job
    change(enabled=False)
    queue.finish(claim, Execution("done", reported_success=True), 2)
    assert queue.inspect(task)["state"] == "review"


def test_explicit_directory_survives_detached_worker_launch(tmp_path, monkeypatch):
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path / "custom"))
    q = Queue(tmp_path / "db")
    task = q.submit(Job("before", "text", "count", "local-count", "local"))
    launch = background._launch

    def disable_before_child(payload):
        change(enabled=False)
        launch(payload)

    monkeypatch.setattr(background, "_launch", disable_before_child)
    with pytest.raises(ValueError, match="dispatch_disabled"):
        background.start_task(q, task)
    assert q.inspect(task)["attempts"] == []
    assert q.inspect(task)["state"] == "pending"


def test_desktop_queue_is_separately_controlled(tmp_path):
    change(enabled=False)
    job = Job("desktop", "abc", "count", "local-count", "local")
    queue = Queue(tmp_path / "db", headless=False)
    task = queue.submit(job)
    assert queue.claim(task, None, timeout=2).job == job


def test_ask_and_batch_preview_remain_read_only_while_execution_is_disabled(capsys, monkeypatch):
    import io

    def call(*args, code=0):
        monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b"local")))
        assert main(list(args)) == code
        out, err = capsys.readouterr()
        return json.loads(err if code == 2 else out)

    call("init")
    change(enabled=False)
    preview = call("ask", "--type", "count", "--preview", code=1)
    assert preview["preview"] and preview["selected"] is None
    assert preview["excluded"][0]["reason"] == "dispatch_disabled"
    assert call("ask", "--type", "count", "--key", "k", code=2)["error"] == "dispatch_disabled"
    manifest = dict(schema=SCHEMA, id="sample", tasks=[dict(id="a", type="count", text="text")])
    Path("batch.json").write_text(json.dumps(manifest))
    plan = call("batch", "batch.json")["plan_sha256"]
    result = call("batch", "batch.json", "--if-plan", plan, "--execute", code=2)
    assert result["error"] == "dispatch_disabled"
    assert not call("list")["tasks"]
    change()
    assert call("ask", "--type", "count", "--key", "k")["state"] == "accepted"
