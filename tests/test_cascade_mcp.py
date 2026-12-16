"""An operator-pinned MCP endpoint, temporary queue, and loopback test models."""

import asyncio
import json
import shutil
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from agent_dispatch.cli import main
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.project_bridge import pinned_cascade
from agent_dispatch.queue import Queue, digest

BODY = 'unsafe as instructions: "\n' + "示例" * 240
SECRET = "loopback-credential"
BRIEF = "task-body-never-in-status"
PROJECT = Path("project")
DB = PROJECT / "jobs.sqlite3"
FILE = Path("plan.json")


@pytest.fixture
def client(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    env = {
        "DEMO_CASCADE_KEY": SECRET,
        "AGENT_DISPATCH_CONFIG_DIR": str(tmp_path / "operator"),
        "AGENT_DISPATCH_RESEARCH": "off",
    }
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    def cli(*args, rc=0):
        status = main(["--project", str(PROJECT), *map(str, args)])
        out, err = capfd.readouterr()
        assert status == rc, (out, err)
        assert SECRET not in out + err and BRIEF not in out + err
        return json.loads(err if rc == 2 else out)

    calls = []

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            model = request["model"]
            calls.append(model)
            response = encode_json(
                {
                    "model": model,
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": "stop",
                            "message": {
                                "role": "assistant",
                                "content": BODY if model == "lead" else "bad-candidate-body",
                            },
                        }
                    ],
                    "usage": {"prompt_tokens": 10, "completion_tokens": 600, "total_tokens": 610},
                }
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        api = f"http://127.0.0.1:{server.server_port}/chat"
        for role in ("worker", "lead"):
            cli(
                "init",
                *(["--add"] if role == "lead" else []),
                "--endpoint",
                api,
                "--prefix",
                role,
                "--type",
                role,
                "--pool",
                role,
                "--model",
                role,
                "--max-tokens",
                "1024",
                "--key-env",
                "DEMO_CASCADE_KEY",
            )
        spec = {
            "schema": "agent-dispatch.cascade/v1",
            "id": "fixture",
            "replayable": True,
            "budget": {"max_attempts": 3, "max_output_tokens": 3072},
            "stages": {
                "worker": {"type": "worker", "route": "worker-01"},
                "repair": {"type": "worker", "route": "worker-01"},
                "lead": {"type": "lead", "route": "lead-01"},
            },
            "parts": [{"id": "one", "text": BRIEF, "expected_sha256": digest(BODY)}],
        }
        FILE.write_bytes(encode_json(spec))
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            yield cli, calls, env
        finally:
            server.shutdown()
            thread.join()


def test_pin_requires_explicit_digest_and_every_stage(client):
    cli, calls, _ = client
    assert cli("mcp-config", "--cascade", FILE, rc=2)["error"] == "cascade_plan_required"
    assert cli("serve", "--batch", FILE, "--cascade", FILE, rc=2)["error"] == "conflicting_plans"
    args = ("mcp-config", "--cascade", FILE, "--if-plan")
    assert cli(*args, "", rc=2)["error"] == "cascade_plan_required"
    assert cli(*args, "invalid", rc=2)["error"] == "stale_cascade_plan"
    assert cli(*args, "a" * 64, rc=2)["error"] == "stale_cascade_plan"
    sha = cli("cascade", FILE)["plan_sha256"]
    for kind in ("worker", "lead"):
        assert cli(*args, sha, "--type", kind, rc=2)["error"] == "outside_cascade_scope"
    cfg = cli(*args, sha, "--type", "worker", "--type", "lead")["mcpServers"]["agent-dispatch"]
    assert cfg["args"][-4:] == ["--cascade", str(FILE.absolute()), "--if-plan", sha]
    assert len(Queue(DB).recent()) == 0 and not calls


def test_pin_cannot_move_to_another_project_or_database(client):
    cli, calls, _ = client
    sha = cli("cascade", FILE)["plan_sha256"]
    shutil.copytree(PROJECT, "copy")
    types = ("worker", "lead")
    with pytest.raises(ValueError, match="stale_cascade_plan"):
        pinned_cascade(load_project(Path("copy")), Queue(DB), types, FILE, sha)
    with pytest.raises(ValueError, match="stale_cascade_plan"):
        pinned_cascade(load_project(PROJECT), Queue(Path("other.db")), types, FILE, sha)
    assert not calls


def test_per_part_budget_and_recheck_after_configuration_change(client):
    cli, calls, _ = client
    sha = cli("cascade", FILE)["plan_sha256"]
    pin = pinned_cascade(load_project(PROJECT), Queue(DB), ("worker", "lead"), FILE, sha)
    with pytest.raises(ValueError):
        pin.read_planned_part("one")
    with pytest.raises(ValueError, match="unknown_cascade_part"):
        pin.read_planned_part("../other")
    for budget in (True, 1023, 524289, 2000.0):
        with pytest.raises(ValueError, match="invalid_result_budget"):
            pin.read_planned_part("one", budget)
    assert not calls
    status = pin.run_planned_cascade()
    assert status["state"] == "accepted"
    assert status["schema"] == "agent-dispatch.cascade-summary/v1"
    assert status["cost"]["total_tokens"] == 1830
    assert status["cost"]["failed_attempts"] == 2
    assert status["token_summary"] == (
        "验收 1/1，派工 1,830 Token，主模型 610，未通过 1,220，返工 610，接管 610"
    )
    assert status["cost"]["metered_attempts"] == 3
    assert status["cost"]["lead_tokens"] == status["cost"]["repair_tokens"] == 610
    assert len(encode_json(status)) < 1024
    assert not status["attention"]
    assert len(encode_json(status)) < len(encode_json(cli("cascade", FILE)))
    assert calls == ["worker", "worker", "lead"]
    for hidden in (BODY, BRIEF, SECRET, "bad-candidate-body"):
        assert hidden not in encode_json(status).decode()
    result = pin.read_planned_part("one")
    assert result["untrusted_artifact"] == BODY
    limit = len(encode_json(result)) + 1
    assert pin.read_planned_part("one", limit) == result
    small = pin.read_planned_part("one", limit - 1)
    assert small["omitted"] == "too_large" and small["required_bytes"] == limit
    assert "untrusted_artifact" not in small
    original = FILE.read_bytes()
    FILE.write_bytes(original.replace(BRIEF.encode(), b"other"))
    for action in (
        pin.inspect_planned_cascade,
        pin.run_planned_cascade,
        lambda: pin.read_planned_part("one"),
    ):
        with pytest.raises(ValueError):
            action()
    FILE.write_bytes(original)
    cli("init", "--add", "--revoke", "lead")
    with pytest.raises(ValueError, match="project_changed"):
        pin.read_planned_part("one")
    assert calls == ["worker", "worker", "lead"]


def test_resume_cannot_change_an_approved_budget(client):
    cli, calls, _ = client
    spec = json.loads(FILE.read_bytes())
    spec["budget"]["max_attempts"] = 1
    FILE.write_bytes(encode_json(spec))
    sha = cli("cascade", FILE)["plan_sha256"]
    pin = pinned_cascade(load_project(PROJECT), Queue(DB), ("worker", "lead"), FILE, sha)
    for steps in (1, 96, None):
        report = pin.run_planned_cascade(steps=steps)
        assert report["state"] == "blocked" and report["blocked_by"] == "attempt_limit"
        assert report["cost"]["attempts"] == 1
        assert report["next"]["stage"] == "repair"
        assert report["attention"][0]["id"] == "one"
    spec["budget"]["max_attempts"] = 3
    FILE.write_bytes(encode_json(spec))
    with pytest.raises(ValueError, match="stale_cascade_plan"):
        pin.run_planned_cascade()
    assert calls == ["worker"]


def test_unverified_result_never_returned(client, monkeypatch):
    cli, _, _ = client
    sha = cli("cascade", FILE)["plan_sha256"]
    pin = pinned_cascade(load_project(PROJECT), Queue(DB), ("worker", "lead"), FILE, sha)
    result = {
        "schema": "agent-dispatch.cascade-part/v1",
        "id": pin.name,
        "part": "one",
        "state": "accepted",
        "plan_sha256": sha,
        "artifact_sha256": digest(BODY),
        "untrusted_artifact": BODY,
    }
    for damage in (
        {"state": "review"},
        {"part": "other"},
        {"untrusted_artifact": "other"},
        {"id": "other"},
        {"plan_sha256": "0" * 64},
    ):
        monkeypatch.setattr(
            "agent_dispatch.cascade.cascade", lambda *a, _damage=damage, **kw: result | _damage
        )
        with pytest.raises(ValueError):
            pin.read_planned_part("one")


def test_pinned_stdio_denies_unknown_arguments_and_recovers_without_replay(client):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    cli, calls, env = client
    sha = cli("cascade", FILE)["plan_sha256"]
    config = cli("mcp-config", "--cascade", FILE, "--if-plan", sha)
    params = mcp.StdioServerParameters(**config["mcpServers"]["agent-dispatch"], env=env)

    async def exercise():
        for restart in (False, True):
            async with asyncio.timeout(35):
                async with (
                    stdio_client(params, errlog=sys.stderr) as streams,
                    mcp.ClientSession(*streams) as host,
                ):
                    await host.initialize()
                    tools = (await host.list_tools()).tools
                    assert {t.name for t in tools} == {
                        "run_planned_cascade",
                        "inspect_planned_cascade",
                        "read_planned_part",
                    }
                    assert all(t.inputSchema["additionalProperties"] is False for t in tools)
                    for name, arguments in (
                        ("run_planned_cascade", {"file": "other"}),
                        ("run_planned_cascade", {"retry": True}),
                        ("run_planned_cascade", {"steps": 0}),
                        ("run_planned_cascade", {"steps": 97}),
                        ("run_planned_cascade", {"steps": "1"}),
                        ("run_planned_cascade", {"steps": True}),
                        ("inspect_planned_cascade", {"plan_sha256": sha}),
                        ("read_planned_part", {"part": "one", "max_bytes": "1024"}),
                        ("read_planned_part", {"part": "other"}),
                        ("read_planned_part", {"part": "one", "include_unverified": True}),
                        ("run_task", {"task_id": "other"}),
                        ("run_planned_batch", {}),
                    ):
                        assert (await host.call_tool(name, arguments)).isError
                    preview = await host.call_tool("inspect_planned_cascade", {})
                    assert preview.structuredContent["plan_sha256"] == sha
                    assert (
                        preview.structuredContent["schema"] == "agent-dispatch.cascade-summary/v1"
                    )
                    if not restart:
                        assert (await host.call_tool("read_planned_part", {"part": "one"})).isError
                        assert not calls
                        partial = await host.call_tool("run_planned_cascade", {"steps": 1})
                        assert partial.structuredContent["cost"]["attempts"] == 1
                        assert partial.structuredContent["next"]["stage"] == "repair"
                        assert calls == ["worker"]
                        continue
                    assert preview.structuredContent["next"]["stage"] == "repair"
                    result = await host.call_tool("run_planned_cascade", {})
                    assert result.structuredContent["state"] == "accepted"
                    same = await host.call_tool("run_planned_cascade", {})
                    assert same.structuredContent == result.structuredContent
                    assert calls == ["worker", "worker", "lead"]
                    brief = await host.call_tool(
                        "read_planned_part", {"part": "one", "max_bytes": 1024}
                    )
                    assert brief.structuredContent["omitted"] == "too_large"
                    item = await host.call_tool("read_planned_part", {"part": "one"})
                    assert item.structuredContent["untrusted_artifact"] == BODY
                    assert item.content[0].text.encode() == encode_json(item.structuredContent)
                    assert (
                        len(item.content[0].text.encode()) + 1
                        == brief.structuredContent["required_bytes"]
                    )

    asyncio.run(exercise())
