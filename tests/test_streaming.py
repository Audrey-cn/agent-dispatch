"""Loopback Chat Completions fixtures. No provider, account or credential required."""

import http.client
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from agent_dispatch.http_api import run_api
from agent_dispatch.streaming import run_stream_api

KEY = "DISPATCH_TEST_STREAM_KEY"
SECRET = "fixture-stream-token"
DONE = b"data: [DONE]\n\n"


def event(data):
    return b"data: " + json.dumps(data, ensure_ascii=False).encode() + b"\n\n"


def chunk(content=None, *, finish=None, **fields):
    delta = {"content": content, **fields}
    return event({"choices": [{"delta": delta, "finish_reason": finish, "index": 0}]})


STOP = chunk(finish="stop")
TRAILER = event({"choices": [], "usage": {"total_tokens": 12}})
TEXT = chunk("partial")


@pytest.fixture
def api(monkeypatch):
    monkeypatch.setenv(KEY, SECRET)
    state = SimpleNamespace(
        status=200,
        parts=[TEXT, STOP, DONE],
        mime="text/event-stream; charset=utf-8",
        headers=[],
        requests=[],
        delay=0,
        framing="length",
        sent=threading.Event(),
        closed=threading.Event(),
    )

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = self.rfile.read(int(self.headers["Content-Length"]))
            state.requests.append((self.path, self.headers, json.loads(payload)))
            self.send_response(state.status)
            self.send_header("Content-Type", state.mime)
            self.send_header("Location", state.url + "/redirected")
            for key, value in state.headers:
                self.send_header(key, value)
            chunked = state.framing in ("chunked", "broken_chunk")
            if chunked:
                self.send_header("Transfer-Encoding", "chunked")
            elif state.framing in ("length", "short"):
                size = sum(map(len, state.parts)) + (state.framing == "short")
                self.send_header("Content-Length", str(size))
            self.end_headers()
            try:
                for i, part in enumerate(state.parts):
                    if i and state.delay:
                        time.sleep(state.delay)
                    if chunked:
                        part = f"{len(part):x}\r\n".encode() + part + b"\r\n"
                    self.wfile.write(part)
                    state.sent.set()
                if state.framing == "chunked":
                    self.wfile.write(b"0\r\n\r\n")
                if state.framing == "stall":
                    self.connection.settimeout(2)
                    if not self.connection.recv(1):
                        state.closed.set()
            except TimeoutError:
                pass
            except OSError:
                state.closed.set()

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        state.url = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        worker = threading.Thread(target=server.serve_forever, args=(0.005,), daemon=True)
        worker.start()
        try:
            yield state
        finally:
            server.shutdown()
            worker.join(timeout=2)


def run(api, **overrides):
    options = {
        "timeout": 2,
        "progress_timeout": 1,
        "reasoning_limit": 100,
        "max_tokens": 32,
        "cancelled": lambda: False,
        **overrides,
    }
    result = run_stream_api(api.url, "fixture", KEY, "问题", **options)
    assert SECRET not in repr(result)
    if result.error:
        assert result.artifact is None and not result.reported_success
    return result


@pytest.mark.parametrize("eol", [b"\n", b"\r", b"\r\n"])
def test_streamed_text_ignores_metadata_and_thinking_even_at_byte_boundaries(api, eol):
    api.framing = "chunked"
    start = event(
        {
            "choices": [{"delta": {"role": "assistant"}}],
            "model": "fixture-actual",
            "usage": {"total_tokens": 2},
        }
    )
    usage = {
        "prompt_tokens": 7,
        "completion_tokens": 3,
        "total_tokens": 10,
        "prompt_tokens_details": {"cached_tokens": 2},
        "completion_tokens_details": {"reasoning_tokens": 1},
    }
    body = (
        b"\xef\xbb\xbf: comment\nid: 9\nretry: 500\n\n"
        b"event: ping\ndata: {}\n\n"
        + start
        + chunk(reasoning="思", reasoning_content="考")
        + b'event: message\ndata: {"choices":\ndata: [{"delta":{"content":"  "}}]}\n\n'
        + chunk("答")
        + chunk("案\n", finish="stop")
        + event({"choices": [], "usage": usage})
        + DONE
    )
    api.parts = [bytes([b]) for b in body.replace(b"\n", eol)]
    result = run(api, limit_field="max_completion_tokens", reasoning_limit=2)
    assert result.reported_success and result.artifact == "  答案\n"
    assert result.model == "fixture-actual" and "思" not in repr(result)
    assert result.usage == {
        "prompt_tokens": 7,
        "completion_tokens": 3,
        "total_tokens": 10,
        "cached_tokens": 2,
        "reasoning_tokens": 1,
    }
    p = result.progress
    assert p["reasoning_chars"] == 2 and p["output_chars"] == 5
    assert 0 <= p["first_byte_ms"] <= p["first_output_ms"] <= p["last_progress_ms"]
    assert all(type(v) is int for v in p.values())
    ((path, headers, body),) = api.requests
    assert path == "/v1/chat/completions"
    assert headers["Authorization"] == f"Bearer {SECRET}"
    assert headers["Accept"] == "text/event-stream"
    assert body == {
        "model": "fixture",
        "max_completion_tokens": 32,
        "messages": [{"role": "user", "content": "问题"}],
        "stream": True,
        "stream_options": {"include_usage": True},
    }


@pytest.mark.parametrize("blank", [" \t\n", "\u200b\ufeff"])
def test_completed_without_text_leaves_artifact_and_timings_unknown(api, blank):
    api.parts = [chunk(reasoning_content="private"), chunk(blank), STOP, DONE]
    result = run(api)
    assert result.reported_success and result.artifact is None
    assert "private" not in repr(result) and result.usage is None
    assert set(result.progress) == {"reasoning_chars", "first_byte_ms", "output_chars"}


@pytest.mark.parametrize(
    "noise", [b":ping\n\n", chunk(" \n"), chunk("\u200b"), chunk(reasoning="private")]
)
def test_only_real_text_resets_deadline(api, noise):
    api.delay = 0.035
    api.parts = [TEXT] + [noise] * 12 + [STOP, DONE]
    result = run(api, progress_timeout=0.18)
    assert result.error == "progress_timeout"
    assert result.progress["first_output_ms"] == result.progress["last_progress_ms"]
    assert "partial" not in repr(result) and "private" not in repr(result)
    assert len(api.requests) == 1


def test_new_text_extends_deadline_but_does_not_override_total_timeout(api):
    api.delay = 0.055
    api.parts = [chunk("答")] * 6 + [STOP + DONE]
    result = run(api, progress_timeout=0.22)
    assert result.artifact == "答" * 6
    assert result.progress["last_progress_ms"] >= 220
    api.parts = [chunk("字")] * 16
    result = run(api, timeout=0.35, progress_timeout=0.22)
    assert result.error == "timeout" and result.progress["output_chars"] >= 2


@pytest.mark.parametrize("part", [b"", b": ping\n\n", b"data: {", chunk(reasoning_content="烦")])
def test_no_initial_text_times_out_and_closes_socket(api, part):
    api.framing = "stall"
    api.parts = [part]
    result = run(api, progress_timeout=0.15)
    assert result.error == "progress_timeout" and api.closed.wait(1)
    assert bool(result.progress) == bool(part)
    assert "first_output_ms" not in (result.progress or {})


def test_reasoning_budget_breached_discards_partial_and_closes_socket(api):
    api.framing = "stall"
    api.parts = [TEXT, chunk(reasoning="想"), chunk(reasoning_content="再想")]
    result = run(api, reasoning_limit=2)
    assert result.error == "reasoning_limit" and api.closed.wait(1)
    assert result.progress["reasoning_chars"] == 3
    assert result.progress["output_chars"] == 7 and "想" not in repr(result)


def test_cancel_while_reading_closes_socket_and_discards_text(api):
    api.framing = "stall"
    api.parts = [TEXT]
    assert run(api, cancelled=api.sent.is_set).error == "cancelled"
    assert api.closed.wait(1)


def test_total_timeout_wins_on_equal_deadlines(api):
    api.framing = "stall"
    api.parts = [b": ping\n\n"]
    assert run(api, timeout=0.15, progress_timeout=0.15).error == "timeout"
    assert api.closed.wait(1)


@pytest.mark.parametrize(("elapsed", "error"), [(1.1, "progress_timeout"), (2.1, "timeout")])
def test_late_text_cannot_revive_expired_deadline_between_polls(api, monkeypatch, elapsed, error):
    from agent_dispatch import streaming

    start = time.monotonic()
    monkeypatch.setattr(streaming, "monotonic", lambda: start + (elapsed if api.requests else 0))
    result = run(api)
    assert result.error == error and not result.progress


def test_cancellation_on_return_suppresses_complete_response(api, monkeypatch):
    from agent_dispatch import streaming

    cancelled = threading.Event()
    request = streaming._request

    def cancel_on_return(*args, **kwargs):
        result = request(*args, **kwargs)
        cancelled.set()
        return result

    monkeypatch.setattr(streaming, "_request", cancel_on_return)
    api.parts = [TEXT, STOP, TRAILER, DONE]
    result = run(api, cancelled=cancelled.is_set)
    assert result.error == "cancelled" and result.usage == {"total_tokens": 12}


def test_expired_progress_deadline_prevents_late_send(api, monkeypatch):
    connect = http.client.HTTPConnection.connect
    close = http.client.HTTPConnection.close
    release, closed = threading.Event(), threading.Event()

    def delayed(conn):
        release.wait(2)
        connect(conn)

    def notify(conn):
        close(conn)
        closed.set()

    monkeypatch.setattr(http.client.HTTPConnection, "connect", delayed)
    monkeypatch.setattr(http.client.HTTPConnection, "close", notify)
    try:
        assert run(api, progress_timeout=0.1).error == "progress_timeout"
    finally:
        release.set()
    assert closed.wait(1) and not api.requests


@pytest.mark.parametrize("connected", [False, True])
def test_plain_http_requires_verified_loopback_peer_before_body_or_key(api, monkeypatch, connected):
    sent = threading.Event()

    def connect(conn):
        if connected:
            conn.sock = SimpleNamespace(getpeername=lambda: ("192.0.2.1", 80), close=lambda: None)

    monkeypatch.setattr(http.client.HTTPConnection, "connect", connect)
    monkeypatch.setattr(http.client.HTTPConnection, "request", lambda *args: sent.set())
    api.url = "http://localhost/v1/chat/completions"
    assert run(api).error == "network_error" and not sent.is_set()


@pytest.mark.parametrize(
    ("data", "error"),
    [
        (chunk(finish="length") + TRAILER, "truncated"),
        (chunk(finish="content_filter") + TRAILER, "content_filtered"),
        (chunk(finish="tool_calls") + TRAILER, "unsupported_tool_call"),
        (chunk(finish="function_call"), "unsupported_tool_call"),
        (chunk(tool_calls=[{"id": "x"}]) + STOP, "unsupported_tool_call"),
        (chunk(function_call={"name": "f"}) + STOP, "unsupported_tool_call"),
        (chunk("多" * 22000), "output_limit"),
    ],
)
def test_non_text_or_incomplete_output_never_delivered(api, data, error):
    api.parts = [TEXT, data, DONE]
    result = run(api)
    assert result.error == error
    if TRAILER in data:
        assert result.usage == {"total_tokens": 12}


@pytest.mark.parametrize(
    "incomplete",
    [
        b"",
        TEXT,
        DONE,
        TEXT + STOP,
        TEXT + DONE,
        STOP + DONE[:-1],
        TEXT + STOP + DONE + DONE,
        TEXT + STOP + TRAILER + TRAILER + DONE,
        TEXT + STOP + TEXT + DONE,
        TEXT + TRAILER + STOP + DONE,
        TEXT + chunk(finish="tool_calls"),
    ],
)
def test_stream_requires_one_terminal_choice_and_one_done_sentinel(api, incomplete):
    api.parts = [incomplete]
    assert run(api).error == "invalid_response"


@pytest.mark.parametrize(
    "invalid",
    [
        b"data: {",
        b"data: \xff\n\n",
        b"event: error\ndata: {}\n\n",
        b"invalid\n\n",
        b'data: {"choices":[],"choices":[]}\n\n',
        b'data: {"choices":[{"delta":{"content":"\\ud800"}}]}\n\n',
        event([]),
        event({"error": SECRET}),
        event({"choices": [None]}),
        event({"choices": [{"delta": {}, "index": True}]}),
        event({"choices": [{"delta": {}, "index": 1}]}),
        event({"choices": [{"delta": {}}, {"delta": {}}]}),
        event({"choices": [{"message": {"content": "no delta"}}]}),
        event({"choices": [{"delta": {}}], "usage": "invalid"}),
        event({"choices": [{"delta": {}}], "model": SECRET}),
        event({"choices": [{"delta": {}}], "model": "a"})
        + event({"choices": [{"delta": {}}], "model": "b"}),
        event({"choices": [{"delta": {}}], "id": "a"})
        + event({"choices": [{"delta": {}}], "id": "b"}),
        event({"choices": [{"delta": {}}], "object": "wrong"}),
        chunk(finish="bogus"),
        chunk(role="user"),
        chunk(refusal="no"),
        chunk(audio={"data": SECRET}),
        chunk({"text": "mixed"}),
        chunk(reasoning=False),
        chunk(reasoning_details=["opaque"]),
        chunk("fixture-") + chunk("stream-token"),
        chunk("<thi") + chunk("nk>private"),
        chunk("private</THI") + chunk("NK>"),
    ],
)
def test_malformed_or_ambiguous_data_preserves_no_partial_artifact(api, invalid):
    api.parts = [TEXT, invalid, STOP, DONE]
    assert run(api).error == "invalid_response"


@pytest.mark.parametrize("mode", ["short", "broken_chunk", "conflict", "compressed", "json"])
def test_incomplete_or_wrong_http_framing(api, mode):
    api.framing = mode
    if mode == "conflict":
        api.framing = "chunked"
        api.headers.append(("Content-Length", "1"))
    if mode == "compressed":
        api.headers.append(("Content-Encoding", "gzip"))
    if mode == "json":
        api.mime = "application/json"
    assert run(api).error == "invalid_response"


@pytest.mark.parametrize("framing", ["chunked", "length"])
def test_response_budget_includes_ignored_comments(api, framing):
    api.framing = framing
    api.parts = [b":" + b"x" * (1024 * 1024) + b"\n\n", TEXT, STOP, DONE]
    assert run(api).error == "response_too_large"


@pytest.mark.parametrize(
    ("status", "error"),
    [
        (301, "redirect"),
        (307, "redirect"),
        (401, "auth_error"),
        (403, "auth_error"),
        (500, "http_error"),
    ],
)
def test_non_success_no_redirect_no_leak_no_retry(api, status, error):
    api.status = status
    api.parts = [SECRET.encode()]
    api.headers = [("Retry-After", "7")]
    result = run(api)
    assert result.error == error and result.retry_after is None and not result.progress
    assert len(api.requests) == 1


@pytest.mark.parametrize(
    ("values", "seconds"),
    [
        ([], None),
        (["7"], 7),
        (["0"], 0),
        (["86400"], 86400),
        (["86401"], None),
        (["9", "9"], None),
        (["7, 7"], None),
        (["-1"], None),
        (["1.5"], None),
        (["Thu, 01 Jan 2026 00:00:00 GMT"], None),
        (["1" * 4500], None),
    ],
)
def test_only_bounded_unique_retry_after_seconds_on_429(api, values, seconds):
    api.status = 429
    api.headers = [("Retry-After", v) for v in values]
    api.parts = [SECRET.encode()]
    plain = run_api(
        api.url, "fixture", KEY, "test", timeout=2, max_tokens=8, cancelled=lambda: False
    )
    for result in (run(api), plain):
        assert result.error == "rate_limited" and result.reported_success is False
        assert result.retry_after == seconds and SECRET not in repr(result)
    assert len(api.requests) == 2


def test_invalid_config_missing_credential_or_precancelled_never_sends(api, monkeypatch):
    for overrides in (
        {"progress_timeout": 0},
        {"progress_timeout": 3},
        {"progress_timeout": float("nan")},
        {"progress_timeout": True},
        {"timeout": "bad"},
        {"reasoning_limit": False},
        {"reasoning_limit": 0},
        {"reasoning_limit": 1000001},
        {"reasoning_limit": 1.5},
        {"limit_field": "response_limit"},
        {"max_tokens": 0},
    ):
        assert run(api, **overrides).error == "invalid_config"
    assert run(api, cancelled=lambda: True).error == "cancelled"
    monkeypatch.setenv(KEY, "bad\nkey")
    assert run(api).error == "missing_credential"
    monkeypatch.delenv(KEY)
    assert run(api).error == "missing_credential"
    api.url += "?invalid"
    assert run(api).error == "invalid_config"
    assert not api.requests


@pytest.mark.parametrize("stream", [False, True], ids=["plain", "stream"])
@pytest.mark.parametrize(("header", "expected_wait"), [("60", 60), ("0", 0), ("invalid", None)])
def test_cancel_after_http_429_keeps_task_receipt_and_pool_cooldown(
    api, tmp_path, monkeypatch, stream, header, expected_wait
):
    from agent_dispatch import http_api, streaming
    from agent_dispatch.queue import Job, Pool, Queue

    api.status = 429
    api.headers = [("Retry-After", header)]
    api.parts = [b"fixture rejected"]
    store = Queue(tmp_path / "queue.db")
    limits = Pool(1, 5)

    def submit(key, pool="fixture-pool"):
        return store.submit(Job(key, "test", "summarize", "fixture", "api", pool, "d" * 64))

    first = submit("first")
    next_same = submit("next")
    independent = submit("independent", "other-pool")
    claim = store.claim(first, limits, timeout=2)
    transport = streaming if stream else http_api
    request = transport._request

    def cancel_on_return(*args, **kwargs):
        received = request(*args, **kwargs)
        assert received.http_status == 429
        store.cancel(first)
        return received

    monkeypatch.setattr(transport, "_request", cancel_on_return)

    def cancelled():
        return store.cancelled(claim)

    if stream:
        result = run(api, cancelled=cancelled)
    else:
        result = run_api(
            api.url, "fixture", KEY, "test", timeout=2, max_tokens=8, cancelled=cancelled
        )

    assert not store.finish(claim, result, 1)
    record = store.inspect(first, show_artifact=True)
    assert record["state"] == record["attempts"][0]["state"] == "cancelled"
    assert record["events"][-1]["reason"] == record["attempts"][0]["reason"] == "cancel_requested"
    assert record["artifact"] is None
    receipt = record["attempts"][0]["observation"]
    assert receipt["error"] == "cancelled"
    assert receipt["http_status"] == 429 and receipt["retry_after"] == expected_wait
    assert receipt["reported_success"] is False

    pool = store.pool_status("fixture-pool", limits)
    assert pool["held"] == 0
    if expected_wait:
        assert pool["reason"] == "pool_cooldown"
        with pytest.raises(ValueError, match="^pool_cooldown$"):
            store.claim(next_same, limits, timeout=2)
        assert store.inspect(next_same)["attempts"] == []
    else:
        assert pool["reason"] is None
        assert store.claim(next_same, limits, timeout=2).task_id == next_same
    assert store.claim(independent, limits, timeout=2).task_id == independent
    assert len(api.requests) == 1
