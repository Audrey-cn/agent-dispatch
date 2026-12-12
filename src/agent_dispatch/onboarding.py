"""Build an operator-reviewed group of routes without reading keys or probing services."""

from pathlib import Path
from typing import Any

from .private_files import write_directory
from .providers import model_identifier, provider
from .registry import compile_registry
from .routing import identifier
from .worker import Binding, parse_binding


def initialize(
    name: str,
    *,
    models: list[str],
    pool: str,
    capabilities: list[str],
    output: Path | None = None,
    key_env: str | None = None,
    workspace_id: str | None = None,
    route_prefix: str | None = None,
    timeout: int = 60,
    max_tokens: int = 4096,
    max_parallel: int = 1,
    max_attempts: int = 5,
    limit_field: str | None = None,
    progress_timeout: float | None = None,
    reasoning_limit: int | None = None,
) -> dict[str, object]:
    preset = provider(name)
    endpoint = preset.endpoint(workspace_id)
    prefix = name if route_prefix is None else route_prefix
    if not identifier(prefix) or not identifier(pool):
        raise ValueError("invalid_provider_group")
    if not 1 <= len(models) <= 32 or len(set(models)) != len(models):
        raise ValueError("invalid_model_group")
    if not 1 <= len(capabilities) <= 16:
        raise ValueError("invalid_capabilities")
    settings: dict[str, Any] = {
        "version": 1,
        "kind": "api",
        "pool": pool,
        "endpoint": endpoint,
        "key_env": preset.key_env if key_env is None else key_env,
        "limit_field": preset.limit_field if limit_field is None else limit_field,
        "max_tokens": max_tokens,
        "timeout": timeout,
        "max_parallel": max_parallel,
        "max_attempts": max_attempts,
    }
    if progress_timeout is not None or reasoning_limit is not None:
        settings["supervision"] = {
            "progress_timeout": progress_timeout,
            "reasoning_limit": reasoning_limit,
        }
    directory = output or Path(".")
    files: dict[str, object] = {}
    rows: list[dict[str, Any]] = []
    bindings: list[tuple[Path, Binding]] = []
    summary = []
    for index, model in enumerate(models, 1):
        if not model_identifier(model):
            raise ValueError("invalid_model_id")
        route = f"{prefix}-{index:02}"
        config = {**settings, "route": route, "model": model}
        filename = f"model-{index:02}.binding.json"
        bindings.append((directory / filename, parse_binding(config, directory)))
        files[filename] = config
        rows.append(
            {
                "id": route,
                "kind": "api",
                "pool": pool,
                "priority": index,
                "enabled": True,
                "capabilities": capabilities,
            }
        )
        summary.append({"route": route, "model": model, "file": filename, "priority": index})

    profile = {"version": 1, "routes": rows}
    files["profile.json"] = profile
    files["resources.local.json"] = compile_registry(
        profile, bindings, directory / "resources.local.json"
    )
    if output is not None:
        write_directory(output, files)
    return {
        "provider": name,
        "live_probe": False,
        "saved": output is not None,
        "settings": settings,
        "capabilities": capabilities,
        "routes": summary,
        "note": preset.note,
        "files": list(files),
    }
