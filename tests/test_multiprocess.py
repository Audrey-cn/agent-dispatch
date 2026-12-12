"""Exercise the same SQLite file from independent, offline command invocations."""

import json
import os
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX subprocess supervision")
EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
CLI = (sys.executable, "-m", "agent_dispatch", "--db", "queue.db")
BIND = ("--binding", "binding.json")


def call(root, *args, code=0):
    proc = subprocess.run([*CLI, *args], cwd=root, timeout=10, capture_output=True)
    assert proc.returncode == code, (args, proc.stdout, proc.stderr)
    return json.loads(proc.stderr if code == 2 else proc.stdout)


def test_concurrent_submits_initialize_a_fresh_database_only_once(tmp_path):
    (tmp_path / "brief").write_text("one\ntwo")

    def submit(_):
        return call(tmp_path, "submit", "--workspace", ".", "--brief", "brief", "--key", "same")

    assert not (tmp_path / "queue.db").exists()
    with ThreadPoolExecutor(6) as workers:
        responses = list(workers.map(submit, range(6)))
    (task,) = call(tmp_path, "list")["tasks"]
    assert {r["task_id"] for r in responses} == {task["task_id"]}
    assert len(call(tmp_path, "inspect", task["task_id"])["events"]) == 1


FAKE_AGENT = """
import fcntl, pathlib, sys, time
root = pathlib.Path(sys.argv[1])
brief = sys.stdin.read()
with (root / "calls").open("a") as log:
    log.write(brief + "\\n")
if brief == "wait":
    lock = (root / "lock").open("w")
    fcntl.flock(lock, fcntl.LOCK_EX)
    (root / "ready").touch()
    end = time.monotonic() + 12
    while time.monotonic() < end and not (root / "release").exists():
        time.sleep(0.02)
print("result")
"""


@pytest.fixture
def submit(tmp_path):
    config = json.loads((EXAMPLES / "cli.binding.json").read_bytes())
    config.update(argv=[sys.executable, "-I", "-c", FAKE_AGENT, str(tmp_path)], max_attempts=2)
    (tmp_path / "binding.json").write_text(json.dumps(config))

    def enqueue(key):
        (tmp_path / key).write_text(key)
        return call(
            tmp_path,
            "submit",
            "--workspace",
            ".",
            "--brief",
            key,
            "--key",
            key,
            "--profile",
            EXAMPLES / "profile.json",
            "--capability",
            "summarize",
            "--pool",
            "demo-pool",
            "--route",
            "mock-cli",
            *BIND,
        )["task_id"]

    return enqueue


def check_pool(root, used, held):
    (pool,) = call(root, "pools")["pools"]
    assert (pool["reserved_total"], pool["held"]) == (used, held)


def test_cancellation_keeps_pool_occupied_until_reconciliation(tmp_path, submit):
    import fcntl

    first, second = submit("wait"), submit("other")
    with subprocess.Popen(
        [*CLI, "run", first, *BIND], cwd=tmp_path, stdout=subprocess.PIPE, stderr=subprocess.PIPE
    ) as proc:
        try:
            deadline = time.monotonic() + 5
            while not (tmp_path / "ready").exists():
                assert proc.poll() is None and time.monotonic() < deadline
                time.sleep(0.02)
            assert call(tmp_path, "run", second, *BIND, code=2)["error"] == "pool_busy"
            assert call(tmp_path, "inspect", second)["attempts"] == []
            check_pool(tmp_path, used=1, held=1)
            call(tmp_path, "cancel", first)
            output, errors = proc.communicate(timeout=5)
            assert proc.returncode == 1, errors
            result = json.loads(output)
            assert result["state"] == "uncertain"
            (attempt,) = result["attempts"]
            assert attempt["reason"] == "cancelled"
            with (tmp_path / "lock").open() as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        finally:
            (tmp_path / "release").touch()
            try:
                proc.wait(timeout=2)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2)

    assert call(tmp_path, "run", second, *BIND, code=2)["error"] == "pool_busy"
    call(tmp_path, "resolve", first, "--confirmed-stopped", attempt["attempt_id"])
    check_pool(tmp_path, used=1, held=0)
    assert call(tmp_path, "run", first, *BIND, code=2)["error"] == "not_pending"
    assert call(tmp_path, "run", second, *BIND, code=1)["state"] == "review"
    assert (tmp_path / "calls").read_text().splitlines() == ["wait", "other"]
    check_pool(tmp_path, used=2, held=0)


def test_worker_disappears_after_claim_and_recovery_never_replays_it(tmp_path, submit):
    task = submit("lost")
    # Backdate only this process's clock to expire the real committed lease without a sleep.
    crash = """
import os, sys, time
from pathlib import Path
from unittest.mock import patch
from agent_dispatch.queue import Queue, Pool
queue = Queue(Path("queue.db"))
with patch("time.time", return_value=time.time() - 120):
    queue.claim(sys.argv[1], Pool(1, 2), timeout=30)
os._exit(42)
"""
    worker = subprocess.run([sys.executable, "-c", crash, task], cwd=tmp_path, timeout=5)
    assert worker.returncode == 42
    assert call(tmp_path, "inspect", task)["state"] == "running"
    assert call(tmp_path, "recover")["uncertain"] == [task]
    assert call(tmp_path, "recover")["uncertain"] == []
    check_pool(tmp_path, used=1, held=1)
    (attempt,) = call(tmp_path, "inspect", task)["attempts"]
    assert attempt["reason"] == "receipt_lost"
    assert call(tmp_path, "run", task, *BIND, code=2)["error"] == "not_pending"
    resolved = call(tmp_path, "resolve", task, "--confirmed-stopped", attempt["attempt_id"])
    assert resolved["state"] == "failed"
    assert call(tmp_path, "run", task, *BIND, code=2)["error"] == "not_pending"
    check_pool(tmp_path, used=1, held=0)
    assert not (tmp_path / "calls").exists()
