"""No account, external requests, personal preferences or real CLI are used here."""

import io
import json
import os
import sys
from pathlib import Path

import pytest

from agent_dispatch import project_wizard
from agent_dispatch.cli import main
from agent_dispatch.project import load_project


@pytest.fixture
def run(tmp_path, monkeypatch, capfd):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setenv("EXAMPLE_KEY", "fictional-secret")
    monkeypatch.setattr("shutil.which", lambda _: None)
    monkeypatch.setattr("agent_dispatch.discovery._request", lambda *a, **k: pytest.fail("network"))
    monkeypatch.setattr("agent_dispatch.worker.run_api", lambda *a, **k: pytest.fail("model"))
    monkeypatch.setattr("agent_dispatch.research._interactive", lambda: False)

    def call(*switches, data="", tty=False, error=None):
        monkeypatch.setattr(project_wizard, "_interactive", lambda: tty)
        monkeypatch.setattr("sys.stdin", io.StringIO(data))
        result = main(["init", *switches])
        out, err = capfd.readouterr()
        assert "fictional-secret" not in out + err
        if error:
            assert not out and result == 2
            assert json.loads(err.splitlines()[-1]) == {"error": error}
            return None, err
        assert result == 0, err
        return json.loads(out), err

    return call


def binding():
    return load_project(Path(".agent-dispatch"))


def test_interactive_local_guide_only_on_terminal(run, monkeypatch):
    monkeypatch.delenv("AGENT_DISPATCH_RESEARCH", raising=False)
    value, msg = run(tty=True)
    assert value["saved"] and not value["types"]
    assert "demo --scenario recover" in msg and "init --add --wizard" in msg
    assert "research progress" in msg
    assert not Path("settings").exists()


def test_headless_local_bootstrap_preserves_json(run):
    value, msg = run()
    assert not msg and value["saved"]
    assert set(value["local"]) == {"count", "sha256", "json", "unique-lines"}


API = "deepseek\nEXAMPLE_KEY\nn\nfictional\ndemo\nextract\n6\n"


def test_returning_to_local_keeps_generation_and_external_policy(run):
    before, _ = run("--wizard", data=API)
    saved = binding()
    after, msg = run("--add", "--wizard", data="\n")
    assert not after["saved"] and after["generation"] == before["generation"]
    assert "不撤销授权" in msg and binding() == saved
    assert after["types"] == before["types"]


def test_repeated_provider_no_collision_or_reassignment(run):
    run("--wizard", data=API)
    new, msg = run(
        "--wizard", "--add", data=API.replace("fictional", "another").replace("6\n", "\n")
    )
    assert new["types"]["extract"]["pool"] == "demo"
    assert "追加资源不重置用量" in msg
    assert set(binding().registry.entries) == {"deepseek-01", "deepseek-2-01"}
    new, msg = run("--wizard", "--add", data=API.replace("demo", "other"))
    assert "保留原映射" in msg and new["types"]["extract"]["pool"] == "demo"
    run("--add", "--revoke", "extract")
    revoked, msg = run("--wizard", "--add", data=API.replace("demo", "unused"))
    assert not revoked["types"] and "撤销状态" in msg


def test_cancel_external_setup_keeps_original_and_discards_staging(run):
    before, _ = run()
    old = binding()
    previous = list(old.root.iterdir())
    _, msg = run("--add", "--wizard", data=API + "\n", tty=True, error="setup_cancelled")
    assert "不试跑模型" in msg
    assert binding().generation == before["generation"] and list(old.root.iterdir()) == previous


def test_manual_after_catalog_failure_and_retry_invalid_values(run, monkeypatch):
    monkeypatch.setattr(
        project_wizard,
        "discover_provider",
        lambda *a: {"error": "missing_credential", "models": []},
    )
    monkeypatch.delenv("EXAMPLE_KEY")
    data = "unlisted\ndeepseek\nKEY=do-not-echo\nEXAMPLE_KEY\ny\nwrong id\nmodel-a，model-b\nbad alias\ndemo\ncount\nextract\n0\n6\ny\n"
    result, msg = run("--wizard", data=data, tty=True)
    assert "do-not-echo" not in msg
    assert "模型目录" in msg and "可手填" in msg and "未获得凭据" in msg
    assert result["types"]["extract"]["pool"] == "demo" and not result["live_probe"]
    assert [r.model for r in binding().registry.entries.values()] == ["model-a", "model-b"]


def test_catalog_indices_are_bounded_and_literal_id_is_available(run, monkeypatch):
    monkeypatch.setattr(
        project_wizard, "discover_provider", lambda *a: {"models": ["fake-safe", "bad\x1b"]}
    )
    answers = "deepseek\nEXAMPLE_KEY\ny\n2\n1,=2\ndemo\nextract\n6\ny\n"
    run("--wizard", data=answers, error="invalid_model_index")
    assert not Path(".agent-dispatch/agent.json").exists()
    _, msg = run("--wizard", data=answers, tty=True)
    assert "bad\x1b" not in msg and "请核对序号" in msg
    assert [r.model for r in binding().registry.entries.values()] == ["fake-safe", "2"]


def test_pool_limits_cannot_change_and_partial_input_never_publishes(run):
    run("--wizard", data=API)
    before = binding()
    run("--wizard", "--add", data=API.replace("6\n", "7\n"), error="pool_limits_changed")
    run("--wizard", "--add", "--max-parallel", "2", data=API, error="pool_limits_changed")
    run("--wizard", "--add", data=API, tty=True, error="choice_required")
    assert binding() == before


@pytest.mark.skipif(os.name != "posix", reason="POSIX managed clients")
@pytest.mark.parametrize("choice,scope", [("1", "brief"), ("2", "inherit"), ("", "brief")])
def test_client_describes_choice_including_context_cost(run, monkeypatch, choice, scope):
    monkeypatch.setattr("shutil.which", lambda _: sys.executable)
    monkeypatch.setattr("agent_dispatch.inheritance.source_files", lambda _: [])
    monkeypatch.setattr(
        project_wizard,
        "choices",
        lambda _: dict(skill_count=3, source_bytes=87, error=None, choices=project_wizard.MODES),
    )
    value, msg = run(
        "--wizard",
        data=f"claude\nhttps://example.invalid\nEXAMPLE_KEY\n{choice}\nfixture\nexample\nextract\n2\n",
    )
    assert "3 个 Skill" in msg and "87 字节" in msg and "完整会话" in msg
    assert value["types"]["extract"]["scope"] == scope


@pytest.mark.skipif(os.name != "posix", reason="POSIX managed clients")
@pytest.mark.parametrize("flags", [("--metered-cli",), ("--mode", "empty")])
def test_explicit_empty_never_scans_profile(run, monkeypatch, flags):
    monkeypatch.setattr("shutil.which", lambda _: sys.executable)
    monkeypatch.setattr(project_wizard, "choices", lambda _: pytest.fail("profile"))
    data = "claude\nhttps://example.invalid\nEXAMPLE_KEY\nfixture\nexample\nextract\n2\n"
    value, msg = run("--wizard", *flags, data=data)
    assert "不扫描个人配置" in msg and value["types"]["extract"]["scope"] == "brief"
