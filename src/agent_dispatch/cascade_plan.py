"""Compile API sequences or a single opted-in managed client with an independent check."""

import hashlib
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from . import acceptance
from .preflight import MAX_BRIEF_BYTES
from .private_files import encode_json, read_regular
from .project import Project
from .providers import model_identifier
from .queue import Job, Queue, digest
from .routing import identifier
from .worker import Binding

Json = dict[str, Any]
SCHEMA = "agent-dispatch.cascade/v1"
ORDER = ("worker", "repair", "lead")
QUALITY = frozenset({"check_failed", "digest_mismatch", "truncated", "missing_artifact"})
_INVALID = "invalid_cascade"


def _hash(data: object) -> str:
    return hashlib.sha256(encode_json(data)).hexdigest()


@dataclass(frozen=True)
class Stage:
    name: str
    capability: str
    binding: Binding

    def describe(self) -> Json:
        b = self.binding
        return dict(
            stage=self.name,
            type=self.capability,
            route=b.route,
            pool=b.pool,
            scope="brief",
            model=b.model,
            output_cap=b.max_tokens,
            binding_sha256=b.fingerprint,
            **(
                dict(
                    executor="cli",
                    client="claude",
                    tools=False,
                    context_mode="empty",
                    output_cap_kind="request",
                    max_requests=1,
                )
                if b.metered_cli
                else {}
            ),
        )


@dataclass(frozen=True)
class Part:
    id: str
    text: str
    contract: str | None
    expected: str | None

    def check(self, value: str) -> bool:
        if self.contract:
            return bool(acceptance.verify(self.contract, value)["passed"])
        return digest(value) == self.expected


@dataclass(frozen=True)
class Plan:
    id: str
    contract: str
    sha: str
    budget: dict[str, int]
    parts: list[Part]
    stages: list[Stage]

    def job(
        self, part: Part, stage: Stage, previous: str | None, rows: tuple[int, ...] = ()
    ) -> Job:
        # Never include a previous answer, another part, paths, or reference values.
        prompt = part.text
        if previous:
            if previous not in QUALITY:
                raise ValueError("cascade_evidence_changed")
            correction = (
                "Be concise and finish within the output limit."
                if previous == "truncated"
                else "Recheck the exact requirements and value types."
            )
            if rows:
                if len(rows) > 8 or any(
                    type(n) is not int or not 1 <= n <= MAX_BRIEF_BYTES for n in rows
                ):
                    raise ValueError("cascade_evidence_changed")
                correction += " Recheck rows (one-based) " + ",".join(map(str, rows)) + "."
            prompt += (
                f"\n\nIndependent check: {previous}. {correction} "
                "Return only the requested result for this part."
            )
        b = stage.binding
        return Job(
            key="cs-" + _hash([self.sha, part.id, stage.name])[:60],
            brief=prompt,
            capability=stage.capability,
            route=b.route,
            kind=b.kind,
            pool=b.pool,
            binding_hash=b.fingerprint,
            requested_model=b.model,
            expected_sha256=part.expected,
            acceptance=part.contract,
        )


def _stage(project: Project, name: str, row: Any, *, managed_cli: bool) -> Stage:
    if (
        not isinstance(row, dict)
        or row.keys() != {"type", "route"}
        or not all(identifier(v) for v in row.values())
        or row["type"] == "vision"
    ):
        raise ValueError(_INVALID)
    cap, route = row["type"], row["route"]
    policy = project.policy(cap, route)
    if not policy or policy.scope != "brief":
        raise ValueError("cascade_brief_api_required")
    binding = policy.registry.resolve(route)
    if (
        binding.kind != "api" and not (managed_cli and binding.metered_cli)
    ) or not model_identifier(binding.model):
        raise ValueError("cascade_brief_api_required")
    # A route may be present but not authorized for this type, pool or grant.
    policy.authorized(
        Job(
            key="check",
            brief="check",
            capability=cap,
            route=route,
            kind=binding.kind,
            pool=binding.pool,
            binding_hash=binding.fingerprint,
            requested_model=binding.model,
        )
    )
    return Stage(name, cap, binding)


def _part(item: Any) -> Part:
    if (
        not isinstance(item, dict)
        or item.keys() not in ({"id", "text", "acceptance"}, {"id", "text", "expected_sha256"})
        or not identifier(item["id"])
        or not isinstance(item["text"], str)
        or not item["text"].strip()
        or "\0" in item["text"]
        or len(item["text"].encode()) > MAX_BRIEF_BYTES - 256
    ):
        raise ValueError(_INVALID)
    contract = None
    if "acceptance" in item:
        contract = acceptance.compile_contract(encode_json(item["acceptance"]))
        if not acceptance.summary(contract)["complete"]:
            raise ValueError("cascade_complete_check_required")
    elif not isinstance(item["expected_sha256"], str) or not re.fullmatch(
        "[a-f0-9]{64}", item["expected_sha256"]
    ):
        raise ValueError(_INVALID)
    return Part(item["id"], item["text"], contract, item.get("expected_sha256"))


def compile_plan(
    project: Project, q: Queue, path: Path | Json, *, managed_cli: bool = False
) -> Plan:
    project.require_current()
    if isinstance(path, dict):
        return _compile(project, q, path, managed_cli=managed_cli)
    try:
        data = acceptance._json(read_regular(path, 1024 * 1024, _INVALID).decode())
    except (ValueError, RecursionError, OverflowError):
        raise ValueError(_INVALID) from None
    return _compile(project, q, data)


def _compile(project: Project, q: Queue, data: Json, *, managed_cli: bool = False) -> Plan:
    if (
        not isinstance(data, dict)
        or data.keys() != {"schema", "id", "replayable", "budget", "stages", "parts"}
        or data["schema"] != SCHEMA
        or data["replayable"] is not True
        or not identifier(data["id"])
        or not isinstance(data["parts"], list)
        or not 1 <= len(data["parts"]) <= 32
    ):
        raise ValueError(_INVALID)
    roles, budget = data["stages"], data["budget"]
    if (
        not isinstance(roles, dict)
        or not roles
        or not roles.keys() <= set(ORDER)
        or ("repair" in roles and "worker" not in roles)
    ):
        raise ValueError(_INVALID)
    if (
        not isinstance(budget, dict)
        or not {"max_attempts", "max_output_tokens"}
        <= budget.keys()
        <= {
            "max_attempts",
            "max_output_tokens",
            "max_lead_attempts",
            "max_input_bytes",
            "stop_after_tokens",
        }
        or any(
            type(v) is not int or not (0 if k == "max_lead_attempts" else 1) <= v <= 10**9
            for k, v in budget.items()
        )
        or ("max_lead_attempts" in budget and "lead" not in roles)
        or budget["max_attempts"] > 96
    ):
        raise ValueError("invalid_cascade_budget")
    parts = [_part(item) for item in data["parts"]]
    if len({p.id for p in parts}) != len(parts):
        raise ValueError("duplicate_cascade_part")
    # A file loaded by ordinary cascade never grants permission to run a CLI.
    single = (
        managed_cli is True
        and set(roles) == {"worker"}
        and len(parts) == 1
        and budget["max_attempts"] == 1
    )
    stages = [
        _stage(project, name, roles[name], managed_cli=single) for name in ORDER if name in roles
    ]
    contract = _hash([SCHEMA, "brief", data["parts"]])
    stat = q.path.stat()
    identity = [os.path.normcase(str(q.path.resolve())), stat.st_dev, stat.st_ino]
    sha = _hash(
        [
            SCHEMA,
            1,
            data["id"],
            contract,
            budget,
            [s.describe() for s in stages],
            str(project.root.resolve()),
            project.generation,
            identity,
        ]
    )
    return Plan(data["id"], contract, sha, budget, parts, stages)
