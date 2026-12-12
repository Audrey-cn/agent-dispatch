"""Explicit read-only model inventory for a trusted API binding."""

import os
import re

from .execution import Execution
from .http_api import _decode_json, _request, validate_api
from .worker import Binding

_MAX_MODELS = 4096
_CHAT_SUFFIX = "/chat/completions"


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

    models: dict[str, None] = {}
    for entry in data["data"]:
        model = entry.get("id") if isinstance(entry, dict) else None
        if (
            not isinstance(model, str)
            or not re.fullmatch(r"[!-~]{1,256}", model)
            or secret in model
        ):
            return [], "invalid_response"
        models[model] = None
    return list(models), None


def discover_models(binding: Binding) -> dict[str, object]:
    """Query one same-origin /models page without changing the configured model or pool."""
    if binding.kind != "api":
        raise ValueError("api_binding_required")
    validate_api(binding.endpoint, binding.model, binding.key_env, binding.max_tokens)
    if type(binding.timeout) not in (float, int) or not 0 < binding.timeout <= 3600:
        raise ValueError("invalid_binding")

    secret = os.environ.get(binding.key_env, "")
    if secret and any(secret in field for field in (binding.model, binding.route, binding.pool)):
        raise ValueError("invalid_binding")

    endpoint = binding.endpoint.rstrip("/")
    models: list[str] = []
    error: str | None
    if not endpoint.endswith(_CHAT_SUFFIX):
        error = "unsupported_endpoint"
    elif not re.fullmatch(r"[!-~]{1,8192}", secret):
        error = "missing_credential"
    else:
        received = _request(
            endpoint.removesuffix(_CHAT_SUFFIX) + "/models",
            secret,
            timeout=min(binding.timeout, 10.0),
            cancelled=lambda: False,
        )
        if isinstance(received, Execution):
            error = received.error
        else:
            models, error = _catalog(received, secret)
    return {
        "route": binding.route,
        "pool": binding.pool,
        "configured_model": binding.model,
        "models": models,
        "quota": None,
        "error": error,
    }
