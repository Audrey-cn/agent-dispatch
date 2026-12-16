"""Shared Mirage dispatch pool sync contract (mirrored by schemas/dispatch-pool-sync-v1)."""

from __future__ import annotations

import re
from collections.abc import Callable
from typing import Any

from .providers import model_identifier
from .routing import identifier

POOL_CAPABILITIES = frozenset(
    {
        "docs",
        "summarize",
        "extract",
        "draft",
        "frontend",
        "code",
        "patch",
        "review",
        "vision",
    }
)
POOL_SYNC_MAX_ROUTES = 48
POOL_SYNC_MAX_PARALLEL = 6
POOL_SYNC_MAX_TOKENS = 8192
# Deliberately 10s longer than the gateway's 110s pool completion timeout.
POOL_SYNC_WORKER_TIMEOUT_SECONDS = 120
GATEWAY_POOL_COMPLETION_TIMEOUT_MS = 110_000

_ENDPOINT = re.compile(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1/chat/completions")
_TOKEN = re.compile("mdp_[a-f0-9]{64}")
_ROUTE_KEY = re.compile("[a-f0-9]{64}")
_UPSTREAM_ID = re.compile(r"[a-zA-Z0-9._-]{1,128}")
_INVALID = "invalid_personal_request"


def _invalid() -> ValueError:
    return ValueError(_INVALID)


def _valid_capabilities(value: object, *, allow_empty: bool) -> bool:
    return (
        isinstance(value, list)
        and (allow_empty or bool(value))
        and len(value) <= len(POOL_CAPABILITIES)
        and all(isinstance(item, str) and item in POOL_CAPABILITIES for item in value)
        and len(set(value)) == len(value)
    )


def _validate_top(data: object) -> dict[str, Any]:
    if not isinstance(data, dict) or data.keys() != {
        "endpoint",
        "capabilities",
        "limit",
        "adaptive",
        "routes",
    }:
        raise _invalid()
    endpoint = data["endpoint"]
    match = _ENDPOINT.fullmatch(endpoint) if isinstance(endpoint, str) else None
    if (
        match is None
        or int(match[1]) > 65535
        or type(data["limit"]) is not int
        or not 1 <= data["limit"] <= 10000
        or type(data["adaptive"]) is not bool
        or not _valid_capabilities(data["capabilities"], allow_empty=True)
        or not isinstance(data["routes"], list)
        or len(data["routes"]) > POOL_SYNC_MAX_ROUTES
    ):
        raise _invalid()
    return data


def _validate_common(item: dict[str, Any], seen_tokens: set[str]) -> dict[str, Any]:
    kind = item.get("kind")
    if kind not in ("api", "cli"):
        raise _invalid()
    required = {"kind", "upstreamId", "provider", "model", "token", "routeKey"}
    if kind == "cli":
        required |= {"client", "executable"}
    optional = {"id", "capabilities", "priority"}
    if not required <= item.keys() <= required | optional:
        raise _invalid()
    model, token, route_key = item["model"], item["token"], item["routeKey"]
    upstream_id, provider = item["upstreamId"], item["provider"]
    if (
        not isinstance(model, str)
        or not model_identifier(model)
        or not isinstance(token, str)
        or not _TOKEN.fullmatch(token)
        or token in seen_tokens
        or token in model
        or not isinstance(route_key, str)
        or not _ROUTE_KEY.fullmatch(route_key)
        or not isinstance(upstream_id, str)
        or not _UPSTREAM_ID.fullmatch(upstream_id)
        or not isinstance(provider, str)
        or not provider.strip()
        or not provider.isprintable()
        or len(provider) > 128
    ):
        raise _invalid()
    seen_tokens.add(token)
    return {
        "kind": kind,
        "upstreamId": upstream_id,
        "provider": provider,
        "model": model,
        "token": token,
        "routeKey": route_key,
    }


def _validate_optional(item: dict[str, Any], entry: dict[str, Any], seen_ids: set[str]) -> None:
    if "id" in item:
        custom_id = item["id"]
        if not isinstance(custom_id, str) or not identifier(custom_id) or custom_id in seen_ids:
            raise _invalid()
        seen_ids.add(custom_id)
        entry["id"] = custom_id
    if "capabilities" in item:
        item_caps = item["capabilities"]
        if not _valid_capabilities(item_caps, allow_empty=False):
            raise _invalid()
        entry["capabilities"] = sorted(item_caps)
    if "priority" in item:
        priority = item["priority"]
        if type(priority) is not int or not 1 <= priority <= 1000:
            raise _invalid()
        entry["priority"] = priority


def _validate_route(
    item: object,
    capabilities: list[str],
    seen_tokens: set[str],
    seen_ids: set[str],
    validate_executable: Callable[[object], str],
) -> dict[str, Any]:
    if not isinstance(item, dict):
        raise _invalid()
    entry = _validate_common(item, seen_tokens)
    _validate_optional(item, entry, seen_ids)
    if item["kind"] == "cli":
        client = item["client"]
        if client not in ("claude", "codex"):
            raise _invalid()
        entry["client"] = client
        entry["executable"] = validate_executable(item["executable"])
    return entry


def validate_sync_pool(
    data: object, validate_executable: Callable[[object], str]
) -> dict[str, Any]:
    """Validate a desktop pool sync payload and return its normalized form."""
    payload = _validate_top(data)
    capabilities: list[str] = payload["capabilities"]
    seen_tokens: set[str] = set()
    seen_ids: set[str] = set()
    routes = [
        _validate_route(item, capabilities, seen_tokens, seen_ids, validate_executable)
        for item in payload["routes"]
    ]
    return {
        "endpoint": payload["endpoint"],
        "capabilities": sorted(capabilities),
        "limit": payload["limit"],
        "adaptive": payload["adaptive"],
        "routes": routes,
    }
