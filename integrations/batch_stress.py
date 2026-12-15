"""Two independent batch hosts, one saturated SQLite pool, and a local HTTP recorder."""

import argparse
import json
import math
import os
import sqlite3
import subprocess
import sys
import threading
import time
from collections import Counter
from contextlib import closing, contextmanager
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from agent_dispatch.private_files import encode_json, write_new
from agent_dispatch.queue import Pool, Queue, digest

MODEL = "fixture-sum"
POOL = "shared"
TOKEN = "offline-batch-fixture"
TOKEN_ENV = "BATCH_FIXTURE_TOKEN"
CAPACITY = 2
WORKERS = 4
HOSTS = ("early", "late")


class Failed(RuntimeError):
    """Only fixed failure codes may cross the script's output boundary."""


def require(ok, code):
    if not ok:
        raise Failed(code)


def manifest(host, jobs):
    rows = []
    for n in range(1, jobs + 1):
        key = f"item-{n}"
        data = {"host": host, "item": key, "values": list(range(1, n + 1))}
        expected = f"{host}/{key}/{n * (n + 1) // 2}"
        rows.append(
            dict(
                id=key,
                type="extract",
                text=encode_json(data).decode(),
                expected_sha256=digest(expected),
                after=[],
            )
        )
    return dict(schema="agent-dispatch.batch/v1", id=host, tasks=rows)


class Recorder:
    """Hold the first request until a later host enters through the second slot."""

    def __init__(self, cases):
        self.prompts = {row["text"] for m in cases for row in m["tasks"]}
        self.lock = threading.Lock()
        self.seen = []
        self.active = self.peak = 0
        self.saturated = threading.Event()
        self.handoff = threading.Event()
        self.responded = threading.Event()
        self.joined = threading.Event()
        self.drain = threading.Event()
        self.failed = threading.Event()

    def reply(self, body):
        prompt = body["messages"][0]["content"]
        require(body["model"] == MODEL and prompt in self.prompts, "unexpected_input")
        data = json.loads(prompt)
        host, item = data["host"], data["item"]
        with self.lock:
            self.seen.append((host, item))
            index = len(self.seen)
            self.active += 1
            self.peak = max(self.peak, self.active)
            if index == CAPACITY:
                self.saturated.set()
            if host == "late":
                self.joined.set()
        try:
            if index == 1 or host == "late":
                require(self.drain.wait(35), "drain_timeout")
            elif index == 2:
                require(self.handoff.wait(35), "handoff_timeout")
            # Mix durations without using a latency cutoff for fairness.
            time.sleep(0.040 if len(data["values"]) % 3 == 0 else 0.004)
            text = f"{host}/{item}/{sum(data['values'])}"
            return index, encode_json(
                dict(model=MODEL, choices=[dict(message={"content": text}, finish_reason="stop")])
            )
        finally:
            with self.lock:
                self.active -= 1

    def handler(self):
        class Handler(BaseHTTPRequestHandler):
            def log_message(handler, *args):
                pass

            def do_POST(handler):
                handler.connection.settimeout(40)
                try:
                    require(
                        handler.path == "/v1/chat/completions"
                        and handler.headers.get("Authorization") == "Bearer " + TOKEN,
                        "bad_request",
                    )
                    size = int(handler.headers["Content-Length"])
                    require(0 < size <= 8192, "invalid_size")
                    index, response = self.reply(json.loads(handler.rfile.read(size)))
                    handler.send_response(200)
                    handler.send_header("Content-Type", "application/json")
                    handler.send_header("Content-Length", str(len(response)))
                    handler.end_headers()
                    handler.wfile.write(response)
                    if index == 2:
                        self.responded.set()
                except Exception:
                    self.failed.set()
                    handler.close_connection = True

        return Handler


@contextmanager
def host(root, *args):
    env = {TOKEN_ENV: TOKEN}
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SystemRoot"]
        env["USERPROFILE"] = str(root)
    command = [
        sys.executable,
        "-I",
        "-B",
        "-m",
        "agent_dispatch",
        "--project",
        "app",
        "--db",
        "queue",
        *args,
    ]
    with subprocess.Popen(
        command,
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as proc:
        try:
            yield proc
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.communicate()


def result(proc, code=0):
    out, _ = proc.communicate(timeout=65)
    require(proc.returncode == code, "host_exit")
    return json.loads(out)


def cli(root, *args, code=0):
    with host(root, *args) as proc:
        return result(proc, code)


def wait_until(predicate, children, recorder, failure):
    deadline = time.monotonic() + 20
    while not predicate():
        require(not recorder.failed.is_set(), "http_failure")
        require(all(p.poll() is None for p in children), "premature_host_exit")
        require(time.monotonic() < deadline, failure)
        time.sleep(0.01)


def tickets(q):
    with q._connect() as db:
        return [
            r[0]
            for r in db.execute(
                "SELECT n.batch FROM batch_tickets t JOIN batch_nodes n USING(task) "
                "WHERE t.pool=? AND t.expires>? ORDER BY t.seq",
                (POOL, time.time()),
            )
        ]


def fairness(order, waiting, jobs):
    require(order[:2] == ["early", "early"], "first_wave_wrong_host")
    require(Counter(waiting) == Counter(HOSTS), "missing_or_excess_tickets")
    require("late" in order, "late_host_absent")
    first = order.index("late")
    ahead = waiting.index("late")
    require(first < jobs, "late_host_starved")
    require(first == CAPACITY + ahead, "ticket_overtaken")
    return dict(
        first_late_position=first + 1,
        earlier_tickets=ahead,
        maximum_first_late_position=CAPACITY + ahead + 1,
        early_unsent_at_first_late=jobs - first,
    )


def challenge(q, waiting_task, jobs, recorder):
    # A direct caller cannot reserve a third slot. It creates no external work.
    probe = q.submit(replace(q.get_job(waiting_task), key="overflow-probe"))
    try:
        q.claim(probe, Pool(CAPACITY, jobs * 2), timeout=5)
    except ValueError as exc:
        require(str(exc) == "pool_busy", "unexpected_overflow_gate")
    else:
        raise Failed("overflow_claimed")
    require(not q.inspect(probe)["attempts"], "overflow_charged")
    q.cancel(probe)
    # Release exactly one HTTP reply behind an independent SQLite writer. The
    # second, zero-timeout writer must contend, then normal workers can settle.
    with q._connect(write=True) as db:
        recorder.handoff.set()
        require(recorder.responded.wait(10), "response_stalled")
        with closing(sqlite3.connect(q.path, timeout=0)) as contender:
            try:
                contender.execute("BEGIN IMMEDIATE")
            except sqlite3.OperationalError as exc:
                require(exc.sqlite_errorcode == sqlite3.SQLITE_BUSY, "lock_check_failed")
            else:
                raise Failed("two_writers")
        require(
            db.execute("SELECT count(*) FROM attempts WHERE state='running'").fetchone()[0] == 2,
            "lost_reservation",
        )


def audit(cases, responses, recorder, q):
    require(not recorder.failed.is_set(), "http_failure")
    require(recorder.peak == CAPACITY and recorder.active == 0, "http_peak")
    expected = {(m["id"], row["id"]): row for m in cases for row in m["tasks"]}
    require(Counter(recorder.seen) == Counter(expected.keys()), "duplicate_or_missing_request")
    ids = set()
    per_host = len(expected) // len(cases)
    for name, report in responses.items():
        require(report["id"] == name and len(report["tasks"]) == per_host, "wrong_batch")
        for item in report["tasks"]:
            key = name, item["id"]
            require(key in expected, "wrong_item")
            row = expected.pop(key)
            task = item["task_id"]
            require(task not in ids, "task_reused")
            ids.add(task)
            require(
                item["state"] == "accepted"
                and item["attempts"] == 1
                and item["route"] == "custom-01",
                "failed_delivery",
            )
            snapshot = q.inspect(task)
            require(
                snapshot["brief_sha256"] == digest(row["text"])
                and snapshot["artifact_sha256"] == row["expected_sha256"]
                and snapshot["state"] == "accepted"
                and len(snapshot["attempts"]) == 1
                and snapshot["attempts"][0]["reason"] == "verified",
                "evidence_mismatch",
            )
    require(not expected, "missing_item")
    with q._connect() as db:
        require(not db.execute("SELECT 1 FROM batch_tickets").fetchone(), "leaked_ticket")
        peak = held = 0
        for (state,) in db.execute(
            "SELECT state FROM events WHERE state IN ('running','accepted') ORDER BY seq"
        ):
            held += 1 if state == "running" else -1
            peak = max(peak, held)
            require(0 <= held <= CAPACITY, "reservation_peak")
    pools = q.pools()
    require(held == 0 and peak == CAPACITY and len(pools) == 1, "reservations")
    pool = pools[0]
    require(
        pool["pool"] == POOL
        and pool["held"] == 0
        and pool["reserved_total"] == pool["max_attempts"] == len(ids),
        "budget_mismatch",
    )
    quota = q.quota(POOL)
    require(quota["charged"] == len(ids) and quota["available"] == 0, "charge_mismatch")
    return dict(
        accepted=len(ids),
        quota_charged=quota["charged"],
        requests=len(recorder.seen),
        reservations=pool["reserved_total"],
        peak_http=recorder.peak,
        peak_held=peak,
        held_final=held,
    )


def latencies(q, submitted):
    # Same-machine wall clock on both sides. Registration includes process startup.
    stages = {
        k: []
        for k in ("submitted_to_row", "row_to_claim", "claim_to_settle", "submitted_to_settle")
    }
    with q._connect() as db:
        for host, created, started, settled in db.execute(
            "SELECT n.batch,j.created_at,a.started_at,a.settled_at FROM batch_nodes n "
            "JOIN jobs j ON j.task_id=n.task JOIN attempts a ON a.task_id=n.task"
        ):
            begin = submitted[host]
            require(begin <= created <= started <= settled, "clock_discontinuity")
            for key, value in zip(
                stages,
                (created - begin, started - created, settled - started, settled - begin),
                strict=True,
            ):
                stages[key].append(value * 1000)
    return {
        key: dict(
            samples=len(values), p95=round(sorted(values)[math.ceil(len(values) * 0.95) - 1], 3)
        )
        for key, values in stages.items()
    }


def exercise(root, port, cases, jobs, recorder):
    cli(
        root,
        "init",
        "--endpoint",
        f"http://127.0.0.1:{port}/v1/chat/completions",
        "--key-env",
        TOKEN_ENV,
        "--model",
        MODEL,
        "--type",
        "extract",
        "--pool",
        POOL,
        "--max-parallel",
        str(CAPACITY),
        "--max-attempts",
        str(2 * jobs),
        "--timeout",
        "45",
    )
    cli(
        root,
        "set-quota",
        POOL,
        "--remaining",
        str(2 * jobs),
        "--reserve",
        "0",
        "--ttl",
        "300",
        "--source",
        "fixture",
    )
    commands = {}
    for case in cases:
        name = case["id"]
        path = f"{name}.json"
        write_new(root / path, case)
        plan = cli(root, "batch", path)
        require(not plan["registered"] and plan["id"] == name, "unexpected_plan")
        commands[name] = [
            "batch",
            path,
            "--if-plan",
            plan["plan_sha256"],
            "--execute",
            "--workers",
            str(WORKERS),
        ]
    q = Queue(root / "queue")
    require(not q.recent() and not recorder.seen, "preview_side_effect")
    start = time.monotonic()
    submitted = {"early": time.time()}
    with host(root, *commands["early"], "--wait", "45") as early:
        wait_until(recorder.saturated.is_set, [early], recorder, "not_saturated")
        # A genuine zero-wait host registers B while A holds both slots. A new
        # process must reuse every pending identity, including after contention.
        submitted["late"] = time.time()
        pending = cli(root, *commands["late"], "--wait", "0", code=1)
        require(
            len(pending["tasks"]) == jobs
            and all(
                r["state"] == "pending"
                and r["attempts"] == 0
                and r.get("blocked_by") == "pool_busy"
                for r in pending["tasks"]
            ),
            "busy_restart_mismatch",
        )
        with host(root, *commands["late"], "--wait", "45") as late:
            children = [early, late]
            wait_until(lambda: set(tickets(q)) == set(HOSTS), children, recorder, "missing_waiter")
            waiting = tickets(q)
            challenge(q, pending["tasks"][0]["task_id"], jobs, recorder)
            wait_until(recorder.joined.is_set, children, recorder, "late_host_blocked")
            check = fairness([name for name, _ in recorder.seen], waiting, jobs)
            recorder.drain.set()
            responses = {name: result(proc) for name, proc in zip(HOSTS, children, strict=True)}
    elapsed = time.monotonic() - start

    def identities(report):
        return {item["id"]: item["task_id"] for item in report["tasks"]}

    require(identities(pending) == identities(responses["late"]), "pending_identity_changed")
    before = len(recorder.seen)
    for name in HOSTS:
        replay = cli(root, *commands[name], "--wait", "0")
        require(
            identities(replay) == identities(responses[name])
            and all(r["state"] == "accepted" and r["attempts"] == 1 for r in replay["tasks"]),
            "replay_changed",
        )
    require(len(recorder.seen) == before, "replay_sent")
    evidence = audit(cases, responses, recorder, Queue(root / "queue"))
    return dict(
        schema="agent-dispatch.batch-stress/v1",
        cohort="synthetic",
        passed=True,
        hosts=2,
        jobs_per_host=jobs,
        capacity=CAPACITY,
        workers_per_host=WORKERS,
        execution_seconds=round(elapsed, 3),
        latency_ms=latencies(q, submitted),
        fairness=check,
        received_order="".join("A" if name == "early" else "B" for name, _ in recorder.seen),
        overflow_denied=True,
        writer_contention=True,
        pending_reused=jobs,
        completed_reused=2 * jobs,
        replay_requests=0,
        measured_cost=None,
        model_tokens=None,
        **evidence,
    )


def run(jobs=16):
    if type(jobs) is not int or not 8 <= jobs <= 64:
        raise ValueError("invalid_jobs")
    cases = [manifest(name, jobs) for name in HOSTS]
    recorder = Recorder(cases)
    with (
        TemporaryDirectory(prefix="batch-stress-") as folder,
        ThreadingHTTPServer(("127.0.0.1", 0), recorder.handler()) as server,
    ):
        thread = threading.Thread(target=server.serve_forever, args=(0.025,), daemon=True)
        thread.start()
        try:
            return exercise(Path(folder), server.server_port, cases, jobs, recorder)
        finally:
            recorder.handoff.set()
            recorder.drain.set()
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(
        description="用隔离的 CLI 进程和本地 HTTP 记录器复核批次公平性"
    )
    parser.add_argument("--jobs", type=int, default=16, help="每个宿主的工单数，8 至 64")
    args = parser.parse_args()
    try:
        report = run(args.jobs)
    except Failed as exc:
        report = dict(passed=False, error=str(exc))
    except (ValueError, KeyError, TypeError, OSError, sqlite3.Error, subprocess.SubprocessError):
        report = dict(
            passed=False, error="invalid_jobs" if not 8 <= args.jobs <= 64 else "fixture_error"
        )
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
