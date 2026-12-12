"""Bind an operator-selected route to a single trusted, read-only text executor."""

import json
import os
import re
import time
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any

from .execution import Execution
from .http_api import run_api, validate_api
from .preflight import read_brief
from .process import run_cli, validate_cli
from .queue import Job, Pool, Queue, digest
from .routing import identifier, plan

LOCAL_PROFILE = {
    "version": 1,
    "routes": [
        {
            "id": "local-count",
            "kind": "local",
            "pool": None,
            "enabled": True,
            "capabilities": ["count"],
            "priority": 0,
        }
    ],
}


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate_field")
    return obj


def read_config(path: Path) -> object:
    try:
        with path.open("rb") as f:
            data = f.read(256 * 1024 + 1)
        if len(data) > 256 * 1024:
            raise ValueError
        return json.loads(data.decode(), object_pairs_hook=_unique_fields)
    except (OSError, ValueError, RecursionError):
        raise ValueError("invalid_config_file") from None


@dataclass(frozen=True)
class Binding:
    route: str
    kind: str
    pool: str
    limits: Pool
    timeout: float
    model: str
    argv: tuple[str, ...] = ()
    env_names: tuple[str, ...] = ()
    endpoint: str = ""
    key_env: str = ""
    max_tokens: int = 0

    @property
    def fingerprint(self) -> str:
        return digest(json.dumps(asdict(self), sort_keys=True))

    def preflight(self) -> None:
        if self.kind == "api":
            if not re.fullmatch(r"[!-~]{1,8192}", os.environ.get(self.key_env, "")):
                raise ValueError("missing_credential")
        else:
            if not os.path.isfile(self.argv[0]) or not os.access(self.argv[0], os.X_OK):
                raise ValueError("cli_unavailable")
            if any(not os.environ.get(name) for name in self.env_names):
                raise ValueError("missing_environment")


def read_binding(path: Path) -> Binding:
    data = read_config(path)
    fields = {
        "version",
        "route",
        "kind",
        "pool",
        "max_parallel",
        "max_attempts",
        "timeout",
        "model",
    }
    if not isinstance(data, dict) or data.get("kind") not in ("cli", "api"):
        raise ValueError("invalid_binding")
    kind = data["kind"]
    fields.update(("argv", "env_names") if kind == "cli" else ("endpoint", "key_env", "max_tokens"))
    if (
        data.keys() != fields
        or type(data["version"]) is not int
        or data["version"] != 1
        or not identifier(data["route"])
        or not identifier(data["pool"])
        or type(data["timeout"]) not in (int, float)
        or not 0 < data["timeout"] <= 3600
        or not isinstance(data["model"], str)
        or not re.fullmatch(r"[!-~]{1,256}", data["model"])
    ):
        raise ValueError("invalid_binding")
    common: dict[str, Any] = dict(
        route=data["route"],
        kind=kind,
        pool=data["pool"],
        model=data["model"],
        timeout=float(data["timeout"]),
        limits=Pool(data["max_parallel"], data["max_attempts"]),
    )
    if kind == "api":
        validate_api(data["endpoint"], data["model"], data["key_env"], data["max_tokens"])
        return Binding(
            **common,
            endpoint=data["endpoint"],
            key_env=data["key_env"],
            max_tokens=data["max_tokens"],
        )
    if not isinstance(data["argv"], list) or not isinstance(data["env_names"], list):
        raise ValueError("invalid_binding")
    argv, names = tuple(data["argv"]), tuple(data["env_names"])
    validate_cli(argv, names)
    if any(any(0xD800 <= ord(c) <= 0xDFFF for c in arg) for arg in argv):
        raise ValueError("invalid_command")
    return Binding(**common, argv=argv, env_names=names)


def prepare_job(
    *,
    workspace: Path,
    brief: str,
    key: str,
    profile: object,
    capability: str,
    route_id: str | None = None,
    pool: str | None = None,
    binding: Binding | None = None,
    expected_sha256: str | None = None,
    retry_on_reject: bool = False,
) -> Job:
    """Preflight and snapshot at submission. Credentials are never queued."""
    return prepare_text(
        text=read_brief(workspace, brief),
        key=key,
        profile=profile,
        capability=capability,
        route_id=route_id,
        pool=pool,
        binding=binding,
        expected_sha256=expected_sha256,
        retry_on_reject=retry_on_reject,
    )


def prepare_text(
    *,
    text: str,
    key: str,
    profile: object,
    capability: str,
    route_id: str | None = None,
    pool: str | None = None,
    binding: Binding | None = None,
    expected_sha256: str | None = None,
    retry_on_reject: bool = False,
    origin: str = "cli",
) -> Job:
    preview = plan(profile, capability, local_only=pool is None, pool=pool, route_id=route_id)
    candidates = preview["candidates"]
    if not isinstance(candidates, list) or not candidates:
        raise ValueError("no_eligible_route")
    chosen = candidates[0]
    if chosen["kind"] == "local":
        if binding is not None:
            raise ValueError("unexpected_binding")
    elif binding is None or (binding.route, binding.kind, binding.pool) != (
        chosen["id"],
        chosen["kind"],
        chosen["pool"],
    ):
        raise ValueError("binding_mismatch")
    return Job(
        key=key,
        brief=text,
        origin=origin,
        capability=capability,
        route=chosen["id"],
        kind=chosen["kind"],
        pool=pool,
        binding_hash=binding.fingerprint if binding else None,
        requested_model=binding.model if binding else None,
        expected_sha256=expected_sha256,
        retry_on_reject=retry_on_reject,
    )


def run_job(queue: Queue, task: str, binding: Binding | None = None) -> None:
    for _ in range(2):
        if not _attempt(queue, task, binding):
            return


def _attempt(queue: Queue, task: str, binding: Binding | None) -> bool:
    job = queue.get_job(task)
    if job.kind == "local":
        if binding is not None:
            raise ValueError("unexpected_binding")
        claim = queue.claim(task, None, timeout=5)
    else:
        if (
            binding is None
            or binding.fingerprint != job.binding_hash
            or (binding.route, binding.kind, binding.pool) != (job.route, job.kind, job.pool)
        ):
            raise ValueError("binding_mismatch")
        binding.preflight()
        claim = queue.claim(task, binding.limits, timeout=binding.timeout)

    def cancelled() -> bool:
        return queue.cancelled(claim)

    start = time.perf_counter_ns()
    try:
        if binding is None:
            count = sum(bool(line.strip()) for line in claim.job.brief.splitlines())
            result = Execution(str(count), reported_success=True)
        elif binding.kind == "cli":
            result = run_cli(
                binding.argv,
                claim.job.brief,
                timeout=binding.timeout,
                cancelled=cancelled,
                env_names=binding.env_names,
            )
        else:
            result = run_api(
                binding.endpoint,
                binding.model,
                binding.key_env,
                claim.job.brief,
                timeout=binding.timeout,
                max_tokens=binding.max_tokens,
                cancelled=cancelled,
            )
    except Exception:
        # An interrupted executor may already have consumed budget. Never replay here.
        result = Execution(error="execution_error")
    return queue.finish(claim, result, time.perf_counter_ns() - start)
