"""Bounded NDJSON protocol for explicitly supervised custom CLI adapters."""

import re

from .execution import Execution
from .http_api import _decode_json

_MAX_LINE_BYTES = 1024 * 1024
_MAX_STREAM_BYTES = 8 * 1024 * 1024
_MAX_TOOL_RECEIPTS = 256
MAX_OUTPUT_BYTES = 64 * 1024


class CliEvents:
    """Consume event deltas. Only delivery text and fixed, numeric evidence can escape."""

    def __init__(self, started: float, progress_timeout: float | None, reasoning_limit: int | None):
        self.started = started
        self.progress_timeout = progress_timeout
        self.reasoning_limit = reasoning_limit
        self.last_progress = started
        self._tool_advanced = False
        self._total = 0
        self._pending = bytearray()
        self._output = bytearray()
        self._reported: bool | None = None
        self._receipt: str | None = None
        self._stats = {"reasoning_chars": 0, "output_chars": 0, "tool_receipts": 0}

    def deadline(self, hard_stop: float) -> float:
        if self.progress_timeout is None:
            return hard_stop
        return min(hard_stop, self.last_progress + self.progress_timeout)

    def feed(self, data: bytes, now: float) -> str | None:
        ms = int((now - self.started) * 1000)
        self._stats.setdefault("first_byte_ms", ms)
        self._total += len(data)
        if self._total > _MAX_STREAM_BYTES:
            return "output_limit"
        # Split only the new bytes. A writer can drip a single line slowly,
        # and UTF-8 characters can straddle any number of reads.
        *lines, tail = data.split(b"\n")
        for part in lines:
            self._pending.extend(part)
            if len(self._pending) > _MAX_LINE_BYTES:
                return "output_limit"
            error = self._event(bytes(self._pending), now, ms)
            self._pending.clear()
            if error:
                return error
        if tail and self._reported is not None:
            return "invalid_output"
        self._pending.extend(tail)
        if len(self._pending) > _MAX_LINE_BYTES:
            return "output_limit"
        return None

    def _event(self, line: bytes, now: float, ms: int) -> str | None:
        if self._reported is not None or b"\r" in line.removesuffix(b"\r"):
            return "invalid_output"
        try:
            event = _decode_json(line)
        except (ValueError, RecursionError):
            return "invalid_output"
        if not isinstance(event, dict):
            return "invalid_output"
        kind = event.get("type")
        fields = event.keys()
        if kind == "permission_required" and fields == {"type"}:
            return "permission_required"
        if kind == "final" and fields == {"type", "success"} and type(event["success"]) is bool:
            self._reported = event["success"]
            return None if self._reported else "cli_failed"
        if kind == "tool_result" and fields == {"type", "ok"} and type(event["ok"]) is bool:
            if self._stats["tool_receipts"] >= _MAX_TOOL_RECEIPTS:
                return "output_limit"
            self._stats["tool_receipts"] += 1
            self._receipt = "ok" if event["ok"] else "failed"
            if not event["ok"]:
                return "tool_failed"
            # The protocol has no tool IDs. Repeated acknowledgements alone
            # cannot keep a stalled CLI alive indefinitely.
            if self._tool_advanced:
                return None
            self._tool_advanced = True
        elif kind in ("thinking", "text") and fields == {"type", "text"}:
            text = event["text"]
            if not isinstance(text, str) or "\x00" in text:
                return "invalid_output"
            try:
                raw = text.encode("utf-8")
            except UnicodeEncodeError:
                return "invalid_output"
            if kind == "thinking":
                self._stats["reasoning_chars"] += len(text)
                if (
                    self.reasoning_limit is not None
                    and self._stats["reasoning_chars"] > self.reasoning_limit
                ):
                    return "reasoning_limit"
                return None
            if len(self._output) + len(raw) > MAX_OUTPUT_BYTES:
                return "output_limit"
            # Like the API stream, require thinking to be framed separately.
            # Keep enough previous bytes to catch a tag split across deltas.
            if re.search(rb"</?think[>\s/]", self._output[-7:] + raw, re.IGNORECASE):
                return "invalid_output"
            self._output.extend(raw)
            self._stats["output_chars"] += len(text)
            if not any(char.isprintable() and not char.isspace() for char in text):
                return None
            self._stats.setdefault("first_output_ms", ms)
            self._tool_advanced = False
        else:
            return "invalid_output"
        self.last_progress = now
        self._stats["last_progress_ms"] = ms
        return None

    def finish(self, code: int, error: str | None) -> Execution:
        if not error and code != 0:
            error = "permission_required" if code == 77 else "nonzero_exit"
        if not error and (self._pending or self._reported is not True):
            error = "invalid_output"
        text = self._output.decode("utf-8") if not error else ""
        return Execution(
            artifact=text if not error and "first_output_ms" in self._stats else None,
            error=error,
            exit_code=code,
            reported_success=self._reported,
            tool_receipt=self._receipt,
            progress=dict(self._stats),
        )
