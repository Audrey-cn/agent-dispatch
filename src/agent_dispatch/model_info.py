"""Read a models.dev v1 snapshot. Only an explicit fetch contacts its fixed public URL."""

import hashlib
import json
from decimal import Decimal, InvalidOperation
from pathlib import Path

from .execution import Execution
from .http_api import _request, _unique_fields
from .private_files import read_regular
from .providers import model_identifier
from .routing import identifier

_MAX_BYTES = 24 * 1024 * 1024
_SOURCE = "https://models.dev/api.json"
_MODALITIES = ("text", "image", "audio", "video", "pdf")
_PRICES = ("input", "output", "cache_read", "cache_write", "reasoning")


def _reject_constant(_: str) -> None:
    raise ValueError


def _modalities(value: object) -> list[str] | None:
    if (
        isinstance(value, list)
        and 0 < len(value) <= len(_MODALITIES)
        and all(item in _MODALITIES for item in value)
        and len(set(value)) == len(value)
    ):
        return value
    return None


def _limit(value: object) -> int | None:
    return value if type(value) is int and 0 < value < 2**63 else None


def _price(value: object) -> str | None:
    # Reject malformed values without rounding a tiny positive price down to zero.
    if type(value) is int:
        value = Decimal(value)
    if not isinstance(value, Decimal) or not value.is_finite() or value < 0:
        return None
    if value.adjusted() >= 32 or int(value.as_tuple().exponent) < -32:
        return None
    return format(value, "f")


def _fields(model: dict[str, object], field: str) -> dict[str, object]:
    value = model.get(field)
    return value if isinstance(value, dict) else {}


def _project(name: str, model: dict[str, object]) -> dict[str, object]:
    modes, limits, costs = (_fields(model, key) for key in ("modalities", "limit", "cost"))
    return {
        "id": name,
        "modalities": {k: _modalities(modes.get(k)) for k in ("input", "output")},
        "limit": {k: _limit(limits.get(k)) for k in ("context", "input", "output")},
        "reasoning": model.get("reasoning") if type(model.get("reasoning")) is bool else None,
        "tool_call": model.get("tool_call") if type(model.get("tool_call")) is bool else None,
        "cost_usd_per_million_tokens": {k: _price(costs.get(k)) for k in _PRICES},
    }


def model_info(path: Path | None, provider: str, models: list[str]) -> dict[str, object]:
    """Query exact provider-local IDs. Never resolve aliases or inherit endpoint settings."""
    if not identifier(provider):
        raise ValueError("invalid_provider")
    if not isinstance(models, list) or len(models) > 32 or not all(map(model_identifier, models)):
        raise ValueError("invalid_model_query")
    if path is None:
        received = _request(_SOURCE, None, timeout=20, cancelled=lambda: False, limit=_MAX_BYTES)
        if isinstance(received, Execution):
            raise ValueError(received.error or "invalid_model_snapshot")
        raw = received
    else:
        raw = read_regular(path, _MAX_BYTES, "invalid_model_snapshot")
    try:
        data = json.loads(
            raw.decode("utf-8"),
            object_pairs_hook=_unique_fields,
            parse_constant=_reject_constant,
            parse_float=Decimal,
        )
    except (ValueError, RecursionError, InvalidOperation):
        raise ValueError("invalid_model_snapshot") from None
    if not isinstance(data, dict):
        raise ValueError("invalid_model_snapshot")
    if provider not in data:
        raise ValueError("provider_not_in_snapshot")
    entry = data[provider]
    if not isinstance(entry, dict) or entry.get("id", provider) != provider:
        raise ValueError("invalid_model_snapshot")
    catalog = entry.get("models")
    if not isinstance(catalog, dict) or len(catalog) > 8192:
        raise ValueError("invalid_model_snapshot")

    requested = list(dict.fromkeys(models))
    names = []
    missing = []
    for name in requested or sorted(catalog):
        item = catalog.get(name)
        if model_identifier(name) and isinstance(item, dict) and item.get("id", name) == name:
            names.append(name)
        elif requested:
            missing.append(name)
    return {
        "schema": "agent-dispatch.model-info/v1",
        "source": _SOURCE,
        "fetched": path is None,
        "sha256": hashlib.sha256(raw).hexdigest(),
        "reference_only": True,
        "provider": provider,
        "model_ids": names,
        "models": [_project(name, catalog[name]) for name in names] if requested else [],
        "missing": missing,
    }
