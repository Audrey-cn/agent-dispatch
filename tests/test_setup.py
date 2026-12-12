"""Operator setup and end-to-end context dispatch use synthetic profiles and a fake CLI."""

import asyncio
import io
import json
import os
import sys
from pathlib import Path

import pytest

from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.preflight import MAX_CONTEXT_BYTES
from agent_dispatch.queue import Queue
from agent_dispatch.worker import read_binding, read_config, run_job

pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX profile setup")
EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
PROFILE = EXAMPLES / "profile.json"
BRIEF = "write a note"
CONVERSATION = "first\n" + "中" * 33000 + '\n</inherited> "last"'
SKILL = "skill-text\n完整步骤\n"
RULE = "private-guidance"


@pytest.fixture
def lab(tmp_path, monkeypatch):
    root = tmp_path.resolve()
    monkeypatch.chdir(root)
    monkeypatch.setenv("HOME", str(root))
    monkeypatch.setenv("PATH", str(root))
    monkeypatch.setenv("EXAMPLE_DISPATCH_TOKEN", "fake-credential")
    for key in ("CODEX_HOME", "CLAUDE_CONFIG_DIR"):
        monkeypatch.delenv(key, raising=False)
    agent = root / ".claude"
    skill = agent / "skills" / "private-skill"
    skill.mkdir(parents=True)
    (skill / "SKILL.md").write_text(SKILL)
    (skill / "hook.py").write_text("do-not-load")
    (agent / "CLAUDE.md").write_text(RULE)
    (agent / "settings.json").write_text("do-not-load")
    (root / "brief").write_text(BRIEF)
    (root / "context").write_text(CONVERSATION)
    exe = root / "claude"
    exe.write_text(
        f"""#!{sys.executable}
import sys, json, os
from pathlib import Path
prompt = sys.stdin.read()
assert "--bare" in sys.argv and "--no-session-persistence" in sys.argv
assert not (Path(os.environ["CLAUDE_CONFIG_DIR"]) / "CLAUDE.md").exists()
if "<inherited>" in prompt:
    assert "do-not-load" not in prompt
    assert prompt.count("</inherited>") == 1
    packet = json.loads(prompt.splitlines()[-2])
    assert packet["conversation"] == {CONVERSATION!r}
    assert [x["text"] for x in packet["documents"]] == {[RULE, SKILL]!r}
    print("inherited-ok")
else:
    assert prompt == 'write a note'
    print("empty-ok")
"""
    )
    exe.chmod(0o700)
    config = read_config(EXAMPLES / "session.binding.json")
    config["argv"] = [str(exe)]
    # Old preference path deliberately absent. Switching must not load it.
    (root / "base").write_text(json.dumps(config))
    return root


def setup(*extra):
    return main(["setup", "--binding", "base", *extra])


def save(mode):
    assert setup("--output", mode, "--mode", mode) == 0
    return read_binding(Path(mode))


def submit(mode, *extra):
    return main(
        [
            "--db",
            "db",
            "submit",
            "--workspace",
            ".",
            "--brief",
            "brief",
            "--key",
            "one",
            "--profile",
            str(PROFILE),
            "--capability",
            "summarize",
            "--pool",
            "demo-pool",
            "--route",
            "mock-cli",
            "--binding",
            mode,
            *extra,
        ]
    )


def test_discovery_then_noninteractive_preview_never_consumes_stdin(lab, capsys, monkeypatch):
    monkeypatch.setattr(sys, "stdin", io.StringIO("2\n"))
    assert main(["doctor", "--scan"]) == 0
    output = capsys.readouterr().out
    report = json.loads(output)["agents"]["claude"]
    assert report["skill_count"] == 1 and report["instructions_found"]
    assert set(report["choices"]) == {"empty", "inherit"}
    assert "上下文占用" in report["choices"]["inherit"]
    assert setup() == 0
    assert setup("--output", "trial") == 1
    assert "private" not in output + capsys.readouterr().out
    assert not Path("trial").exists() and sys.stdin.tell() == 0
    assert not Path(".agent-dispatch").exists()


@pytest.mark.parametrize(
    ("answer", "mode"), [("\n", "empty"), ("1\n", "empty"), ("2\n", "inherit")]
)
def test_wizard(lab, monkeypatch, capsys, answer, mode):
    stream = io.StringIO(answer)
    monkeypatch.setattr(stream, "isatty", lambda: True)
    monkeypatch.setattr(sys, "stdin", stream)
    assert setup("--output", "picked") == 0
    out, err = capsys.readouterr()
    assert all(
        x in err
        for x in ("空状态", "继承", "上下文占用", "1 个 Skill", "example.invalid", "demo-pool")
    )
    assert json.loads(out)["context_mode"] == mode
    saved = Path("picked").read_text()
    assert Path("picked").stat().st_mode & 0o077 == 0
    assert "preferences" not in json.loads(saved)
    for marker in (RULE, "skill-text", "private-skill", "fake-credential"):
        assert marker not in saved + err + out


def test_empty_never_loads_inheritance(lab, monkeypatch, capsys):
    def fail(*args):
        pytest.fail("empty must skip all user sources")

    monkeypatch.setattr("agent_dispatch.inheritance.source_files", fail)
    monkeypatch.setattr("agent_dispatch.setup.scan_agent", fail)
    save("empty")
    capsys.readouterr()
    assert submit("empty", "--context", "../not-readable") == 2
    assert "context_not_allowed" in capsys.readouterr().err
    assert submit("empty") == 0
    task = json.loads(capsys.readouterr().out)["task_id"]
    assert main(["--db", "db", "run", task, "--binding", "empty"]) == 1
    assert Queue(Path("db")).inspect(task, show_artifact=True)["artifact"] == "empty-ok\n"


def test_full_context_pinned_recovered_and_not_logged(lab, capsys):
    binding = save("inherit")
    assert submit("inherit") == 2
    assert "context_required" in capsys.readouterr().err
    assert not Path("db").exists()
    assert submit("inherit", "--context", "context") == 0
    out = capsys.readouterr().out
    item = json.loads(out)
    assert item["context_bytes"] == len(CONVERSATION.encode())
    assert item["skill_count"] == 1 and "上下文占用" in item["warning"]
    assert "private-guidance" not in out + repr(binding) and "first" not in out
    Path("context").unlink()
    task = item["task_id"]
    q = Queue(Path("db"))
    with pytest.raises(ValueError, match="binding_mismatch"):
        run_job(q, task, save("empty"))
    assert not q.pools()
    assert main(["--db", "db", "run", task, "--binding", "inherit"]) == 1
    assert q.inspect(task, show_artifact=True)["artifact"] == "inherited-ok\n"


def test_changed_source_and_changed_endpoint_require_new_choice(lab, capsys):
    save("inherit")
    original = Path("inherit").read_text()
    config = json.loads(original)
    config["session"]["base_url"] = "https://another.invalid"
    Path("inherit").write_text(json.dumps(config))
    with pytest.raises(ValueError, match="inheritance_changed"):
        read_binding(Path("inherit"))
    Path("inherit").write_text(original)
    (lab / ".claude" / "CLAUDE.md").write_text("new")
    assert submit("inherit", "--context", "context") == 2
    assert "inheritance_changed" in capsys.readouterr().err
    assert setup("--mode", "empty", "--output", "inherit") == 2
    assert "output_exists" in capsys.readouterr().err
    assert Path("inherit").read_text() == original


def test_mcp_requires_bound_mode_and_correct_context_across_restart(lab):
    def tools(mode):
        return DispatchTools(
            Queue(Path("db")), read_config(PROFILE), "summarize", read_binding(Path(mode))
        )

    save("empty")
    save("inherit")
    empty = tools("empty")
    with pytest.raises(ValueError, match="context_not_allowed"):
        empty.submit_task("one", BRIEF, CONVERSATION)
    inherited = tools("inherit")
    assert inherited.dispatch_info()["context_required"]
    with pytest.raises(ValueError, match="context_required"):
        inherited.submit_task("one", BRIEF)
    task = inherited.submit_task("one", BRIEF, CONVERSATION)["task_id"]
    with pytest.raises(ValueError, match="unknown_task"):
        empty.inspect_task(task)
    assert asyncio.run(tools("inherit").run_task(task))["state"] == "review"
    assert inherited.inspect_task(task, True)["untrusted_artifact"] == "inherited-ok\n"


@pytest.mark.parametrize(
    "bad", [None, {}, {"mode": "inherit"}, {"mode": "unknown"}, {"mode": "empty", "sha256": ""}]
)
def test_malformed_profile_does_not_read_source(lab, bad, monkeypatch):
    config = read_config(Path("base"))
    del config["preferences"]
    config["context"] = bad
    Path("bad").write_text(json.dumps(config))
    monkeypatch.setattr("agent_dispatch.inheritance.source_files", lambda *_: pytest.fail())
    with pytest.raises(ValueError, match="invalid_context_mode"):
        read_binding(Path("bad"))


def test_snapshot_too_large_or_invalid_no_silent_fallback(lab, capsys):
    path = lab / ".claude" / "CLAUDE.md"
    path.write_text("a" * MAX_CONTEXT_BYTES)
    assert setup("--mode", "inherit", "--output", "result") == 2
    assert "profile_too_large" in capsys.readouterr().err
    path.write_bytes(bytes([0]))
    assert setup("--mode", "inherit", "--output", "result") == 2
    assert "profile_unavailable" in capsys.readouterr().err
    assert not Path("result").exists()


def test_linked_global_instructions_are_disclosed_without_parent_paths(lab, capsys):
    rule = lab / ".claude/CLAUDE.md"
    shared = lab / "private-folder" / "AGENTS.md"
    shared.parent.mkdir()
    rule.rename(shared)
    rule.symlink_to(shared)
    assert setup() == 0
    preview = json.loads(capsys.readouterr().out)
    assert "共享指令" in preview["choices"]["inherit"]
    binding = save("inherit")
    prompt = binding.context_profile.prompt("demo", "conversation")
    assert RULE in prompt and "private-folder" not in prompt


@pytest.mark.parametrize("bad", ["", "3\n"])
def test_interrupted_or_invalid_wizard_never_writes(lab, monkeypatch, bad):
    stream = io.StringIO(bad)
    monkeypatch.setattr(stream, "isatty", lambda: True)
    monkeypatch.setattr(sys, "stdin", stream)
    assert setup("--output", "new") == 2
    assert not Path("new").exists()


def test_require_managed_template_and_destination(lab):
    assert setup("--mode", "inherit") == 2
    for source in ("cli.binding.json", "api.binding.json"):
        assert main(["setup", "--binding", str(EXAMPLES / source)]) == 2


def test_mcp_stdio_inheritance_contract(lab):
    mcp = pytest.importorskip("mcp")
    from mcp.client.stdio import stdio_client

    save("inherit")
    params = mcp.StdioServerParameters(
        command=sys.executable,
        args=[
            "-m",
            "agent_dispatch",
            "--db",
            "db",
            "mcp",
            "--profile",
            str(PROFILE),
            "--binding",
            "inherit",
            "--capability",
            "summarize",
        ],
        cwd=str(lab),
        env={
            "HOME": str(lab),
            "CLAUDE_CONFIG_DIR": str(lab / ".claude"),
            "EXAMPLE_DISPATCH_TOKEN": "fake-credential",
        },
    )

    async def scenario():
        async with asyncio.timeout(30):
            async with (
                stdio_client(params, errlog=sys.stderr) as streams,
                mcp.ClientSession(*streams) as client,
            ):
                await client.initialize()
                info = (await client.call_tool("dispatch_info", {})).structuredContent
                assert info["context_required"] and info["context_mode"] == "inherit"
                args = {"text": BRIEF, "key": "mcp-check"}
                assert (await client.call_tool("submit_task", args)).isError
                submitted = (
                    await client.call_tool("submit_task", {**args, "context": CONVERSATION})
                ).structuredContent
                assert submitted["context_bytes"] == len(CONVERSATION.encode())
                task = {"task_id": submitted["task_id"]}
                assert (await client.call_tool("run_task", task)).structuredContent[
                    "state"
                ] == "review"
                record = (
                    await client.call_tool("inspect_task", {**task, "include_artifact": True})
                ).structuredContent
                assert record["untrusted_artifact"] == "inherited-ok\n"

    asyncio.run(scenario())
