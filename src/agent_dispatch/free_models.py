"""Operator-only Free tier evidence. This command never binds or runs a model."""

import argparse
import hashlib
import json
import re
import time
from decimal import Decimal, InvalidOperation
from typing import Any

from .execution import Execution
from .http_api import _request, _unique_fields

_OPENCODE = "https://opencode.ai/inference/v1/models"
_OPENCODE_AUTH = "https://opencode.ai/docs/console/api/inference/"
_AGNES = "https://www.agnes-ai.com/"


def add_free_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    parser = commands.add_parser(
        "free-models", help="匿名查看 OpenCode 免费聊天目录，或离线查看 Agnes 证据状态，不启用派工"
    )
    parser.add_argument("provider", choices=("opencode", "agnes"))


def _reject(_: str) -> None:
    raise ValueError


def _zero(value: object) -> bool:
    return type(value) in (Decimal, int) and value == 0


def _free(cost: object) -> bool:
    # Unknown price dimensions, multipliers or malformed cache rates disqualify a model.
    if not isinstance(cost, dict) or cost.keys() != {"text"}:
        return False
    rates = cost["text"]
    if not isinstance(rates, dict) or rates.keys() != {"input", "output"}:
        return False
    prompt, delivery = rates["input"], rates["output"]
    if (
        not isinstance(prompt, dict)
        or not prompt.keys() <= {"price", "cache"}
        or not _zero(prompt.get("price"))
        or not isinstance(delivery, dict)
        or delivery.keys() != {"price"}
        or not _zero(delivery["price"])
    ):
        return False
    cache = prompt.get("cache", {})
    return (
        isinstance(cache, dict)
        and cache.keys() <= {"read", "write"}
        and all(map(_zero, cache.values()))
    )


def _catalog(raw: bytes) -> tuple[int, list[str]]:
    # A positive subnormal price must never underflow to zero.
    body = json.loads(
        raw.decode(), parse_float=Decimal, parse_constant=_reject, object_pairs_hook=_unique_fields
    )
    if (
        not isinstance(body, dict)
        or body.keys() != {"object", "data"}
        or body["object"] != "list"
        or not isinstance(body["data"], list)
        or len(body["data"]) > 4096
    ):
        raise ValueError
    seen = set()
    candidates = []
    for row in body["data"]:
        if not isinstance(row, dict):
            raise ValueError
        name = row.get("id")
        if (
            not isinstance(name, str)
            or not re.fullmatch("[A-Za-z0-9][A-Za-z0-9._-]{0,127}", name)
            or name in seen
        ):
            raise ValueError
        seen.add(name)
        if (
            row.get("object") == "model"
            and row.get("owned_by") == "opencode"
            and row.get("type") == "chat"
            and _free(row.get("cost"))
        ):
            candidates.append(name)
    return len(seen), sorted(candidates)


def free_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "free-models":
        return None
    result: dict[str, Any] = {
        "schema": "agent-dispatch.free-models/v1",
        "provider": args.provider,
        "enabled": False,
        "direct_api": False,
        "reference_only": True,
        "fetched": False,
        "status": "unconfirmed",
        "model_ids": [],
        "error": None,
    }
    if args.provider == "agnes":
        # A public trial price cannot attest to the billing tier of a particular key.
        result.update(
            source=_AGNES,
            reason="no_verified_price_feed",
            documentation="https://agnes-ai.com/en/docs/pricing",
            trial_hint={
                "checked_on": "2026-12-12",
                "console": "https://platform.agnes-ai.com/",
                "note": (
                    "核对当日，国际站 default 用户试用 agnes-3.0-flash 的输入、缓存输入和输出均标价 $0。"
                    "Agent Plan 另计。请在控制台确认当前价格、Key 档位和限流。"
                    "无法验证账户档位，未启用直连派工。"
                ),
            },
        )
        return result, True
    if args.provider != "opencode":
        raise ValueError("invalid_provider")
    result.update(source=_OPENCODE, documentation=_OPENCODE_AUTH, reason="official_client_only")
    data = _request(_OPENCODE, None, timeout=10, cancelled=lambda: False)
    if isinstance(data, Execution):
        return {**result, "error": data.error or "invalid_response"}, False
    try:
        count, models = _catalog(data)
    except (ValueError, RecursionError, InvalidOperation):
        return {**result, "error": "invalid_response"}, False
    return {
        **result,
        "status": "catalog_only",
        "fetched": True,
        "observed_at": time.time(),
        "catalog_size": count,
        "model_ids": models,
        "sha256": hashlib.sha256(data).hexdigest(),
    }, True
