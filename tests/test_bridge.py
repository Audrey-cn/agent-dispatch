import asyncio
import json
import sys
from pathlib import Path

import pytest

from agent_dispatch.bridge import DispatchTools
from agent_dispatch.queue import Job, Queue
from agent_dispatch.worker import LOCAL_PROFILE, read_binding


def test_mcp_does_not_expose_cli_jobs_or_allow_scope_escalation(tmp_path):
    q = Queue(tmp_path / "queue.db")
    task = q.submit(Job("private", "secret", "count", "local-count", "local"))
    tools = DispatchTools(q, LOCAL_PROFILE, "count", None)
    with pytest.raises(ValueError, match="unknown_task"):
        tools.inspect_task(task, True)
    with pytest.raises(ValueError, match="unknown_task"):
        tools.cancel_task(task)
    assert q.inspect(task)["state"] == "pending"
    mcp_task = tools.submit_task("a", "hello")
    assert tools.cancel_task(mcp_task["task_id"])["state"] == "cancelled"
    with pytest.raises(ValueError, match="invalid_job_identifier"):
        tools.submit_task("../path", "text")
    with pytest.raises(ValueError, match="invalid_brief"):
        tools.submit_task("new", " ")


def test_mcp_trusted_cli_binding_pending_review(tmp_path):
    examples = Path(__file__).resolve().parents[1] / "examples"
    config = json.loads((examples / "cli.binding.json").read_bytes())
    config["argv"] = [sys.executable, "-I", "-c", "import sys; print(sys.stdin.read().upper())"]
    path = tmp_path / "binding"
    path.write_text(json.dumps(config))
    q = Queue(tmp_path / "queue.db")
    tools = DispatchTools(
        q, json.loads((examples / "profile.json").read_bytes()), "summarize", read_binding(path)
    )
    assert tools.dispatch_info()["requires_review"]
    task = tools.submit_task("case1", "hello")["task_id"]
    summary = asyncio.run(tools.run_task(task))
    assert summary["state"] == "review" and "HELLO" not in json.dumps(summary)
    assert tools.inspect_task(task, True)["untrusted_artifact"] == "HELLO\n"
    with pytest.raises(ValueError, match="not_pending"):
        asyncio.run(tools.run_task(task))


def test_mcp_real_stdio_roundtrip_and_restart(tmp_path):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    params = mcp.StdioServerParameters(
        command=sys.executable,
        args=["-m", "agent_dispatch", "--db", str(tmp_path / "jobs.db"), "mcp"],
        cwd=str(tmp_path),
    )

    async def scenario():
        async with asyncio.timeout(30):
            async with stdio_client(params) as streams, mcp.ClientSession(*streams) as client:
                await client.initialize()
                assert {t.name for t in (await client.list_tools()).tools} == {
                    "dispatch_info",
                    "submit_task",
                    "run_task",
                    "inspect_task",
                    "cancel_task",
                    "wait_tasks",
                }
                info = (await client.call_tool("dispatch_info", {})).structuredContent
                assert info["kind"] == "local"
                args = {"key": "case1", "text": "a\n\nb"}
                first = (await client.call_tool("submit_task", args)).structuredContent
                second = (await client.call_tool("submit_task", args)).structuredContent
                assert first == second and first["state"] == "pending"
                lookup = {"task_id": first["task_id"]}
                run = (await client.call_tool("run_task", lookup)).structuredContent
                assert run["state"] == "accepted" and run["attempts"] == 1
            async with stdio_client(params) as streams, mcp.ClientSession(*streams) as client:
                await client.initialize()
                record = (
                    await client.call_tool("inspect_task", {**lookup, "include_artifact": True})
                ).structuredContent
                assert record["untrusted_artifact"] == "2" and record["state"] == "accepted"
                changes = (
                    await client.call_tool(
                        "wait_tasks",
                        {"after": {first["task_id"]: first["revision"]}, "timeout_seconds": 0},
                    )
                ).structuredContent
                assert changes["changed"] == [run]
                assert (await client.call_tool("run_task", lookup)).isError

    asyncio.run(scenario())
