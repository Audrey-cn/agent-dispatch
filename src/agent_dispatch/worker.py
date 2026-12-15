"""Bind an operator-selected route to a single trusted executor."""

import json
import os
import re
import stat
import time
from dataclasses import asdict, dataclass, field, replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from .environment import CredentialSnapshot, credential_value
from .execution import Execution
from .http_api import LIMIT_FIELDS, run_api, validate_api
from .inheritance import ContextProfile
from .local_tools import LOCAL_TYPES, transform
from .preferences import render_preferences
from .preflight import read_brief, read_context
from .process import run_cli, validate_cli
from .queue import TRANSIENT_GATES, Job, Pool, Queue, RetryBudgetExhausted, digest
from .routing import identifier, plan
from .sessions import ClientSession

LOCAL_PROFILE = {
    "version": 1,
    "routes": [
        {
            "id": f"local-{cap}",
            "kind": "local",
            "pool": None,
            "enabled": True,
            "capabilities": [cap],
            "priority": 0,
        }
        for cap in LOCAL_TYPES
    ],
}


def check_tier(url: str) -> None:
    """Block known Free-only services until a route can prove its account tier."""
    try:
        host = (urlsplit(url).hostname or "").lower().rstrip(".")
    except ValueError:
        raise ValueError("invalid_api_endpoint") from None
    if any(host == n or host.endswith("." + n) for n in ("opencode.ai", "agnes-ai.com")):
        raise ValueError("free_tier_unconfirmed")


PREFLIGHT_GATES = frozenset(
    {
        "missing_credential",
        "missing_environment",
        "cli_unavailable",
        "unsupported_platform",
        "free_tier_unconfirmed",
    }
)


def _unique_fields(pairs: list[tuple[str, object]]) -> dict[str, object]:
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate_field")
    return obj


def read_config(path: Path) -> object:
    try:
        # A stale registration may now point to a pipe. Don't let one local
        # resource stall preflight of every other route before timeouts apply.
        flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOCTTY", 0)
        with os.fdopen(os.open(path, flags), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                raise ValueError
            data = f.read(256 * 1024 + 1)
        if len(data) > 256 * 1024:
            raise ValueError
        return json.loads(data.decode(), object_pairs_hook=_unique_fields)
    except (OSError, ValueError, RecursionError):
        raise ValueError("invalid_config_file") from None


@dataclass(frozen=True)
class Supervision:
    progress_timeout: float
    reasoning_limit: int

    @classmethod
    def parse(cls, data: object, timeout: float, *, cli: bool) -> "Supervision":
        required = False
        if cli and isinstance(data, dict) and "require_tool_receipt" in data:
            data = dict(data)
            required = data.pop("require_tool_receipt")
            if type(required) is not bool:
                raise ValueError("invalid_supervision")
        if (
            not isinstance(data, dict)
            or data.keys() != {"progress_timeout", "reasoning_limit"}
            or type(data["progress_timeout"]) not in (float, int)
            or not 0 < data["progress_timeout"] <= timeout
            or type(data["reasoning_limit"]) is not int
            or not 1 <= data["reasoning_limit"] <= 1_000_000
        ):
            raise ValueError("invalid_supervision")
        if required:
            return ToolSupervision(float(data["progress_timeout"]), data["reasoning_limit"])
        return cls(float(data["progress_timeout"]), data["reasoning_limit"])


@dataclass(frozen=True)
class ToolSupervision(Supervision):
    require_tool_receipt: bool = True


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
    session: ClientSession | None = None
    preferences: str = field(default="", repr=False)
    context_profile: ContextProfile | None = None
    limit_field: str = "max_tokens"
    supervision: Supervision | None = None

    @property
    def credential_refs(self) -> tuple[str, ...]:
        if self.session:
            return (self.session.key_env,)
        return (self.key_env,) if self.kind == "api" else self.env_names

    @property
    def inherits(self) -> bool:
        return self.context_profile is not None and self.context_profile.mode == "inherit"

    @property
    def metered_cli(self) -> bool:
        return (
            self.kind == "cli"
            and self.session is not None
            and self.session.client == "claude"
            and self.session.model == self.model
            and self.max_tokens > 0
            and len(self.argv) == 1
            and not self.env_names
            and not self.preferences
            and not self.inherits
            and not self.supervision
        )

    def session_info(self) -> dict[str, object]:
        extra: dict[str, object] = (
            {"supervision": asdict(self.supervision)} if self.supervision else {}
        )
        if self.kind != "cli":
            return extra
        if self.metered_cli:
            extra.update(metered_cli=True, requested_output_tokens=self.max_tokens, max_requests=1)
        mode = "curated" if self.preferences else "empty" if self.session else "custom"
        context = (
            self.context_profile.info()
            if self.context_profile
            else {"context_mode": mode, "context_required": False}
        )
        return {
            **extra,
            **context,
            "client": self.session.client if self.session else "generic",
            "state_directory": "per_attempt",
            "native_history": "disable_requested" if self.session else "unknown",
            "preferences_sha256": digest(self.preferences) if self.preferences else None,
        }

    @property
    def fingerprint(self) -> str:
        spec = asdict(self)
        if self.supervision is None:
            del spec["supervision"]
        if self.limit_field == "max_tokens":
            del spec["limit_field"]
        # Preserve the identity of existing v1 bindings without new options.
        if self.context_profile is None:
            del spec["context_profile"]
        if self.session is None:
            del spec["session"]
        if not self.preferences:
            del spec["preferences"]
        return digest(json.dumps(spec, sort_keys=True))

    def preflight(self) -> None:
        if self.session or self.kind == "api":
            check_tier(self.session.base_url if self.session else self.endpoint)
        if self.kind == "api":
            if not re.fullmatch(r"[!-~]{1,8192}", credential_value(self.key_env)):
                raise ValueError("missing_credential")
        else:
            if os.name != "posix":
                raise ValueError("unsupported_platform")
            if self.session:
                self.session.credential()
            if not Path(self.argv[0]).is_file() or not os.access(self.argv[0], os.X_OK):
                raise ValueError("cli_unavailable")
            if any(not credential_value(name) for name in self.env_names):
                raise ValueError("missing_environment")


def read_binding(path: Path, *, expected_scope: str | None = None) -> Binding:
    data = read_config(path)
    if expected_scope is not None and isinstance(data, dict):
        # Check scope *before* resolving any personal document references.
        context = data.get("context")
        if (
            isinstance(context, dict)
            and context.get("mode") == "inherit"
            and expected_scope != "inherit"
        ):
            raise ValueError("registration_changed")
        if "preferences" in data and expected_scope != (
            "curated" if "session" in data else "custom-curated"
        ):
            raise ValueError("registration_changed")
    return parse_binding(data, path.parent)


def parse_binding(data: object, directory: Path) -> Binding:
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
    if "supervision" in data:
        if "session" in data:
            raise ValueError("invalid_supervision")
        fields.add("supervision")
    if kind == "api":
        fields.update(("endpoint", "key_env", "max_tokens"))
        if "limit_field" in data:
            fields.add("limit_field")
            if data["limit_field"] not in LIMIT_FIELDS:
                raise ValueError("invalid_limit_field")
    else:
        fields.update(("argv", "session" if "session" in data else "env_names"))
        if "cli_output_tokens" in data:
            cap = data["cli_output_tokens"]
            if (
                type(cap) is not int
                or not 1 <= cap <= 1_000_000
                or "preferences" in data
                or data.get("context", {"mode": "empty"}) != {"mode": "empty"}
                or not isinstance(data.get("session"), dict)
                or data["session"].get("client") != "claude"
            ):
                raise ValueError("invalid_metered_cli")
            fields.add("cli_output_tokens")
        if "preferences" in data:
            fields.add("preferences")
        elif "session" in data and "context" in data:
            fields.add("context")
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
    if "supervision" in data:
        common["supervision"] = Supervision.parse(
            data["supervision"], common["timeout"], cli=kind == "cli"
        )
    if kind == "api":
        validate_api(data["endpoint"], data["model"], data["key_env"], data["max_tokens"])
        return Binding(
            **common,
            endpoint=data["endpoint"],
            key_env=data["key_env"],
            max_tokens=data["max_tokens"],
            limit_field=data.get("limit_field", "max_tokens"),
        )
    raw_names = data.get("env_names", [])
    if not isinstance(data["argv"], list) or not isinstance(raw_names, list):
        raise ValueError("invalid_binding")
    argv, names = tuple(data["argv"]), tuple(raw_names)
    validate_cli(argv, names)
    if any(any(0xD800 <= ord(c) <= 0xDFFF for c in arg) for arg in argv):
        raise ValueError("invalid_command")
    session = None
    if "session" in data:
        raw = data["session"]
        if (
            not isinstance(raw, dict)
            or raw.keys() != {"client", "base_url", "key_env"}
            or len(argv) != 1
        ):
            raise ValueError("invalid_session")
        session = ClientSession(**raw, model=data["model"])
    preferences = ""
    if "preferences" in data:
        try:
            snapshot = read_brief(directory, data["preferences"])
            preferences = render_preferences(json.loads(snapshot, object_pairs_hook=_unique_fields))
        except (ValueError, RecursionError):
            raise ValueError("invalid_preferences") from None
    binding = Binding(
        **common,
        argv=argv,
        env_names=names,
        session=session,
        preferences=preferences,
        max_tokens=data.get("cli_output_tokens", 0),
    )
    if session is not None and "context" in data:
        profile = ContextProfile.load(session.client, data["context"], binding.fingerprint)
        return replace(binding, context_profile=profile)
    return binding


def check_context(binding: Binding | None, context: str | None) -> None:
    if binding is not None and binding.inherits:
        if context is None:
            raise ValueError("context_required")
    elif context is not None:
        raise ValueError("context_not_allowed")


def prepare_job(
    *,
    workspace: Path,
    brief: str,
    context: str | None = None,
    key: str,
    profile: object,
    capability: str,
    route_id: str | None = None,
    pool: str | None = None,
    binding: Binding | None = None,
    expected_sha256: str | None = None,
    acceptance: str | None = None,
    vision: str | None = None,
    retry_on_reject: bool = False,
    repair_json: bool = False,
) -> Job:
    """Preflight and snapshot at submission. Credentials are never queued."""
    check_context(binding, context)
    return prepare_text(
        text=read_brief(workspace, brief),
        context=read_context(workspace, context) if context is not None else None,
        key=key,
        profile=profile,
        capability=capability,
        route_id=route_id,
        pool=pool,
        binding=binding,
        expected_sha256=expected_sha256,
        acceptance=acceptance,
        vision=vision,
        retry_on_reject=retry_on_reject,
        repair_json=repair_json,
    )


def prepare_text(
    *,
    text: str,
    context: str | None = None,
    key: str,
    profile: object,
    capability: str,
    route_id: str | None = None,
    pool: str | None = None,
    binding: Binding | None = None,
    expected_sha256: str | None = None,
    acceptance: str | None = None,
    vision: str | None = None,
    retry_on_reject: bool = False,
    repair_json: bool = False,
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
    check_context(binding, context)
    if capability == "vision" and vision is None:
        raise ValueError("vision_image_required")
    return Job(
        key=key,
        context=context,
        brief=text,
        origin=origin,
        capability=capability,
        route=chosen["id"],
        kind=chosen["kind"],
        pool=pool,
        binding_hash=binding.fingerprint if binding else None,
        requested_model=binding.model if binding else None,
        expected_sha256=expected_sha256,
        acceptance=acceptance,
        vision=vision,
        retry_on_reject=retry_on_reject,
        repair_json=repair_json,
    )


def run_job(queue: Queue, task: str, binding: Binding | None = None) -> None:
    try:
        retry = _attempt(queue, task, binding)
    except RetryBudgetExhausted:
        # An already-scheduled retry can be the first claim of this invocation.
        return
    if not retry:
        return
    try:
        _attempt(queue, task, binding)
    except ValueError as exc:
        # The queue either saved a terminal receipt or left this exact job gated.
        if not isinstance(exc, RetryBudgetExhausted) and str(exc) not in TRANSIENT_GATES:
            raise


def _attempt(
    queue: Queue, task: str, binding: Binding | None, *, permit: str | None = None
) -> bool:
    job = queue.get_job(task)
    if job.kind == "local":
        if binding is not None:
            raise ValueError("unexpected_binding")
    else:
        if (
            binding is None
            or binding.fingerprint != job.binding_hash
            or (binding.route, binding.kind, binding.pool) != (job.route, job.kind, job.pool)
        ):
            raise ValueError("binding_mismatch")
        check_context(binding, job.context)
        with CredentialSnapshot(binding.credential_refs).use():
            return _execute_attempt(queue, task, job, binding, permit)
    return _execute_attempt(queue, task, job, None, permit)


def _execute_attempt(
    queue: Queue, task: str, job: Job, binding: Binding | None, permit: str | None
) -> bool:
    if binding is None:
        claim = queue.claim(task, None, timeout=5, permit=permit)
    else:
        binding.preflight()
        claim = queue.claim(
            task,
            binding.limits,
            timeout=binding.timeout,
            permit=permit,
            credential_refs=binding.credential_refs,
        )

    def cancelled() -> bool:
        return queue.cancelled(claim)

    start = time.perf_counter_ns()
    try:
        if binding is None:
            result = transform(job.capability, claim.job.brief)
        elif binding.metered_cli:
            from .managed_cli import run_metered

            if binding.session is None:
                raise ValueError("invalid_binding")
            result = run_metered(
                binding.argv[0],
                binding.session,
                claim.job.brief + claim.correction,
                timeout=binding.timeout,
                max_tokens=binding.max_tokens,
                cancelled=cancelled,
            )
        elif binding.kind == "cli":
            prompt = (
                binding.context_profile.prompt(job.brief, job.context)
                if binding.context_profile
                else job.brief + binding.preferences
            )
            result = run_cli(
                binding.argv,
                prompt + claim.correction,
                timeout=binding.timeout,
                cancelled=cancelled,
                env_names=binding.env_names,
                session=binding.session,
                **(asdict(binding.supervision) if binding.supervision else {}),
            )
        else:
            api_args = (
                binding.endpoint,
                binding.model,
                binding.key_env,
                claim.job.brief + claim.correction,
            )
            options: dict[str, Any] = dict(
                timeout=binding.timeout,
                max_tokens=binding.max_tokens,
                limit_field=binding.limit_field,
                cancelled=cancelled,
            )
            if claim.job.vision is not None:
                options["vision"] = claim.job.vision
            if binding.supervision:
                from .streaming import run_stream_api

                options.update(asdict(binding.supervision))
                result = run_stream_api(*api_args, **options)
            else:
                result = run_api(*api_args, **options)
    except Exception:  # noqa: BLE001 - executor errors never replay
        # An interrupted executor may already have consumed budget. Never replay here.
        result = Execution(error="execution_error")
    elapsed = time.perf_counter_ns() - start
    if binding and binding.kind == "cli" and binding.session:
        return queue.finish(claim, result, elapsed, cli_client=binding.session.client)
    return queue.finish(claim, result, elapsed)
