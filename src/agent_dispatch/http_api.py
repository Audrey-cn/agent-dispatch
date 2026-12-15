"""Direct HTTP transport and single-turn Chat Completions. No tools, retries or redirects."""

import http.client as http
import json
import re
import socket
import threading
from collections.abc import Callable
from contextlib import closing, suppress
from ipaddress import ip_address
from time import monotonic
from typing import Protocol
from urllib.parse import urlsplit

from .environment import RESERVED, credential_value
from .execution import Execution
from .vision import messages as vision_messages

_MAX_RESPONSE = 1024 * 1024
_MAX_ARTIFACT = 64 * 1024
LIMIT_FIELDS = ("max_tokens", "max_completion_tokens")


def validate_api(endpoint: str, model: str, key_env: str, max_tokens: int) -> None:
    """Check operator settings without connecting or looking up the secret."""
    if (
        not isinstance(endpoint, str)
        or not re.fullmatch(r"[!-~]{1,2048}", endpoint)
        or any(c in endpoint for c in ("?", "#", "\\"))
        or not isinstance(model, str)
        or not re.fullmatch(r"[!-~]{1,256}", model)
        or not isinstance(key_env, str)
        or key_env.upper() in RESERVED | {"PATH", "PWD", "OLDPWD", "SHELL", "USER", "LOGNAME"}
        or not re.fullmatch(r"[a-zA-Z_][a-zA-Z_0-9]{0,127}", key_env)
        or type(max_tokens) is not int
        or not 1 <= max_tokens <= 1_000_000
    ):
        raise ValueError("invalid_api_config")
    try:
        url = urlsplit(endpoint)
        host, port = url.hostname, url.port
    except ValueError:
        raise ValueError("invalid_api_endpoint") from None
    authority = f"[{host}]" if host and ":" in host else host
    if port is not None:
        authority = f"{authority}:{port}"
    if (
        not host
        or url.netloc.lower() != authority
        or port == 0
        or "%" in url.netloc
        or not url.path.strip("/")
        or not (
            url.scheme == "https"
            or (url.scheme == "http" and host in ("127.0.0.1", "localhost", "::1"))
        )
    ):
        raise ValueError("invalid_api_endpoint")


def _usage(data: object) -> dict[str, int] | None:
    """Keep upstream totals. Cached/reasoning counts are subsets, not additional tokens."""
    if not isinstance(data, dict):
        return None
    counters = {
        field: data.get(field) for field in ("prompt_tokens", "completion_tokens", "total_tokens")
    }
    for group, field in (
        ("prompt_tokens_details", "cached_tokens"),
        ("completion_tokens_details", "reasoning_tokens"),
    ):
        details = data.get(group)
        if isinstance(details, dict):
            counters[field] = details.get(field)
    return {k: v for k, v in counters.items() if type(v) is int and 0 <= v < 2**63} or None


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate field")
    return fields


def _decode_json(body: bytes) -> object:
    def reject_constant(_: str) -> None:
        raise ValueError("Non-JSON constant")

    return json.loads(
        body.decode("utf-8"), object_pairs_hook=_unique_fields, parse_constant=reject_constant
    )


def _has_visible_text(text: str) -> bool:
    """Classify only; never strip or normalize the original output."""
    return any(char.isprintable() and not char.isspace() for char in text)


def _cancelled_after_response(result: Execution) -> Execution:
    """Drop the artifact but keep an authoritative 429 already read from upstream."""
    limited = result.confirmed_http_429
    return Execution(
        error="cancelled",
        usage=result.usage,
        model=result.model,
        reported_success=False if limited else None,
        retry_after=result.retry_after if limited else None,
        http_status=result.http_status if limited else None,
    )


def _parse(body: bytes, secret: str) -> Execution:
    if not body.strip():
        return Execution(reported_success=True)
    try:
        data = _decode_json(body)
    except (ValueError, RecursionError):
        return Execution(error="invalid_response")
    if not isinstance(data, dict) or "error" in data:
        return Execution(error="invalid_response")
    usage = _usage(data.get("usage"))
    model = data.get("model")
    invalid = Execution(error="invalid_response", usage=usage)
    if model is not None and (
        not isinstance(model, str) or not re.fullmatch(r"[!-~]{1,256}", model) or secret in model
    ):
        return invalid
    choices = data.get("choices")
    if not isinstance(choices, list) or len(choices) != 1 or not isinstance(choices[0], dict):
        return invalid
    choice = choices[0]
    finish = choice.get("finish_reason")
    message = choice.get("message")
    if finish in ("tool_calls", "function_call") or (
        isinstance(message, dict) and (message.get("tool_calls") or message.get("function_call"))
    ):
        return Execution(error="unsupported_tool_call", usage=usage, model=model)
    if finish == "content_filter":
        return Execution(error="content_filtered", usage=usage, model=model)
    if (
        finish not in ("stop", "length")
        or not isinstance(message, dict)
        or message.get("role", "assistant") != "assistant"
        or message.get("refusal")
        or ("content" not in message and finish == "stop")
    ):
        return invalid
    content = message.get("content")
    if content is not None and (
        not isinstance(content, str) or secret in content or re.search(r"[\ud800-\udfff]", content)
    ):
        return invalid
    if content and len(content.encode()) > _MAX_ARTIFACT:
        return Execution(error="output_limit", usage=usage, model=model)
    if finish == "length":
        return Execution(error="truncated", usage=usage, model=model)
    artifact = content if content and _has_visible_text(content) else None
    return Execution(artifact=artifact, reported_success=True, usage=usage, model=model)


class _Stream(Protocol):
    deadline: float

    def progress_deadline(self) -> float: ...

    def receive(self, response: http.HTTPResponse, limit: int) -> Execution: ...


def _receive(
    response: http.HTTPResponse, limit: int = _MAX_RESPONSE, stream: _Stream | None = None
) -> bytes | Execution:
    if response.status != 200:
        error = "redirect" if 300 <= response.status < 400 else "http_error"
        if response.status in (401, 403):
            error = "auth_error"
        elif response.status == 429:
            error = "rate_limited"
            values = response.headers.get_all("Retry-After", [])
            if len(values) == 1 and re.fullmatch(r"[0-9]{1,5}", values[0].strip(" \t")):
                seconds = int(values[0])
                if seconds <= 86400:
                    return Execution(
                        reported_success=False, error=error, retry_after=seconds, http_status=429
                    )
        return Execution(reported_success=False, error=error, http_status=response.status)
    # http.client tolerates malformed lengths and prioritizes chunking over Content-Length.
    lengths = response.headers.get_all("Content-Length", [])
    encodings = response.headers.get_all("Transfer-Encoding", [])
    if encodings and (len(encodings) != 1 or not response.chunked):
        return Execution(error="invalid_response")
    if lengths and (
        len(lengths) != 1
        or not re.fullmatch(r"[0-9]+", lengths[0].strip())
        or response.length is None
        or encodings
    ):
        return Execution(error="invalid_response")
    expected = response.length
    if expected is not None and expected > limit:
        return Execution(error="response_too_large")
    if stream is not None:
        return stream.receive(response, limit)
    body = response.read(limit + 1)
    if len(body) > limit:
        return Execution(error="response_too_large")
    if expected is not None and expected != len(body):
        return Execution(error="invalid_response")
    return body


def _prepare_api(
    endpoint: str,
    model: str,
    key_env: str,
    prompt: str,
    *,
    timeout: float,
    max_tokens: int,
    cancelled: Callable[[], bool],
    limit_field: str,
    stream: bool,
    vision: str | None = None,
) -> tuple[str, bytes] | Execution:
    try:
        validate_api(endpoint, model, key_env, max_tokens)
    except ValueError:
        return Execution(error="invalid_config")
    if (
        type(timeout) not in (int, float)
        or not 0 < timeout <= 3600
        or not isinstance(prompt, str)
        or limit_field not in LIMIT_FIELDS
    ):
        return Execution(error="invalid_config")
    if cancelled():
        return Execution(error="cancelled")
    secret = credential_value(key_env)
    if not re.fullmatch(r"[!-~]{1,8192}", secret):
        return Execution(error="missing_credential")

    body: dict[str, object] = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        limit_field: max_tokens,
        "stream": stream,
    }
    if vision is not None:
        try:
            body["messages"] = vision_messages(vision, prompt)
        except ValueError:
            return Execution(error="invalid_config")
    if stream:
        body["stream_options"] = {"include_usage": True}
    return secret, json.dumps(body).encode()


def run_api(
    endpoint: str,
    model: str,
    key_env: str,
    prompt: str,
    *,
    timeout: float,
    max_tokens: int,
    cancelled: Callable[[], bool],
    limit_field: str = "max_tokens",
    vision: str | None = None,
) -> Execution:
    """Bound wall time, including DNS and trickle responses. Cancellation is local only."""
    request = _prepare_api(
        endpoint,
        model,
        key_env,
        prompt,
        timeout=timeout,
        max_tokens=max_tokens,
        cancelled=cancelled,
        limit_field=limit_field,
        stream=False,
        vision=vision,
    )
    if isinstance(request, Execution):
        return request
    secret, payload = request
    received = _request(endpoint, secret, timeout=timeout, cancelled=cancelled, payload=payload)
    result = _parse(received, secret) if isinstance(received, bytes) else received
    if result.error not in ("cancelled", "timeout") and cancelled():
        return _cancelled_after_response(result)
    return result


def _request(
    endpoint: str,
    secret: str | None,
    *,
    timeout: float,
    cancelled: Callable[[], bool],
    payload: bytes | None = None,
    limit: int = _MAX_RESPONSE,
    stream: _Stream | None = None,
    messages: bool = False,
) -> bytes | Execution:
    """Bounded, non-redirecting transport. Only public GETs may omit credentials."""
    url = urlsplit(endpoint)
    if secret is None:
        if payload is not None or url.scheme != "https":
            return Execution(error="invalid_config")
        headers = {"User-Agent": "agent-dispatch", "Accept": "application/json"}
    elif messages:
        headers = {"x-api-key": secret, "anthropic-version": "2023-06-01"}
    else:
        headers = {"Authorization": f"Bearer {secret}"}
    if payload is not None:
        headers["Content-Type"] = "application/json"
    if stream is not None:
        headers["Accept"] = "text/event-stream"
    connection = http.HTTPSConnection if url.scheme == "https" else http.HTTPConnection
    deadline = stream.deadline if stream else monotonic() + timeout
    stopped, done = threading.Event(), threading.Event()
    wake, send_gate = threading.Event(), threading.Event()
    settlement_lock = threading.Lock()
    confirmed_limit: Execution | None = None

    def cancel() -> Execution:
        # The cancellation callback can block while the reader parses the response.
        # Re-read the evidence after the callback, before shutting down the socket.
        with settlement_lock:
            stopped.set()
            if confirmed_limit is not None:
                return _cancelled_after_response(confirmed_limit)
            return Execution(error="cancelled")

    result: bytes | Execution = Execution(error="network_error")
    transport: socket.socket | None = None

    def due() -> float:
        return min(deadline, stream.progress_deadline()) if stream else deadline

    def expired() -> Execution:
        return Execution(error="progress_timeout" if due() < deadline else "timeout")

    def send() -> None:
        nonlocal transport, result, confirmed_limit
        port = url.port or (443 if url.scheme == "https" else 80)
        try:
            with closing(connection(url.hostname or "", port, timeout=timeout)) as conn:
                conn.connect()
                transport = conn.sock
                if transport is None:
                    return
                if url.scheme == "http" and not ip_address(transport.getpeername()[0]).is_loopback:
                    return
                # Even a fast connect can race cancellation. Wait for a fresh check
                # on the caller thread before sending credentials or a request body.
                wake.set()
                send_gate.wait()
                if stopped.is_set() or monotonic() >= due():
                    result = expired()
                    return
                path = url.path + ("?" + url.query if url.query else "")
                conn.request("GET" if payload is None else "POST", path, payload, headers)
                with conn.getresponse() as response:
                    result = _receive(response, limit, stream)
                    if isinstance(result, Execution) and result.confirmed_http_429:
                        with settlement_lock:
                            if not stopped.is_set():
                                confirmed_limit = result
        except TimeoutError:
            result = Execution(error="timeout")
        except (OSError, http.HTTPException, ValueError, OverflowError):
            result = Execution(error="network_error")
        finally:
            done.set()
            wake.set()

    # Poll on the caller thread so the cancellation hook can use its own database connection.
    threading.Thread(target=send, daemon=True).start()
    try:
        while True:
            notified = wake.wait(min(0.05, max(0.0, due() - monotonic())))
            if done.is_set():
                return result
            if cancelled():
                return cancel()
            if monotonic() >= due():
                return expired()
            if notified:
                wake.clear()
                send_gate.set()
    finally:
        stopped.set()
        send_gate.set()
        if not done.is_set() and transport is not None:
            with suppress(OSError):
                transport.shutdown(socket.SHUT_RDWR)
