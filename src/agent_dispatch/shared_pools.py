"""Operator-only shared-account enrollment. No requests, transfers, or credential output."""

from __future__ import annotations

import argparse
import hmac
import json
import secrets
import sqlite3
import time
from collections import defaultdict
from typing import Any

from . import pool_identity as identity
from . import windows
from .private_files import encode_json
from .project import Project, load_project
from .queue import Queue, digest
from .routing import identifier
from .worker import Binding


def add_shared_pool_commands(commands: argparse._SubParsersAction[argparse.ArgumentParser]) -> None:
    cmd = commands.add_parser("pool-guard", help="离线审计项目凭据重用或锁定已确认的同账户额度池")
    sub = cmd.add_subparsers(dest="guard_action", required=True)
    sub.add_parser("audit", help="本地核查已授权绑定及同一凭据重复映射，不显示凭据")
    bind = sub.add_parser("bind", help="预览或确认整个池的账户与凭据，首次启用前停用旧宿主")
    bind.add_argument("pool")
    bind.add_argument("--account", required=True, help="已独立核实的账户别名，禁止使用密钥")
    bind.add_argument("--if-plan", help="确认本机最新预览中的 plan_sha256")


def _members(project: Project) -> list[Binding]:
    """Inspect only routes within this project's grants, respecting pins and scope."""
    registry = project.registry
    if registry is None:
        return []
    result = []
    for route, ref in registry.entries.items():
        row = registry.routes[route]
        if row["enabled"] and any(
            name in row["capabilities"]
            and (name != "vision" or row["kind"] == "api")
            and row["pool"] == grant["pool"]
            and ref.scope == grant["scope"]
            and grant["route"] in (None, route)
            for name, grant in project.grants.items()
        ):
            result.append(registry.resolve(route))
    return result


def _audit(db: sqlite3.Connection, members: list[Binding]) -> tuple[dict[str, Any], bool]:
    active = identity.available(db)
    key = identity.salt(db) if active else secrets.token_bytes(32)
    values: dict[str, set[str]] = defaultdict(set)
    groups: dict[str, list[dict[str, Any]]] = defaultdict(list)
    issues = False
    for b in members:
        status = identity.reason(db, b.pool, b.fingerprint, b.credential_refs)
        if not b.key_env and not b.session:
            status = status or "custom_identity_unknown"
        else:
            tag = identity.credential(key, b.credential_refs[0])
            if tag is None:
                status = status or "missing_credential"
            else:
                values[tag].add(b.pool)
        issues |= status is not None
        groups[b.pool].append({"route": b.route, "state": status or "available"})
    unseen_pools = (
        sum(pool not in groups for (pool,) in db.execute("SELECT pool FROM guarded_pools"))
        if active
        else 0
    )
    issues |= unseen_pools > 0
    conflicts = [sorted(pools) for pools in values.values() if len(pools) > 1]
    result = []
    for pool, routes in groups.items():
        pinned = identity.tags(db, pool) if active else {}
        current = {b.fingerprint for b in members if b.pool == pool}
        lost = len(set(pinned) - current)
        issues |= lost > 0
        result.append(
            dict(
                pool=pool,
                routes=routes,
                confirmed=bool(pinned),
                missing_bindings=lost,
                distinct_credentials=sum(pool in pools for pools in values.values()),
            )
        )
    return dict(
        schema="agent-dispatch.pool-audit/v1",
        online=False,
        pools=result,
        repeated_across_pools=conflicts,
        missing_pools=unseen_pools,
        provider_account_verified=False,
    ), not issues and not conflicts


def _bind(
    db: sqlite3.Connection,
    project: Project,
    members: list[Binding],
    pool: str,
    account: str,
    approved: str | None,
) -> dict[str, Any]:
    if not identifier(pool) or not identifier(account):
        raise ValueError("invalid_pool_identity")
    selected = [b for b in members if b.pool == pool]
    if not selected:
        raise ValueError("no_authorized_binding")
    identity.initialize(db)
    key = identity.salt(db)
    label = identity.account_tag(key, account)
    existing = db.execute(
        "SELECT account,revision FROM guarded_pools WHERE pool=?", (pool,)
    ).fetchone()
    if existing and existing[0] != label:
        raise ValueError("pool_account_conflict")
    if db.execute(
        "SELECT 1 FROM guarded_pools WHERE pool<>? AND account=?", (pool, label)
    ).fetchone():
        raise ValueError("pool_account_conflict")
    members_by_hash = {}
    for b in selected:
        if b.kind != "api" and not b.session:
            raise ValueError("custom_identity_unknown")
        b.preflight()
        value = identity.credential(key, b.credential_refs[0])
        if not value:
            raise ValueError("missing_credential")
        members_by_hash[b.fingerprint] = value
    if any(
        identity.credential(key, ref) in members_by_hash.values()
        for b in members
        if b.pool != pool
        for ref in b.credential_refs
    ) or identity.collision(db, pool, members_by_hash.values()):
        raise ValueError("credential_pool_conflict")
    limits = selected[0].limits
    prior_pool = db.execute(
        "SELECT max_parallel,max_attempts FROM pools WHERE pool=?", (pool,)
    ).fetchone()
    if prior_pool and tuple(prior_pool) != (limits.max_parallel, limits.max_attempts):
        raise ValueError("pool_limits_changed")
    for row in db.execute("SELECT pool,policy FROM pool_windows"):
        if (row[0] == pool) != (json.loads(row[1])["account"] == account):
            raise ValueError("window_binding_conflict")

    now = time.time()
    view = windows.status(db, pool, now)
    if view["configured"]:
        reader = view["reader_sha256"]
        if view["source"] == "minimax-cn":
            if not any(digest(b.credential_refs[0]) == reader for b in selected):
                raise ValueError("pool_reader_unconfirmed")
        elif view["source"] != "manual" and reader not in members_by_hash:
            raise ValueError("pool_reader_unconfirmed")
        if view["scope"] == "key" and len(set(members_by_hash.values())) != 1:
            raise ValueError("key_window_not_shared")
    current = identity.tags(db, pool)
    changed = members_by_hash != current
    if changed:
        if (
            view.get("error") == "refreshing"
            or db.execute(
                "SELECT 1 FROM jobs WHERE state IN ('running','cancelling','review','uncertain','pending') "
                "AND json_extract(spec,'$.pool')=? LIMIT 1",
                (pool,),
            ).fetchone()
        ):
            raise ValueError("pool_identity_unsettled")
    revision = existing[1] if existing else None
    quota = db.execute("SELECT observed_at FROM quota_snapshots WHERE pool=?", (pool,)).fetchone()
    plan = hmac.digest(
        key,
        encode_json(
            [
                pool,
                label,
                revision,
                project.generation,
                members_by_hash,
                view.get("generation"),
                view.get("observed_at"),
                quota[0] if quota else None,
            ]
        ),
        "sha256",
    ).hex()
    result = dict(
        schema="agent-dispatch.pool-guard/v1",
        pool=pool,
        routes=[b.route for b in selected],
        distinct_credentials=len(set(members_by_hash.values())),
        changed=changed,
        removed_bindings=len(set(current) - set(members_by_hash)),
        rotated_credentials=sum(
            current[binding] != value
            for binding, value in members_by_hash.items()
            if binding in current
        ),
        max_parallel=limits.max_parallel,
        initial_max_attempts=limits.max_attempts,
        plan_sha256=plan,
        applied=False,
        provider_account_verified=False,
        recheck_quota=changed and quota is not None,
        recheck_windows=changed and view["configured"],
        requires_updated_workers=True,
    )
    if approved is None:
        return result
    if not approved.isascii() or not hmac.compare_digest(plan, approved):
        raise ValueError("stale_pool_identity")
    if not changed:
        return dict(result, applied=True)
    project.require_current()
    db.execute(
        "INSERT INTO guarded_pools VALUES(?,?,?,?) ON CONFLICT(pool) DO UPDATE SET "
        "revision=excluded.revision,confirmed_at=max(confirmed_at,excluded.confirmed_at)",
        (pool, label, secrets.token_hex(16), now),
    )
    db.executemany(
        "INSERT OR IGNORE INTO guard_keys VALUES(?,?)",
        [(value, pool) for value in set(members_by_hash.values())],
    )
    db.execute("DELETE FROM guarded_bindings WHERE pool=?", (pool,))
    db.executemany(
        "INSERT INTO guarded_bindings VALUES(?,?,?)",
        [(binding, pool, value) for binding, value in members_by_hash.items()],
    )
    identity.install_fence(db)
    # Never reuse a positive observation made under an earlier identity. Preserve
    # attempt history, charges and all cumulative ceilings across key rotations.
    if quota:
        db.execute("UPDATE quota_snapshots SET remaining=NULL WHERE pool=?", (pool,))
    if view["configured"]:
        empty = {name: windows.reading(unit, None) for name, unit in view["units"].items()}
        db.execute(
            "UPDATE pool_windows SET readings=?, observed_at=NULL,error='identity_changed',"
            "generation=generation+1, minimum=max(minimum,?,coalesce(observed_at,0)) WHERE pool=?",
            (json.dumps(empty), now, pool),
        )
    return dict(result, applied=True)


def shared_pool_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "pool-guard":
        return None
    project = load_project(args.project)
    members = _members(project)
    queue = Queue(args.db)
    with queue._connect(write=args.guard_action == "bind") as db:
        if args.guard_action == "audit":
            return _audit(db, members)
        return _bind(db, project, members, args.pool, args.account, args.if_plan), True
