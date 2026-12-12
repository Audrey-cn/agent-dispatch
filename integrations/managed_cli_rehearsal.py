"""Exercise installed Claude Code in temporary profiles. Only a local synthetic provider."""

import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

MODEL = "Dispatch-FixtureQ"
FIXTURE = "loopback-not-a-real-credential"


def require(ok, reason):
    if not ok:
        raise RuntimeError(reason)


def run():
    binary = shutil.which("claude")
    if os.name != "posix" or not binary or not os.path.isabs(binary):
        raise SystemExit("requires an installed Claude Code executable on POSIX")
    received = []
    prompts = [f"Extract the number {i} as plain text." for i in range(7)]
    started = time.monotonic()

    class Provider(BaseHTTPRequestHandler):
        timeout = 5

        def log_message(self, *args):
            pass

        def do_POST(self):
            i = len(received)
            if (
                i >= len(prompts)
                or self.path != "/v1/messages"
                or self.headers.get("x-api-key") != FIXTURE
                or self.headers.get("anthropic-version") != "2023-06-01"
                or self.headers.get("authorization") is not None
                or json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                != dict(
                    model=MODEL,
                    stream=False,
                    max_tokens=256,
                    messages=[dict(role="user", content=prompts[i])],
                )
            ):
                self.send_error(400)
                return
            received.append(i)
            response = json.dumps(
                dict(
                    type="message",
                    role="assistant",
                    model="wrong-model" if i == 6 else MODEL,
                    stop_reason="end_turn",
                    content=[dict(type="text", text=str(i))],
                    usage=dict(
                        input_tokens=50,
                        output_tokens=3,
                        cache_read_input_tokens=5,
                        cache_creation_input_tokens=7,
                    ),
                )
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(response)))
            self.end_headers()
            self.wfile.write(response)

    with (
        tempfile.TemporaryDirectory() as directory,
        ThreadingHTTPServer(("127.0.0.1", 0), Provider) as server,
    ):
        root = Path(directory)
        env = dict(
            HOME=directory,
            PATH=os.path.dirname(binary) + os.pathsep + os.defpath,
            AGENT_DISPATCH_CONFIG_DIR=str(root / "cfg"),
            AGENT_DISPATCH_RESEARCH="off",
            USERPROFILE=directory,
            DEMO_KEY=FIXTURE,
        )

        def cli(*args, text="", code=0):
            p = subprocess.run(
                [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--project", "demo", *args],
                env=env,
                cwd=root,
                input=text.encode(),
                capture_output=True,
                timeout=35,
            )
            require(FIXTURE.encode() not in p.stdout + p.stderr, "credential_echo")
            require(p.returncode == code, f"exit_{args[0]}_{p.returncode}")
            return json.loads(p.stdout)

        thread = threading.Thread(target=server.serve_forever, args=(0.03,), daemon=True)
        thread.start()
        try:
            cli(
                "init",
                "--client",
                "claude",
                "--mode",
                "empty",
                "--metered-cli",
                "--base-url",
                f"http://127.0.0.1:{server.server_port}",
                "--model",
                MODEL,
                "--key-env",
                "DEMO_KEY",
                "--type",
                "extract",
                "--pool",
                "sample",
                "--max-attempts",
                "9",
                "--max-tokens",
                "256",
                "--timeout",
                "20",
            )
            (root / "policy.json").write_text(
                json.dumps(
                    dict(
                        schema="agent-dispatch.optimize/v1",
                        effect="read_only",
                        allow_external=True,
                        allow_managed_cli=True,
                        solo_tokens=1200,
                        context_tokens=8192,
                        max_attempts=1,
                        max_output_tokens=256,
                        max_wait_ms=30000,
                    )
                )
            )
            for i, prompt in enumerate(prompts):
                args = [
                    "ask",
                    "--type",
                    "extract",
                    "--key",
                    f"sample-{i}",
                    "--expect-sha256",
                    hashlib.sha256(str(i).encode()).hexdigest(),
                ]
                if i < 5:
                    require(cli(*args, text=prompt)["state"] == "accepted", "seed")
                    continue
                args += ["--optimize", "policy.json"]
                pre = cli(*args, "--preview", text=prompt)
                require(
                    pre["state"] == "preview" and pre["selected"]["executor"] == "cli", "preview"
                )
                args += ["--if-plan", pre["plan_sha256"]]
                for _ in range(2):
                    result = cli(*args, text=prompt, code=0 if i == 5 else 1)
                    if i == 5:
                        require(
                            result["state"] == "accepted"
                            and result["untrusted_artifact"] == "5"
                            and result["forecast"]["actual_external_tokens"] == 65,
                            "result",
                        )
                    else:
                        require(
                            result["state"] == "reconcile" and "untrusted_artifact" not in result,
                            "mismatch",
                        )
                require(len(received) == i + 1, "request_count")
            totals = cli("tokens", "--json")
            require(totals["attempts"] == 7 and totals["total_tokens"] == 455, "totals")
            require(cli("forecast")["plans"] == 1, "forecast")
        finally:
            server.shutdown()
            thread.join()
    return dict(
        synthetic=True,
        client="claude",
        model_calls=0,
        loopback_requests=len(received),
        seed_requests=5,
        automatic_accepted=1,
        identity_rejected=1,
        duplicate_requests=0,
        total_tokens=totals["total_tokens"],
        elapsed_ms=round((time.monotonic() - started) * 1000),
    )


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
