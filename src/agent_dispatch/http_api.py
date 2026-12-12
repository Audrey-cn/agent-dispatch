"""Single-turn Chat Completions over a direct connection. No tools, retries or redirects."""

import http.client as http
import json
import os
import re
import socket
import threading
from collections.abc import Callable
from contextlib import closing, suppress
from ipaddress import ip_address
from time import monotonic
from urllib.parse import urlsplit

from .execution import Execution

_MAX_RESPONSE = 1024 * 1024
_MAX_ARTIFACT = 64 * 1024


def validate_api(endpoint: str, model: str, key_env: str, max_tokens: int) -> None:
    """Check operator settings without connecting or looking up the secret."""
    if (
        not isinstance(endpoint, str)
        or not re.fullmatch(r"[!-~]{1,2048}", endpoint)
        or any(c in endpoint for c in ("?", "#", "\\"))
        or not isinstance(model, str)
        or not re.fullmatch(r"[!-~]{1,256}", model)
        or not isinstance(key_env, str)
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


def _parse(body: bytes, secret: str) -> Execution:
    if not body.strip():
        return Execution(reported_success=True)
    try:
        data = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_fields)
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
    if finish in ("length", "content_filter"):
        error = "truncated" if finish == "length" else "content_filtered"
        return Execution(error=error, usage=usage, model=model)
    if finish in ("tool_calls", "function_call") or (
        isinstance(message, dict) and (message.get("tool_calls") or message.get("function_call"))
    ):
        return Execution(error="unsupported_tool_call", usage=usage, model=model)
    if (
        finish != "stop"
        or not isinstance(message, dict)
        or message.get("role", "assistant") != "assistant"
        or message.get("refusal")
        or "content" not in message
    ):
        return invalid
    content = message["content"]
    if content is not None and (
        not isinstance(content, str) or secret in content or re.search(r"[\ud800-\udfff]", content)
    ):
        return invalid
    if content and len(content.encode()) > _MAX_ARTIFACT:
        return Execution(error="output_limit", usage=usage, model=model)
    artifact = content if content and content.strip() else None
    return Execution(artifact=artifact, reported_success=True, usage=usage, model=model)


def _receive(response: http.HTTPResponse, secret: str) -> Execution:
    if response.status != 200:
        error = "redirect" if 300 <= response.status < 400 else "http_error"
        if response.status in (401, 403):
            error = "auth_error"
        elif response.status == 429:
            error = "rate_limited"
        return Execution(reported_success=False, error=error)
    expected = response.length
    if expected is not None and expected > _MAX_RESPONSE:
        return Execution(error="response_too_large")
    body = response.read(_MAX_RESPONSE + 1)
    if len(body) > _MAX_RESPONSE:
        return Execution(error="response_too_large")
    if expected is not None and expected != len(body):
        return Execution(error="invalid_response")
    return _parse(body, secret)


def run_api(
    endpoint: str,
    model: str,
    key_env: str,
    prompt: str,
    *,
    timeout: float,
    max_tokens: int,
    cancelled: Callable[[], bool],
) -> Execution:
    """Bound wall time, including DNS and trickle responses. Cancellation is local only."""
    try:
        validate_api(endpoint, model, key_env, max_tokens)
    except ValueError:
        return Execution(error="invalid_config")
    if type(timeout) not in (int, float) or not 0 < timeout <= 3600 or not isinstance(prompt, str):
        return Execution(error="invalid_config")
    if cancelled():
        return Execution(error="cancelled")
    secret = os.environ.get(key_env, "")
    if not re.fullmatch(r"[!-~]{1,8192}", secret):
        return Execution(error="missing_credential")

    url = urlsplit(endpoint)
    payload = json.dumps(
        {
            "model": model,
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": max_tokens,
            "stream": False,
        }
    ).encode()
    headers = {"Content-Type": "application/json", "Authorization": f"Bearer {secret}"}
    connection = http.HTTPSConnection if url.scheme == "https" else http.HTTPConnection
    deadline = monotonic() + timeout
    stopped, done = threading.Event(), threading.Event()
    result = Execution(error="network_error")
    transport: socket.socket | None = None

    def send() -> None:
        nonlocal transport, result
        port = url.port or (443 if url.scheme == "https" else 80)
        try:
            with closing(connection(url.hostname or "", port, timeout=timeout)) as conn:
                conn.connect()
                transport = conn.sock
                if transport is None:
                    return
                if url.scheme == "http" and not ip_address(transport.getpeername()[0]).is_loopback:
                    return
                if stopped.is_set() or monotonic() >= deadline:
                    result = Execution(error="timeout")
                    return
                conn.request("POST", url.path, payload, headers)
                with conn.getresponse() as response:
                    result = _receive(response, secret)
        except TimeoutError:
            result = Execution(error="timeout")
        except (OSError, http.HTTPException, ValueError, OverflowError):
            result = Execution(error="network_error")
        finally:
            done.set()

    # Poll on the caller thread so the cancellation hook can use its own database connection.
    threading.Thread(target=send, daemon=True).start()
    try:
        while not done.wait(min(0.05, max(0.0, deadline - monotonic()))):
            if cancelled():
                return Execution(error="cancelled")
            if monotonic() >= deadline:
                return Execution(error="timeout")
        if cancelled():
            return Execution(error="cancelled", usage=result.usage, model=result.model)
        return result
    finally:
        stopped.set()
        if not done.is_set() and transport is not None:
            with suppress(OSError):
                transport.shutdown(socket.SHUT_RDWR)
