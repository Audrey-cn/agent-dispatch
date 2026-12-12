"""Public catalog tests with injected bytes only. No CLI, credentials or network."""

import argparse
import json
from unittest.mock import patch

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.free_models import add_free_commands, free_command

ENDPOINT = "https://opencode.ai/inference/v1/models"


def run(provider):
    parser = argparse.ArgumentParser()
    add_free_commands(parser.add_subparsers(dest="command"))
    return free_command(parser.parse_args(["free-models", provider]))


def model(name="sample", **changes):
    return {
        "id": name,
        "object": "model",
        "type": "chat",
        "owned_by": "opencode",
        "cost": {"text": {"input": {"price": 0}, "output": {"price": 0}}},
        **changes,
    }


def payload(*entries, **extra):
    return json.dumps({"object": "list", "data": list(entries), **extra}).encode()


def test_only_declared_zero_price_chat_models_and_no_credential_discovery(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("OPENCODE_API_KEY", "synthetic-nonempty")
    cached = model("sample-cache", description="untrusted text", api={"url": "bad"})
    cached["cost"]["text"]["input"]["cache"] = {"read": 0, "write": 0.0}
    raw = payload(
        cached,
        model(),
        model("fake-free", cost={}),
        model("decision-free", type="decision"),
        model("another-free", owned_by="other"),
        model("private", object="other"),
    )
    with patch("agent_dispatch.free_models._request", return_value=raw) as read:
        report, ok = run("opencode")
    assert ok and report["model_ids"] == ["sample", "sample-cache"]
    assert report["catalog_size"] == 6 and report["status"] == "catalog_only"
    assert not report["enabled"] and not report["direct_api"]
    assert report["source"] == ENDPOINT and report["fetched"] and len(report["sha256"]) == 64
    assert all(
        s not in json.dumps(report)
        for s in ("untrusted", "synthetic-nonempty", "fake-free", "private")
    )
    read.assert_called_once()
    assert read.call_args.args == (ENDPOINT, None)
    assert read.call_args.kwargs["timeout"] <= 10 and not read.call_args.kwargs.get("payload")
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize(
    "cost",
    [
        None,
        True,
        {"text": None},
        {"text": {}},
        {"text": {"input": {"price": 0}}},
        {"text": {"input": {"price": 0}, "output": {"price": 1}}},
        {"text": {"input": {"price": False}, "output": {"price": 0}}},
        {"text": {"input": {"price": "0"}, "output": {"price": 0}}},
        {"text": {"input": {"price": 0, "cache": {"hit": 0}}, "output": {"price": 0}}},
        {"text": {"input": {"price": 0, "cache": {"read": 0, "write": 1}}, "output": {"price": 0}}},
        {"text": {"input": {"price": 0, "cache": None}, "output": {"price": 0}}},
        {"text": {"input": {"price": 0}, "output": {"price": 0}}, "multipliers": []},
        {"text": {"input": {"price": 0}, "output": {"price": 0}, "image": {"price": 1}}},
    ],
)
def test_unknown_malformed_and_extra_costs_cannot_qualify(cost):
    with patch(
        "agent_dispatch.free_models._request", return_value=payload(model("ends-free", cost=cost))
    ):
        report, ok = run("opencode")
    assert ok and report["model_ids"] == [] and not report["enabled"]


def test_tiny_price_does_not_round_to_free():
    raw = payload(model()).replace(b'"price": 0', b'"price": 1e-999')
    with patch("agent_dispatch.free_models._request", return_value=raw):
        report, ok = run("opencode")
    assert ok and report["model_ids"] == []


@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"[]",
        b'{"data":[],"data":[],"object":"list"}',
        b'{"object":"list","data":[NaN]}',
        b'{"object":"list","data":null}',
        payload(model(), model()),
        payload(model(), has_more=True),
        payload(model(), error="untrusted"),
        payload({"id": None}),
        payload("untrusted"),
        payload(model("fake --unsafe")),
        payload(model("secret/path")),
        Execution(error="rate_limited"),
        Execution(error="redirect"),
        Execution(error="timeout"),
    ],
)
def test_invalid_or_incomplete_catalog_no_fallback(raw):
    with patch("agent_dispatch.free_models._request", return_value=raw) as read:
        report, ok = run("opencode")
    assert not ok and report["model_ids"] == [] and not report["enabled"]
    assert report["status"] == "unconfirmed" and report["error"]
    assert "untrusted" not in repr(report)
    read.assert_called_once()


def test_agnes_has_no_verified_per_model_pricing_feed(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    with patch("agent_dispatch.free_models._request", side_effect=AssertionError):
        report, ok = run("agnes")
    assert ok and report["status"] == "unconfirmed" and report["model_ids"] == []
    assert not report["enabled"] and not report["fetched"] and not report["direct_api"]
    assert report["documentation"] == "https://agnes-ai.com/en/docs/pricing"
    hint = report["trial_hint"]
    assert hint["console"] == "https://platform.agnes-ai.com/"
    assert hint["checked_on"] == "2026-12-12"
    assert all(word in hint["note"] for word in ("default", "Agent Plan", "未启用"))
    assert not list(tmp_path.iterdir())
    assert free_command(argparse.Namespace(command="other")) is None
