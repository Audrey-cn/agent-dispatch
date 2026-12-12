"""Tests never discover an operator's real stable channel."""

import pytest


@pytest.fixture(autouse=True)
def isolated_pack_config(tmp_path, monkeypatch):
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "dispatch-config"))
