"""Local, coarse research preview. No transport, raw identifiers or per-route groups."""

import os
import sqlite3
import stat
from bisect import bisect_right
from collections import Counter
from collections.abc import Iterator
from contextlib import closing, contextmanager
from datetime import date
from pathlib import Path

from .evidence import report
from .http_api import _decode_json
from .private_files import read_regular
from .queue import Queue, schema_features

_STATES = (
    "answer",
    "tool",
    "handoff",
    "stalled",
    "blocked",
    "unconfirmed",
    "incomplete",
    "cancelled",
    "failed",
    "unknown",
)
_RESCUES = ("rescueAnswers", "rescueTools", "rescueFailed", "rescueIncomplete")
_SIGNALS = {
    "rate_limited": "rateLimited",
    "cooldown_skipped": "cooldownSkipped",
    "tool_result_requests": "resultRequests",
    "unconfirmed": "unconfirmed",
    "rescue_attempts": "rescueAttempts",
}
_JOBS = ("first_pass", "retries", "uncertain", "failed")
_MAX_MIRAGE_BYTES = 1024 * 1024


class FeedbackQueue(Queue):
    """Open an existing journal for reporting without provisioning or upgrading it."""

    def __init__(self, path: Path):
        self.path = path.absolute()

    @contextmanager
    def _connect(self, *, write: bool = False) -> Iterator[sqlite3.Connection]:
        if write:
            raise ValueError("read_only_queue")
        if self.path.drive.startswith("\\"):
            raise ValueError("invalid_db_path")
        info = self.path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise ValueError("invalid_db_path")
        if os.name == "posix" and (info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError("unsafe_db_permissions")
        # SQLite may create -wal and -shm even for mode=ro. Only open the
        # rollback-journal format used by Queue. Keep normal reader locking.
        flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NONBLOCK", 0)
        flags |= getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NOCTTY", 0)
        with os.fdopen(os.open(self.path, flags), "rb") as stream:
            if not os.path.samestat(info, os.fstat(stream.fileno())) or (
                stream.read(20)[18:20] != b"\x01\x01"
            ):
                raise ValueError("unsupported_db_format")
        uri = self.path.as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, isolation_level=None)) as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("PRAGMA temp_store=MEMORY")
            db.execute("BEGIN")
            if (
                db.execute("PRAGMA application_id").fetchone()[0] != 1094995012
                or not schema_features(db).supported
            ):
                raise ValueError("unsupported_db_version")
            yield db


def _group(n: int, counts: dict[str, int]) -> dict[str, object] | None:
    if n < 20:
        return None
    size = ("20-49", "50-99", "100-499", "500+")[bisect_right((50, 100, 500), n)]
    rates = {}
    for key, count in counts.items():
        # Include both extremes, so suppression never reveals whether the event
        # or its complement occurred only a few times, or never occurred at all.
        if min(count, n - count) < 5:
            rates[key] = "suppressed"
        else:
            lower = 20 * (5 * count // n)
            rates[key] = f"{lower}-{lower + 19}%"
    return {"sample_band": size, "rates": rates}


def _dispatch(queue: Queue) -> dict[str, object]:
    summary = report(FeedbackQueue(queue.path), limit=200)
    # Each job has at most one retry. Include unsettled jobs in the denominator.
    counts = {k: sum(group[k] for group in summary["groups"]) for k in _JOBS}
    group = _group(summary["tasks"], counts)
    return {"attempted_jobs": group} if group else {}


def _count(value: object) -> int:
    if type(value) is not int or not 0 <= value < 2**53:
        raise ValueError
    return value


def _mirage(data: object) -> dict[str, object]:
    if (
        not isinstance(data, dict)
        or data.keys() != {"version", "days"}
        or type(data["version"]) is not int
        or data["version"] != 1
        or not isinstance(data["days"], dict)
        or len(data["days"]) > 400
    ):
        raise ValueError
    totals: Counter[str] = Counter()
    for key, day in data["days"].items():
        if (
            not isinstance(day, dict)
            or date.fromisoformat(key).isoformat() != key
            or day.get("date") != key
            or not isinstance(day.get("models"), dict)
            or not isinstance(day.get("fixes"), dict)
        ):
            raise ValueError
        requests = _count(day.get("requests"))
        errors = _count(day.get("errors"))
        if _count(day.get("success")) + errors != requests:
            raise ValueError
        totals["requests"] += requests
        totals["errors"] += errors
        # Legacy buckets may only have outcomes for part of the day's traffic.
        # Each observed request has exactly one state. Audit signals overlap.
        raw = day.get("outcomes", {})
        if not isinstance(raw, dict):
            raise ValueError
        values = {
            name: _count(raw.get(name, 0))
            for name in (
                *_STATES,
                *_RESCUES,
                *_SIGNALS.values(),
                "rescueSlow",
            )
        }
        observed = sum(values[name] for name in _STATES)
        rescues = values["rescueAttempts"]
        if (
            observed > requests
            or any(values[name] > observed for name in _SIGNALS.values())
            or values["rescueSlow"] > rescues
            or sum(values[name] for name in _RESCUES) != rescues
        ):
            raise ValueError
        totals["observed"] += observed
        totals.update(values)

    # receipts and failovers are event counts and may exceed request counts.
    # Per-model, rule, token and date details never become output fields.
    groups = {
        "gateway_requests": _group(totals["requests"], {"http_errors": totals["errors"]}),
        "observed_outcomes": _group(
            totals["observed"], {key: totals[name] for key, name in _SIGNALS.items()}
        ),
        "rescue_attempts": _group(
            totals["rescueAttempts"],
            {"rescue_failed": totals["rescueFailed"], "rescue_slow": totals["rescueSlow"]},
        ),
    }
    return {name: value for name, value in groups.items() if value}


def feedback_preview(
    *, queue: Queue | None = None, mirage: Path | None = None
) -> dict[str, object]:
    """Produce one source's bands. Aggregation does not guarantee anonymity."""
    if (queue is None) == (mirage is None):
        raise ValueError("choose_one_feedback_source")
    if mirage is not None:
        try:
            raw = read_regular(mirage, _MAX_MIRAGE_BYTES, "invalid_mirage_stats")
            groups = _mirage(_decode_json(raw))
        except (ValueError, RecursionError):
            raise ValueError("invalid_mirage_stats") from None
        source = "mirage"
    else:
        if queue is None:
            raise ValueError("choose_one_feedback_source")
        try:
            groups = _dispatch(queue)
        except (OSError, sqlite3.Error, ValueError, RecursionError):
            raise ValueError("invalid_feedback_queue") from None
        source = "dispatch"
    return {
        "schema": "agent-dispatch.feedback/v1",
        "source": source,
        "local_only": True,
        "groups": groups,
    }
