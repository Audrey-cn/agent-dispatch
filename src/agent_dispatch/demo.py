"""A credential-free local workload and a UAEK-compatible export for its attempts."""

from .runtime import Candidate, Receipt, dispatch


def run_demo(scenario: str) -> Receipt:
    """Count error records in a fixed fixture. Verification uses a precomputed answer."""
    records = ("ok", "error", "ok", "error")
    empty_attempts = {"ok": 0, "recover": 1, "exhausted": 2}[scenario]

    def execute() -> Candidate:
        nonlocal empty_attempts
        if empty_attempts:
            empty_attempts -= 1
            return Candidate(True, None)
        return Candidate(True, str(records.count("error")))

    return dispatch(execute, lambda text: text == "2", retry_safe=True)


def demo_ledger(receipt: Receipt) -> dict[str, object]:
    # The built-in demo is deterministic and never calls a model. Do not infer
    # zero usage for future API/CLI adapters with missing telemetry.
    identity = {"task_id": receipt.task_id, "cohort": "cold", "arm": "offline-demo"}
    return {
        "schema": "uaek.task-cost-ledger/v1",
        "tasks": [{**identity, "outcome": receipt.outcome}],
        "attempts": [
            {
                **identity,
                "attempt_id": attempt.attempt_id,
                "status": "completed" if attempt.reason == "verified" else "failed",
                "phase": "execution" if i == 0 else "recovery",
                "parent_attempt_id": None,
                "cost_scope": "exclusive",
                "usage": {
                    "input_tokens": 0,
                    "cache_read_input_tokens": 0,
                    "cache_creation_input_tokens": 0,
                    "output_tokens": 0,
                },
                "model_calls": 0,
                "elapsed_ns": attempt.elapsed_ns,
                "human_seconds": None,
                "measured_cost": None,
                "currency": None,
            }
            for i, attempt in enumerate(receipt.attempts)
        ],
    }
