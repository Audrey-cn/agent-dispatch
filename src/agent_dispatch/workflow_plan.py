"""Closed, read-only workflow manifests and immutable, per-node delegation decisions."""

import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import acceptance, optimizer
from .local_tools import LOCAL_TYPES
from .optimization_plan import policy_for, sha
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular
from .project import Project
from .queue import Queue, digest
from .routing import identifier

Json = dict[str, Any]
SCHEMA = "agent-dispatch.workflow/v1"
INVALID = "invalid_workflow"
CHANGED = "workflow_evidence_changed"
STALE = "stale_workflow_plan"
_LIMIT = 1024 * 1024


def _digest(value: Any) -> bool:
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value) is not None


@dataclass(frozen=True)
class Node:
    id: str
    key: str
    kind: str
    text: str | None
    source: str | None
    needs: tuple[str, ...]
    route: str | None
    retry: bool
    expected: str | None
    contract: str | None
    collect: tuple[str, ...]
    host_estimate: Json | None

    def input(self, bodies: dict[str, str]) -> str:
        if self.collect:
            try:
                data = {key: acceptance._json(bodies[key]) for key in self.collect}
                raw = encode_json(data)
                if len(raw) > MAX_BRIEF_BYTES:
                    raise ValueError
                return raw.decode()
            except (ValueError, OverflowError, RecursionError):
                raise ValueError("invalid_workflow_collection") from None
        if self.source:
            return bodies[self.source]
        if self.text is None:
            raise ValueError("invalid_workflow_collection")
        return self.text

    def settings(self, policy: Json) -> Json:
        if self.host_estimate is None:
            return policy
        # An explicit per-step floor may only raise the host estimate. Calibration
        # is optional and must never reduce that operator-supplied floor.
        return (
            policy
            | {k: max(policy[k], v) for k, v in self.host_estimate.items()}
            | {"calibrate": False}
        )

    def check(self, body: str) -> bool:
        if not isinstance(body, str) or not body.strip() or "\x00" in body:
            return False
        try:
            if len(body.encode()) > MAX_BRIEF_BYTES:
                return False
        except UnicodeError:
            return False
        if self.contract:
            return bool(acceptance.verify(self.contract, body)["passed"])
        return self.expected is None or digest(body) == self.expected


def _node(raw: Any, scope: str) -> Node:
    if not isinstance(raw, dict) or not {"type", "id"} <= raw.keys() <= {
        "id",
        "type",
        "text",
        "input_from",
        "collect_from",
        "host_estimate",
        "needs",
        "route",
        "retry",
        "expected_sha256",
        "acceptance",
    }:
        raise ValueError(INVALID)
    kind, name = raw["type"], raw["id"]
    deps, source = raw.get("needs", []), raw.get("input_from")
    text, expected = raw.get("text"), raw.get("expected_sha256")
    collect = raw.get("collect_from", [])
    host = raw.get("host_estimate")
    local = kind in LOCAL_TYPES
    if "host_estimate" in raw and (
        local
        or not isinstance(host, dict)
        or host.keys() != {"coordination_tokens", "acceptance_tokens"}
        or any(type(v) is not int or not 1 <= v <= 10**9 for v in host.values())
    ):
        raise ValueError("invalid_workflow_host_estimate")
    if "collect_from" in raw and (
        kind != "json"
        or not isinstance(collect, list)
        or not 1 <= len(collect) <= 31
        or not all(map(identifier, collect))
        or len(set(collect)) != len(collect)
    ):
        raise ValueError("invalid_workflow_collection")
    if (
        not identifier(kind)
        or not identifier(name)
        or "route" in raw
        and not identifier(raw["route"])
        or type(raw.get("retry", False)) is not bool
        or local
        and (raw.get("retry") or "acceptance" in raw)
        or not local
        and ("acceptance" in raw) == ("expected_sha256" in raw)
        or "expected_sha256" in raw
        and not _digest(expected)
        or not isinstance(deps, list)
        or not all(map(identifier, deps))
        or len(set(deps)) != len(deps)
        or len(raw.keys() & {"input_from", "text", "collect_from"}) != 1
        or "input_from" in raw
        and (not local or not identifier(source))
        or "text" in raw
        and (
            not isinstance(text, str)
            or not text.strip()
            or "\x00" in text
            or len(text.encode()) > MAX_BRIEF_BYTES
        )
    ):
        raise ValueError(INVALID)
    contract = None
    if "acceptance" in raw:
        contract = acceptance.compile_contract(encode_json(raw["acceptance"]))
        if not acceptance.summary(contract)["complete"]:
            raise ValueError("workflow_complete_check_required")
    if source and source not in deps:
        deps = [*deps, source]
    deps = [*deps, *(k for k in collect if k not in deps)]
    return Node(
        name,
        "wf-" + sha([scope, name])[:60],
        kind,
        text,
        source,
        tuple(deps),
        raw.get("route"),
        raw.get("retry", False),
        expected,
        contract,
        tuple(collect),
        host,
    )


@dataclass(frozen=True)
class Plan:
    id: str
    scope: str
    policy: Json
    budget: Json
    nodes: list[Node]
    expected: str | None

    def call(
        self,
        project: Project,
        q: Queue,
        node: Node,
        *,
        body: str | None = None,
        approved: str | None = None,
        preview: bool = False,
        pin: bool = False,
        inspect: bool = False,
        recover_forecast: bool = False,
    ) -> Json:
        text = node.text if body is None else body
        if text is None:
            raise ValueError(CHANGED)
        return optimizer.optimize(
            project,
            q,
            node.settings(self.policy),
            key=node.key,
            kind=node.kind,
            text=text,
            origin="workflow",
            expected_sha256=node.expected,
            contract=node.contract,
            route=node.route,
            retry=node.retry,
            preview=preview,
            approved=approved,
            pin_only=pin,
            inspect_only=inspect,
            recover_forecast=recover_forecast,
        )

    def choices(self, project: Project, q: Queue) -> list[Json]:
        decisions = []
        for node in self.nodes:
            common: Json = dict(
                id=node.id,
                key=node.key,
                type=node.kind,
                needs=list(node.needs),
                input_from=node.source,
                plan_sha256=None,
                max_attempts=0,
                max_output_tokens=0,
                estimated_total_tokens=0,
                estimated_external_tokens=0,
                stages=[],
            )
            if node.collect:
                common["collect_from"] = list(node.collect)
            if node.host_estimate:
                settings = node.settings(self.policy)
                common["host_estimate"] = {k: settings[k] for k in node.host_estimate}
            if node.kind in LOCAL_TYPES:
                project.policy(node.kind, node.route)
                decisions.append(dict(common, source="local", reason="deterministic_tool"))
                continue
            pre = self.call(project, q, node, preview=True)
            if not pre["delegate"]:
                common["estimated_total_tokens"] = pre.get(
                    "solo_tokens", self.policy.get("solo_tokens")
                )
                decisions.append(dict(common, source="host", reason=pre["reason"]))
                continue
            selected = pre["selected"]
            common.update(
                {
                    k: selected[k]
                    for k in (
                        "max_attempts",
                        "max_output_tokens",
                        "estimated_total_tokens",
                        "estimated_external_tokens",
                        "estimated_wait_ms",
                        "worst_wait_ms",
                    )
                }
            )
            common.update(
                source="auto",
                plan_sha256=pre["plan_sha256"],
                reason=pre["reason"],
                stages=pre["stages"],
                pool=pre["pool"],
            )
            decisions.append(common)
        return decisions


def compile_plan(project: Project, q: Queue, path: Path | Json) -> Plan:
    project.require_current()
    try:
        raw = encode_json(path) if isinstance(path, dict) else read_regular(path, _LIMIT, INVALID)
        if len(raw) > _LIMIT:
            raise ValueError
        data = acceptance._json(raw.decode())
    except (RecursionError, ValueError, OverflowError, TypeError):
        raise ValueError(INVALID) from None
    fields = {"id", "schema", "nodes", "budget", "policy"}
    if (
        not isinstance(data, dict)
        or not fields <= data.keys() <= fields | {"expected_bundle_sha256"}
        or data["schema"] != SCHEMA
        or not identifier(data["id"])
        or "expected_bundle_sha256" in data
        and not _digest(data["expected_bundle_sha256"])
        or not isinstance(data["nodes"], list)
        or not 1 <= len(data["nodes"]) <= 32
    ):
        raise ValueError(INVALID)
    budget = data["budget"]
    required = {"max_attempts", "max_output_tokens"}
    if (
        not isinstance(budget, dict)
        or not required <= budget.keys() <= required | {"max_estimated_tokens"}
        or any(type(n) is not int or not 0 <= n <= 10**9 for n in budget.values())
        or budget["max_attempts"] > 96
    ):
        raise ValueError("invalid_workflow_budget")
    policy = policy_for(data["policy"])
    if policy["effect"] != "read_only" or policy["requires_persistent"] or policy["requires_tools"]:
        raise ValueError("workflow_read_only_required")
    stat = q.path.stat()
    scope = sha(
        [
            SCHEMA,
            data,
            str(project.root.resolve()),
            project.generation,
            os.path.normcase(str(q.path.resolve())),
            stat.st_dev,
            stat.st_ino,
        ]
    )
    nodes = [_node(item, scope) for item in data["nodes"]]
    if len({node.id for node in nodes}) != len(nodes):
        raise ValueError("duplicate_workflow_node")
    # Stable topological order. Even independent branches stop at the first unresolved effect.
    done: dict[str, Node] = {}
    while len(done) < len(nodes):
        for node in nodes:
            if node.id not in done and done.keys() >= set(node.needs):
                done[node.id] = node
                break
        else:
            raise ValueError("invalid_workflow_dependencies")
    return Plan(
        data["id"], scope, policy, budget, list(done.values()), data.get("expected_bundle_sha256")
    )


def estimate(choices: list[Json], budget: Json) -> tuple[Json, str | None]:
    costs = [c["estimated_total_tokens"] for c in choices]
    total = None if None in costs else sum(costs)
    report = dict(
        max_attempts=sum(c["max_attempts"] for c in choices),
        max_output_tokens=sum(c["max_output_tokens"] for c in choices),
        estimated_external_tokens=sum(c["estimated_external_tokens"] for c in choices),
        estimated_total_tokens=total,
    )
    for key in ("max_attempts", "max_output_tokens"):
        if report[key] > budget[key]:
            return report, key
    if "max_estimated_tokens" in budget and (
        total is None or total > budget["max_estimated_tokens"]
    ):
        return report, "max_estimated_tokens"
    return report, None
