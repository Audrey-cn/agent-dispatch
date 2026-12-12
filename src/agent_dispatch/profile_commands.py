"""Offline per-capability route evidence and operator-controlled ranking preview."""

import argparse
from dataclasses import replace
from typing import Any

from .model_profiles import profile_for
from .project import Project, load_project
from .providers import endpoint_preset
from .queue import Queue
from .selection import history_reader


def profiles(
    project: Project,
    q: Queue,
    capability: str,
    *,
    route: str | None = None,
    adaptive: bool | None = None,
) -> dict[str, Any]:
    policy = project.policy(capability, route)
    project.require_current()
    history = history_reader(q)
    summary = history()
    result: dict[str, Any] = dict(
        schema="agent-dispatch.profiles/v1",
        capability=capability,
        scope=policy.scope if policy else "local",
        pool=policy.pool if policy else None,
        pinned=bool(policy and policy.route),
        configured_adaptive=project.adaptive,
        preview=True,
        live_probe=False,
        history_limit=summary["limit"],
    )
    if not policy:
        local = "local-" + capability
        profile = profile_for(
            summary,
            capability=capability,
            route=local,
            pool=None,
            kind="local",
            binding_hash=None,
            model=None,
        )
        result.update(
            selected=local,
            suggested=local,
            default=local,
            adaptive=False,
            profiles=[
                dict(
                    id=local,
                    kind="local",
                    model=None,
                    priority=0,
                    suggested_priority=0,
                    blocked_by=None,
                    **profile,
                )
            ],
        )
        return result
    if adaptive is not None:
        policy = replace(policy, adaptive=adaptive)
    info, _ = policy.choose(q, history=history)
    result.update({k: info[k] for k in ("default", "selected", "suggested", "adaptive")})
    # Include blocked, authorized bindings so exhausted pools can still be studied.
    # Never let an excluded route enter the set ranked by Selection.
    reasons = {row["id"]: row["reason"] for row in info["excluded"]}
    eligible = {row["id"]: row for row in info["candidates"]}
    items = []
    for name, ref in policy.registry.entries.items():
        row = policy.registry.routes[name]
        if (
            not row["enabled"]
            or policy.route not in (None, name)
            or row["pool"] != policy.pool
            or ref.scope != policy.scope
            or capability not in row["capabilities"]
        ):
            continue
        source = eligible.get(name, {})
        profile = profile_for(
            summary,
            capability=capability,
            route=name,
            pool=policy.pool,
            kind=row["kind"],
            binding_hash=ref.fingerprint,
            model=ref.model,
            supervision=source.get("supervision"),
        )
        # Use the exact fingerprint already scoped by the registry. A custom relay
        # or a CLI model name does not establish the upstream provider's identity.
        direct = row["kind"] == "api"
        preset = None
        if direct and source:
            preset = endpoint_preset(policy.registry.resolve(name).endpoint)
        profile["identity"].update(
            binding_sha256=ref.fingerprint,
            provider_preset=preset,
            harness="direct" if direct else source.get("client"),
            context_mode="brief" if direct else source.get("context_mode"),
            metered_cli=bool(source.get("metered_cli")) if source else None,
        )
        items.append(
            dict(
                id=name,
                kind=row["kind"],
                model=ref.model,
                priority=row["priority"],
                suggested_priority=row["priority"] + profile["advice"]["priority_delta"],
                blocked_by=reasons.get(name),
                **profile,
            )
        )
    order = {candidate["id"]: i for i, candidate in enumerate(info["candidates"])}
    result["profiles"] = sorted(
        items, key=lambda r: (order.get(r["id"], len(order)), r["priority"], r["id"])
    )
    project.require_current()
    return result


def add_profile_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    parser = commands.add_parser(
        "profiles", help="按任务类型查看同池能力画像和选路依据，不启动执行器"
    )
    parser.add_argument("--type", dest="kind", required=True)
    parser.add_argument("--route")
    parser.add_argument(
        "--adaptive",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="只在本次预览模拟启用或关闭历史调序",
    )


def profile_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "profiles":
        return None
    result = profiles(
        load_project(args.project),
        Queue(args.db),
        args.kind,
        route=args.route,
        adaptive=args.adaptive,
    )
    return result, True
