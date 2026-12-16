"""Opt-in, bounded capability samples on one registered text API route."""

import argparse
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit
from uuid import uuid4

from .acceptance import SCHEMA, compile_contract
from .providers import PROVIDERS, model_identifier
from .queue import Queue
from .receipt import receipt
from .registry import Registry, load_registry
from .worker import Binding, prepare_text, run_job

_MIMO = "https://token-plan-cn.xiaomimimo.com/v1/chat/completions"
_QUESTIONS = ((7, 8), (14, 9), (13, 4))


def add_probe_commands(commands: "argparse._SubParsersAction[argparse.ArgumentParser]") -> None:
    cmd = commands.add_parser(
        "probe", help="预览一条已登记文本 API 的合成探测，只有 --execute 会真实调用"
    )
    cmd.add_argument("registry", type=Path)
    cmd.add_argument("--route", required=True)
    cmd.add_argument("--execute", action="store_true", help="按该路线记账，可能产生费用")
    cmd.add_argument(
        "--parallel",
        type=int,
        choices=(1, 2),
        default=1,
        help="默认单次。选 2 时单发通过后再尝试并发两次",
    )


def _provider(binding: Binding) -> str | None:
    endpoint = binding.endpoint
    if endpoint == _MIMO:
        return "mimo-token-plan-cn"
    parsed = urlsplit(endpoint)
    if (
        parsed.hostname in ("localhost", "127.0.0.1", "::1")
        and parsed.path == "/v1/chat/completions"
        and parsed.scheme == "http"
    ):
        return "loopback"
    for name, preset in PROVIDERS.items():
        label = (
            parsed.hostname.split(".")[0]
            if preset.discovery == "dashscope" and parsed.hostname
            else None
        )
        try:
            if endpoint != preset.endpoint(label):
                continue
        except ValueError:
            continue
        if name == "openrouter" and not re.fullmatch(
            r"[A-Za-z0-9._-]+/[A-Za-z0-9._-]+:free", binding.model
        ):
            return None
        return name
    return None


def _narrow(binding: Binding) -> Binding:
    # No changes to the registered file. Pin the narrower request in the sample job.
    timeout = min(binding.timeout, 30)
    watch = binding.supervision
    if watch is not None:
        watch = replace(watch, progress_timeout=min(watch.progress_timeout, timeout))
    return replace(
        binding, max_tokens=min(binding.max_tokens, 128), timeout=timeout, supervision=watch
    )


def _room(queue: Queue, binding: Binding, count: int, fingerprint: str) -> str | None:
    budget = queue.pool_status(
        binding.pool,
        binding.limits,
        binding_hash=fingerprint,
        credential_refs=binding.credential_refs,
    )
    if budget["reason"]:
        return str(budget["reason"])
    if budget["max_parallel"] - budget["held"] < count:
        return "pool_busy"
    if budget["max_attempts"] - budget["reserved_total"] < count:
        return "pool_exhausted"
    available = budget["quota"]["available"]
    if available is not None and available < count:
        return "quota_reserve"
    return None


def _sample(
    queue: Queue, registry: Registry, binding: Binding, capability: str, index: int
) -> dict[str, Any]:
    a, b = _QUESTIONS[index]
    raw = {"schema": SCHEMA, "checks": [{"path": [], "equals": a + b}]}
    job = prepare_text(
        key="probe-" + uuid4().hex,
        profile=registry.profile,
        capability=capability,
        route_id=binding.route,
        pool=binding.pool,
        binding=binding,
        acceptance=compile_contract(json.dumps(raw).encode()),
        text=f"Calculate {a} + {b}. Reply with just the integer, without explanation or Markdown.",
    )
    task = None
    phase = "single" if not index else "parallel"
    try:
        registry.require_current()
        approved = registry.resolve(binding.route)
        if binding != _narrow(approved):
            raise ValueError("registration_changed")
        binding.preflight()
        task = queue.submit(
            job, decision={"probe": True, "phase": phase, "registered_sha256": approved.fingerprint}
        )
        run_job(queue, task, binding)
    except ValueError as error:
        # A concurrent budget/registry change can intervene after a preview.
        snapshot = queue.inspect(task) if task else None
        if not snapshot or not snapshot["attempts"]:
            if task and snapshot and snapshot["state"] == "pending":
                queue.cancel(task)
            return {
                "state": "blocked",
                "reason": str(error),
                "attempts": 0,
                "phase": phase,
                "task_id": task,
            }
        # Recovery may have fenced a late response. The existing reservation
        # still counts, and its unresolved attempt must remain visible.
    if task is None:
        raise ValueError("invalid_probe")
    row = receipt(queue.inspect(task))
    sample = {
        k: row[k]
        for k in (
            "task_id",
            "state",
            "reason",
            "attempts",
            "elapsed_ns",
            "total_tokens",
            "next_action",
        )
    }
    sample["phase"] = phase
    evidence = row["evidence"][0]
    sample["model_matches"] = evidence.get("model_matches")
    if row["state"] == "accepted" and sample["model_matches"] is False:
        sample["reason"] = "model_mismatch"
    for field in ("attempt_id", "retry_after", "progress", "http_status"):
        if field in evidence:
            sample[field] = evidence[field]
    return sample


def _overlap(queue: Queue, samples: list[dict[str, Any]]) -> bool:
    # An overlap of local reservations does not establish upstream capacity.
    rows = [queue.inspect(row["task_id"])["attempts"][0] for row in samples]
    return bool(max(r["started_at"] for r in rows) < min(r["settled_at"] for r in rows))


def probe_command(args: argparse.Namespace) -> tuple[object, bool] | None:
    if args.command != "probe":
        return None
    registry = load_registry(args.registry)
    row = registry.routes.get(args.route)
    ref = registry.entries.get(args.route)
    if not row or not ref:
        raise ValueError("unregistered")
    capabilities = [name for name in row["capabilities"] if name != "vision"]
    if row["kind"] != "api" or ref.scope != "brief" or not capabilities:
        raise ValueError("probe_text_api_required")
    binding = _narrow(registry.resolve(args.route))
    if not model_identifier(binding.model):
        raise ValueError("invalid_model_id")
    provider = _provider(binding)
    pair = args.parallel == 2
    reason = None
    if not provider:
        reason = "probe_endpoint_restricted"
    elif pair and (binding.limits.max_parallel < 2 or binding.limits.max_attempts < 3):
        reason = "probe_pool_limit"
    limit = 0 if reason else 3 if pair else 1
    result: dict[str, Any] = {
        "schema": "agent-dispatch.probe/v1",
        "preview": not args.execute,
        "route": binding.route,
        "pool": binding.pool,
        "requested_model": binding.model,
        "provider": provider,
        "max_requests": limit,
        "max_output_tokens_each": binding.max_tokens,
        "elapsed_ns": None,
        "timeout_each": binding.timeout,
        "retry": False,
        "task": "integer_addition",
        "attempts": 0,
        "samples": [],
        "reason": reason,
        "observed_parallel": None,
        "account_parallel_limit": None,
        "total_tokens": None,
        "measured_cost": None,
    }
    if reason or not args.execute:
        return result, reason is None
    started = time.perf_counter_ns()
    queue = Queue(args.db)
    samples: list[dict[str, Any]] = result["samples"]

    def run(index: int) -> dict[str, Any]:
        return _sample(queue, registry, binding, capabilities[0], index)

    reason = _room(queue, binding, 1, ref.fingerprint)
    if not reason:
        single = run(0)
        samples.append(single)
        if single["reason"] != "verified":
            reason = single["reason"]
        else:
            result["observed_parallel"] = 1
    if not reason and pair:
        reason = _room(queue, binding, 2, ref.fingerprint)
        if not reason:
            with ThreadPoolExecutor(max_workers=2) as workers:
                batch = list(workers.map(run, (1, 2)))
            samples.extend(batch)
            reason = next((s["reason"] for s in batch if s["reason"] != "verified"), None)
            if not reason and _overlap(queue, batch):
                result["observed_parallel"] = 2
            elif not reason:
                reason = "overlap_not_observed"
    result["attempts"] = sum(s["attempts"] for s in samples)
    observed = [s["total_tokens"] for s in samples if s["attempts"]]
    if observed and None not in observed:
        result["total_tokens"] = sum(observed)
    result["reason"] = reason or "verified"
    result["elapsed_ns"] = time.perf_counter_ns() - started
    return result, reason is None
