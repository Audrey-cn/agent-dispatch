"""Short-lived local workers. Child processes only call synthetic loopback fixtures."""

import asyncio
import json
import os
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pytest

from agent_dispatch.background import start_task
from agent_dispatch.bridge import DispatchTools
from agent_dispatch.queue import Job, Queue, digest
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection
from agent_dispatch.worker import LOCAL_PROFILE, prepare_text, read_binding, read_config

EX = Path(__file__).resolve().parents[1] / "examples"
KEY = "EXAMPLE_DISPATCH_TOKEN"
SECRET = "fixture-only-secret"
PRIVATE = "fixture-only-task-brief"
POOL = "demo-pool"


def wait_for(q, task, state, timeout=8):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        record = q.inspect(task)
        if record["state"] == state:
            return record
        time.sleep(0.025)
    pytest.fail(f"expected {state}, got {record['state']} ({record['events'][-1]['reason']})")


@pytest.fixture
def service(tmp_path, monkeypatch):
    release = threading.Event()
    called = threading.Event()
    requests = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert self.headers["Authorization"] == "Bearer " + SECRET
            assert req["messages"][-1]["content"] == PRIVATE
            requests.append(req)
            called.set()
            release.wait(12)
            response = {
                "model": req["model"],
                "choices": [{"finish_reason": "stop", "message": {"content": "OK"}}],
            }
            body = json.dumps(response).encode()
            try:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            except OSError:
                pass

    monkeypatch.setenv(KEY, SECRET)
    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        path = tmp_path / "binding.json"
        binding = read_config(EX / "api.binding.json")
        binding.update(endpoint=f"http://127.0.0.1:{server.server_port}/v1/chat/completions")
        path.write_text(json.dumps(binding))
        q = Queue(tmp_path / "jobs.db")
        reg = tmp_path / "registry.json"
        register(EX / "profile.json", [path], reg)
        selection = Selection(load_registry(reg), POOL, "summarize")

        def submit(key="key"):
            return q.submit(
                prepare_text(
                    text=PRIVATE,
                    key=key,
                    profile=read_config(EX / "profile.json"),
                    capability="summarize",
                    pool=POOL,
                    binding=read_binding(path),
                    expected_sha256=digest("OK"),
                )
            )

        t = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        t.start()
        try:
            yield SimpleNamespace(
                q=q,
                path=path,
                reg=reg,
                release=release,
                called=called,
                requests=requests,
                submit=submit,
                selection=selection,
            )
        finally:
            release.set()
            server.shutdown()
            t.join(timeout=2)


def test_claim_only_once_even_for_concurrent_host_starts(tmp_path):
    q = Queue(tmp_path / "jobs")
    t = q.submit(Job("id", PRIVATE, "count", "local-count", "local"))
    other = q.submit(Job("id2", PRIVATE, "count", "local-count", "local"))

    def start():
        try:
            return start_task(q, t)
        except ValueError as e:
            return str(e)

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: start(), range(2)))
    assert "not_pending" in results
    result = next(r for r in results if isinstance(r, dict))
    assert result["schema"] == "agent-dispatch.receipt/v1" and result["attempts"] == 1
    assert PRIVATE not in str(result)
    assert len(wait_for(q, t, "accepted")["attempts"]) == 1
    assert not q.inspect(other)["attempts"]


def test_parent_exit_does_not_close_worker_or_inherit_stdio(service):
    t = service.submit()
    command = [
        sys.executable,
        "-m",
        "agent_dispatch",
        "--db",
        str(service.q.path),
        "start",
        t,
        "--binding",
        str(service.path),
    ]
    host = subprocess.run(
        command, stdin=subprocess.DEVNULL, capture_output=True, timeout=7, check=True
    )
    record = json.loads(host.stdout)
    assert record["state"] == "running" and record["attempts"] == 1
    assert (
        not host.stderr
        and PRIVATE.encode() not in host.stdout
        and SECRET.encode() not in host.stdout
    )
    assert service.called.wait(3)
    reopened = Queue(service.q.path)
    assert reopened.inspect(t)["state"] == "running"
    second = service.submit("waiting")
    with pytest.raises(ValueError, match="pool_busy"):
        start_task(reopened, second, binding=service.path)
    assert not reopened.inspect(second)["attempts"]
    service.release.set()
    assert wait_for(reopened, t, "accepted")["artifact_sha256"] == digest("OK")
    assert len(service.requests) == 1 and reopened.pools()[0]["held"] == 0


def test_cancel_and_reconcile_no_replay(service):
    t = service.submit()
    record = start_task(service.q, t, binding=service.path)
    assert record["next_action"] == "wait" and service.called.wait(3)
    service.q.cancel(t)
    record = wait_for(service.q, t, "uncertain")
    assert service.q.pools()[0]["held"] == 1
    with pytest.raises(ValueError, match="not_pending"):
        start_task(service.q, t, binding=service.path)
    assert len(service.requests) == 1
    service.release.set()
    service.q.resolve(t, record["attempts"][0]["attempt_id"])
    assert service.q.pools()[0]["held"] == 0


def test_binding_and_preflight_failure_never_reserve_or_launch(service, monkeypatch):
    t = service.submit()
    with patch("agent_dispatch.background.subprocess.Popen") as launch:
        with pytest.raises(ValueError, match="binding_mismatch"):
            start_task(service.q, t, binding=EX / "api.binding.json")
        with pytest.raises(ValueError, match="binding_mismatch"):
            start_task(service.q, t)
        with pytest.raises(ValueError, match="conflicting_selection"):
            start_task(service.q, t, registry=service.reg, binding=service.path)
        monkeypatch.delenv(KEY)
        with pytest.raises(ValueError, match="missing_credential"):
            start_task(service.q, t, binding=service.path)
        launch.assert_not_called()
    assert not service.q.pools() and not service.called.is_set()


def test_explicit_environment_and_no_credentials_in_process_arguments(service, monkeypatch):
    monkeypatch.setenv("UNRELATED", "unrelated-sentinel")
    service.release.set()
    t = service.submit()
    with patch("agent_dispatch.background.subprocess.Popen", wraps=subprocess.Popen) as launch:
        start_task(service.q, t, binding=service.path)
        args, kwargs = launch.call_args
        assert kwargs["close_fds"] is True
        assert "UNRELATED" not in kwargs["env"]
        assert all(
            s not in str(args) + str(kwargs) for s in [SECRET, PRIVATE, "unrelated-sentinel"]
        )
        assert "-I" in args[0]
    wait_for(service.q, t, "accepted")


def test_registry_required_and_fingerprint_checked(service):
    q = service.q
    t = service.selection.submit(q, key="a", text=PRIVATE, expected_sha256=digest("OK"))
    with pytest.raises(ValueError, match="registry_required"):
        start_task(q, t, binding=service.path)
    save = service.path.read_bytes()
    service.path.write_bytes((EX / "api.binding.json").read_bytes())
    with pytest.raises(ValueError, match="registration_changed"):
        start_task(q, t, registry=service.reg)
    assert not q.pools()
    service.path.write_bytes(save)
    service.release.set()
    assert start_task(q, t, registry=service.reg)["attempts"] == 1
    wait_for(q, t, "accepted")


def test_mcp_background_keeps_identity_and_registry_guard(service, monkeypatch):
    monkeypatch.setattr("agent_dispatch.bridge._allows_background", lambda: True)
    q = service.q
    tools = DispatchTools(q, {}, "summarize", None, selection=service.selection)
    t = tools.submit_task("a", PRIVATE)["task_id"]
    other = service.submit()
    with pytest.raises(ValueError, match="unknown_task"):
        asyncio.run(tools.start_task(other))
    foreign = DispatchTools(q, LOCAL_PROFILE, "count", None)
    with pytest.raises(ValueError, match="unknown_task"):
        asyncio.run(foreign.start_task(t))
    saved = service.reg.read_bytes()
    data = read_config(service.reg)
    data["profile"]["routes"][1]["enabled"] = False
    service.reg.write_text(json.dumps(data))
    with pytest.raises(ValueError, match="registry_changed"):
        asyncio.run(tools.start_task(t))
    assert not q.pools()
    service.reg.write_bytes(saved)
    started = asyncio.run(tools.start_task(t))
    assert started["attempts"] == 1 and started["state"] == "running"
    assert service.called.wait(3)
    service.release.set()
    wait_for(q, t, "review")
    assert tools.inspect_task(t, True)["untrusted_artifact"] == "OK"


def test_launch_and_unconfirmed_ack_errors_are_distinct(tmp_path):
    q = Queue(tmp_path / "q")
    t = q.submit(Job("a", "private", "count", "local-count", "local"))
    with patch("agent_dispatch.background.subprocess.Popen", side_effect=OSError("private")):
        with pytest.raises(ValueError, match="background_unavailable"):
            start_task(q, t)
    with patch("agent_dispatch.background.sys.executable", str(tmp_path / "missing")):
        with pytest.raises(ValueError, match="background_unavailable"):
            start_task(q, t)
    assert not q.inspect(t)["attempts"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX CLI")
def test_supervised_cli_gets_only_its_own_credentials(tmp_path, monkeypatch):
    q = Queue(tmp_path / "q")
    cfg = read_config(EX / "cli.binding.json")
    code = """import sys,os,json
assert os.environ['SAMPLE_KEY']=='fake-value'
assert 'UNRELATED' not in os.environ
assert sys.stdin.read()=='private-input'
print(json.dumps({'type':'tool_result','ok':True}))
print(json.dumps({'type':'text','text':'OK'}))
print(json.dumps({'type':'final','success':True}))
"""
    monkeypatch.setenv("SAMPLE_KEY", "fake-value")
    monkeypatch.setenv("UNRELATED", "unrelated-sentinel")
    cfg.update(
        argv=[sys.executable, "-I", "-c", code],
        env_names=["SAMPLE_KEY"],
        supervision={"progress_timeout": 5, "reasoning_limit": 100, "require_tool_receipt": True},
    )
    path = tmp_path / "b.json"
    path.write_text(json.dumps(cfg))
    t = q.submit(
        prepare_text(
            text="private-input",
            key="id",
            profile=read_config(EX / "profile.json"),
            capability="summarize",
            pool=POOL,
            route_id=cfg["route"],
            binding=read_binding(path),
            expected_sha256=digest("OK"),
        )
    )
    result = start_task(q, t, binding=path)
    assert result["attempts"] == 1
    assert wait_for(q, t, "accepted")["attempts"][0]["observation"]["tool_receipt"] == "ok"


def test_stdio_host_restart_while_request_is_in_flight(service):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    settings = mcp.StdioServerParameters(
        command=sys.executable,
        args=[
            "-m",
            "agent_dispatch",
            "--db",
            str(service.q.path),
            "mcp",
            "--registry",
            str(service.reg),
            "--pool",
            POOL,
            "--capability",
            "summarize",
        ],
        cwd=str(service.q.path.parent),
        env={KEY: SECRET},
    )

    async def scenario():
        async with asyncio.timeout(30):
            async with (
                stdio_client(settings, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
                await client.initialize()
                resp = await client.call_tool("submit_task", {"key": "restart", "text": PRIVATE})
                task = resp.structuredContent["task_id"]
                info = await client.call_tool("dispatch_info", {})
                start = await client.call_tool("start_task", {"task_id": task})
                if info.structuredContent["background_supported"]:
                    assert start.structuredContent["state"] == "running"
                    revision = start.structuredContent["revision"]
                else:
                    assert sys.platform == "win32"
                    assert start.isError and "background_host_restricted" in start.content[0].text
                    assert not service.called.is_set() and not service.q.inspect(task)["attempts"]
                    # The operator can still start the exact same pending task from a
                    # separate CLI. Only the independent operator process owns this worker.
                    host = await asyncio.to_thread(
                        subprocess.run,
                        [
                            sys.executable,
                            "-I",
                            "-m",
                            "agent_dispatch",
                            "--db",
                            str(service.q.path),
                            "start",
                            task,
                            "--registry",
                            str(service.reg),
                        ],
                        stdin=subprocess.DEVNULL,
                        capture_output=True,
                        timeout=10,
                        check=True,
                    )
                    revision = json.loads(host.stdout)["revision"]
            assert service.called.wait(3)
            assert service.q.inspect(task)["state"] == "running"
            service.release.set()
            async with (
                stdio_client(settings, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
                await client.initialize()
                waited = await client.call_tool(
                    "wait_tasks", {"after": {task: revision}, "timeout_seconds": 5}
                )
                changed = waited.structuredContent["changed"]
                assert len(changed) == 1
                assert changed[0]["state"] == "review" and changed[0]["attempts"] == 1
                assert (await client.call_tool("start_task", {"task_id": task})).isError
                assert len(service.requests) == 1

    asyncio.run(scenario())


def test_restricted_host_refuses_to_launch_before_claim(service):
    tools = DispatchTools(service.q, {}, "summarize", None, selection=service.selection)
    task = tools.submit_task("blocked", PRIVATE)["task_id"]
    with patch("agent_dispatch.bridge._allows_background", return_value=False):
        assert not tools.dispatch_info()["background_supported"]
        with pytest.raises(ValueError, match="background_host_restricted"):
            asyncio.run(tools.start_task(task))
    assert not service.q.inspect(task)["attempts"] and not service.called.is_set()


def test_client_cannot_drop_registry_and_execute_by_fixed_binding(service, monkeypatch):
    monkeypatch.setattr("agent_dispatch.bridge._allows_background", lambda: True)
    tools = DispatchTools(service.q, {}, "summarize", None, selection=service.selection)
    alt = DispatchTools(
        service.q, read_config(EX / "profile.json"), "summarize", read_binding(service.path)
    )
    task = tools.submit_task("a", PRIVATE)["task_id"]
    for method in (alt.start_task, alt.run_task):
        with pytest.raises(ValueError, match="registry_required"):
            asyncio.run(method(task))
    assert service.q.inspect(task)["state"] == "pending" and not service.called.is_set()


def test_missing_ack_does_not_interrupt_or_repeat_worker(service):
    t = service.submit()
    with patch("agent_dispatch.background._ACK_SECONDS", 0):
        with pytest.raises(ValueError, match="background_unconfirmed"):
            start_task(service.q, t, binding=service.path)
    assert service.called.wait(4)
    assert service.q.inspect(t)["state"] == "running"
    service.release.set()
    assert len(wait_for(service.q, t, "accepted")["attempts"]) == 1
    assert len(service.requests) == 1


@pytest.mark.skipif(os.name != "posix", reason="managed POSIX CLI fixture")
def test_detached_session_preserves_explicit_inheritance_without_loading_live_profile(
    tmp_path, monkeypatch
):
    from dataclasses import replace

    from agent_dispatch.inheritance import ContextProfile
    from agent_dispatch.worker import parse_binding

    program = tmp_path / "fixture"
    program.write_text(
        f"#!{sys.executable}\n"
        + """
import os,sys
prompt=sys.stdin.read()
assert prompt.startswith("fixture-only-task-brief")
assert "private-sample-context" in prompt and "private-sample-skill" in prompt
assert os.environ["ANTHROPIC_API_KEY"]=="fixture-only-secret"
assert "EXAMPLE_DISPATCH_TOKEN" not in os.environ
assert "UNRELATED" not in os.environ
assert "--bare" in sys.argv
print("OK")
"""
    )
    program.chmod(0o700)
    raw = read_config(EX / "session.binding.json")
    del raw["preferences"]
    raw["argv"] = [str(program)]
    binding = replace(
        parse_binding(raw, tmp_path),
        context_profile=ContextProfile("inherit", (("sample/SKILL.md", "private-sample-skill"),)),
    )
    q = Queue(tmp_path / "queue")
    h = DispatchTools(q, read_config(EX / "profile.json"), "summarize", binding)
    task = h.submit_task("trial", PRIVATE, "private-sample-context")["task_id"]
    monkeypatch.setenv(KEY, SECRET)
    monkeypatch.setenv("UNRELATED", "another-secret")
    with patch("agent_dispatch.background.subprocess.Popen", wraps=subprocess.Popen) as launch:
        ack = asyncio.run(h.start_task(task))
        assert ack["attempts"] == 1 and ack["context_bytes"] == len("private-sample-context")
        assert all(
            s not in repr(launch.call_args) + repr(ack)
            for s in [
                SECRET,
                PRIVATE,
                "private-sample-context",
                "private-sample-skill",
                "another-secret",
            ]
        )
    assert wait_for(q, task, "review")["attempts"][0]["observation"]["reported_success"] is True


def test_windows_and_quota_are_checked_by_detached_worker(service):
    q = service.q
    task = service.submit()
    q.set_quota(
        POOL,
        remaining=1,
        reserve=1,
        source="manual",
        valid_until=time.time() + 3600,
        observed_at=time.time(),
    )
    with pytest.raises(ValueError, match="quota_reserve"):
        start_task(q, task, binding=service.path)
    assert not service.called.is_set() and not q.inspect(task)["attempts"]
    assert q.quota(POOL)["charged"] == 0


def test_unrelated_registry_cannot_authorize_claim(tmp_path):
    q = Queue(tmp_path / "queue")
    t = q.submit(Job("local", "private", "count", "local-count", "local"))
    reg = tmp_path / "reg"
    register(EX / "profile.json", [EX / "api.binding.json"], reg)
    with pytest.raises(ValueError, match="unregistered"):
        start_task(q, t, registry=reg)
    with pytest.raises(ValueError, match="unexpected_binding"):
        start_task(q, t, binding=EX / "api.binding.json")
    assert not q.inspect(t)["attempts"]
