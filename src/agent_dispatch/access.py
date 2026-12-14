"""Per-user controls for headless jobs. They can restrict, never grant, access."""

import json
import os
from pathlib import Path

from .private_files import read_regular

_INVALID = "dispatch_access_invalid"
DENIALS = frozenset(
    {_INVALID, "dispatch_disabled", "dispatch_api_disabled", "dispatch_agents_disabled"}
)


def directory() -> Path:
    """Resolve the same directory for CLI, stdio and detached workers."""
    override = os.environ.get("MIRAGE_DATA_DIR")
    try:
        root = Path(override) if override is not None else Path.home() / ".agy-mirage"
    except RuntimeError:
        raise ValueError(_INVALID) from None
    if not root.is_absolute():
        raise ValueError(_INVALID)
    return root


def _unique(items: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(items)
    if len(fields) != len(items):
        raise ValueError(_INVALID)
    return fields


def status() -> dict[str, object]:
    path = directory() / "dispatch-access.json"
    try:
        path.lstat()
    except FileNotFoundError:
        # Standalone installations that never used the desktop keep their original policy.
        return dict(version=1, enabled=True, api=True, agents=True, configured=False)
    except OSError:
        raise ValueError(_INVALID) from None
    try:
        raw = read_regular(path, 4096, _INVALID)
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    except (ValueError, RecursionError):
        raise ValueError(_INVALID) from None
    if (
        not isinstance(data, dict)
        or data.keys() != {"version", "enabled", "api", "agents"}
        or type(data["version"]) is not int
        or data["version"] != 1
        or any(type(data[key]) is not bool for key in ("enabled", "api", "agents"))
    ):
        raise ValueError(_INVALID)
    return dict(data, configured=True)


def require(kind: str) -> None:
    # The chosen executor is immutable. A denial cannot trigger route reselection.
    policy = status()
    if not policy["enabled"]:
        raise ValueError("dispatch_disabled")
    if kind == "api" and not policy["api"]:
        raise ValueError("dispatch_api_disabled")
    if kind == "cli" and not policy["agents"]:
        raise ValueError("dispatch_agents_disabled")
