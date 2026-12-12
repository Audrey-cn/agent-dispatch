"""Explicit read-only model inventory for a trusted API binding."""

import os
import re
from time import monotonic

from .execution import Execution
from .http_api import _decode_json, _request, validate_api
from .providers import CHAT_SUFFIX, discovery_mode, provider
from .worker import Binding

_MAX_MODELS = 4096
_PAGE_SIZE = 100
_MAX_PAGES = 10


def _catalog(body: bytes, secret: str) -> tuple[list[str], str | None]:
    """Keep only model IDs. Never return provider metadata, errors or continuation URLs."""
    try:
        data = _decode_json(body)
    except (ValueError, RecursionError):
        return [], "invalid_response"
    if not isinstance(data, dict) or "error" in data or not isinstance(data.get("data"), list):
        return [], "invalid_response"
    if len(data["data"]) > _MAX_MODELS:
        return [], "response_too_large"
    if data.get("has_more") or data.get("next") or data.get("next_page_token"):
        return [], "incomplete_catalog"

    return _ids(data["data"], "id", secret)


def _ids(items: list[object], field: str, secret: str) -> tuple[list[str], str | None]:
    models: dict[str, None] = {}
    for entry in items:
        model = entry.get(field) if isinstance(entry, dict) else None
        if (
            not isinstance(model, str)
            or not re.fullmatch(r"[!-~]{1,256}", model)
            or (secret and secret in model)
        ):
            return [], "invalid_response"
        models[model] = None
    return list(models), None


def _dashscope(endpoint: str, secret: str, timeout: float) -> tuple[list[str], str | None]:
    """Use only locally constructed page numbers and one total wall-clock allowance."""
    base = endpoint.removesuffix("/compatible-mode/v1" + CHAT_SUFFIX)
    deadline = monotonic() + timeout
    collected: set[str] = set()
    total = None
    for page in range(1, _MAX_PAGES + 1):
        left = deadline - monotonic()
        if left <= 0:
            return [], "timeout"
        received = _request(
            f"{base}/api/v1/models?page_no={page}&page_size={_PAGE_SIZE}",
            secret,
            timeout=left,
            cancelled=lambda: False,
        )
        if isinstance(received, Execution):
            return [], received.error
        try:
            raw = _decode_json(received)
        except (ValueError, RecursionError):
            return [], "invalid_response"
        if (
            not isinstance(raw, dict)
            or raw.get("success") is not True
            or raw.get("error")
            or not isinstance(raw.get("output"), dict)
        ):
            return [], "invalid_response"
        output = raw["output"]
        items = output.get("models")
        count = output.get("total")
        if (
            type(count) is not int
            or count < 0
            or not isinstance(items, list)
            or type(output.get("page_no")) is not int
            or output["page_no"] != page
            or type(output.get("page_size")) is not int
            or output["page_size"] != _PAGE_SIZE
        ):
            return [], "invalid_response"
        if total is None:
            total = count
        if count != total or count > _MAX_PAGES * _PAGE_SIZE:
            return [], "incomplete_catalog"
        ids, error = _ids(items, "model", secret)
        if error:
            return [], error
        if (
            len(ids) != len(items)
            or len(ids) != min(_PAGE_SIZE, total - len(collected))
            or collected.intersection(ids)
        ):
            return [], "incomplete_catalog"
        collected.update(ids)
        if len(collected) == total:
            return sorted(collected), None
    return [], "incomplete_catalog"


def _inventory(endpoint: str, secret: str, timeout: float) -> tuple[list[str], str | None]:
    endpoint = endpoint.rstrip("/")
    if not endpoint.endswith(CHAT_SUFFIX):
        return [], "unsupported_endpoint"
    mode = discovery_mode(endpoint)
    if mode == "manual":
        return [], "manual_model_required"
    if mode == "public":
        # The public inventory is already close to the normal 1 MiB limit.
        received = _request(
            endpoint.removesuffix(CHAT_SUFFIX) + "/models",
            None,
            timeout=timeout,
            cancelled=lambda: False,
            limit=4 * 1024 * 1024,
        )
        if isinstance(received, Execution):
            return [], received.error
        return _catalog(received, "")
    if not re.fullmatch(r"[!-~]{1,8192}", secret):
        return [], "missing_credential"
    if mode == "dashscope":
        return _dashscope(endpoint, secret, timeout)
    path = endpoint.removesuffix(CHAT_SUFFIX) + "/models"
    if mode == "siliconflow":
        path += "?sub_type=chat"
    received = _request(path, secret, timeout=timeout, cancelled=lambda: False)
    if isinstance(received, Execution):
        return [], received.error
    return _catalog(received, secret)


def discover_provider(
    name: str,
    key_env: str | None,
    workspace_id: str | None,
) -> dict[str, object]:
    """Discover before binding. A returned ID cannot authorize an execution."""
    preset = provider(name)
    endpoint = preset.endpoint(workspace_id)
    variable = preset.key_env if key_env is None else key_env
    validate_api(endpoint, "discovery", variable, 1)
    secret = "" if preset.discovery in ("public", "manual") else os.environ.get(variable, "")
    models, error = _inventory(endpoint, secret, 10.0)
    return {
        "provider": name,
        "discovery": preset.discovery,
        "models": models,
        "quota": None,
        "error": error,
    }


def discover_models(binding: Binding) -> dict[str, object]:
    """Query the same-origin catalog without changing the configured model or pool."""
    if binding.kind != "api":
        raise ValueError("api_binding_required")
    validate_api(binding.endpoint, binding.model, binding.key_env, binding.max_tokens)
    if type(binding.timeout) not in (float, int) or not 0 < binding.timeout <= 3600:
        raise ValueError("invalid_binding")

    secret = os.environ.get(binding.key_env, "")
    if secret and any(secret in field for field in (binding.model, binding.route, binding.pool)):
        raise ValueError("invalid_binding")

    models, error = _inventory(binding.endpoint, secret, min(binding.timeout, 10.0))
    return {
        "route": binding.route,
        "pool": binding.pool,
        "configured_model": binding.model,
        **(
            {"discovery": "public"}
            if discovery_mode(binding.endpoint.rstrip("/")) == "public"
            else {}
        ),
        "models": models,
        "quota": None,
        "error": error,
    }
