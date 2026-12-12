"""Bounded SSE reader for Chat Completions. Only dispatch complete data events."""

import http.client as http
import re
from collections.abc import Callable, Iterator

_EOL = re.compile(rb"\r\n?|\n")


def events(
    response: http.HTTPResponse, limit: int, received: Callable[[], None]
) -> Iterator[bytes]:
    types = response.headers.get_all("Content-Type", [])
    if (
        len(types) != 1
        or not re.fullmatch(
            r'text/event-stream(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?',
            types[0].strip(),
            re.I | re.ASCII,
        )
        or response.headers.get_all("Content-Encoding", ["identity"]) != ["identity"]
    ):
        raise ValueError

    expected = response.length
    size = 0
    partial = bytearray()
    first = True
    skip_lf = False
    ping = False
    fields: list[bytes] = []
    while chunk := response.read1(min(8192, limit - size + 1)):
        # read1 returns available bytes without waiting to fill a buffer or a line.
        received()
        size += len(chunk)
        if size > limit:
            raise OverflowError
        start = int(skip_lf and chunk.startswith(b"\n"))
        skip_lf = chunk.endswith(b"\r")
        for end in _EOL.finditer(chunk, start):
            partial.extend(chunk[start : end.start()])
            line = bytes(partial)
            partial.clear()
            start = end.end()
            if first:
                line = line.removeprefix(b"\xef\xbb\xbf")
                first = False
            line.decode("utf-8")
            if not line:
                if fields and not ping:
                    yield b"\n".join(fields)
                fields.clear()
                ping = False
                continue
            name, _, value = line.partition(b":")
            value = value.removeprefix(b" ")
            if name == b"data":
                fields.append(value)
            elif name == b"event":
                if value not in (b"", b"message", b"ping"):
                    raise ValueError
                ping = value == b"ping"
            elif name not in (b"", b"id", b"retry"):
                raise ValueError
        partial.extend(chunk[start:])

    if partial or fields or (expected is not None and size != expected):
        raise ValueError
