"""Fake HTTPS connections only. Never use an operator's account or credentials."""

import http.client
import json
from dataclasses import replace
from email.message import Message
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest

from agent_dispatch.balance import read_balance
from agent_dispatch.cli import main
from agent_dispatch.queue import Pool
from agent_dispatch.worker import Binding

TOKEN = "synthetic-private-credential"
DEEP = "https://api.deepseek.com/chat/completions"
ROUTER = "https://openrouter.ai/api/v1/chat/completions"
MOON = "https://api.moonshot.cn/v1/chat/completions"


def binding(endpoint):
    return Binding(
        route="sample",
        pool="synthetic",
        kind="api",
        model="model",
        timeout=30,
        limits=Pool(1, 2),
        endpoint=endpoint,
        key_env="EXAMPLE_BALANCE_TOKEN",
        max_tokens=128,
    )


@pytest.fixture(autouse=True)
def api(monkeypatch):
    connection = MagicMock()
    output = connection.return_value.getresponse.return_value
    output.__enter__.return_value = output
    output.status, output.length, output.headers = 200, None, Message()
    output.read.return_value = b"{}"
    monkeypatch.setattr(http.client, "HTTPSConnection", connection)
    monkeypatch.setattr(http.client, "HTTPConnection", MagicMock(side_effect=AssertionError))
    monkeypatch.setenv("HTTPS_PROXY", "https://proxy.invalid")
    monkeypatch.setenv("EXAMPLE_BALANCE_TOKEN", TOKEN)
    return SimpleNamespace(connection=connection, response=output)


def assert_request(api, host, path, timeout=10):
    api.connection.assert_called_once_with(host, 443, timeout=timeout)
    api.connection.return_value.request.assert_called_once_with(
        "GET", path, None, {"Authorization": f"Bearer {TOKEN}"}
    )


@pytest.mark.parametrize("endpoint", [DEEP, DEEP.replace("/chat", "/v1/chat")])
def test_deepseek_read_only_cli_keeps_currencies_separate(api, endpoint, tmp_path, capsys):
    api.response.read.return_value = json.dumps(
        {
            "is_available": True,
            "account_id": TOKEN,
            "balance_infos": [
                {
                    "currency": "CNY",
                    "total_balance": "0.00",
                    "granted_balance": "0",
                    "topped_up_balance": "0.00",
                },
                {"currency": "USD", "total_balance": "8.905"},
            ],
        }
    ).encode()
    path = tmp_path / "binding.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "kind": "api",
                "route": "sample",
                "pool": "synthetic",
                "endpoint": endpoint,
                "key_env": "EXAMPLE_BALANCE_TOKEN",
                "model": "model",
                "timeout": 5,
                "max_tokens": 128,
                "max_attempts": 2,
                "max_parallel": 1,
            }
        )
    )
    db = tmp_path / "unopened.db"
    assert main(["--db", str(db), "balance", "--binding", str(path)]) == 0
    out, err = capsys.readouterr()
    assert not err and TOKEN not in out and not db.exists()
    result = json.loads(out)
    assert result["observed_at"] > 0 and result["is_available"]
    assert result["scope"] == "account" and result["provider"] == "deepseek"
    assert result["source"] == "https://api.deepseek.com/user/balance"
    assert result["balances"] == [
        {
            "currency": "CNY",
            "remaining": "0.00",
            "granted_balance": "0",
            "topped_up_balance": "0.00",
        },
        {"currency": "USD", "remaining": "8.905"},
    ]
    assert_request(api, "api.deepseek.com", "/user/balance", timeout=5)


@pytest.mark.parametrize(
    "domain,currency,provider", [("cn", "CNY", "moonshot-cn"), ("ai", "USD", "moonshot-intl")]
)
def test_moonshot_keeps_region_and_never_recomputes_available_from_cash(
    api, domain, currency, provider
):
    api.response.read.return_value = (
        b'{"status":true,"code":0,"scode":"0x0","data":{"available_balance":1.000000000000000003,'
        b'"cash_balance":-0.099900,"voucher_balance":1.000000000000000003}}'
    )
    result = read_balance(binding(MOON.replace(".cn", "." + domain)))
    assert result["error"] is None and result["provider"] == provider
    assert result["balances"] == [
        {
            "currency": currency,
            "remaining": "1.000000000000000003",
            "cash_balance": "-0.099900",
            "voucher_balance": "1.000000000000000003",
        }
    ]
    assert_request(api, f"api.moonshot.{domain}", "/v1/users/me/balance")


@pytest.mark.parametrize(
    "limit,remaining,expected",
    [("0", "0", "0"), ("55", "3.4200001e-7", "0.00000034200001"), ("null", "null", None)],
)
def test_openrouter_key_cap_does_not_imply_an_account_balance(api, limit, remaining, expected):
    api.response.read.return_value = (
        f'{{"data":{{"label":"{TOKEN}","organization_id":"private","limit":{limit},'
        f'"limit_remaining":{remaining},"effective_budget":{{"remaining_usd":0.25}}}}}}'
    ).encode()
    result = read_balance(binding(ROUTER))
    assert result["scope"] == "key" and result["provider"] == "openrouter"
    assert result["key_unlimited"] is (expected is None)
    assert result["balances"] == [
        {"currency": "USD", "remaining": expected, "limit": limit if expected else None}
    ]
    assert "private" not in repr(result)
    assert_request(api, "openrouter.ai", "/api/v1/key")


@pytest.mark.parametrize(
    "endpoint",
    [
        "https://api.siliconflow.cn/v1/chat/completions",
        "https://api.deepseek.com.invalid/chat/completions",
        "https://api.deepseek.com:8443/chat/completions",
        "https://api.deepseek.com/proxy/chat/completions",
        "https://proxy.invalid/openrouter.ai/api/v1/chat/completions",
        "https://api.moonshot.cn/v1/completions",
        "http://127.0.0.1/v1/chat/completions",
        "https://openrouter.ai/api/v1/key",
    ],
)
def test_only_exact_official_endpoints_can_trigger_a_get(api, endpoint):
    result = read_balance(binding(endpoint))
    assert result["error"] == "unsupported_endpoint" and result["source"] is None
    assert result["observed_at"] is None and result["balances"] == []
    api.connection.assert_not_called()


def test_preflight_without_secret_or_valid_binding_never_connects(api, monkeypatch):
    with pytest.raises(ValueError, match="api_binding_required"):
        read_balance(replace(binding(MOON), kind="cli"))
    for args in ({"timeout": float("nan")}, {"route": TOKEN}, {"pool": TOKEN}):
        with pytest.raises(ValueError, match="invalid_binding"):
            read_balance(replace(binding(MOON), **args))
    monkeypatch.delenv("EXAMPLE_BALANCE_TOKEN")
    assert read_balance(binding(ROUTER))["error"] == "missing_credential"
    api.connection.assert_not_called()


@pytest.mark.parametrize(
    "status,error", [(302, "redirect"), (401, "auth_error"), (429, "rate_limited")]
)
def test_http_error_never_follows_a_link_or_retries(api, status, error):
    api.response.status = status
    api.response.headers["Location"] = "https://other.invalid"
    api.response.read.return_value = TOKEN.encode()
    result = read_balance(binding(ROUTER))
    assert result["error"] == error and result["observed_at"] is None
    assert TOKEN not in repr(result) and result["balances"] == []
    assert_request(api, "openrouter.ai", "/api/v1/key")


@pytest.mark.parametrize(
    "endpoint,body",
    [
        (DEEP, b"\xff"),
        (DEEP, b'{"error":{"message":"private"}}'),
        (DEEP, b'{"is_available":true,"balance_infos":[]}'),
        (DEEP, b'{"is_available":false,"balance_infos":[42]}'),
        (DEEP, b'{"is_available":true,"balance_infos":[{"currency":"EUR","total_balance":"0"}]}'),
        (DEEP, b'{"is_available":true,"balance_infos":[{"currency":"USD","total_balance":1}]}'),
        (
            DEEP,
            b'{"is_available":true,"balance_infos":[{"currency":"USD","total_balance":"1"},'
            b'{"currency":"USD","total_balance":"0"}]}',
        ),
        (MOON, b'{"code":0,"status":false,"data":{"available_balance":10}}'),
        (MOON, b'{"code":1,"status":true,"data":{"available_balance":10}}'),
        (MOON, b'{"code":0,"status":true,"data":{"available_balance":0,"voucher_balance":-1}}'),
        (MOON, b'{"code":0,"status":true,"data":{"available_balance":null}}'),
        (ROUTER, b'{"data":null}'),
        (ROUTER, b'{"data":{"limit":null}}'),
        (ROUTER, b'{"data":{"limit":null,"limit_remaining":null,"is_management_key":true}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":2}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":false}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":null}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":0,"limit_remaining":1}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":NaN}}'),
        (ROUTER, b'{"data":{"limit":1,"limit_remaining":1e-99999999}}'),
        (ROUTER, b'{"data":{"limit":1e99999999,"limit_remaining":1}}'),
    ],
)
def test_incomplete_or_unsafe_observations_provide_no_amount(api, endpoint, body):
    api.response.read.return_value = body
    result = read_balance(binding(endpoint))
    assert result["error"] == "invalid_response"
    assert result["observed_at"] is None and result["balances"] == []
    assert "private" not in repr(result)


def test_numeric_secret_echo_is_redacted(api, monkeypatch):
    monkeypatch.setenv("EXAMPLE_BALANCE_TOKEN", "4321234")
    api.response.read.return_value = b'{"data":{"limit":4321234,"limit_remaining":0}}'
    result = read_balance(binding(ROUTER))
    assert result["error"] == "invalid_response" and "4321234" not in repr(result)
