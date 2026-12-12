"""Static route preview. This module never resolves credentials or starts executors."""

import re
from typing import TypedDict


class _Candidate(TypedDict):
    id: str
    kind: str
    pool: str | None
    priority: int


def identifier(value: object) -> bool:
    return (
        isinstance(value, str)
        and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}", value) is not None
    )


def plan(
    profile: object,
    capability: str,
    *,
    local_only: bool = False,
    pool: str | None = None,
    route_id: str | None = None,
) -> dict[str, object]:
    """Validate the entire profile and rank eligible routes. Lower priority numbers win."""
    if pool is not None and (not identifier(pool) or local_only):
        raise ValueError("invalid_pool")
    if route_id is not None and not identifier(route_id):
        raise ValueError("invalid_route")
    selected_pool = pool
    if not identifier(capability) or type(local_only) is not bool:
        raise ValueError("Invalid preview request")
    if (
        not isinstance(profile, dict)
        or profile.keys() != {"version", "routes"}
        or type(profile["version"]) is not int
        or profile["version"] != 1
        or not isinstance(profile["routes"], list)
    ):
        raise ValueError("Expected a v1 profile with a routes array")

    seen: set[str] = set()
    candidates: list[_Candidate] = []
    excluded: list[dict[str, str]] = []
    fields = {"id", "kind", "pool", "enabled", "capabilities", "priority"}
    for index, route in enumerate(profile["routes"]):
        if not isinstance(route, dict) or route.keys() != fields:
            raise ValueError(f"Invalid fields in routes[{index}]")

        name, kind, pool = route["id"], route["kind"], route["pool"]
        capabilities, priority = route["capabilities"], route["priority"]
        if (
            not identifier(name)
            or name in seen
            or kind not in ("local", "api", "cli")
            or (pool is not None if kind == "local" else not identifier(pool))
            or type(route["enabled"]) is not bool
            or type(priority) is not int
            or priority < 0
            or not isinstance(capabilities, list)
            or not capabilities
            or not all(map(identifier, capabilities))
            or len(capabilities) != len(set(capabilities))
        ):
            raise ValueError(f"Invalid or duplicate route at routes[{index}]")
        seen.add(name)

        if not route["enabled"]:
            reason = "disabled"
        elif local_only and kind != "local":
            reason = "local_only"
        elif selected_pool is not None and pool != selected_pool:
            reason = "other_pool"
        elif route_id is not None and name != route_id:
            reason = "other_route"
        elif capability not in capabilities:
            reason = "unsupported"
        elif capability == "vision" and kind != "api":
            reason = "vision_requires_api"
        else:
            candidates.append({"id": name, "kind": kind, "pool": pool, "priority": priority})
            continue
        excluded.append({"id": name, "reason": reason})

    candidates.sort(key=lambda item: (item["priority"], item["id"]))
    return {
        "preview": True,
        "capability": capability,
        "local_only": local_only,
        "selected": candidates[0]["id"] if candidates else None,
        "candidates": candidates,
        "excluded": excluded,
    }
