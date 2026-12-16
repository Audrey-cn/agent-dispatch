"""Local registration of operator-approved bindings. Never persist commands or secrets here."""

import os
import re
from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .local_tools import LOCAL_TYPES
from .private_files import encode_json, write_new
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
    if not isinstance(profile, dict):
        raise ValueError("invalid_profile")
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

    def status(
        self, queue: Queue, route: str, *, allow_wait: bool = False
    ) -> tuple[dict[str, Any], Binding | None]:
        row = self.routes[route]
        ref = self.entries.get(route)
        info: dict[str, Any] = {**row, "registered": bool(ref), "reason": None}
        if ref:
            info.update(model=ref.model, scope=ref.scope)
        if not row["enabled"]:
            info["reason"] = "disabled"
            return info, None
        try:
            queue.require_executor_access(row["kind"])
        except ValueError as exc:
            info["reason"] = str(exc)
            return info, None
        if row["kind"] == "local":
            if not any(
                row["id"] == f"local-{c}" and row["capabilities"] == [c] for c in LOCAL_TYPES
            ):
                info["reason"] = "unsupported_local"
        elif not ref:
            info["reason"] = "unregistered"
        else:
            pool = queue.pool_status(row["pool"], ref.limits, binding_hash=ref.fingerprint)
            info["budget"] = pool
            if pool["reason"] and not (
                allow_wait and pool["reason"] in ("pool_busy", "pool_cooldown", "route_cooldown")
            ):
                info["reason"] = pool["reason"]
            else:
                try:
                    binding = self.resolve(route)
                    info.update(binding.session_info())
                    binding.preflight()
                    identity = queue.check_pool_identity(
                        binding.pool, binding.fingerprint, binding.credential_refs
                    )
                    if identity:
                        info["reason"] = identity
                        return info, None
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


def compile_registry(
    policy: object, bindings: Iterable[tuple[Path, Binding]], output: Path
) -> dict[str, Any]:
    rows = _routes(policy)
    entries: dict[str, dict[str, object]] = {}
    for path, binding in bindings:
        name = binding.route
        if name in entries:
            raise ValueError("duplicate_binding")
        row = rows.get(name)
        if not row or (binding.kind, binding.pool) != (row["kind"], row["pool"]):
            raise ValueError("binding_mismatch")
        # Prefer a path relative to the registry; Windows cannot relativize across volumes.
        try:
            relative = os.path.relpath(path.absolute(), output.absolute().parent)
        except ValueError:
            relative = str(path.absolute())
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
    if len(encode_json(data)) > 256 * 1024:
        raise ValueError("registry_too_large")
    return data


def register(profile: Path, bindings: Sequence[Path], output: Path) -> dict[str, object]:
    """Compile explicit trusted references. Missing credentials are checked later."""
    data = compile_registry(read_config(profile), ((p, read_binding(p)) for p in bindings), output)
    write_new(output, data)
    return {"saved": True, "registered": list(data["bindings"]), "live_probe": False}
