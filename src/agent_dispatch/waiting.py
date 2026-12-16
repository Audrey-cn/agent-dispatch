"""Wait for journal changes, without reserving resources or starting workers."""

import asyncio
import re
from collections.abc import Callable
from time import monotonic
from typing import Any

from .queue import Queue
from .receipt import receipt

_MAX_TASKS = 32


def parse_cursors(values: list[str]) -> dict[str, int]:
    cursors = {}
    for value in values:
        task, _, n = value.partition("@")
        if task in cursors or not re.fullmatch("[0-9]{1,18}", n):
            raise ValueError("invalid_wait")
        cursors[task] = int(n)
    return cursors


def _changes(queue: Queue, after: dict[str, int]) -> list[dict[str, Any]]:
    # Count only per-task events. A global sequence would leak unrelated activity.
    marks = ",".join("?" for _ in after)
    with queue.read() as db:
        revisions = dict(
            db.execute(
                "SELECT task_id,COUNT(*) FROM events WHERE task_id IN ("  # noqa: S608
                + marks
                + ") GROUP BY task_id",
                tuple(after),
            )
        )
    if len(revisions) != len(after):
        raise ValueError("unknown_task")
    if any(n > revisions[k] for k, n in after.items()):
        raise ValueError("invalid_wait")
    return [receipt(queue.inspect(k, with_gate=True)) for k, n in after.items() if n < revisions[k]]


async def wait_for_changes(
    queue: Queue,
    after: dict[str, int],
    timeout_seconds: float,
    authorize: Callable[[str], None] | None = None,
) -> dict[str, Any]:
    if (
        type(timeout_seconds) not in (float, int)
        or not 0 <= timeout_seconds <= 30
        or not isinstance(after, dict)
        or not 1 <= len(after) <= _MAX_TASKS
        or any(
            not isinstance(k, str)
            or not re.fullmatch("[0-9a-f]{32}", k)
            or type(n) is not int
            or not 0 <= n < 10**18
            for k, n in after.items()
        )
    ):
        raise ValueError("invalid_wait")
    cursors = after.copy()
    deadline = monotonic() + timeout_seconds
    if authorize:
        # Specs are immutable. Reject the entire batch before returning any task.
        for task in cursors:
            await asyncio.to_thread(authorize, task)
    interval = 0.05
    while True:
        changes = await asyncio.to_thread(_changes, queue, cursors)
        remaining = deadline - monotonic()
        if changes or remaining <= 0:
            return {
                "schema": "agent-dispatch.changes/v1",
                "changed": changes,
                "timed_out": not changes,
            }
        await asyncio.sleep(min(remaining, interval))
        interval = min(0.5, interval * 2)
