"""Offline, synthetic A/B/C trial exercising the installed CLI against IPv4 loopback only."""

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from agent_dispatch.private_files import encode_json

FAKE_KEY = "synthetic-loopback-only"


def require(condition, issue):
    if not condition:
        raise RuntimeError(issue)


def exercise(root, port, pending, hits):
    env = {
        k: os.environ[k]
        for k in ("PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "LANG")
        if k in os.environ
    }
    env.update(
        HOME=str(root),
        USERPROFILE=str(root),
        AGENT_DISPATCH_CONFIG_DIR=str(root / "config"),
        AGENT_DISPATCH_RESEARCH="off",
        DEMO_KEY=FAKE_KEY,
    )

    def cli(*args, queue="c", text="", code=0):
        cmd = [
            sys.executable,
            "-I",
            "-B",
            "-m",
            "agent_dispatch",
            "--project",
            "demo",
            "--db",
            f"{queue}.db",
            *args,
        ]
        p = subprocess.run(
            cmd, cwd=root, env=env, input=text.encode(), capture_output=True, timeout=30
        )
        require(p.returncode == code, f"unexpected_{args[0]}_exit_{p.returncode}")
        require(FAKE_KEY.encode() not in p.stdout + p.stderr, "credential_echo")
        if args[0] == "savings":
            for marker in (b"synthetic-ticket", b"fixture-case", b"closed", str(root).encode()):
                require(marker not in p.stdout + p.stderr, "private_data")
        return json.loads(p.stdout)

    cli(
        "init",
        "--type",
        "extract",
        "--endpoint",
        f"http://127.0.0.1:{port}/chat",
        "--model",
        "worker",
        "--model",
        "lead",
        "--key-env",
        "DEMO_KEY",
        "--prefix",
        "fixture",
        "--pool",
        "sample",
        "--max-tokens",
        "256",
        "--max-attempts",
        "50",
    )
    policy = dict(
        schema="agent-dispatch.optimize/v1",
        effect="read_only",
        allow_external=True,
        solo_tokens=1200,
        context_tokens=8192,
        max_attempts=2,
        max_output_tokens=2048,
        max_wait_ms=30000,
    )
    (root / "policy.json").write_bytes(encode_json(policy))

    def submit(queue, key, n, model, tokens, *, automatic=False, bad=False, fix=False):
        prompt = (
            f'Return JSON with key "closed". Count closed tickets in synthetic-ticket-{n}: '
            + ",".join(["closed"] * n + ["open"])
        )
        check = dict(
            schema="agent-dispatch.acceptance/v1", checks=[dict(path=[], equals={"closed": n})]
        )
        (root / "check.json").write_bytes(encode_json(check))
        body = json.dumps({"closed": str(n) if bad else n})
        if fix:
            body = body[:-1] + ",}"
        pending.append((model, prompt, body, tokens))
        flags = (
            ["--optimize", "policy.json"]
            if automatic
            else ["--route", "fixture-01" if model == "worker" else "fixture-02"]
        )
        row = cli(
            "ask",
            "--type",
            "extract",
            "--key",
            key,
            "--acceptance",
            "check.json",
            *flags,
            *(["--repair-json"] if fix else []),
            queue=queue,
            text=prompt,
            code=int(bad),
        )
        require(
            not pending and row["state"] == ("failed" if bad else "accepted"), "unexpected_state"
        )

    for n in range(1, 6):
        submit("c", f"seed-{n}", n, "worker", 60)
    rows = []
    for n in range(6, 9):
        key = f"fixture-case-{n}"
        submit("a", key, n, "lead", 200)
        submit("b", key, n, "worker", 60, fix=n == 6)
        submit("c", key, n, "worker", 60, automatic=True, bad=n == 8)
        rows.append(
            dict(
                id=key,
                A=dict(queue="a", key=key, host="script"),
                B=dict(queue="b", key=key, host="script"),
                C=dict(key=key, host="script"),
            )
        )
    # Explicit, independent host jobs. One has no provider meter at all.
    for n in (0, 1):
        key = f"review-{n}"
        submit("c", key, n + 9, "lead", 40 if n == 0 else None)
        rows[n]["C"]["host"] = dict(coordination=[], acceptance=[dict(key=key)])

    def compare(*cases):
        (root / "cohort.json").write_bytes(
            encode_json(dict(schema="agent-dispatch.delivery/v1", cases=cases))
        )
        return cli(
            "savings",
            "--manifest",
            "cohort.json",
            "--queue",
            "a=a.db",
            "--queue",
            "b=b.db",
            "--json",
        )["comparison"]

    before = {k: (root / f"{k}.db").read_bytes() for k in "abc"}
    good = compare(rows[0])
    pair = good["C_vs_A"]
    require(
        pair["comparable"]
        and pair["total_tokens_delta"] == -100
        and pair["main_model_tokens_delta"] == -160,
        "bad_model_split",
    )
    require(
        good["C_vs_B"]["total_tokens_delta"] == 40
        and good["B"]["json_repairs"] == 1
        and not good["B"]["first_pass"],
        "repair_miscounted",
    )
    absent = compare(rows[0], rows[1])
    require(
        absent["C"]["total_tokens"] is None and absent["C_vs_A"]["reduction_ratio"] is None,
        "missing_as_zero",
    )
    failed = compare(rows[0], rows[2])
    require(
        failed["C"]["accepted"] == 1
        and failed["C"]["failed_tokens"] == 60
        and not failed["C_vs_A"]["comparable"]
        and failed["C_vs_A"]["main_model_tokens_delta"] is None,
        "quality_ignored",
    )
    daily = cli("savings", "--json")
    require(
        daily["tasks"] == 10
        and daily["failed"] == 1
        and daily["usage"]["known_tokens"] == 520
        and daily["usage"]["total_tokens"] is None
        and daily["comparison"] is None,
        "daily_mismatch",
    )
    require(
        len(hits) == 16
        and not pending
        and all((root / f"{k}.db").read_bytes() == v for k, v in before.items()),
        "not_read_only",
    )
    return dict(
        synthetic=True,
        fixture="loopback",
        requests=len(hits),
        cases=len(rows),
        complete_case_total_delta=pair["total_tokens_delta"],
        complete_case_main_delta=pair["main_model_tokens_delta"],
        missing_meter_comparable=absent["C_vs_A"]["comparable"],
        quality_failure_comparable=failed["C_vs_A"]["comparable"],
        local_json_repairs=good["B"]["json_repairs"],
        daily_tasks=daily["tasks"],
    )


def run():
    pending = []
    hits = []

    class Service(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            hits.append(1)
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if not pending:
                self.send_error(400)
                return
            model, prompt, body, tokens = pending.pop()
            if data["model"] != model or data["messages"][0]["content"] != prompt:
                self.send_error(400)
                return
            reply = dict(
                model=model,
                choices=[dict(finish_reason="stop", message=dict(role="assistant", content=body))],
            )
            if tokens is not None:
                reply["usage"] = dict(total_tokens=tokens)
            raw = encode_json(reply)
            self.send_response(200)
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

    with TemporaryDirectory() as temp, ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            return exercise(Path(temp), server.server_port, pending, hits)
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    print(json.dumps(run()))
