"""One local, explicitly enrolled question. No plugins loaded from data, no sender."""

from __future__ import annotations

import hashlib
import json
import re
import secrets
import time
from collections import Counter
from collections.abc import Callable, Iterable
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Protocol

from .consent import ConsentStore

WEEK = 604800
_MINIMUM = 20
_LIMIT = 50
_SCHEMA = "feedback-lab.contribution/v1"
_RATES = tuple(f"{n}-{n + 19}%" for n in range(0, 100, 20)) + ("suppressed",)


def _encode(doc: object) -> bytes:
    return json.dumps(
        doc, ensure_ascii=True, separators=(",", ":"), sort_keys=True, allow_nan=False
    ).encode()


def _hash(raw: bytes) -> str:
    return hashlib.sha256(raw).hexdigest()


def _name(x: object) -> bool:
    return type(x) is str and re.fullmatch("[a-z][a-z0-9_-]{0,63}", x) is not None


@dataclass(frozen=True)
class Question:
    """Host-defined public vocabulary. Never build it from user events or remote queries."""

    app: str
    metric: str
    revision: int
    notice: str
    metrics: tuple[str, ...] = field(default=(), kw_only=True)

    def __post_init__(self) -> None:
        if not (
            _name(self.app)
            and _name(self.metric)
            and type(self.revision) is int
            and 1 <= self.revision <= 9999
            and type(self.notice) is str
            and 0 < len(self.notice.strip()) <= 8192
            and type(self.metrics) is tuple
            and len(self.metrics) <= 8
            and all(_name(name) for name in self.metrics)
            and len(set(self.metrics)) == len(self.metrics)
            and (not self.metrics or self.metric in self.metrics)
        ):
            raise ValueError("invalid_question")

    def public(self) -> dict[str, Any]:
        return dict(
            schema=_SCHEMA,
            app=self.app,
            metric=self.metric,
            revision=self.revision,
            policy_sha256=self.policy,
        )

    @property
    def policy(self) -> str:
        if self.metrics:
            # The selected metric also binds each inbox, digest and review.
            return _hash(_encode([self.grant_policy, self.metric]))
        return _hash(_encode([_SCHEMA, self.app, self.metric, self.revision, self.notice]))

    @property
    def grant_policy(self) -> str:
        """One grant, one period slot, a bounded list fixed before enrollment."""
        if not self.metrics:
            return self.policy
        return _hash(_encode([_SCHEMA, self.app, self.metrics, self.revision, self.notice]))


@dataclass(frozen=True)
class Window:
    scope: str
    epoch: str
    start: int
    end: int


@dataclass(frozen=True)
class Observation:
    """Local fields only. Hosts must assign epoch at creation, never retrospectively."""

    scope: str
    epoch: str
    local_id: str
    occurred_at: int
    hit: bool


class Source(Protocol):
    def __call__(self, window: Window, /) -> Iterable[Observation]: ...


def _rate(n: int, hits: int) -> str:
    return _RATES[-1] if min(hits, n - hits) < 5 else _RATES[5 * hits // n]


def _observations(source: Source, w: Window) -> dict[bytes, bool]:
    # Only local keyed ranks survive sampling. Choose uniformly, not the last N failures.
    ranks: dict[bytes, bool] = {}
    for count, row in enumerate(source(w), 1):
        if count > 100_000:
            raise ValueError("source_too_large")
        if type(row) is not Observation or type(row.occurred_at) is not int:
            raise ValueError("invalid_observation")
        if row.epoch != w.epoch or row.scope != w.scope or not w.start <= row.occurred_at < w.end:
            continue
        if (
            type(row.local_id) is not str
            or not 0 < len(row.local_id) <= 256
            or type(row.hit) is not bool
        ):
            raise ValueError("invalid_observation")
        rank = hashlib.blake2b(
            _encode(row.local_id), key=bytes.fromhex(w.epoch), digest_size=16
        ).digest()
        if ranks.setdefault(rank, row.hit) != row.hit:
            raise ValueError("conflicting_observations")
    return ranks


def _sample(source: Source, w: Window) -> dict[str, str] | None:
    ranks = _observations(source, w)
    if len(ranks) < _MINIMUM:
        return None
    sample = [ranks[k] for k in sorted(ranks)[:_LIMIT]]
    return {
        "size": "20-49" if len(sample) < _LIMIT else "50",
        "rate": _rate(len(sample), sum(sample)),
    }


def _validate(raw: bytes, question: Question) -> dict[str, Any]:
    if type(raw) is not bytes or not 0 < len(raw) <= 1024:
        raise ValueError("invalid_contribution")
    try:
        d = json.loads(raw.decode("ascii"))
        # Canonical equality also excludes duplicate keys, padding and noncanonical numbers.
        if (
            type(d) is dict
            and d.keys() == question.public().keys() | {"period", "report_id", "size", "rate"}
            and all(type(d[k]) is type(x) and d[k] == x for k, x in question.public().items())
            and type(d["period"]) is int
            and 0 <= d["period"] <= 2**31
            and type(d["report_id"]) is str
            and re.fullmatch("[a-f0-9]{32}", d["report_id"])
            and d["size"] in ("20-49", "50")
            and d["rate"] in _RATES
            and _encode(d) == raw
        ):
            return d
    except (ValueError, RecursionError, OverflowError):
        pass
    raise ValueError("invalid_contribution")


@dataclass(frozen=True)
class Lab:
    """Explicit local handoff. The only output of take() is a validated bounded report."""

    path: Path = field(repr=False)
    question: Question
    scope: str = field(repr=False)
    clock: Callable[[], float] = field(default_factory=lambda: time.time, kw_only=True, repr=False)

    def __post_init__(self) -> None:
        object.__setattr__(self, "path", self.path.absolute())

    @property
    def _store(self) -> ConsentStore:
        return ConsentStore(self.path, clock=self.clock)

    @property
    def _identity(self) -> tuple[str, str, str]:
        return self.question.app, self.scope, self.question.grant_policy

    def _sealed(self, raw: bytes) -> dict[str, Any]:
        # Operators may inspect and take a sealed report without guessing which
        # question was staged. Never let the payload define the vocabulary.
        if not self.question.metrics:
            return _validate(raw, self.question)
        for name in self.question.metrics:
            try:
                return _validate(raw, replace(self.question, metric=name))
            except ValueError:
                continue
        raise ValueError("invalid_contribution")

    def status(self, *, wait: bool = True) -> dict[str, Any]:
        return self._store.status(*self._identity, wait=wait)

    def choose(self, *, enabled: bool) -> dict[str, Any]:
        return self._store.choose(*self._identity, enabled=enabled)

    def _period(self) -> int:
        return int(self.clock()) // WEEK - 1

    def progress(self, source: Source) -> dict[str, Any]:
        """Local diagnostics only. Never disclose hits or reserve the contribution slot."""
        grant = self.status()
        result: dict[str, Any] = dict(
            schema="feedback-lab.progress/v1",
            state=grant["state"],
            enabled=grant["enabled"],
            local_only=True,
        )
        if not grant["enabled"]:
            return result
        now = int(self.clock())
        since = grant["since"]
        if now < since:
            raise ValueError("stale_consent")
        period = now // WEEK
        first = (since + WEEK - 1) // WEEK

        def count(p: int) -> dict[str, Any]:
            start = max(p * WEEK, since)
            end = min(now + 1, (p + 1) * WEEK)
            w = Window(self.scope, grant["epoch"], start, end)
            n = min(len(_observations(source, w)), _MINIMUM)
            return dict(period=p, full_consent=p >= first, toward_minimum=n, remaining=_MINIMUM - n)

        result.update(
            minimum=_MINIMUM,
            first_full_start=first * WEEK,
            first_preview_at=(first + 1) * WEEK,
            next_boundary=(period + 1) * WEEK,
            current=count(period),
        )
        if period <= first:
            result["report_state"] = "no_complete_period"
        else:
            slot = self._store.availability(
                *self._identity, epoch=grant["epoch"], period=period - 1
            )
            if slot == "available":
                closed = count(period - 1)
                result["closed"] = closed
                slot = "insufficient_sample" if closed["remaining"] else "ready"
            result["report_state"] = slot
        if self.status() != grant or self._period() != period - 1:
            raise ValueError("stale_consent")
        return result

    def _preview(self, source: Source) -> tuple[str, dict[str, Any]]:
        grant = self.status()
        if not grant["enabled"]:
            raise ValueError("consent_required")
        p = self._period()
        if p * WEEK < grant["since"]:
            raise ValueError("no_complete_period")
        w = Window(self.scope, grant["epoch"], p * WEEK, (p + 1) * WEEK)
        group = _sample(source, w)
        if self.status() != grant or p != self._period():
            raise ValueError("stale_consent")
        if not group:
            raise ValueError("insufficient_sample")
        return w.epoch, dict(self.question.public(), period=p, **group)

    def preview(self, source: Source) -> dict[str, Any]:
        return self._preview(source)[1]

    def pending(self) -> dict[str, Any] | None:
        raw = self._store.pending(*self._identity)
        if raw is None:
            return None
        report = self._sealed(raw)
        if report["period"] != self._period():
            raise ValueError("invalid_contribution_period")
        return dict(report=report, sha256=_hash(raw))

    def stage(self, source: Source) -> dict[str, Any]:
        queued = self.pending()
        if queued is not None:
            if queued["report"]["metric"] != self.question.metric:
                raise ValueError("different_metric_pending")
            return queued
        epoch, fields = self._preview(source)
        raw = _encode(dict(fields, report_id=secrets.token_hex(16)))
        report = _validate(raw, self.question)
        checksum = self._store.stage(
            *self._identity, epoch=epoch, period=fields["period"], payload=raw
        )
        return dict(report=report, sha256=checksum)

    def take(self, *, expected_sha256: str) -> bytes:
        raw = self._store.take(*self._identity, expected_sha256=expected_sha256)
        if self._sealed(raw)["period"] != self._period():
            raise ValueError("invalid_contribution_period")
        return raw


def summarize(question: Question, reports: Iterable[bytes]) -> dict[str, Any]:
    """One period, one public question. Reports are neither people nor release evidence."""
    seen: dict[str, bytes] = {}
    frequencies: Counter[str] = Counter()
    period = None
    for index, raw in enumerate(reports, 1):
        if index > 4096:
            raise ValueError("too_many_contributions")
        doc = _validate(raw, question)
        if period is not None and doc["period"] != period:
            raise ValueError("mixed_periods")
        period = doc["period"]
        key = doc["report_id"]
        if key in seen:
            if seen[key] != raw:
                raise ValueError("contribution_conflict")
            continue
        seen[key] = raw
        frequencies[doc["rate"]] += 1
    n = len(seen)
    return dict(
        schema="feedback-lab.summary/v1",
        app=question.app,
        metric=question.metric,
        revision=question.revision,
        policy_sha256=question.policy,
        period=period,
        decision="investigate_only" if n >= 20 else "insufficient_evidence",
        reports=n if n >= 20 else None,
        share_by_band={k: _rate(n, frequencies[k]) for k in _RATES} if n >= 20 else {},
    )
