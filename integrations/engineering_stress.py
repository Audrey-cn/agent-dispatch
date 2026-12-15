"""Check queue invariants under contention using source snapshots and a loopback extractor."""

import argparse
import ast
import asyncio
import io
import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import tokenize
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from statistics import median
from tempfile import TemporaryDirectory
from unittest.mock import patch

from agent_dispatch.acceptance import SCHEMA, compile_contract
from agent_dispatch.preflight import MAX_BRIEF_BYTES
from agent_dispatch.private_files import encode_json, read_regular, write_new
from agent_dispatch.queue import Queue, digest
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection
from agent_dispatch.waiting import wait_for_changes
from agent_dispatch.worker import run_job

# The workload never follows user-provided paths or imports the files under test.
SOURCE = Path(__file__).resolve().parents[1] / "src" / "agent_dispatch"
MODULES = """
acceptance agent_commands background backup balance bridge cli cli_events
comparison discovery evidence feedback free_models http_api inheritance inventory
ledger local_tools model_info onboarding operations packs preflight private_files
process project queue quota registry routing selection worker
""".split()
POOL = "fixture-pool"
TOKEN_ENV = "STRESS_FIXTURE_KEY"
TOKEN = "local-stress-only"
ROUTES = ("fixture-a", "fixture-b")
FAULTS = {5: "repair", 8: "reject", 11: "lost", 13: "no_replay"}


def check(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def public_names(source):
    """Independent reference for module-level, non-underscore functions and classes."""
    kinds = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
    return [
        node.name
        for node in ast.parse(source).body
        if isinstance(node, kinds) and not node.name.startswith("_")
    ]


def extract(source):
    """Loopback worker. Inspect tokens, skipping strings, comments and nested definitions."""
    tokens = tokenize.generate_tokens(io.StringIO(source).readline)
    names = []
    for token in tokens:
        if token.type != tokenize.NAME or token.start[1] != 0:
            continue
        if token.string == "async":
            token = next(tokens)
        if token.string in ("def", "class"):
            name = next(tokens).string
            if not name.startswith("_"):
                names.append(name)
    return names


@dataclass(frozen=True)
class Case:
    key: str
    route: str
    fault: str
    brief: str
    contract: str

    @property
    def retry(self):
        return self.fault in {"repair", "reject"}

    @property
    def expected(self):
        return json.loads(self.contract)["checks"][0]["equals"]


def workload(rounds):
    cases = []
    for index, name in enumerate(MODULES):
        source = read_regular(SOURCE / (name + ".py"), MAX_BRIEF_BYTES, "bad_source").decode()
        names = public_names(source)
        for cycle in range(rounds):
            key = f"r{cycle + 1}-{name}"
            fault = FAULTS.get((index + cycle) % 16, "none")
            brief = encode_json({"key": key, "source": source}).decode()
            check(len(brief.encode()) <= MAX_BRIEF_BYTES, "oversized_workload")
            expected = {"key": key, "sha256": digest(source), "names": names}
            contract = compile_contract(
                encode_json({"schema": SCHEMA, "checks": [{"path": [], "equals": expected}]})
            )
            cases.append(Case(key, ROUTES[(index + cycle) % 2], fault, brief, contract))
    return sorted(cases, key=lambda case: int(case.key.split("-")[0][1:]))


class Fixture:
    def __init__(self, cases, capacity):
        self.cases = {case.key: case for case in cases}
        self.calls = Counter()
        self.effects = Counter()
        self.lock = threading.Lock()
        self.full = threading.Event()
        self.release = threading.Event()
        self.active = self.peak = 0
        self.capacity = capacity

    def reply(self, request):
        prompt = request["messages"][0]["content"]
        data, end = json.JSONDecoder().raw_decode(prompt)
        key = data["key"]
        case = self.cases[key]
        check(case.route == request["model"] and prompt[:end] == case.brief, "crossed_input")
        with self.lock:
            self.calls[key] += 1
            attempt = self.calls[key]
            self.active += 1
            self.peak = max(self.peak, self.active)
            if self.active == self.capacity:
                self.full.set()
        try:
            # Hold the first wave until a fresh host sees the saturated pool.
            check(self.release.wait(30), "first_wave_stalled")
            time.sleep(0.012)
            if attempt == 1:
                check(not prompt[end:], "unexpected_feedback")
            else:
                check(
                    case.retry
                    and attempt == 2
                    and prompt[end:].startswith("\n\nCorrection: check 1 failed (value_mismatch).")
                    and "equals" not in prompt[end:],
                    "bad_retry",
                )
            if case.fault == "lost":
                # Record a unique synthetic side effect, then drop the response.
                with self.lock:
                    self.effects[key] += 1
                return None
            names = extract(data["source"])
            if case.fault in ("reject", "no_replay") or (case.fault == "repair" and attempt == 1):
                names.append("injected_error")
            answer = {"key": key, "sha256": digest(data["source"]), "names": names}
            return encode_json(
                {
                    "model": case.route,
                    "choices": [
                        {"message": {"content": json.dumps(answer)}, "finish_reason": "stop"}
                    ],
                }
            )
        finally:
            with self.lock:
                self.active -= 1

    def handler(self):
        class Service(BaseHTTPRequestHandler):
            def log_message(handler, *args):
                pass

            def do_POST(handler):
                if (
                    handler.headers.get("Authorization") != "Bearer " + TOKEN
                    or handler.path != "/v1/chat/completions"
                ):
                    handler.send_error(403)
                    return
                size = int(handler.headers["Content-Length"])
                if not 0 < size <= 8 * MAX_BRIEF_BYTES:
                    handler.send_error(400)
                    return
                body = self.reply(json.loads(handler.rfile.read(size)))
                if body is None:
                    handler.close_connection = True
                    return
                handler.send_response(200)
                handler.send_header("Content-Type", "application/json")
                handler.send_header("Content-Length", str(len(body)))
                handler.end_headers()
                handler.wfile.write(body)

        return Service


def configure(root, port, capacity, budget):
    paths, routes = [], []
    for name in ROUTES:
        path = root / (name + ".json")
        paths.append(path)
        write_new(
            path,
            dict(
                version=1,
                route=name,
                kind="api",
                pool=POOL,
                max_parallel=capacity,
                max_attempts=budget,
                timeout=45,
                model=name,
                key_env=TOKEN_ENV,
                max_tokens=4096,
                endpoint=f"http://127.0.0.1:{port}/v1/chat/completions",
            ),
        )
        routes.append(
            dict(
                id=name,
                kind="api",
                pool=POOL,
                enabled=True,
                priority=1,
                capabilities=["extract"],
            )
        )
    profile, registry = root / "profile.json", root / "registry.json"
    write_new(profile, dict(version=1, routes=routes))
    register(profile, paths, registry)
    return load_registry(registry)


def cli(root, *args):
    env = {TOKEN_ENV: TOKEN}
    if sys.platform == "win32":
        env["SystemRoot"] = os.environ["SystemRoot"]
        env["USERPROFILE"] = str(root)
    p = subprocess.run(
        [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--db", "queue", *args],
        cwd=root,
        env=env,
        stdin=subprocess.DEVNULL,
        capture_output=True,
        timeout=25,
    )
    if p.returncode:
        # Distinguish an operator-facing error from a runtime failure without
        # printing task contents, a traceback or any machine-local path.
        reason = "unknown"
        try:
            error = json.loads(p.stderr)
        except ValueError:
            error = {}
        if isinstance(error, dict) and re.fullmatch("[a-z_]{1,64}", str(error.get("error", ""))):
            reason = error["error"]
        else:
            match = re.search(rb"^([A-Za-z]+Error): ", p.stderr, re.M)
            if match:
                reason = match[1].decode()
        raise RuntimeError(f"host_{args[0]}_exit_{p.returncode}_{reason}")
    return json.loads(p.stdout)


def distribution(ns):
    durations = sorted(ns)
    return {
        f"p{p}_ms": round(durations[math.ceil(p * len(durations) / 100) - 1] / 1e6, 3)
        for p in (50, 95, 99, 100)
    }


def audit(case, snapshot, fixture):
    attempts = snapshot["attempts"]
    expected = {
        "none": ["verified"],
        "repair": ["check_failed", "verified"],
        "reject": ["check_failed", "check_failed"],
        "no_replay": ["check_failed"],
        "lost": ["network_error"],
    }[case.fault]
    reasons = [row["reason"] for row in attempts]
    if reasons != expected or fixture.calls[case.key] != len(expected):
        allowed = {
            "verified",
            "check_failed",
            "network_error",
            "auth_error",
            "rate_limited",
            "invalid_response",
            "truncated",
            "timeout",
            "execution_error",
            "model_mismatch",
            "missing_artifact",
            "http_error",
        }
        observed = ",".join(reason if reason in allowed else "other" for reason in reasons)
        state = snapshot["state"]
        if state not in (
            "failed",
            "pending",
            "running",
            "uncertain",
            "accepted",
            "cancelled",
            "review",
        ):
            state = "other"
        raise RuntimeError(
            f"unexpected_attempts/{case.fault}/{state}/{fixture.calls[case.key]}/{observed}"
        )
    check(fixture.effects[case.key] == int(case.fault == "lost"), "duplicate_or_missing_effect")
    check(
        snapshot["brief_sha256"] == digest(case.brief)
        and snapshot["route"] == case.route
        and snapshot["pool"] == POOL,
        "crossed_route",
    )
    passed = expected[-1] == "verified"
    check(snapshot["state"] == ("accepted" if passed else "failed"), "wrong_verdict")
    if passed:
        check(
            json.loads(snapshot["artifact"]) == case.expected
            and digest(snapshot["artifact"]) == snapshot["artifact_sha256"],
            "crossed_output",
        )
    else:
        check(snapshot["artifact"] is None and snapshot["artifact_sha256"] is None, "leaked_reject")
    return {
        "case": case.key,
        "source_sha256": case.expected["sha256"],
        "route": case.route,
        "fault": case.fault,
        "state": snapshot["state"],
        "reasons": reasons,
        "artifact_sha256": snapshot["artifact_sha256"],
    }


def run_with_contention(q, task_id, binding, case, started):
    """Resume only a reserved replay permission, never an ambiguous external effect."""
    busy = deferred = 0
    while True:
        try:
            run_job(q, task_id, binding)
        except ValueError as exc:
            if str(exc) != "pool_busy":
                raise
            busy += 1
        else:
            if not case.retry:
                return busy, deferred
            # A competing worker can claim the slot between a rejected answer
            # and the automatic retry. run_job returns the original pending job.
            snapshot = q.inspect(task_id, with_gate=True)
            if snapshot["state"] != "pending":
                return busy, deferred
            check(
                not deferred
                and snapshot["retry_on_reject"]
                and snapshot["events"][-1]["reason"] == "retry_scheduled"
                and len(snapshot["attempts"]) == 1
                and snapshot["attempts"][0]["reason"] == "check_failed"
                and snapshot.get("blocked_by") in (None, "pool_busy"),
                "unexpected_pending_retry",
            )
            deferred += 1
        check(time.perf_counter_ns() - started < 120 * 10**9, "admission_timeout")
        time.sleep(min((busy + deferred) * 0.005, 0.08))


def exercise(root, fixture, port, cases, workers, *, admission=False):
    capacity = fixture.capacity
    budget = len(cases) + sum(case.retry for case in cases)
    registry = configure(root, port, capacity, budget)
    q = Queue(root / "queue")
    policies = {route: Selection(registry, POOL, "extract", route=route) for route in ROUTES}

    def submit(case):
        started = time.perf_counter_ns()
        task = policies[case.route].submit(
            q,
            key=case.key,
            text=case.brief,
            acceptance=case.contract,
            retry_on_reject=case.retry,
        )
        return task, time.perf_counter_ns() - started

    begin = time.perf_counter_ns()
    with ThreadPoolExecutor(workers) as executor:
        submissions = list(executor.map(submit, [c for c in cases for _ in range(2)]))
        jobs = {}
        for case, (first, _), (duplicate, _) in zip(
            cases, submissions[::2], submissions[1::2], strict=True
        ):
            check(first == duplicate, "duplicate_job")
            jobs[case.key] = first
        check(len(set(jobs.values())) == len(cases), "task_collision")
        # This control must stay pending after the exact non-refundable budget is gone.
        overflow = policies[ROUTES[0]].submit(q, key="overflow", text="do not run")
        q = Queue(root / "queue")
        started = time.perf_counter_ns()
        task = jobs[cases[0].key]
        claim = cli(root, "start", task, "--registry", "registry.json")
        check(claim["state"] == "running" and claim["attempts"] == 1, "missing_claim")
        check(submit(cases[0])[0] == task, "restart_duplicate")
        try:
            policies[ROUTES[0]].submit(q, key=cases[0].key, text="changed")
        except ValueError as exc:
            check(str(exc) == "key_conflict", "unexpected_key_error")
        else:
            raise RuntimeError("conflicting_key_accepted")

        def dispatch_and_reconcile(case):
            task_id = jobs[case.key]
            binding = policies[case.route].binding_for(q.get_job(task_id))
            contention = run_with_contention(q, task_id, binding, case, started)
            if case.fault == "lost":
                snapshot = q.inspect(task_id)
                check(
                    snapshot["state"] == "uncertain"
                    and len(snapshot["attempts"]) == 1
                    and q.pools()[0]["held"] >= 1,
                    "missing_fence",
                )
                check(
                    fixture.effects[case.key] == 1 and fixture.calls[case.key] == 1,
                    "effect_mismatch",
                )
                try:
                    run_job(q, task_id, binding)
                except ValueError as exc:
                    check(str(exc) == "not_pending", "unexpected_fence")
                else:
                    raise RuntimeError("uncertain_replayed")
                q.resolve(task_id, snapshot["attempts"][0]["attempt_id"])
            return contention

        # This single-host experiment never changes the submitter concurrency or
        # substitutes for the shared queue's authoritative reservation checks.
        gate = threading.BoundedSemaphore(capacity) if admission else nullcontext()

        def execute(case):
            with gate:
                return dispatch_and_reconcile(case)

        warmup = [executor.submit(execute, case) for case in cases[1:capacity]]
        try:
            check(fixture.full.wait(15), "insufficient_overlap")
            check(q.pools()[0]["held"] == capacity, "unexpected_holds")
            blocked = jobs[cases[capacity].key]
            try:
                run_job(q, blocked, registry.resolve(cases[capacity].route))
            except ValueError as exc:
                check(str(exc) == "pool_busy" and not q.inspect(blocked)["attempts"], "wrong_gate")
            else:
                raise RuntimeError("overbooked")
        finally:
            fixture.release.set()
        waiting = [executor.submit(execute, case) for case in cases[capacity:]]
        reopened = cli(root, "wait", task + "@" + str(claim["revision"]), "--timeout", "15")
        check(
            len(reopened["changed"]) == 1
            and reopened["changed"][0]["task_id"] == task
            and reopened["changed"][0]["state"] == "accepted",
            "host_restart_failed",
        )
        results = [f.result() for f in warmup + waiting]
        busy = 1 + sum(b for b, _ in results)
        resumed = sum(r for _, r in results)
        completed = time.perf_counter_ns()

    # Read all terminal states again from a new connection, including original event cursors.
    back = Queue(root / "queue")
    changed = {}
    for i in range(0, len(cases), 32):
        cursors = {jobs[c.key]: 1 for c in cases[i : i + 32]}
        batch = asyncio.run(wait_for_changes(back, cursors, 0))
        check(len(batch["changed"]) == len(cursors), "incomplete_wait")
        changed.update({item["task_id"]: item for item in batch["changed"]})
    intervals, rows, service_ns, completion_ms = [], [], [], []
    for case in cases:
        task_id = jobs[case.key]
        record = back.inspect(task_id, show_artifact=True)
        row = audit(case, record, fixture)
        check(
            changed[task_id]["state"] == row["state"]
            and changed[task_id]["attempts"] == len(row["reasons"]),
            "stale_receipt",
        )
        rows.append(row)
        events = record["events"]
        elapsed_ms = round((events[-1]["at"] - events[0]["at"]) * 1000, 3)
        row["elapsed_ms"] = elapsed_ms
        completion_ms.append(elapsed_ms)
        for attempt in record["attempts"]:
            intervals.extend(((attempt["started_at"], 1), (attempt["settled_at"], -1)))
            service_ns.append(attempt["elapsed_ns"])
    held = peak = 0
    for _, delta in sorted(intervals):
        held += delta
        peak = max(held, peak)
    check(peak == capacity == fixture.peak and held == 0, "capacity_violation")
    summary = back.pools()[0]
    check(
        budget == summary["reserved_total"] == sum(fixture.calls.values()) == len(service_ns)
        and summary["held"] == 0,
        "budget_mismatch",
    )
    try:
        run_job(back, overflow, registry.resolve(ROUTES[0]))
    except ValueError as exc:
        check(
            str(exc) == "pool_exhausted" and not back.inspect(overflow)["attempts"], "wrong_budget"
        )
    else:
        raise RuntimeError("overflow_ran")
    back.cancel(overflow)
    check(submit(cases[-1])[0] == jobs[cases[-1].key], "post_budget_duplicate")
    elapsed = (time.perf_counter_ns() - begin) / 1e9
    accepted = sum(r["state"] == "accepted" for r in rows)
    return {
        "schema": "agent-dispatch.stress/v1",
        "passed": True,
        "fixture": "loopback",
        "cohort": "synthetic",
        "measured_cost": None,
        "model_tokens": None,
        "workers": workers,
        "pool_capacity": capacity,
        "peak_held": peak,
        "peak_http_work": fixture.peak,
        "held_final": summary["held"],
        "modules": len(MODULES),
        "rounds": len(rows) // len(MODULES),
        "source_set_sha256": digest(json.dumps(sorted({r["source_sha256"] for r in rows}))),
        "intents": len(rows),
        "concurrent_submissions": len(submissions),
        "deduplicated": len(submissions) - len(rows),
        "faults": dict(Counter(r["fault"] for r in rows)),
        "host_restart_verified": True,
        "pool_busy_denials": busy,
        "deferred_retry_resumptions": resumed,
        "overflow_denied": True,
        "reservations": budget,
        "requests": sum(fixture.calls.values()),
        "retries": budget - len(rows),
        "reconciled": sum(fixture.effects.values()),
        "first_pass": sum(r["reasons"] == ["verified"] for r in rows),
        "accepted": accepted,
        "unsuccessful": len(rows) - accepted,
        "wall_seconds": round(elapsed, 4),
        "submit_seconds": round((started - begin) / 1e9, 4),
        "execution_seconds": round((completed - started) / 1e9, 4),
        "intents_per_second": round(len(rows) / elapsed, 2),
        "accepted_per_second": round(accepted / elapsed, 2),
        "submit_latency": distribution(ns for _, ns in submissions),
        "attempt_latency": distribution(service_ns),
        "submission_to_terminal": distribution(x * 1e6 for x in completion_ms),
        "queue_bytes": back.path.stat().st_size,
        "rows": rows,
    }


def run(rounds=4, workers=16, capacity=4, *, admission=False):
    if not (1 <= rounds <= 12 and 1 <= capacity <= 8 and capacity < workers <= 32):
        raise ValueError("invalid_load")
    cases = workload(rounds)
    fixture = Fixture(cases, capacity)
    with (
        TemporaryDirectory() as tmp,
        patch.dict(os.environ, {TOKEN_ENV: TOKEN}),
        ThreadingHTTPServer(("127.0.0.1", 0), fixture.handler()) as server,
    ):
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            return exercise(
                Path(tmp), fixture, server.server_port, cases, workers, admission=admission
            )
        finally:
            fixture.release.set()
            server.shutdown()
            thread.join(timeout=2)


def compare(experiment=run):
    """Rotate order to expose contention without changing inputs, budget or the shared cap."""
    samples = []
    for order in ((6, 16, 32), (16, 32, 6), (32, 6, 16)):
        for workers in order:
            run_result = experiment(rounds=4, workers=workers, capacity=4)
            check(run_result["passed"], "incomplete_run")
            samples.append({k: v for k, v in run_result.items() if k != "rows"})
    check(len({r["source_set_sha256"] for r in samples}) == 1, "workload_changed")
    groups = []
    for workers in (6, 16, 32):
        trials = [r for r in samples if r["workers"] == workers]
        groups.append(
            {
                "workers": workers,
                "runs": len(trials),
                "intents_per_second": median(r["intents_per_second"] for r in trials),
                "accepted_per_second": median(r["accepted_per_second"] for r in trials),
                "submit_p95_ms": median(r["submit_latency"]["p95_ms"] for r in trials),
                "pool_busy_denials": median(r["pool_busy_denials"] for r in trials),
            }
        )
    return {
        "schema": "agent-dispatch.stress-comparison/v1",
        "passed": True,
        "fixture": "loopback",
        "cohort": "synthetic",
        "medians": groups,
        "samples": samples,
    }


def compare_admission(experiment=run):
    """Pair identical loads, alternating which admission policy runs first."""
    samples = []
    for enabled in (False, True, True, False, False, True, True, False):
        result = experiment(rounds=4, workers=32, capacity=4, admission=enabled)
        check(result["passed"], "incomplete_run")
        sample = {k: v for k, v in result.items() if k != "rows"}
        sample["admission"] = enabled
        samples.append(sample)
    hashes = {sample["source_set_sha256"] for sample in samples}
    check(len(hashes) == 1, "workload_changed")
    medians = []
    for enabled in (False, True):
        group = [s for s in samples if s["admission"] == enabled]
        medians.append(
            {
                "admission": enabled,
                "runs": len(group),
                **{
                    name: median(s[name] for s in group)
                    for name in (
                        "accepted_per_second",
                        "execution_seconds",
                        "pool_busy_denials",
                        "wall_seconds",
                        "deferred_retry_resumptions",
                    )
                },
                "terminal_p95_ms": median(s["submission_to_terminal"]["p95_ms"] for s in group),
                "submit_p95_ms": median(s["submit_latency"]["p95_ms"] for s in group),
            }
        )
    return {
        "schema": "agent-dispatch.admission-comparison/v1",
        "passed": True,
        "fixture": "loopback",
        "cohort": "synthetic",
        "source_set_sha256": hashes.pop(),
        "medians": medians,
        "samples": samples,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--rounds", type=int, help="Source repetitions (default 4, 1 to 12)")
    parser.add_argument("--workers", type=int, help="Submitter threads (default 16, max 32)")
    parser.add_argument("--capacity", type=int, help="Shared pool slots (default 4, max 8)")
    comparison = parser.add_mutually_exclusive_group()
    comparison.add_argument("--compare", action="store_true", help="Repeat nine matched load runs")
    comparison.add_argument(
        "--compare-admission",
        action="store_true",
        help="Compare host admission at fixed submission concurrency over eight runs",
    )
    parser.add_argument(
        "--output", type=Path, help="New private JSON file with per-intent or per-run evidence"
    )
    args = parser.parse_args()
    options = {
        k: v
        for k, v in vars(args).items()
        if k in {"rounds", "workers", "capacity"} and v is not None
    }
    if (args.compare or args.compare_admission) and options:
        parser.error("comparisons require a fixed load; omit --rounds, --workers and --capacity")
    try:
        if args.compare_admission:
            result = compare_admission()
        else:
            result = compare() if args.compare else run(**options)
        if args.output:
            write_new(args.output, result)
    except (ValueError, RuntimeError) as error:
        print(json.dumps({"passed": False, "error": str(error)}))
        sys.exit(1)
    print(json.dumps({k: v for k, v in result.items() if k not in {"rows", "samples"}}, indent=2))
