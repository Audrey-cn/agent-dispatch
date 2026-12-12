"""Race independent CLI processes against one approved cascade using loopback models."""

import json
import os
import subprocess
import sys
import threading
import time
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from agent_dispatch.private_files import encode_json
from agent_dispatch.queue import Queue, digest

STAGES = ("worker", "repair", "lead")
CAP = 128
# Required passing stage by part. A fourth value marks permanent rejection.
TARGET = (0, 1, 2, None, 0, 1, 2, None)
BRIEF = "private-synthetic-input"
BAD = "rejected-data-not-instructions"
GOOD = "verified-output-only"


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def answer(i):
    return encode_json({"value": GOOD, "part": i}).decode()


def manifest(name, limits, parts):
    return {
        "schema": "agent-dispatch.cascade/v1",
        "id": name,
        "replayable": True,
        "budget": {"max_attempts": 24, "max_output_tokens": 24 * CAP, **limits},
        "stages": {s: {"type": s, "route": s + "-01"} for s in STAGES},
        "parts": [
            dict(
                id=f"p{i}",
                text=f"{BRIEF} {i}",
                expected_sha256=digest(answer(i)),
            )
            for i in parts
        ],
    }


def run():
    requests = []
    paused, release = threading.Event(), threading.Event()

    class Model(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            stage = data["model"]
            prompt = data["messages"][0]["content"]
            i = int(prompt.split()[1])
            requests.append((stage, i, prompt, data["max_tokens"]))
            if len(requests) == 1:
                paused.set()
                if not release.wait(25):
                    self.send_error(503)
                    return
            ok = STAGES.index(stage) == TARGET[i]
            finish = "length" if stage == "worker" and i in (1, 5) else "stop"
            reply = encode_json(
                {
                    "model": stage,
                    "choices": [
                        {
                            "finish_reason": finish,
                            "message": {"role": "assistant", "content": answer(i) if ok else BAD},
                        }
                    ],
                    "usage": {"prompt_tokens": 15, "completion_tokens": 10, "total_tokens": 25},
                }
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

    with TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            return exercise(Path(tmp), server.server_port, requests, paused, release)
        finally:
            release.set()
            server.shutdown()
            thread.join()


def exercise(root, port, requests, paused, release):
    env = {
        k: os.environ[k]
        for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG")
        if k in os.environ
    }
    env.update(
        AGENT_DISPATCH_CONFIG_DIR=str(root / "config"),
        AGENT_DISPATCH_RESEARCH="off",
        **{"FIXTURE_" + s.upper(): "fixture-" + s for s in STAGES},
    )

    def cli(*args, codes=(0,)):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--project", "demo", *args],
            cwd=root,
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            timeout=40,
        )
        require(result.returncode in codes, f"unexpected_exit_{args[0]}_{result.returncode}")
        require(not result.stderr, "unexpected_stderr")
        body = result.stdout
        require(all(s.encode() not in body for s in (BRIEF, BAD, GOOD)), "body_in_receipt")
        return json.loads(body), len(body)

    for n, stage in enumerate(STAGES):
        cli(
            "init",
            *(["--add"] if n else []),
            "--endpoint",
            f"http://127.0.0.1:{port}/chat",
            "--prefix",
            stage,
            "--type",
            stage,
            "--model",
            stage,
            "--pool",
            stage,
            "--max-tokens",
            str(CAP),
            "--max-parallel",
            "3",
            "--max-attempts",
            "64",
            "--key-env",
            "FIXTURE_" + stage.upper(),
        )

    def scenario(pool, name, limits, stop, reason, terminal="blocked"):
        offset = len(requests)
        parts = [
            i for i, target in enumerate(TARGET) if terminal != "accepted" or target is not None
        ]
        file = name + ".json"
        (root / file).write_bytes(encode_json(manifest(name, limits, parts)))
        preview, _ = cli("cascade", file)
        args = ("cascade", file, "--if-plan", preview["plan_sha256"])

        def execute(*flags):
            return cli(*args, "--execute", "--compact", *flags, codes=(0, 1))[0]

        if name == "mixed":
            first = pool.submit(execute, "--steps", "1")
            try:
                require(paused.wait(20), "first_request_not_held")
                others = [pool.submit(execute) for _ in range(2)]
                for contender in others:
                    current = contender.result(timeout=20)
                    require(current["state"] == "running", "expected_running")
                    require(current["cost"]["attempts"] == 1, "duplicate_claim")
            finally:
                release.set()
            require(first.result(timeout=20)["cost"]["attempts"] == 1, "step_limit")

        # New processes race for the same next step. The first claim can belong
        # to any host, but the HTTP sequence and aggregate budget must be identical.
        racers = [pool.submit(execute) for _ in range(3)]
        for f in racers:
            f.result(timeout=40)
        report, full_size = cli(*args)
        compact, short_size = cli(*args, "--compact")
        require(report["state"] == compact["state"] == terminal, "unexpected_state")
        require(report["blocked_by"] == compact["blocked_by"] == reason, "unexpected_gate")
        require(short_size < full_size, "no_compaction")
        require(execute() == compact, "replay_changed_receipt")
        expected = [
            (stage, i)
            for j, stage in enumerate(STAGES)
            for i in parts
            if TARGET[i] is None or j <= TARGET[i]
        ][:stop]
        observed = requests[offset:]
        require([(s, i) for s, i, _, _ in observed] == expected, "unexpected_request_sequence")
        for stage, i, text, cap in observed:
            prefix = f"{BRIEF} {i}"
            require(text.startswith(prefix) and text.count(BRIEF) == 1, "brief_mismatch")
            require((stage == "worker") == (text == prefix), "correction_mismatch")
            require(BAD not in text and GOOD not in text and cap == CAP, "leak_or_cap_change")
        cost = report["cost"]
        passed = sum(TARGET[i] == STAGES.index(s) for s, i in expected)
        require(report["accepted"] == cost["passed"] == passed, "acceptance_count")
        require(cost["attempts"] == stop == len(observed), "wrong_attempt_count")
        require(cost["total_tokens"] == stop * 25, "wrong_total_usage")
        require(cost["failed_cost"]["total_tokens"] == (stop - passed) * 25, "lost_failures")
        require(cost["output_cap"] == stop * CAP and not cost["unsettled_attempts"], "bad_reserve")
        for item in report["parts"]:
            index = int(item["id"][1:])
            stages = [s for s, i in expected if i == index]
            require([t["stage"] for t in item["trace"]] == stages, "wrong_history")
            if item["state"] == "accepted":
                require(item["artifact_sha256"] == digest(answer(index)), "body_mismatch")
        return dict(
            name=name,
            state=terminal,
            blocked_by=reason,
            requests=stop,
            accepted=passed,
            by_stage=dict(Counter(s for s, _ in expected)),
            failed_attempts=stop - passed,
            full_bytes=full_size,
            compact_bytes=short_size,
        )

    start = time.monotonic()
    with ThreadPoolExecutor(max_workers=3) as pool:
        rows = [
            scenario(pool, "mixed", {}, 18, None, "failed"),
            scenario(pool, "complete", {}, 12, None, "accepted"),
            scenario(pool, "attempts", {"max_attempts": 11}, 11, "attempt_limit"),
            scenario(pool, "output", {"max_output_tokens": 9 * CAP - 1}, 8, "output_limit"),
            scenario(pool, "lead", {"max_lead_attempts": 2}, 16, "lead_limit"),
        ]
    q = Queue(root / "demo" / "jobs.sqlite3")
    totals = Counter(stage for stage, *_ in requests)
    for entry in q.pools():
        require(entry["held"] == 0, "remaining_hold")
        require(entry["reserved_total"] == totals.pop(entry["pool"]), "wrong_pool_balance")
    require(not totals and len(requests) == 65, "missing_pool")
    return dict(
        synthetic=True,
        hosts=3,
        loopback_requests=len(requests),
        held=0,
        elapsed_ms=round((time.monotonic() - start) * 1000),
        scenarios=rows,
    )


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
