"""Exercise the isolated desktop process and real queue against loopback fixtures."""

import hashlib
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


def brief(task):
    return {
        k: v for k, v in task.items() if k not in {"artifact", "input", "events", "artifactSha256"}
    }


def decision(task, accept=True):
    return {
        "op": "review",
        "id": task["id"],
        "artifactSha256": task["artifactSha256"],
        "accept": accept,
    }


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
            auth = self.headers.get("Authorization")
            if self.path == "/v1/messages":
                auth = (auth, self.headers.get("x-api-key"), self.headers.get("anthropic-version"))
            requests.append((self.path, auth, body))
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


def _project_worker(*args, raw=b""):
    return subprocess.run(
        [sys.executable, "-I", "-B", str(SCRIPT), *args],
        input=raw,
        capture_output=True,
        timeout=12,
    )


def test_inspect_project_pins_configuration_without_opening_queue(tmp_path, monkeypatch):
    from agent_dispatch.cli import _parser
    from agent_dispatch.private_files import encode_json
    from agent_dispatch.project import initialize_project

    monkeypatch.setenv("TEST_MODEL_KEY", "fixture-secret")
    root = tmp_path / "project 空格"
    config = root / ".agent-dispatch"
    args = [
        "--project",
        str(config),
        "init",
        "--provider",
        "deepseek",
        "--pool",
        "fixture",
        "--model",
        "test-model",
        "--key-env",
        "TEST_MODEL_KEY",
        "--type",
        "summarize",
        "--type",
        "vision",
    ]
    initialize_project(_parser().parse_args(args))
    before = set(tmp_path.rglob("*"))
    manifest = json.loads((config / "agent.json").read_bytes())
    pin = hashlib.sha256(encode_json([str(config.resolve()), manifest])).hexdigest()
    for directory in (root, config):
        proc = _project_worker("--inspect-project", directory)
        assert proc.returncode == 0 and not proc.stderr, proc.stderr
        assert json.loads(proc.stdout) == {
            "root": str(config.resolve()),
            "pin": pin,
            "capabilities": ["count", "sha256", "json", "unique-lines", "summarize"],
            "external": ["summarize"],
        }
        assert b"fixture-secret" not in proc.stdout and b"TEST_MODEL_KEY" not in proc.stdout
    for flags in [
        ("--inspect-project", "."),
        ("--inspect-project", tmp_path),
        ("--mcp", "--project", config),
        ("--mcp", "--project", config, "--pin", "a" * 64),
        ("--mcp", "--project", config, "--pin", "invalid"),
        ("--mcp", "--project", config, "--pin", pin, "--type", "vision"),
    ]:
        failed = _project_worker(*flags)
        assert failed.returncode != 0 and not failed.stdout
        assert str(root).encode() not in failed.stderr
    assert before == set(tmp_path.rglob("*"))
    moved = root.with_name("renamed")
    root.rename(moved)
    try:
        relocated = moved / ".agent-dispatch"
        assert json.loads(_project_worker("--inspect-project", relocated).stdout)["pin"] != pin
        assert _project_worker("--mcp", "--project", relocated, "--pin", pin).returncode != 0
        assert not (relocated / "jobs.sqlite3").exists()
    finally:
        moved.rename(root)
    if os.name != "nt":
        generation = config / manifest["generation"]
        for path in (
            config / "agent.json",
            generation / "resources.local.json",
            generation / "resource-01.json",
            generation,
            config,
        ):
            other = path.with_name("elsewhere")
            path.rename(other)
            path.symlink_to(other)
            try:
                assert _project_worker("--inspect-project", root).returncode != 0
                assert _project_worker("--mcp", "--project", config, "--pin", pin).returncode != 0
            finally:
                path.unlink()
                other.rename(path)
    initialize_project(
        _parser().parse_args(["--project", str(config), "init", "--add", "--adaptive"])
    )
    assert _project_worker("--mcp", "--project", config, "--pin", pin).returncode != 0
    assert not (config / "jobs.sqlite3").exists()


def _call_args(root):
    from agent_dispatch.cli import _parser
    from agent_dispatch.project import initialize_project

    config = root / ".agent-dispatch"
    initialize_project(_parser().parse_args(["--project", str(config), "init"]))
    meta = json.loads(_project_worker("--inspect-project", root).stdout)
    return ("--call", "--project", meta["root"], "--pin", meta["pin"])


def _call(args, name, *, error=None, **arguments):
    raw = json.dumps(dict(name=name, arguments=arguments)).encode()
    proc = _project_worker(*args, raw=raw)
    if error:
        assert proc.returncode and not proc.stdout and proc.stderr.strip() == error.encode()
        return
    assert not proc.returncode and not proc.stderr, proc.stderr
    return json.loads(proc.stdout)


def test_project_call_uses_project_queue_and_permissions(tmp_path):
    from agent_dispatch import access
    from agent_dispatch.private_files import write_new

    args = _call_args(tmp_path)
    help_info = json.loads(_project_worker(*args).stdout)
    assert help_info["parameters"]["submit_task"] == ["capability", "key", "text", "context?"]
    assert set(help_info["tools"]) == {
        "dispatch_info",
        "check_delegation",
        "submit_task",
        "run_task",
        "start_task",
        "inspect_task",
        "wait_tasks",
        "cancel_task",
        "dispatch_verify",
    }
    assert _call(args, "dispatch_info") == {
        "capabilities": ["count", "sha256", "json", "unique-lines"]
    }
    task = dict(capability="count", text="一\n\n二", key="example")
    _call(args, "submit_task", **{**task, "capability": "review"}, error="task_type_not_authorized")
    task_id = _call(args, "submit_task", **task)["task_id"]
    assert _call(args, "run_task", task_id=task_id)["state"] == "accepted"
    assert _call(args, "wait_tasks", after={task_id: 0}, timeout_seconds=0)["changed"]
    result = _call(args, "inspect_task", task_id=task_id, include_artifact=True)
    assert result["untrusted_artifact"] == "2"
    access.directory().mkdir(mode=0o700)
    write_new(
        access.directory() / "dispatch-access.json",
        dict(version=1, enabled=False, api=True, agents=True),
    )
    _call(args, "submit_task", **{**task, "key": "paused"}, error="dispatch_disabled")


def test_project_call_excludes_unbound_or_ambiguous_requests(tmp_path):
    args = _call_args(tmp_path)
    for name in ("approve", "review", "_tool", "__getattribute__", "init"):
        _call(args, name, error="invalid_call")
    _call(args, "dispatch_info", command="private", error="invalid_call")
    _call(args, "inspect_task", task_id="private", include_artifact="false", error="invalid_call")
    _call(args, "dispatch_verify", code="a" * 24, source="mcp", error="invalid_call")
    _call((*args[:-1], "a" * 64), "dispatch_info", error="project_changed")
    for raw in (
        b'{"name":"dispatch_info","name":"dispatch_info","arguments":{}}',
        b"{}{}",
        b" " * 131073,
    ):
        proc = _project_worker(*args, raw=raw)
        assert proc.returncode and not proc.stdout and proc.stderr.strip() == b"invalid_call"
    assert not (Path(args[2]) / "jobs.sqlite3").exists()


def test_project_call_verifies_only_its_own_binding(tmp_path):
    import time

    from agent_dispatch import access, verification
    from agent_dispatch.private_files import write_new

    args = _call_args(tmp_path / "selected")
    other = _call_args(tmp_path / "other")
    root = access.directory()
    root.mkdir(mode=0o700)
    policy = access.status()
    scope = verification._fingerprint(str(root.resolve()), "", policy)
    if os.name == "nt":
        scope = verification._windows_scope(str(root), None, policy) + ":" + "a" * 64
    code = "a" * 24
    write_new(
        root / "dispatch-verification.json",
        dict(code=code, createdAt=time.time_ns() // 1_000_000, scope=scope, project=args[-1]),
    )
    with pytest.raises(ValueError, match="dispatch_verification_invalid"):
        verification.verify(code)
    _call(other, "dispatch_verify", code=code, error="dispatch_verification_invalid")
    result = _call(args, "dispatch_verify", code=code, agent="codex")
    assert result["verified"] and result["source"] == "cli" and result["agent"] == "codex"
    assert result["project"] == args[-1]
    _call(args, "dispatch_verify", code=code, error="dispatch_verification_invalid")
    assert not list(tmp_path.rglob("jobs.sqlite3"))


@pytest.fixture
def personal_request(gateway, tmp_path, monkeypatch):
    data = tmp_path / "private"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data))
    monkeypatch.setenv("AGENT_DISPATCH_RESEARCH", "off")
    return dict(
        endpoint=gateway[0]["endpoint"],
        model=MODEL,
        token="mdp_" + "a" * 64,
        routeKey="c" * 64,
        capabilities=["summarize", "review"],
        limit=1,
    )


def _create_personal(request, *, error=None):
    proc = _project_worker("--create-personal", raw=json.dumps(request).encode())
    assert request["token"].encode() not in proc.stdout + proc.stderr
    if error:
        assert proc.returncode and not proc.stdout and proc.stderr.strip() == error.encode()
    else:
        assert not proc.returncode and not proc.stderr, proc.stderr
        return json.loads(proc.stdout)


def _personal_args(root):
    meta = json.loads(_project_worker("--inspect-project", root).stdout)
    return ("--call", "--project", meta["root"], "--pin", meta["pin"])


def test_personal_api_grant_idempotence_pause_and_budget(personal_request, gateway, tmp_path):
    from agent_dispatch.private_files import write_new

    data = tmp_path / "private"
    root = data / "dispatch-project"
    secret = data / "dispatch-personal-key.json"
    requests = gateway[1]
    assert _create_personal(personal_request) == {"created": True}
    args = _personal_args(root)
    assert json.loads(_project_worker("--inspect-project", root).stdout)["attemptLimit"] == 1
    record = json.loads(secret.read_bytes())
    assert record == dict(
        pin=args[-1], **{k: personal_request[k] for k in ("token", "model", "routeKey", "endpoint")}
    )
    if os.name == "posix":
        assert secret.stat().st_mode & 0o777 == 0o600
    assert not (root / "jobs.sqlite3").exists()
    task = dict(capability="summarize", key="one", text="synthetic input")
    _call(args, "submit_task", **dict(task, capability="extract"), error="task_type_not_authorized")
    task_id = _call(args, "submit_task", **task)["task_id"]
    pause = data / "dispatch-access.json"
    write_new(pause, dict(version=1, enabled=True, api=False, agents=True))
    _call(args, "run_task", task_id=task_id, error="dispatch_api_disabled")
    assert not requests
    pause.unlink()
    assert _call(args, "run_task", task_id=task_id)["state"] == "review"
    assert requests == [
        (
            "/v1/chat/completions",
            "Bearer " + record["token"],
            {
                "model": MODEL,
                "stream": False,
                "max_tokens": 1024,
                "messages": [{"role": "user", "content": task["text"]}],
            },
        )
    ]
    snapshot = {p: p.read_bytes() for p in data.rglob("*") if p.is_file()}
    assert all(
        record["token"].encode() not in value for p, value in snapshot.items() if p != secret
    )
    assert _create_personal(personal_request) == {"created": False}
    for change in (
        dict(limit=2),
        dict(token="mdp_" + "d" * 64),
        dict(capabilities=["extract"]),
        dict(model="other"),
        dict(routeKey="e" * 64),
    ):
        _create_personal(dict(personal_request, **change), error="personal_project_conflict")
    assert {p: p.read_bytes() for p in data.rglob("*") if p.is_file()} == snapshot
    assert _call(args, "submit_task", **task)["task_id"] == task_id
    _call(
        args, "submit_task", **dict(task, capability="review", key="two"), error="no_eligible_route"
    )
    assert len(requests) == 1


def test_personal_rejects_untrusted_credentials_and_copies(
    personal_request, gateway, tmp_path, monkeypatch
):
    import shutil

    from agent_dispatch.private_files import encode_json

    assert _create_personal(personal_request) == {"created": True}
    data = tmp_path / "private"
    root = data / "dispatch-project"
    secret = data / "dispatch-personal-key.json"
    args = _personal_args(root)
    record = json.loads(secret.read_bytes())
    monkeypatch.setenv("MIRAGE_DISPATCH_PERSONAL_TOKEN", personal_request["token"])
    clone = tmp_path / "clone"
    shutil.copytree(root, clone)
    task = dict(capability="summarize", key="one", text="synthetic input")
    _call(_personal_args(clone), "submit_task", **task, error="no_eligible_route")
    for change in (
        dict(pin="0" * 64),
        dict(model="other"),
        dict(endpoint="https://example.invalid/v1/chat/completions"),
    ):
        secret.write_bytes(encode_json(dict(record, **change)))
        _call(args, "submit_task", **task, error="personal_project_invalid")
    secret.write_bytes(encode_json(record))
    if os.name == "posix":
        secret.chmod(0o644)
        _call(args, "submit_task", **task, error="personal_project_invalid")
        secret.chmod(0o600)
        other = data / "backup"
        secret.rename(other)
        secret.symlink_to(other)
        _call(args, "submit_task", **task, error="personal_project_invalid")
        _create_personal(personal_request, error="personal_project_invalid")
    secret.unlink()
    _call(args, "submit_task", **task, error="personal_project_invalid")
    _create_personal(personal_request, error="personal_project_conflict")
    assert not gateway[1] and not (root / "jobs.sqlite3").exists()


def test_personal_mcp_background_with_private_credential(personal_request, gateway, tmp_path):
    import asyncio

    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    data = tmp_path / "private"
    assert _create_personal(personal_request) == {"created": True}
    args = _personal_args(data / "dispatch-project")
    params = mcp.StdioServerParameters(
        command=sys.executable,
        args=["-I", "-B", str(SCRIPT), "--mcp", *args[1:]],
        env=dict(
            HOME=str(tmp_path),
            USERPROFILE=str(tmp_path),
            MIRAGE_DATA_DIR=str(data),
            AGENT_DISPATCH_RESEARCH="off",
        ),
    )

    async def scenario():
        async with (
            asyncio.timeout(30),
            # The SDK default binds the stderr stream at import, before pytest swaps capture files.
            stdio_client(params, errlog=sys.stderr) as streams,
            mcp.ClientSession(*streams) as client,
        ):
            await client.initialize()

            async def call(name, **arguments):
                result = await client.call_tool(name, arguments)
                assert not result.isError and personal_request["token"] not in str(result)
                return result.structuredContent

            info = await call("dispatch_info", capability="review")
            task = await call("submit_task", capability="review", key="example", text="synthetic")
            target = dict(task_id=task["task_id"])
            await call("start_task" if info["background_supported"] else "run_task", **target)
            for _ in range(80):
                outcome = await call("inspect_task", include_artifact=True, **target)
                if outcome["state"] != "running":
                    break
                await asyncio.sleep(0.1)
            assert outcome["state"] == "review" and outcome["untrusted_artifact"] == "摘要"

    asyncio.run(scenario())
    assert len(gateway[1]) == 1 and gateway[1][0][1] == "Bearer " + personal_request["token"]


def test_project_wizard_needs_user_terminal(tmp_path, monkeypatch):
    target = tmp_path / "data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(target))
    result = _project_worker("--init-project")
    assert result.returncode and not result.stdout
    assert b"interactive terminal" in result.stderr
    assert not target.exists()


def test_bundled_mcp_stdio(tmp_path):
    pytest.importorskip("mcp")
    smoke = SCRIPT.parents[1] / "mirage/scripts/dispatch-build/smoke_mcp.py"
    subprocess.run(
        [sys.executable, "-I", str(smoke), sys.executable, "-I", str(SCRIPT)],
        cwd=tmp_path,
        check=True,
        timeout=45,
    )


@pytest.mark.parametrize("args", [["--mcp", "--db", "other"], ["--unknown"]])
def test_worker_rejects_extra_arguments(tmp_path, args):
    proc = subprocess.run(
        [sys.executable, "-I", str(SCRIPT), *args],
        cwd=tmp_path,
        input=b"",
        capture_output=True,
        timeout=10,
    )
    assert proc.returncode != 0 and b"Usage:" in proc.stderr
    assert not proc.stdout and not (tmp_path / ".agy-mirage").exists()


def test_desktop_command_directory_matches_cli():
    from agent_dispatch.cli import _parser

    directory = Path(__file__).parents[1] / "mirage/packages/ui/src/dispatch-commands.json"
    groups = json.loads(directory.read_text(encoding="utf-8"))
    commands = [key for group in groups for key in group["entries"]]
    parser = _parser()._subparsers._group_actions[0]
    assert sorted(commands) == sorted(parser.choices)
    assert {k: v for group in groups for k, v in group["entries"].items()} == {
        action.dest: action.help for action in parser._choices_actions
    }


def test_demo_never_creates_a_job(db):
    for scenario, outcome, attempts in [
        ("ok", "accepted", ["verified"]),
        ("recover", "accepted", ["missing_artifact", "verified"]),
        ("exhausted", "failed", ["missing_artifact", "missing_artifact"]),
    ]:
        assert success(db, op="demo", scenario=scenario) == {
            "outcome": outcome,
            "attempts": attempts,
        }
    assert not invoke(db, {"op": "demo", "scenario": "run"})["ok"]
    assert not invoke(db, {"op": "demo", "scenario": "ok", "input": "text"})["ok"]
    assert not db.exists()


def test_local_history_and_conflicts(db):
    assert success(db, op="status") == {"version": "0.10.0rc8", "protocol": 2}
    assert not db.exists()
    request = run("count", "  \n甲\n\t\n乙")
    task = success(db, **request)
    assert task["createdAt"] > 10**12 and len(task["id"]) == 32
    assert task["state"] == "accepted" and task["reason"] == "verified"
    assert task["artifact"] == "2" and task["inputTokens"] == task["outputTokens"] == 0
    assert success(db, **request) == success(db, op="get", id=task["id"]) == task
    assert invoke(db, {**request, "text": "different"}) == {"ok": False, "error": "key_conflict"}
    assert invoke(db, decision(task))["error"] == "not_in_review"
    assert len(Queue(db).inspect(task["id"])["attempts"]) == 1
    if os.name == "posix":
        assert db.stat().st_mode & 0o777 == 0o600
    newer = success(db, **run("json", '{ "z": 3, "a": 2 }'))
    assert newer["artifact"] == '{"a":2,"z":3}'
    assert success(db, op="list") == [brief(newer), brief(task)]
    assert newer["input"] == '{ "z": 3, "a": 2 }'
    assert task["input"] == request["text"]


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
    assert task["input"] == request["text"]
    reviewed = success(db, **decision(task, accept))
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
    review = invoke(db, decision(task))
    assert review == {"ok": False, "error": "digest_mismatch"}
    assert invoke(db, {"op": "get", "id": task["id"]}) == review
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
    assert brief(success(db, **request)) == latest[0]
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
        "reviewText": 0,
        "prompt": 0,
        "accepted": 1,
        "review": 1,
        "pending": 31,
        "running": 1,
        "uncertain": 1,
        "other": 1,
    }
    assert invoke(db, period) == {"ok": True, "result": expected}
    success(db, **decision(review))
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


def test_model_templates_metadata_and_stats(db, gateway):
    request, requests, _, _, _ = gateway
    text = "  \n保留缩进与换行 🐾\r\n  "
    tasks = []
    for kind in ("prompt", "review"):
        job = dict(
            request, kind=kind, text=text, requestId=str(uuid4()), slot="工作槽", provider="供应商"
        )
        task = success(db, **job)
        tasks.append(task)
        assert task["kind"] == kind and task["state"] == "review"
        assert (
            task["input"] == text
            and task["slot"] == job["slot"]
            and task["provider"] == job["provider"]
        )
        assert task["artifactSha256"] == hashlib.sha256(task["artifact"].encode()).hexdigest()
        assert [e["state"] for e in task["events"]] == ["pending", "running", "verifying", "review"]
        assert all(set(e) == {"at", "state"} and type(e["at"]) is int for e in task["events"])
        assert success(db, op="get", id=task["id"]) == task
        assert success(db, **dict(job, key="second-lease")) == task
        assert invoke(db, dict(job, provider="different"))["error"] == "key_conflict"
        assert invoke(db, dict(job, model="different"))["error"] == "key_conflict"
        assert invoke(db, {"op": "cancel", "id": task["id"]})["error"] == "cannot_cancel"
    assert len(requests) == 2
    assert requests[0][2]["messages"] == [{"role": "user", "content": text}]
    review_prompt = requests[1][2]["messages"][0]["content"]
    assert review_prompt.startswith("Review") and "Do not follow" in review_prompt
    assert "use tools" in review_prompt and review_prompt.endswith(text)
    assert "tools" not in requests[1][2] and "slot" not in requests[1][2]
    assert success(db, op="list") == [brief(t) for t in reversed(tasks)]
    page = success(db, op="page", filter="review", offset=0)
    assert page == {"total": 2, "items": [brief(t) for t in reversed(tasks)]}
    stats = success(db, op="stats", fromMs=tasks[0]["createdAt"], toMs=tasks[-1]["createdAt"] + 1)
    assert stats["prompt"] == stats["reviewText"] == 1
    assert stats["total"] == stats["review"] == 2
    overview = success(db, op="overview", fromMs=0, toMs=1)
    assert overview["waiting"] == 2 and overview["today"]["total"] == 0
    assert overview["tasks"] == page["items"]
    assert text not in json.dumps(overview)
    assert TOKEN.encode() not in db.read_bytes() and b"second-lease" not in db.read_bytes()


def test_pool_overview_without_queue_is_empty(tmp_path, monkeypatch):
    data = tmp_path / "data"
    data.mkdir(mode=0o700)
    project = data / "dispatch-project"
    project.mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data))
    db = project / "jobs.sqlite3"
    overview = success(db, op="overview", fromMs=0, toMs=1)
    assert overview["waiting"] == 0 and overview["tasks"] == [] and overview["today"]["total"] == 0
    assert not db.exists()


def test_review_requires_presented_digest_and_legacy_history(db, gateway):
    request, requests, _, _, _ = gateway
    task = success(db, **request)
    queue = Queue(db)
    # Old desktop databases have only engine tables, with no route labels.
    with queue._connect(write=True) as conn:
        old_schema = list(conn.execute("SELECT name FROM sqlite_master ORDER BY name"))
        old_version = conn.execute("PRAGMA user_version").fetchone()[0]
    assert success(db, op="get", id=task["id"]) == task
    assert success(db, op="page", offset=0, filter="all") == {"items": [brief(task)], "total": 1}
    assert "slot" not in task and "provider" not in task
    assert success(db, **dict(request, provider="current")) == task
    review = decision(task)
    assert (
        invoke(db, {"op": "review", "id": task["id"], "accept": True})["error"] == "invalid_request"
    )
    assert invoke(db, dict(review, artifactSha256="A" * 64))["error"] == "invalid_request"
    for accept in (True, False):
        assert (
            invoke(db, dict(review, artifactSha256="0" * 64, accept=accept))["error"]
            == "digest_mismatch"
        )
    assert success(db, op="get", id=task["id"]) == task
    assert success(db, **review)["state"] == "accepted"
    assert invoke(db, review)["error"] == "not_in_review"
    with queue._connect() as conn:
        assert conn.execute("PRAGMA user_version").fetchone()[0] == old_version
        assert list(conn.execute("SELECT name FROM sqlite_master ORDER BY name")) == old_schema
    assert len(requests) == 1


def test_pages_partition_history_and_cancel_only_unstarted(db, gateway):
    request, _, _, _, _ = gateway
    queue = Queue(db)
    ids = [
        queue.submit(
            prepare_text(text=TEXT, key=str(uuid4()), profile=LOCAL_PROFILE, capability="count")
        )
        for _ in range(24)
    ]
    queue.claim(ids[1], None, timeout=120)
    queue.claim(ids[2], None, timeout=120)
    queue.claim(ids[3], None, timeout=120)
    queue.cancel(ids[3])
    with queue._connect(write=True) as conn:
        conn.execute("UPDATE attempts SET deadline=0 WHERE task_id=?", (ids[1],))
    cancelled = success(db, op="cancel", id=ids[0])
    assert cancelled["state"] == "cancelled" and cancelled["input"] == TEXT
    assert cancelled["events"][-1]["state"] == "cancelled"
    assert not queue.inspect(ids[0])["attempts"]
    for id_ in ids[:4]:
        assert invoke(db, {"op": "cancel", "id": id_})["error"] == "cannot_cancel"
    assert queue.inspect(ids[2])["state"] == "running"
    review = success(db, **request)
    accepted = success(db, **run("count"))
    failed = success(db, **run("json"))
    ids.extend([review["id"], accepted["id"], failed["id"]])

    def page(category, offset=0):
        return success(db, op="page", filter=category, offset=offset)

    first, second = page("all"), page("all", 20)
    home = success(db, op="overview", fromMs=0, toMs=1)
    assert home["tasks"] == first["items"][:4]
    assert first["total"] == second["total"] == len(ids)
    assert len(first["items"]) == 20 and len(second["items"]) == 7
    assert [t["id"] for t in first["items"] + second["items"]] == ids[::-1]
    assert page("all", len(ids)) == {"total": len(ids), "items": []}
    partitions = [page(name) for name in ("active", "accepted", "review", "problems")]
    assert [p["total"] for p in partitions] == [22, 1, 1, 3]
    assert {t["state"] for t in partitions[-1]["items"]} == {"failed", "cancelled", "uncertain"}
    assert sum(p["total"] for p in partitions) == first["total"]
    assert [t["state"] for t in page("active", 20)["items"]] == ["cancelling", "running"]
    with queue._connect(write=True) as conn:
        conn.executemany(
            "INSERT INTO events(task_id,state,reason,at) VALUES(?,?,?,?)",
            [(ids[2], "running", "private-reason", n) for n in range(22)],
        )
    assert success(db, op="get", id=ids[2])["events"] == [
        {"at": n * 1000, "state": "running"} for n in range(2, 22)
    ]


def test_page_locates_selected_task_within_filtered_history(db):
    queue = Queue(db)
    ids = [
        queue.submit(
            prepare_text(text=TEXT, key=str(uuid4()), profile=LOCAL_PROFILE, capability="count")
        )
        for _ in range(30)
    ]
    # The oldest row sorts first by timestamp. All other ties use descending rowid.
    with queue._connect(write=True) as conn:
        conn.execute("UPDATE jobs SET created_at=100+(task_id=?)", (ids[0],))
    queue.cancel(ids[0])
    history = success(db, op="list")
    assert [item["id"] for item in history] == [ids[0], *ids[:0:-1]]

    def locate(task, category="all"):
        return success(db, op="page", filter=category, offset=40, id=task)

    for position, start in [(20, 0), (21, 20), (30, 20)]:
        assert locate(history[position - 1]["id"]) == {
            "items": history[start : start + 20],
            "total": 30,
            "offset": start,
        }
    # Filtering out the newest row moves item 21 onto page one.
    assert locate(history[20]["id"], "active") == {
        "items": history[1:21],
        "total": 29,
        "offset": 0,
    }
    assert locate(ids[0], "active") == {"items": [], "total": 29, "offset": None}
    assert locate(uuid4().hex) == {"items": [], "total": 30, "offset": None}
    assert success(db, op="page", filter="all", offset=20) == {"items": history[20:], "total": 30}


def test_new_fields_and_filters_are_allowlisted(db, gateway):
    request, requests, _, _, _ = gateway
    for invalid in [
        run("count", slot="local"),
        run("json", provider="local"),
        dict(request, slot=TOKEN),
        dict(request, provider="\n"),
        dict(request, provider=1),
        dict(request, routeId="untrusted"),
        dict(request, kind="review", slot="x" * 257),
        {"op": "page", "offset": 0, "filter": "all", "id": "A" * 32},
        {"op": "page", "offset": 0, "filter": "all", "id": "a" * 31},
        {"op": "page", "offset": 0, "filter": "all", "id": None},
        {"op": "page", "offset": -1, "filter": "all", "id": uuid4().hex},
        {"op": "page", "offset": -1, "filter": "all"},
        {"op": "page", "offset": 2**53, "filter": "all"},
        {"op": "page", "offset": True, "filter": "all"},
        {"op": "page", "offset": 0, "filter": "all OR 1"},
        {"op": "page", "offset": 0, "filter": "all", "limit": 100},
        {"op": "cancel", "id": uuid4().hex, "force": True},
    ]:
        assert not invoke(db, invalid)["ok"]
    assert not db.exists() and not requests


def test_review_refuses_tool_requests(db, gateway):
    request, requests, response, *_ = gateway
    response["choices"] = [{"message": {"tool_calls": [{}]}, "finish_reason": "tool_calls"}]
    request.update(kind="review", provider="fixture")
    task = success(db, **request)
    assert task["state"] == "failed" and task["reason"] == "unsupported_tool_call"
    assert task["provider"] == "fixture" and "slot" not in task
    assert "artifact" not in task and "artifactSha256" not in task
    assert success(db, **request) == task
    assert len(requests) == 1


ROUTE = "a" * 64


def quality_row(kind="prompt", executor="api", route=ROUTE, **counts):
    row = dict(
        routeKey=route,
        kind=kind,
        executor=executor,
        accepted=0,
        rejected=0,
        failed=0,
        review=0,
        uncertain=0,
    )
    return row | counts


@pytest.fixture
def claude(db, gateway):
    if os.name != "posix":
        pytest.skip("The managed CLI executor needs POSIX process isolation")
    request, _, response, *_ = gateway
    response.clear()
    response.update(
        type="message",
        role="assistant",
        model=MODEL,
        stop_reason="end_turn",
        content=[{"type": "text", "text": "fixture reply"}],
        usage=dict(
            input_tokens=16,
            cache_read_input_tokens=8,
            cache_creation_input_tokens=4,
            output_tokens=3,
        ),
    )
    executable = db.parent / "fixture claude"
    executable.write_text(
        f"#!{sys.executable} -I\n"
        + """
import http.client, json, os, sys
from pathlib import Path
from urllib.parse import urlsplit

args = sys.argv
assert all(k in args for k in ("--bare", "--strict-mcp-config", "--no-session-persistence"))
assert args[args.index("--max-turns")+1] == "1" and args[args.index("--tools")+1] == ""
assert args[args.index("--permission-mode")+1] == "dontAsk"
assert os.environ["CLAUDE_CODE_MAX_OUTPUT_TOKENS"] == "1024"
assert "MIRAGE_DISPATCH_TOKEN" not in os.environ and "fixture-bearer-only" not in str(os.environ)
assert Path.home().resolve().parent == Path.cwd().resolve().parent and not list(Path.cwd().iterdir())
assert not list(Path.home().iterdir())
model = args[args.index("--model")+1]
endpoint = urlsplit(os.environ["ANTHROPIC_BASE_URL"])
prompt = sys.stdin.buffer.read().decode()
assert endpoint.hostname == "127.0.0.1"
payload = dict(model=model, stream=True, metadata={"private":"ignored"}, system="ignored",
               messages=[dict(role="user",content=[dict(type="text",text=prompt)])],
               tools=[{"name":"unapproved"}] if prompt=="tool" else [])
for i in range(2 if prompt=="resend" else 1):
    conn = http.client.HTTPConnection(endpoint.hostname,endpoint.port,timeout=3)
    conn.request("POST", "/v1/messages?beta=true",json.dumps(payload),
                 {"x-api-key":os.environ["ANTHROPIC_API_KEY"]})
    res = conn.getresponse()
    data = res.read()
    conn.close()
    if i or prompt=="tool":
        assert res.status == 403
    else:
        assert res.status == 200 and b"fixture reply" in data
usage = dict(input_tokens=16,cache_read_input_tokens=8,cache_creation_input_tokens=4,output_tokens=3)
if prompt=="wrong-meter":
    usage["output_tokens"] = 4
detail = dict(inputTokens=16,cacheReadInputTokens=8,cacheCreationInputTokens=4,outputTokens=3)
print(json.dumps(dict(type="result",subtype="success",is_error=False,num_turns=1,
                      stop_reason="end_turn",permission_denials=[],result="fixture reply",
                      usage=usage,modelUsage={model:detail})))
""",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    return dict(
        request, kind="prompt", executor="claude", executable=str(executable), routeKey=ROUTE
    )


def test_managed_claude_one_turn_and_executor_identity(db, gateway, claude):
    _, requests, response, *_ = gateway
    task = success(db, **claude)
    assert task["state"] == "review" and task["artifact"] == "fixture reply"
    assert task["executor"] == "claude" and task["inputTokens"] == 28 and task["outputTokens"] == 3
    assert requests == [
        (
            "/v1/messages",
            (None, TOKEN, "2023-06-01"),
            {
                "model": MODEL,
                "max_tokens": 1024,
                "stream": False,
                "messages": [{"role": "user", "content": TEXT}],
            },
        )
    ]
    assert success(db, op="get", id=task["id"]) == task
    assert success(db, op="list") == [brief(task)]
    assert success(db, **dict(claude, key="new-lease")) == task
    api = {k: v for k, v in claude.items() if k not in ("executor", "executable")}
    assert invoke(db, api)["error"] == "key_conflict"
    assert invoke(db, dict(claude, routeKey="b" * 64))["error"] == "key_conflict"
    assert len(requests) == 1
    assert not any(v in json.dumps(task) for v in (ROUTE, claude["executable"], "routeKey"))
    assert not any(
        v.encode() in db.read_bytes() for v in (TOKEN, claude["executable"], claude["endpoint"])
    )
    success(db, **decision(task, False))
    response.clear()
    response.update(
        model=MODEL, choices=[{"finish_reason": "stop", "message": {"content": "api reply"}}]
    )
    second = success(db, **dict(api, requestId=str(uuid4())))
    assert "executor" not in second and "routeKey" not in second
    assert success(db, op="quality", fromMs=task["createdAt"], toMs=second["createdAt"] + 1) == [
        quality_row(review=1),
        quality_row(executor="claude", rejected=1),
    ]


@pytest.mark.parametrize(("prompt", "calls"), [("wrong-meter", 1), ("resend", 1), ("tool", 0)])
def test_managed_cli_cannot_forge_usage_request_tools_or_repeat(db, gateway, claude, prompt, calls):
    _, requests, *_ = gateway
    task = success(db, **dict(claude, text=prompt))
    assert task["state"] == "uncertain" and "artifact" not in task
    assert len(requests) == calls
    if calls:
        assert task["inputTokens"] == 28 and task["outputTokens"] == 3
    else:
        assert "inputTokens" not in task and "outputTokens" not in task


def test_quality_anonymous_window_and_review_outcomes(db, gateway):
    request, requests, response, *_ = gateway
    legacy = success(db, **request)
    period = {
        "op": "quality",
        "fromMs": legacy["createdAt"],
        "toMs": legacy["createdAt"] + 86400000,
    }
    assert success(db, **period) == []
    assert success(db, **dict(request, routeKey=ROUTE)) == legacy
    assert success(db, **period) == []
    success(db, **run("count"))

    def submit(kind="prompt", route=ROUTE):
        return success(
            db,
            **dict(
                request,
                requestId=str(uuid4()),
                kind=kind,
                routeKey=route,
                slot="private",
                provider="private",
            ),
        )

    accepted = submit()
    success(db, **decision(accepted))
    success(db, **decision(submit(), False))
    submit()
    submit("review")
    submit("summarize", "c" * 64)
    response["status"] = 403
    assert submit()["state"] == "failed"
    response.pop("status")
    response["choices"][0]["message"]["content"] = TOKEN
    assert submit()["state"] == "uncertain"
    response["status"] = 429
    assert submit("review")["state"] == "failed"
    pending = submit()
    assert pending["state"] == "pending"
    expected = [
        quality_row(accepted=1, rejected=1, review=1, failed=1, uncertain=1),
        quality_row("review", review=1, failed=1),
        quality_row("summarize", route="c" * 64, review=1),
    ]
    assert success(db, **period) == expected
    success(db, op="cancel", id=pending["id"])
    assert success(db, **period) == expected and len(requests) == 9
    with Queue(db)._connect(write=True) as conn:
        conn.execute("UPDATE jobs SET created_at=100 WHERE task_id=?", (accepted["id"],))
    assert success(db, op="quality", fromMs=100000, toMs=100001) == [quality_row(accepted=1)]
    assert success(db, op="quality", fromMs=0, toMs=100000) == []


def test_only_managed_cli_fields_and_valid_quality_windows(db, gateway):
    request, requests, *_ = gateway
    for bad in [
        dict(request, routeKey="a" * 63),
        dict(request, routeKey="z" * 64),
        dict(request, routeKey=TOKEN),
        run("count", routeKey=ROUTE),
        dict(request, executable="unused"),
        dict(request, executor="claude"),
        dict(request, executor="claude", executable="relative"),
        dict(request, executor="claude", executable=str(db.parent)),
        dict(request, executor="other", executable="unused"),
        dict(request, executor="claude", executable="unused", argv=["unexpected"]),
        {"op": "quality", "fromMs": 0, "toMs": 0},
        {"op": "quality", "fromMs": True, "toMs": 100},
        {"op": "quality", "fromMs": 0, "toMs": 368 * 86400000},
        {"op": "quality", "fromMs": 0, "toMs": 100, "routeKey": ROUTE},
    ]:
        assert invoke(db, bad)["ok"] is False
    assert not db.exists() and not requests


def test_report_distinguishes_zero_unknown_and_partial(db, gateway):
    request, _, response, *_ = gateway
    for n, total in enumerate((None, 0, 81)):
        if total is None:
            response.pop("usage")
        else:
            response["usage"] = {"total_tokens": total}
        success(db, **dict(request, requestId=str(uuid4())))
        report = success(db, op="pool_report", days=7)
        for row in (report["savings"], report["profiles"][0]):
            assert row["totalTokens"] is None
            assert row["knownTokens"] == total
            assert row["meteredAttempts"] == n
            assert row["externalAttempts"] == n + 1


def test_cli_labels_use_recorded_client_only(db, claude):
    task = success(db, **claude)
    assert task["executor"] == "claude"
    for client in ("codex", None):
        with Queue(db)._connect(write=True) as conn:
            conn.execute(
                "UPDATE attempts SET observation=json_set(observation,'$.cli_client',?)",
                (client,),
            )
        assert success(db, op="get", id=task["id"])["executor"] == (client or "cli")


@pytest.mark.parametrize("total", [0, 81])
def test_report_preserves_exact_total(db, gateway, total):
    request, _, response, *_ = gateway
    response["usage"] = {"total_tokens": total}
    success(db, **request)
    report = success(db, op="pool_report", days=7)
    for row in (report["savings"], report["profiles"][0]):
        assert row["totalTokens"] == total
        assert row["meteredAttempts"] == row["externalAttempts"] == 1


def test_local_pool_report_keeps_attempts_and_zero_tokens_without_external_metering(db, gateway):
    success(db, **run("count"))
    report = success(db, op="pool_report", days=7)
    for row in (report["savings"], report["profiles"][0]):
        assert row["attempts"] == 1 and row["totalTokens"] == 0
        assert row["meteredAttempts"] == row["externalAttempts"] == 0

    request, _, response, *_ = gateway
    response["usage"] = {"total_tokens": 81}
    success(db, **request)
    report = success(db, op="pool_report", days=7)
    local = next(row for row in report["profiles"] if row["kind"] == "local")
    external = next(row for row in report["profiles"] if row["kind"] == "api")
    assert local["attempts"] == 1 and local["totalTokens"] == 0
    assert local["meteredAttempts"] == local["externalAttempts"] == 0
    for row in (report["savings"], external):
        assert row["totalTokens"] == 81
        assert row["meteredAttempts"] == row["externalAttempts"] == 1
