"""Run 20 queue-linked synthetic A/B/C trials. Never call an external model."""

import argparse
import json
import os
import runpy
import subprocess
import sys
import threading
import time
from dataclasses import replace
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from agent_dispatch.acceptance import verify
from agent_dispatch.private_files import encode_json, write_new
from agent_dispatch.queue import Queue, digest
from agent_dispatch.selection import Selection
from agent_dispatch.trials import trial_command
from agent_dispatch.worker import run_job

source = SimpleNamespace(**runpy.run_path(str(Path(__file__).with_name("engineering_stress.py"))))


def extract(brief):
    """A and B get the brief alone, with no access to the expected answer via arguments."""
    data = json.loads(brief)
    body = data["source"]
    return encode_json(
        {
            "key": data["key"],
            "sha256": digest(body),
            "names": source.extract(body),
        }
    ).decode()


def cli_extraction(brief, cwd):
    process = subprocess.run(
        [sys.executable, "-I", "-B", str(Path(__file__).resolve()), "--extract"],
        env={"SystemRoot": os.environ["SystemRoot"]} if sys.platform == "win32" else {},
        input=brief.encode(),
        cwd=cwd,
        capture_output=True,
        timeout=15,
    )
    source.check(process.returncode == 0, "extractor_failed")
    return process.stdout.decode()


def declare(cases):
    return {
        "schema": "agent-dispatch.trial/v1",
        "cohort": "synthetic",
        "main_unit": "tokens",
        "currencies": ["CNY"],
        "pools": {source.POOL: "requests"},
        "cases": [
            {
                "id": c.key,
                "capability": "extract",
                "baseline": c.expected["sha256"],
                "brief_sha256": digest(c.brief),
                "permissions_sha256": digest("source-snapshot-only/loopback/no-tools"),
                "acceptance_sha256": digest(c.contract),
                "arms": [],
            }
            for c in cases
        ],
    }


def dispatch(case, q, registry, fixture):
    policy = Selection(registry, source.POOL, "extract", route=case.route)
    task = policy.submit(
        q, key=case.key, text=case.brief, acceptance=case.contract, retry_on_reject=case.retry
    )
    run_job(q, task, policy.binding_for(q.get_job(task)))
    if case.fault == "lost":
        record = q.inspect(task)
        source.check(
            record["state"] == "uncertain"
            and len(record["attempts"]) == 1
            and fixture.effects[case.key] == 1
            and fixture.calls[case.key] == 1,
            "missing_fence",
        )
        q.resolve(task, record["attempts"][0]["attempt_id"])
    source.audit(case, q.inspect(task, show_artifact=True), fixture)
    # The report must derive acceptance, tries and coverage from the queue itself.
    return {"task_id": task}


def validate(report, cases):
    expected = [case.key for case in cases if case.fault in ("reject", "lost", "no_replay")]
    source.check(
        report["cohort"] == "synthetic"
        and report["completed"] == len(cases) == 20
        and not report["savings_verified"]
        and report["relative_main_reduction"] is None,
        "misleading_evidence",
    )
    source.check(
        report["regressions"] == expected
        and report["decision"] == ("review_regressions" if expected else "non_live_only"),
        "missing_regressions",
    )
    linked = report["queue_evidence"]
    source.check(len(linked) == 20, "missing_link")
    for case, item in zip(cases, linked, strict=True):
        source.check(
            item["case"] == case.key
            and item["criterion_matched"]
            and item["executor_tokens"] is None
            and item["measured_attempts"] == 0
            and item["attempts"] == 1 + int(case.retry)
            and item["state"] == ("failed" if case.key in expected else "accepted"),
            "wrong_evidence",
        )
    for name, arm in report["arms"].items():
        source.check(
            arm["accepted"] == 20 - (len(expected) if name == "C" else 0), "wrong_pass_count"
        )
        for cost, metric in arm["metrics"].items():
            if cost != "elapsed_ms":
                source.check(
                    metric["total"] is None and metric["missing_ratio"] == 1,
                    "unmeasured_cost_reported",
                )


def rehearse(root, *, inject=False):
    inputs = source.workload(1)[:20]
    cases = inputs if inject else [replace(case, fault="none") for case in inputs]
    trial_file = root / "declared.json"
    write_new(trial_file, declare(cases))
    schedule = source.cli(root, "trial", "plan", trial_file.name)
    source.check(schedule["completed"] == 0, "not_empty")
    worker_dir = root / "worker"
    worker_dir.mkdir(mode=0o700)
    q = Queue(root / "queue")
    fixture = source.Fixture(cases, 1)
    fixture.release.set()
    budget = sum(1 + int(case.retry) for case in cases)
    with (
        patch.dict(os.environ, {source.TOKEN_ENV: source.TOKEN}),
        ThreadingHTTPServer(("127.0.0.1", 0), fixture.handler()) as server,
    ):
        registry = source.configure(root, server.server_port, 1, budget)
        thread = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        thread.start()
        try:
            for case, plan in zip(cases, schedule["plan"], strict=True):
                source.check(case.key == plan["id"], "wrong_case")
                for arm in plan["order"]:
                    start = time.perf_counter_ns()
                    if arm == "C":
                        row = dispatch(case, q, registry, fixture)
                    else:
                        output = (
                            extract(case.brief)
                            if arm == "A"
                            else cli_extraction(case.brief, worker_dir)
                        )
                        row = {"accepted": verify(case.contract, output)["passed"], "attempts": 1}
                    elapsed = time.perf_counter_ns() - start
                    row.update(
                        arm=arm,
                        contract_sha256=plan["contract_sha256"],
                        errors=[],
                        takeover=False,
                        repaired=False,
                        effect="simulated" if case.fault == "lost" else "none",
                        within_budget=None,
                        elapsed_ms=round(elapsed / 1_000_000),
                        human_ms=None,
                        costs=[],
                    )
                    # Use the operator's real record path for all 60 writes. Advance only
                    # after validating contract, case identity, order and no overwrite.
                    result_file = root / f"{case.key}-{arm}.json"
                    next_file = root / f"{case.key}-{arm}-batch.json"
                    write_new(result_file, row)
                    trial_command(
                        argparse.Namespace(
                            command="trial",
                            trial_action="record",
                            file=trial_file,
                            arm=result_file,
                            case=case.key,
                            output=next_file,
                        )
                    )
                    trial_file = next_file
        finally:
            server.shutdown()
            thread.join(timeout=2)

    source.check(
        q.pools()[0]["held"] == 0 and q.pools()[0]["reserved_total"] == budget, "budget_mismatch"
    )
    before = q.path.read_bytes()
    report = source.cli(root, "trial", "report", trial_file.name)
    source.check(q.path.read_bytes() == before, "report_mutated_queue")
    validate(report, cases)
    return report, trial_file, q.path


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--inject", action="store_true", help="Inject four faults into C only")
    parser.add_argument(
        "--output", type=Path, help="Save only the redacted trial report to a new file"
    )
    parser.add_argument("--extract", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.extract:
        print(extract(sys.stdin.buffer.read().decode()))
    else:
        with TemporaryDirectory() as tmp:
            report, _, _ = rehearse(Path(tmp), inject=args.inject)
            if args.output:
                write_new(args.output, report)
            print(
                json.dumps(
                    {
                        "cohort": report["cohort"],
                        "decision": report["decision"],
                        "completed": report["completed"],
                        "linked_c": len(report["queue_evidence"]),
                        "savings_verified": report["savings_verified"],
                        "regressions": report["regressions"],
                        "accepted": {k: v["accepted"] for k, v in report["arms"].items()},
                        "attempts": {k: v["attempts"] for k, v in report["arms"].items()},
                    },
                    indent=2,
                )
            )
