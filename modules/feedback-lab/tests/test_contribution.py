"""End-to-end checks through public APIs only, using local synthetic observations."""

import hashlib
import json
import socket
from dataclasses import replace
from itertools import repeat

import pytest

from feedback_lab.consent import ConsentStore
from feedback_lab.contribution import WEEK, Lab, Observation, Question, Window, summarize

QUESTION = Question("notebook", "invalid-format", 1, "Private project notice")
SCOPE = "a" * 64


def encoded(doc):
    return json.dumps(doc, separators=(",", ":"), sort_keys=True).encode()


def observations(window, count=20, hits=7):
    return [
        Observation(window.scope, window.epoch, f"local-source-{i}", window.start + i, i < hits)
        for i in range(count)
    ]


@pytest.fixture
def session(tmp_path, monkeypatch):
    def offline(*args, **kwargs):
        pytest.fail("a local research operation attempted to connect")

    monkeypatch.setattr(socket.socket, "connect", offline)
    monkeypatch.setattr(socket, "getaddrinfo", offline)
    now = [WEEK + 1]
    path = tmp_path / "lab.db"

    def open_lab(question=QUESTION, scope=SCOPE):
        return Lab(path, question, scope, clock=lambda: now[0])

    return open_lab, now, path


@pytest.fixture
def ready(session):
    open_lab, now, _ = session
    lab = open_lab()
    lab.choose(enabled=True)
    now[0] = WEEK * 3
    return lab


@pytest.mark.parametrize(
    "fields",
    [
        {"app": "private/file"},
        {"metric": "unbounded field"},
        {"revision": True},
        {"revision": 10000},
        {"notice": " "},
    ],
)
def test_public_question_vocabulary(fields):
    with pytest.raises(ValueError, match="invalid_question"):
        replace(QUESTION, **fields)


def test_no_collection_without_full_authorized_period(session):
    open_lab, now, path = session
    lab = open_lab()

    def must_not_open(window):
        pytest.fail("read a source before there was an eligible period")

    with pytest.raises(ValueError, match="consent_required"):
        lab.stage(must_not_open)
    assert not path.exists()
    lab.choose(enabled=False)
    with pytest.raises(ValueError, match="consent_required"):
        lab.preview(must_not_open)
    lab.choose(enabled=True)
    now[0] = WEEK * 3 - 1
    with pytest.raises(ValueError, match="no_complete_period"):
        lab.preview(must_not_open)


def test_binding_cannot_be_reassigned_after_consent(ready, session):
    open_lab, _, _ = session
    other = replace(QUESTION, app="viewer")
    with pytest.raises(AttributeError):
        ready.question = other
    with pytest.raises(AttributeError):
        ready.scope = "b" * 64
    assert not open_lab(other, "b" * 64).status()["enabled"]
    assert ready.preview(observations)["app"] == QUESTION.app


def test_window_filters_and_deduplicates_before_applying_minimum(ready):
    epoch = ready.status()["epoch"]

    def nineteen(w):
        assert w == Window(SCOPE, epoch, WEEK * 2, WEEK * 3)
        rows = observations(w, count=19)
        yield from rows
        yield from rows
        yield replace(rows[0], local_id="prior", occurred_at=w.start - 1)
        yield replace(rows[0], local_id="future", occurred_at=w.end)
        yield replace(rows[0], local_id="unrelated", scope="b" * 64)
        yield replace(rows[0], local_id="expired", epoch="old")

    with pytest.raises(ValueError, match="insufficient_sample"):
        ready.stage(nineteen)
    assert ready.pending() is None

    def twenty(w):
        yield from nineteen(w)
        yield Observation(w.scope, w.epoch, "final", w.end - 1, True)

    assert ready.preview(twenty) == {
        "schema": "feedback-lab.contribution/v1",
        "policy_sha256": QUESTION.policy,
        "app": "notebook",
        "metric": "invalid-format",
        "revision": 1,
        "period": 2,
        "size": "20-49",
        "rate": "40-59%",
    }


@pytest.mark.parametrize(
    ("hits", "rate"),
    [
        (0, "suppressed"),
        (4, "suppressed"),
        (5, "20-39%"),
        (15, "60-79%"),
        (16, "suppressed"),
        (20, "suppressed"),
    ],
)
def test_both_rare_events_and_rare_complements_are_hidden(ready, hits, rate):
    assert ready.preview(lambda w: observations(w, hits=hits))["rate"] == rate


def test_capped_sample_is_stable_under_permutation_and_replays(ready):
    def rows(w):
        return observations(w, count=140, hits=70)

    forward = ready.preview(rows)
    assert forward["size"] == "50"
    assert ready.preview(lambda w: reversed(rows(w) * 4)) == forward
    assert ready.pending() is None


@pytest.mark.parametrize(
    "fields", [{"hit": 1}, {"local_id": ""}, {"local_id": "a" * 257}, {"occurred_at": True}]
)
def test_invalid_observation_cannot_be_staged(ready, fields):
    def source(w):
        rows = observations(w)
        yield from rows
        yield replace(rows[0], **fields)

    with pytest.raises(ValueError, match="invalid_observation"):
        ready.stage(source)
    assert ready.pending() is None


def test_conflicting_observations_are_rejected(ready):
    def conflict(w):
        rows = observations(w)
        yield from rows
        yield replace(rows[0], hit=False)

    with pytest.raises(ValueError, match="conflicting_observations"):
        ready.preview(conflict)


def test_input_bound_includes_out_of_window_rows(ready):
    def oversized(w):
        return repeat(Observation(w.scope, w.epoch, "stale", w.start - 1, False), 100001)

    with pytest.raises(ValueError, match="source_too_large"):
        ready.preview(oversized)


@pytest.mark.parametrize("change", ["revoke", "reenroll", "notice", "rollover"])
def test_authorization_and_period_rechecked_after_source_read(ready, session, change):
    open_lab, now, _ = session

    def source(w):
        yield from observations(w)
        if change == "rollover":
            now[0] += WEEK
        elif change == "notice":
            open_lab(replace(QUESTION, notice="New purpose")).status()
        else:
            open_lab().choose(enabled=change == "reenroll")

    with pytest.raises(ValueError, match="stale_consent"):
        ready.stage(source)
    assert ready.pending() is None


def test_staged_report_is_fixed_bounded_and_single_use(ready, session):
    open_lab, _, path = session
    preview = ready.preview(observations)
    assert "report_id" not in preview
    grant = ready.status()
    staged = ready.stage(observations)
    assert open_lab().stage(lambda w: pytest.fail("resampled")) == staged
    assert open_lab(scope="b" * 64).pending() is None
    assert open_lab(replace(QUESTION, app="second")).pending() is None
    with pytest.raises(ValueError, match="contribution_changed"):
        ready.take(expected_sha256="f" * 64)
    payload = open_lab().take(expected_sha256=staged["sha256"])
    assert hashlib.sha256(payload).hexdigest() == staged["sha256"]
    report_id = staged["report"]["report_id"]
    assert len(bytes.fromhex(report_id)) == 16
    assert payload == encoded({**preview, "report_id": report_id})
    for local_value in (str(path), grant["epoch"], SCOPE, "local-source-", QUESTION.notice):
        assert local_value.encode() not in payload
    assert ready.pending() is None
    with pytest.raises(ValueError, match="contribution_period_used"):
        ready.stage(observations)


@pytest.mark.parametrize(
    ("override", "reason"),
    [
        ({"private_text": "never relay"}, "invalid_contribution"),
        ({"period": 1}, "invalid_contribution_period"),
    ],
)
def test_lab_validates_staged_bytes_independently_of_store(ready, session, override, reason):
    _, now, path = session
    grant = ready.status()
    doc = dict(ready.preview(observations), report_id="1" * 32, **override)
    digest = ConsentStore(path, clock=lambda: now[0]).stage(
        QUESTION.app, SCOPE, QUESTION.policy, epoch=grant["epoch"], period=2, payload=encoded(doc)
    )
    with pytest.raises(ValueError, match=reason):
        ready.pending()
    with pytest.raises(ValueError, match=reason):
        ready.take(expected_sha256=digest)


def test_summary_counts_reports_once_and_never_returns_report_ids(ready):
    report = ready.stage(observations)["report"]
    blobs = [
        encoded(dict(report, report_id=f"{i:032x}", rate="20-39%" if i < 6 else "60-79%"))
        for i in range(20)
    ]
    for group in ([], blobs[:19] * 3, blobs[:1] * 100):
        small = summarize(QUESTION, group)
        assert small["reports"] is None and not small["share_by_band"]
        assert small["decision"] == "insufficient_evidence"
    result = summarize(QUESTION, iter(blobs + blobs))
    assert result["decision"] == "investigate_only" and result["reports"] == 20
    assert result["share_by_band"]["20-39%"] == "20-39%"
    assert result["share_by_band"]["60-79%"] == "60-79%"
    assert result["share_by_band"]["0-19%"] == "suppressed"
    assert "report_id" not in result and "0" * 32 not in json.dumps(result)


def test_mixed_replayed_or_unbounded_reports_are_rejected(ready):
    data = ready.stage(observations)["report"]
    one = encoded(data)
    with pytest.raises(ValueError, match="contribution_conflict"):
        summarize(QUESTION, [one, encoded(dict(data, rate="40-59%"))])
    with pytest.raises(ValueError, match="mixed_periods"):
        summarize(QUESTION, [one, encoded(dict(data, period=1))])
    with pytest.raises(ValueError, match="too_many_contributions"):
        summarize(QUESTION, repeat(one, 4097))


def test_only_canonical_public_report_bytes_can_be_aggregated(ready):
    data = ready.stage(observations)["report"]
    one = encoded(data)
    for bad in (
        one + b" ",
        b'{"period":2,' + one[1:],
        one.decode(),
        b"x" * 1025,
        b"\xff",
        encoded(dict(data, private="secret")),
        encoded(dict(data, metric="custom")),
        encoded(dict(data, app="another")),
        encoded(dict(data, revision=True)),
        encoded(dict(data, period=False)),
        encoded(dict(data, rate="35%")),
        encoded(dict(data, report_id="any-identifier")),
        encoded(dict(data, size="20")),
    ):
        with pytest.raises(ValueError, match="invalid_contribution"):
            summarize(QUESTION, [bad])


def test_public_purpose_change_rejects_already_exported_reports(ready):
    packet = ready.stage(observations)
    old = ready.take(expected_sha256=packet["sha256"])
    with pytest.raises(ValueError, match="invalid_contribution"):
        summarize(replace(QUESTION, notice="different public study"), [old])


def test_progress_before_enrollment_and_after_decline(session):
    open_lab, _, path = session
    lab = open_lab()

    def deny(_):
        pytest.fail("read source without permission")

    assert lab.progress(deny)["state"] == "unasked"
    assert not path.exists()
    lab.choose(enabled=False)
    assert lab.progress(deny)["state"] == "declined"


def test_partial_week_keeps_local_progress_out_of_reports(session):
    open_lab, now, _ = session
    lab = open_lab()
    epoch = lab.choose(enabled=True)["epoch"]
    now[0] += 100

    def first(w):
        rows = observations(w, count=5)
        yield from rows
        yield from rows
        yield replace(rows[0], local_id="before", occurred_at=WEEK)
        yield replace(rows[0], local_id="future", occurred_at=now[0] + 1)
        yield replace(rows[0], local_id="outside", epoch="unrelated")

    info = lab.progress(first)
    assert info["current"] == {
        "period": 1,
        "toward_minimum": 5,
        "remaining": 15,
        "full_consent": False,
    }
    assert info["first_full_start"] == WEEK * 2
    assert info["first_preview_at"] == WEEK * 3
    assert info["next_boundary"] == WEEK * 2
    assert info["report_state"] == "no_complete_period"
    for private in ("epoch", "scope", "rate", "hits", epoch, SCOPE, "local-source-"):
        assert private not in json.dumps(info)
    now[0] = WEEK * 2
    assert lab.progress(observations)["current"]["full_consent"]
    with pytest.raises(ValueError, match="no_complete_period"):
        lab.stage(observations)


def test_progress_never_reserves_or_consumes_and_honors_app_limit(session):
    open_lab, now, _ = session
    lab = open_lab()
    other = open_lab(scope="b" * 64)
    now[0] = 2 * WEEK
    for x in (lab, other):
        x.choose(enabled=True)
    now[0] = 3 * WEEK + 200
    small = lab.progress(lambda w: observations(w, count=18))
    assert small["closed"]["remaining"] == 2
    assert small["report_state"] == "insufficient_sample"
    snapshot = lab.progress(lambda w: observations(w, count=96))
    assert snapshot["report_state"] == "ready"
    assert snapshot["current"]["toward_minimum"] == snapshot["closed"]["toward_minimum"] == 20
    assert lab.pending() is None
    pending = lab.stage(observations)
    assert lab.progress(observations)["report_state"] == "pending"
    assert other.progress(observations)["report_state"] == "period_used"
    assert lab.pending() == pending
    lab.take(expected_sha256=pending["sha256"])
    assert lab.progress(observations)["report_state"] == "period_used"
    now[0] += WEEK
    assert lab.progress(observations)["report_state"] == "ready"


@pytest.mark.parametrize("transition", ["rollover", "revoke", "renew", "rewind"])
def test_progress_rechecks_grant_and_time(session, transition):
    open_lab, now, _ = session
    lab = open_lab()
    lab.choose(enabled=True)

    def change(w):
        if transition == "rollover":
            now[0] += WEEK
        elif transition == "rewind":
            now[0] -= WEEK
        else:
            lab.choose(enabled=transition == "renew")
        return observations(w)

    with pytest.raises(ValueError, match="stale_consent"):
        lab.progress(change)


def test_fixed_question_family_one_grant_one_report(session):
    open_lab, now, _ = session
    scope = ("invalid-format", "retry-recovered")
    first = replace(QUESTION, metrics=scope)
    second = replace(first, metric=scope[1])
    a = open_lab(first)
    b = open_lab(second)
    assert first.policy != second.policy
    assert a.choose(enabled=True) == b.status()
    now[0] = WEEK * 3
    assert a.preview(observations)["metric"] == scope[0]
    original = b.stage(observations)
    assert original["report"]["metric"] == scope[1]
    assert original == a.pending()
    with pytest.raises(ValueError, match="different_metric_pending"):
        a.stage(observations)
    raw = a.take(expected_sha256=original["sha256"])
    with pytest.raises(ValueError, match="invalid_contribution"):
        summarize(first, [raw])
    assert summarize(second, [raw])["metric"] == "retry-recovered"
    with pytest.raises(ValueError, match="contribution_period_used"):
        a.stage(observations)
    changed = open_lab(replace(first, metrics=(*scope, "new")))
    assert changed.status()["state"] == "renewal_required"
    assert not b.status()["enabled"]


@pytest.mark.parametrize(
    "metrics",
    [
        ("other",),
        ("invalid-format", "invalid-format"),
        ("invalid-format", "bad/name"),
        ("invalid-format", *[f"case-{i}" for i in range(8)]),
        ["invalid-format"],
        None,
        False,
    ],
)
def test_only_bounded_frozen_questions(metrics):
    with pytest.raises(ValueError, match="invalid_question"):
        replace(QUESTION, metrics=metrics)
