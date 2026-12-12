"""Cross-directory CLI and project MCP rehearsal with one temporary, local-only account."""

import asyncio
import json
import os
import subprocess
import sys
import threading
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.project_bridge import ProjectTools
from agent_dispatch.queue import Queue

SECRET = "fictional-supervisor-credential"
BRIEF = "synthetic-private-task-"
RESULT = '{"fixture_answer":true}'
POOL = "approved"
MODEL = "fixture-text"


def require(condition, code):
    if not condition:
        raise RuntimeError(code)


def check_notice(data, phase, estimate):
    notice = data["dispatch_notice"]
    expected = dict(
        phase=phase,
        executor="api",
        route="approved-01",
        model=MODEL,
        capability="extract",
        pool=POOL,
        max_seconds_per_attempt=15,
        estimate_basis="verified_median" if estimate is not None else None,
        estimated_execution_ms=estimate,
    )
    require(
        all(key in notice and notice[key] == value for key, value in expected.items()), "notice"
    )
    require(len(encode_json(notice)) < 1024 and notice["summary"], "notice_size")
    text = json.dumps(data)
    require(
        all(x not in text for x in (BRIEF, SECRET, "fixture_answer", "127.0.0.1")),
        "untrusted_notice",
    )


def exercise(root, port, hits):
    home, office, travel = root / "project", root / "one", root / "two"
    office.mkdir()
    travel.mkdir()
    contract = root / "contract.json"
    contract.write_bytes(
        encode_json(
            dict(
                schema="agent-dispatch.acceptance/v1",
                checks=[dict(path=[], equals=json.loads(RESULT))],
            )
        )
    )

    def cli(folder, *args, text="", code=0):
        proc = subprocess.run(
            [sys.executable, "-I", "-B", "-m", "agent_dispatch", "--project", str(home), *args],
            cwd=folder,
            input=text.encode(),
            capture_output=True,
            timeout=40,
        )
        require(proc.returncode == code, "unexpected_exit_" + args[0] + "_" + str(proc.returncode))
        require(
            all(x.encode() not in proc.stdout + proc.stderr for x in (SECRET, BRIEF)),
            "private_echo",
        )
        return json.loads(proc.stderr if code == 2 else proc.stdout)

    def tools():
        return ProjectTools(load_project(home), Queue(home / "jobs.sqlite3"), ("extract",))

    # Both pools offer extract. The first grant must remain in force even when exhausted.
    for pool in (POOL, "other"):
        cli(
            office,
            "init",
            *([] if pool == POOL else ["--add"]),
            "--prefix",
            pool,
            "--type",
            "extract",
            "--pool",
            pool,
            "--endpoint",
            f"http://127.0.0.1:{port}/{pool}",
            "--key-env",
            "SUPERVISOR_EXAMPLE_KEY",
            "--model",
            MODEL,
            "--max-attempts",
            "7",
            "--timeout",
            "15",
        )
    ask = ("ask", "--type", "extract", "--acceptance", str(contract))
    check_notice(cli(office, *ask, "--preview", text=BRIEF + "cold"), "preview", None)
    check_notice(tools().dispatch_info("extract"), "preview", None)
    require(not hits, "preview_sent_request")
    denied = cli(travel, *ask, "--route", "other-01", text=BRIEF + "denied", code=2)
    require(denied["error"] == "no_eligible_route" and not hits, "outside_pool")
    times = []
    for n in range(5):
        key = f"warm-{n}"
        if n == 4:
            check_notice(tools().dispatch_info("extract"), "preview", None)
        out = cli(office, *ask, "--key", key, text=BRIEF + key)
        require(out["state"] == "accepted" and out["artifact"] == RESULT, "warmup")
        times.append(out["elapsed_ns"])
    after_five = estimate = (sorted(times)[2] + 999999) // 1000000
    check_notice(tools().dispatch_info("extract"), "preview", estimate)
    options = (*ask, "--key", "fix", "--repair-json")
    request = BRIEF + "fix"
    check_notice(cli(travel, *options, "--preview", text=request), "preview", estimate)
    submitted = cli(office, *options, "--submit-only", text=request)
    check_notice(submitted, "pinned", estimate)
    same = cli(travel, *options, "--submit-only", text=request)
    check_notice(same, "pinned", estimate)
    conflict = cli(travel, *ask, "--key", "fix", "--submit-only", text=request, code=2)
    require(conflict["error"] == "key_conflict", "repair_downgrade")
    require(same["task_id"] == submitted["task_id"] and sum(hits.values()) == 5, "cli_reconnect")
    repaired = cli(travel, "resume", same["task_id"])
    require(
        repaired["state"] == "accepted"
        and repaired["artifact"] == RESULT
        and repaired["attempts"] == 1
        and repaired["evidence"][0]["json_repair"]["operations"]
        == ["remove_fence", "remove_trailing_comma"],
        "local_repair",
    )
    require("dispatch_notice" not in repaired, "completed_as_pending")
    require(cli(office, *options, text=request)["task_id"] == same["task_id"], "cli_duplicate")
    times.append(repaired["elapsed_ns"])
    measured = sorted(times)
    estimate = (measured[2] + measured[3] + 1999999) // 2000000
    host = tools()
    check_notice(host.dispatch_info("extract"), "preview", estimate)
    request = BRIEF + "mcp"
    pending = host.submit_task("extract", "shared", request)
    check_notice(pending, "pinned", estimate)
    reconnected = tools()
    try:
        reconnected.inspect_task(same["task_id"], include_artifact=True)
    except ValueError as exc:
        require(str(exc) == "unknown_task", "unexpected_origin_error")
    else:
        raise RuntimeError("cli_artifact_visible_to_mcp")
    again = reconnected.submit_task("extract", "shared", request)
    check_notice(again, "pinned", estimate)
    require(again["task_id"] == pending["task_id"] and sum(hits.values()) == 6, "mcp_reconnect")
    # Project MCP has no pinned JSON contract. A successful response still requires review.
    observed = asyncio.run(reconnected.run_task(again["task_id"]))
    require(observed["state"] == "review" and observed["attempts"] == 1, "mcp_review")
    restored = tools().submit_task("extract", "shared", request)
    require(
        restored["task_id"] == pending["task_id"] and restored["state"] == "review", "mcp_duplicate"
    )
    require("fixture_answer" not in json.dumps(restored), "mcp_implicit_artifact")
    require(host.inspect_task(again["task_id"], True)["untrusted_artifact"] == RESULT, "mcp_result")
    blocked = cli(office, *ask, "--preview", text=BRIEF + "blocked", code=1)
    require(blocked["selected"] is None and "dispatch_notice" not in blocked, "exhausted")
    blocked_mcp = host.dispatch_info("extract")
    require(blocked_mcp["route"] is None and "dispatch_notice" not in blocked_mcp, "exhausted_mcp")
    try:
        host.submit_task("extract", "after-exhaustion", BRIEF + "refused")
    except ValueError as exc:
        require(str(exc) == "no_eligible_route", "unexpected_gate")
    else:
        raise RuntimeError("unapproved_pool_selected")
    require(
        hits == Counter([f"warm-{i}" for i in range(5)] + ["fix", "mcp"]), "unexpected_requests"
    )
    require(not any((p / ".agent-dispatch").exists() for p in (office, travel)), "split_state")
    return dict(
        fixture="loopback",
        verified_samples=5,
        initial_estimate_ms=None,
        after_five_ms=after_five,
        cli_reused=True,
        mcp_reused=True,
        local_repairs=1,
        requests=sum(hits.values()),
        extra_requests=0,
        other_pool_requests=0,
    )


def run():
    hits = Counter()

    class Service(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            request = data["messages"][0]["content"]
            suffix = request.removeprefix(BRIEF)
            hits[suffix] += 1
            if (
                self.path != "/" + POOL
                or not request.startswith(BRIEF)
                or data["model"] != MODEL
                or self.headers.get("Authorization") != "Bearer " + SECRET
            ):
                self.send_error(403)
                return
            content = "```json\n" + RESULT[:-1] + ",}\n```" if suffix == "fix" else RESULT
            result = encode_json(
                dict(
                    model=MODEL,
                    usage=dict(total_tokens=12),
                    choices=[
                        dict(finish_reason="stop", message=dict(role="assistant", content=content))
                    ],
                )
            )
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(result)))
            self.end_headers()
            self.wfile.write(result)

    with TemporaryDirectory() as tmp, ThreadingHTTPServer(("127.0.0.1", 0), Service) as server:
        env = {
            k: os.environ[k]
            for k in ("PATH", "SYSTEMROOT", "WINDIR", "TMP", "TEMP", "LANG")
            if k in os.environ
        }
        env.update(
            SUPERVISOR_EXAMPLE_KEY=SECRET,
            HOME=tmp,
            USERPROFILE=tmp,
            AGENT_DISPATCH_CONFIG_DIR=str(Path(tmp) / "config"),
            AGENT_DISPATCH_RESEARCH="off",
        )
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            with patch.dict(os.environ, env, clear=True):
                return exercise(Path(tmp), server.server_port, hits)
        finally:
            server.shutdown()
            thread.join(timeout=5)


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
