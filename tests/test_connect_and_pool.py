"""Tests for one-command `connect`, independent v2 multi-route pool, and worker reporting."""

import hashlib
import io
import json
import os
import shlex
import stat
import subprocess
import sys
import time
from pathlib import Path

import pytest

from agent_dispatch import access, connect, mirage_setup
from agent_dispatch.cli import main
from agent_dispatch.private_files import encode_json, write_new

CODE = "0123456789abcdef01234567"
WORKER = Path(__file__).resolve().parents[1] / "integrations" / "mirage_worker.py"


def _issue_challenge(code: str = CODE, age: int = 0) -> dict[str, object]:
    root = access.directory()
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    policy = access.status()
    stamp = ""
    if policy["configured"]:
        info = (root / "dispatch-access.json").stat()
        stamp = f"{info.st_mtime_ns}:{info.st_ino}"
    source = [str(root.resolve()), stamp, policy["enabled"], policy["api"], policy["agents"]]
    data = {
        "code": code,
        "createdAt": time.time_ns() // 1_000_000 - age,
        "scope": hashlib.sha256(encode_json(source)).hexdigest(),
    }
    if os.name == "nt":
        from agent_dispatch.verification import _windows_scope

        mtime = info.st_mtime_ns if policy["configured"] else None
        data["scope"] = _windows_scope(str(root), mtime, policy) + ":" + "a" * 64
    path = root / "dispatch-verification.json"
    if path.exists():
        path.unlink()
    write_new(path, data)
    return data


def _make_fake_cli(path: Path) -> Path:
    path.write_text("#!/bin/sh\nexit 0\n", encoding="utf-8")
    os.chmod(path, 0o755)
    return path


def _sample_pool_payload(tmp_path: Path, *, with_cli: bool = True) -> dict[str, object]:
    routes: list[dict[str, object]] = [
        {
            "kind": "api",
            "upstreamId": "provider-a",
            "provider": "Provider A",
            "model": "demo/model-fast",
            "token": "mdp_" + "a" * 64,
            "routeKey": "1" * 64,
        },
        {
            "kind": "api",
            "upstreamId": "provider-b",
            "provider": "Provider B",
            "model": "demo/model-pro",
            "token": "mdp_" + "b" * 64,
            "routeKey": "2" * 64,
        },
    ]
    if with_cli and os.name == "posix":
        claude_bin = _make_fake_cli(tmp_path / "fake-claude")
        codex_bin = _make_fake_cli(tmp_path / "fake-codex")
        routes.append(
            {
                "kind": "cli",
                "client": "claude",
                "executable": str(claude_bin),
                "upstreamId": "provider-a",
                "provider": "Claude Code",
                "model": "demo/model-fast",
                "token": "mdp_" + "c" * 64,
                "routeKey": "3" * 64,
            }
        )
        routes.append(
            {
                "kind": "cli",
                "client": "codex",
                "executable": str(codex_bin),
                "upstreamId": "provider-a",
                "provider": "Codex CLI",
                "model": "demo/model-fast",
                "token": "mdp_" + "d" * 64,
                "routeKey": "4" * 64,
            }
        )
    return {
        "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
        "capabilities": ["summarize", "review", "extract"],
        "limit": 150,
        "adaptive": True,
        "routes": routes,
    }


def test_connect_installs_skills_aligns_cli_and_verifies(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    (home / ".claude").mkdir(mode=0o700)
    (home / ".codex").mkdir(mode=0o700)
    (home / ".local" / "bin").mkdir(parents=True, mode=0o700)

    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    monkeypatch.setenv("CLAUDECODE", "1")

    # Sync pool first so connect reports pool routes & capabilities.
    mirage_setup.sync_pool(_sample_pool_payload(tmp_path, with_cli=False))

    # Create managed CLI entrypoint under MIRAGE_DATA_DIR/bin/agent-dispatch.
    bin_dir = data_dir / "bin"
    bin_dir.mkdir(mode=0o700)
    if os.name == "nt":
        managed_cli = bin_dir / "agent-dispatch.cmd"
        managed_cli.write_text("@echo off\r\nexit /b 0\r\n", encoding="utf-8")
    else:
        managed_cli = _make_fake_cli(bin_dir / "agent-dispatch")

    _issue_challenge(CODE)
    rc = main(["connect", "--code", CODE])
    assert rc == 0
    receipt = json.loads(capsys.readouterr().out)

    assert receipt["connected"] is True
    assert receipt["verified"] is True
    assert receipt["allowed"] is True
    assert receipt["agent"] == "claude"
    assert receipt["adaptive"] is True
    assert receipt["cli"] == str(managed_cli)
    assert receipt["external"] == ["extract", "review", "summarize"]
    assert len(receipt["routes"]) == 2
    assert (home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md").is_file()
    assert (home / ".codex" / "skills" / "agent-dispatch" / "SKILL.md").is_file()
    skill_text = (home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    assert str(managed_cli) in skill_text
    assert str(data_dir / "dispatch-project") in skill_text
    assert "`docs`" in skill_text and "`review`" in skill_text
    assert "--type vision" not in skill_text
    assert "inspect <task_id> --show-artifact" in skill_text

    if os.name == "posix":
        assert receipt["cli_linked"] is True
        link = home / ".local" / "bin" / "agent-dispatch"
        assert link.is_symlink()
        assert os.readlink(link) == str(managed_cli)


def test_connect_windows_prefers_cmd_entrypoint_and_powershell_commands(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    (home / ".claude").mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    bin_dir = data_dir / "bin"
    bin_dir.mkdir(parents=True, mode=0o700)
    cmd = bin_dir / "agent-dispatch.cmd"
    cmd.write_text('@echo off\r\n"worker.exe" --cli %*\r\n', encoding="utf-8")
    monkeypatch.setattr(connect, "_is_windows", lambda: True)

    result = connect.connect(install_skills=True, align_cli=False)

    assert result["connected"] is True
    assert result["cli"] == str(cmd)
    assert result["usage"].startswith('\'{"b":2,"a":1}\' | & \'')
    assert str(cmd) in result["usage"]
    skill = (home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    assert f"& '{cmd}'" in skill
    assert "printf" not in skill
    assert "尚未初始化默认调度项目" in skill
    assert "--workspace" not in skill
    assert "inspect <task_id>" not in skill


def test_connect_frozen_worker_fallback_keeps_cli_flag(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    data_dir.mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    exe = tmp_path / "mirage-dispatch"
    exe.write_text("", encoding="utf-8")
    monkeypatch.setattr(connect, "_is_windows", lambda: False)
    monkeypatch.setattr(connect.sys, "frozen", True, raising=False)
    monkeypatch.setattr(connect.sys, "executable", str(exe))

    result = connect.connect(install_skills=False, align_cli=False)

    assert result["cli"] == str(exe.resolve())
    assert f"{shlex.quote(str(exe.resolve()))} --cli" in result["usage"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX control characters in path")
def test_connect_rejects_control_characters_in_paths(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage\ndata"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    bin_dir = data_dir / "bin"
    bin_dir.mkdir(parents=True, mode=0o700)
    _make_fake_cli(bin_dir / "agent-dispatch")

    with pytest.raises(ValueError, match="invalid_connect_path"):
        connect.connect(install_skills=True, align_cli=False)


@pytest.mark.skipif(os.name != "posix", reason="POSIX shell quoting")
def test_connect_quotes_posix_paths_with_single_quotes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mi'rage data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    (home / ".claude").mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    mirage_setup.sync_pool(_sample_pool_payload(tmp_path, with_cli=False))
    bin_dir = data_dir / "bin"
    bin_dir.mkdir(mode=0o700)
    cli = _make_fake_cli(bin_dir / "agent-dispatch")

    result = connect.connect(install_skills=True, align_cli=False)

    assert result["cli"] == str(cli)
    skill = (home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md").read_text(
        encoding="utf-8"
    )
    assert shlex.quote(str(cli)) in skill
    assert shlex.quote(str(data_dir / "dispatch-project")) in skill


@pytest.mark.skipif(os.name != "posix", reason="POSIX permissions")
def test_connect_rejects_writable_home_and_skill_symlinks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    data_dir.mkdir(mode=0o700)
    (data_dir / "bin").mkdir(mode=0o700)
    _make_fake_cli(data_dir / "bin" / "agent-dispatch")
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    claude = home / ".claude"
    claude.mkdir(mode=0o700)
    outside = tmp_path / "outside"
    outside.mkdir(mode=0o700)
    (home / ".codex").symlink_to(outside, target_is_directory=True)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))

    home.chmod(0o770)
    assert connect.connect(install_skills=True, align_cli=False)["skills_installed"] == []
    home.chmod(0o700)

    target_dir = claude / "skills" / "agent-dispatch"
    target_dir.mkdir(parents=True, mode=0o755)
    victim = tmp_path / "victim.txt"
    victim.write_text("safe", encoding="utf-8")
    (target_dir / ".SKILL.md.tmp").symlink_to(victim)
    (target_dir / "SKILL.md").symlink_to(victim)

    result = connect.connect(install_skills=True, align_cli=False)
    assert result["skills_installed"] == []
    assert victim.read_text(encoding="utf-8") == "safe"
    assert not (outside / "skills" / "agent-dispatch" / "SKILL.md").exists()


@pytest.mark.skipif(os.name != "posix", reason="POSIX permissions")
def test_connect_rejects_symlinked_local_bin_and_file_skill_target(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    data_dir.mkdir(mode=0o700)
    (data_dir / "bin").mkdir(mode=0o700)
    _make_fake_cli(data_dir / "bin" / "agent-dispatch")
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    outside = tmp_path / "outside-bin"
    outside.mkdir(mode=0o700)
    (home / ".local").mkdir(mode=0o700)
    (home / ".local" / "bin").symlink_to(outside, target_is_directory=True)
    skill_target = home / ".claude" / "skills" / "agent-dispatch"
    skill_target.parent.mkdir(parents=True, mode=0o700)
    skill_target.write_text("not a directory", encoding="utf-8")
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))

    result = connect.connect(install_skills=True, align_cli=True)

    assert result["cli_linked"] is False
    assert result["skills_installed"] == []
    assert not (outside / "agent-dispatch").exists()
    assert skill_target.read_text(encoding="utf-8") == "not a directory"


def test_connect_respects_host_config_dirs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    data_dir = tmp_path / "mirage-data"
    data_dir.mkdir(mode=0o700)
    (data_dir / "bin").mkdir(mode=0o700)
    _make_fake_cli(data_dir / "bin" / "agent-dispatch")
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    claude_dir = tmp_path / "custom-claude"
    claude_dir.mkdir(mode=0o700)
    codex_dir = tmp_path / "custom-codex"
    codex_dir.mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", str(claude_dir))
    monkeypatch.setenv("CODEX_HOME", str(codex_dir))

    result = connect.connect(install_skills=True, align_cli=False)

    assert result["skills_installed"]
    assert (claude_dir / "skills" / "agent-dispatch" / "SKILL.md").is_file()
    assert (codex_dir / "skills" / "agent-dispatch" / "SKILL.md").is_file()
    assert not (home / ".claude").exists()

    monkeypatch.setenv("CLAUDE_CONFIG_DIR", "relative")
    with pytest.raises(ValueError, match="invalid_connect_config_dir"):
        connect.connect(install_skills=True, align_cli=False)


def test_connect_skill_reflects_grants_and_sync_refreshes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    (home / ".claude").mkdir(mode=0o700)
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))

    first = mirage_setup.sync_pool(
        {
            "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
            "capabilities": ["code", "patch", "vision", "frontend"],
            "limit": 100,
            "adaptive": False,
            "routes": [
                {
                    "id": "mirage-code-01",
                    "kind": "api",
                    "upstreamId": "provider-a",
                    "provider": "Provider A",
                    "model": "demo/model-fast",
                    "token": "mdp_" + "1" * 64,
                    "routeKey": "a" * 64,
                    "capabilities": ["code", "patch"],
                    "priority": 1,
                },
                {
                    "id": "mirage-vision-01",
                    "kind": "api",
                    "upstreamId": "provider-a",
                    "provider": "Provider A",
                    "model": "demo/model-vision",
                    "token": "mdp_" + "2" * 64,
                    "routeKey": "b" * 64,
                    "capabilities": ["vision"],
                    "priority": 2,
                },
            ],
        }
    )
    assert sorted(first["external"]) == ["code", "patch", "vision"]
    connect.connect(install_skills=True, align_cli=False)
    skill_file = home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md"
    skill = skill_file.read_text(encoding="utf-8")
    assert "`code`" in skill and "`mirage-code-01`" in skill
    assert "`vision`" in skill and "--workspace <dir> --brief" in skill
    assert "frontend" not in skill
    assert "`docs`" not in skill

    second = mirage_setup.sync_pool(
        {
            "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
            "capabilities": ["frontend"],
            "limit": 100,
            "adaptive": False,
            "routes": [
                {
                    "id": "mirage-frontend-01",
                    "kind": "api",
                    "upstreamId": "provider-b",
                    "provider": "Provider B",
                    "model": "demo/model-frontend",
                    "token": "mdp_" + "3" * 64,
                    "routeKey": "c" * 64,
                    "capabilities": ["frontend"],
                    "priority": 1,
                }
            ],
        }
    )
    assert second["external"] == ["frontend"]
    refreshed = skill_file.read_text(encoding="utf-8")
    assert "`frontend`" in refreshed and "`mirage-frontend-01`" in refreshed
    assert "`code`" not in refreshed and "`mirage-code-01`" not in refreshed
    assert "`vision`" not in refreshed
    assert "--workspace" not in refreshed


@pytest.mark.skipif(os.name != "posix", reason="POSIX executable permissions")
def test_sync_pool_rejects_untrusted_cli_executables(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    safe_dir = tmp_path / "safe-bin"
    safe_dir.mkdir(mode=0o700)
    exe = _make_fake_cli(safe_dir / "fake-claude")

    def payload() -> dict[str, object]:
        return {
            "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
            "capabilities": ["summarize"],
            "limit": 100,
            "adaptive": False,
            "routes": [
                {
                    "kind": "cli",
                    "client": "claude",
                    "executable": str(exe),
                    "upstreamId": "provider-a",
                    "provider": "Claude Code",
                    "model": "demo/model-fast",
                    "token": "mdp_" + "1" * 64,
                    "routeKey": "a" * 64,
                }
            ],
        }

    result = mirage_setup.sync_pool(payload())
    assert len(result["routes"]) == 1
    project, _, _ = mirage_setup.bound_project(str(data_dir / "dispatch-project"), None)
    resource = project.root / project.generation / "resource-01.json"
    assert json.loads(resource.read_text(encoding="utf-8"))["argv"] == [str(exe.resolve())]

    exe.chmod(0o775)
    with pytest.raises(ValueError, match="invalid_personal_request"):
        mirage_setup.sync_pool(payload())
    exe.chmod(0o755)

    safe_dir.chmod(0o777)
    with pytest.raises(ValueError, match="invalid_personal_request"):
        mirage_setup.sync_pool(payload())
    safe_dir.chmod(0o700)

    exe.chmod(0o4755)
    with pytest.raises(ValueError, match="invalid_personal_request"):
        mirage_setup.sync_pool(payload())
    exe.chmod(0o755)
    assert mirage_setup.sync_pool(payload())["routes"]


@pytest.mark.skipif(os.name != "posix", reason="POSIX directory permissions")
def test_sync_pool_requires_private_data_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    data_dir.mkdir(mode=0o700)
    data_dir.chmod(0o755)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    with pytest.raises(ValueError, match="invalid_project"):
        mirage_setup.sync_pool(_sample_pool_payload(tmp_path, with_cli=False))
    data_dir.chmod(0o700)
    assert mirage_setup.sync_pool(_sample_pool_payload(tmp_path, with_cli=False))["routes"]


def test_connect_rejects_bad_code_without_side_effects(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    (home / ".claude").mkdir(mode=0o700)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    _issue_challenge(CODE)

    with pytest.raises(ValueError, match="dispatch_verification_invalid"):
        connect.connect(code="deadbeefdeadbeefdeadbeef")

    assert not (home / ".claude" / "skills" / "agent-dispatch" / "SKILL.md").exists()


def test_connect_never_overwrites_regular_local_bin_and_respects_kill_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "user-home"
    home.mkdir(mode=0o700)
    local_bin = home / ".local" / "bin"
    local_bin.mkdir(parents=True, mode=0o700)
    operator_bin = local_bin / "agent-dispatch"
    operator_bin.write_text("#!/bin/sh\necho custom\n", encoding="utf-8")
    os.chmod(operator_bin, 0o755)

    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    monkeypatch.setenv("AGENT_DISPATCH_CONNECT_HOME", str(home))
    data_dir.mkdir(mode=0o700)
    (data_dir / "bin").mkdir(mode=0o700)
    _make_fake_cli(data_dir / "bin" / "agent-dispatch")
    write_new(
        data_dir / "dispatch-access.json",
        {"version": 1, "enabled": False, "api": True, "agents": True},
    )

    result = connect.connect()
    assert result["allowed"] is False
    assert result["cli_linked"] is False
    assert not operator_bin.is_symlink()
    assert "echo custom" in operator_bin.read_text(encoding="utf-8")
    # Fallback skill installed under ~/.agents/skills/agent-dispatch when no known host dirs exist.
    assert (home / ".agents" / "skills" / "agent-dispatch" / "SKILL.md").is_file()


def test_sync_pool_v2_authorizes_api_and_cli_preserves_db_and_obeys_kill_switch(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))

    payload = _sample_pool_payload(tmp_path, with_cli=True)
    result = mirage_setup.sync_pool(payload)
    assert result["adaptive"] is True
    assert len(result["routes"]) == (4 if os.name == "posix" else 2)

    project_dir = data_dir / "dispatch-project"
    key_file = data_dir / "dispatch-personal-key.json"
    if os.name == "posix":
        assert stat.S_IMODE(key_file.lstat().st_mode) == 0o600

    # Auto-authorization binds MIRAGE_DISPATCH_POOL_KEY_01.. cleanly and clears afterwards.
    bound_keys = mirage_setup.authorize_project_env(project_dir)
    expected_count = 4 if os.name == "posix" else 2
    assert bound_keys == [f"MIRAGE_DISPATCH_POOL_KEY_{i:02}" for i in range(1, expected_count + 1)]
    assert os.environ["MIRAGE_DISPATCH_POOL_KEY_01"] == "mdp_" + "a" * 64
    mirage_setup.clear_authorized_env(bound_keys)
    assert "MIRAGE_DISPATCH_POOL_KEY_01" not in os.environ

    # Run a local 0-token task against dispatch-project to populate jobs.sqlite3.
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b'{"b":2,"a":1}')))
    assert main(["--project", str(project_dir), "ask", "--type", "json", "--key", "pool-keep"]) == 0
    ask_out = json.loads(capsys.readouterr().out)
    assert ask_out["state"] == "accepted"
    assert (project_dir / "jobs.sqlite3").is_file()

    # Re-syncing pool to empty routes (local-only mode) must preserve jobs.sqlite3 history.
    empty = mirage_setup.sync_pool(
        {
            "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
            "capabilities": [],
            "limit": 10,
            "adaptive": False,
            "routes": [],
        }
    )
    assert empty["routes"] == []
    assert (project_dir / "jobs.sqlite3").is_file()

    # Turning global kill switch OFF must immediately reject CLI dispatch jobs.
    write_new(
        data_dir / "dispatch-access.json",
        {"version": 1, "enabled": False, "api": True, "agents": True},
    )
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(b'{"z":9}')))
    rc = main(["--project", str(project_dir), "ask", "--type", "json", "--key", "blocked-1"])
    assert rc != 0
    err = json.loads(capsys.readouterr().err)
    assert err["error"] == "dispatch_disabled"


def test_worker_sync_pool_cli_forwarding_and_pool_report(tmp_path: Path) -> None:
    data_dir = tmp_path / "mirage-data"
    home = tmp_path / "home"
    home.mkdir(mode=0o700)
    env = {
        **os.environ,
        "MIRAGE_DATA_DIR": str(data_dir),
        "AGENT_DISPATCH_CONNECT_HOME": str(home),
        "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
        "PYTHONIOENCODING": "cp1252",
    }

    # 1. --sync-pool via worker
    sync_proc = subprocess.run(
        [sys.executable, str(WORKER), "--sync-pool"],
        input=json.dumps(_sample_pool_payload(tmp_path, with_cli=False)),
        encoding="utf-8",
        capture_output=True,
        env=env,
        check=True,
    )
    sync_res = json.loads(sync_proc.stdout)
    assert len(sync_res["routes"]) == 2
    project_dir = data_dir / "dispatch-project"

    # 2. --cli forwarding executes local ask task against dispatch-project
    ask_proc = subprocess.run(
        [
            sys.executable,
            str(WORKER),
            "--cli",
            "--project",
            str(project_dir),
            "ask",
            "--type",
            "json",
            "--key",
            "worker-cli-1",
        ],
        input='{"k":1,"a":2}',
        encoding="utf-8",
        capture_output=True,
        env=env,
        check=True,
    )
    ask_res = json.loads(ask_proc.stdout)
    assert ask_res["state"] == "accepted"

    # 3. Worker page/get/pool_report on dispatch-project/jobs.sqlite3 (one-shot stdin frame)
    db_path = str(project_dir / "jobs.sqlite3")

    def call_worker(payload: dict[str, object]) -> dict[str, object]:
        proc = subprocess.run(
            [sys.executable, str(WORKER)],
            input=json.dumps(payload),
            encoding="utf-8",
            capture_output=True,
            env=env,
            check=True,
            timeout=15,
        )
        return json.loads(proc.stdout)

    page_reply = call_worker({"op": "page", "db": db_path, "filter": "all", "offset": 0})
    report_reply = call_worker({"op": "pool_report", "db": db_path, "days": 7})

    assert page_reply["ok"] is True
    assert page_reply["result"]["total"] == 1
    item = page_reply["result"]["items"][0]
    assert item["id"] == ask_res["task_id"]
    assert item["kind"] == "json"
    assert item["state"] == "accepted"

    assert report_reply["ok"] is True
    report = report_reply["result"]
    assert report["days"] == 7
    assert report["savings"]["tasks"] == 1
    assert isinstance(report["profiles"], list)
    assert isinstance(report["errors"], list)
    assert isinstance(report["remedies"], dict)
    assert "rules" in report["remedies"]


def test_sync_pool_restricts_vision_to_api_routes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))

    # 1. Mixed API + CLI routes with vision enabled -> vision granted via API, excluded from CLI rows
    mixed = _sample_pool_payload(tmp_path, with_cli=True)
    mixed["capabilities"] = ["summarize", "patch", "vision"]
    mixed_res = mirage_setup.sync_pool(mixed)
    assert "vision" in mixed_res["external"]
    project, _, _ = mirage_setup.bound_project(str(data_dir / "dispatch-project"), None)
    assert project.registry is not None
    for row in project.registry.routes.values():
        if row["kind"] == "api":
            assert "vision" in row["capabilities"]
        else:
            assert "vision" not in row["capabilities"]

    # 2. CLI-only routes with vision requested -> vision omitted from grants, non-vision still active
    if os.name == "posix":
        cli_only = {
            **mixed,
            "routes": [r for r in mixed["routes"] if r["kind"] == "cli"],
        }
        cli_res = mirage_setup.sync_pool(cli_only)
        assert "vision" not in cli_res["external"]
        assert "summarize" in cli_res["external"]

        # 3. CLI-only routes with ONLY vision -> produces empty grants cleanly without failing
        vision_only_cli = {**cli_only, "capabilities": ["vision"]}
        empty_res = mirage_setup.sync_pool(vision_only_cli)
        assert empty_res["external"] == []
        assert empty_res["routes"] == []


def test_sync_pool_per_lane_route_capabilities_and_priorities(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))

    res = mirage_setup.sync_pool(
        {
            "endpoint": "http://127.0.0.1:18765/v1/chat/completions",
            "capabilities": ["docs", "summarize", "frontend", "code", "patch", "review", "vision"],
            "limit": 500,
            "adaptive": True,
            "routes": [
                {
                    "id": "mirage-docs-01",
                    "kind": "api",
                    "upstreamId": "mimo",
                    "provider": "MiMo",
                    "model": "mimo-v2.6-pro",
                    "token": "mdp_" + "1" * 64,
                    "routeKey": "a" * 64,
                    "capabilities": ["docs", "summarize"],
                    "priority": 1,
                },
                {
                    "id": "mirage-frontend-01",
                    "kind": "api",
                    "upstreamId": "minimax",
                    "provider": "MiniMax M4",
                    "model": "MiniMax-M4",
                    "token": "mdp_" + "2" * 64,
                    "routeKey": "b" * 64,
                    "capabilities": ["frontend"],
                    "priority": 1,
                },
                {
                    "id": "mirage-code-01",
                    "kind": "api",
                    "upstreamId": "deepseek",
                    "provider": "DeepSeek",
                    "model": "deepseek-flash",
                    "token": "mdp_" + "3" * 64,
                    "routeKey": "c" * 64,
                    "capabilities": ["code", "patch"],
                    "priority": 1,
                },
            ],
        }
    )
    assert sorted(res["external"]) == ["code", "docs", "frontend", "patch", "summarize"]
    project, _, _ = mirage_setup.bound_project(str(data_dir / "dispatch-project"), None)
    assert project.registry is not None
    assert project.registry.routes["mirage-docs-01"]["capabilities"] == ["docs", "summarize"]
    assert project.registry.routes["mirage-frontend-01"]["capabilities"] == ["frontend"]
    assert project.registry.routes["mirage-code-01"]["capabilities"] == ["code", "patch"]
    # Hard isolation: MiMo never receives `frontend`, and unbacked `review`/`vision` are not granted.
    assert "frontend" not in project.registry.routes["mirage-docs-01"]["capabilities"]
    assert "vision" not in project.grants
    assert "review" not in project.grants


def test_sync_pool_updates_existing_queue_limits_without_pool_limits_changed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sqlite3
    from contextlib import closing

    from agent_dispatch.queue import Queue

    data_dir = tmp_path / "mirage-data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data_dir))
    payload = _sample_pool_payload(tmp_path, with_cli=False)
    mirage_setup.sync_pool(payload)

    project_dir = data_dir / "dispatch-project"
    db_path = project_dir / "jobs.sqlite3"
    # Seed an older queue DB carrying legacy max_parallel=2, max_attempts=500.
    Queue(db_path)
    with closing(sqlite3.connect(db_path)) as db:
        db.execute("UPDATE pools SET max_parallel=2,max_attempts=500 WHERE pool='mirage-pool'")
        db.commit()

    # Re-syncing with an updated operator limit must align pools cleanly.
    payload["limit"] = 900
    mirage_setup.sync_pool(payload)
    with closing(sqlite3.connect(db_path)) as db:
        row = db.execute(
            "SELECT max_parallel, max_attempts FROM pools WHERE pool='mirage-pool'"
        ).fetchone()
    assert row == (6, 900)


def test_desktop_sync_transaction(tmp_path, monkeypatch):
    import sqlite3
    from contextlib import closing

    home = tmp_path / "private"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(home))
    payload = _sample_pool_payload(tmp_path, with_cli=False)
    desktop = {k: payload[k] for k in ("adaptive", "limit", "capabilities")}
    sync = mirage_setup.sync_pool
    pin = sync(dict(payload, desktop=desktop))["pin"]
    check = dict(verify=pin, desktop=desktop)
    assert sync(check)["effectiveLimit"] == 150
    root = home / "dispatch-project"
    files = mirage_setup._pool_files(root)
    before = [p.read_bytes() for p in files]
    change = dict(payload, desktop=dict(desktop, limit=7), limit=7, explicit=True)
    connect = sqlite3.connect

    def fast(path, **kwargs):
        return connect(path, **dict(kwargs, timeout=0.01))

    with closing(connect(root / "jobs.sqlite3")) as db:
        row = db.execute("SELECT max_parallel,max_attempts FROM pools").fetchone()
        assert row == (6, 150)
        db.execute("BEGIN IMMEDIATE")
        with monkeypatch.context() as patch:
            patch.setattr(sqlite3, "connect", fast)
            with pytest.raises(sqlite3.OperationalError, match="locked"):
                sync(change)
        db.rollback()
        assert [p.read_bytes() for p in files] == before
        write = mirage_setup._atomic_write_private

        def interrupt(path, value):
            if path == files[2]:
                raise KeyboardInterrupt
            write(path, value)

        with monkeypatch.context() as patch:
            patch.setattr(mirage_setup, "_atomic_write_private", interrupt)
            with pytest.raises(KeyboardInterrupt):
                sync(change)
        assert [p.read_bytes() for p in files] == before
        assert sync(check)["effectiveLimit"] == 150
        pending = root / ".pool-pending"
        snapshot = [b.hex() for b in before]
        write(pending, dict(generation="never-committed", before=snapshot))
        write(files[0], {})
        sync({"recover": True})
        assert [p.read_bytes() for p in files] == before
        result = sync(change)
        current = json.loads(files[0].read_bytes())["generation"]
        write(pending, dict(generation=current, before=snapshot))
        sync({"recover": True})
        verified = dict(verify=result["pin"], desktop=change["desktop"])
        assert sync(verified)["effectiveLimit"] == 7
        with pytest.raises(ValueError):
            sync(dict(verified, desktop=dict(change["desktop"], capabilities=[])))
        db.execute("UPDATE pools SET max_attempts=99")
        db.commit()
        with pytest.raises(ValueError):
            sync(verified)


@pytest.mark.skipif(os.name != "posix", reason="POSIX directory alias fixture")
def test_managed_parent_alias_preserves_canonical_pin_and_rejects_linked_project(
    tmp_path, monkeypatch
):
    physical = tmp_path / "physical"
    physical.mkdir(mode=0o700)
    alias = tmp_path / "alias"
    alias.symlink_to(physical, target_is_directory=True)
    data = alias / "data"
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(data))
    receipt = mirage_setup.sync_pool(_sample_pool_payload(tmp_path, with_cli=False))
    root, pin = receipt["root"], receipt["pin"]
    assert root == str(physical.resolve() / "data" / "dispatch-project")
    project, _, actual_pin = mirage_setup.bound_project(root, pin)
    assert actual_pin == pin and str(project.root) == root
    with pytest.raises(ValueError, match="^invalid_project$"):
        mirage_setup.bound_project(str(data / "dispatch-project"), pin)
    leaf = tmp_path / "linked-project"
    leaf.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError, match="^invalid_project$"):
        mirage_setup.bound_project(str(leaf), pin)


def test_fresh_pool_fences_both_previously_authorized_claims(tmp_path, monkeypatch):
    import asyncio
    from threading import Barrier

    from agent_dispatch import worker
    from agent_dispatch.execution import Execution
    from agent_dispatch.project_bridge import ProjectTools
    from agent_dispatch.queue import Queue

    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path / "private"))
    payload = dict(_sample_pool_payload(tmp_path, with_cli=False), limit=5)
    desktop = {k: payload[k] for k in ("adaptive", "limit", "capabilities")}
    sync = mirage_setup.sync_pool
    first = sync(dict(payload, desktop=desktop))
    root = first["root"]
    queue = Queue(Path(root) / "jobs.sqlite3")
    latest = {}
    calls = []

    def fake_api(endpoint, model, key_env, prompt, **kwargs):
        calls.append(prompt)
        return Execution("ok", reported_success=True, model=model)

    def lower_limit():
        updated = dict(desktop, limit=1)
        latest.update(sync(dict(payload, desktop=updated, limit=1, explicit=True)))
        assert sync(dict(verify=latest["pin"], desktop=updated))["effectiveLimit"] == 1

    # Both calls have completed binding preflight. Neither has entered the writer lock.
    barrier = Barrier(2, action=lower_limit, timeout=15)
    original = queue.claim

    def gated(task, limits, **kwargs):
        assert limits.max_attempts == 5
        barrier.wait()
        return original(task, limits, **kwargs)

    def prepare(receipt, prefix):
        project, _, pin = mirage_setup.bound_project(root, receipt["pin"])
        keys = mirage_setup.authorize_personal(project, pin)
        tools = ProjectTools(project, queue, ("summarize",))
        ids = [tools.submit_task("summarize", prefix + k, k)["task_id"] for k in ("a", "b")]
        return keys, tools, ids

    monkeypatch.setattr(worker, "run_api", fake_api)
    keys, old, tasks = prepare(first, "old")

    async def race():
        return await asyncio.gather(*(old.run_task(t) for t in tasks), return_exceptions=True)

    try:
        with monkeypatch.context() as patch:
            patch.setattr(queue, "claim", gated)
            errors = asyncio.run(race())
        for error in errors:
            assert isinstance(error, ValueError) and str(error) == "pool_limits_changed"
        assert not calls and all(not queue.inspect(t)["attempts"] for t in tasks)
        assert queue.pools()[0]["reserved_total"] == 0
        keys, new, (a, b) = prepare(latest, "new")
        assert asyncio.run(new.run_task(a))["state"] == "review"
        with pytest.raises(ValueError, match="^pool_exhausted$"):
            asyncio.run(new.run_task(b))
        assert calls == ["a"]
        row = queue.pools()[0]
        assert row["max_attempts"] == row["reserved_total"] == 1
        check = dict(verify=latest["pin"], desktop=dict(desktop, limit=1))
        assert sync(check)["effectiveLimit"] == 1
    finally:
        mirage_setup.clear_authorized_env(keys)


def test_legacy_missing_pool_is_not_verified_until_resync(tmp_path, monkeypatch):
    from agent_dispatch.queue import Queue

    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path / "private"))
    payload = _sample_pool_payload(tmp_path, with_cli=False)
    sync = mirage_setup.sync_pool
    first = sync(payload)
    queue = Queue(Path(first["root"]) / "jobs.sqlite3")
    with queue._connect(write=True) as db:
        assert db.execute("DELETE FROM pools WHERE pool='mirage-pool'").rowcount == 1
    with pytest.raises(ValueError, match="^personal_project_invalid$"):
        sync({"verify": first["pin"]})
    assert not queue.pools()
    result = sync(payload)
    assert sync({"verify": result["pin"]})["effectiveLimit"] == 150
    assert queue.pools()[0]["reserved_total"] == 0
