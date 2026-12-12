"""Synthetic Responses and Messages fixtures. Never send real data or credentials here."""

import json
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

Json = dict[str, Any]
TEXT = "DISPATCH_OK"


@dataclass
class MockProvider:
    url: str
    calls: list[tuple[str, Json]] = field(default_factory=list)
    body_bytes: list[int] = field(default_factory=list)


def _responses(model: str) -> tuple[Json, list[Json]]:
    start = {
        "id": "resp_fixture",
        "object": "response",
        "created_at": 1700000000,
        "model": model,
        "status": "in_progress",
        "output": [],
    }
    item = {
        "id": "msg_fixture",
        "type": "message",
        "role": "assistant",
        "status": "in_progress",
        "content": [],
    }
    part = {"type": "output_text", "text": "", "annotations": []}
    text = {**part, "text": TEXT}
    message = {**item, "status": "completed", "content": [text]}
    result = {
        **start,
        "status": "completed",
        "output": [message],
        "usage": {"input_tokens": 1, "output_tokens": 2, "total_tokens": 3},
    }
    index = {"item_id": item["id"], "output_index": 0, "content_index": 0}
    events: list[Json] = [
        {"type": "response.created", "response": start},
        {"type": "response.in_progress", "response": start},
        {"type": "response.output_item.added", "output_index": 0, "item": item},
        {"type": "response.content_part.added", **index, "part": part},
        {"type": "response.output_text.delta", **index, "delta": TEXT},
        {"type": "response.output_text.done", **index, "text": TEXT},
        {"type": "response.content_part.done", **index, "part": text},
        {"type": "response.output_item.done", "output_index": 0, "item": message},
        {"type": "response.completed", "response": result},
    ]
    return result, [dict(event, sequence_number=i) for i, event in enumerate(events)]


def _messages(model: str) -> tuple[Json, list[Json]]:
    start: Json = {
        "id": "msg_fixture",
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": [],
        "stop_reason": None,
        "stop_sequence": None,
        "usage": {"input_tokens": 1, "output_tokens": 0},
    }
    part = {"type": "text", "text": ""}
    stop = {"stop_reason": "end_turn", "stop_sequence": None}
    result = {
        **start,
        **stop,
        "content": [{**part, "text": TEXT}],
        "usage": {"input_tokens": 1, "output_tokens": 2},
    }
    return result, [
        {"type": "message_start", "message": start},
        {"type": "content_block_start", "index": 0, "content_block": part},
        {
            "type": "content_block_delta",
            "index": 0,
            "delta": {"type": "text_delta", "text": TEXT},
        },
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": stop, "usage": {"output_tokens": 2}},
        {"type": "message_stop"},
    ]


@contextmanager
def mock_provider(token: str) -> Iterator[MockProvider]:
    """Collect synthetic POST bodies in memory only, without headers or access logs."""

    class Handler(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, format: str, *args: object) -> None:
            pass

        def handle(self) -> None:
            try:
                super().handle()
            except OSError:
                # A client may cancel a stream before it finishes.
                pass

        def do_POST(self) -> None:
            path = self.path.partition("?")[0]
            if path not in ("/v1/responses", "/v1/messages", "/v1/chat/completions"):
                self.send_error(404)
                return
            authorized = (
                self.headers.get("Authorization") == f"Bearer {token}"
                or self.headers.get("x-api-key") == token
            )
            if not authorized:
                self.send_error(401)
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= 8 * 1024 * 1024:
                    raise ValueError
                request = json.loads(self.rfile.read(length))
                if not isinstance(request, dict) or not isinstance(request.get("model"), str):
                    raise ValueError
            except (ValueError, RecursionError, OSError):
                self.send_error(400)
                return

            service.body_bytes.append(length)
            service.calls.append((self.path, request))
            responses = path == "/v1/responses"
            result, events = (_responses if responses else _messages)(request["model"])
            if path == "/v1/chat/completions":
                result = {
                    "model": request["model"],
                    "choices": [
                        {"finish_reason": "stop", "message": {"role": "assistant", "content": TEXT}}
                    ],
                }
            if request.get("stream", responses):
                content_type = "text/event-stream"
                body = "".join(
                    f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events
                ).encode()
            else:
                content_type = "application/json"
                body = json.dumps(result).encode()
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        service = MockProvider(f"http://127.0.0.1:{server.server_port}")
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield service
        finally:
            server.shutdown()
            thread.join(timeout=2)
