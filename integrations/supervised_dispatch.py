"""Rehearse a full dispatch with only a temporary queue and an IPv4 loopback service."""

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
POOL = "demo-pool"
ACCOUNT = "fixture"
BRIEF = "Return JSON counts for start, replay, repeat after zero, one and two events."


def stream(index):
    def chunk(delta, finish=None):
        return {"choices": [{"index": 0, "delta": delta, "finish_reason": finish}]}

    result = {"start": 0, "replay": 99 if index == 1 else 1, "repeat": 2}
    records = [
        chunk({"reasoning_content": "x" * (31 if index == 3 else 3)}),
        chunk({"content": json.dumps(result)}),
        chunk({}, "stop"),
        {"choices": [], "usage": {"prompt_tokens": 8, "completion_tokens": 4, "total_tokens": 12}},
    ]
    return (
        "".join(f"data: {json.dumps(rec)}\n\n" for rec in records) + "data: [DONE]\n\n"
    ).encode()


def rehearse(root, port, requests, stopped):
    binding = json.loads((EXAMPLES / "api.binding.json").read_bytes())
    binding.update(
        endpoint=f"http://127.0.0.1:{port}/v1/chat/completions",
        supervision={"progress_timeout": 4, "reasoning_limit": 30},
    )
    (root / "api.json").write_text(json.dumps(binding))
    profile = {
        "version": 1,
        "routes": [
            dict(
                id=binding["route"],
                pool=POOL,
                kind="api",
                priority=0,
                enabled=True,
                capabilities=["count-events"],
            )
        ],
    }
    (root / "routes.json").write_text(json.dumps(profile))
    env = {
        **os.environ,
        binding["key_env"]: "loopback-only",
        "PYTHONUTF8": "1",
        "AGENT_DISPATCH_CONFIG_DIR": str(root / "config"),
    }

    def cli(*args, code=0):
        proc = subprocess.run(
            [sys.executable, "-m", "agent_dispatch", "--db", "db", *args],
            capture_output=True,
            input=BRIEF.encode(),
            cwd=root,
            env=env,
            timeout=15,
        )
        if proc.returncode != code:
            raise RuntimeError((args[0], proc.returncode, proc.stderr.decode()[:150]))
        return json.loads(proc.stderr if code == 2 else proc.stdout)

    access = ["--pool", POOL, "--capability", "count-events"]

    def submit(key):
        return cli(
            "submit",
            "--stdin",
            "--key",
            key,
            "--registry",
            "registry.json",
            *access,
            "--acceptance",
            str(EXAMPLES / "acceptance.json"),
            "--retry-on-reject",
        )["task_id"]

    def run(task, code=0):
        return cli("run", task, "--registry", "registry.json", code=code)

    def observe(weekly):
        cli(
            "windows",
            "observe",
            POOL,
            "--account",
            ACCOUNT,
            "--remaining",
            "5h=85",
            "--remaining",
            f"weekly={weekly}",
        )

    cli("register", "routes.json", "--binding", "api.json", "--output", "registry.json")
    cli(
        "windows",
        "bind",
        POOL,
        "--account",
        ACCOUNT,
        "--source",
        "manual",
        "--ttl",
        "600",
        "--window",
        "5h=percent",
        "--window",
        "weekly=percent",
    )
    observe(15)
    first = submit("repair")
    observe(0)
    blocked = cli("recommend", "registry.json", *access, code=1)
    assert blocked["selected"] is None and blocked["excluded"][0]["reason"] == "window_exhausted"
    error = run(first, 2)
    assert error["error"] == "window_exhausted" and not requests
    paused = cli("receipt", first)
    assert paused["attempts"] == 0 and paused["next_action"] == "check_budget"
    assert paused["blocked_by"] == error["error"]
    observe(12)
    run(first)
    fixed = cli("receipt", first)
    assert fixed["next_action"] == "deliver" and fixed["total_tokens"] == 24
    assert [a["reason"] for a in fixed["evidence"]] == ["check_failed", "verified"]
    prompts = [req["messages"][-1]["content"] for req in requests]
    assert len(prompts) == 2 and prompts[0] == BRIEF and "value_mismatch" in prompts[1]
    assert all(s not in prompts[1] for s in ("99", "equals", "checks", '"replay"'))
    assert all(req.get("stream") is True for req in requests)
    third = submit("stop")
    run(third, 1)
    uncertain = cli("receipt", third)
    assert uncertain["reason"] == "reasoning_limit" and uncertain["next_action"] == "reconcile"
    assert uncertain["total_tokens"] is None and uncertain["artifact_sha256"] is None
    assert cli("pools")["pools"][0]["held"] == 1
    if not stopped.wait(2):
        raise RuntimeError("fixture_not_stopped")
    cli("resolve", third, "--confirmed-stopped", uncertain["evidence"][0]["attempt_id"])
    limited = submit("limit")
    waiting = submit("waiting")
    run(limited, 1)
    assert cli("receipt", limited)["evidence"][0]["retry_after"] == 120
    cooldown = run(waiting, 2)
    assert cooldown["error"] == "pool_cooldown" and len(requests) == 4
    deferred = cli("receipt", waiting)
    assert deferred["next_action"] == "wait" and deferred["blocked_by"] == cooldown["error"]
    pool = cli("pools")["pools"][0]
    assert pool["reserved_total"] == 4 and pool["held"] == 0
    return {
        "fixture": "loopback",
        "blocked_before_start": error["error"],
        "repair": [a["reason"] for a in fixed["evidence"]],
        "synthetic_tokens": fixed["total_tokens"],
        "early_stop": uncertain["reason"],
        "early_stop_tokens": uncertain["total_tokens"],
        "blocked_after_429": cooldown["error"],
        "requests": len(requests),
        "reserved": pool["reserved_total"],
        "held_after_reconciliation": pool["held"],
    }


def main():
    requests = []
    stopped = threading.Event()

    class Service(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            requests.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            n = len(requests)
            body = stream(n) if n < 4 else b""
            self.send_response(200 if n < 4 else 429)
            if n >= 4:
                self.send_header("Retry-After", "120")
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            if n == 3:
                stopped.set()

    if not __debug__:
        raise RuntimeError("enable_assertions")
    with TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            print(json.dumps(rehearse(Path(tmp), server.server_port, requests, stopped), indent=2))
        finally:
            server.shutdown()
            thread.join(timeout=2)


if __name__ == "__main__":
    main()
