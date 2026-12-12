"""Read a MiniMax China subscription snapshot without assigning a dispatch budget.

Protocol: https://platform.minimax.cn/docs/m-plan/usage-rules
"""

import json
import re
import time

from .environment import credential_value
from .execution import Execution
from .http_api import _decode_json, _request, validate_api

_SOURCE = "https://api.minimax.cn/backend/account/token_plan/remains_percent"
_STATUS = {1: "normal", 2: "exhausted", 3: "unlimited"}


def _percent(value: object) -> float | None:
    if value is None:
        return None
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,3}(?:\.[0-9]{1,8})?%", value):
        raise ValueError
    number = float(value[:-1])
    if number > 100:
        raise ValueError
    return number


def _window(row: dict[str, object], prefix: str, reset_field: str) -> dict[str, object]:
    status = row.get(f"{prefix}_status")
    if status is not None and (type(status) is not int or status not in _STATUS):
        raise ValueError
    # An unrestricted window may have placeholder percentages and reset times.
    # It does not establish that the subscription itself is unrestricted.
    if status == 3:
        return {"status": "unlimited", "used_percent": None, "reset_at": None}
    used = _percent(row.get(f"{prefix}_used_percent"))
    total = _percent(row.get(f"{prefix}_total_percent"))
    if total is not None and total != 100:
        raise ValueError
    reset = row.get(reset_field)
    if reset is not None and (type(reset) is not int or not 0 <= reset < 2**53):
        raise ValueError
    return {
        "status": _STATUS[status] if isinstance(status, int) else "unknown",
        "used_percent": used,
        "reset_at": reset / 1000 if isinstance(reset, int) and reset else None,
    }


def _windows(body: object) -> dict[str, dict[str, object]]:
    if not isinstance(body, dict) or "error" in body:
        raise ValueError
    base = body.get("base_resp")
    code = base.get("status_code") if isinstance(base, dict) else None
    if type(code) is not int:
        raise ValueError
    if code in (1003, 1016):
        raise PermissionError
    if code != 0:
        raise ValueError
    rows = body.get("model_remains")
    if not isinstance(rows, list) or len(rows) != 1:
        raise ValueError
    row = rows[0]
    if not isinstance(row, dict) or row.get("model_name") != "general":
        raise ValueError
    windows = {
        "5h": _window(row, "current_interval", "end_time"),
        "weekly": _window(row, "current_weekly", "weekly_end_time"),
    }
    if all(w["status"] == "unknown" and w["used_percent"] is None for w in windows.values()):
        raise ValueError
    return windows


def plan_usage(provider: str, key_env: str) -> dict[str, object]:
    """One explicit GET with an operator-selected subscription key. No model calls."""
    result: dict[str, object] = {
        "schema": "agent-dispatch.plan-usage/v1",
        "provider": None,
        "scope": "subscription",
        "source": None,
        "observed_at": None,
        "windows": {},
        "error": None,
    }
    if provider != "minimax-cn":
        return {**result, "error": "unsupported_provider"}
    result.update(provider="minimax-cn", source=_SOURCE)
    try:
        validate_api(_SOURCE, "general", key_env, 1)
    except ValueError:
        return {**result, "error": "invalid_key_env"}
    secret = credential_value(key_env)
    if not re.fullmatch(r"[!-~]{1,8192}", secret):
        return {**result, "error": "missing_credential"}
    received = _request(_SOURCE, secret, timeout=10.0, cancelled=lambda: False)
    if isinstance(received, Execution):
        return {**result, "error": received.error or "invalid_response"}
    try:
        windows = _windows(_decode_json(received))
        if secret in json.dumps(windows):
            raise ValueError
    except PermissionError:
        return {**result, "error": "auth_error"}
    except (ValueError, RecursionError):
        return {**result, "error": "invalid_response"}
    return {**result, "windows": windows, "observed_at": time.time()}
