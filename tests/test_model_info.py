"""Offline community metadata stays separate from execution policy and credentials."""

import hashlib
import json
import os
import socket
from types import SimpleNamespace

import pytest

from agent_dispatch.model_info import model_info

MODEL = "sample-lab/Test.V2:small"


@pytest.fixture
def path(tmp_path, monkeypatch):
    monkeypatch.setattr(socket, "create_connection", lambda *_: pytest.fail("unexpected network"))
    return tmp_path / "private-file.json"


def write(path, models):
    data = {
        "demo": {
            "id": "demo",
            "api": "https://private.invalid",
            "npm": "private-package",
            "env": ["PRIVATE_CREDENTIAL"],
            "models": models,
        },
        "other": {"models": {"different": {"id": "different"}}},
    }
    path.write_text(json.dumps(data), encoding="utf-8")


def test_exact_reference_only_matching_without_provider_fallback(path):
    write(
        path,
        {
            MODEL: {
                "id": MODEL,
                "modalities": {"input": ["text", "image", "pdf"], "output": ["text"]},
                "limit": {"context": 123456, "input": 99999, "output": 4096, "command": "private"},
                "cost": {
                    "input": 0.25,
                    "output": 1,
                    "cache_read": 0,
                    "cache_write": 0.35,
                    "reasoning": 0.00000003,
                    "secret": "private",
                },
                "reasoning": True,
                "tool_call": False,
                "provider": {"api": "https://private.invalid"},
                "name": "private",
                "command": ["private"],
                "canonical_model_id": "different",
            },
            "alias": {"id": MODEL},
            "other-id": {},
        },
    )
    raw = path.read_bytes()
    result = model_info(path, "demo", [MODEL, MODEL.lower(), MODEL, "different", "alias"])
    assert result["reference_only"] is True
    assert result["sha256"] == hashlib.sha256(raw).hexdigest()
    assert result["provider"] == "demo" and result["source"] == "https://models.dev/api.json"
    assert result["model_ids"] == [MODEL]
    assert result["missing"] == [MODEL.lower(), "different", "alias"]
    assert result["models"] == [
        {
            "id": MODEL,
            "modalities": {"input": ["text", "image", "pdf"], "output": ["text"]},
            "limit": {"context": 123456, "input": 99999, "output": 4096},
            "cost_usd_per_million_tokens": {
                "input": "0.25",
                "output": "1",
                "cache_read": "0",
                "cache_write": "0.35",
                "reasoning": "0.00000003",
            },
            "reasoning": True,
            "tool_call": False,
        }
    ]
    assert "private" not in json.dumps(result).lower()
    assert path.read_bytes() == raw and list(path.parent.iterdir()) == [path]


def test_browse_lists_only_safe_consistent_model_ids(path):
    write(
        path,
        {
            "b": {},
            MODEL: {"tool_call": True},
            "a": {},
            "https://private.invalid": {},
            "x/../y": {},
            "a\n": {},
            "b;command": {},
            "-option": {},
            "$ENV": {},
            "/file": {},
            "x//y": {},
            "bad": [],
            "bad2": {"id": "a"},
        },
    )
    result = model_info(path, "demo", [])
    assert result["model_ids"] == sorted(["a", "b", MODEL])
    assert result["models"] == [] and result["missing"] == []


def test_unknown_fields_do_not_become_free_models_or_capability_claims(path):
    write(
        path,
        {
            "broken": {
                "cost": {"input": True, "cache_read": -2, "cache_write": "1.02", "output": 1e-90},
                "modalities": {"input": ["text", {}], "output": ["text", "text"]},
                "limit": {"context": True, "input": 0, "output": "injected"},
                "reasoning": 1,
                "tool_call": "true",
            },
            "absent": {},
        },
    )
    result = model_info(path, "demo", ["absent", "broken"])
    for row in result["models"]:
        assert row["reasoning"] is row["tool_call"] is None
        for key in ("modalities", "limit", "cost_usd_per_million_tokens"):
            assert set(row[key].values()) == {None}


@pytest.mark.parametrize(
    "body",
    [
        b"[]",
        b"\xff",
        b'{"demo":null}',
        b'{"demo":{"id":"other","models":{}}}',
        b'{"demo":{"models":[]}}',
        b'{"demo":{"models":{},"models":{}}}',
        b'{"demo":{"models":{}},"other":{"env":1,"env":2}}',
        b'{"demo":{"models":{},"other":NaN}}',
        b"[" * 3000 + b"]" * 3000,
    ],
)
def test_invalid_snapshot_never_echoes_payload_or_path(path, body):
    path.write_bytes(body)
    with pytest.raises(ValueError, match="^invalid_model_snapshot$"):
        model_info(path, "demo", [])


def test_provider_missing_never_selects_another_provider(path):
    write(path, {})
    with pytest.raises(ValueError, match="^provider_not_in_snapshot$"):
        model_info(path, "Demo", [])


def test_oversized_provider_rejected(path):
    write(path, {str(i): {} for i in range(8193)})
    with pytest.raises(ValueError, match="^invalid_model_snapshot$"):
        model_info(path, "demo", [])


def test_file_bounds_and_query_limits(path):
    with path.open("wb") as f:
        f.truncate(24 * 1024 * 1024 + 1)
    with pytest.raises(ValueError, match="^invalid_model_snapshot$"):
        model_info(path, "demo", [])
    with pytest.raises(ValueError, match="^invalid_provider$"):
        model_info(path, "a/b", [])
    for query in (["x"] * 33, ["../model"], ["a" * 257], [";echo"], ["a?auth=private"]):
        with pytest.raises(ValueError, match="^invalid_model_query$"):
            model_info(path, "demo", query)
    names = [str(i) for i in range(32)]
    write(path, {name: {} for name in names})
    assert model_info(path, "demo", names)["model_ids"] == names


@pytest.mark.skipif(os.name != "posix", reason="POSIX links and named pipe")
def test_file_must_be_a_single_regular_file(path):
    write(path, {})
    link = path.with_name("linked")
    link.symlink_to(path)
    os.mkfifo(path.with_name("pipe"))
    path.with_name("hardlinked").hardlink_to(path)
    for p in (path, link, path.parent, path.with_name("pipe"), path.with_name("nonexistent")):
        with pytest.raises(ValueError, match="^invalid_model_snapshot$"):
            model_info(p, "demo", [])


def test_snapshot_changes_are_rejected(path, monkeypatch):
    write(path, {})
    previous = os.fstat
    observations = []

    def changing(fd):
        observed = previous(fd)
        observations.append(fd)
        if len(observations) == 2:
            return SimpleNamespace(st_size=observed.st_size + 1)
        return observed

    with monkeypatch.context() as patch:
        patch.setattr(os, "fstat", changing)
        with pytest.raises(ValueError, match="^invalid_model_snapshot$"):
            model_info(path, "demo", [])
