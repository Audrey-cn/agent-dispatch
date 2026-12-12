from agent_dispatch.runtime import Candidate, dispatch


def test_claim_is_not_acceptance_and_retry_requires_opt_in():
    receipt = dispatch(lambda: Candidate(True, None), lambda _: True)
    assert receipt.outcome == "failed"
    assert len(receipt.attempts) == 1
    assert receipt.attempts[0].reason == "missing_artifact"
    assert receipt.artifact is None


def test_independent_check_rejects_a_plausible_but_incorrect_result():
    receipt = dispatch(lambda: Candidate(True, "3"), lambda artifact: artifact == "2")
    assert receipt.outcome == "failed"
    assert receipt.attempts[0].reason == "verification_failed"
    assert receipt.artifact is None


def test_repair_keeps_original_failure_and_only_delivers_verified_artifact():
    outputs = iter([" ", "2"])
    receipt = dispatch(
        lambda: Candidate(True, next(outputs)), lambda artifact: artifact == "2", retry_safe=True
    )
    assert receipt.outcome == "accepted"
    assert receipt.artifact == "2"
    assert [a.reason for a in receipt.attempts] == ["missing_artifact", "verified"]
    assert receipt.states == (
        "pending",
        "running",
        "verifying",
        "retrying",
        "running",
        "verifying",
        "accepted",
    )


def test_always_empty_cannot_loop():
    receipt = dispatch(lambda: Candidate(True, ""), lambda _: True, retry_safe=True)
    assert len(receipt.attempts) == 2
    assert receipt.outcome == "failed"


def test_valid_artifact_can_be_salvaged_when_worker_reports_failure():
    receipt = dispatch(lambda: Candidate(False, "2"), lambda artifact: artifact == "2")
    assert receipt.outcome == "accepted"
    assert not receipt.attempts[0].reported_success


def test_unexpected_worker_error_is_not_replayed_or_leaked():
    def faulty() -> Candidate:
        raise RuntimeError("sensitive error details")

    receipt = dispatch(faulty, lambda _: True, retry_safe=True)
    assert len(receipt.attempts) == 1
    assert receipt.attempts[0].reason == "execution_error"
    assert receipt.outcome == "failed"
    assert "sensitive" not in repr(receipt)


def test_verifier_error_stops_without_replaying():
    def faulty(_: str) -> bool:
        raise ValueError("invalid verification environment")

    receipt = dispatch(lambda: Candidate(True, "2"), faulty, retry_safe=True)
    assert len(receipt.attempts) == 1
    assert receipt.attempts[0].reason == "verification_error"
    assert receipt.outcome == "failed"


def test_retry_permission_must_be_an_explicit_boolean():
    for invalid in ("false", 1, None):
        receipt = dispatch(lambda: Candidate(True, None), lambda _: True, retry_safe=invalid)
        assert len(receipt.attempts) == 1
