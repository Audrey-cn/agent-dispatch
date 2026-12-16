"""Synchronous, bounded dispatch. Only an independent verifier can accept a result."""

from collections.abc import Callable
from dataclasses import dataclass
from time import perf_counter_ns
from typing import Literal
from uuid import uuid4


@dataclass(frozen=True)
class Candidate:
    reported_success: bool
    artifact: str | None


@dataclass(frozen=True)
class Attempt:
    attempt_id: str
    reported_success: bool | None
    reason: str
    elapsed_ns: int


@dataclass(frozen=True)
class Receipt:
    task_id: str
    outcome: Literal["accepted", "failed"]
    states: tuple[str, ...]
    attempts: tuple[Attempt, ...]
    artifact: str | None


def dispatch(
    execute: Callable[[], Candidate],
    verify: Callable[[str], bool],
    *,
    retry_safe: bool = False,
) -> Receipt:
    """Retry one rejected, explicitly replayable job. Unknown effects always stop."""
    task_id = uuid4().hex
    states = ["pending"]
    attempts: list[Attempt] = []
    for number in range(2):
        states.append("running")
        attempt_id = uuid4().hex
        start = perf_counter_ns()
        reported = None
        artifact = None
        try:
            candidate = execute()
            reported = candidate.reported_success
            artifact = candidate.artifact
            states.append("verifying")
            if artifact is None or not artifact.strip():
                reason = "missing_artifact"
            elif verify(artifact) is True:
                reason = "verified"
            else:
                reason = "verification_failed"
        except Exception:  # noqa: BLE001 - isolate untrusted verification
            # Keep raw exceptions out of the caller's model context and the receipt.
            reason = "execution_error" if states[-1] == "running" else "verification_error"

        attempts.append(Attempt(attempt_id, reported, reason, perf_counter_ns() - start))
        if reason == "verified":
            states.append("accepted")
            return Receipt(task_id, "accepted", tuple(states), tuple(attempts), artifact)
        if not (
            retry_safe is True
            and number == 0
            and reason in ("missing_artifact", "verification_failed")
        ):
            break
        states.append("retrying")

    states.append("failed")
    return Receipt(task_id, "failed", tuple(states), tuple(attempts), None)
