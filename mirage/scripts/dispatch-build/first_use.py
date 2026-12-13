"""Exercise exactly the server entry produced by the disposable Claude profile."""

import asyncio
import json
import sys
from pathlib import Path

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def main() -> None:
    directory = Path(sys.argv[1])
    home = directory / "agent-sandbox"
    servers = json.loads((home / ".claude.json").read_text())["mcpServers"]
    (entry,) = servers.values()
    params = StdioServerParameters(
        command=entry["command"],
        args=entry["args"],
        env={"HOME": str(home), "MIRAGE_DATA_DIR": str(directory)},
    )
    async with (
        asyncio.timeout(40),
        stdio_client(params) as streams,
        ClientSession(*streams) as client,
    ):
        await client.initialize()

        async def call(name, **args):
            reply = await client.call_tool(name, args)
            assert not reply.isError, name
            return reply.structuredContent

        check = await call("dispatch_verify", code=sys.argv[2])
        assert check["project"] == entry["args"][4]
        assert (await client.call_tool("dispatch_verify", {"code": sys.argv[2]})).isError
        task = dict(key="first", capability="summarize", text="synthetic first task")
        assert (await client.call_tool("submit_task", {**task, "capability": "review"})).isError
        submitted = await call("submit_task", **task)
        target = dict(task_id=submitted["task_id"])
        await call("run_task", **target)
        result = await call("inspect_task", include_artifact=True, **target)
        assert result["state"] == "review" and result["untrusted_artifact"] == "verified task", result["state"]
        print("verified")


if __name__ == "__main__":
    asyncio.run(main())
