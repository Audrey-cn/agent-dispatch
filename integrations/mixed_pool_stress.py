"""Alternate saturated pools across two real CLI hosts, using only loopback fixtures."""

import argparse
import json
import math
import os
import runpy
import sqlite3
import subprocess
import sys
import threading
import time
from collections import Counter
from contextlib import ExitStack, contextmanager
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace

from agent_dispatch.private_files import encode_json, write_new
from agent_dispatch.queue import Queue, digest

base = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name("batch_stress.py"))))
require = base.require
POOLS = ("east", "west")


@contextmanager
def host(root, *args):
    env = {
        base.TOKEN_ENV: base.TOKEN,
        "AGENT_DISPATCH_CONFIG_DIR": str(root / "settings"),
        "AGENT_DISPATCH_RESEARCH": "off",
    }
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SystemRoot"]
        env["USERPROFILE"] = str(root)
    cmd = [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--project", "app", *args]
    with subprocess.Popen(
        cmd,
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    ) as child:
        try:
            yield child
        finally:
            if child.poll() is None:
                child.kill()
                child.communicate()


def cli(root, *args, code=0):
    with host(root, *args) as child:
        return base.result(child, code)


def manifest(name, hot, free, jobs, leader):
    rows = []
    for pool in (hot, free):
        for n in range(1, jobs + 1):
            item = f"{pool}-{n}"
            prompt = dict(batch=name, item=item, values=list(range(1, n + 1)))
            rows.append(
                dict(
                    id=item,
                    type=pool,
                    text=encode_json(prompt).decode(),
                    expected_sha256=digest(f"{name}/{item}/{n * (n + 1) // 2}"),
                    after=[f"{hot}-1"] if leader and pool == free else [],
                )
            )
    return dict(schema="agent-dispatch.batch/v1", id=name, tasks=rows)


class Recorder(base.Recorder):
    def __init__(self, pool):
        super().__init__([])
        self.pool = pool
        self.blocked = None

    def reply(self, body):
        prompt = body["messages"][0]["content"]
        require(body["model"] == base.MODEL and prompt in self.prompts, "wrong_destination")
        data = json.loads(prompt)
        batch, item = data["batch"], data["item"]
        with self.lock:
            self.seen.append((batch, item))
            self.active += 1
            self.peak = max(self.peak, self.active)
            blocked = batch == self.blocked and item == f"{self.pool}-1"
        try:
            if blocked:
                self.saturated.set()
                require(self.drain.wait(40), "blocked_response_timeout")
            time.sleep(0.025 if len(data["values"]) % 3 == 0 else 0.003)
            answer = f"{batch}/{item}/{sum(data['values'])}"
            return 0, encode_json(
                dict(
                    model=base.MODEL,
                    choices=[dict(message={"content": answer}, finish_reason="stop")],
                )
            )
        finally:
            with self.lock:
                self.active -= 1


@contextmanager
def serve(recorder):
    with ThreadingHTTPServer(("127.0.0.1", 0), recorder.handler()) as server:
        thread = threading.Thread(target=server.serve_forever, args=(0.025,), daemon=True)
        thread.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1/chat/completions"
        finally:
            recorder.drain.set()
            server.shutdown()
            thread.join()


def identities(report):
    return {r["id"]: r["task_id"] for r in report["tasks"]}


def stored_ids(q, name):
    with q._connect() as db:
        require(not db.execute("SELECT 1 FROM batch_tickets").fetchone(), "leaked_ticket")
        return dict(db.execute("SELECT name,task FROM batch_nodes WHERE batch=?", (name,)))


def check_partial(rows, hot, free, jobs):
    require(
        len(rows) == jobs * 2
        and {r["id"] for r in rows} == {f"{p}-{i + 1}" for p in (hot, free) for i in range(jobs)}
        and all(
            (
                r["pool"] == hot
                and r["state"] == "pending"
                and r["attempts"] == 0
                and r.get("blocked_by") == "pool_busy"
            )
            if r["id"].startswith(hot + "-")
            else (r["pool"] == free and r["state"] == "accepted" and r["attempts"] == 1)
            for r in rows
        ),
        "independent_pool_stalled",
    )


def wave(root, q, recorders, index, jobs):
    hot, free = POOLS if index % 2 == 0 else POOLS[::-1]
    first, second = f"a-{index}", f"b-{index}"
    commands = {}
    plans = {}
    for name in (first, second):
        spec = manifest(name, hot, free, jobs, name == first)
        plans[name] = {r["id"]: r for r in spec["tasks"]}
        for row in spec["tasks"]:
            recorders[row["type"]].prompts.add(row["text"])
        path = name + ".json"
        write_new(root / path, spec)
        plan = cli(root, "batch", path)
        require(not plan["registered"] and plan["id"] == name, "preview_registered")
        commands[name] = [
            "batch",
            path,
            "--if-plan",
            plan["plan_sha256"],
            "--execute",
            "--workers",
            "2",
        ]

    held = recorders[hot]
    held.blocked = first
    held.saturated.clear()
    held.drain.clear()

    def queued():
        with q._connect() as db:
            return db.execute(
                "SELECT 1 FROM batch_tickets t JOIN batch_nodes n USING(task) "
                "WHERE n.batch=? AND t.pool=? AND t.expires>?",
                (second, hot, time.time()),
            ).fetchone()

    with host(root, *commands[first], "--wait", "45") as a:
        base.wait_until(held.saturated.is_set, [a], held, "not_saturated")
        partial = cli(root, *commands[second], "--wait", "0", code=1)
        check_partial(partial["tasks"], hot, free, jobs)
        require(
            held.active == 1
            and sum(batch == second for batch, _ in recorders[free].seen) == jobs
            and not any(batch == second for batch, _ in held.seen),
            "progress_not_observed",
        )
        with host(root, *commands[second], "--wait", "45") as b:
            base.wait_until(queued, [a, b], held, "missing_waiter")
            held.drain.set()
            reports = {first: base.result(a), second: base.result(b)}
    require(identities(partial) == identities(reports[second]), "restart_changed")
    before = sum(len(r.seen) for r in recorders.values())
    for name, report in reports.items():
        replay = cli(root, *commands[name], "--wait", "0")
        require(
            report["id"] == replay["id"] == name
            and identities(report) == identities(replay) == stored_ids(q, name)
            and identities(report).keys() == plans[name].keys()
            and len(report["tasks"]) == len(replay["tasks"]) == jobs * 2,
            "replay_changed",
        )
        for entry in report["tasks"] + replay["tasks"]:
            row = plans[name][entry["id"]]
            require(
                entry["pool"] == row["type"]
                and entry["route"] == row["type"] + "-01"
                and entry["artifact_sha256"] == row["expected_sha256"]
                and entry["state"] == "accepted"
                and entry["attempts"] == 1
                and entry["reason"] == "verified",
                "delivery_mismatch",
            )
    require(sum(len(r.seen) for r in recorders.values()) == before, "replay_sent")
    return free


def audit(q, recorder, progressed):
    pool = recorder.pool
    expected = [json.loads(prompt) for prompt in recorder.prompts]
    targets = Counter((d["batch"], d["item"]) for d in expected)
    require(not recorder.failed.is_set() and Counter(recorder.seen) == targets, "http_mismatch")
    require(recorder.peak == 1 and recorder.active == 0, "http_capacity")
    with q._connect() as db:
        rows = db.execute(
            "SELECT n.batch,n.name,j.created_at,a.started_at,a.settled_at FROM batch_nodes n "
            "JOIN jobs j ON j.task_id=n.task JOIN attempts a ON a.task_id=n.task "
            "WHERE a.pool=? AND j.state='accepted' AND a.state='accepted' AND a.reason='verified'",
            (pool,),
        ).fetchall()
        require(Counter((r[0], r[1]) for r in rows) == targets, "record_mismatch")
        held = peak = 0
        for (state,) in db.execute(
            "SELECT e.state FROM events e JOIN attempts a USING(task_id) WHERE a.pool=? "
            "AND e.state IN ('running','accepted') ORDER BY e.seq",
            (pool,),
        ):
            held += 1 if state == "running" else -1
            peak = max(peak, held)
            require(0 <= held <= 1, "reservation_capacity")
    limits = next(p for p in q.pools() if p["pool"] == pool)
    quota = q.quota(pool)
    require(
        held == limits["held"] == quota["available"] == 0
        and peak == limits["max_parallel"] == 1
        and limits["reserved_total"] == limits["max_attempts"] == quota["charged"] == len(rows),
        "budget_mismatch",
    )
    require(all(r[2] <= r[3] <= r[4] for r in rows), "clock_discontinuity")
    waits = sorted((r[3] - r[2]) * 1000 for r in rows)
    return dict(
        requests=len(recorder.seen),
        accepted=len(rows),
        reservations=limits["reserved_total"],
        quota_charged=quota["charged"],
        held_final=held,
        peak_held=peak,
        peak_http=recorder.peak,
        accepted_during_peer_hold=progressed,
        queue_p95_ms=round(waits[math.ceil(0.95 * len(rows)) - 1], 3),
        queue_max_ms=round(waits[-1], 3),
    )


def run(rounds=2, jobs=4):
    if (
        type(rounds) is not int
        or not 2 <= rounds <= 32
        or type(jobs) is not int
        or not 2 <= jobs <= 32
    ):
        raise ValueError("invalid_load")
    budget = str(2 * rounds * jobs)
    recorders = {p: Recorder(p) for p in POOLS}
    with TemporaryDirectory(prefix="mixed-pools-") as folder, ExitStack() as stack:
        root = Path(folder)
        for i, (pool, recorder) in enumerate(recorders.items()):
            endpoint = stack.enter_context(serve(recorder))
            cli(
                root,
                "init",
                *(["--add"] if i else []),
                "--endpoint",
                endpoint,
                "--key-env",
                base.TOKEN_ENV,
                "--model",
                base.MODEL,
                "--pool",
                pool,
                "--prefix",
                pool,
                "--type",
                pool,
                "--max-parallel",
                "1",
                "--max-attempts",
                budget,
                "--timeout",
                "50",
            )
            cli(
                root,
                "set-quota",
                pool,
                "--remaining",
                budget,
                "--reserve",
                "0",
                "--ttl",
                "3600",
                "--source",
                "fixture",
            )
        q = Queue(root / "app" / "jobs.sqlite3")
        start = time.monotonic()
        progressed = Counter()
        for index in range(rounds):
            progressed[wave(root, q, recorders, index, jobs)] += jobs
        elapsed = time.monotonic() - start
        require({r["pool"] for r in q.pools()} == set(POOLS), "unexpected_pool")
        return dict(
            schema="agent-dispatch.mixed-pool-stress/v1",
            cohort="synthetic",
            passed=True,
            rounds=rounds,
            jobs_per_host_per_pool=jobs,
            hosts=2,
            seconds=round(elapsed, 3),
            pools={p: audit(q, r, progressed[p]) for p, r in recorders.items()},
            pending_reused=rounds * jobs,
            completed_reused=4 * rounds * jobs,
            replay_requests=0,
            measured_cost=None,
            model_tokens=None,
        )


def main():
    parser = argparse.ArgumentParser(description="双宿主多轮混合额度池压力测试，使用合成回环服务")
    parser.add_argument("--rounds", type=int, default=2, help="轮数，2 至 32")
    parser.add_argument("--jobs", type=int, default=4, help="每轮每个宿主在每个池的任务数，2 至 32")
    args = parser.parse_args()
    try:
        report = run(args.rounds, args.jobs)
    except base.Failed as exc:
        report = dict(passed=False, error=str(exc))
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        StopIteration,
        sqlite3.Error,
        subprocess.SubprocessError,
    ):
        report = dict(passed=False, error="fixture_error")
    print(json.dumps(report, indent=2))
    return 0 if report["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
