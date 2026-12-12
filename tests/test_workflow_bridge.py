"""Closed MCP endpoint for a single operator-pinned workflow."""

import asyncio
import json
import sys
from pathlib import Path

import pytest

from agent_dispatch.cli import main
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue
from agent_dispatch.workflow_bridge import pinned_workflow

EXAMPLE = Path(__file__).resolve().parents[1] / "examples/workflow.json"
PROJECT = Path("lab")
FILE = Path("flow.json")


@pytest.fixture
def flow(monkeypatch, tmp_path, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "conf"))

    def cli(*args, rc=0):
        code = main(["--project", str(PROJECT), *map(str, args)])
        out, err = capfd.readouterr()
        assert code == rc, (out, err)
        return json.loads(err if rc == 2 else out)

    cli("init")
    FILE.write_bytes(EXAMPLE.read_bytes())
    sha = cli("workflow", FILE)["plan_sha256"]
    project = load_project(PROJECT)
    q = Queue(PROJECT / "jobs.sqlite3")

    def pin():
        return pinned_workflow(project, q, ("count", "sha256", "unique-lines"), FILE, sha)

    return cli, sha, pin


def test_pinned_workflow_no_unapproved_paths_or_scope(flow):
    cli, sha, pin = flow
    for extra, err in [
        ([], "workflow_plan_required"),
        (["--if-plan", "1" * 64], "stale_workflow_plan"),
        (["--if-plan", sha, "--type", "count"], "outside_workflow_scope"),
        (["--batch", FILE, "--if-plan", sha], "conflicting_plans"),
        (["--optimize", FILE, "--if-plan", sha], "conflicting_plans"),
        (["--cascade", FILE, "--if-plan", sha], "conflicting_plans"),
    ]:
        assert err in str(cli("mcp-config", "--workflow", FILE, *extra, rc=2))
    guard = pin()
    assert guard.inspect_planned_workflow()["state"] == "preview"
    with pytest.raises(ValueError):
        guard.run_planned_workflow(True)
    assert guard.run_planned_workflow(1)["accepted"] == 1
    with pytest.raises(ValueError):
        guard.read_planned_node("modules")
    assert guard.run_planned_workflow()["state"] == "accepted"
    assert guard.read_planned_node("count")["untrusted_artifact"] == "2"
    for value in (True, 0, 9999999):
        with pytest.raises(ValueError):
            guard.read_planned_node("count", value)
    with pytest.raises(ValueError):
        guard.read_planned_node("unknown")
    FILE.write_bytes(encode_json(dict(json.loads(FILE.read_bytes()), id="new")))
    with pytest.raises(ValueError, match="stale_workflow_plan"):
        guard.run_planned_workflow()
    FILE.unlink()
    with pytest.raises(ValueError, match="stale_workflow_plan"):
        guard.read_planned_node("count")


def test_real_stdio_reconnect(flow):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    cli, sha, _ = flow
    cfg = cli("mcp-config", "--workflow", FILE, "--if-plan", sha)
    params = mcp.StdioServerParameters(**cfg["mcpServers"]["agent-dispatch"])

    async def exercise():
        for restart in (False, True):
            async with (
                asyncio.timeout(30),
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as session,
            ):
                await session.initialize()
                methods = (await session.list_tools()).tools
                assert {t.name for t in methods} == {
                    "inspect_planned_workflow",
                    "run_planned_workflow",
                    "read_planned_node",
                }
                assert all(not t.inputSchema["additionalProperties"] for t in methods)
                error = await session.call_tool("run_planned_workflow", {"file": "elsewhere"})
                assert error.isError
                status = await session.call_tool("inspect_planned_workflow", {})
                assert "alpha" not in str(status.content)
                assert status.structuredContent["accepted"] == (3 if restart else 0)
                run = await session.call_tool("run_planned_workflow", {})
                assert run.structuredContent["state"] == "accepted"
                body = await session.call_tool("read_planned_node", {"node": "count"})
                assert body.structuredContent["untrusted_artifact"] == "2"

    asyncio.run(exercise())
    assert cli("tokens", "--json")["attempts"] == 3
