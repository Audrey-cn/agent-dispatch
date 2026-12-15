"""Portable UTF-8 handoff. Read a bounded pipe without accepting workspace paths."""

import io
import json
import os
import subprocess
import sys

import pytest

from agent_dispatch.cli import main
from agent_dispatch.preflight import MAX_BRIEF_BYTES
from agent_dispatch.queue import Queue


@pytest.mark.parametrize(
    "body, reason",
    [
        (b"", "invalid_brief_text"),
        (b" \r\n", "invalid_brief_text"),
        (b"invalid\x00input", "invalid_brief_text"),
        (b"private-\xff", "invalid_brief_text"),
        (b"x" * (MAX_BRIEF_BYTES + 10), "brief_too_large"),
    ],
)
def test_invalid_pipe_never_queues_or_echoes(body, reason, tmp_path, monkeypatch, capsys):
    db = tmp_path / "jobs.db"
    monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(body)))
    assert main(["--db", str(db), "submit", "--stdin", "--key", "abc"]) == 2
    assert json.loads(capsys.readouterr().err) == {"error": reason}
    assert not db.exists()


@pytest.mark.parametrize(
    "extra,reason",
    [
        (["--stdin", "--workspace", "."], "stdin_conflicting_input"),
        (["--stdin", "--context", "file"], "context_not_allowed"),
        (["--brief", "file"], "workspace_required"),
        (["--stdin"], "stdin_pipe_required"),
    ],
)
def test_stdin_never_falls_back_to_file(extra, reason, tmp_path, monkeypatch, capsys):
    monkeypatch.setattr(sys, "stdin", None)
    db = tmp_path / "jobs.db"
    assert main(["--db", str(db), "submit", "--key", "abc", *extra]) == 2
    assert json.loads(capsys.readouterr().err) == {"error": reason}
    assert not db.exists()


def test_real_stdin_preserves_exact_limit_and_newlines(tmp_path):
    db = tmp_path / "jobs.db"
    text = "用户输入\r\n" + "a" * (MAX_BRIEF_BYTES - len("用户输入\r\n".encode()))
    args = [sys.executable, "-m", "agent_dispatch", "--db", str(db), "submit", "--stdin"]
    output = subprocess.run(
        args + ["--key", "abc"], input=text.encode(), capture_output=True, timeout=10, check=True
    )
    assert "用户输入".encode() not in output.stdout
    task = json.loads(output.stdout)["task_id"]
    assert Queue(db).get_job(task).brief == text


@pytest.mark.skipif(os.name != "posix", reason="POSIX descriptor fallback")
def test_file_without_safe_descriptors_still_fails_closed(tmp_path, capsys, monkeypatch):
    monkeypatch.setattr("agent_dispatch.preflight._HAS_SAFE_OPEN", False)
    db = tmp_path / "queue.db"
    (tmp_path / "brief").write_text("private")
    args = ["--db", str(db), "submit", "--workspace", str(tmp_path), "--brief", "brief"]
    assert main(args + ["--key", "a"]) == 2
    assert json.loads(capsys.readouterr().err)["error"] == "unsupported_platform"
    assert not db.exists()
