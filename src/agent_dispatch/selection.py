"""Select only before submission. Each job remains on its pinned binding for its lifetime."""

from collections.abc import Callable
from dataclasses import dataclass
from functools import cache
from typing import Any

from .access import DENIALS
from .briefing import timing
from .evidence import report
from .model_profiles import profile_for
from .queue import Job, Queue
from .registry import SCOPES, Registry
from .routing import identifier, plan
from .worker import Binding, prepare_text


def history_reader(queue: Queue) -> Callable[[], dict[str, Any]]:
    """Lazily share one historical snapshot within a single status read."""

    @cache
    def read() -> dict[str, Any]:
        return report(queue)

    return read


@dataclass(frozen=True)
class Selection:
    registry: Registry
    pool: str
    capability: str
    scope: str = "brief"
    route: str | None = None
    adaptive: bool = False

    def __post_init__(self) -> None:
        if not identifier(self.pool):
            raise ValueError("pool_required")
        if self.scope not in SCOPES:
            raise ValueError("invalid_scope")
        if not identifier(self.capability) or (
            self.route is not None and not identifier(self.route)
        ):
            raise ValueError("invalid_selection")

    def _exclusion(self, route: str) -> str | None:
        ref = self.registry.entries.get(route)
        if not ref:
            return "unregistered"
        if ref.scope != self.scope:
            return "scope_mismatch"
        return None

    def choose(
        self,
        queue: Queue,
        *,
        history: Callable[[], dict[str, Any]] | None = None,
        allow_wait: bool = False,
    ) -> tuple[dict[str, Any], Binding | None]:
        result = plan(self.registry.profile, self.capability, pool=self.pool, route_id=self.route)
        candidates, excluded = result["candidates"], result["excluded"]
        if not isinstance(candidates, list) or not isinstance(excluded, list):
            raise ValueError("invalid_selection")
        stats = None
        eligible: list[dict[str, Any]] = []
        resolved: dict[str, Binding] = {}
        for row in candidates:
            name = row["id"]
            reason = self._exclusion(name)
            if reason:
                excluded.append({"id": name, "reason": reason})
                continue
            info, binding = self.registry.status(queue, name, allow_wait=allow_wait)
            if binding is None:
                excluded.append({"id": name, "reason": info["reason"]})
                continue
            if stats is None:
                stats = history() if history is not None else report(queue)
            adjustment = profile_for(
                stats,
                capability=self.capability,
                route=name,
                pool=self.pool,
                binding_hash=binding.fingerprint,
                kind=binding.kind,
                model=binding.model,
            )["advice"]
            resolved[name] = binding
            eligible.append(
                {
                    **row,
                    **binding.session_info(),
                    "model": binding.model,
                    "scope": self.scope,
                    "advice": adjustment,
                    "suggested_priority": row["priority"] + adjustment["priority_delta"],
                    "budget": info["budget"],
                }
            )
        suggested = sorted(
            eligible, key=lambda r: (r["suggested_priority"], r["priority"], r["id"])
        )
        ordered = suggested if self.adaptive else eligible
        if allow_wait:
            # Preserve the operator's ranking inside each availability class. A busy
            # pool must not hide a paused binding or a failed credential preflight.
            ordered = sorted(
                ordered,
                key=lambda r: (
                    r["budget"]["reason"] is not None,
                    r["budget"]["reason"] == "route_cooldown",
                ),
            )
        selected = resolved[ordered[0]["id"]] if ordered else None
        return {
            "preview": True,
            "pool": self.pool,
            "capability": self.capability,
            "scope": self.scope,
            "adaptive": self.adaptive,
            "default": eligible[0]["id"] if eligible else None,
            "selected": selected.route if selected else None,
            "suggested": suggested[0]["id"] if suggested else None,
            **(
                {"dispatch_timing": timing(selected, self.capability, stats or {})}
                if selected
                else {}
            ),
            "candidates": ordered,
            "excluded": excluded,
        }, selected

    def authorized(self, job: Job) -> None:
        """Recheck policy before using a saved task, independent of current headroom."""
        row = self.registry.routes.get(job.route)
        ref = self.registry.entries.get(job.route)
        if (
            not row
            or not ref
            or not row["enabled"]
            or self.pool != job.pool
            or self.pool != row["pool"]
            or job.kind != row["kind"]
            or self.capability != job.capability
            or self.capability not in row["capabilities"]
            or self.route not in (None, job.route)
            or ref.scope != self.scope
            or ref.fingerprint != job.binding_hash
            or ref.model != job.requested_model
            or (self.scope == "inherit") != (job.context is not None)
        ):
            raise ValueError("outside_selection")

    def binding_for(self, job: Job) -> Binding:
        self.authorized(job)
        return self.registry.resolve(job.route)

    def submit(
        self,
        queue: Queue,
        *,
        key: str,
        text: str,
        context: str | None = None,
        origin: str = "cli",
        expected_sha256: str | None = None,
        acceptance: str | None = None,
        vision: str | None = None,
        retry_on_reject: bool = False,
        repair_json: bool = False,
    ) -> str:
        if self.scope == "inherit" and context is None:
            raise ValueError("context_required")
        if self.scope != "inherit" and context is not None:
            raise ValueError("context_not_allowed")

        # A second submission with the same intent must work even if all
        # reservations were consumed or another route now ranks first.
        def existing() -> str | None:
            previous = queue.lookup(key)
            if previous is None:
                return None
            task, old = previous
            self.authorized(old)
            if (
                old.origin != origin
                or old.brief != text
                or old.context != context
                or old.expected_sha256 != expected_sha256
                or old.acceptance != acceptance
                or old.vision != vision
                or old.retry_on_reject != retry_on_reject
                or old.repair_json != repair_json
            ):
                raise ValueError("key_conflict")
            return task

        if task := existing():
            return task
        preview, selected = self.choose(queue)
        if not selected:
            if task := existing():
                return task
            denied = next(
                (item["reason"] for item in preview["excluded"] if item["reason"] in DENIALS), None
            )
            raise ValueError(denied or "no_eligible_route")
        job = prepare_text(
            key=key,
            text=text,
            context=context,
            profile=self.registry.profile,
            capability=self.capability,
            pool=self.pool,
            route_id=selected.route,
            binding=selected,
            origin=origin,
            expected_sha256=expected_sha256,
            acceptance=acceptance,
            vision=vision,
            retry_on_reject=retry_on_reject,
            repair_json=repair_json,
        )
        # Save the ranking that led to this choice. Never persist environment
        # checks, endpoint paths or personal context as routing evidence.
        decision = {
            name: preview[name]
            for name in ("scope", "adaptive", "default", "suggested", "selected")
        }
        decision["dispatch_timing"] = preview["dispatch_timing"]
        decision["pinned"] = self.route is not None
        decision["candidates"] = [
            {k: row[k] for k in ("id", "priority", "suggested_priority", "advice")}
            for row in preview["candidates"]
        ]
        try:
            return queue.submit(job, decision=decision)
        except ValueError as exc:
            # A concurrent submitter may have pinned a different eligible route.
            if str(exc) == "key_conflict" and (task := existing()):
                return task
            raise
