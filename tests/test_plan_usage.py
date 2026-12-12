"""MiniMax subscription contract using a synthetic HTTPS connection and credentials."""

import http.client
import json
from email.message import Message
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from agent_dispatch.plan_usage import plan_usage

KEY = "EXAMPLE_SUBSCRIPTION_KEY"
TOKEN = "fixture-subscription-only"
PROVIDER = "minimax-cn"
ROW = {
    "model_name": "general",
    "current_interval_used_percent": "8%",
    "current_interval_total_percent": "100%",
    "current_interval_status": 1,
    "end_time": 1796731215319,
    "current_weekly_used_percent": "100.0%",
    "current_weekly_total_percent": "100%",
    "current_weekly_status": 2,
    "weekly_end_time": 1797274352477,
}


def response(*rows, code=0):
    return json.dumps(
        {
            "base_resp": {"status_code": code, "status_msg": TOKEN},
            "model_remains": list(rows),
            "extra": "private account details",
        }
    ).encode()


@pytest.fixture(autouse=True)
def api(monkeypatch):
    connection = MagicMock()
    output = connection.return_value.getresponse.return_value
    output.__enter__.return_value = output
    output.status, output.length, output.headers = 200, None, Message()
    output.read.return_value = response(ROW)
    monkeypatch.setattr(http.client, "HTTPSConnection", connection)
    monkeypatch.setattr(http.client, "HTTPConnection", MagicMock(side_effect=AssertionError))
    monkeypatch.setenv(KEY, TOKEN)
    monkeypatch.setenv("HTTPS_PROXY", "https://proxy.invalid")
    return SimpleNamespace(connection=connection, output=output)


def test_only_one_fixed_get_returns_typed_windows(api, tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    result = plan_usage(PROVIDER, KEY)
    assert result.pop("observed_at") > 0
    assert result == {
        "schema": "agent-dispatch.plan-usage/v1",
        "provider": PROVIDER,
        "scope": "subscription",
        "source": "https://api.minimax.cn/backend/account/token_plan/remains_percent",
        "windows": {
            "5h": {"status": "normal", "used_percent": 8, "reset_at": 1796731215.319},
            "weekly": {"status": "exhausted", "used_percent": 100, "reset_at": 1797274352.477},
        },
        "error": None,
    }
    api.connection.assert_called_once_with("api.minimax.cn", 443, timeout=10)
    api.connection.return_value.request.assert_called_once_with(
        "GET",
        "/backend/account/token_plan/remains_percent",
        None,
        {"Authorization": f"Bearer {TOKEN}"},
    )
    assert not list(tmp_path.iterdir())


def test_no_limit_does_not_mean_zero_usage_or_unknown(api):
    api.output.read.return_value = response(
        {
            "model_name": "general",
            "current_interval_status": 3,
            "current_interval_used_percent": "0%",
            "end_time": 0,
        }
    )
    result = plan_usage(PROVIDER, KEY)
    assert result["error"] is None
    assert result["windows"] == {
        "5h": {"status": "unlimited", "used_percent": None, "reset_at": None},
        "weekly": {"status": "unknown", "used_percent": None, "reset_at": None},
    }


def test_keep_partial_observations_without_inferring_status_or_percent(api):
    api.output.read.return_value = response(
        {
            "model_name": "general",
            "current_interval_used_percent": "8.25%",
            "current_weekly_status": 2,
            "weekly_end_time": 0,
        }
    )
    windows = plan_usage(PROVIDER, KEY)["windows"]
    assert windows["5h"] == {"status": "unknown", "used_percent": 8.25, "reset_at": None}
    assert windows["weekly"] == {"status": "exhausted", "used_percent": None, "reset_at": None}


def failure(error, provider=PROVIDER, key=KEY):
    result = plan_usage(provider, key)
    assert result["error"] == error
    assert not result["windows"] and result["observed_at"] is None
    assert TOKEN not in repr(result) and KEY not in repr(result)


@pytest.mark.parametrize("key", ["PATH", "HOME", "", "bad-key", "a" * 129])
def test_invalid_input_does_not_send_credentials(api, key, monkeypatch):
    failure("unsupported_provider", provider=f"https://example.invalid/{TOKEN}")
    failure("invalid_key_env", key=key)
    monkeypatch.delenv(KEY)
    failure("missing_credential")
    monkeypatch.setenv(KEY, "fake\r\nbad")
    failure("missing_credential")
    api.connection.assert_not_called()


@pytest.mark.parametrize(
    "status,error", [(307, "redirect"), (403, "auth_error"), (429, "rate_limited")]
)
def test_no_redirect_or_retry(api, status, error):
    api.output.headers["Location"] = f"https://example.invalid/{TOKEN}"
    api.output.status = status
    failure(error)
    api.connection.return_value.request.assert_called_once()


def test_network_failure_never_echoes_secret(api):
    api.connection.return_value.connect.side_effect = OSError(TOKEN)
    failure("network_error")


@pytest.mark.parametrize("code", [1016, 1003])
def test_application_auth_failure_takes_precedence_over_amounts(api, code):
    api.output.read.return_value = response(ROW, code=code)
    failure("auth_error")


@pytest.mark.parametrize(
    "body",
    [
        b"\xff",
        b"[]",
        b'{"base_resp":{},"base_resp":{"status_code":0}}',
        b'{"base_resp":{"status_code":0},"model_remains":{}}',
        b'{"base_resp":{"status_code":0},"model_remains":[{"model_name":"general"}]}',
        b'{"model_remains":[]}',
        response(ROW, code=False),
        response(ROW, code=999),
        response(),
        response(ROW, ROW),
        response(None),
        response({**ROW, "model_name": TOKEN}),
        response({**ROW, "current_weekly_status": True}),
        response({**ROW, "current_weekly_status": 0}),
        response({**ROW, "current_interval_total_percent": "0%"}),
        response({**ROW, "current_interval_used_percent": 0.25}),
        response({**ROW, "current_interval_used_percent": "100.01%"}),
        response({**ROW, "current_interval_used_percent": "-1%"}),
        response({**ROW, "current_interval_used_percent": TOKEN}),
        response({**ROW, "end_time": False}),
        response({**ROW, "end_time": -1}),
        response({**ROW, "weekly_end_time": 2**53}),
        response({**ROW, "weekly_end_time": float("nan")}),
    ],
)
def test_malformed_reply_never_implies_remaining_budget(api, body):
    api.output.read.return_value = body
    failure("invalid_response")


def test_reject_echo_inside_numeric_payload(api, monkeypatch):
    monkeypatch.setenv(KEY, "1796731215")
    failure("invalid_response")
