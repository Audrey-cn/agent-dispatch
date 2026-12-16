"""One opt-in stable feed for data, independent of dispatch, credentials and feedback."""

import argparse
import sqlite3
from pathlib import Path
from time import time
from urllib.parse import urlsplit

from .execution import Execution
from .http_api import _request, validate_api
from .pack_release import MAX_RELEASE_BYTES, Release, validate_key, verify_release
from .pack_store import changes
from .packs import Pack, parse_pack, starter_bytes
from .private_files import read_regular
from .update_cache import Subscription, cache, read, save

_INTERVAL = 86400


def _now() -> int:
    return int(time())


def _source(value: str) -> str:
    if "://" in value:
        validate_api(value, "stable", "DISPATCH_UNUSED", 1)
        if urlsplit(value).scheme != "https":
            raise ValueError("https_required")
        return value
    if not value or value.startswith(("\\\\", "//")):
        raise ValueError("invalid_update_source")
    return str(Path(value).absolute())


def _fetch(source: str, *, automatic: bool) -> bytes:
    if _source(source) != source:
        raise ValueError("invalid_update_source")
    if "://" not in source:
        return read_regular(Path(source), MAX_RELEASE_BYTES, "invalid_update_file")
    response = _request(
        source,
        None,
        timeout=2 if automatic else 10,
        limit=MAX_RELEASE_BYTES,
        cancelled=lambda: False,
    )
    if isinstance(response, Execution):
        raise ValueError(response.error or "update_unavailable")
    return response


def _active(sub: Subscription) -> Pack:
    if sub.active is None:
        return parse_pack(starter_bytes())
    return verify_release(sub.active, sub.key, now=None).pack


def _pending(sub: Subscription) -> Release | None:
    return verify_release(sub.pending, sub.key, now=None) if sub.pending is not None else None


def _review(old: Pack, new: Pack) -> bool:
    # Determine impact locally. A publisher doesn't get to label its own change safe.
    if old.requires != new.requires or old.required_entries != new.required_entries:
        return True
    return any(
        new.entries[kind].get(name) != entry
        for kind in ("template", "rule")
        for name, entry in old.entries[kind].items()
    )


def _receive(sub: Subscription, raw: bytes, now: int) -> str | None:
    candidate = verify_release(raw, sub.key, now=now)
    active = _active(sub)
    pending = _pending(sub)
    high = pending.pack if pending else active
    new = candidate.pack
    if new.revision < high.revision:
        raise ValueError("pack_rollback")
    if new.revision == high.revision:
        if new.sha256 != high.sha256:
            raise ValueError("pack_revision_conflict")
        # Renewing the same bytes may refresh a signature, never grant approval.
        if pending:
            if candidate.expires > pending.expires:
                sub.pending = raw
        elif (
            sub.active is None
            or candidate.expires > verify_release(sub.active, sub.key, now=None).expires
        ):
            sub.active = raw
        return None
    if _review(active, new):
        sub.pending = raw
        return "review_required"
    sub.active = raw
    sub.pending = None
    return None


def _refresh(sub: Subscription, *, automatic: bool) -> str | None:
    try:
        raw = _fetch(sub.source, automatic=automatic)
        notice = _receive(sub, raw, _now())
    except ValueError as exc:
        code = str(exc)
        notice = code if sub.error != code else None
        sub.error = code
    else:
        sub.error = None
    sub.checked = _now()
    return notice


def _status(sub: Subscription | None) -> dict[str, object]:
    if sub is None or not sub.enabled:
        return {"subscribed": False, "active_revision": parse_pack(starter_bytes()).revision}
    current = verify_release(sub.active, sub.key, now=None) if sub.active else None
    active = current.pack if current else parse_pack(starter_bytes())
    pending = _pending(sub)
    review: dict[str, object] | None = None
    if pending:
        delta = changes(active, pending.pack)
        impact = {}
        for name in delta["changed"] + delta["removed"] + delta["added"]:
            kind, identifier = name.split("/")
            if kind in ("rule", "template"):
                impact[name] = {
                    "before": active.entries[kind].get(identifier),
                    "after": pending.pack.entries[kind].get(identifier),
                }
        review = {
            **pending.pack.reference(),
            "changes": delta,
            "impact": impact,
            "expires": pending.expires,
            "expired": _now() >= pending.expires,
        }
        if pending.issued <= _now() < pending.expires:
            review["approve"] = f"agent-dispatch pack approve --sha256 {pending.pack.sha256}"
    return {
        "subscribed": True,
        "active_revision": active.revision,
        "active_sha256": active.sha256,
        "active_valid_until": current.expires if current else None,
        "stale": current is not None and _now() >= current.expires,
        "pending": review,
        "last_check": sub.checked,
        "next_check": sub.checked + _INTERVAL,
        "last_error": sub.error,
    }


def _subscribe(source: str, key: str) -> dict[str, object]:
    source = _source(source)
    validate_key(key)
    with cache() as db:
        old = read(db)
        if old and old.enabled:
            raise ValueError("already_subscribed")
    raw = _fetch(source, automatic=False)
    verify_release(raw, key, now=_now())
    with cache(write=True, create=True) as db:
        if db is None:
            raise ValueError("unsafe_update_cache")
        old = read(db)
        if old and old.enabled:
            raise ValueError("already_subscribed")
        if old and old.key != key:
            raise ValueError("pinned_key_mismatch")
        sub = old or Subscription(source, key)
        _receive(sub, raw, _now())
        sub.source, sub.enabled, sub.checked, sub.error = source, 1, _now(), None
        save(db, sub)
        return _status(sub)


def manage_updates(args: argparse.Namespace) -> tuple[dict[str, object], bool]:
    if args.action == "subscribe":
        return _subscribe(args.source, args.public_key), True
    with cache(write=args.action != "status") as db:
        sub = read(db)
        if args.action == "status":
            return _status(sub), True
        if db is None or not sub or not sub.enabled:
            raise ValueError("not_subscribed")
        if args.action == "unsubscribe":
            sub.enabled = 0
        elif args.action == "approve":
            if not sub.pending:
                raise ValueError("no_pending_update")
            pending = verify_release(sub.pending, sub.key, now=_now())
            if pending.pack.sha256 != args.sha256:
                raise ValueError("pending_changed")
            sub.active, sub.pending = sub.pending, None
        else:
            _refresh(sub, automatic=False)
        save(db, sub)
        return _status(sub), args.action != "update" or sub.error is None


def _due(sub: Subscription) -> bool:
    return not 0 <= _now() - sub.checked < _INTERVAL


def selected_pack() -> Pack:
    """Explicit --template without a file needs an active, verified subscription."""
    with cache() as db:
        sub = read(db)
    if not sub or not sub.enabled:
        raise ValueError("pack_required")
    return _active(sub)


def automatic_update() -> tuple[Pack | None, dict[str, str] | None]:
    """Only called from providers/report. No subscription means no writes or network."""
    active = None
    notice = None
    try:
        with cache() as db:
            sub = read(db)
        if not sub or not sub.enabled:
            return None, None
        active = _active(sub)
        if _due(sub):
            with cache(write=True) as db:
                # Another command may already have checked or disabled the channel.
                sub = read(db)
                if db is None or not sub or not sub.enabled:
                    return None, None
                if _due(sub):
                    notice = _refresh(sub, automatic=True)
                    save(db, sub)
            active = _active(sub)
    except sqlite3.OperationalError as exc:
        if getattr(exc, "sqlite_errorcode", 0) == sqlite3.SQLITE_BUSY:
            return active, None
        notice = "update_cache_unavailable"
    except (ValueError, OSError, sqlite3.Error):
        notice = "update_cache_unavailable"
    if not notice:
        return active, None
    if notice == "review_required":
        message = "更新涉及已有模板、规则或必需能力。继续使用原配置，可查看差异后确认。"
    elif notice == "update_cache_unavailable":
        message = "无法读取或保存模板订阅，请检查本机缓存。"
    else:
        message = "模板更新未生效，继续使用原配置。下次检查时会重试。"
    return active, {"code": notice, "message": message, "action": "agent-dispatch pack status"}
