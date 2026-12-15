"""Check the CLI boundary with disposable executables only."""

import json
import os
import sys
from pathlib import Path

import pytest

from agent_dispatch import sessions
from agent_dispatch.bridge import DispatchTools
from agent_dispatch.cli import main
from agent_dispatch.environment import RESERVED
from agent_dispatch.http_api import validate_api
from agent_dispatch.process import run_cli, validate_cli
from agent_dispatch.queue import Queue, digest
from agent_dispatch.sessions import ClientSession
from agent_dispatch.worker import prepare_text, read_binding, read_config, run_job

EXAMPLES = Path(__file__).resolve().parents[1] / "examples"
SECRET = "private-fixture-token"
KEY = "EXAMPLE_DISPATCH_TOKEN"
pytestmark = pytest.mark.skipif(os.name != "posix", reason="POSIX CLI sessions")


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    executable = tmp_path / "fixture"
    executable.write_text(f"#!{sys.executable}\nprint('answer')\n")
    executable.chmod(0o700)
    data = read_config(EXAMPLES / "session.binding.json")
    data["argv"] = [str(executable)]
    monkeypatch.setenv(KEY, SECRET)
    (tmp_path / "preferences.json").write_text(
        json.dumps({"version": 1, "preferences": ["style-marker"], "skills": []})
    )
    path = tmp_path / "binding.json"
    path.write_text(json.dumps(data))
    return path, executable, data


@pytest.mark.parametrize("client", ["codex", "claude"])
def test_preset_fresh_per_attempt_and_independent_from_parent(fixture, client, monkeypatch):
    path, exe, config = fixture
    config["session"]["client"] = client
    path.write_text(json.dumps(config))
    for name in RESERVED:
        monkeypatch.setenv(name, "private-profile")
    with pytest.raises(ValueError, match="invalid_command"):
        validate_cli((str(exe),), ("claude_config_dir",))
    for name in RESERVED:
        with pytest.raises(ValueError, match="invalid_command"):
            validate_cli((str(exe),), (name,))

    exe.write_text(
        f"#!{sys.executable}\n"
        + """
import sys, json, os
from pathlib import Path
env = os.environ
assert "private-profile" not in env.values()
assert "EXAMPLE_DISPATCH_TOKEN" not in env
paths = [Path(env[k]) for k in ("HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "HERMES_HOME",
                                 "TMPDIR", "XDG_STATE_HOME", "XDG_CONFIG_HOME")]
assert len(set(paths)) == len(paths)
assert all(p.is_dir() and not (p.stat().st_mode & 0o077) for p in paths)
assert all(p.parent.resolve() == Path.cwd().parent for p in paths)
assert (env.get("ANTHROPIC_API_KEY") or env.get("DISPATCH_PROVIDER_KEY")) == "private-fixture-token"
assert "style-marker" in sys.stdin.read()
print(json.dumps([env["HOME"], sys.argv[1:]]))
"""
    )
    binding = read_binding(path)
    homes = []
    for _ in range(2):
        result = run_cli(
            binding.argv,
            "brief" + binding.preferences,
            timeout=5,
            cancelled=lambda: False,
            session=binding.session,
        )
        assert result.reported_success
        home, args = json.loads(result.artifact)
        assert not Path(home).exists()
        homes.append(home)
        assert SECRET not in str(args) and "style-marker" not in str(args)
        assert args[args.index("--model") + 1] == binding.model
        if client == "codex":
            assert {
                "--ephemeral",
                "--ignore-user-config",
                "read-only",
                "shell_tool",
                "goals",
                "view_image",
                "tools.experimental_request_user_input.enabled=false",
            } <= set(args)
            assert "--trust" not in args
        else:
            assert {"-p", "--bare", "--no-session-persistence", "--strict-mcp-config"} <= set(args)
            assert args[args.index("--tools") + 1] == ""
    assert len(set(homes)) == 2


def test_preferences_are_fixed_and_never_added_to_queued_brief(fixture, tmp_path, capsys):
    path, exe, data = fixture
    binding = read_binding(path)
    profile = read_config(EXAMPLES / "profile.json")
    queue = Queue(tmp_path / "queue.db")
    task = queue.submit(
        prepare_text(
            text="input",
            key="item",
            profile=profile,
            capability="summarize",
            route_id=binding.route,
            pool=binding.pool,
            binding=binding,
        )
    )
    assert queue.get_job(task).brief == "input"
    assert main(["doctor", "--binding", str(path)]) == 0
    info = json.loads(capsys.readouterr().out)
    assert info["preferences_sha256"] == digest(binding.preferences)
    assert info["native_history"] == "disable_requested"
    tools = DispatchTools(queue, profile, "summarize", binding)
    assert tools.dispatch_info()["preferences_sha256"] == info["preferences_sha256"]
    assert "style-marker" not in repr((info, binding, tools.dispatch_info()))
    (tmp_path / "preferences.json").write_text(
        json.dumps({"version": 1, "preferences": ["new-style"], "skills": []})
    )
    with pytest.raises(ValueError, match="binding_mismatch"):
        run_job(queue, task, read_binding(path))
    assert not queue.pools()
    run_job(queue, task, binding)
    assert queue.inspect(task)["state"] == "review"
    assert b"style-marker" not in queue.path.read_bytes()


@pytest.mark.parametrize("name", ["../prefs.json", "/etc/invalid", "sub/missing", None, "link"])
def test_refuse_external_or_linked_preferences(fixture, name):
    path, exe, config = fixture
    (path.parent / "link").symlink_to(path.parent / "preferences.json")
    config["preferences"] = name
    path.write_text(json.dumps(config))
    with pytest.raises(ValueError, match="invalid_preferences"):
        read_binding(path)


def test_session_secret_missing_and_echo_rejected(fixture, monkeypatch):
    path, exe, config = fixture
    binding = read_binding(path)
    exe.write_text(f"#!{sys.executable}\nimport os\nprint(os.environ['ANTHROPIC_API_KEY'])\n")
    # Match the startup allowance for the other Python CLI fixtures. This test
    # needs to observe the echoed value, even on a cold interpreter launch.
    kwargs = dict(timeout=5, cancelled=lambda: False, session=binding.session)
    result = run_cli(binding.argv, "hello", **kwargs)
    assert result.error == "invalid_output" and not result.artifact
    assert run_cli((*binding.argv, "--resume"), "", **kwargs).error == "invalid_command"
    monkeypatch.delenv(KEY)
    with pytest.raises(ValueError, match="missing_credential"):
        binding.preflight()
    assert run_cli(binding.argv, "", **kwargs).error == "missing_environment"


@pytest.mark.parametrize(
    "change",
    [
        {"client": "unknown"},
        {"client": []},
        {"extra": "--resume"},
        {"key_env": "HOME"},
        {"base_url": "http://localhost:9999"},
        {"base_url": "https://example.invalid/"},
        {"base_url": "http://example.invalid"},
        {"base_url": "https://user:x@example.invalid"},
        {"base_url": 123},
        {"base_url": "https://example.invalid?token=private"},
    ],
)
def test_invalid_presets_are_not_silently_generic(fixture, change):
    path, exe, config = fixture
    config["session"].update(change)
    path.write_text(json.dumps(config))
    with pytest.raises(ValueError):
        read_binding(path)


def test_disallow_extra_argv_and_env_and_malformed_model(fixture):
    path, exe, config = fixture
    for fields in ({"argv": [str(exe), "--resume"]}, {"env_names": []}, {"model": "--resume"}):
        path.write_text(json.dumps({**config, **fields}))
        with pytest.raises(ValueError):
            read_binding(path)


def test_directory_env_cannot_be_substituted_for_api_credential():
    for name in RESERVED | {"PATH", "PWD"}:
        with pytest.raises(ValueError):
            validate_api("https://example.invalid/v1/chat/completions", "model", name, 1)
        with pytest.raises(ValueError):
            ClientSession("claude", "https://example.invalid", name, "model")


@pytest.mark.parametrize(
    ("name", "expected"),
    [
        ("cli.binding.json", "901bdee2e7cb4f41536f0f74c10f9ea76059c5e1a943735bd63134f380084db5"),
        ("api.binding.json", "5f08ba5dbfd49e9b7fb44f696b2028b126798e9729b4d21df536d9278864d962"),
        (
            "session.binding.json",
            "434f17bc84c8ce33598281046c473111991a4a6711337f373313159b6ac22f75",
        ),
    ],
)
def test_existing_bindings_keep_fingerprint(name, expected):
    # Frozen with the c216c25 reader, independent of fields in today's dataclass.
    binding = read_binding(EXAMPLES / name)
    assert binding.fingerprint == expected
    if binding.kind == "cli" and binding.session is None:
        assert binding.session_info()["native_history"] == "unknown"


def test_codex_launcher_resolves_sibling_node_even_with_minimal_path(tmp_path, monkeypatch):
    prefix = tmp_path / "prefix"
    bin_dir = prefix / "bin"
    pkg_bin = prefix / "lib" / "node_modules" / "@openai" / "codex" / "bin"
    bin_dir.mkdir(parents=True, mode=0o755)
    pkg_bin.mkdir(parents=True, mode=0o755)

    # Fake `node` executable living in `<prefix>/bin/node` (outside pkg_bin & outside os.defpath)
    fake_node = bin_dir / "node"
    fake_node.write_text(f"#!{sys.executable}\nimport sys\nprint('codex-ok:' + sys.argv[1])\n")
    fake_node.chmod(0o755)

    launcher = pkg_bin / "codex.js"
    launcher.write_text("#!/usr/bin/env node\n")
    launcher.chmod(0o755)

    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    monkeypatch.setenv(KEY, SECRET)
    session = ClientSession("codex", "http://127.0.0.1:18765/v1", KEY, "test-model")
    argv, extra = session.launch(str(launcher), SECRET)
    assert str(bin_dir) in extra["PATH"].split(os.pathsep)
    assert 'approval_policy="never"' in argv

    result = run_cli((str(launcher),), "hello", timeout=5, cancelled=lambda: False, session=session)
    assert result.reported_success
    assert result.exit_code == 0
    assert f"codex-ok:{launcher}" in (result.artifact or "")


def test_trusted_paths_reject_writable_dirs_files_and_executable_dir(tmp_path, monkeypatch):
    directory = tmp_path / "bin"
    directory.mkdir(mode=0o700)
    assert sessions._trusted_bin_dir(str(directory)) == str(directory)
    directory.chmod(0o775)
    assert sessions._trusted_bin_dir(str(directory)) is None
    directory.chmod(0o700)

    prefix = tmp_path / "prefix"
    bin_dir = prefix / "bin"
    pkg_bin = prefix / "lib" / "node_modules" / "@openai" / "codex" / "bin"
    bin_dir.mkdir(parents=True, mode=0o755)
    pkg_bin.mkdir(parents=True, mode=0o755)
    node = bin_dir / "node"
    node.write_text("#!/bin/sh\n", encoding="utf-8")
    node.chmod(0o775)
    launcher = pkg_bin / "codex.js"
    launcher.write_text("#!/usr/bin/env node\n", encoding="utf-8")
    launcher.chmod(0o755)
    monkeypatch.setenv("PATH", "/usr/bin:/bin")
    assert str(bin_dir) not in sessions._trusted_node_dirs(str(launcher))
    node.chmod(0o755)
    assert str(bin_dir) in sessions._trusted_node_dirs(str(launcher))

    unsafe = tmp_path / "unsafe"
    unsafe.mkdir()
    unsafe.chmod(0o777)
    untrusted = unsafe / "codex.js"
    untrusted.write_text("#!/bin/sh\n", encoding="utf-8")
    untrusted.chmod(0o755)
    path_entries = sessions._codex_path(str(untrusted)).split(os.pathsep)
    assert str(unsafe) not in path_entries
    assert str(pkg_bin) in sessions._codex_path(str(launcher)).split(os.pathsep)
