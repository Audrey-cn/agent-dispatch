"""Operator-only window configuration. Only an explicit refresh contacts a provider."""

import argparse
import os
import sqlite3
import time
from collections.abc import Callable, Iterator
from contextlib import closing, contextmanager
from decimal import Decimal
from pathlib import Path
from typing import Any

from . import pool_identity, windows
from .balance import _SOURCES, read_balance
from .environment import CredentialSnapshot
from .http_api import validate_api
from .plan_usage import _SOURCE, plan_usage
from .queue import Queue, digest, schema_features
from .routing import identifier
from .worker import Binding, parse_binding, read_config

_CURRENCIES = {"moonshot-cn": "CNY", "moonshot-intl": "USD", "openrouter": "USD"}
_ERRORS = (
    "missing_credential",
    "auth_error",
    "network_error",
    "timeout",
    "rate_limited",
    "invalid_response",
    "response_too_large",
    "redirect",
    "http_error",
)


def add_window_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    group = commands.add_parser("windows", help="管理共享池的账户和多窗口观测，只有 refresh 联网")
    actions = group.add_subparsers(dest="window_action", required=True)
    show = actions.add_parser("show", help="查看窗口、时效和暂停原因")
    bind = actions.add_parser("bind", help="固定池、账户别名和只读来源")
    observe = actions.add_parser("observe", help="手工录入整组窗口，时间为 Unix 秒")
    refresh = actions.add_parser("refresh", help="显式查询已绑定的只读接口，失败暂停派工")
    for cmd in (show, bind, observe, refresh):
        cmd.add_argument("pool")
        if cmd != show:
            cmd.add_argument("--account", required=True, help="账户别名，禁止放凭据")
        if cmd in (bind, refresh):
            reader = cmd.add_mutually_exclusive_group(required=cmd == refresh)
            reader.add_argument("--binding", type=Path, help="可信的同池 API 绑定文件")
            reader.add_argument("--key-env", help="MiniMax 国内版订阅 Key 的环境变量名")
        if cmd in (bind, observe):
            cmd.add_argument("--preview", action="store_true", help="预览，不保存变更")
    bind.add_argument(
        "--source", choices=("manual", "minimax-cn", "deepseek", *_CURRENCIES), required=True
    )
    bind.add_argument("--ttl", type=int, required=True, help="观测有效秒数")
    bind.add_argument("--currency", choices=("CNY", "USD"), help="仅 DeepSeek 必填")
    bind.add_argument(
        "--window",
        action="append",
        default=[],
        help="手工窗口 名称=单位，可重复。支持 " + ", ".join(windows.UNITS),
    )
    observe.add_argument(
        "--remaining", action="append", required=True, help="名称=剩余值 或 名称=unknown，可重复"
    )
    observe.add_argument("--reset-at", action="append", default=[], help="名称=重置时间，可重复")
    observe.add_argument("--observed-at", type=float, help="观测时间，默认现在")


def _pairs(values: list[str]) -> dict[str, str]:
    pairs: dict[str, str] = {}
    for pair in values:
        key, _, value = pair.partition("=")
        if not identifier(key) or key in pairs or not value:
            raise ValueError("invalid_window")
        pairs[key] = value
    return pairs


def _reader(args: argparse.Namespace, source: str) -> tuple[str | None, Binding | None]:
    if source == "manual":
        if args.binding is not None or args.key_env is not None:
            raise ValueError("window_binding_conflict")
        return None, None
    if source == "minimax-cn":
        validate_api(_SOURCE, "general", args.key_env, 1)
        return digest(args.key_env), None
    if args.binding is None:
        raise ValueError("api_binding_required")
    data = read_config(args.binding)
    if not isinstance(data, dict) or data.get("kind") != "api":
        raise ValueError("api_binding_required")
    binding = parse_binding(data, args.binding.parent)
    target = _SOURCES.get(binding.endpoint)
    if binding.pool != args.pool or not target or target[0] != source:
        raise ValueError("window_binding_conflict")
    return binding.fingerprint, binding


def _policy(args: argparse.Namespace) -> tuple[dict[str, Any], Binding | None]:
    source = args.source
    if (
        not 1 <= args.ttl <= 31 * 86400
        or (source != "manual" and args.window)
        or (source == "deepseek") != (args.currency is not None)
    ):
        raise ValueError("invalid_window")
    if source == "manual":
        units = _pairs(args.window)
        if not 1 <= len(units) <= 16 or not set(units.values()) <= set(windows.UNITS):
            raise ValueError("invalid_window")
    elif source == "minimax-cn":
        units = {"5h": "percent", "weekly": "percent"}
    else:
        units = {"balance": _CURRENCIES.get(source, args.currency)}
    sha, reader = _reader(args, source)
    return {
        "pool": args.pool,
        "account": args.account,
        "source": source,
        "scope": {"minimax-cn": "subscription", "openrouter": "key", "manual": "manual"}.get(
            source, "account"
        ),
        "ttl": args.ttl,
        "units": units,
        "reader_sha256": sha,
    }, reader


def _manual(args: argparse.Namespace, units: dict[str, str], observed: float) -> dict[str, Any]:
    amounts = _pairs(args.remaining)
    resets = _pairs(args.reset_at)
    if amounts.keys() != units.keys() or not resets.keys() <= units.keys():
        raise ValueError("invalid_window")
    readings = {}
    for name, amount in amounts.items():
        try:
            reset = float(resets[name]) if name in resets else None
        except ValueError:
            raise ValueError("invalid_window_time") from None
        if reset is not None and reset <= observed:
            raise ValueError("invalid_window_time")
        readings[name] = windows.reading(
            units[name], None if amount == "unknown" else amount, reset
        )
    return readings


def _normalize(
    view: dict[str, Any], response: dict[str, Any], binding: Binding | None
) -> dict[str, Any]:
    """Project only known fields from the read-only adapters into the queue."""
    source = view["source"]
    if response["provider"] != source or response["scope"] != view["scope"]:
        raise ValueError
    if binding is not None:
        if (
            response["source"] != _SOURCES[binding.endpoint][1]
            or response["pool"] != binding.pool
            or response["route"] != binding.route
        ):
            raise ValueError
        unit = view["units"]["balance"]
        amounts = [r["remaining"] for r in response["balances"] if r["currency"] == unit]
        amount = amounts[0] if len(amounts) == 1 else None
        state = "normal"
        if source == "deepseek":
            if type(response["is_available"]) is not bool:
                raise ValueError
            if not response["is_available"]:
                state = "exhausted"
        if source == "openrouter":
            unlimited = response["key_unlimited"]
            if type(unlimited) is not bool:
                raise ValueError
            # No key cap is evidence about this key only, not the account balance.
            entry = windows.reading(unit, None if unlimited else amount)
            entry["key_unlimited"] = unlimited
            return {"balance": entry}
        return {"balance": windows.reading(unit, amount, state=state)}
    if (
        response["source"] != _SOURCE
        or not isinstance(response["windows"], dict)
        or set(response["windows"]) != set(view["units"])
    ):
        raise ValueError
    readings = {}
    for name, row in response["windows"].items():
        state, used, reset = row["status"], row["used_percent"], row["reset_at"]
        if used is not None and (type(used) not in (int, float) or not 0 <= used <= 100):
            raise ValueError
        remaining = None if used is None else format(Decimal(100) - Decimal(str(used)), "f")
        if state == "normal" and reset is None:
            state = "unknown"
        readings[name] = windows.reading("percent", remaining, reset, state=state)
    return readings


def _finish(
    queue: Queue,
    view: dict[str, Any],
    generation: int,
    binding: Binding | None,
    key_env: str,
    credentials: CredentialSnapshot,
) -> tuple[object, bool]:
    # Deliberately outside the SQLite transaction. A later refresh supersedes this one.
    readings: dict[str, Any] = {}
    observed: float | None = None
    error: str | None = "invalid_response"
    try:
        with credentials.use():
            response: dict[str, Any] = (
                read_balance(binding) if binding else plan_usage(view["source"], key_env)
            )
        if response["error"] is None:
            readings = _normalize(view, response, binding)
            observed, error = response["observed_at"], None
        elif response["error"] in _ERRORS:
            error = response["error"]
    except (ValueError, TypeError, KeyError, OSError):
        pass
    with _edit(queue, view["pool"]) as (db, now):
        try:
            pool_identity.check_reader(
                db,
                view,
                binding_sha=binding.fingerprint if binding else None,
                key_env=binding.key_env if binding else key_env,
            )
        except ValueError:
            error = "pool_reader_unconfirmed"
        result = windows.record(
            db, view["pool"], readings, observed, now, generation=generation, error=error
        )
        return result, result["error"] is None


def _preview(
    db: sqlite3.Connection, path: Path, pool: str, verify: Callable[[sqlite3.Connection], None]
) -> None:
    """Copy only this pool into memory. Never create or migrate the real queue."""
    windows.upgrade_v2(db)
    if path.is_symlink():
        raise ValueError("invalid_db_path")
    if not path.exists():
        return
    info = path.stat()
    if not path.is_file() or info.st_nlink != 1:
        raise ValueError("invalid_db_path")
    if os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077):
        raise ValueError("unsafe_db_permissions")
    with closing(sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True)) as source:
        if source.execute("PRAGMA application_id").fetchone()[0] != 1094995012:
            raise ValueError("unsupported_db_version")
        version = schema_features(source).version
        if version in (1, 2):
            return
        if version not in (3, 4, 5):
            raise ValueError("unsupported_db_version")
        verify(source)
        row = source.execute("SELECT * FROM pool_windows WHERE pool=?", (pool,)).fetchone()
        if row:
            db.execute("INSERT INTO pool_windows VALUES(?,?,?,?,?,?,?,?)", row)


@contextmanager
def _edit(queue: Queue, pool: str) -> Iterator[tuple[sqlite3.Connection, float]]:
    """Keep the original check time when rolling back an invalid edit."""
    with queue.write() as db:
        now = time.time()
        db.execute("SAVEPOINT edit")
        try:
            yield db, now
        except ValueError:
            db.execute("ROLLBACK TO edit")
            windows.status(db, pool, now)
            db.commit()
            raise


@contextmanager
def _simulation(
    path: Path, pool: str, verify: Callable[[sqlite3.Connection], None]
) -> Iterator[tuple[sqlite3.Connection, float]]:
    with closing(sqlite3.connect(":memory:")) as db:
        _preview(db, path, pool, verify)
        yield db, time.time()


def _observe(
    db: sqlite3.Connection, args: argparse.Namespace, view: dict[str, Any], now: float
) -> dict[str, Any]:
    if view["source"] != "manual":
        raise ValueError("window_binding_conflict")
    observed = args.observed_at if args.observed_at is not None else now
    readings = _manual(args, view["units"], observed)
    return windows.record(db, args.pool, readings, observed, now)


def window_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "windows":
        return None
    action = args.window_action
    if not identifier(args.pool) or (action != "show" and not identifier(args.account)):
        raise ValueError("invalid_window")
    policy, reader = _policy(args) if action == "bind" else (None, None)

    def verify(db: sqlite3.Connection) -> None:
        if policy:
            pool_identity.check_reader(
                db,
                policy,
                binding_sha=reader.fingerprint if reader else None,
                key_env=reader.key_env if reader else args.key_env,
            )

    preview = getattr(args, "preview", False)
    queue = None if preview else Queue(args.db)
    transaction = _edit(queue, args.pool) if queue else _simulation(args.db, args.pool, verify)
    with transaction as (db, now):
        if policy:
            if not preview:
                verify(db)
            result = windows.bind(db, policy, now)
        else:
            view = windows.status(db, args.pool, now)
            if action == "show":
                return view, True
            if not view["configured"]:
                raise ValueError("windows_not_configured")
            if args.account != view["account"]:
                raise ValueError("window_binding_conflict")
            if action == "observe":
                result = _observe(db, args, view, now)
            elif action == "refresh":
                sha, binding = _reader(args, view["source"])
                if sha != view["reader_sha256"]:
                    raise ValueError("window_binding_conflict")
                variable = binding.key_env if binding else args.key_env
                credentials = CredentialSnapshot((variable,))
                try:
                    with credentials.use():
                        pool_identity.check_reader(
                            db,
                            view,
                            binding_sha=binding.fingerprint if binding else None,
                            key_env=variable,
                        )
                except ValueError:
                    # A lost reader must invalidate earlier positive readings as well.
                    generation = windows.start_refresh(db, view, now)
                    result = windows.record(
                        db,
                        args.pool,
                        {},
                        None,
                        now,
                        generation=generation,
                        error="pool_reader_unconfirmed",
                    )
                    return result, False
                generation = windows.start_refresh(db, view, now)
            else:
                raise ValueError("invalid_window")
    if action == "refresh":
        if queue is None:
            raise ValueError("invalid_window")
        return _finish(queue, view, generation, binding, args.key_env, credentials)
    if preview:
        result["preview"] = True
    return result, True
