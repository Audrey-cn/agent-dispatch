"""The only server used by these tests is an ephemeral local HTTP fixture."""

import hashlib
import http.client
import io
import json
import os
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from agent_dispatch.cli import main
from agent_dispatch.http_api import run_api, validate_api
from agent_dispatch.streaming import run_stream_api

KEY_ENV = "DISPATCH_FIXTURE_API_TOKEN"
TOKEN = "fixture-credential"
MODEL = "test/model-v1"
REQUEST = "统计错误次数。"


def response(content="2", *, finish="stop", **fields):
    return {
        "model": "fixture-actual",
        "choices": [
            {"finish_reason": finish, "message": {"role": "assistant", "content": content}}
        ],
        **fields,
    }


@pytest.fixture
def api(monkeypatch):
    state = SimpleNamespace(
        status=200,
        body=response(),
        requests=[],
        sent=threading.Event(),
        hold=threading.Event(),
        overstate_length=0,
    )
    state.hold.set()
    monkeypatch.setenv(KEY_ENV, TOKEN)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = self.rfile.read(int(self.headers["Content-Length"]))
            state.requests.append((self.path, self.headers["Authorization"], json.loads(payload)))
            body = state.body
            if not isinstance(body, bytes):
                body = json.dumps(body).encode()
            self.send_response(state.status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body) + state.overstate_length))
            self.send_header("Location", state.url + "/redirected")
            self.end_headers()
            state.sent.set()
            state.hold.wait(timeout=2)
            try:
                self.wfile.write(body)
            except OSError:
                pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        state.url = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        worker = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        try:
            yield state
        finally:
            state.hold.set()
            server.shutdown()
            worker.join(timeout=2)


def execute(api, **options):
    kwargs = {"max_tokens": 32, "timeout": 2.0, "cancelled": lambda: False, **options}
    return run_api(api.url, MODEL, KEY_ENV, REQUEST, **kwargs)


@pytest.mark.parametrize(
    "url",
    [
        "file:///test",
        "https://name:pass@example.invalid/v1",
        "https://example.invalid/v1?key=secret",
        "https://example.invalid/v1#key",
        "https://example.invalid:99999/path",
        "http://127.0.0.1.example.invalid/path",
        "http://example.invalid/path",
        "http://localhost/",
        "http://[::1]localhost/v1",
        "https://example.invalid/\ninvalid",
    ],
)
def test_no_url_credentials_or_plaintext_remote_requests(url):
    with pytest.raises(ValueError) as exc:
        validate_api(url, MODEL, KEY_ENV, 32)
    assert "secret" not in str(exc.value) and "pass" not in str(exc.value)


def test_validation_does_not_resolve_credentials(monkeypatch):
    monkeypatch.delenv(KEY_ENV, raising=False)
    for url in ["https://example.invalid/v1", "http://[::1]:8080/v1", "http://localhost/v1"]:
        validate_api(url, MODEL, KEY_ENV, 32)
    for model, key, limit in [("", KEY_ENV, 32), (MODEL, "bad key", 32), (MODEL, KEY_ENV, True)]:
        with pytest.raises(ValueError):
            validate_api("https://example.invalid/v1", model, key, limit)


def test_non_streamed_request_no_proxy_and_raw_counters(api, monkeypatch):
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
    monkeypatch.setenv("no_proxy", "")
    api.body = response(
        usage={
            "prompt_tokens": 8,
            "completion_tokens": 4,
            "total_tokens": 12,
            "prompt_tokens_details": {"cached_tokens": 3},
            "completion_tokens_details": {"reasoning_tokens": 1},
        }
    )
    result = execute(api)
    assert result.reported_success is True and result.error is None
    assert result.model == "fixture-actual" and result.artifact == "2"
    assert result.usage == {
        "prompt_tokens": 8,
        "completion_tokens": 4,
        "total_tokens": 12,
        "cached_tokens": 3,
        "reasoning_tokens": 1,
    }
    assert api.requests == [
        (
            "/v1/chat/completions",
            f"Bearer {TOKEN}",
            {
                "model": MODEL,
                "max_tokens": 32,
                "stream": False,
                "messages": [{"role": "user", "content": REQUEST}],
            },
        )
    ]


def test_no_request_on_invalid_settings_missing_key_or_precancel(api, monkeypatch):
    assert execute(api, timeout=float("nan")).error == "invalid_config"
    assert execute(api, cancelled=lambda: True).error == "cancelled"
    monkeypatch.setenv(KEY_ENV, "bad\r\ncredential")
    assert execute(api).error == "missing_credential"
    monkeypatch.delenv(KEY_ENV)
    assert execute(api).error == "missing_credential"
    api.url += "?bad"
    assert execute(api).error == "invalid_config"
    assert not api.requests


@pytest.mark.parametrize("body", [b"", response(""), response("  "), response(None)])
def test_empty_body_left_for_independent_verification(api, body):
    api.body = body
    result = execute(api)
    assert result.reported_success and not result.artifact and result.error is None
    assert result.usage is None


@pytest.mark.parametrize(
    ("status", "body", "error"),
    [
        (307, TOKEN.encode(), "redirect"),
        (401, TOKEN.encode(), "auth_error"),
        (429, TOKEN.encode(), "rate_limited"),
        (503, TOKEN.encode(), "http_error"),
        (200, b"{" + TOKEN.encode(), "invalid_response"),
        (200, b'{"choices":[],"choices":[]}', "invalid_response"),
        (200, {"choices": []}, "invalid_response"),
        (200, response(finish=None), "invalid_response"),
        (200, response(model=TOKEN), "invalid_response"),
        (200, response(TOKEN), "invalid_response"),
        (200, response(finish="length"), "truncated"),
        (200, response(finish="tool_calls"), "unsupported_tool_call"),
        (200, response(finish="content_filter"), "content_filtered"),
        (200, response({"a": "wrong type"}), "invalid_response"),
        (200, {"error": TOKEN}, "invalid_response"),
    ],
)
def test_single_attempt_and_no_sensitive_errors(api, status, body, error):
    api.body, api.status = body, status
    result = execute(api)
    assert result.error == error and result.artifact is None
    assert TOKEN not in repr(result)
    assert len(api.requests) == 1


def test_tool_calls_are_rejected_even_on_stop(api):
    api.body = response(usage={"total_tokens": 12, "prompt_tokens": True, "completion_tokens": -2})
    api.body["choices"][0]["message"]["tool_calls"] = [{"name": "run_command"}]
    result = execute(api)
    assert result.error == "unsupported_tool_call" and result.artifact is None
    assert result.usage == {"total_tokens": 12}


def test_oversize_response_is_discarded(api):
    api.body = b"x" * (1024 * 1024 + 1)
    assert execute(api).error == "response_too_large"
    api.body = response("x" * (64 * 1024 + 1))
    assert execute(api).error == "output_limit"


def test_truncated_http_frame_cannot_be_accepted_even_if_valid_json(api):
    api.overstate_length = 1
    assert execute(api).error == "invalid_response"


def test_network_errors_hide_raw_details(api, monkeypatch):
    def fail(_):
        raise OSError(TOKEN)

    monkeypatch.setattr(http.client.HTTPConnection, "connect", fail)
    result = execute(api)
    assert result.error == "network_error"
    assert TOKEN not in repr(result)
    assert not api.requests


def test_cancellation_while_connecting_blocks_late_send(api, monkeypatch):
    original = http.client.HTTPConnection.connect
    started, resume, done = threading.Event(), threading.Event(), threading.Event()
    close = http.client.HTTPConnection.close

    def wait_to_connect(conn):
        started.set()
        resume.wait(timeout=2)
        original(conn)

    def notify_close(conn):
        close(conn)
        done.set()

    monkeypatch.setattr(http.client.HTTPConnection, "connect", wait_to_connect)
    monkeypatch.setattr(http.client.HTTPConnection, "close", notify_close)
    try:
        result = execute(api, cancelled=started.is_set)
    finally:
        resume.set()
    assert result.error == "cancelled"
    assert done.wait(timeout=2)
    assert not api.requests


def test_cancel_on_fast_connect_stops_before_post_on_callers_thread(api, monkeypatch):
    connected, posted, closed = threading.Event(), threading.Event(), threading.Event()
    original = http.client.HTTPConnection
    caller = threading.get_ident()
    checks = []

    class FastConnection(original):
        def connect(self):
            super().connect()
            connected.set()

        def request(self, *args, **kwargs):
            posted.set()
            return super().request(*args, **kwargs)

        def close(self):
            super().close()
            closed.set()

    def cancelled():
        checks.append(threading.get_ident())
        return connected.is_set()

    monkeypatch.setattr(http.client, "HTTPConnection", FastConnection)
    assert execute(api, cancelled=cancelled).error == "cancelled"
    assert closed.wait(timeout=2)
    assert set(checks) == {caller}
    assert not posted.is_set() and not api.requests


def test_cancel_during_body_read(api):
    api.hold.clear()
    assert execute(api, cancelled=api.sent.is_set).error == "cancelled"
    assert len(api.requests) == 1


def test_timeout_no_implicit_retry(api):
    api.hold.clear()
    assert execute(api, timeout=0.2).error == "timeout"
    assert len(api.requests) == 1


@pytest.fixture(params=["stdin", "registry-stdin"] + (["file"] if os.name == "posix" else []))
def cli(api, tmp_path, capsys, request, monkeypatch):
    (tmp_path / "brief").write_text(REQUEST, encoding="utf-8")
    config = {
        "version": 1,
        "route": "fixture",
        "kind": "api",
        "pool": "shared",
        "max_parallel": 1,
        "max_attempts": 1,
        "timeout": 3,
        "endpoint": api.url,
        "model": MODEL,
        "key_env": KEY_ENV,
        "max_tokens": 32,
    }
    binding_path = tmp_path / "binding.json"
    binding_path.write_text(json.dumps(config), encoding="utf-8")
    route = {
        "id": "fixture",
        "kind": "api",
        "pool": "shared",
        "enabled": True,
        "priority": 1,
        "capabilities": ["summarize"],
    }
    profile = tmp_path / "profile.json"
    profile.write_text(json.dumps({"version": 1, "routes": [route]}), encoding="utf-8")
    db = tmp_path / "jobs.sqlite"
    registry = tmp_path / "registry.json"
    if request.param == "registry-stdin":
        from agent_dispatch.registry import register

        register(profile, [binding_path], registry)

    def invoke(command, *args, code=0):
        argv = ["--db", str(db), command, *args]
        if command == "submit":
            if request.param == "file":
                argv.extend(["--workspace", str(tmp_path), "--brief", "brief"])
            else:
                monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(REQUEST.encode())))
                argv.append("--stdin")
            if request.param != "registry-stdin":
                argv.extend(["--profile", str(profile)])
            argv.extend(
                [
                    "--key",
                    "case1",
                    "--capability",
                    "summarize",
                    "--pool",
                    "shared",
                ]
            )
        if command in ("submit", "run"):
            if request.param == "registry-stdin":
                argv.extend(["--registry", str(registry)])
            else:
                argv.extend(["--binding", str(binding_path)])
        assert main(argv) == code
        out, err = capsys.readouterr()
        assert TOKEN not in out + err
        assert TOKEN.encode() not in db.read_bytes()
        return json.loads(err if code == 2 else out)

    return invoke


def test_cli_queue_to_review_and_external_ledger(api, cli):
    api.body = response(
        usage={
            "prompt_tokens": 12,
            "prompt_tokens_details": {"cached_tokens": 8},
            "completion_tokens": 3,
        }
    )
    submission = cli("submit")
    assert submission["state"] == "pending" and not api.requests
    task = submission["task_id"]
    result = cli("run", task, code=1)
    assert result["state"] == "review" and "artifact" not in result
    snapshot = cli("inspect", task, "--show-artifact")
    assert snapshot["state"] == "review" and snapshot["artifact"] == "2"
    assert snapshot["requested_model"] == MODEL
    assert snapshot["attempts"][0]["observation"]["model"] == "fixture-actual"
    expected = hashlib.sha256(b"2").hexdigest()
    assert snapshot["artifact_sha256"] == expected
    assert cli("review", task, "--accept", "0" * 64, code=2)["error"] == "digest_mismatch"
    assert cli("review", task, "--accept", expected)["state"] == "accepted"
    ledger = cli("ledger", task)
    assert ledger["tasks"][0]["outcome"] == "accepted"
    assert ledger["attempts"][0]["usage"]["input_tokens"] == 4
    assert ledger["attempts"][0]["usage"]["cache_read_input_tokens"] == 8
    assert ledger["attempts"][0]["usage"]["output_tokens"] == 3
    assert cli("run", task, code=2)["error"] == "not_pending"
    assert len(api.requests) == 1


def test_cli_preflight_missing_secret_does_not_reserve_pool(api, cli, monkeypatch):
    task = cli("submit")["task_id"]
    monkeypatch.delenv(KEY_ENV)
    assert cli("run", task, code=2)["error"] == "missing_credential"
    assert not cli("inspect", task)["attempts"]
    assert not cli("pools")["pools"]
    assert not api.requests


def test_cli_remote_receipt_lost_holds_reservation_without_replay(api, cli):
    api.overstate_length = 1
    task = cli("submit")["task_id"]
    assert cli("run", task, code=1)["state"] == "uncertain"
    assert cli("run", task, code=2)["error"] == "not_pending"
    assert cli("pools")["pools"][0]["held"] == 1
    assert len(api.requests) == 1


def test_portable_inline_api_delivery_across_restart(api, tmp_path):
    """Inline requests do not depend on POSIX file snapshots or child processes."""
    import asyncio

    from agent_dispatch.bridge import DispatchTools
    from agent_dispatch.queue import Pool, Queue
    from agent_dispatch.worker import Binding

    binding = Binding(
        route="demo",
        kind="api",
        pool="shared",
        model=MODEL,
        limits=Pool(1, 2),
        timeout=3,
        endpoint=api.url,
        key_env=KEY_ENV,
        max_tokens=32,
    )
    profile = {
        "version": 1,
        "routes": [
            {
                "id": "demo",
                "kind": "api",
                "pool": "shared",
                "enabled": True,
                "priority": 1,
                "capabilities": ["summarize"],
            }
        ],
    }
    db = tmp_path / "jobs.db"
    tools = DispatchTools(Queue(db), profile, "summarize", binding)
    task = tools.submit_task("demo", REQUEST)["task_id"]
    assert not api.requests
    assert asyncio.run(tools.run_task(task))["state"] == "review"
    other = DispatchTools(Queue(db), profile, "summarize", binding)
    result = other.inspect_task(task, include_artifact=True)
    assert result["untrusted_artifact"] == "2"
    Queue(db).review(task, hashlib.sha256(b"2").hexdigest(), accept=True)
    assert other.inspect_task(task)["state"] == "accepted"
    assert len(api.requests) == 1 and TOKEN.encode() not in db.read_bytes()


@pytest.mark.parametrize("content", ["\u200b\u200c\u200d", "\ufeff", " \t\u200b\ufeff\n"])
def test_invisible_api_content_is_empty_without_discarding_metadata(api, content):
    usage = {"prompt_tokens": 2, "completion_tokens": 3, "total_tokens": 5}
    api.body = response(content, usage=usage)
    result = execute(api)
    assert result.reported_success is True
    assert result.error is None and result.artifact is None
    assert result.model == "fixture-actual" and result.usage == usage


@pytest.mark.parametrize("content", ["  中文，原样保留。\n", "\ufeff 👩🏽‍💻 e\u0301 🇨🇳 \n"])
def test_visible_api_content_preserves_original_text_including_composed_emoji(api, content):
    usage = {"prompt_tokens": 1, "completion_tokens": 4, "total_tokens": 5}
    api.body = response(content, usage=usage)
    result = execute(api)
    assert result.reported_success is True and result.artifact == content
    assert result.model == "fixture-actual" and result.usage == usage


@pytest.mark.parametrize("stream", [False, True])
@pytest.mark.parametrize("response_first", [False, True])
def test_cancellation_during_transport_settlement(
    api, monkeypatch, tmp_path, stream, response_first
):
    """Keep transport teardown pending even after Retry-After has been parsed."""
    from agent_dispatch.queue import Job, Pool, Queue

    at_response = threading.Event()
    release_response = threading.Event()
    parsed = threading.Event()
    teardown = threading.Event()
    closed = threading.Event()
    headers = http.client.HTTPMessage()
    headers["Retry-After"] = "60"

    class Limited:
        status = 429

        def __enter__(self):
            self.headers = headers
            return self

        def __exit__(self, *_args):
            parsed.set()
            assert teardown.wait(5)

    class Connection:
        sock = SimpleNamespace(getpeername=lambda: ("127.0.0.1", 80), shutdown=lambda _: None)

        def __init__(self, *_args, **_kwargs):
            pass

        def connect(self):
            pass

        def request(self, *_args):
            pass

        def getresponse(self):
            at_response.set()
            if not response_first:
                assert release_response.wait(5)
            return Limited()

        def close(self):
            closed.set()

    monkeypatch.setattr(http.client, "HTTPConnection", Connection)
    cancelled = parsed.is_set if response_first else at_response.is_set
    try:
        if stream:
            result = run_stream_api(
                api.url,
                MODEL,
                KEY_ENV,
                REQUEST,
                max_tokens=32,
                timeout=2.0,
                progress_timeout=2.0,
                reasoning_limit=100,
                cancelled=cancelled,
            )
        else:
            result = execute(api, cancelled=cancelled)
        assert result.error == "cancelled"
        assert result.confirmed_http_429 is response_first
        assert result.retry_after == (60 if response_first else None)
        assert result.http_status == (429 if response_first else None)
        assert result.reported_success is (False if response_first else None)
        q = Queue(tmp_path / "queue.db")
        limits = Pool(1, 2)
        first = q.submit(Job("first", "test", "summarize", "fixture", "api", "sample", "d" * 64))
        claim = q.claim(first, limits, timeout=2)
        q.cancel(first)
        assert not q.finish(claim, result, 1)
        record = q.inspect(first)
        assert record["state"] == ("cancelled" if response_first else "uncertain")
        assert record["attempts"][0]["observation"]["retry_after"] == result.retry_after
        status = q.pool_status("sample", limits)
        assert bool(status["cooldown_until"]) is response_first
        if response_first:
            assert status["reason"] == "pool_cooldown"
    finally:
        release_response.set()
        teardown.set()
        assert closed.wait(5)
