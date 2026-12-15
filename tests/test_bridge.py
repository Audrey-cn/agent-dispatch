import asyncio
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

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


@pytest.mark.skipif(os.name != "posix", reason="POSIX CLI bindings")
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
            async with (
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
                await client.initialize()
                assert {t.name for t in (await client.list_tools()).tools} == {
                    "dispatch_info",
                    "dispatch_verify",
                    "submit_task",
                    "run_task",
                    "start_task",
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
                background = (
                    await client.call_tool("submit_task", {**args, "key": "background"})
                ).structuredContent
                bg_id = background["task_id"]
                reply = await client.call_tool("start_task", {"task_id": bg_id})
                if not info["background_supported"]:
                    assert reply.isError and "background_host_restricted" in reply.content[0].text
                    reply = await client.call_tool("run_task", {"task_id": bg_id})
                assert not reply.isError
                claimed = reply.structuredContent
                assert claimed["attempts"] == 1 and claimed["state"] in ("running", "accepted")
                run = (await client.call_tool("run_task", lookup)).structuredContent
                assert run["state"] == "accepted" and run["attempts"] == 1
                assert run["token_summary"] == "本地工具 0 Token"
            async with (
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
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
                bg = (
                    await client.call_tool(
                        "inspect_task", {"task_id": bg_id, "include_artifact": True}
                    )
                ).structuredContent
                assert bg["state"] == "accepted" and bg["untrusted_artifact"] == "2"
                assert (await client.call_tool("start_task", {"task_id": bg_id})).isError

    asyncio.run(scenario())


@pytest.mark.parametrize("registry", [True, False])
def test_scoped_vision_metadata_only_and_cross_image_refusal(tmp_path, registry):
    import base64

    from agent_dispatch.registry import load_registry, register
    from agent_dispatch.selection import Selection
    from agent_dispatch.vision import _snapshot
    from agent_dispatch.worker import read_config

    # A synthetic 1x1 PNG. Use two different operator-provided region hints.
    encoded = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    raw = base64.b64decode(encoded)
    img = _snapshot(raw, "show-private-region")
    other = _snapshot(raw, "different-region")
    examples = Path(__file__).resolve().parents[1] / "examples"
    binding_file = examples / "api.binding.json"
    b = read_binding(binding_file)
    profile = read_config(examples / "profile.json")
    profile["routes"][1]["capabilities"].append("vision")
    args = {"binding": b}
    if registry:
        p = tmp_path / "p"
        p.write_text(json.dumps(profile))
        r = tmp_path / "reg"
        register(p, [binding_file], r)
        args = {"selection": Selection(load_registry(r), b.pool, "vision"), "binding": None}
    q = Queue(tmp_path / "queue")
    with patch.dict("os.environ", {b.key_env: "synthetic-secret"}):
        with pytest.raises(ValueError, match="vision_image_required"):
            DispatchTools(q, profile, "vision", **args)
        tools = DispatchTools(q, profile, "vision", vision=img, **args)
        info = tools.dispatch_info()
        assert info["requires_review"] and "region_sha256" in info["vision"]
        result = tools.submit_task("a", "Which color?")
        assert "show-private-region" not in str(info) + str(result)
        assert encoded not in str(info) + str(result)
        task = result["task_id"]
        assert tools.inspect_task(task)["state"] == "pending"
        foreign = DispatchTools(q, profile, "vision", vision=other, **args)
        with pytest.raises(ValueError, match="unknown_task"):
            asyncio.run(foreign.start_task(task))
        assert not q.pools()
