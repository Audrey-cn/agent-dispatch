"""Offline bounded collection. All reports, scopes and paths are synthetic."""

import hashlib
import json
import os
import socket
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from itertools import repeat
from pathlib import Path

import pytest

from feedback_lab.contribution import WEEK, Lab, Observation, Question, summarize
from feedback_lab.inbox import ingest, inspect

Q = Question("demo", "first-pass", 1, "Only this purpose")


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def report(i, **kwargs):
    fields = dict(Q.public(), period=4, report_id=f"{i:032x}", size="20-49", rate="20-39%")
    return encode({**fields, **kwargs})


@pytest.fixture
def path(tmp_path, monkeypatch):
    def offline(*args, **kwargs):
        pytest.fail("Unexpected connection")

    monkeypatch.setattr(socket.socket, "connect", offline)
    monkeypatch.setattr(socket, "getaddrinfo", offline)
    root = tmp_path / "private"
    root.mkdir(mode=0o700)
    return root / "weekly.inbox"


def test_empty_reads_never_write_or_recreate_deleted_data(path):
    empty = dict(
        schema="feedback-lab.inbox-receipt/v1",
        added=0,
        duplicates=0,
        summary=summarize(Q, []),
        uploaded=False,
        release_authorized=False,
    )
    assert inspect(Q, path) == ingest(Q, path, iter(())) == empty
    assert not list(path.parent.iterdir())
    ingest(Q, path, [report(1)])
    path.unlink()
    assert inspect(Q, path) == empty
    assert not list(path.parent.iterdir())


@pytest.mark.parametrize("hits", [4, 5, 15, 16])
def test_dedup_between_batches_and_thresholds_match_summarize(path, hits):
    reports = [report(i, rate="60-79%" if i < hits else "20-39%") for i in range(20)]
    first = ingest(Q, path, reports[:19] * 2)
    assert first["added"] == first["duplicates"] == 19
    assert first["summary"]["reports"] is None
    assert first["summary"]["share_by_band"] == {}
    second = ingest(Q, path, iter(reports))
    assert (second["added"], second["duplicates"]) == (1, 19)
    assert second["summary"] == summarize(Q, reports) == inspect(Q, path)["summary"]
    assert second["summary"]["decision"] == "investigate_only"
    assert second["summary"]["reports"] == 20
    assert (second["summary"]["share_by_band"]["60-79%"] == "suppressed") == (hits in (4, 16))
    assert second["release_authorized"] is second["uploaded"] is False
    initial = path.stat()
    again = ingest(Q, path, reversed(reports))
    assert (again["added"], again["duplicates"]) == (0, 20)
    assert path.stat().st_ino == initial.st_ino
    assert path.stat().st_mtime_ns == initial.st_mtime_ns
    assert list(path.parent.iterdir()) == [path]


def test_real_report_handoff_stays_separate_from_local_store(path):
    now = [WEEK]
    store = path.parent / "consent.db"
    lab = Lab(store, Q, "a" * 64, clock=lambda: now[0])
    grant = lab.choose(enabled=True)
    now[0] = 6 * WEEK
    staged = lab.stage(
        lambda w: (
            Observation(w.scope, w.epoch, f"local-task-{i}", w.start, i % 2 == 0) for i in range(20)
        )
    )
    report_file = path.parent / "sensitive-name"
    report_file.write_bytes(lab.take(expected_sha256=staged["sha256"]))
    prior = store.read_bytes()
    result = ingest(Q, path, [report_file.read_bytes()])
    assert result["added"] == 1
    for private in (
        lab.scope,
        grant["epoch"],
        staged["report"]["report_id"],
        "report_id",
        "local-task-",
        report_file.name,
        Q.notice,
        str(path),
    ):
        assert private.encode() not in path.read_bytes() + encode(result)
    with pytest.raises(ValueError, match="invalid_inbox"):
        ingest(Q, store, [report(1)])
    assert store.read_bytes() == prior


@pytest.mark.parametrize(
    ("bad", "error"),
    [
        (report(0, size="50"), "contribution_conflict"),
        (report(0, rate="40-59%"), "contribution_conflict"),
        (report(1, period=5), "mixed_periods"),
        (report(1, revision=2), "invalid_contribution"),
        (report(1, text="secret"), "invalid_contribution"),
        (report(1) + b"\n", "invalid_contribution"),
        (b"x" * 1025, "invalid_contribution"),
    ],
)
def test_invalid_batch_rejects_every_item(path, bad, error):
    with pytest.raises(ValueError, match=error):
        ingest(Q, path, [report(0), bad])
    assert not path.exists()
    ingest(Q, path, [report(0)])
    prior = path.read_bytes()
    with pytest.raises(ValueError, match=error):
        ingest(Q, path, [report(2), bad])
    assert path.read_bytes() == prior


def test_period_and_notice_cannot_change_across_imports(path):
    ingest(Q, path, [report(0)])
    prior = path.read_bytes()
    with pytest.raises(ValueError, match="mixed_periods"):
        ingest(Q, path, [report(2, period=5)])
    q = replace(Q, notice="Another purpose")
    with pytest.raises(ValueError, match="invalid_inbox"):
        inspect(q, path)
    with pytest.raises(ValueError, match="invalid_inbox"):
        ingest(q, path, [report(1, policy_sha256=q.policy)])
    assert path.read_bytes() == prior


def test_limit_applies_to_each_batch_and_all_distinct_reports(path):
    with pytest.raises(ValueError, match="too_many_contributions"):
        ingest(Q, path, repeat(report(0), 4097))
    assert not path.exists()
    result = ingest(Q, path, (report(i, rate="suppressed") for i in range(4096)))
    assert result["added"] == 4096 and path.stat().st_size <= 320 * 1024
    assert ingest(Q, path, [report(0, rate="suppressed")])["duplicates"] == 1
    with pytest.raises(ValueError, match="too_many_contributions"):
        ingest(Q, path, [report(4096)])
    assert inspect(Q, path)["summary"]["reports"] == 4096


@pytest.mark.parametrize("content", [b"", b"unrelated", b"a" * (320 * 1024 + 1), b"{}", b"\xff"])
def test_unrelated_files_remain_untouched(path, content):
    path.write_bytes(content)
    path.chmod(0o600)
    with pytest.raises(ValueError, match="invalid_inbox"):
        ingest(Q, path, [report(0)])
    assert path.read_bytes() == content


def test_checksum_and_schema_are_both_verified(path):
    ingest(Q, path, [report(0)])
    raw = path.read_bytes()
    path.write_bytes(raw.replace(b"20-39%", b"40-59%"))
    with pytest.raises(ValueError, match="invalid_inbox"):
        inspect(Q, path)
    body = raw.split(b"\n", 1)[1].replace(b"20-39%", b"hello!")
    path.write_bytes(
        b"feedback-lab.inbox/v1 " + hashlib.sha256(body).hexdigest().encode() + b"\n" + body
    )
    with pytest.raises(ValueError, match="invalid_inbox"):
        inspect(Q, path)


def test_hard_link_and_non_regular_file_rejected(path):
    ingest(Q, path, [report(0)])
    alias = path.with_suffix(".alias")
    os.link(path, alias)
    for unsafe in (alias, path, path.parent):
        with pytest.raises(ValueError, match="unsafe_inbox"):
            ingest(Q, unsafe, [report(2)])


@pytest.mark.skipif(os.name != "posix", reason="POSIX modes and symlinks")
def test_private_permissions_and_links(path):
    ingest(Q, path, [report(0)])
    assert path.stat().st_mode & 0o077 == 0
    link = path.with_suffix(".sym")
    link.symlink_to(path)
    linked_parent = path.parent.parent / "linked"
    linked_parent.symlink_to(path.parent, target_is_directory=True)
    for unsafe in (link, linked_parent / path.name, linked_parent / "deeper" / path.name):
        with pytest.raises(ValueError, match="unsafe_inbox"):
            ingest(Q, unsafe, [report(1)])
    path.chmod(0o640)
    with pytest.raises(ValueError, match="unsafe_inbox"):
        inspect(Q, path)
    path.chmod(0o600)
    path.parent.chmod(0o750)
    with pytest.raises(ValueError, match="unsafe_inbox"):
        ingest(Q, path, [report(1)])


@pytest.mark.parametrize("operation", ["fsync", "replace"])
def test_interrupted_publication_preserves_prior_and_removes_staging(path, monkeypatch, operation):
    ingest(Q, path, [report(0)])
    prior = path.read_bytes()

    def fail(*args):
        raise OSError("no space")

    monkeypatch.setattr(os, operation, fail)
    with pytest.raises(ValueError, match="inbox_unavailable"):
        ingest(Q, path, [report(1)])
    assert path.read_bytes() == prior
    assert list(path.parent.iterdir()) == [path]


def test_independent_processes_do_not_lose_updates(path):
    src = Path(__file__).resolve().parents[1] / "src"
    code = """
import json, sys
from pathlib import Path
sys.path.insert(0,sys.argv[1])
from feedback_lab.contribution import Question
from feedback_lab.inbox import ingest
q = Question("demo","first-pass",1,"Only this purpose")
print(json.dumps(ingest(q,Path(sys.argv[2]),sys.stdin.buffer.read().splitlines())))
"""

    def run(batch):
        proc = subprocess.run(
            [sys.executable, "-I", "-S", "-c", code, str(src), str(path)],
            input=b"\n".join(batch),
            capture_output=True,
            check=True,
            timeout=20,
        )
        return json.loads(proc.stdout)

    jobs = [[report(i) for i in range(start, start + 15)] for start in [0, 5, 10, 15]]
    with ThreadPoolExecutor(max_workers=4) as pool:
        receipts = list(pool.map(run, jobs))
    assert sum(item["added"] for item in receipts) == 30
    assert sum(item["duplicates"] for item in receipts) == 30
    assert inspect(Q, path)["summary"] == summarize(Q, [report(i) for i in range(30)])
    assert list(path.parent.iterdir()) == [path]


def test_first_publication_does_not_replace_an_unrelated_file(path, monkeypatch):
    link = os.link

    def collision(source, target):
        target.write_bytes(b"another file")
        link(source, target)

    monkeypatch.setattr(os, "link", collision)
    with pytest.raises(ValueError, match="inbox_unavailable"):
        ingest(Q, path, [report(1)])
    assert path.read_bytes() == b"another file"
    assert list(path.parent.iterdir()) == [path]


def test_changed_inbox_before_replacement_stops_write(path, monkeypatch):
    ingest(Q, path, [report(1)])
    monkeypatch.setattr(os, "fsync", lambda fd: path.write_bytes(b"unrelated file"))
    with pytest.raises(ValueError, match="inbox_changed"):
        ingest(Q, path, [report(2)])
    assert path.read_bytes() == b"unrelated file"
    assert list(path.parent.iterdir()) == [path]


def test_busy_writer_cannot_be_removed_by_another_process(path, monkeypatch):
    from types import SimpleNamespace

    from feedback_lab import inbox

    lock = path.parent / ".feedback-lab-writing"
    lock.mkdir()
    clock = SimpleNamespace(monotonic=iter([0, 6]).__next__)
    monkeypatch.setattr(inbox, "time", clock)
    assert inspect(Q, path)["summary"]["reports"] is None
    with pytest.raises(ValueError, match="inbox_busy"):
        ingest(Q, path, [report(1)])
    assert list(path.parent.iterdir()) == [lock]


def test_rejected_paths_do_not_create_any_state(path):
    with pytest.raises(ValueError, match="unsafe_inbox"):
        ingest(Q, path.parent / ".." / path.name, [report(0)])
    with pytest.raises(ValueError, match="unsafe_inbox"):
        inspect(Q, path.parent / ".feedback-lab-writing")
    with pytest.raises(ValueError, match="inbox_unavailable"):
        inspect(Q, path.parent / "missing" / path.name)
    assert not list(path.parent.iterdir())
