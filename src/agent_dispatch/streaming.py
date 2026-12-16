"""Opt-in Chat Completions streaming. Only final, complete text can become an artifact."""

import http.client as http
import re
from collections.abc import Callable
from dataclasses import replace
from time import monotonic

from .execution import Execution
from .http_api import (
    _MAX_ARTIFACT,
    _cancelled_after_response,
    _decode_json,
    _has_visible_text,
    _prepare_api,
    _request,
    _usage,
)
from .sse import events


class _Stop(Exception):
    """A local stop reason. Never carry upstream text across the transport boundary."""


def _text(value: object) -> str:
    if value is None:
        return ""
    if not isinstance(value, str) or re.search(r"[\ud800-\udfff]", value):
        raise ValueError
    return value


class _Reader:
    def __init__(
        self, secret: str, timeout: float, progress_timeout: float, reasoning_limit: int
    ) -> None:
        self.secret = secret
        self.start = self.last = monotonic()
        self.deadline = self.start + timeout
        self.interval = progress_timeout
        self.reasoning_limit = reasoning_limit
        self.metrics: dict[str, int] = {}
        self.usage: dict[str, int] | None = None
        self.model: str | None = None
        self.completion: str | None = None
        self.finish: str | None = None
        self.tool_call = False
        self.trailing_usage = False
        self.parts: list[str] = []
        self.tail = ""
        self.size = 0

    def progress_deadline(self) -> float:
        return self.last + self.interval

    def _now(self) -> float:
        now = monotonic()
        if now >= self.deadline:
            raise _Stop("timeout")
        if now >= self.progress_deadline():
            raise _Stop("progress_timeout")
        return now

    def _received(self) -> None:
        self.metrics.setdefault("first_byte_ms", int((self._now() - self.start) * 1000))

    def _delta(self, delta: dict[str, object]) -> None:
        if delta.get("tool_calls") or delta.get("function_call"):
            # Do not execute calls. Wait for the final receipt and usage.
            self.tool_call = True
        if (
            delta.get("role", "assistant") != "assistant"
            or delta.get("refusal")
            or delta.get("audio")
            or delta.get("reasoning_details")
        ):
            raise ValueError

        for name in ("reasoning_content", "reasoning"):
            # Count and drop explicit thinking. It never advances the text deadline.
            reasoning = _text(delta.get(name))
            if reasoning:
                count = self.metrics.get("reasoning_chars", 0) + len(reasoning)
                self.metrics["reasoning_chars"] = count
                if count > self.reasoning_limit:
                    raise _Stop("reasoning_limit")

        content = _text(delta.get("content"))
        if not content or self.tool_call:
            return
        self.size += len(content.encode())
        if self.size > _MAX_ARTIFACT:
            raise _Stop("output_limit")
        # Ambiguous inline reasoning cannot safely be classified as final text.
        if re.search(r"</?think[>\s/]", self.tail + content, re.I | re.ASCII):
            raise ValueError
        self.tail = (self.tail + content)[-7:]
        self.parts.append(content)
        self.metrics["output_chars"] = self.metrics.get("output_chars", 0) + len(content)
        # Standalone zero-width format controls are not visible text either.
        if _has_visible_text(content):
            self.last = self._now()
            elapsed = int((self.last - self.start) * 1000)
            self.metrics.setdefault("first_output_ms", elapsed)
            self.metrics["last_progress_ms"] = elapsed

    def _chunk(self, raw: bytes) -> None:
        data = _decode_json(raw)
        if not isinstance(data, dict) or "error" in data:
            raise ValueError
        if data.get("object", "chat.completion.chunk") != "chat.completion.chunk":
            raise ValueError
        completion = data.get("id")
        if completion is not None:
            if not isinstance(completion, str) or self.completion not in (None, completion):
                raise ValueError
            self.completion = completion
        model = data.get("model")
        if model is not None:
            if (
                not isinstance(model, str)
                or not re.fullmatch(r"[!-~]{1,256}", model)
                or self.secret in model
                or self.model not in (None, model)
            ):
                raise ValueError
            self.model = model
        usage = _usage(data.get("usage"))
        if data.get("usage") is not None and not isinstance(data["usage"], dict):
            raise ValueError
        if usage is not None:
            # Providers may repeat cumulative totals. Never sum repeated snapshots.
            self.usage = usage
        choices = data.get("choices")
        if choices == [] and usage and self.finish and not self.trailing_usage:
            self.trailing_usage = True
            return
        if self.finish or not isinstance(choices, list) or len(choices) != 1:
            raise ValueError
        choice = choices[0]
        if not isinstance(choice, dict):
            raise ValueError
        index = choice.get("index", 0)
        if type(index) is not int or index != 0:
            raise ValueError
        finish = choice.get("finish_reason")
        if finish in ("tool_calls", "function_call"):
            self.tool_call = True
        elif finish not in (None, "stop", "length", "content_filter"):
            raise ValueError
        delta = choice.get("delta")
        if not isinstance(delta, dict):
            raise ValueError
        self._delta(delta)
        self.finish = finish

    def receive(self, response: http.HTTPResponse, limit: int) -> Execution:
        done = False
        try:
            for raw in events(response, limit, self._received):
                self._now()
                if done:
                    raise ValueError
                if raw == b"[DONE]":
                    done = True
                else:
                    self._chunk(raw)
            self._now()
            if not done or not self.finish:
                raise ValueError
            if self.tool_call:
                return Execution(error="unsupported_tool_call")
            if self.finish != "stop":
                error = "truncated" if self.finish == "length" else "content_filtered"
                return Execution(error=error)
            text = "".join(self.parts)
            if self.secret in text:
                raise ValueError
            artifact = text if "first_output_ms" in self.metrics else None
            return Execution(artifact=artifact, reported_success=True)
        except _Stop as stop:
            return Execution(error=str(stop))
        except OverflowError:
            return Execution(error="response_too_large")
        except (ValueError, RecursionError, http.IncompleteRead):
            return Execution(error="invalid_response")


def run_stream_api(
    endpoint: str,
    model: str,
    key_env: str,
    prompt: str,
    *,
    timeout: float,
    max_tokens: int,
    cancelled: Callable[[], bool],
    progress_timeout: float,
    reasoning_limit: int,
    limit_field: str = "max_tokens",
    vision: str | None = None,
) -> Execution:
    """Supervise one streamed response. A local stop cannot confirm remote cancellation."""
    if (
        type(progress_timeout) not in (int, float)
        or type(timeout) not in (int, float)
        or not 0 < progress_timeout <= timeout <= 3600
        or type(reasoning_limit) is not int
        or not 1 <= reasoning_limit <= 1_000_000
    ):
        return Execution(error="invalid_config")
    request = _prepare_api(
        endpoint,
        model,
        key_env,
        prompt,
        timeout=timeout,
        max_tokens=max_tokens,
        cancelled=cancelled,
        limit_field=limit_field,
        stream=True,
        vision=vision,
    )
    if isinstance(request, Execution):
        return request
    secret, payload = request
    reader = _Reader(secret, timeout, progress_timeout, reasoning_limit)
    result = _request(
        endpoint, secret, timeout=timeout, cancelled=cancelled, payload=payload, stream=reader
    )
    if not isinstance(result, Execution):
        raise ValueError("invalid_execution_result")
    if result.error not in ("cancelled", "timeout", "progress_timeout") and cancelled():
        result = _cancelled_after_response(result)
    return replace(
        result, progress=reader.metrics.copy() or None, usage=reader.usage, model=reader.model
    )
