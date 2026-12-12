"""Explicit account or key observations. Never write these amounts to an attempt pool."""

import json
import re
import time
from decimal import Decimal, InvalidOperation

from .environment import credential_value
from .execution import Execution
from .http_api import _request, _unique_fields, validate_api
from .worker import Binding

# Match the entire configured chat endpoint. Never forward a gateway's credential
# to its advertised provider or run a balance script from a preset.
_DEEPSEEK = ("deepseek", "https://api.deepseek.com/user/balance")
_SOURCES = {
    "https://api.deepseek.com/chat/completions": _DEEPSEEK,
    "https://api.deepseek.com/v1/chat/completions": _DEEPSEEK,
    "https://openrouter.ai/api/v1/chat/completions": (
        "openrouter",
        "https://openrouter.ai/api/v1/key",
    ),
    "https://api.moonshot.cn/v1/chat/completions": (
        "moonshot-cn",
        "https://api.moonshot.cn/v1/users/me/balance",
    ),
    "https://api.moonshot.ai/v1/chat/completions": (
        "moonshot-intl",
        "https://api.moonshot.ai/v1/users/me/balance",
    ),
}


def _reject_constant(_: str) -> None:
    raise ValueError


def _money(value: object, *, string: bool = False) -> str:
    """Preserve decimal precision. Bound expansion before formatting exponent notation."""
    if string:
        if not isinstance(value, str) or not re.fullmatch(
            r"-?[0-9]{1,32}(?:\.[0-9]{1,32})?", value
        ):
            raise ValueError
        return value
    if type(value) is int:
        value = Decimal(value)
    if not isinstance(value, Decimal) or not value.is_finite():
        raise ValueError
    if value.adjusted() >= 32 or int(value.as_tuple().exponent) < -32:
        raise ValueError
    return format(value, "f")


def _deepseek(body: dict[str, object]) -> dict[str, object]:
    available, items = body.get("is_available"), body.get("balance_infos")
    if type(available) is not bool or not isinstance(items, list) or not 1 <= len(items) <= 2:
        raise ValueError
    balances = []
    seen = set()
    for item in items:
        if not isinstance(item, dict):
            raise ValueError
        unit = item.get("currency")
        if unit not in ("USD", "CNY") or unit in seen:
            raise ValueError
        seen.add(unit)
        row = {"currency": unit, "remaining": _money(item.get("total_balance"), string=True)}
        for field in ("granted_balance", "topped_up_balance"):
            if item.get(field) is not None:
                row[field] = _money(item[field], string=True)
        balances.append(row)
    return {"balances": balances, "is_available": available}


def _openrouter(data: dict[str, object]) -> dict[str, object]:
    # A null key limit does not imply an unlimited account or workspace.
    for field in ("is_management_key", "is_provisioning_key"):
        if data.get(field, False) is not False:
            raise ValueError
    if "limit" not in data or "limit_remaining" not in data:
        raise ValueError
    unlimited = data["limit"] is None and data["limit_remaining"] is None
    limit = remaining = None
    if not unlimited:
        limit, remaining = _money(data["limit"]), _money(data["limit_remaining"])
        if Decimal(limit) < 0 or Decimal(remaining) > Decimal(limit):
            raise ValueError
    return {
        "key_unlimited": unlimited,
        "balances": [{"currency": "USD", "limit": limit, "remaining": remaining}],
    }


def _parse(provider: str, raw: bytes) -> dict[str, object]:
    body = json.loads(
        raw.decode("utf-8"),
        parse_float=Decimal,
        parse_constant=_reject_constant,
        object_pairs_hook=_unique_fields,
    )
    if not isinstance(body, dict) or "error" in body:
        raise ValueError
    if provider == "deepseek":
        return _deepseek(body)
    data = body.get("data")
    if not isinstance(data, dict):
        raise ValueError
    if provider == "openrouter":
        return _openrouter(data)
    if type(body.get("code")) is not int or body["code"] != 0 or body.get("status") is not True:
        raise ValueError
    # Moonshot returns available balance directly. Cash can be negative and
    # therefore cannot simply be added to vouchers to reconstruct this amount.
    unit = {"moonshot-cn": "CNY", "moonshot-intl": "USD"}[provider]
    row = {"currency": unit, "remaining": _money(data.get("available_balance"))}
    for field in ("cash_balance", "voucher_balance"):
        if data.get(field) is not None:
            row[field] = _money(data[field])
    if Decimal(row.get("voucher_balance", "0")) < 0:
        raise ValueError
    return {"balances": [row]}


def read_balance(binding: Binding) -> dict[str, object]:
    """Send at most one read-only GET. A failed read provides no amount or timestamp."""
    if binding.kind != "api":
        raise ValueError("api_binding_required")
    validate_api(binding.endpoint, binding.model, binding.key_env, binding.max_tokens)
    if type(binding.timeout) not in (float, int) or not 0 < binding.timeout <= 3600:
        raise ValueError("invalid_binding")
    secret = credential_value(binding.key_env)
    if secret and any(secret in field for field in (binding.route, binding.pool)):
        raise ValueError("invalid_binding")
    result: dict[str, object] = {
        "schema": "agent-dispatch.balance/v1",
        "route": binding.route,
        "pool": binding.pool,
        "provider": None,
        "scope": None,
        "source": None,
        "observed_at": None,
        "balances": [],
        "error": None,
    }
    target = _SOURCES.get(binding.endpoint)
    if target is None:
        return {**result, "error": "unsupported_endpoint"}
    provider, source = target
    scope = "key" if provider == "openrouter" else "account"
    result.update(provider=provider, source=source, scope=scope)
    if not re.fullmatch(r"[!-~]{1,8192}", secret):
        return {**result, "error": "missing_credential"}
    received = _request(source, secret, timeout=min(binding.timeout, 10.0), cancelled=lambda: False)
    if isinstance(received, Execution):
        return {**result, "error": received.error or "invalid_response"}
    try:
        observation = _parse(provider, received)
        if secret in json.dumps(observation):
            raise ValueError
    except (ValueError, InvalidOperation, RecursionError):
        return {**result, "error": "invalid_response"}
    return {**result, **observation, "observed_at": time.time()}
