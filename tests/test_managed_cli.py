"""Only disposable local fixtures. No installed agent or external service is required."""

import http.client
import io
import json
import os
import sys
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest

from agent_dispatch import managed_cli
from agent_dispatch.cascade_plan import compile_plan
from agent_dispatch.cli import main
from agent_dispatch.evidence import report
from agent_dispatch.execution import Execution
from agent_dispatch.ledger import task_ledger
from agent_dispatch.optimization_plan import policy_for
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest
from agent_dispatch.sessions import ClientSession
from agent_dispatch.setup import configure
from agent_dispatch.token_usage import validated_executor_usage
from agent_dispatch.worker import parse_binding

KEY = "synthetic-only-token"
MODEL = "model-sample"
PROMPT = "Extract 17"
RAW = dict(
    input_tokens=90, cache_creation_input_tokens=3, cache_read_input_tokens=5, output_tokens=2
)
METER = dict(
    messages_v1=1,
    prompt_tokens=98,
    completion_tokens=2,
    total_tokens=100,
    cached_tokens=5,
    cache_creation_input_tokens=3,
)
RESPONSE = dict(
    type="message",
    role="assistant",
    model=MODEL,
    content=[dict(type="text", text="17")],
    stop_reason="end_turn",
    usage=RAW,
)
RECEIPT = dict(
    type="result",
    subtype="success",
    is_error=False,
    num_turns=1,
    result="17",
    stop_reason="end_turn",
    permission_denials=[],
    usage=RAW,
    modelUsage={
        MODEL: dict(
            inputTokens=90,
            cacheCreationInputTokens=3,
            cacheReadInputTokens=5,
            outputTokens=2,
            webSearchRequests=0,
        )
    },
)
POLICY = dict(
    schema="agent-dispatch.optimize/v1",
    allow_external=True,
    effect="read_only",
    allow_managed_cli=True,
    solo_tokens=1200,
    max_attempts=3,
    max_output_tokens=256,
    max_wait_ms=30000,
    context_tokens=4096,
)


def test_opt_in_is_explicit_and_fingerprinted(tmp_path):
    cfg = dict(
        version=1,
        route="test",
        kind="cli",
        pool="sample",
        max_parallel=1,
        max_attempts=10,
        timeout=5,
        model=MODEL,
        argv=[sys.executable],
        session=dict(client="claude", base_url="https://example.invalid", key_env="SAMPLE_KEY"),
    )
    ordinary = parse_binding(cfg, tmp_path)
    opted = parse_binding(cfg | {"cli_output_tokens": 256}, tmp_path)
    assert opted.metered_cli and not ordinary.metered_cli
    assert ordinary.fingerprint != opted.fingerprint
    assert ordinary.fingerprint == replace(opted, max_tokens=0).fingerprint
    assert opted.session_info()["max_requests"] == 1
    path = tmp_path / "cli.json"
    path.write_bytes(encode_json(cfg | {"cli_output_tokens": 256}))
    assert list(configure(path, None, None)["choices"]) == ["empty"]
    with pytest.raises(ValueError, match="invalid_metered_cli"):
        configure(path, tmp_path / "invalid.json", "inherit")
    assert not (tmp_path / "invalid.json").exists()
    for bad in (
        {"context": {"mode": "inherit"}},
        {"preferences": "no-access"},
        {"session": cfg["session"] | {"client": "codex"}},
        {"cli_output_tokens": 0},
        {"cli_output_tokens": True},
        {"cli_output_tokens": 1_000_001},
    ):
        with pytest.raises(ValueError, match="invalid_metered_cli"):
            parse_binding(cfg | {"cli_output_tokens": 256} | bad, tmp_path)
    with pytest.raises(ValueError, match="invalid_optimization_policy"):
        policy_for(POLICY | {"allow_managed_cli": 1})


@pytest.mark.parametrize(
    "bad",
    [
        {"model": "different"},
        {"stop_reason": "tool_use"},
        {"role": "user"},
        {"content": []},
        {"content": [dict(type="text", text=KEY)]},
        {"content": [dict(type="text", text="17"), dict(type="tool_use", name="unexpected")]},
        {"usage": {"input_tokens": 1, "output_tokens": 2}},
        {"usage": RAW | {"cache_read_input_tokens": True}},
        {"usage": RAW | {"total_tokens": 99}},
        {"usage": RAW | {"server_tool_use": {"web_fetch_requests": 1}}},
        {"usage": RAW | {"output_tokens": 500}},
    ],
)
def test_upstream_evidence_must_be_complete(bad):
    rejected, raw = managed_cli._provider(encode_json(RESPONSE | bad), MODEL, KEY, 256)
    assert rejected.error == "invalid_response" and not raw and not rejected.artifact
    if "usage" not in bad:
        assert rejected.usage == METER
    assert KEY not in str(rejected)


def test_only_verified_text_reaches_client():
    obj = RESPONSE | {"content": [dict(type="thinking", thinking="hidden"), *RESPONSE["content"]]}
    proof, usage = managed_cli._provider(encode_json(obj), MODEL, KEY, 256)
    assert proof.artifact == "17" and proof.usage == METER
    events = managed_cli._events(MODEL, proof.artifact, usage)
    assert b"hidden" not in events and b"17" in events
    truncated, _ = managed_cli._provider(
        encode_json(obj | {"stop_reason": "max_tokens"}), MODEL, KEY, 256
    )
    assert truncated.error == "truncated" and truncated.usage == METER
    bad, _ = managed_cli._provider(b'{"role":"assistant","role":"assistant"}', MODEL, KEY, 256)
    assert bad.error == "invalid_response" and bad.usage is None


@pytest.mark.parametrize(
    "bad",
    [
        {"result": "wrong"},
        {"permission_denials": ["request"]},
        {"num_turns": 2},
        {"num_turns": True},
        {"stop_reason": "tool_use"},
        {"usage": RAW | {"output_tokens": 5}},
        {"usage": RAW | {"input_tokens": 91, "cache_creation_input_tokens": 2}},
        {"modelUsage": {"substitute": RECEIPT["modelUsage"][MODEL]}},
        {"modelUsage": {MODEL: RECEIPT["modelUsage"][MODEL] | {"webSearchRequests": 1}}},
    ],
)
def test_exit_zero_cannot_replace_verified_delivery(bad):
    server = Execution("17", usage=METER, model=MODEL, http_status=200)
    cli = Execution(json.dumps(RECEIPT | bad), exit_code=0, reported_success=True)
    r = managed_cli._receipt(cli, server, RAW)
    assert r.error == "invalid_output" and not r.artifact and r.usage == METER


def test_unmetered_cli_stays_unknown():
    assert validated_executor_usage("cli", {"total_tokens": 90}) == {}
    for change in [
        dict(messages_v1=True),
        dict(cache_creation_input_tokens=94),
        dict(total_tokens=101),
        dict(cached_tokens=None),
    ]:
        assert validated_executor_usage("cli", METER | change) is None


@pytest.fixture
def lab(monkeypatch, tmp_path, capfd):
    monkeypatch.setenv("SAMPLE_KEY", KEY)
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "config"))
    state = SimpleNamespace(
        calls=[],
        status=200,
        response=RESPONSE,
        change={},
        resend=False,
        turns=1,
        exit_code=0,
        headers=None,
    )
    root = tmp_path / "lab"
    path = tmp_path / "policy.json"
    path.write_bytes(encode_json(POLICY))

    class Provider(BaseHTTPRequestHandler):
        timeout = 2

        def log_message(self, *args):
            pass

        def do_POST(self):
            state.calls.append(
                (self.path, json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            )
            assert (
                self.headers["x-api-key"] == KEY
                and self.headers["anthropic-version"] == "2023-06-01"
            )
            self.send_response(state.status)
            if state.status == 429:
                self.send_header("Retry-After", "90")
            if state.status == 302:
                self.send_header("Location", "/unapproved")
            data = encode_json(state.response)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    def client(argv, prompt, *, timeout, cancelled, session):
        token = session.credential()
        assert KEY not in token
        args, env = session.launch(argv[0], token)
        assert KEY not in str(env) and KEY not in str(args)
        assert "--bare" in args and args[args.index("--tools") + 1] == ""
        assert args[args.index("--max-turns") + 1] == "1"
        assert "--no-session-persistence" in args and "--strict-mcp-config" in args
        assert env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] == "256"
        url = urlsplit(session.base_url)
        assert url.hostname == "127.0.0.1"
        payload = dict(
            model=MODEL,
            stream=True,
            messages=[dict(role="user", content=[dict(type="text", text=prompt)])],
            tools=[],
            system="disallowed",
            metadata="disallowed",
            max_tokens=9999,
        )
        for i in range(2 if state.resend else 1):
            conn = http.client.HTTPConnection(url.hostname, url.port, timeout=3)
            try:
                conn.request(
                    "POST",
                    "/v1/messages?beta=true",
                    encode_json(payload | state.change),
                    state.headers if state.headers is not None else {"x-api-key": token},
                )
                response = conn.getresponse()
                data = response.read()
                assert KEY.encode() not in data
                if i == 1:
                    assert response.status == 403
            finally:
                conn.close()
        return Execution(
            json.dumps(RECEIPT | {"num_turns": state.turns}),
            exit_code=state.exit_code,
            reported_success=True,
        )

    def call(*args, text=PROMPT, rc=0):
        monkeypatch.setattr("sys.stdin", io.TextIOWrapper(io.BytesIO(text.encode())))
        actual = main(["--project", str(root), *map(str, args)])
        out, err = capfd.readouterr()
        assert KEY not in out + err
        assert actual == rc, (out, err)
        return json.loads(err if rc == 2 else out)

    monkeypatch.setattr(managed_cli, "run_cli", client)
    with ThreadingHTTPServer(("127.0.0.1", 0), Provider) as provider:
        thread = threading.Thread(target=provider.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        url = f"http://127.0.0.1:{provider.server_port}"
        session = ClientSession("claude", url, "SAMPLE_KEY", MODEL)

        def run():
            return managed_cli.run_metered(
                sys.executable, session, PROMPT, timeout=5, max_tokens=256, cancelled=lambda: False
            )

        state.run = run
        state.call = call
        state.init = [
            "--base-url",
            url,
            "--model",
            MODEL,
            "--pool",
            "sample",
            "--max-attempts",
            30,
            "--max-tokens",
            256,
            "--type",
            "extract",
            "--key-env",
            "SAMPLE_KEY",
        ]
        state.root = root
        state.path = path
        monkeypatch.setattr("agent_dispatch.project.shutil.which", lambda _: sys.executable)
        try:
            yield state
        finally:
            provider.shutdown()
            thread.join()


@pytest.mark.parametrize(
    "change",
    [
        {"model": "another"},
        {"tools": [{"name": "write"}]},
        {"tool_choice": "auto"},
        {"stream": False},
        {"messages": []},
        {"messages": [{"role": "user", "content": [{"type": "text", "text": "altered"}]}]},
        {"mcp_servers": [{}]},
    ],
)
def test_unapproved_request_never_leaves_process_host(lab, change):
    lab.change = change
    assert lab.run().error == "invalid_output" and not lab.calls


def test_nonce_single_use_and_canonical_request(lab):
    lab.headers = {"x-api-key": "other"}
    assert lab.run().error == "invalid_output" and not lab.calls
    lab.headers = None
    lab.resend = True
    r = lab.run()
    assert not r.artifact and r.error == "invalid_response" and r.usage == METER
    assert lab.calls == [
        (
            "/v1/messages",
            dict(
                model=MODEL,
                stream=False,
                max_tokens=256,
                messages=[dict(role="user", content=PROMPT)],
            ),
        )
    ]


def test_no_redirect_or_second_request(lab):
    lab.status = 302
    r = lab.run()
    assert r.error == "redirect" and not r.artifact and len(lab.calls) == 1
    lab.status = 429
    r = lab.run()
    assert r.error == "rate_limited" and r.retry_after == 90 and len(lab.calls) == 2


def test_direct_client_receipt_matches_meter(lab):
    r = lab.run()
    assert r.artifact == "17" and r.usage == METER and r.exit_code == 0
    lab.exit_code = 17
    r = lab.run()
    assert r.error == "invalid_output" and not r.artifact and r.usage == METER


def test_no_cli_configuration_in_wrong_mode(lab):
    for client, mode in [("codex", "empty"), ("claude", "inherit")]:
        r = lab.call("init", "--client", client, "--mode", mode, "--metered-cli", *lab.init, rc=2)
        assert "invalid_metered_cli" in str(r)
    assert not lab.calls


@pytest.mark.skipif(os.name != "posix", reason="managed agent processes require POSIX")
def test_end_to_end_replay_cost_and_opt_in(lab):
    lab.call("init", "--client", "claude", "--mode", "empty", "--metered-cli", *lab.init)
    basic = ["ask", "--type", "extract", "--expect-sha256", digest("17")]
    for i in range(5):
        r = lab.call(*basic, "--key", f"seed-{i}", text=f"Extract number 17 from item {i}")
        assert r["state"] == "accepted" and r["total_tokens"] == 100
    queue = Queue(lab.root / "jobs.sqlite3")
    ledger = task_ledger(queue.inspect(r["task_id"]))
    assert ledger["attempts"][0]["usage"] == RAW
    assert report(queue)["groups"][0]["usage"]["total_tokens"] == 500
    identity = lab.call("profiles", "--type", "extract")["profiles"][0]["identity"]
    assert identity["harness"] == "claude" and identity["context_mode"] == "empty"
    assert identity["metered_cli"] and identity["provider_preset"] is None
    args = [*basic, "--key", "single", "--optimize", lab.path, "--retry-on-reject"]
    lab.path.write_bytes(encode_json({k: v for k, v in POLICY.items() if k != "allow_managed_cli"}))
    assert lab.call(*args)["state"] == "retain_main" and len(lab.calls) == 5
    lab.path.write_bytes(encode_json(POLICY))
    pre = lab.call(*args, "--preview")
    assert pre["selected"]["stages"] == ["worker"] and pre["selected"]["executor"] == "cli"
    assert pre["stages"][0]["tools"] is False and pre["stages"][0]["output_cap_kind"] == "request"
    project = load_project(lab.root)
    data = dict(
        schema="agent-dispatch.cascade/v1",
        id="explicit",
        replayable=True,
        stages=dict(worker=dict(type="extract", route="claude-01")),
        budget=dict(max_attempts=1, max_output_tokens=256),
        parts=[dict(id="one", text=PROMPT, expected_sha256=digest("17"))],
    )
    with pytest.raises(ValueError, match="cascade_brief_api_required"):
        compile_plan(project, queue, data)
    with pytest.raises(ValueError, match="cascade_brief_api_required"):
        compile_plan(
            project,
            queue,
            data | {"budget": dict(max_attempts=2, max_output_tokens=512)},
            managed_cli=True,
        )
    for _ in range(2):
        r = lab.call(*args, "--if-plan", pre["plan_sha256"])
        assert r["state"] == "accepted" and r["forecast"]["actual_external_tokens"] == 100
    assert len(lab.calls) == 6
    lab.response = RESPONSE | {"model": "substitute"}
    denied = lab.call(*basic, "--key", "mismatch", "--optimize", lab.path, rc=1)
    assert denied["state"] == "reconcile" and "untrusted_artifact" not in denied
    assert lab.call("tokens", "--json")["total_tokens"] == 700
    assert lab.call("forecast")["plans"] == 1
    assert len(lab.calls) == 7


def test_client_normalizes_only_auxiliary_canonical_name():
    name = "Dispatch-FixtureQ"
    proof = Execution("17", usage=METER, model=name, http_status=200)

    def verify(key, canonical):
        usage = {key: RECEIPT["modelUsage"][MODEL] | {"canonicalModel": canonical}}
        client = Execution(
            json.dumps(RECEIPT | {"modelUsage": usage}), exit_code=0, reported_success=True
        )
        return managed_cli._receipt(client, proof, RAW)

    assert verify(name, name).artifact == "17"
    assert verify(name, name.lower()).artifact == "17"
    assert verify(name.lower(), name.lower()).error == "invalid_output"
    assert verify(name, name.upper()).error == "invalid_output"
    assert verify(name, "another").error == "invalid_output"
    wrong_server, _ = managed_cli._provider(
        encode_json(RESPONSE | {"model": name.lower()}), name, KEY, 256
    )
    assert wrong_server.error == "invalid_response"


def test_context_window_suffix_stripped_by_claude_cli_is_accepted():
    requested = "deepseek-flash[1M]"
    wire = "deepseek-flash"
    req_body = encode_json(
        {
            "model": wire,
            "stream": True,
            "messages": [{"role": "user", "content": [{"type": "text", "text": PROMPT}]}],
        }
    )
    assert managed_cli._allowed(req_body, requested, PROMPT) is True
    # Different model name is still strictly rejected.
    bad_body = encode_json(
        {
            "model": "other-model",
            "stream": True,
            "messages": [{"role": "user", "content": [{"type": "text", "text": PROMPT}]}],
        }
    )
    assert managed_cli._allowed(bad_body, requested, PROMPT) is False

    # Upstream response using stripped model name still passes provider & receipt verification.
    proof, counters = managed_cli._provider(
        encode_json(RESPONSE | {"model": wire}), requested, KEY, 256
    )
    assert proof.error is None and proof.model == requested and proof.artifact == "17"
    for usage_key in (wire, "deepseek-flash[1m]", requested):
        usage = {usage_key: RECEIPT["modelUsage"][MODEL] | {"canonicalModel": wire}}
        client = Execution(
            json.dumps(RECEIPT | {"modelUsage": usage}), exit_code=0, reported_success=True
        )
        assert managed_cli._receipt(client, proof, counters).artifact == "17"
    # Base model casing mismatch is still strictly rejected even when suffix matches.
    bad_usage = {"DEEPSEEK-FLASH[1m]": RECEIPT["modelUsage"][MODEL] | {"canonicalModel": wire}}
    bad_client = Execution(
        json.dumps(RECEIPT | {"modelUsage": bad_usage}), exit_code=0, reported_success=True
    )
    assert managed_cli._receipt(bad_client, proof, counters).error == "invalid_output"
