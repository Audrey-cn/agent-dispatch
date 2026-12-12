"""Exercise a real CLI and journal against an isolated, synthetic package-manifest service."""

import argparse
import json
import os
import re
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
from agent_dispatch.queue import digest

CREDENTIAL = "demo-credential-for-loopback-only"
POLICY = dict(
    schema="agent-dispatch.optimize/v1",
    effect="read_only",
    allow_external=True,
    solo_tokens=1200,
    context_tokens=8192,
    max_attempts=2,
    max_output_tokens=2048,
    max_wait_ms=30000,
)


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def answer(index):
    return f"2.0.{index}"


def brief(index):
    manifest = dict(name=f"example-module-{index}", version=answer(index), files=["index.js"])
    return "Extract only the version string from this package manifest.\n" + json.dumps(manifest)


def run(*, takeover=False):
    hits = Counter()
    calls = {}
    lock = threading.Lock()
    waiting, release = threading.Event(), threading.Event()

    class Service(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            prompt = data["messages"][0]["content"]
            match = re.search(r"example-module-(\d+)", prompt)
            model = data["model"]
            if not match or model not in ("worker", "lead") or data["max_tokens"] != 256:
                self.send_error(400)
                return
            index = int(match[1])
            with lock:
                hits[index] += 1
                attempt = hits[index]
                calls.setdefault(index, []).append(model)
            if index == 7 and attempt == 1:
                waiting.set()
                if not release.wait(35):
                    self.send_error(503)
                    return
            # Two of five early repair trials work even in the harder takeover fixture.
            repair_fails = takeover and index >= 12
            bad = model == "worker" and index >= 10 and (attempt == 1 or repair_fails)
            content = "rejected-synthetic-value" if bad else answer(index)
            if "rejected-synthetic-value" in prompt:
                self.send_error(400)
                return
            tokens = 56 if index < 6 else 74
            if model == "lead" and attempt == 2:
                tokens = 360  # Direct handoffs consume more in this synthetic cohort.
            reply = encode_json(
                dict(
                    model=model,
                    choices=[
                        dict(finish_reason="stop", message=dict(role="assistant", content=content))
                    ],
                    usage=dict(total_tokens=tokens),
                )
            )
            self.send_response(200)
            self.send_header("Content-Length", str(len(reply)))
            self.end_headers()
            self.wfile.write(reply)

    with TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            return exercise(Path(tmp), server.server_port, hits, waiting, release, takeover, calls)
        finally:
            release.set()
            server.shutdown()
            thread.join()


def exercise(root, port, hits, waiting, release, takeover, calls):
    env = {
        k: os.environ[k]
        for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG")
        if k in os.environ
    }
    env.update(
        AGENT_DISPATCH_CONFIG_DIR=str(root / "config"),
        AGENT_DISPATCH_RESEARCH="off",
        DEMO_KEY=CREDENTIAL,
        HOME=str(root),
        USERPROFILE=str(root),
    )
    started = time.monotonic()

    def cli(*args, text="", codes=(0,)):
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--project", "demo", *args],
            cwd=root,
            env=env,
            input=text.encode(),
            capture_output=True,
            timeout=45,
        )
        require(CREDENTIAL.encode() not in result.stdout + result.stderr, "credential_echo")
        require(result.returncode in codes, f"unexpected_exit_{args[0]}_{result.returncode}")
        return json.loads(result.stderr if result.returncode == 2 else result.stdout)

    cli(
        "init",
        "--endpoint",
        f"http://127.0.0.1:{port}/chat",
        "--type",
        "extract",
        "--prefix",
        "demo",
        "--pool",
        "sample",
        "--key-env",
        "DEMO_KEY",
        "--model",
        "worker",
        *(["--model", "lead"] if takeover else []),
        "--max-attempts",
        "100",
        "--max-parallel",
        "3",
        "--max-tokens",
        "256",
    )

    for name, values in (
        ("normal", POLICY),
        ("cheap", dict(POLICY, solo_tokens=20)),
        ("repair", dict(POLICY, min_first_pass_bps=5000, min_final_bps=9000)),
    ):
        (root / f"{name}.json").write_bytes(encode_json(values))

    def ask(index, *flags, policy="normal", codes=(0,)):
        return cli(
            "ask",
            "--type",
            "extract",
            "--key",
            f"manifest-{index}",
            "--expect-sha256",
            digest(answer(index)),
            *(["--optimize", f"{policy}.json"] if policy else []),
            *(["--retry-on-reject"] if 10 <= index < 20 or index >= 30 else []),
            *flags,
            text=brief(index),
            codes=codes,
        )

    if takeover:
        return exercise_takeover(root, cli, ask, hits, calls, started)

    cold = ask(0)
    require(
        cold["state"] == "retain_main" and cold["reason"] == "insufficient_history" and not hits,
        "cold_dispatch",
    )
    for index in range(1, 6):
        require(ask(index, policy=None)["state"] == "accepted", "seed_failed")
    cheap = ask(8, policy="cheap")
    require(
        cheap["state"] == "retain_main"
        and cheap["reason"] == "no_total_savings"
        and hits.total() == 5,
        "expensive_dispatch",
    )
    first = ask(6, "--preview")
    require(
        first["delegate"] and first["selected"]["stages"] == ["worker"] and hits.total() == 5,
        "unexpected_preview",
    )
    stale = ask(7, "--preview")["plan_sha256"]
    single = ask(6, "--if-plan", first["plan_sha256"])
    require(single["state"] == "accepted" and single["untrusted_artifact"] == answer(6), "delivery")
    require(single["forecast"]["actual_external_tokens"] == 74, "single_forecast")
    require(hits[6] == 1, "duplicate_single")
    changed = ask(7, "--if-plan", stale, codes=(2,))
    require(changed["error"] == "stale_optimized_plan" and not hits[7], "stale_not_blocked")

    # Keep the first claim open long enough for both contenders to hit the same live intent.
    pin = ask(7, "--preview")["plan_sha256"]

    def racer():
        return ask(7, "--if-plan", pin, codes=(0, 1))

    with ThreadPoolExecutor(max_workers=3) as clients:
        owner = clients.submit(racer)
        try:
            require(waiting.wait(15), "no_claim")
            contenders = [clients.submit(racer) for _ in range(2)]
            for job in contenders:
                require(job.result(timeout=15)["state"] == "running", "expected_running")
            require(hits[7] == 1, "duplicate_inflight")
        finally:
            release.set()
        require(owner.result(timeout=20)["state"] == "accepted", "owner_failed")
    require(racer()["untrusted_artifact"] == answer(7) and hits[7] == 1, "duplicate_resume")

    # Independent held-out module. All repair observations are generated by ordinary ask.
    for index in range(10, 15):
        result = ask(index, policy=None)
        require(result["state"] == "accepted" and hits[index] == 2, "repair_seed")
    plan = ask(15, "--preview", policy="repair")
    require(
        plan["delegate"] and plan["selected"]["stages"] == ["worker", "repair"] and not hits[15],
        "repair_preview",
    )
    stages = plan["selected"]["stage_costs"]
    require(stages["worker"]["samples"] == 12 and stages["repair"]["samples"] == 5, "mixed_history")
    fixed = ask(15, "--if-plan", plan["plan_sha256"], policy="repair")
    require(
        fixed["state"] == "accepted" and fixed["untrusted_artifact"] == answer(15), "repair_failed"
    )
    require(fixed["forecast"]["repairs"] == 1 and hits[15] == 2, "repair_missing")
    stats = cli("forecast")
    ledger = cli("tokens", "--json")
    (pool,) = cli("pools")["pools"]
    require(pool["held"] == 0 and pool["reserved_total"] == hits.total(), "unreleased")
    require(stats["plans"] == 3 and stats["actual_external_tokens"] == 4 * 74, "forecast_coverage")
    require(
        stats["accepted"] == 3
        and stats["attempts"] == 4
        and stats["repairs"] == stats["failed_attempts"] == 1,
        "forecast_counts",
    )
    require(
        stats["measured_tokens"] is None and stats["savings_verified"] is False, "unknown_host_cost"
    )
    require(hits.total() == ledger["attempts"] == 19, "unexpected_requests")
    require(ledger["total_tokens"] == 5 * 56 + 14 * 74, "unexpected_meter")
    require(ledger["by_stage"]["repair"]["attempts"] == 6, "repair_count")
    require(ledger["by_outcome"]["failed"]["attempts"] == 6, "failures_lost")
    return {
        "synthetic": True,
        "hosts": 3,
        "loopback_requests": hits.total(),
        "seed_requests": 15,
        "optimized_requests": 4,
        "retained": 2,
        "same_key_requests": hits[7],
        "held": pool["held"],
        "accepted_plans": stats["accepted"],
        "failed_attempts": stats["failed_attempts"],
        "repairs": stats["repairs"],
        "optimized_tokens": stats["actual_external_tokens"],
        "all_tokens": ledger["total_tokens"],
        "elapsed_ms": round((time.monotonic() - started) * 1000),
    }


def exercise_takeover(root, cli, ask, hits, calls, started):
    worker, lead = "demo-01", "demo-02"
    policy = dict(POLICY, lead_route=lead, max_attempts=3, min_first_pass_bps=2000)
    (root / "takeover.json").write_bytes(encode_json(policy))

    for route, start in ((worker, 1), (lead, 20)):
        for index in range(start, start + 5):
            row = ask(index, "--route", route, policy=None)
            require(row["state"] == "accepted" and hits[index] == 1, "solo_seed")
    for index in range(10, 15):
        row = ask(index, "--route", worker, policy=None, codes=(0,) if index < 12 else (1,))
        expected = "accepted" if index < 12 else "failed"
        require(row["state"] == expected and calls[index] == ["worker"] * 2, "repair_seed")

    def seed(start, stages):
        manifest = dict(
            schema="agent-dispatch.cascade/v1",
            id=f"seed-{start}",
            replayable=True,
            stages={s: dict(type="extract", route=lead if s == "lead" else worker) for s in stages},
            parts=[
                dict(id=f"module-{n}", text=brief(n), expected_sha256=digest(answer(n)))
                for n in range(start, start + 5)
            ],
            budget=dict(max_attempts=5 * len(stages), max_output_tokens=5 * len(stages) * 256),
        )
        filename = f"seed-{start}.json"
        (root / filename).write_bytes(encode_json(manifest))
        preview = cli("cascade", filename)
        report = cli(
            "cascade", filename, "--if-plan", preview["plan_sha256"], "--execute", "--compact"
        )
        require(
            report["state"] == "accepted" and report["cost"]["attempts"] == 5 * len(stages),
            "takeover_seed",
        )

    def verify(index, plan, expected):
        require(plan["selected"]["stages"] == expected and not hits[index], "unexpected_plan")
        row = ask(index, "--if-plan", plan["plan_sha256"], policy="takeover")
        require(
            row["state"] == "accepted" and row["untrusted_artifact"] == answer(index),
            "takeover_delivery",
        )
        require(calls[index] == ["worker"] * (len(expected) - 1) + ["lead"], "takeover_sequence")

    direct = ["worker", "lead"]
    triple = ["worker", "repair", "lead"]
    seed(30, direct)
    plan = ask(35, "--preview", policy="takeover")
    require(
        any(
            x.get("stages") == triple
            and x.get("stage") == "lead"
            and x["reason"] == "insufficient_history"
            for x in plan["excluded"]
        ),
        "direct_used_for_repaired",
    )
    verify(35, plan, direct)

    seed(40, triple)
    plan = ask(45, "--preview", policy="takeover")
    direct_cost = next(x for x in plan["candidates"] if x["stages"] == direct)
    stages = plan["selected"]["stage_costs"]
    require(
        direct_cost["stage_costs"]["lead"]["samples"] == 6 and stages["lead"]["samples"] == 5,
        "mixed_takeovers",
    )
    require(
        stages["worker"]["samples"] == 21 and stages["repair"]["samples"] == 10,
        "mixed_first_or_repair",
    )
    require(
        plan["selected"]["estimated_total_tokens"] < direct_cost["estimated_total_tokens"],
        "no_savings",
    )
    verify(45, plan, triple)

    stats = cli("forecast")
    ledger = cli("tokens", "--json")
    (pool,) = cli("pools")["pools"]
    require(
        hits.total() == pool["reserved_total"] == ledger["attempts"] == 50 and pool["held"] == 0,
        "takeover_reserve",
    )
    require(
        ledger["total_tokens"] == 5 * 56 + 6 * 360 + 39 * 74
        and ledger["by_outcome"]["failed"]["attempts"] == 26
        and ledger["by_stage"]["takeover"]["attempts"] == 12
        and ledger["by_stage"]["repair"]["attempts"] == 11,
        "takeover_meter",
    )
    require(
        stats["plans"] == stats["accepted"] == stats["takeovers"] == 2 and stats["attempts"] == 5,
        "takeover_coverage",
    )
    require(
        stats["repairs"] == 1
        and stats["failed_attempts"] == 3
        and stats["actual_external_tokens"] == 360 + 4 * 74,
        "takeover_cost",
    )
    return dict(
        synthetic=True,
        loopback_requests=hits.total(),
        seed_requests=45,
        optimized_requests=stats["attempts"],
        direct_samples=direct_cost["stage_costs"]["lead"]["samples"],
        after_repair_samples=stages["lead"]["samples"],
        held=pool["held"],
        accepted_plans=stats["accepted"],
        failed_attempts=stats["failed_attempts"],
        repairs=stats["repairs"],
        takeovers=stats["takeovers"],
        optimized_tokens=stats["actual_external_tokens"],
        all_tokens=ledger["total_tokens"],
        elapsed_ms=round((time.monotonic() - started) * 1000),
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--takeover",
        action="store_true",
        help="Compare direct and post-repair handoffs in a fresh project",
    )
    print(json.dumps(run(takeover=parser.parse_args().takeover), indent=2))
