"""Narrow optimized dispatch over a real MCP stream. All model traffic stays on loopback."""

import asyncio
import io
import json
import sys
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from agent_dispatch import acceptance, optimizer
from agent_dispatch.cli import main
from agent_dispatch.optimized_bridge import (
    _call,
    _guarded,
    _scoped,
    _visible,
    optimized_types,
    serve_optimized,
)
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest

PROJECT = Path("lab")
POLICY = Path("optimized.json")
OPTIONS = {
    "schema": "agent-dispatch.optimize/v1",
    "effect": "read_only",
    "allow_external": True,
    "solo_tokens": 1200,
    "context_tokens": 8192,
    "max_attempts": 2,
    "max_output_tokens": 2048,
    "max_wait_ms": 30000,
}
ENV = "OPTIMIZED_TEST_KEY"
DEMO = "local-fixture-key"
QUESTION = "Extract the field from this text. fixture-redacted"
VALUE = '{"answer":17}'
SAMPLE = dict(capability="extract", key="trial", text=QUESTION, expected_sha256=digest(VALUE))
RULE = {
    "schema": "agent-dispatch.acceptance/v1",
    "checks": [{"path": [], "equals": {"answer": 17}}],
}


@pytest.fixture
def service(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    env = {
        ENV: DEMO,
        "AGENT_DISPATCH_CONFIG_DIR": str(tmp_path / "config"),
        "AGENT_DISPATCH_RESEARCH": "off",
    }
    for name, value in env.items():
        monkeypatch.setenv(name, value)

    def cli(*args, rc=0):
        code = main(["--project", str(PROJECT), *map(str, args)])
        stdout, stderr = capfd.readouterr()
        assert code == rc, (stdout, stderr)
        assert DEMO not in stdout + stderr and QUESTION not in stdout + stderr
        return json.loads(stderr if code == 2 else stdout)

    calls = []

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            calls.append(body["model"])
            reply = encode_json(
                dict(
                    model=body["model"],
                    choices=[
                        dict(
                            index=0,
                            finish_reason="stop",
                            message={"role": "assistant", "content": VALUE},
                        )
                    ],
                    usage=dict(prompt_tokens=48, completion_tokens=12, total_tokens=60),
                )
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as model:
        cli(
            "init",
            "--endpoint",
            f"http://127.0.0.1:{model.server_port}/chat",
            "--prefix",
            "worker",
            "--type",
            "extract",
            "--type",
            "draft",
            "--pool",
            "shared",
            "--model",
            "demo",
            "--key-env",
            ENV,
            "--max-tokens",
            "512",
            "--max-attempts",
            "30",
        )
        POLICY.write_bytes(encode_json(OPTIONS))
        thread = threading.Thread(target=model.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            yield cli, calls, env
        finally:
            model.shutdown()
            thread.join()


def test_operator_must_explicitly_expose_api_types(service):
    _, calls, _ = service
    project = load_project(PROJECT)
    assert optimized_types(project, ["extract", "extract"]) == ("extract",)
    for types in ([], ["count"], ["extract", "count"], ["vision"], ["other"], ["*"]):
        with pytest.raises(ValueError):
            optimized_types(project, types)
    for change in ({"allow_external": False}, {"effect": "write"}):
        with pytest.raises(ValueError, match="optimized_api_required"):
            serve_optimized(
                project,
                Queue(PROJECT / "jobs.sqlite3"),
                ("extract",),
                OPTIONS | change,
                policy_path=POLICY,
            )
    assert not calls


def test_opt_in_scope_excludes_disabled_unregistered_cli_and_other_pool_routes(service):
    project = load_project(PROJECT)
    reg = project.registry
    initial = next(iter(reg.routes))
    ref = reg.entries[initial]
    for name, changes in {
        "off": {"enabled": False},
        "other-pool": {"pool": "moved"},
        "other-type": {"capabilities": ["draft"]},
        "cli": {"kind": "cli"},
        "unregistered": {},
        "inherit": {},
        "another-api": {},
    }.items():
        reg.routes[name] = dict(reg.routes[initial], id=name, **changes)
        if name != "unregistered":
            reg.entries[name] = replace(ref, scope="inherit") if name == "inherit" else ref
    assert _visible(project, "extract") == ("shared", {initial, "another-api"})
    project.grants["extract"]["route"] = initial
    pool, visible = _visible(project, "extract")
    assert visible == {initial}
    excluded = [dict(route=name, reason="disabled") for name in reg.routes]
    result = _scoped(dict(excluded=excluded), pool, visible)
    assert result == {"excluded": [{"reason": "disabled", "count": 1}]}
    for result in (
        dict(selected={"route": "another-api"}),
        dict(next={"route": "off"}),
        dict(pool="moved"),
        dict(candidates=[{"route": initial, "lead_route": "cli"}]),
        dict(stages=[{"route": initial, "pool": "moved"}]),
        dict(stages=[{"route": initial, "scope": "inherit"}]),
    ):
        with pytest.raises(ValueError, match="optimized_scope_changed"):
            _scoped(result, pool, visible)


def test_missing_broken_or_changed_policy_blocks_every_stage_and_return(service, monkeypatch):
    _, calls, _ = service
    startup = optimizer.load_policy(POLICY)
    project = _guarded(load_project(PROJECT), POLICY, startup)
    POLICY.write_text(json.dumps(OPTIONS, indent=4))
    project.require_current()
    for data in (None, b"{}", encode_json(OPTIONS | {"max_wait_ms": 1000})):
        if data is None:
            POLICY.unlink()
        else:
            POLICY.write_bytes(data)
        with pytest.raises(ValueError, match="optimization_policy_changed"):
            project.require_current()
    POLICY.write_bytes(encode_json(OPTIONS))

    def revoke(p, q, policy, **kw):
        p.require_current()
        POLICY.write_bytes(encode_json(OPTIONS | {"allow_external": False}))
        with pytest.raises(ValueError, match="optimization_policy_changed"):
            p.require_current()
        return dict(state="accepted", plan_sha256=kw["approved"], untrusted_artifact=VALUE)

    monkeypatch.setattr(optimizer, "optimize", revoke)
    with pytest.raises(ValueError, match="optimization_policy_changed"):
        _call(
            project,
            Queue(PROJECT / "jobs.sqlite3"),
            ("extract",),
            startup,
            "run_optimized",
            dict(SAMPLE, plan_sha256="1" * 64),
        )
    assert not calls


def test_surface_rechecks_exact_artifact_and_suppresses_unverified_material(service, monkeypatch):
    project = load_project(PROJECT)
    queue = Queue(PROJECT / "jobs.sqlite3")
    plan = "1" * 64
    response = dict(state="accepted", plan_sha256=plan, untrusted_artifact=VALUE)

    def stub(p, q, policy, **kw):
        assert (p, q, policy) == (project, queue, OPTIONS)
        assert kw["origin"] == "mcp" and kw["key"] == digest("optimized-mcp/trial")
        assert kw["retry"] is False and kw["kind"] == "extract"
        assert kw["expected_sha256"] is None and kw["text"] == QUESTION
        assert kw["contract"] == acceptance.compile_contract(encode_json(RULE))
        assert kw["approved"] == (None if kw["preview"] else plan)
        return response

    monkeypatch.setattr(optimizer, "optimize", stub)

    def request(preview=False):
        args = dict(capability="extract", key="trial", text=QUESTION, acceptance=RULE)
        name = "preview_optimized" if preview else "run_optimized"
        if not preview:
            args["plan_sha256"] = plan
        return _call(project, queue, ("extract",), OPTIONS, name, args)

    assert "untrusted_artifact" not in request(preview=True)
    assert request()["untrusted_artifact"] == VALUE
    response["untrusted_artifact"] = '{"answer":17,"extra":true}'
    with pytest.raises(ValueError, match="invalid_optimized_artifact"):
        request()
    response["state"] = "failed"
    assert "untrusted_artifact" not in request()
    response["plan_sha256"] = "2" * 64
    with pytest.raises(ValueError, match="stale_optimized_plan"):
        request()


def test_stdio_requires_pinned_intent_and_only_runs_once(service, tmp_path, monkeypatch):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    cli, calls, env = service
    # Independent examples, not five copies of the task to be submitted.
    for n in range(6):
        body = f"Extract field {n} from the public sample".encode()
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(body)))
        result = cli(
            "ask",
            "--type",
            "extract",
            "--key",
            f"seed-{n}",
            "--expect-sha256",
            digest(VALUE),
        )
        assert result["state"] == "accepted"
    assert len(calls) == 6
    cfg = cli("mcp-config", "--type", "extract", "--optimize", POLICY)
    params = mcp.StdioServerParameters(**cfg["mcpServers"]["agent-dispatch"], env=env)

    async def exercise():
        pinned = {}
        for restart in (False, True):
            async with (
                asyncio.timeout(35),
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as session,
            ):
                await session.initialize()
                tools = (await session.list_tools()).tools
                assert {t.name for t in tools} == {"preview_optimized", "run_optimized"}
                for t in tools:
                    assert not t.inputSchema["additionalProperties"]
                    assert t.inputSchema["properties"]["capability"]["enum"] == ["extract"]
                    assert ("plan_sha256" in t.inputSchema["required"]) == (
                        t.name == "run_optimized"
                    )

                async def call(name, args):
                    r = await session.call_tool(name, args)
                    for hidden in (QUESTION, DEMO, str(tmp_path)):
                        assert hidden not in r.model_dump_json()
                    return r

                if not restart:
                    unverified = {k: v for k, v in SAMPLE.items() if k != "expected_sha256"}
                    keep = await call("preview_optimized", unverified)
                    assert keep.structuredContent["state"] == "retain_main"
                    partial = {**RULE, "checks": [{"path": ["answer"], "equals": 17}]}
                    no_hold = await call("preview_optimized", dict(unverified, acceptance=RULE))
                    assert not no_hold.isError
                    assert no_hold.structuredContent["state"] == "retain_main"
                    assert "plan_sha256" not in no_hold.structuredContent
                    for bad in [
                        dict(SAMPLE, pool="other"),
                        dict(SAMPLE, retry=1),
                        dict(SAMPLE, route="worker-01"),
                        dict(SAMPLE, capability="draft"),
                        dict(SAMPLE, acceptance=RULE),
                        dict(unverified, acceptance=dict(RULE, command="extra")),
                        dict(unverified, acceptance=QUESTION),
                        dict(SAMPLE, command="exec"),
                        dict(SAMPLE, text="   "),
                        dict(SAMPLE, text="\0"),
                        dict(SAMPLE, expected_sha256="fake"),
                        dict(SAMPLE, expected_sha256=None),
                        dict(SAMPLE, file="other"),
                        dict(SAMPLE, key="../file"),
                        dict(SAMPLE, policy=OPTIONS),
                        dict(SAMPLE, plan_sha256="a" * 64),
                    ]:
                        assert (await call("preview_optimized", bad)).isError
                    first = await call("preview_optimized", SAMPLE)
                    assert not first.isError and first.structuredContent["delegate"], first
                    pinned = dict(SAMPLE, plan_sha256=first.structuredContent["plan_sha256"])
                    assert "untrusted_artifact" not in first.structuredContent
                    for bad in [
                        SAMPLE,
                        dict(pinned, plan_sha256="f" * 64),
                        dict(pinned, key="something-else"),
                        dict(pinned, text="extract different input"),
                        dict(pinned, expected_sha256="b" * 64),
                        dict(pinned, capability="draft"),
                        dict(pinned, retry=True),
                        dict(pinned, command="extra"),
                        dict(unverified, acceptance=partial, plan_sha256=pinned["plan_sha256"]),
                    ]:
                        assert (await call("run_optimized", bad)).isError
                    assert (await call("submit_task", SAMPLE)).isError
                    assert len(calls) == 6
                    POLICY.write_bytes(encode_json(OPTIONS | {"allow_external": False}))
                    for name, args in [("preview_optimized", SAMPLE), ("run_optimized", pinned)]:
                        denied = await call(name, args)
                        assert (
                            denied.isError
                            and "optimization_policy_changed" in denied.content[0].text
                        )
                    assert len(calls) == 6
                    POLICY.write_bytes(encode_json(OPTIONS))
                done = await call("run_optimized", pinned)
                assert not done.isError, done
                assert done.structuredContent["state"] == "accepted"
                assert done.structuredContent["untrusted_artifact"] == VALUE
                assert len(calls) == 7

    asyncio.run(exercise())
