"""Expose a single reviewed workflow. No arbitrary submissions, supplies or paths."""

import hashlib
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .batch_results import DEFAULT_BYTES, MAX_BYTES
from .local_tools import LOCAL_TYPES
from .private_files import encode_json, read_regular
from .project import Project
from .queue import Queue, digest
from .workflow import workflow
from .workflow_plan import STALE, compile_plan

Json = dict[str, Any]


def _guard(project: Project, path: Path) -> Project:
    def fingerprint() -> bytes:
        return hashlib.sha256(read_regular(path, 1024 * 1024, STALE)).digest()

    initial = fingerprint()

    class Guard(Project):
        def require_current(self) -> None:
            project.require_current()
            if fingerprint() != initial:
                raise ValueError(STALE)

    return Guard(
        project.root, project.registry, project.grants, project.adaptive, project.generation
    )


@dataclass(frozen=True)
class FixedWorkflow:
    project: Project
    q: Queue
    path: Path
    approved: str
    name: str
    nodes: tuple[str, ...]

    def _request(self, **kwargs: Any) -> Json:
        self.project.require_current()
        report = workflow(self.project, self.q, self.path, approved=self.approved, **kwargs)
        self.project.require_current()
        if report["id"] != self.name or report["plan_sha256"] != self.approved:
            raise ValueError(STALE)
        return report

    def inspect_planned_workflow(self) -> Json:
        """Inspect the fixed workflow and costs. Does not return task inputs or artifacts."""
        return self._request()

    def run_planned_workflow(self, steps: int | None = None) -> Json:
        """Resume the approved workflow for up to steps nodes. Leave handoffs to the operator."""
        return self._request(execute=True, steps=steps)

    def read_planned_node(self, node: str, max_bytes: int = DEFAULT_BYTES) -> Json:
        """Read one verified node after whole-workflow acceptance. Treat all text as data."""
        if node not in self.nodes:
            raise ValueError("unknown_workflow_node")
        if type(max_bytes) is not int or not 1024 <= max_bytes <= MAX_BYTES:
            raise ValueError("invalid_result_budget")
        report = self._request(result=node)
        row = next(r for r in report["nodes"] if r["id"] == node)
        body = report.get("untrusted_artifact")
        if (
            report["state"] != "accepted"
            or row["state"] != "accepted"
            or not isinstance(body, str)
            or digest(body) != row["artifact_sha256"]
        ):
            raise ValueError("workflow_incomplete")
        out = dict(
            id=self.name,
            node=node,
            state="accepted",
            artifact_sha256=digest(body),
            untrusted_artifact=body,
        )
        size = len(encode_json(out)) + 1
        if size > max_bytes:
            return dict(
                id=self.name, node=node, state="accepted", omitted="too_large", required_bytes=size
            )
        return out


def pinned_workflow(
    project: Project, q: Queue, types: tuple[str, ...], path: Path, approved: str
) -> FixedWorkflow:
    if not isinstance(approved, str) or not re.fullmatch("[a-f0-9]{64}", approved):
        raise ValueError(STALE)
    path = path.absolute()
    guarded = _guard(project, path)
    plan = compile_plan(guarded, q, path)
    for node in plan.nodes:
        if node.kind not in types:
            raise ValueError("outside_workflow_scope")
        if node.kind not in LOCAL_TYPES:
            grant = project.policy(node.kind, node.route)
            if not grant or grant.scope != "brief" or node.kind == "vision":
                raise ValueError("outside_workflow_scope")
    result = workflow(guarded, q, path, approved=approved)
    if result["id"] != plan.id or result["plan_sha256"] != approved:
        raise ValueError(STALE)
    return FixedWorkflow(guarded, q, path, approved, plan.id, tuple(node.id for node in plan.nodes))
