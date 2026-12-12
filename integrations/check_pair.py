"""Opt-in paired transport test. One local fake service, no existing accounts or workspaces."""

import argparse
import json
import os
import tempfile
import time
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from loopback import TEXT, mock_provider

from agent_dispatch.comparison import compare
from agent_dispatch.queue import Queue
from agent_dispatch.registry import load_registry, register
from agent_dispatch.selection import Selection
from agent_dispatch.worker import read_config, run_job

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
KEY = "EXAMPLE_DISPATCH_TOKEN"
TOKEN = "synthetic-pair-only"
MODEL = "dispatch-fixture"
POOL = "demo-pool"
BRIEF = "DISPATCH_PAIR. Reply with the single word DISPATCH_OK."


def check(root, service, client, executable):
    api = read_config(EXAMPLES / "api.binding.json")
    cli = read_config(EXAMPLES / "session.binding.json")
    api.update(endpoint=service.url + "/v1/chat/completions", model=MODEL, timeout=10)
    del cli["preferences"]
    cli.update(argv=[str(executable)], model=MODEL, timeout=25, context={"mode": "empty"})
    cli["session"].update(
        client=client, base_url=service.url + ("/v1" if client == "codex" else "")
    )
    files = [root / "api.json", root / "cli.json"]
    for config, path in zip([api, cli], files, strict=True):
        path.write_text(json.dumps(config))
    registry = root / "registry.json"
    register(EXAMPLES / "profile.json", files, registry)
    queue = Queue(root / "queue.db")
    now = time.time()
    queue.set_quota(
        POOL, remaining=3, reserve=1, observed_at=now, valid_until=now + 120, source="fixture"
    )
    policy = Selection(load_registry(registry), POOL, "summarize")
    tasks = []
    runs = []
    for route in ("mock-api", "mock-cli"):
        arm = replace(policy, route=route)
        task = arm.submit(queue, key=route, text=BRIEF)
        jobspec = queue.get_job(task)
        assert jobspec.route == route
        start = time.monotonic()
        run_job(queue, task, arm.binding_for(jobspec))
        elapsed = time.monotonic() - start
        snapshot = queue.inspect(task, show_artifact=True)
        success = (snapshot["artifact"] or "").strip() == TEXT
        if snapshot["state"] == "review":
            queue.review(task, snapshot["artifact_sha256"], accept=success)
        attempt = snapshot["attempts"][0]
        runs.append(
            {
                "route": route,
                "elapsed_s": round(elapsed, 3),
                "state": queue.inspect(task)["state"],
                "reason": attempt["reason"],
                "exit_code": attempt["observation"]["exit_code"],
            }
        )
        tasks.append(task)
        if not success:
            return {"passed": False, "runs": runs}
    comparison = compare(queue, *tasks)
    snapshot = queue.quota(POOL)
    preview, selected = policy.choose(queue)
    second = "/v1/responses" if client == "codex" else "/v1/messages"
    paths = [path.partition("?")[0] for path, _ in service.calls]
    blocked = not selected and {
        entry["id"]: entry["reason"]
        for entry in preview["excluded"]
        if entry["id"].startswith("mock-")
    } == {"mock-api": "quota_reserve", "mock-cli": "quota_reserve"}
    ok = (
        paths == ["/v1/chat/completions", second]
        and all(
            body.get("model") == MODEL
            and not body.get("tools")
            and BRIEF in json.dumps(body)
            and TOKEN not in json.dumps(body)
            for _, body in service.calls
        )
        and snapshot["charged"] == 2
        and snapshot["available"] == 0
        and blocked
        and comparison["outcomes"]["accepted"] == 2
        and comparison["token_reduction_ratio"] is None
    )
    return {
        "passed": ok,
        "client": client,
        "runs": runs,
        "model": MODEL,
        "synthetic": True,
        "body_bytes": service.body_bytes,
        "third_blocked": blocked,
        "token_reduction_ratio": comparison["token_reduction_ratio"],
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("client", choices=["codex", "claude"])
    parser.add_argument("executable", type=Path)
    args = parser.parse_args()
    if os.name != "posix" or not args.executable.is_absolute():
        parser.error("requires a trusted absolute POSIX executable path")
    with tempfile.TemporaryDirectory() as tmp, mock_provider(TOKEN) as service:
        with patch.dict(os.environ, {KEY: TOKEN}, clear=True):
            output = check(Path(tmp), service, args.client, args.executable)
    print(json.dumps(output))
    raise SystemExit(0 if output["passed"] else 1)
