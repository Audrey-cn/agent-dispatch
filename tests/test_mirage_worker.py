"""Exercise the isolated desktop process and real queue against loopback fixtures."""

import json
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Event, Thread
from uuid import uuid4

import pytest

from agent_dispatch.queue import Queue
from agent_dispatch.worker import LOCAL_PROFILE, prepare_text

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "mirage_worker.py"
TOKEN = "fixture-bearer-only"
MODEL = "fixture-model"
TEXT = "隔离测试文档"


@pytest.fixture
def db(tmp_path):
    tmp_path.chmod(0o700)
    return tmp_path / "mirage-dispatch.sqlite3"


def invoke(db, request):
    raw = request if isinstance(request, bytes) else json.dumps({"db": str(db), **request}).encode()
    proc = subprocess.run(
        [sys.executable, "-I", str(SCRIPT)],
        cwd=db.parent,
        input=raw,
        capture_output=True,
        timeout=10,
        check=True,
    )
    assert proc.stderr == b""
    assert TOKEN.encode() not in proc.stdout and str(db).encode() not in proc.stdout
    return json.loads(proc.stdout)


def success(db, **request):
    reply = invoke(db, request)
    assert reply["ok"], reply
    return reply["result"]


def run(kind, text=TEXT, **kwargs):
    return {"op": "run", "kind": kind, "requestId": str(uuid4()), "text": text, **kwargs}


@pytest.fixture
def gateway():
    requests = []
    response = {
        "model": MODEL,
        "choices": [{"finish_reason": "stop", "message": {"content": "摘要"}}],
        "usage": {"prompt_tokens": 4, "completion_tokens": 2, "total_tokens": 6},
    }
    started, release = Event(), Event()
    release.set()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            requests.append((self.path, self.headers["Authorization"], body))
            started.set()
            release.wait(timeout=5)
            payload = json.dumps(response).encode()
            self.send_response(response.get("status", 200))
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Retry-After", "60")
            self.send_header("Location", endpoint)
            self.end_headers()
            self.wfile.write(payload)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        endpoint = f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        thread = Thread(target=server.serve_forever, args=(0.01,))
        thread.start()
        try:
            yield (
                run("summarize", model=MODEL, endpoint=endpoint, key=TOKEN),
                requests,
                response,
                started,
                release,
            )
        finally:
            release.set()
            server.shutdown()
            thread.join()


def test_local_history_and_conflicts(db):
    assert success(db, op="status") == {"version": "0.10.0rc1"}
    assert not db.exists()
    request = run("count", "  \n甲\n\t\n乙")
    task = success(db, **request)
    assert task["createdAt"] > 10**12 and len(task["id"]) == 32
    assert task["state"] == "accepted" and task["reason"] == "verified"
    assert task["artifact"] == "2" and task["inputTokens"] == task["outputTokens"] == 0
    assert success(db, **request) == success(db, op="get", id=task["id"]) == task
    assert invoke(db, {**request, "text": "different"}) == {"ok": False, "error": "key_conflict"}
    assert (
        invoke(db, {"op": "review", "id": task["id"], "accept": True})["error"] == "not_in_review"
    )
    assert len(Queue(db).inspect(task["id"])["attempts"]) == 1
    if os.name == "posix":
        assert db.stat().st_mode & 0o777 == 0o600
    newer = success(db, **run("json", '{ "z": 3, "a": 2 }'))
    assert newer["artifact"] == '{"a":2,"z":3}'
    assert success(db, op="list") == [
        {k: v for k, v in row.items() if k != "artifact"} for row in [newer, task]
    ]


@pytest.mark.parametrize("text", ['{"x":1,"x":2}', "1\n2", "NaN", "1.00000000000000000001"])
def test_local_rejection(db, text):
    task = success(db, **run("json", text))
    assert task["state"] == "failed" and "artifact" not in task
    assert task["reason"] in {"invalid_local_input", "local_mismatch"}


@pytest.mark.parametrize("accept", [True, False])
def test_summary_review(db, gateway, accept):
    request, requests, response, _, _ = gateway
    if not accept:
        response["model"] = "different"
        response.pop("usage")
    task = success(db, **request)
    assert len(requests) == 1
    path, auth, body = requests[0]
    assert path == "/v1/chat/completions" and auth == f"Bearer {TOKEN}"
    assert set(body) == {"model", "messages", "stream", "max_tokens"}
    assert body["model"] == MODEL and body["stream"] is False and body["max_tokens"] == 1024
    assert len(body["messages"]) == 1 and body["messages"][0]["role"] == "user"
    assert body["messages"][0]["content"].startswith("Summarize")
    assert body["messages"][0]["content"].endswith(TEXT)
    assert task["model"] == MODEL and task["state"] == "review" and task["artifact"] == "摘要"
    if accept:
        assert task["inputTokens"] == 4 and task["outputTokens"] == 2
        assert task["reason"] == "independent_review_required"
    else:
        assert "inputTokens" not in task and "outputTokens" not in task
        assert task["reason"] == "model_mismatch"
    assert "artifact" not in success(db, op="list")[0]
    reviewed = success(db, op="review", id=task["id"], accept=accept)
    if accept:
        assert reviewed["state"] == "accepted" and reviewed["reason"] == "approved"
        assert reviewed["artifact"] == "摘要"
    else:
        assert reviewed["state"] == "failed" and reviewed["reason"] == "rejected"
        assert "artifact" not in reviewed
    assert success(db, **request) == reviewed
    assert len(requests) == 1
    assert TOKEN.encode() not in db.read_bytes()


def test_changed_artifact_fails_review(db, gateway):
    request, requests, *_ = gateway
    task = success(db, **request)
    with Queue(db)._connect(write=True) as connection:
        connection.execute("UPDATE jobs SET artifact='changed'")
    review = invoke(db, {"op": "review", "id": task["id"], "accept": True})
    assert review == {"ok": False, "error": "digest_mismatch"}
    assert Queue(db).inspect(task["id"])["state"] == "review"
    assert len(requests) == 1


def test_concurrent_duplicate_never_calls_twice(db, gateway):
    request, requests, _, started, release = gateway
    release.clear()
    with ThreadPoolExecutor(1) as pool:
        future = pool.submit(success, db, **request)
        try:
            assert started.wait(5)
            duplicate = success(db, **request)
            assert duplicate["state"] == "running"
        finally:
            release.set()
        assert future.result()["id"] == duplicate["id"]
    assert len(requests) == 1


@pytest.mark.parametrize(
    ("status", "state", "reason"),
    [
        (302, "failed", "redirect"),
        (429, "failed", "rate_limited"),
        (200, "uncertain", "invalid_response"),
    ],
)
def test_no_redirect_or_secret_echo_and_rate_limit_gate(db, gateway, status, state, reason):
    request, requests, response, _, _ = gateway
    response["status"] = status
    response["choices"][0]["message"]["content"] = TOKEN
    task = success(db, **request)
    assert task["state"] == state and task["reason"] == reason
    assert "artifact" not in task
    assert success(db, **request) == task
    if status == 429:
        followup = {**request, "requestId": str(uuid4())}
        blocked = success(db, **followup)
        assert blocked["state"] == "pending" and blocked["reason"] == "pool_cooldown"
        with Queue(db)._connect(write=True) as connection:
            connection.execute("DELETE FROM pool_cooldowns")
        assert success(db, **followup)["state"] == "pending"
        assert not Queue(db).inspect(blocked["id"])["attempts"]
    assert len(requests) == 1
    assert TOKEN.encode() not in db.read_bytes()


def test_expired_attempt_fenced_and_history_capped(db):
    queue = Queue(db)
    tasks = []
    for _ in range(31):
        request = run("count")
        job = prepare_text(
            text=TEXT, key=request["requestId"], profile=LOCAL_PROFILE, capability="count"
        )
        tasks.append(queue.submit(job))
    queue.claim(tasks[-1], None, timeout=5)
    with queue._connect(write=True) as connection:
        connection.execute("UPDATE attempts SET deadline=0")
    latest = success(db, op="list")
    assert [item["id"] for item in latest] == tasks[:0:-1]
    assert latest[0]["state"] == "uncertain" and latest[0]["reason"] == "receipt_lost"
    assert success(db, **request) == latest[0]
    assert len(queue.inspect(tasks[-1])["attempts"]) == 1


def test_rejects_invalid_frames_and_untrusted_fields_before_submission(db):
    for bad in [
        (b'{"op":"list","op":"list","db":' + json.dumps(str(db)).encode() + b"}"),
        b"\xff",
        b" " * (128 * 1024 + 1),
        {"op": "exec", "argv": ["unused"]},
        {"op": "review", "id": uuid4().hex, "accept": 1},
        run("sha256"),
        run("count", " "),
        run("count", "foo\0bar"),
        run("count", "🐾" * 4097),
        run("json", requestId="not-a-uuid"),
        run("json", path="input"),
        run("count", key=TOKEN),
        run("summarize"),
    ]:
        assert invoke(db, bad) == {"ok": False, "error": "invalid_request"}
    assert not db.exists()
    assert success(db, **run("count", "🐾" * 4096))["artifact"] == "1"


def test_fixed_endpoint_and_credential_boundaries(db, gateway):
    request, requests, _, _, _ = gateway
    endpoint = request["endpoint"]
    for patch in [
        {"endpoint": endpoint.replace("127.0.0.1", "localhost")},
        {"endpoint": endpoint.replace("127.0.0.1", "127.0.0.1@127.0.0.1")},
        {"endpoint": endpoint + "?override=true"},
        {"endpoint": endpoint.replace("/v1/chat/completions", "/admin")},
        {"endpoint": "http://127.0.0.1:65536/v1/chat/completions"},
        {"key": TOKEN + "\r\n"},
        {"model": TOKEN},
        {"text": TOKEN},
    ]:
        assert invoke(db, {**request, **patch})["ok"] is False
    assert not requests and not db.exists()


def test_rejects_other_paths_and_shared_directories(db):
    for target in [str(db.with_name("other.sqlite")), db.name, str(db.parent / ".." / db.name)]:
        assert invoke(db, {"op": "list", "db": target})["error"] == "invalid_db_path"
    if os.name == "posix":
        db.parent.chmod(0o755)
        assert invoke(db, {"op": "list"})["error"] == "unsafe_db_permissions"
        db.parent.chmod(0o700)
        db.symlink_to(db.with_name("other.sqlite"))
        assert invoke(db, {"op": "list"})["error"] == "invalid_db_path"
        assert not db.exists()


def test_stats_all_jobs_by_creation_time_and_current_state(db, gateway):
    request, requests, *_ = gateway
    review = success(db, **request)
    approved = success(db, **run("json", '{"private": true}'))
    failed = success(db, **run("json", "invalid"))
    queue = Queue(db)
    ids = [
        queue.submit(
            prepare_text(text=TEXT, key=str(uuid4()), profile=LOCAL_PROFILE, capability="count")
        )
        for _ in range(35)
    ]
    queue.claim(ids[2], None, timeout=120)
    queue.claim(ids[3], None, timeout=120)
    start, end = 1_720_000_000_001, 1_720_000_100_002
    with queue._connect(write=True) as conn:
        conn.execute("UPDATE attempts SET deadline=0 WHERE task_id=?", (ids[3],))
        conn.execute("UPDATE jobs SET created_at=?", (start / 1000,))
        conn.executemany(
            "UPDATE jobs SET created_at=? WHERE task_id=?",
            [
                ((start - 1) / 1000, ids[0]),
                (end / 1000, ids[1]),
                ((end - 0.25) / 1000, approved["id"]),
                ((start + 1) / 1000, failed["id"]),
            ],
        )
    period = {"op": "stats", "fromMs": start, "toMs": end}
    expected = {
        "total": 36,
        "count": 33,
        "json": 2,
        "summarize": 1,
        "accepted": 1,
        "review": 1,
        "pending": 31,
        "running": 1,
        "uncertain": 1,
        "other": 1,
    }
    assert invoke(db, period) == {"ok": True, "result": expected}
    success(db, op="review", id=review["id"], accept=True)
    assert success(db, **period) == {**expected, "accepted": 2, "review": 0}
    assert len(requests) == 1
    assert success(db, op="stats", fromMs=0, toMs=367 * 86_400_000) == dict.fromkeys(expected, 0)
    assert success(db, op="stats", fromMs=end, toMs=end + 1)["total"] == 1


def test_stats_validates_millisecond_bounds_before_opening_database(db):
    for fields in [
        {},
        {"fromMs": 1},
        {"fromMs": 0, "toMs": 1, "limit": 30},
        {"fromMs": False, "toMs": 1},
        {"fromMs": 0, "toMs": 1.5},
        {"fromMs": "0", "toMs": 1},
        {"fromMs": -1, "toMs": 0},
        {"fromMs": 1, "toMs": 1},
        {"fromMs": 2, "toMs": 1},
        {"fromMs": 2**53 - 1, "toMs": 2**53},
        {"fromMs": 0, "toMs": 367 * 86_400_000 + 1},
    ]:
        assert invoke(db, {"op": "stats", **fields}) == {"ok": False, "error": "invalid_request"}
    assert not db.exists()
    assert success(db, op="stats", fromMs=2**53 - 2, toMs=2**53 - 1)["total"] == 0
