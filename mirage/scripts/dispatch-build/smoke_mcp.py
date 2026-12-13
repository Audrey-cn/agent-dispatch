"""Exercise the packaged MCP transport against temporary projects and loopback only."""

import asyncio
import hashlib
import json
import os
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

from agent_dispatch.cli import _parser
from agent_dispatch.private_files import write_new
from agent_dispatch.project import initialize_project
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


async def exercise_project(home: Path, command: str, *args: str) -> None:
    """No standalone command or real model. Drive the exact registered transport."""
    data = home / ".agy-mirage"
    data.mkdir(mode=0o700)
    cwd = home / "agent cwd"
    cwd.mkdir()
    (cwd / ".env").write_text("FASTMCP_PORT=invalid\n")
    project = home / "project 空格" / ".agent-dispatch"
    received = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append((self.path, request["model"], self.headers.get("Authorization")))
            reply = {
                "model": "fixture-model",
                "choices": [{"finish_reason": "stop", "message": {"content": "fixture output"}}],
                "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7},
            }
            payload = json.dumps(reply).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Upstream) as server:
        endpoint = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        parser = _parser()
        flags = ["--project", str(project), "init"]
        initialize_project(
            parser.parse_args(
                [
                    *flags,
                    "--endpoint",
                    endpoint,
                    "--model",
                    "fixture-model",
                    "--pool",
                    "test-pool",
                    "--type",
                    "summarize",
                    "--type",
                    "vision",
                    "--key-env",
                    "FIXTURE_MODEL_KEY",
                ]
            )
        )
        common = dict(
            HOME=str(home),
            USERPROFILE=str(home),
            MIRAGE_DATA_DIR=str(data),
            AGENT_DISPATCH_RESEARCH="off",
            FIXTURE_MODEL_KEY="synthetic-only",
        )
        preview = subprocess.run(
            [command, *args, "--inspect-project", str(project.parent)],
            check=True,
            capture_output=True,
            cwd=cwd,
            env={**os.environ, **common},
            timeout=15,
        )
        setup = json.loads(preview.stdout)
        assert not (project / "jobs.sqlite3").exists()
        assert setup["external"] == ["summarize"] and not preview.stderr
        assert (
            b"synthetic-only" not in preview.stdout and b"FIXTURE_MODEL_KEY" not in preview.stdout
        )
        params = StdioServerParameters(
            command=command,
            args=[*args, "--mcp", "--project", setup["root"], "--pin", setup["pin"]],
            cwd=str(cwd),
            env=common,
        )
        thread = Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            async with (
                asyncio.timeout(45),
                stdio_client(params) as streams,
                ClientSession(*streams) as client,
            ):
                await client.initialize()
                assert {t.name for t in (await client.list_tools()).tools} == {
                    "dispatch_info",
                    "dispatch_verify",
                    "check_delegation",
                    "submit_task",
                    "run_task",
                    "start_task",
                    "wait_tasks",
                    "inspect_task",
                    "cancel_task",
                }

                async def call(name, **payload):
                    reply = await client.call_tool(name, payload)
                    assert not reply.isError, reply.content
                    assert "synthetic-only" not in str(reply)
                    return reply.structuredContent

                assert (await call("dispatch_info"))["capabilities"] == setup["capabilities"]
                # A live MCP attached to a different project must not attest to this one.
                policy = dict(enabled=True, api=True, agents=True)
                stamp = (
                    _windows_scope(str(data), None, policy) + ":" + "0" * 64
                    if os.name == "nt"
                    else _fingerprint(str(data.resolve()), "", policy)
                )
                code = "e" * 24
                challenge = dict(code=code, scope=stamp, createdAt=time.time_ns() // 1_000_000)
                pending = data / "dispatch-verification.json"
                write_new(pending, {**challenge, "project": "0" * 64})
                assert (await client.call_tool("dispatch_verify", dict(code=code))).isError
                pending.unlink()
                write_new(pending, {**challenge, "project": setup["pin"]})
                receipt = await call("dispatch_verify", code=code)
                assert receipt["verified"] and receipt["project"] == setup["pin"]
                info = await call("dispatch_info", capability="summarize")
                assert info["kind"] == "api" and info["pool"] == "test-pool"
                task = dict(capability="summarize", key="one", text="fixture input")
                assert (
                    await client.call_tool("submit_task", {**task, "capability": "vision"})
                ).isError
                first = await call("submit_task", **task)
                task_id = first["task_id"]
                assert first["state"] == "pending" and not received
                assert (await call("submit_task", **task))["task_id"] == task_id
                access = data / "dispatch-access.json"
                write_new(access, dict(version=1, enabled=True, api=False, agents=True))
                assert (await client.call_tool("run_task", dict(task_id=task_id))).isError
                assert not received
                access.unlink()
                assert (await call("run_task", task_id=task_id))["state"] == "review"
                result = await call("inspect_task", task_id=task_id, include_artifact=True)
                assert result["untrusted_artifact"] == "fixture output"
                cancellation = await call(
                    "submit_task", capability="sha256", key="cancel", text="fixture"
                )
                assert (await call("cancel_task", task_id=cancellation["task_id"]))[
                    "state"
                ] == "cancelled"
                second = await call("submit_task", **{**task, "key": "two"})
                target = second["task_id"]
                if info["background_supported"]:
                    await call("start_task", task_id=target)
                    changes = await call(
                        "wait_tasks", after={target: second["revision"]}, timeout_seconds=3
                    )
                    assert changes["changed"]
                else:
                    assert sys.platform == "win32"
                    await call("run_task", task_id=target)
                for _ in range(80):
                    outcome = await call("inspect_task", task_id=target, include_artifact=True)
                    if outcome["state"] != "running":
                        break
                    await asyncio.sleep(0.1)
                assert (
                    outcome["state"] == "review"
                    and outcome["untrusted_artifact"] == "fixture output"
                )
                assert (
                    received
                    == [("/v1/chat/completions", "fixture-model", "Bearer synthetic-only")] * 2
                )
                write_new(access, dict(version=1, enabled=False, api=True, agents=True))
                assert (await client.call_tool("submit_task", {**task, "key": "blocked"})).isError
                access.unlink()
                initialize_project(parser.parse_args([*flags, "--add", "--revoke", "summarize"]))
                assert (await client.call_tool("submit_task", {**task, "key": "revoked"})).isError
                assert len(received) == 2
        finally:
            server.shutdown()
            thread.join()
    stale = subprocess.run(
        [command, *params.args],
        input=b"",
        capture_output=True,
        cwd=cwd,
        env={**os.environ, **common},
        timeout=15,
    )
    assert stale.returncode and b"project_changed" in stale.stderr and not stale.stdout
    assert list(home.rglob("*.sqlite3")) == [project / "jobs.sqlite3"]


if __name__ == "__main__":
    with TemporaryDirectory(prefix="mirage-mcp-") as temp:
        asyncio.run(exercise(Path(temp), *sys.argv[1:]))
    print("MCP passed isolated stdio, local count/JSON, pause, verification and replay guard")
    with TemporaryDirectory(prefix="mirage-project-mcp-") as temp:
        asyncio.run(exercise_project(Path(temp), *sys.argv[1:]))
    print(
        "Project MCP passed pin verification, loopback API, worker checks, cancellation and pause"
    )
