import hashlib
import json

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.queue import Queue
from agent_dispatch.worker import LOCAL_PROFILE, prepare_text, run_job


def new(q, capability, brief):
    return q.submit(prepare_text(text=brief, key="k", capability=capability, profile=LOCAL_PROFILE))


@pytest.mark.parametrize(
    "kind,body,expected",
    [
        ("count", "x\n \ny", "2"),
        ("sha256", "abc\n", hashlib.sha256(b"abc\n").hexdigest()),
        ("json", '  {"b":1, "a":false}', '{"a":false,"b":1}'),
        ("unique-lines", "2\n 1\n2\n1\n", "2\n 1\n1"),
    ],
)
def test_local_operations_verify_and_refuse_corruption(tmp_path, kind, body, expected):
    q = Queue(tmp_path / "queue")
    t = new(q, kind, body)
    run_job(q, t)
    assert q.inspect(t, show_artifact=True)["artifact"] == expected
    other = Queue(tmp_path / "other")
    t = new(other, kind, body)
    other.finish(other.claim(t, None, timeout=3), Execution("garbage"), 1)
    assert other.inspect(t)["state"] == "failed"


@pytest.mark.parametrize("bad", ['{"a":1,"a":true}', "1e999", "NaN", "not-json"])
def test_invalid_json_does_not_become_a_delivery(tmp_path, bad):
    q = Queue(tmp_path / "queue")
    t = new(q, "json", bad)
    run_job(q, t)
    r = q.inspect(t)
    assert r["events"][-1]["reason"] == "invalid_local_input"
    assert bad not in json.dumps(r)
