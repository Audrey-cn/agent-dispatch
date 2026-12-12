"""Local registration of operator-approved bindings. Never persist commands or secrets here."""

import json
import os
import re
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .queue import Pool, Queue
from .routing import plan
from .worker import Binding, read_binding, read_config

SCOPES = ("brief", "inherit", "curated", "custom", "custom-curated")
_SCHEMA = "agent-dispatch.registry/v1"
_MAX_ROUTES = 128


def scope(binding: Binding) -> str:
    if binding.inherits:
        return "inherit"
    if binding.preferences:
        return "curated" if binding.session else "custom-curated"
    if binding.kind == "cli" and not binding.session:
        return "custom"
    return "brief"


def _routes(profile: object) -> dict[str, dict[str, Any]]:
    plan(profile, "validate")
    assert isinstance(profile, dict)
    if len(profile["routes"]) > _MAX_ROUTES:
        raise ValueError("registry_too_large")
    return {row["id"]: row for row in profile["routes"]}


@dataclass(frozen=True)
class Reference:
    path: Path
    fingerprint: str
    scope: str
    model: str
    limits: Pool

    def matches(self, binding: Binding) -> bool:
        return (
            self.fingerprint == binding.fingerprint
            and self.model == binding.model
            and self.limits == binding.limits
            and self.scope == scope(binding)
        )


@dataclass(frozen=True)
class Registry:
    path: Path
    profile: object
    routes: dict[str, dict[str, Any]]
    entries: dict[str, Reference]

    def require_current(self) -> None:
        """Never silently adopt wider permissions or keep a revoked policy in a daemon."""
        if self != load_registry(self.path):
            raise ValueError("registry_changed")

    def resolve(self, route: str) -> Binding:
        ref = self.entries.get(route)
        if not ref:
            raise ValueError("unregistered")
        row = self.routes[route]
        if not row["enabled"]:
            raise ValueError("disabled")
        binding = read_binding(ref.path, expected_scope=ref.scope)
        if (binding.route, binding.kind, binding.pool) != (route, row["kind"], row["pool"]):
            raise ValueError("binding_mismatch")
        if not ref.matches(binding):
            raise ValueError("registration_changed")
        return binding

    def status(self, queue: Queue, route: str) -> tuple[dict[str, Any], Binding | None]:
        row = self.routes[route]
        ref = self.entries.get(route)
        info: dict[str, Any] = {**row, "registered": bool(ref), "reason": None}
        if ref:
            info.update(model=ref.model, scope=ref.scope)
        if not row["enabled"]:
            info["reason"] = "disabled"
        elif row["kind"] == "local":
            if row["id"] != "local-count" or row["capabilities"] != ["count"]:
                info["reason"] = "unsupported_local"
        elif not ref:
            info["reason"] = "unregistered"
        else:
            pool = queue.pool_status(row["pool"], ref.limits)
            info["budget"] = pool
            if pool["reason"]:
                info["reason"] = pool["reason"]
            else:
                try:
                    binding = self.resolve(route)
                    info.update(binding.session_info())
                    binding.preflight()
                    return info, binding
                except ValueError as exc:
                    info["reason"] = str(exc)
        return info, None

    def inventory(self, queue: Queue) -> dict[str, object]:
        return {
            "live_probe": False,
            "resources": [self.status(queue, name)[0] for name in self.routes],
        }


def _parse(data: object, path: Path) -> Registry:
    if (
        not isinstance(data, dict)
        or data.keys() != {"schema", "profile", "bindings"}
        or data["schema"] != _SCHEMA
        or not isinstance(data["bindings"], dict)
        or not data["bindings"]
    ):
        raise ValueError("invalid_registry")
    routes = _routes(data["profile"])
    entries: dict[str, Reference] = {}
    pools: dict[str, Pool] = {}
    for name, item in data["bindings"].items():
        if (
            name not in routes
            or routes[name]["kind"] == "local"
            or not isinstance(item, dict)
            or item.keys() != {"file", "sha256", "scope", "model", "max_parallel", "max_attempts"}
            or not isinstance(item["file"], str)
            or not item["file"].isprintable()
            or not item["file"].strip()
            or len(item["file"]) > 4096
            or not isinstance(item["sha256"], str)
            or not re.fullmatch("[0-9a-f]{64}", item["sha256"])
            or item["scope"] not in SCOPES
            or not isinstance(item["model"], str)
            or not re.fullmatch(r"[!-~]{1,256}", item["model"])
        ):
            raise ValueError("invalid_registry_entry")
        limits = Pool(item["max_parallel"], item["max_attempts"])
        pool = routes[name]["pool"]
        if pools.setdefault(pool, limits) != limits:
            raise ValueError("pool_limits_changed")
        entries[name] = Reference(
            path.parent / item["file"], item["sha256"], item["scope"], item["model"], limits
        )
    return Registry(path, data["profile"], routes, entries)


def load_registry(path: Path) -> Registry:
    return _parse(read_config(path), path.absolute())


def register(profile: Path, bindings: Sequence[Path], output: Path) -> dict[str, object]:
    """Compile explicit trusted references. Missing credentials are checked later."""
    policy = read_config(profile)
    rows = _routes(policy)
    entries: dict[str, dict[str, object]] = {}
    for path in bindings:
        binding = read_binding(path)
        name = binding.route
        if name in entries:
            raise ValueError("duplicate_binding")
        row = rows.get(name)
        if not row or (binding.kind, binding.pool) != (row["kind"], row["pool"]):
            raise ValueError("binding_mismatch")
        # Resolve relative to the registry on the same volume. No copying of bindings.
        try:
            relative = os.path.relpath(path.absolute(), output.absolute().parent)
        except ValueError:
            raise ValueError("invalid_registry_path") from None
        entries[name] = {
            "file": relative,
            "sha256": binding.fingerprint,
            "scope": scope(binding),
            "model": binding.model,
            "max_parallel": binding.limits.max_parallel,
            "max_attempts": binding.limits.max_attempts,
        }
    data = {"schema": _SCHEMA, "profile": policy, "bindings": entries}
    _parse(data, output.absolute())
    snapshot = (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode()
    if len(snapshot) > 256 * 1024:
        raise ValueError("registry_too_large")
    try:
        fd = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise ValueError("output_exists") from None
    with os.fdopen(fd, "wb") as stream:
        stream.write(snapshot)
    return {"saved": True, "registered": list(entries), "live_probe": False}
