"""One authorized Messages request for a single-turn, empty, managed Claude process.

The child gets a single-use local capability, never the upstream credential. No
part of the client's system prompt, metadata or tools becomes an upstream input.
"""

import re
import secrets
import socket
import threading
import time
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass, field, replace
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Any

from .cli_events import MAX_OUTPUT_BYTES
from .execution import Execution
from .http_api import _decode_json, _request
from .private_files import encode_json
from .process import run_cli
from .sessions import ClientSession
from .token_usage import valid_counter

Json = dict[str, Any]
_FIELDS = {
    "input_tokens": "inputTokens",
    "output_tokens": "outputTokens",
    "cache_creation_input_tokens": "cacheCreationInputTokens",
    "cache_read_input_tokens": "cacheReadInputTokens",
}


@dataclass(frozen=True)
class _LocalSession(ClientSession):
    nonce: str = field(repr=False)
    output: int

    def credential(self) -> str:
        return self.nonce

    def launch(self, executable: str, token: str) -> tuple[tuple[str, ...], dict[str, str]]:
        argv, env = super().launch(executable, token)
        env["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] = str(self.output)
        env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] = "1"
        return (*argv, "--output-format", "json", "--max-turns", "1"), env


def _usage(raw: object) -> dict[str, int]:
    """Messages reports disjoint uncached, cache creation, cache read and output counts."""
    if not isinstance(raw, dict) or any(not valid_counter(raw.get(k)) for k in _FIELDS):
        raise ValueError
    cached = raw["cache_read_input_tokens"]
    prompt = raw["input_tokens"] + raw["cache_creation_input_tokens"] + cached
    output = raw["output_tokens"]
    total = prompt + output
    if (
        not valid_counter(total)
        or "total_tokens" in raw
        and (not valid_counter(raw["total_tokens"]) or raw["total_tokens"] != total)
        or not isinstance(raw.get("server_tool_use", {}), dict)
        or any(type(n) is not int or n != 0 for n in raw.get("server_tool_use", {}).values())
    ):
        raise ValueError
    return dict(
        prompt_tokens=prompt,
        completion_tokens=output,
        total_tokens=total,
        cached_tokens=cached,
        messages_v1=1,
        cache_creation_input_tokens=raw["cache_creation_input_tokens"],
    )


_CONTEXT_SUFFIX = re.compile(r"\[\d+[kKmM]\]$")


def _wire_model(model: str) -> str:
    return _CONTEXT_SUFFIX.sub("", model).strip()


def _model_matches(actual: object, expected: str) -> bool:
    if not isinstance(actual, str) or not actual:
        return False
    if actual == expected:
        return True
    wire = _wire_model(expected)
    if wire == expected:
        return False
    # Claude Code strips `[1M]` on the wire and lowercases only the `[1m]` tag in modelUsage.
    return actual == wire or (
        _wire_model(actual) == wire and actual[len(wire) :].lower() == expected[len(wire) :].lower()
    )


def _provider(data: bytes, requested: str, secret: str, cap: int) -> tuple[Execution, Json]:
    """No supplied headers, tool calls, reasoning or untrusted IDs can reach the CLI."""
    invalid = Execution(error="invalid_response", http_status=200)
    try:
        d = _decode_json(data)
        if not isinstance(d, dict) or "error" in d:
            raise ValueError
        counts = _usage(d.get("usage"))
        invalid = replace(invalid, usage=counts)
        if (
            d.get("type") != "message"
            or d.get("role") != "assistant"
            or not _model_matches(d.get("model"), requested)
            or secret in requested
            or counts["completion_tokens"] > cap
        ):
            raise ValueError
        invalid = replace(invalid, model=requested)
        if d.get("stop_reason") == "max_tokens":
            return replace(invalid, error="truncated"), {}
        blocks = d.get("content")
        if (
            d.get("stop_reason") != "end_turn"
            or not isinstance(blocks, list)
            or any(
                not isinstance(b, dict)
                or b.get("type") not in ("text", "thinking", "redacted_thinking")
                for b in blocks
            )
        ):
            raise ValueError
        texts = [b.get("text") for b in blocks if b["type"] == "text"]
        if len(texts) != 1 or not isinstance(texts[0], str):
            raise ValueError
        text = texts[0]
        if not text.strip() or secret in text or len(text.encode()) > MAX_OUTPUT_BYTES:
            raise ValueError
        return replace(invalid, error=None, artifact=text), {k: d["usage"][k] for k in _FIELDS}
    except (ValueError, RecursionError, OverflowError):
        return invalid, {}


def _events(model: str, text: str, usage: Json) -> bytes:
    """Serialize only the verified upstream text and counters for the local client."""
    msg: Json = dict(
        type="message",
        role="assistant",
        id="msg_" + secrets.token_hex(12),
        model=model,
        content=[],
        stop_reason=None,
        stop_sequence=None,
        usage=dict(usage, output_tokens=0),
    )
    events: list[Json] = [
        dict(type="message_start", message=msg),
        dict(type="content_block_start", index=0, content_block=dict(type="text", text="")),
        dict(type="content_block_delta", index=0, delta=dict(type="text_delta", text=text)),
        dict(type="content_block_stop", index=0),
        dict(
            type="message_delta",
            delta=dict(stop_reason="end_turn", stop_sequence=None),
            usage=dict(output_tokens=usage["output_tokens"]),
        ),
        dict(type="message_stop"),
    ]
    return b"".join(
        b"event: " + e["type"].encode() + b"\ndata: " + encode_json(e) + b"\n\n" for e in events
    )


def _receipt(client: Execution, upstream: Execution, raw: Json) -> Execution:
    blank = replace(upstream, artifact=None, reported_success=False, exit_code=client.exit_code)
    if upstream.error:
        return blank
    if client.error:
        return replace(blank, error=client.error)
    try:
        d = _decode_json((client.artifact or "").encode())
        if (
            type(client.exit_code) is not int
            or client.exit_code != 0
            or client.reported_success is not True
            or not isinstance(d, dict)
            or d.get("type") != "result"
            or d.get("subtype") != "success"
            or d.get("is_error") is not False
            or type(d.get("num_turns")) is not int
            or d["num_turns"] != 1
            or d.get("stop_reason") != "end_turn"
            or d.get("permission_denials") != []
            or d.get("result") != upstream.artifact
            or _usage(d.get("usage")) != upstream.usage
            or any(d["usage"][k] != raw[k] for k in _FIELDS)
        ):
            raise ValueError
        models = d.get("modelUsage")
        if (
            not isinstance(models, dict)
            or len(models) != 1
            or not upstream.model
            or not _model_matches(next(iter(models)), upstream.model)
        ):
            raise ValueError
        usage_key = next(iter(models))
        detail = models[usage_key]
        wire = _wire_model(upstream.model)
        if (
            not isinstance(detail, dict)
            # Some CLI builds lowercase or strip trailing `[1M]` context tags.
            or detail.get("canonicalModel", usage_key)
            not in (upstream.model, upstream.model.lower(), wire, wire.lower())
            or type(detail.get("webSearchRequests", 0)) is not int
            or detail.get("webSearchRequests", 0) != 0
            or any(
                not valid_counter(detail.get(v)) or detail[v] != raw[k] for k, v in _FIELDS.items()
            )
        ):
            raise ValueError
    except (ValueError, RecursionError, OverflowError):
        return replace(blank, error="invalid_output")
    return replace(upstream, exit_code=0, reported_success=True)


def _allowed(data: bytes, model: str, prompt: str) -> bool:
    d = _decode_json(data)
    if (
        not isinstance(d, dict)
        or not _model_matches(d.get("model"), model)
        or d.get("stream") is not True
        or d.get("tools", []) != []
        or d.get("tool_choice")
        or d.get("mcp_servers")
    ):
        return False
    messages = d.get("messages")
    if not isinstance(messages, list) or len(messages) != 1 or not isinstance(messages[0], dict):
        return False
    content = messages[0].get("content")
    return bool(
        messages[0].get("role") == "user"
        and isinstance(content, list)
        and len(content) == 1
        and isinstance(content[0], dict)
        and content[0].get("type") == "text"
        and content[0].get("text") == prompt
    )


def run_metered(
    executable: str,
    session: ClientSession,
    prompt: str,
    *,
    timeout: float,
    max_tokens: int,
    cancelled: Callable[[], bool],
) -> Execution:
    """Gate a single, canonical request and independently verify both receipts."""
    if (
        session.client != "claude"
        or type(max_tokens) is not int
        or not 1 <= max_tokens <= 1_000_000
    ):
        return Execution(error="invalid_config")
    key = session.credential()
    if key in prompt or key in session.model:
        return Execution(error="invalid_config")
    nonce = secrets.token_hex(32)
    stopped = threading.Event()
    started = False
    rejected = False
    deadline = time.monotonic() + timeout
    upstream = Execution(error="invalid_output")
    counters: Json = {}

    def abort() -> bool:
        return stopped.is_set() or time.monotonic() >= deadline or cancelled()

    class Handler(BaseHTTPRequestHandler):
        timeout = 1.0

        def log_message(self, format: str, *args: object) -> None:
            pass

        def do_POST(self) -> None:
            nonlocal started, rejected, upstream, counters
            if self.headers.get_all("x-api-key", []) != [nonce]:
                self.send_error(403)
                return
            try:
                lengths = self.headers.get_all("Content-Length", [])
                if (
                    started
                    or rejected
                    or self.path.partition("?")[0] != "/v1/messages"
                    or self.headers.get("Transfer-Encoding") is not None
                    or len(lengths) != 1
                    or not 0 < (size := int(lengths[0])) <= 512 * 1024
                    or not _allowed(self.rfile.read(size), session.model, prompt)
                    or abort()
                ):
                    raise ValueError
                # The server is single-threaded. Never grant a second send on any response.
                started = True
                payload = encode_json(
                    dict(
                        model=session.model,
                        messages=[dict(role="user", content=prompt)],
                        max_tokens=max_tokens,
                        stream=False,
                    )
                )
                response = _request(
                    session.base_url + "/v1/messages",
                    key,
                    timeout=max(0.001, deadline - time.monotonic()),
                    cancelled=abort,
                    payload=payload,
                    messages=True,
                )
                if isinstance(response, Execution):
                    upstream = response
                else:
                    upstream, counters = _provider(response, session.model, key, max_tokens)
                if upstream.error or not upstream.artifact:
                    self.send_error(400)
                    return
                body = _events(session.model, upstream.artifact, counters)
            except (ValueError, OverflowError, RecursionError):
                rejected = True
                self.send_error(403)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    class Server(HTTPServer):
        active: socket.socket | None = None

        def get_request(self) -> tuple[socket.socket, Any]:
            conn, addr = self.socket.accept()
            self.active = conn
            if stopped.is_set():
                conn.close()
                raise OSError
            return conn, addr

        # Avoid probing the machine's name service when binding a private loopback socket.
        def server_bind(self) -> None:
            self.socket.bind(self.server_address)
            self.server_address = self.socket.getsockname()
            self.server_port = self.server_address[1]
            self.server_name = "127.0.0.1"

        def handle_error(self, request: Any, client_address: Any) -> None:
            nonlocal rejected
            rejected = True

    with Server(("127.0.0.1", 0), Handler) as server:
        local = _LocalSession(
            "claude",
            f"http://127.0.0.1:{server.server_port}",
            "LOCAL_SESSION_KEY",
            session.model,
            nonce,
            max_tokens,
        )
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            client = run_cli(
                (executable,), prompt, timeout=timeout, cancelled=cancelled, session=local
            )
        finally:
            stopped.set()
            # Break even a trickle-fed header from another local process before joining.
            if server.active is not None:
                with suppress(OSError):
                    server.active.shutdown(socket.SHUT_RDWR)
            server.shutdown()
            thread.join()
    if not started:
        return Execution(
            error=client.error or "invalid_output",
            exit_code=client.exit_code,
            reported_success=False,
        )
    if rejected and not upstream.error:
        upstream = replace(upstream, artifact=None, error="invalid_response")
    return _receipt(client, upstream, counters)
