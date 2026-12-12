import json
from pathlib import Path

import pytest

from agent_dispatch.routing import plan


@pytest.fixture
def profile():
    path = Path(__file__).resolve().parents[1] / "examples" / "profile.json"
    return json.loads(path.read_text(encoding="utf-8"))


def test_preview_prioritizes_routes_without_splitting_shared_pool(profile):
    preview = plan(profile, "summarize")
    assert preview["preview"] is True
    assert preview["selected"] == "mock-api"
    assert preview["candidates"] == [
        {"id": "mock-api", "kind": "api", "pool": "demo-pool", "priority": 10},
        {"id": "mock-cli", "kind": "cli", "pool": "demo-pool", "priority": 20},
    ]
    assert preview["excluded"] == [{"id": "local-count", "reason": "unsupported"}]


def test_local_only_blocks_api_and_cli_even_if_cli_runs_on_this_machine(profile):
    assert plan(profile, "count", local_only=True)["selected"] == "local-count"
    blocked = plan(profile, "summarize", local_only=True)
    assert blocked["selected"] is None
    assert blocked["candidates"] == []
    assert [item["reason"] for item in blocked["excluded"]] == [
        "unsupported",
        "local_only",
        "local_only",
    ]


def test_ties_are_stable_and_disabled_routes_cannot_win(profile):
    profile["routes"].reverse()
    profile["routes"][0]["priority"] = 10
    assert plan(profile, "summarize")["selected"] == "mock-api"
    profile["routes"][1]["enabled"] = False
    preview = plan(profile, "summarize")
    assert preview["selected"] == "mock-cli"
    assert {"id": "mock-api", "reason": "disabled"} in preview["excluded"]


@pytest.mark.parametrize(
    "fields",
    [
        {"id": "mock-cli"},
        {"kind": "script"},
        {"pool": None},
        {"priority": True},
        {"priority": -1},
        {"enabled": 1},
        {"capabilities": ["summarize", "summarize"]},
        {"capabilities": [["summarize"]]},
        {"api_key": "private-value"},
    ],
)
def test_invalid_route_fails_closed_even_when_excluded(profile, fields):
    profile["routes"][1].update(fields)
    with pytest.raises(ValueError) as error:
        plan(profile, "count", local_only=True)
    assert "private-value" not in str(error.value)


@pytest.mark.parametrize("fields", [{"version": True}, {"routes": {}}, {"key": "private-value"}])
def test_reject_invalid_profile(profile, fields):
    with pytest.raises(ValueError) as error:
        plan({**profile, **fields}, "count")
    assert "private-value" not in str(error.value)


@pytest.mark.parametrize("invalid", ["", "../../invalid", "long" * 17])
def test_capability_must_be_a_short_identifier(profile, invalid):
    with pytest.raises(ValueError):
        plan(profile, invalid)
