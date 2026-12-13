import io
import os
import sys
from pathlib import Path

import pytest

from agent_dispatch.mirage_setup import initialize_here
from agent_dispatch.project import load_project


class Terminal(io.StringIO):
    def isatty(self):
        return True


def terminal_output(monkeypatch):
    monkeypatch.setattr(sys, "stdout", Terminal())
    monkeypatch.setattr(sys, "stderr", Terminal())


@pytest.fixture
def personal(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.setenv("EXAMPLE_KEY", "fictional-secret")
    monkeypatch.setattr("shutil.which", lambda _: None)
    monkeypatch.setenv("MIRAGE_DATA_DIR", str(tmp_path / "private"))
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "settings"))
    monkeypatch.setattr("agent_dispatch.discovery._request", lambda *a, **k: pytest.fail("network"))
    monkeypatch.setattr("agent_dispatch.research._interactive", lambda: False)
    previous = os.umask(0o077)
    try:
        yield tmp_path / "private" / "dispatch-project"
    finally:
        os.umask(previous)


def test_interactive_personal_project_preserves_grants(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(
        sys, "stdin", Terminal("deepseek\nEXAMPLE_KEY\nn\nfictional\ndemo\nextract\n6\ny\n")
    )
    initialize_here()
    before = load_project(personal)
    assert "extract" in before.grants
    monkeypatch.setattr(sys, "stdin", Terminal("\ny\n"))
    initialize_here()
    assert before == load_project(personal)
    assert not Path(".agent-dispatch").exists()
    assert "个人项目" in sys.stdout.getvalue()


def test_no_implicit_creation_from_pipes(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(sys, "stdin", io.StringIO("\n"))
    with pytest.raises(SystemExit, match="interactive"):
        initialize_here()
    assert not personal.exists()


@pytest.mark.skipif(os.name == "nt", reason="POSIX permissions")
def test_no_retargeting_via_symlink(personal, monkeypatch):
    terminal_output(monkeypatch)
    monkeypatch.setattr(sys, "stdin", Terminal("\ny\n"))
    personal.parent.mkdir()
    personal.symlink_to(personal.parent)
    with pytest.raises(SystemExit, match="invalid_project"):
        initialize_here()
    assert not (personal.parent / "agent.json").exists()
