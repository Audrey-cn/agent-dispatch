"""Never discover an operator's stable channel or local Dispatch settings."""

import pytest


@pytest.fixture(autouse=True)
def isolated_pack_config(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "dispatch-config"))


@pytest.fixture(autouse=True)
def isolated_dispatch_home(tmp_path, monkeypatch):
    # MCP stdio forwards the home directory but drops custom environment variables.
    # Individual fixtures can still select a different home or explicit data directory.
    for name in ("HOME", "USERPROFILE"):
        monkeypatch.setenv(name, str(tmp_path))
    monkeypatch.delenv("MIRAGE_DATA_DIR", raising=False)
