"""Consent and single-use staging with isolated synthetic bytes only."""

import hashlib
import os
import sqlite3
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from threading import Barrier

import pytest

from feedback_lab import consent
from feedback_lab.consent import ConsentStore

KEY = ("demo-tool", "a" * 64, "b" * 64)
ALT = ("demo-tool", "c" * 64, "b" * 64)
NEW = ("demo-tool", "a" * 64, "d" * 64)
OTHER = ("another", "a" * 64, "b" * 64)
BODY = b'{"sample_band":"20-49"}'
SHA = hashlib.sha256(BODY).hexdigest()
WEEK = 604800


@pytest.fixture
def session(tmp_path):
    now = [2 * WEEK + 100]
    db = ConsentStore(tmp_path / "private" / "consent.db", clock=lambda: now[0])
    return db, now


@pytest.fixture
def staged(session):
    db, now = session
    epoch = db.choose(*KEY, enabled=True)["epoch"]
    now[0] = 4 * WEEK
    assert db.stage(*KEY, epoch=epoch, period=3, payload=BODY) == SHA
    return db, now, epoch


def test_unasked_has_no_side_effects(session):
    db, _ = session
    assert db.status(*KEY) == dict(state="unasked", enabled=False, since=None, epoch=None)
    assert db.pending(*KEY) is None
    with pytest.raises(ValueError, match="consent_required"):
        db.stage(*KEY, epoch="", period=3, payload=BODY)
    with pytest.raises(ValueError, match="consent_required"):
        db.take(*KEY, expected_sha256=SHA)
    assert not db.path.parent.exists()


def test_nonblocking_status_never_infers_permission_from_busy_store(session):
    db, _ = session
    grant = db.choose(*KEY, enabled=True)
    with ThreadPoolExecutor(max_workers=1) as pool, consent._LOCK:
        future = pool.submit(db.status, *KEY, wait=False)
        with pytest.raises(ValueError, match="consent_store_unavailable"):
            future.result(timeout=2)
    assert db.status(*KEY, wait=False) == grant


@pytest.mark.parametrize("enabled", [1, "true", None, [], 0])
def test_only_explicit_choices(session, enabled):
    db, _ = session
    with pytest.raises(ValueError, match="invalid_consent_choice"):
        db.choose(*KEY, enabled=enabled)
    assert not db.path.exists()


@pytest.mark.parametrize(
    "key",
    [
        ("", *KEY[1:]),
        ("../demo", *KEY[1:]),
        ("T" * 65, *KEY[1:]),
        (None, *KEY[1:]),
        ("demo", "private-scope", KEY[2]),
        ("demo", KEY[1], "A" * 64),
    ],
)
def test_no_arbitrary_labels(session, key):
    db, _ = session
    with pytest.raises(ValueError, match="invalid_consent_scope"):
        db.choose(*key, enabled=True)
    assert not db.path.exists()


def test_decline_persists_across_version_changes(session):
    db, _ = session
    assert db.choose(*KEY, enabled=False) == dict(
        state="declined", enabled=False, since=None, epoch=None
    )
    if os.name == "posix":
        assert db.path.stat().st_mode & 0o077 == 0
    fresh = ConsentStore(db.path)
    assert fresh.status(*NEW)["state"] == "declined"
    assert fresh.status(*OTHER)["state"] == fresh.status(*ALT)["state"] == "unasked"


def test_revoke_and_reenroll_cannot_recover_bytes_or_reuse_slot(staged):
    db, now, epoch = staged
    assert db.pending(*KEY) == BODY
    db.choose(*KEY, enabled=False)
    assert db.pending(*KEY) is None
    assert BODY not in db.path.read_bytes()
    with pytest.raises(ValueError, match="consent_required"):
        db.take(*KEY, expected_sha256=SHA)
    new = db.choose(*KEY, enabled=True)
    assert new["epoch"] != epoch and new["since"] == now[0]
    with pytest.raises(ValueError, match="stale_consent"):
        db.stage(*KEY, epoch=epoch, period=3, payload=BODY)
    with pytest.raises(ValueError, match="invalid_contribution_period"):
        db.stage(*KEY, epoch=new["epoch"], period=3, payload=BODY)
    assert db.pending(*KEY) is None


@pytest.mark.parametrize("access", ["status", "pending", "stage", "take"])
def test_policy_change_commits_even_when_operation_denied(staged, access):
    db, _, epoch = staged
    if access == "status":
        assert db.status(*NEW)["state"] == "renewal_required"
    elif access == "pending":
        assert db.pending(*NEW) is None
    else:
        with pytest.raises(ValueError, match="consent_required"):
            if access == "stage":
                db.stage(*NEW, epoch=epoch, period=3, payload=BODY)
            else:
                db.take(*NEW, expected_sha256=SHA)
    assert BODY not in db.path.read_bytes()
    fresh = ConsentStore(db.path)
    for key in (KEY, NEW):
        assert fresh.status(*key) == dict(
            state="renewal_required", enabled=False, since=None, epoch=None
        )
    assert db.choose(*NEW, enabled=True)["epoch"] != epoch


def test_per_app_capacity_and_scope_isolation(session):
    db, now = session
    a, b, c = (db.choose(*key, enabled=True)["epoch"] for key in (KEY, ALT, OTHER))
    now[0] = 4 * WEEK
    db.stage(*KEY, epoch=a, period=3, payload=BODY)
    db.stage(*OTHER, epoch=c, period=3, payload=b"second")
    with pytest.raises(ValueError, match="contribution_period_used"):
        db.stage(*ALT, epoch=b, period=3, payload=BODY)
    assert db.pending(*ALT) is None
    with pytest.raises(ValueError, match="no_pending_contribution"):
        db.take(*ALT, expected_sha256=SHA)
    db.choose(*ALT, enabled=False)
    assert db.pending(*KEY) == BODY and db.pending(*OTHER) == b"second"
    db.choose(*KEY, enabled=False)
    assert db.pending(*OTHER) == b"second"


def test_cannot_reassign_a_revoked_week_to_another_project(session):
    db, now = session
    a, b = (db.choose(*key, enabled=True)["epoch"] for key in (KEY, ALT))
    now[0] = 4 * WEEK
    db.stage(*KEY, epoch=a, period=3, payload=BODY)
    db.choose(*KEY, enabled=False)
    with pytest.raises(ValueError, match="contribution_period_used"):
        db.stage(*ALT, epoch=b, period=3, payload=BODY)
    now[0] += WEEK
    assert db.stage(*ALT, epoch=b, period=4, payload=BODY) == SHA


def test_only_previous_full_period_no_backfill(session):
    db, now = session
    epoch = db.choose(*KEY, enabled=True)["epoch"]
    for clock, period in [(2, 1), (3, 2), (4, 4), (4, 5), (4, 3.0), (4, True), (5, 3)]:
        now[0] = clock * WEEK
        with pytest.raises(ValueError, match="invalid_contribution_period"):
            db.stage(*KEY, epoch=epoch, period=period, payload=BODY)
    now[0] = 5 * WEEK - 1
    assert db.stage(*KEY, epoch=epoch, period=3, payload=BODY) == SHA
    now[0] += 1
    with pytest.raises(ValueError, match="no_pending_contribution"):
        db.take(*KEY, expected_sha256=SHA)
    now[0] -= 1
    assert db.pending(*KEY) is None


def test_exact_replay_consumable_once(staged):
    db, now, epoch = staged
    assert db.stage(*KEY, epoch=epoch, period=3, payload=BODY) == SHA
    with pytest.raises(ValueError, match="contribution_period_used"):
        db.stage(*KEY, epoch=epoch, period=3, payload=BODY + b" ")
    with pytest.raises(ValueError, match="contribution_changed"):
        db.take(*KEY, expected_sha256="e" * 64)
    fresh = ConsentStore(db.path, clock=lambda: now[0])
    assert fresh.take(*KEY, expected_sha256=SHA) == BODY
    with pytest.raises(ValueError, match="no_pending_contribution"):
        db.take(*KEY, expected_sha256=SHA)
    with pytest.raises(ValueError, match="contribution_period_used"):
        db.stage(*KEY, epoch=epoch, period=3, payload=BODY)


@pytest.mark.parametrize("payload", [b"", "words", None, bytearray(b"0"), b"x" * 16385])
def test_size_and_bytes_only(staged, payload):
    db, _, epoch = staged
    with pytest.raises(ValueError, match="invalid_contribution_size"):
        db.stage(*KEY, epoch=epoch, period=3, payload=payload)
    assert db.pending(*KEY) == BODY


def test_payload_corruption_detected(staged):
    db, _, _ = staged
    with closing(sqlite3.connect(db.path)) as sql, sql:
        sql.execute("UPDATE slots SET payload=?", (b"different",))
    with pytest.raises(ValueError, match="invalid_contribution"):
        db.pending(*KEY)
    with pytest.raises(ValueError, match="invalid_contribution"):
        db.take(*KEY, expected_sha256=SHA)
    db.choose(*KEY, enabled=False)
    assert db.pending(*KEY) is None


def test_foreign_db_and_unknown_schema_refused(tmp_path):
    foreign = tmp_path / "other.db"
    with closing(sqlite3.connect(foreign)) as sql, sql:
        sql.execute("CREATE TABLE foreign_data(value TEXT)")
    foreign.chmod(0o600)
    before = foreign.read_bytes()
    with pytest.raises(ValueError, match="invalid_consent_store"):
        ConsentStore(foreign).choose(*KEY, enabled=True)
    assert foreign.read_bytes() == before
    db = ConsentStore(tmp_path / "own.db")
    db.choose(*KEY, enabled=True)
    with closing(sqlite3.connect(db.path)) as sql, sql:
        sql.execute("CREATE TABLE extra(value TEXT)")
    with pytest.raises(ValueError, match="invalid_consent_store"):
        db.status(*KEY)


@pytest.mark.skipif(os.name != "posix", reason="POSIX file permissions and links")
def test_insecure_file_links_rejected(staged):
    db, _, _ = staged
    link = db.path.with_name("link")
    link.symlink_to(db.path)
    with pytest.raises(ValueError, match="unsafe_consent_file"):
        ConsentStore(link).status(*KEY)
    link.unlink()
    os.link(db.path, link)
    with pytest.raises(ValueError, match="unsafe_consent_file"):
        db.pending(*KEY)
    link.unlink()
    db.path.chmod(0o644)
    with pytest.raises(ValueError, match="unsafe_consent_file"):
        db.take(*KEY, expected_sha256=SHA)


def test_two_workers_cannot_replace_week(session):
    db, now = session
    a, b = (db.choose(*key, enabled=True)["epoch"] for key in (KEY, ALT))
    now[0] = 4 * WEEK
    ready = Barrier(2)

    def save(key, epoch):
        ready.wait(timeout=10)
        try:
            return db.stage(*key, period=3, epoch=epoch, payload=BODY)
        except ValueError as exc:
            return str(exc)

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(save, [KEY, ALT], [a, b]))
    assert sorted(results) == sorted([SHA, "contribution_period_used"])


def test_processes_can_consume_only_once(staged):
    db, now, _ = staged
    code = """
import sys
sys.path.insert(0, sys.argv[1])
from feedback_lab.consent import ConsentStore
from pathlib import Path
store=ConsentStore(Path(sys.argv[2]),clock=lambda:float(sys.argv[3]))
try:
    store.take(*sys.argv[4:7],expected_sha256=sys.argv[7])
except ValueError as exc:
    print(str(exc))
else:
    print("ok")
"""
    args = [
        sys.executable,
        "-I",
        "-B",
        "-c",
        code,
        str(Path(consent.__file__).parents[1]),
        str(db.path),
        str(now[0]),
        *KEY,
        SHA,
    ]

    def run(_):
        return subprocess.run(
            args, capture_output=True, timeout=30, check=True, text=True
        ).stdout.strip()

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(run, range(2))) == ["no_pending_contribution", "ok"]


def test_corrupt_period_cannot_be_replaced_or_counted(staged):
    db, _, epoch = staged
    with closing(sqlite3.connect(db.path)) as sql, sql:
        sql.execute("UPDATE slots SET period='broken'")
    with pytest.raises(ValueError, match="invalid_contribution_period"):
        db.availability(*KEY, epoch=epoch, period=3)
    with pytest.raises(ValueError, match="invalid_contribution_period"):
        db.stage(*KEY, epoch=epoch, period=3, payload=BODY)
