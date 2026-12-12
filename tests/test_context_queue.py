"""Full host context stays private to a CLI task and its retry."""

import hashlib
import json
import os
import sqlite3
from dataclasses import asdict, replace

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.preflight import MAX_CONTEXT_BYTES, read_brief, read_context
from agent_dispatch.queue import Job, Pool, Queue


def cli_job(context=None):
    return Job(
        "case",
        "task",
        "summarize",
        "example",
        "cli",
        pool="fixture",
        binding_hash="a" * 64,
        context=context,
    )


@pytest.mark.parametrize("context", ["", " \r\n", "a\x00b", "a\ud800", False, 5, {}, []])
def test_job_rejects_invalid_context_without_echo(context):
    with pytest.raises(ValueError, match="^invalid_context$"):
        cli_job(context)


def test_job_context_is_only_valid_for_cli():
    with pytest.raises(ValueError, match="^invalid_context$"):
        Job("case", "task", "count", "local-count", "local", context="example")
    with pytest.raises(ValueError, match="^invalid_context$"):
        replace(cli_job("example"), kind="api")


def test_queue_persists_context_without_reporting_it(tmp_path):
    path = tmp_path / "queue.db"
    private = "private-marker\r\n完整记录\n"
    job = replace(cli_job(private), retry_on_reject=True)
    task = Queue(path).submit(job)
    store = Queue(path)
    assert store.submit(job) == task
    assert store.get_job(task).context == private
    assert private.splitlines()[0] not in repr(job)
    for replacement in (None, "different"):
        with pytest.raises(ValueError, match="^key_conflict$"):
            store.submit(replace(job, context=replacement))

    first = store.claim(task, Pool(1, 2), timeout=5)
    assert not store.cancelled(first)
    with pytest.raises(ValueError, match="^unknown_task$"):
        store.cancelled(replace(first, task_id="missing"))
    assert store.finish(first, Execution(reported_success=True), 1)
    retry = Queue(path).claim(task, Pool(1, 2), timeout=5)
    assert retry.job.context == private
    store.finish(retry, Execution("answer", reported_success=True), 1)
    for reveal in (False, True):
        info = store.inspect(task, show_artifact=reveal)
        assert info["context_bytes"] == len(private.encode())
        assert info["context_sha256"] == hashlib.sha256(private.encode()).hexdigest()
        assert "context" not in info
        assert "private-marker" not in repr((info, store.recent(), store.pools()))


def test_legacy_no_context_rows_keep_byte_identical_spec(tmp_path):
    path = tmp_path / "queue.db"
    store = Queue(path)
    job = cli_job()
    task = store.submit(job)
    legacy = asdict(job)
    del legacy["context"]
    del legacy["acceptance"]
    del legacy["vision"]
    del legacy["repair_json"]
    db = sqlite3.connect(path)
    try:
        spec = db.execute("SELECT spec FROM jobs WHERE task_id=?", (task,)).fetchone()[0]
    finally:
        db.close()
    assert spec == json.dumps(legacy, sort_keys=True)
    assert Queue(path).submit(job) == task
    assert store.get_job(task).context is None
    assert not any(key.startswith("context") for key in store.inspect(task))


def test_context_utf8_limit_in_bytes():
    assert MAX_CONTEXT_BYTES == 1024 * 1024
    full = "字" * (MAX_CONTEXT_BYTES // 3) + "!"
    assert cli_job(full).context == full
    with pytest.raises(ValueError, match="^invalid_context$"):
        cli_job(full + "!")


posix = pytest.mark.skipif(os.name != "posix", reason="descriptor-based file snapshots")


@posix
def test_independent_context_and_brief_limits(tmp_path):
    (tmp_path / "inputs").mkdir()
    path = tmp_path / "inputs" / "context"
    raw = b"a" * (MAX_CONTEXT_BYTES - 2) + b"\r\n"
    path.write_bytes(raw)
    assert read_context(tmp_path, "inputs/context").encode() == raw
    with pytest.raises(ValueError, match="^brief_too_large$"):
        read_brief(tmp_path, "inputs/context")
    path.write_bytes(raw + b"!")
    with pytest.raises(ValueError, match="^context_too_large$"):
        read_context(tmp_path, "inputs/context")


@posix
@pytest.mark.parametrize("raw", [b"\x00", b" \n", b"bad\xff", b""])
def test_context_file_rejects_non_text(tmp_path, raw):
    (tmp_path / "context").write_bytes(raw)
    with pytest.raises(ValueError, match="^invalid_context$"):
        read_context(tmp_path, "context")


@posix
def test_context_file_respects_workspace_and_links(tmp_path):
    root = tmp_path / "workspace"
    root.mkdir()
    private = tmp_path / "private"
    private.write_text("private-marker")
    (root / "symlink").symlink_to(private)
    (root / "hardlink").hardlink_to(private)
    (root / "up").symlink_to(tmp_path, target_is_directory=True)
    for name in ("symlink", "hardlink", "up/private", "missing"):
        with pytest.raises(ValueError, match="^context_unavailable$"):
            read_context(root, name)
    for name in ("../private", str(private)):
        with pytest.raises(ValueError, match="^invalid_context_path$"):
            read_context(root, name)
