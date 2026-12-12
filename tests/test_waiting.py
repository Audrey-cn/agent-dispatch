"""Scoped, restart-safe waiting. No clients, secrets or model calls."""

import asyncio
import json

import pytest

from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.queue import Job, Queue
from agent_dispatch.worker import LOCAL_PROFILE


def host(queue):
    return DispatchTools(queue, LOCAL_PROFILE, "count", None)


def test_only_changed_tasks_returned_without_text_or_irrelevant_updates(tmp_path):
    q = Queue(tmp_path / "queue")
    h = host(q)
    first, second = [h.submit_task(str(i), "private-input") for i in (1, 2)]
    a, b = first["task_id"], second["task_id"]
    assert first["revision"] == second["revision"] == 1

    async def scenario():
        waiting = asyncio.create_task(h.wait_tasks({a: 1, b: 1}, 3))
        await asyncio.sleep(0.1)
        h.submit_task("unrelated", "text")
        await h.run_task(b)
        result = await waiting
        assert not result["timed_out"] and "private-input" not in json.dumps(result)
        assert all("untrusted_artifact" not in body for body in result["changed"])
        assert [item["task_id"] for item in result["changed"]] == [b]
        restarted = host(Queue(q.path))
        current = restarted.inspect_task(b)
        assert current["revision"] > 1 and current["state"] == "accepted"
        after = {a: 1, b: current["revision"]}
        timed = await restarted.wait_tasks(after, 0.01)
        assert timed["timed_out"] and timed["changed"] == [] and not q.inspect(a)["attempts"]
        restarted.cancel_task(a)
        assert (await restarted.wait_tasks(after, 0))["changed"][0]["state"] == "cancelled"

    asyncio.run(scenario())


def test_wait_refuses_mixed_scope_and_invalid_requests_before_returning_any_rows(tmp_path):
    q = Queue(tmp_path / "queue")
    h = host(q)
    a = h.submit_task("ok", "example")["task_id"]
    b = q.submit(Job("private", "hidden", "count", "local-count", "local"))
    for data in ({a: 0, b: 0}, {a: 0, "a" * 32: 0}):
        with pytest.raises(ValueError, match="unknown_task"):
            asyncio.run(h.wait_tasks(data, 0))
    for data, seconds in [
        ({}, 1),
        ({a: -1}, 0),
        ({a: True}, 1),
        ({a: 999}, 0),
        ({a: 1}, 31),
        ({a: 1}, float("nan")),
        ({format(i, "032x"): 1 for i in range(33)}, 0),
    ]:
        with pytest.raises(ValueError, match="invalid_wait"):
            asyncio.run(h.wait_tasks(data, seconds))


def test_cli_resume_uses_receipt_revision_and_rejects_duplicate_ids(tmp_path, capsys):
    q = Queue(tmp_path / "queue")
    task = q.submit(Job("sample", "private", "count", "local-count", "local"))
    args = ["--db", str(q.path), "wait", "--timeout", "0"]
    assert main([*args, task + "@0"]) == 0
    assert json.loads(capsys.readouterr().out)["changed"][0]["revision"] == 1
    assert main([*args, task + "@1"]) == 0
    assert json.loads(capsys.readouterr().out)["timed_out"]
    for keys in ([task], [task + "@1", task + "@0"], [task + "@-1"]):
        assert main([*args, *keys]) == 2
        assert "invalid_wait" in capsys.readouterr().err
