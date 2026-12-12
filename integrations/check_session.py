"""Opt-in real CLI smoke test. Synthetic per-attempt homes, fake model and key only."""

import argparse
import json
import os
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

from loopback import TEXT, mock_provider

from agent_dispatch.environment import private_env
from agent_dispatch.queue import Queue
from agent_dispatch.sessions import ClientSession
from agent_dispatch.setup import configure
from agent_dispatch.worker import prepare_text, read_binding, read_config, run_job

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
BRIEF = "DISPATCH_BRIEF_6789. Reply with a short answer."
PRIVATE = "DAILY_PROFILE_1234"
PREFERENCE = "STYLE_PREVIEW_4567"
RULE = "USER_INSTRUCTIONS_7123"
SKILL = "INHERITED_SKILL_5167"
CONVERSATION = "CONTEXT_BEGIN_4111\nEarlier user and assistant turns.\nCONTEXT_END_4222"
MODEL = "dispatch-fixture"
TOKEN = "synthetic-loopback-token"
TIMEOUT = 25


def probe(root, service, executable, client, control, mode):
    config = read_config(EXAMPLES / "session.binding.json")
    config.update(argv=[str(executable)], model=MODEL, timeout=TIMEOUT)
    config["session"].update(
        client=client, base_url=service.url + ("/v1" if client == "codex" else "")
    )
    (root / "preferences.json").write_text(
        json.dumps({"version": 1, "preferences": [PREFERENCE], "skills": []})
    )
    path = root / "binding.json"
    path.write_text(json.dumps(config))
    daily = root / "daily"
    daily.mkdir()
    parent_env = private_env(daily)
    parent_env[config["session"]["key_env"]] = TOKEN
    for key, name in (("CODEX_HOME", "AGENTS.md"), ("CLAUDE_CONFIG_DIR", "CLAUDE.md")):
        folder = Path(parent_env[key])
        (folder / name).write_text(RULE)
        (folder / "sessions").mkdir()
        (folder / "sessions" / "ignored.jsonl").write_text(PRIVATE)
        skill = folder / "skills" / "example-skill"
        skill.mkdir(parents=True)
        (skill / "SKILL.md").write_text(SKILL)
        (skill / "ignored.py").write_text(PRIVATE)

    def inventory():
        return sorted((p.relative_to(daily), p.stat().st_mtime_ns) for p in daily.rglob("*"))

    before = inventory()
    with patch.dict(os.environ, parent_env, clear=True):
        if mode:
            configure(path, root / "selected.json", mode)
            path = root / "selected.json"
        binding = read_binding(path)
    context = CONVERSATION if mode == "inherit" else None
    prompt = binding.context_profile.prompt(BRIEF, context) if mode else BRIEF + binding.preferences
    queue = Queue(root / "queue.db")
    job = prepare_text(
        text=BRIEF,
        context=context,
        key="fixture",
        profile=read_config(EXAMPLES / "profile.json"),
        capability="summarize",
        route_id=binding.route,
        pool=binding.pool,
        binding=binding,
    )
    task = queue.submit(job)
    launch = ClientSession.launch
    temp = tempfile.TemporaryDirectory
    traces = []
    roots = []

    def command(session, binary, token):
        args, env = launch(session, binary, token)
        # Positive control changes only the native persistence option. Still isolated.
        if control:
            args = tuple(x for x in args if x not in ("--ephemeral", "--no-session-persistence"))
        return args, env

    @contextmanager
    def watch(**kwargs):
        with temp(**kwargs) as folder:
            directory = Path(folder)
            roots.append(directory)
            yield folder
            # Measure before cleanup. Only count transcripts in our synthetic profile.
            for item in directory.rglob("*.jsonl"):
                if "sessions" in item.parts or "projects" in item.parts:
                    traces.append(item)

    start = time.monotonic()
    with (
        patch.dict(os.environ, parent_env, clear=True),
        patch.object(ClientSession, "launch", command),
        patch.object(tempfile, "TemporaryDirectory", watch),
    ):
        run_job(queue, task, binding)
    elapsed = time.monotonic() - start
    record = queue.inspect(task, show_artifact=True)
    attempt = record["attempts"][0]
    payload = json.dumps(service.calls)
    response_ok = (record["artifact"] or "").strip() == TEXT
    if record["state"] == "review" and response_ok:
        queue.review(task, record["artifact_sha256"], accept=True)
    result = {
        "client": client,
        "mode": mode or "curated",
        "control": control,
        "elapsed_s": round(elapsed, 3),
        "artifact_status": queue.inspect(task)["state"],
        "reason": attempt["reason"],
        "exit_code": attempt["observation"]["exit_code"],
        "calls": len(service.calls),
        "stdin_bytes": len(prompt.encode()),
        "body_bytes": service.body_bytes,
        "endpoint_ok": len(service.calls) == 1
        and service.calls[0][0].partition("?")[0]
        == ("/v1/responses" if client == "codex" else "/v1/messages"),
        "model_ok": len(service.calls) == 1 and service.calls[0][1]["model"] == MODEL,
        "tool_counts": [len(body.get("tools", [])) for _, body in service.calls],
        "transcripts": len(traces),
        "parent_intact": before == inventory() and PRIVATE not in payload,
        "cleaned": len(roots) == 1 and not roots[0].exists(),
        "input_ok": BRIEF in payload
        and TOKEN not in payload
        and (PREFERENCE in payload) == (mode is None)
        and all(
            (marker in payload) == (mode == "inherit")
            for marker in (RULE, SKILL, "CONTEXT_BEGIN_4111", "CONTEXT_END_4222")
        ),
    }
    result["passed"] = (
        result["artifact_status"] == "accepted"
        and result["model_ok"]
        and result["endpoint_ok"]
        and result["input_ok"]
        and result["tool_counts"] == [0]
        and result["cleaned"]
        and result["parent_intact"]
        and bool(traces) == control
    )
    print(json.dumps(result), flush=True)
    return result["passed"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("client", choices=["codex", "claude"])
    parser.add_argument("executable", type=Path)
    parser.add_argument("--mode", choices=("empty", "inherit"))
    parser.add_argument("--control", action="store_true", help="allow history in a synthetic home")
    args = parser.parse_args()
    if not args.executable.is_absolute() or os.name != "posix":
        parser.error("requires a trusted absolute POSIX executable path")
    with tempfile.TemporaryDirectory() as directory, mock_provider(TOKEN) as provider:
        success = probe(
            Path(directory).resolve(),
            provider,
            args.executable,
            args.client,
            args.control,
            args.mode,
        )
    raise SystemExit(0 if success else 1)
