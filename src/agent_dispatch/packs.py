"""Forward-readable distribution packs. Lacking a required feature never grants access."""

import hashlib
import json
import re
from copy import deepcopy
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any

from .evidence import _ACTIONS
from .http_api import _unique_fields
from .preflight import MAX_CONTEXT_BYTES
from .providers import PROVIDERS, model_identifier
from .routing import identifier

SCHEMA = "agent-dispatch.pack/v1"
FEATURES = frozenset({"rule.v1", "template.v1", "diagnostic.v1"})
LIMITS = {"max_tokens": 1_000_000, "timeout": 3600, "max_parallel": 10**9, "max_attempts": 10**9}
_NAME = re.compile("[a-z0-9][a-z0-9_-]{0,47}")


def _name(value: object) -> bool:
    return isinstance(value, str) and bool(_NAME.fullmatch(value))


def _integer(value: object, maximum: int = 2**31 - 1, minimum: int = 1) -> bool:
    return type(value) is int and minimum <= value <= maximum


def _labels(values: object, limit: int = 32) -> bool:
    return (
        isinstance(values, list)
        and len(values) <= limit
        and all(map(identifier, values))
        and len(set(values)) == len(values)
    )


def _extensions(obj: dict[str, Any]) -> bool:
    return isinstance(obj.get("extensions", {}), dict)


def _reject(_: str) -> None:
    raise ValueError


def _decode(raw: bytes) -> dict[str, Any]:
    if not 0 < len(raw) <= MAX_CONTEXT_BYTES:
        raise ValueError("invalid_pack")
    try:
        doc = json.loads(
            raw.decode(),
            object_pairs_hook=_unique_fields,
            parse_float=Decimal,
            parse_constant=_reject,
        )
    except (ValueError, InvalidOperation, RecursionError):
        raise ValueError("invalid_pack") from None
    if not isinstance(doc, dict) or doc.get("schema") != SCHEMA:
        raise ValueError("unsupported_pack_schema")
    if (
        doc.keys() - {"schema", "minor", "id", "revision", "requires", "entries", "extensions"}
        or not _name(doc.get("id"))
        or not _integer(doc.get("revision"))
        or not _integer(doc.get("minor", 0), minimum=0)
        or not _labels(doc.get("requires", []))
        or not _extensions(doc)
        or not isinstance(doc.get("entries"), list)
        or not 1 <= len(doc["entries"]) <= 512
    ):
        raise ValueError("invalid_pack")
    return doc


def pack_identity(raw: bytes) -> tuple[str, int]:
    """Check the envelope of an archived revision without enabling its features."""
    doc = _decode(raw)
    return doc["id"], doc["revision"]


def _validate(kind: str, data: dict[str, Any]) -> None:
    if kind == "rule":
        if (
            not data
            or data.keys() - LIMITS.keys()
            or not all(_integer(value, LIMITS[key]) for key, value in data.items())
        ):
            raise ValueError("invalid_pack_rule")
    elif kind == "template":
        if (
            data.keys() != {"provider", "models", "capabilities", "rules"}
            or not _name(data["provider"])
            or not _labels(data["capabilities"], 16)
            or not data["capabilities"]
            or not _labels(data["rules"])
            or not all(map(_name, data["rules"]))
            or not isinstance(data["models"], list)
            or len(data["models"]) > 32
            or not all(map(model_identifier, data["models"]))
            or len(set(data["models"])) != len(data["models"])
        ):
            raise ValueError("invalid_pack_template")
    elif kind == "diagnostic":
        hint = data.get("hint")
        if (
            data.keys() != {"hint"}
            or not isinstance(hint, str)
            or not hint.isprintable()
            or not hint.strip()
            or len(hint) > 300
        ):
            raise ValueError("invalid_pack_diagnostic")


@dataclass(frozen=True)
class Pack:
    id: str
    revision: int
    minor: int
    sha256: str
    entries: dict[str, dict[str, dict[str, Any]]]
    skipped: list[dict[str, str]]
    requires: list[str]
    required_entries: list[str]

    def reference(self) -> dict[str, object]:
        return {
            "schema": SCHEMA,
            "id": self.id,
            "minor": self.minor,
            "revision": self.revision,
            "sha256": self.sha256,
            "requires": self.requires.copy(),
            "required_entries": self.required_entries.copy(),
            "skipped": deepcopy(self.skipped),
        }

    def summary(self) -> dict[str, object]:
        return {
            **self.reference(),
            "supported": {k: sorted(v) for k, v in self.entries.items()},
            "rules": deepcopy(self.entries["rule"]),
            "templates": deepcopy(self.entries["template"]),
        }

    def apply(
        self,
        template: str,
        provider: str,
        capabilities: list[str],
        models: list[str],
        requested: dict[str, int],
    ) -> dict[str, int]:
        """Intersect requested settings with the selected template and all its bounds."""
        if requested.keys() != LIMITS.keys() or any(
            not _integer(value, LIMITS[field]) for field, value in requested.items()
        ):
            raise ValueError("invalid_requested_limits")
        spec = self.entries["template"].get(template)
        if not spec:
            raise ValueError("unavailable_template")
        if (
            provider != spec["provider"]
            or not set(capabilities).issubset(spec["capabilities"])
            or (spec["models"] and not set(models).issubset(spec["models"]))
        ):
            raise ValueError("outside_template")
        result = dict(requested)
        for ref in spec["rules"]:
            for key, cap in self.entries["rule"][ref].items():
                result[key] = min(result[key], cap)
        return result


def parse_pack(raw: bytes) -> Pack:
    doc = _decode(raw)
    if not FEATURES.issuperset(doc.get("requires", [])):
        raise ValueError("unsupported_pack_requirements")
    effective: dict[str, dict[str, dict[str, Any]]] = {"rule": {}, "template": {}, "diagnostic": {}}
    skipped: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    templates = []

    def skip(item: dict[str, Any], reason: str) -> None:
        if item["required"]:
            raise ValueError("unsupported_required_entry")
        skipped.append({"kind": item["kind"], "id": item["id"], "reason": reason})

    for item in doc["entries"]:
        if (
            not isinstance(item, dict)
            or item.keys() - {"kind", "id", "version", "required", "data", "extensions", "requires"}
            or not _name(item.get("kind"))
            or not _name(item.get("id"))
            or type(item.get("required")) is not bool
            or not _integer(item.get("version"))
            or not isinstance(item.get("data"), dict)
            or not _extensions(item)
            or not _labels(item.get("requires", []))
        ):
            raise ValueError("invalid_pack_entry")
        kind, name, data = item["kind"], item["id"], item["data"]
        if (kind, name) in seen:
            raise ValueError("duplicate_pack_entry")
        seen.add((kind, name))
        if (
            kind not in effective
            or item["version"] != 1
            or not FEATURES.issuperset(item.get("requires", []))
        ):
            skip(item, "unsupported_feature")
            continue
        _validate(kind, data)
        if kind == "template":
            templates.append(item)
        else:
            effective[kind][name] = data
    # Resolve only after reading every entry, independent of distribution order.
    for item in templates:
        data = item["data"]
        if data["provider"] not in PROVIDERS:
            skip(item, "unknown_provider")
        elif not set(data["rules"]).issubset(effective["rule"]):
            skip(item, "unavailable_rule")
        else:
            effective["template"][item["id"]] = data
    return Pack(
        doc["id"],
        doc["revision"],
        doc.get("minor", 0),
        hashlib.sha256(raw).hexdigest(),
        effective,
        skipped,
        sorted(doc.get("requires", [])),
        sorted(f"{item['kind']}/{item['id']}" for item in doc["entries"] if item["required"]),
    )


def starter_bytes() -> bytes:
    return (
        json.dumps(starter_pack(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    ).encode()


def starter_pack() -> dict[str, object]:
    """Only stable built-in identifiers. No machine state, provider keys or live routes."""
    items: list[dict[str, object]] = []

    def add(kind: str, name: str, data: dict[str, object]) -> None:
        items.append({"kind": kind, "id": name, "version": 1, "required": False, "data": data})

    add(
        "rule",
        "bounded-text",
        {"timeout": 60, "max_tokens": 4096, "max_parallel": 1, "max_attempts": 5},
    )
    for name in sorted(PROVIDERS):
        add(
            "template",
            name,
            {
                "provider": name,
                "models": [],
                "capabilities": ["summarize", "translate", "extract", "review"],
                "rules": ["bounded-text"],
            },
        )
    for code, hint in sorted(_ACTIONS.items()):
        add("diagnostic", code, {"hint": hint})
    return {
        "schema": SCHEMA,
        "minor": 0,
        "id": "starter",
        "revision": 1,
        "requires": ["template.v1", "rule.v1"],
        "entries": items,
    }
