"""Explicit, bounded MiniMax CN CLI smoke test. No private credentials in CLI subprocesses."""

import argparse
import http.client
import json
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from agent_dispatch.acceptance import SCHEMA, compile_contract, verify
from agent_dispatch.http_api import run_api
from agent_dispatch.plan_usage import plan_usage
from agent_dispatch.queue import Queue
from agent_dispatch.worker import parse_binding, prepare_text, run_job

HOST = "api.minimax.cn"
CAP = 512
MARK = "CANARY836Q"
PROMPT = (
    MARK + " A durable work queue deduplicates by intent key. In order, it receives "
    "a request with key k1, its retransmission after disconnect with key k1, and an "
    "intentional repeat of the same text with key k2. How many jobs should be created? "
    'Return only a JSON object with one integer field named "jobs". No markdown or tools.'
)
CHECK = compile_contract(
    json.dumps({"schema": SCHEMA, "checks": [{"path": [], "equals": {"jobs": 2}}]}).encode()
)


def metrics(raw, model):
    tokens = {}
    matches = []
    events = [s[5:].strip() for s in raw.splitlines() if s.startswith(b"data:")]
    for part in events or [raw]:
        try:
            d = json.loads(part)
        except (ValueError, RecursionError):
            continue
        if not isinstance(d, dict):
            continue
        for obj in [d, d.get("message"), d.get("response")]:
            if not isinstance(obj, dict):
                continue
            if isinstance(obj.get("model"), str) and obj["model"]:
                matches.append(obj["model"] == model)
            use = obj.get("usage")
            if isinstance(use, dict):
                for k in (
                    "input_tokens",
                    "output_tokens",
                    "total_tokens",
                    "cache_creation_input_tokens",
                    "cache_read_input_tokens",
                ):
                    if type(use.get(k)) is int and use[k] >= 0:
                        tokens[k] = use[k]
    return dict(usage=tokens, model_matches=all(matches) if matches else None)


def check(client, model, key, pool):
    if client == "api":
        start = time.monotonic()
        with patch.dict(os.environ, {"DISPATCH_METER_KEY": key}):
            raw = run_api(
                "https://" + HOST + "/v1/chat/completions",
                model,
                "DISPATCH_METER_KEY",
                PROMPT,
                timeout=35,
                max_tokens=CAP,
                limit_field="max_completion_tokens",
                cancelled=lambda: False,
            )
        match = raw.model == model if raw.model else None
        correct = not raw.error and bool(raw.artifact) and verify(CHECK, raw.artifact)["passed"]
        return dict(
            client=client,
            state="accepted" if correct and match else "failed",
            attempts=1,
            elapsed_s=round(time.monotonic() - start, 3),
            reason=raw.error
            or ("check_failed" if not correct else "verified" if match else "model_unverified"),
            usage=raw.usage,
            model_matches=match,
            forwarded=1,
        )
    if client not in ("codex", "claude") or not shutil.which(client):
        raise SystemExit("missing_cli")
    secret = secrets.token_hex(24)
    seen = dict(forwarded=0, denied=0)
    lock = threading.Lock()
    claude = client == "claude"
    route = "/v1/messages" if claude else "/v1/responses"
    started = time.monotonic()

    class Handler(BaseHTTPRequestHandler):
        timeout = 35

        def log_message(self, *args):
            pass

        def do_POST(self):
            try:
                length = int(self.headers.get("content-length", "0"))
                if not (0 < length <= 60000):
                    raise ValueError
                body = json.loads(self.rfile.read(length))
                auth = (
                    self.headers.get("Authorization") == "Bearer " + secret
                    or self.headers.get("x-api-key") == secret
                )
                if (
                    not auth
                    or self.path.partition("?")[0] != route
                    or not isinstance(body, dict)
                    or body.get("model") != model
                    or body.get("tools")
                    or MARK not in json.dumps(body.get("messages" if claude else "input"))
                ):
                    raise ValueError
                body.pop("metadata", None)
                body.pop("user", None)
                body.pop("prompt_cache_key", None)
                body["max_tokens" if claude else "max_output_tokens"] = CAP
                source = json.dumps(body)
                if (
                    secret in source
                    or key in source
                    or any(s in source for s in ["/Users/", "/home/"])
                ):
                    raise ValueError
                with lock:
                    if seen["forwarded"]:
                        raise ValueError
                    seen.update(forwarded=1, request_bytes=len(source), tool_count=0)
            except (ValueError, RecursionError):
                seen["denied"] += 1
                self.send_error(403)
                return
            conn = http.client.HTTPSConnection(HOST, timeout=30)
            try:
                headers = {"Content-Type": "application/json", "Authorization": "Bearer " + key}
                if claude:
                    headers["anthropic-version"] = "2023-06-01"
                conn.request(
                    "POST", ("/anthropic" if claude else "") + route, source.encode(), headers
                )
                response = conn.getresponse()
                seen["status"] = response.status
                raw = response.read(2000001)
                if response.status != 200 or len(raw) > 2000000 or key.encode() in raw:
                    self.send_error(400)
                    return
                seen.update(metrics(raw, model))
                self.send_response(200)
                self.send_header(
                    "Content-Type",
                    "text/event-stream" if body.get("stream") else "application/json",
                )
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)
            except (OSError, http.client.HTTPException):
                seen["connection_error"] = True
            finally:
                conn.close()

    with (
        tempfile.TemporaryDirectory() as tmp,
        ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server,
    ):
        root = Path(tmp)
        q = Queue(root / "test.sqlite3")
        url = f"http://127.0.0.1:{server.server_port}" + ("" if claude else "/v1")
        config = dict(
            version=1,
            kind="cli",
            route=client,
            pool=pool,
            max_attempts=1,
            max_parallel=1,
            model=model,
            timeout=45,
            argv=[shutil.which(client)],
            session=dict(client=client, base_url=url, key_env="METER_TOKEN"),
            context={"mode": "empty"},
        )
        b = parse_binding(config, root)
        task = q.submit(
            prepare_text(
                key="cli-check",
                text=PROMPT,
                capability="extract",
                pool=pool,
                profile=dict(
                    version=1,
                    routes=[
                        dict(
                            id=client,
                            enabled=True,
                            kind="cli",
                            pool=pool,
                            capabilities=["extract"],
                            priority=0,
                        )
                    ],
                ),
                binding=b,
                acceptance=CHECK,
            )
        )
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            with patch.dict(os.environ, {"METER_TOKEN": secret}, clear=True):
                run_job(q, task, b)
        finally:
            server.shutdown()
            thread.join()
        info = q.inspect(task)
        return dict(
            client=client,
            state=info["state"],
            attempts=len(info["attempts"]),
            reason=info["events"][-1]["reason"],
            elapsed_s=round(time.monotonic() - started, 3),
            **seen,
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--model", required=True)
    parser.add_argument("--pool", required=True)
    parser.add_argument(
        "--client", choices=("claude", "codex", "api", "both", "all"), default="both"
    )
    args = parser.parse_args()
    if not re.fullmatch("MiniMax-[a-zA-Z0-9.-]{1,64}", args.model):
        parser.error("invalid model")
    selected = {"both": ["claude", "codex"], "all": ["claude", "codex", "api"]}.get(
        args.client, [args.client]
    )
    print(
        json.dumps(
            dict(
                clients=selected,
                pool=args.pool,
                model=args.model,
                max_requests=len(selected),
                max_output=CAP,
            )
        ),
        flush=True,
    )
    if not args.execute:
        return
    if not re.fullmatch(r"sk-cp-[!-~]{10,506}", os.environ.get("MINIMAX_PLAN_KEY", "")):
        raise SystemExit("missing_plan_key")
    start = time.monotonic()
    ok = True
    for client in selected:
        before = plan_usage("minimax-cn", "MINIMAX_PLAN_KEY")
        w = before["windows"]
        if not w or any(
            v["status"] not in ("normal", "unlimited")
            or (v["status"] == "normal" and (v["used_percent"] is None or v["used_percent"] >= 95))
            for v in w.values()
        ):
            raise SystemExit("no_confirmed_headroom")
        result = check(client, args.model, os.environ["MINIMAX_PLAN_KEY"], args.pool)
        after = plan_usage("minimax-cn", "MINIMAX_PLAN_KEY")["windows"]
        result.update(
            before={k: r["used_percent"] for k, r in w.items()},
            after={k: r["used_percent"] for k, r in after.items()},
            reset_changes_seconds={
                k: after[k]["reset_at"] - row["reset_at"]
                if after.get(k, {}).get("reset_at") and row["reset_at"]
                else None
                for k, row in w.items()
            },
            subscription_charge=None,
        )
        print(json.dumps(result), flush=True)
        ok &= (
            result["state"] == "accepted"
            and result.get("model_matches") is True
            and result["forwarded"] == 1
        )
        if not ok:
            break
    print(json.dumps(dict(passed=ok, elapsed_s=round(time.monotonic() - start, 3))), flush=True)
    raise SystemExit(0 if ok else 1)


if __name__ == "__main__":
    main()
