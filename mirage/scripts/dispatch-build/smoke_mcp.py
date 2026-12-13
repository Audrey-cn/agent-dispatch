"""Check the packaged MCP transport in a clean user home with no project or network."""

import asyncio
import hashlib
import json
import os
import sys
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from agent_dispatch.private_files import write_new
from agent_dispatch.verification import _fingerprint, _windows_scope


async def exercise(home: Path, command: str, *args: str) -> None:
    data = home / ".agy-mirage"
    cwd = home / "unrelated project"
    cwd.mkdir()
    # FastMCP normally reads .env from cwd. This invalid setting must never reach the SDK.
    (cwd / ".env").write_text("FASTMCP_PORT=not-a-port\n")
    before = list(cwd.iterdir())
    params = StdioServerParameters(
        command=command,
        args=[*args, "--mcp"],
        cwd=str(cwd),
        env={"HOME": str(home), "USERPROFILE": str(home)},
    )
    async with (
        asyncio.timeout(30),
        stdio_client(params) as streams,
        ClientSession(*streams) as client,
    ):
        await client.initialize()
        assert {t.name for t in (await client.list_tools()).tools} == {
            "dispatch_info",
            "dispatch_verify",
            "submit_task",
            "run_task",
            "inspect_task",
            "cancel_task",
        }

        async def call(name: str, **payload):
            reply = await client.call_tool(name, payload)
            assert not reply.isError, reply.content
            return reply.structuredContent

        assert (await call("dispatch_info"))["capabilities"] == ["count", "json"]
        assert (await call("dispatch_info", capability="count"))["kind"] == "local"
        for capability, text, expected in (
            ("count", "first\n\nsecond", "2"),
            ("json", '{"b":2, "a":1}', '{"a":1,"b":2}'),
        ):
            task = await call("submit_task", capability=capability, key=capability, text=text)
            task_id = task["task_id"]
            assert (await call("run_task", task_id=task_id))["state"] == "accepted"
            result = await call("inspect_task", task_id=task_id, include_artifact=True)
            assert result["untrusted_artifact"] == expected

        blocked = dict(capability="summarize", key="blocked", text="fixture")
        assert (await client.call_tool("submit_task", blocked)).isError
        paused = dict(version=1, enabled=False, api=False, agents=False)
        access = data / "dispatch-access.json"
        write_new(access, paused)
        blocked["capability"] = "count"
        assert (await client.call_tool("submit_task", blocked)).isError

        # A paused installation can still check its connection. No model is invoked.
        st = access.stat()
        if os.name == "nt":
            scope = _windows_scope(str(data), st.st_mtime_ns, paused) + ":" + "0" * 64
        else:
            scope = _fingerprint(str(data.resolve()), f"{st.st_mtime_ns}:{st.st_ino}", paused)
        code = "f" * 24
        write_new(
            data / "dispatch-verification.json",
            dict(code=code, scope=scope, createdAt=time.time_ns() // 1_000_000),
        )
        check = await call("dispatch_verify", code=code, agent="codex")
        assert check["verified"] and not check["access"]["enabled"]
        path = data / f"dispatch-verified-{hashlib.sha256(code.encode()).hexdigest()}.json"
        assert json.loads(path.read_bytes())["source"] == "mcp"
        assert (await client.call_tool("dispatch_verify", {"code": code})).isError

    assert list(cwd.iterdir()) == before
    assert list(home.rglob("*.sqlite3")) == [data / "dispatch-mcp" / "mirage-dispatch.sqlite3"]


if __name__ == "__main__":
    with TemporaryDirectory(prefix="mirage-mcp-") as temp:
        asyncio.run(exercise(Path(temp), *sys.argv[1:]))
    print("MCP passed isolated stdio, local count/JSON, pause, verification and replay guard")
