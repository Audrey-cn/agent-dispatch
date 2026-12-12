"""Synthetic review jobs, throwaway commits and independently trusted local tests."""

import argparse
import difflib
import json
import os
import shutil
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch.execution import Execution
from agent_dispatch.patch_check import _apply, check_patch
from agent_dispatch.patch_commands import add_patch_commands, patch_command
from agent_dispatch.queue import Job, Pool, Queue, digest

pytestmark = pytest.mark.skipif(not shutil.which("git"), reason="requires Git")
CODE = "src/demo.py"
RULES = "rules.json"
ORIGINAL = "def count():\n    return 0\n"
JSON = '{"count":0,"marker":"private"}\n'


def diff(path=CODE, old=ORIGINAL, new="def count():\n    return 1\n"):
    return "".join(
        difflib.unified_diff(old.splitlines(True), new.splitlines(True), f"a/{path}", f"b/{path}")
    )


def _repository_git(repo):
    def git(*args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
        env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")
        return subprocess.check_output(
            [
                "git",
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=fixture@example.invalid",
                "-c",
                "core.autocrlf=false",
                "-c",
                "core.hooksPath=" + os.devnull,
                *args,
            ],
            cwd=repo,
            env=env,
            stderr=subprocess.PIPE,
        )

    return git


@pytest.fixture(scope="module")
def source(tmp_path_factory):
    repo = tmp_path_factory.mktemp("source")
    (repo / "src").mkdir(parents=True)
    (repo / CODE).write_bytes(ORIGINAL.encode())
    (repo / RULES).write_bytes(JSON.encode())
    (repo / "notes.txt").write_bytes(b"before\n")
    (repo / "tests").mkdir()
    (repo / "tests/test_demo.py").write_bytes(b"assert True\n")
    (repo / "big.txt").write_bytes(b"x" * (256 * 1024 + 1))
    (repo / "broken.py").write_bytes(b"def broken(:\n    return 0\n")
    if os.name == "posix":
        (repo / "link.py").symlink_to(CODE)

    git = _repository_git(repo)
    git("init", "-q")
    git("add", ".")
    git("commit", "-qm", "baseline")
    base = git("rev-parse", "HEAD").decode().strip()
    (repo / CODE).write_bytes(ORIGINAL.replace("0", "1").encode())
    (repo / RULES).write_bytes(JSON.replace("0", "1").encode())
    patch = git("diff", "--no-color").decode()
    (repo / CODE).write_bytes(b"unsaved edits\n")
    (repo / RULES).write_bytes(JSON.encode())
    return SimpleNamespace(repo=repo, base=base, git=git, patch=patch)


@pytest.fixture
def fixture(source, tmp_path):
    q = Queue(tmp_path / "queue")

    def submit(patch):
        task = q.submit(Job("sample", "brief", "patch", "example", "api", "shared", "a" * 64))
        q.finish(q.claim(task, Pool(1, 2), timeout=5), Execution(artifact=patch), 100)
        return task

    return SimpleNamespace(**vars(source), queue=q, submit=submit)


def test_checks_commit_not_dirty_worktree_and_never_runs_candidate(fixture, tmp_path, monkeypatch):
    f = fixture
    before = f.git("status", "--porcelain")
    sentinel = tmp_path / "ran"
    source = f"open({str(sentinel)!r}, 'w').close()\n"
    patch = diff(new=source)
    task = f.submit(patch)
    monkeypatch.setenv("GIT_DIR", str(tmp_path / "bogus"))
    monkeypatch.setenv("GIT_WORK_TREE", str(tmp_path / "bogus"))
    report = check_patch(f.queue, task, f.repo, f.base, [CODE], expected={CODE: digest(source)})
    assert report["static_passed"] and not report["code_executed"]
    assert report["state"] == "review" and f.queue.inspect(task)["state"] == "review"
    assert report["artifact_sha256"] == digest(patch) and report["base"] == f.base
    assert report["resolved"] == [{"path": CODE, "check": "sha256"}]
    assert report["files"][0]["before_sha256"] == digest(ORIGINAL)
    assert report["files"][0]["after_sha256"] == digest(source)
    assert report["files"][0]["checks"] == ["python_ast", "sha256"]
    assert not sentinel.exists() and str(tmp_path) not in json.dumps(report)
    assert (f.repo / CODE).read_bytes() == b"unsaved edits\n"
    assert f.git("status", "--porcelain") == before


def test_git_generated_multi_file_diff_and_json_independent_checks(fixture, tmp_path):
    f = fixture
    task = f.submit(f.patch)
    checks = tmp_path / "contract"
    checks.write_text(
        json.dumps(
            {
                "schema": "agent-dispatch.acceptance/v1",
                "checks": [
                    {"path": ["count"], "equals": 1},
                    {"path": ["marker"], "equals": "private"},
                ],
            }
        )
    )
    args = [
        "--db",
        str(f.queue.path),
        "patch-check",
        task,
        "--repo",
        str(f.repo),
        "--base",
        f.base,
        "--allow",
        CODE,
        "--allow",
        RULES,
        "--accept-json",
        f"{RULES}={checks}",
    ]
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", type=Path)
    add_patch_commands(parser.add_subparsers(dest="command"))
    result, ok = patch_command(parser.parse_args(args))
    assert ok and result["resolved"] == [{"path": RULES, "check": "json:1"}]
    assert len(result["files"]) == 2 and "private" not in repr(result)
    assert patch_command(argparse.Namespace(command="other")) is None


@pytest.mark.parametrize(
    "new,old_error,new_error",
    [
        ("def broken():\n    return 1\n", True, False),
        ("def broken(:\n    return 1\n", True, True),
        ("def broken(:\n    return 1\n", False, True),
    ],
)
def test_distinguish_preexisting_new_and_fixed_checks(fixture, new, old_error, new_error):
    f = fixture
    path, old = ("broken.py", "def broken(:\n    return 0\n") if old_error else (CODE, ORIGINAL)
    result = check_patch(f.queue, f.submit(diff(path, old, new)), f.repo, f.base, [path])
    assert result["static_passed"] is not new_error
    assert bool(result["introduced"]) == (new_error and not old_error)
    assert bool(result["remaining"]) == (new_error and old_error)
    assert bool(result["resolved"]) == (old_error and not new_error)


@pytest.mark.parametrize(
    "patch",
    [
        diff("tests/test_demo.py", "assert True\n", "assert False\n"),
        diff("../wrong.py"),
        diff("src/../src/demo.py"),
        diff("Src/demo.py"),
        diff("/src/demo.py"),
        diff("src\\demo.py"),
        diff(".git/config"),
        diff().replace("b/src", "b/other"),
        diff().replace("a/src/demo.py", "/dev/null"),
        diff() + diff(),
        "diff --git a/x b/y\n" + diff(),
        "old mode 100644\nnew mode 100755\n" + diff(),
        "diff --git a/src/demo.py b/src/demo.py\nrename from x\nrename to y\n" + diff(),
        "```diff\n" + diff() + "```\n",
        diff() + "trailing\n",
        diff() + "\x00",
        diff().replace("return 0", "return 5"),
        diff().replace("+1,2", "+1,3"),
        diff().replace("-1,2", "-2,2"),
        diff().replace("+1,2", "+0,2"),
        diff().replace("+1,2", "+2,2"),
        diff().replace("+    return 1", "+    return 0"),
        diff(new=""),
        diff().replace("\n", "\r\n"),
        diff().rstrip("\n"),
        "x" * 65537,
    ],
    ids=lambda value: value[:34],
)
def test_patch_rejects_out_of_scope_paths_unsupported_headers_and_malformed_hunks(patch):
    with pytest.raises(ValueError, match="invalid_patch|patch_scope|patch_not_applicable"):
        _apply(patch, {CODE: ORIGINAL})


def test_rejected_patch_retains_task_and_worktree(fixture):
    f = fixture
    task = f.submit(diff() + diff("tests/test_demo.py", "assert True\n", "assert False\n"))
    result = check_patch(f.queue, task, f.repo, f.base, [CODE])
    assert not result["static_passed"] and result["reason"] == "patch_scope"
    assert result["state"] == "review" and f.queue.inspect(task)["state"] == "review"
    assert (f.repo / CODE).read_bytes() == b"unsaved edits\n"


@pytest.mark.parametrize(
    "paths",
    [
        [],
        [CODE, CODE],
        [CODE, CODE.upper()],
        [".git/config"],
        [".hidden"],
        ["../a"],
        ["x/../a"],
        ["tests/test_demo.py"],
        ["src/feature.test.ts"],
        ["conftest.py"],
        ["pyproject.toml"],
        ["C:/src/demo.py"],
        ["src/"],
        ["notes.txt"],
        ["/absolute/path"],
        ["--all"],
        ["src/*"],
    ],
)
def test_operator_must_pin_exact_approved_files_and_checks(fixture, paths):
    f = fixture
    with pytest.raises(ValueError, match="invalid_patch_policy"):
        check_patch(f.queue, f.submit(diff()), f.repo, f.base, paths)


@pytest.mark.parametrize("path", ["link.py", "missing.py", "big.txt"])
def test_baseline_only_regular_bounded_blobs(fixture, path):
    f = fixture
    with pytest.raises(ValueError, match="invalid_patch_base"):
        check_patch(
            f.queue, f.submit(diff(path)), f.repo, f.base, [path], expected={path: "a" * 64}
        )


@pytest.mark.parametrize("base", ["HEAD", "-c", "0" * 40, "abcdef", "x" * 64])
def test_pin_immutable_commit(fixture, base):
    f = fixture
    with pytest.raises(ValueError, match="invalid_patch_base"):
        check_patch(f.queue, f.submit(diff()), f.repo, base, [CODE])


def test_only_review_artifact_with_matching_digest(fixture):
    f = fixture
    task = f.submit(diff())
    with f.queue._connect(write=True) as db:
        db.execute("UPDATE jobs SET artifact_sha256=? WHERE task_id=?", ("b" * 64, task))
    with pytest.raises(ValueError, match="digest_mismatch"):
        check_patch(f.queue, task, f.repo, f.base, [CODE])
    f.queue.cancel(task)
    with pytest.raises(ValueError, match="not_in_review"):
        check_patch(f.queue, task, f.repo, f.base, [CODE])


def test_text_expected_digest_is_mandatory_and_exact(fixture):
    f = fixture
    patch = diff("notes.txt", "before\n", "after\n")
    task = f.submit(patch)
    result = check_patch(
        f.queue, task, f.repo, f.base, ["notes.txt"], expected={"notes.txt": digest("before\n")}
    )
    assert not result["static_passed"] and result["introduced"] == [
        {"path": "notes.txt", "check": "sha256"}
    ]


def test_json_duplicate_keys_rejected_even_if_parser_would_accept_last(fixture):
    f = fixture
    task = f.submit(diff(RULES, JSON, '{"count":0,"count":1}\n'))
    report = check_patch(f.queue, task, f.repo, f.base, [RULES])
    assert (
        report["introduced"] == [{"path": RULES, "check": "json"}] and not report["static_passed"]
    )


def test_cli_patch_negative_never_changes_review(fixture, capsys):
    from agent_dispatch.cli import main

    f = fixture
    task = f.submit(diff(new="def broken(:\n    return 0\n"))
    args = [
        "--db",
        str(f.queue.path),
        "patch-check",
        task,
        "--repo",
        str(f.repo),
        "--base",
        f.base,
        "--allow",
        CODE,
    ]
    assert main(args) == 1
    report = json.loads(capsys.readouterr().out)
    assert report["reason"] == "checks_failed" and f.queue.inspect(task)["state"] == "review"
    assert main([*args, "--expect-file", "broken"]) == 2
    assert "invalid_patch_policy" in capsys.readouterr().err


def test_multiple_hunks_with_insertions_and_deletions_preserve_exact_positions():
    lines = [f"x = {i}\n" for i in range(24)]
    before = "".join(lines)
    after = "".join(lines[:3] + ["extra = True\n"] + lines[3:-4] + lines[-3:])
    patch = diff(CODE, before, after)
    assert patch.count("@@") == 4
    change = _apply(patch, {CODE: before})[CODE]
    assert change.text == after and change.added == 1 and change.removed == 1 and change.hunks == 2


def test_bad_json_check_file_blocks_review(fixture, tmp_path):
    f = fixture
    task = f.submit(f.patch)
    with pytest.raises(ValueError, match="invalid_acceptance"):
        check_patch(
            f.queue, task, f.repo, f.base, [CODE, RULES], contracts={RULES: tmp_path / "absent"}
        )
    assert f.queue.inspect(task)["state"] == "review"


def test_no_git_never_report_pass(fixture, monkeypatch):
    f = fixture
    task = f.submit(diff())
    monkeypatch.setattr(shutil, "which", lambda name: None)
    with pytest.raises(ValueError, match="git_required"):
        check_patch(f.queue, task, f.repo, f.base, [CODE])


TRUSTED_TEST = "tests/test_counter.py"
TRUSTED_SUITE = """import os
import unittest
from pathlib import Path
from src.demo import count


class CountTests(unittest.TestCase):
    def test_original_problem(self):
        self.assertEqual(count(), 1)

    def test_regression(self):
        self.assertNotIn("PRIVATE_TEST_SENTINEL", os.environ)
        self.assertFalse(Path("notes.txt").exists())
        self.assertTrue(Path(os.environ["HOME"]).is_dir())
        self.assertNotIn("private", Path("src/demo.py").read_text())
        print("private output")
"""


@pytest.fixture
def trusted(fixture, tmp_path):
    f = fixture
    repo = tmp_path / "trusted"
    (repo / "src").mkdir(parents=True)
    (repo / "tests").mkdir()
    (repo / "notes.txt").write_bytes(b"should never get copied\n")

    git = _repository_git(repo)

    def commit(code=ORIGINAL, suite=TRUSTED_SUITE):
        (repo / CODE).write_bytes(code.encode())
        (repo / TRUSTED_TEST).write_bytes(suite.encode())
        git("add", ".")
        git("commit", "--allow-empty", "-qm", "trusted fixture")
        return git("rev-parse", "HEAD").decode().strip()

    git("init", "-q")
    return SimpleNamespace(repo=repo, queue=f.queue, submit=f.submit, git=git, commit=commit)


def test_reference_compares_trusted_blobs_and_only_replays_committed_checks(
    trusted, monkeypatch, capsys
):
    from agent_dispatch.cli import main

    f = trusted
    base = f.commit()
    reference = f.commit(ORIGINAL.replace("0", "1"))
    (f.repo / CODE).write_text('raise RuntimeError("dirty source")\n')
    (f.repo / TRUSTED_TEST).write_text('raise RuntimeError("dirty tests")\n')
    before = f.git("status", "--porcelain")
    monkeypatch.setenv("PRIVATE_TEST_SENTINEL", "should not appear in child")
    task = f.submit(diff())
    args = [
        "--db",
        str(f.queue.path),
        "patch-check",
        task,
        "--repo",
        str(f.repo),
        "--base",
        base,
        "--allow",
        CODE,
        "--reference",
        reference,
        "--trusted-test",
        TRUSTED_TEST,
    ]
    assert main(args) == 0
    report = json.loads(capsys.readouterr().out)
    behavior = report["behavior"]
    assert report["code_executed"] is True and report["candidate_executed"] is False
    assert report["static_passed"] and behavior["passed"]
    assert behavior["reference"] == reference and behavior["test_sha256"] == digest(TRUSTED_SUITE)
    assert behavior["source_matches_reference"] and behavior["tests_unchanged"]
    assert behavior["reason"] == "fix_reproduced" and behavior["resolved"] == [1]
    assert behavior["introduced"] == behavior["remaining"] == []
    assert len(behavior["cases"]) == 2
    assert behavior["cases"][0]["before"] == "failure"
    assert behavior["cases"][0]["after"] == behavior["cases"][1]["before"] == "passed"
    assert "private" not in repr(behavior) and "test_original_problem" not in repr(behavior)
    assert f.git("status", "--porcelain") == before
    assert f.queue.inspect(task)["state"] == "review"


@pytest.mark.parametrize("different_test", [False, True])
def test_reference_rejects_changed_test_or_mismatched_candidate_before_execution(
    trusted, tmp_path, different_test
):
    from agent_dispatch.cli import main

    f = trusted
    marker = tmp_path / "sentinel"
    suite = f"open({str(marker)!r}, 'w').close()\n" + TRUSTED_SUITE
    base = f.commit(suite=suite)
    target = ORIGINAL.replace("0", "1")
    ref = f.commit(target, suite + "# altered\n" if different_test else suite)
    candidate = target if different_test else target + f"open({str(marker)!r}, 'w').close()\n"
    task = f.submit(diff(new=candidate))
    args = [
        "--db",
        str(f.queue.path),
        "patch-check",
        task,
        "--repo",
        str(f.repo),
        "--base",
        base,
        "--allow",
        CODE,
        "--reference",
        ref,
        "--trusted-test",
        TRUSTED_TEST,
    ]
    assert main(args) == 1
    assert not marker.exists()
    result = check_patch(
        f.queue, task, f.repo, base, [CODE], reference=ref, trusted_test=TRUSTED_TEST
    )
    assert not marker.exists() and result["static_passed"] and not result["code_executed"]
    assert result["behavior"]["reason"] == (
        "test_changed" if different_test else "reference_mismatch"
    )


@pytest.mark.parametrize(
    "suite,reason",
    [
        (TRUSTED_SUITE.replace("count(), 1", "count(), 0"), "regression"),
        (TRUSTED_SUITE.replace("count(), 1", "count(), 2"), "unresolved"),
        (TRUSTED_SUITE.replace("count(), 1", "count() > -1, True"), "not_reproduced"),
        ("assert True\n", "invalid_suite"),
        (
            TRUSTED_SUITE.replace("class CountTests", "@unittest.skip('skip')\nclass CountTests"),
            "invalid_suite",
        ),
        ("raise RuntimeError('bad load')\n", "invalid_suite"),
        ("raise SystemExit(0)\n", "invalid_suite"),
    ],
)
def test_behavior_fails_closed_without_reproduced_fix(trusted, suite, reason):
    f = trusted
    base = f.commit(suite=suite)
    ref = f.commit(ORIGINAL.replace("0", "1"), suite)
    task = f.submit(diff())
    report = check_patch(
        f.queue, task, f.repo, base, [CODE], reference=ref, trusted_test=TRUSTED_TEST
    )
    assert report["static_passed"] and report["behavior"]["reason"] == reason
    assert not report["behavior"]["passed"] and f.queue.inspect(task)["state"] == "review"


@pytest.mark.parametrize(
    "ref, test",
    [
        ("a" * 40, None),
        (None, TRUSTED_TEST),
        ("HEAD", TRUSTED_TEST),
        ("a" * 40, "../tests/test_bad.py"),
        ("a" * 40, "tests/test_*.py"),
        ("a" * 40, "tests/test_foo/bar.py"),
        ("a" * 40, "src/demo.py"),
    ],
)
def test_reference_requires_explicit_trusted_commit_and_test(fixture, ref, test):
    f = fixture
    with pytest.raises(ValueError, match="invalid_behavior_policy"):
        check_patch(
            f.queue, f.submit(diff()), f.repo, f.base, [CODE], reference=ref, trusted_test=test
        )


def test_stop_when_the_reference_discovers_different_cases(trusted):
    f = trusted
    suite = TRUSTED_SUITE + "\nif count():\n    del CountTests.test_original_problem\n"
    base = f.commit(suite=suite)
    ref = f.commit(ORIGINAL.replace("0", "1"), suite)
    report = check_patch(
        f.queue, f.submit(diff()), f.repo, base, [CODE], reference=ref, trusted_test=TRUSTED_TEST
    )
    assert report["behavior"]["reason"] == "case_set_changed"
    assert not report["behavior"]["passed"]


def test_stalled_suite_is_not_retried(trusted, monkeypatch):
    f = trusted
    suite = "import time\ntime.sleep(10)\n" + TRUSTED_SUITE
    base = f.commit(suite=suite)
    ref = f.commit(ORIGINAL.replace("0", "1"), suite)
    monkeypatch.setattr("agent_dispatch.patch_behavior._TIMEOUT", 0.3)
    report = check_patch(
        f.queue, f.submit(diff()), f.repo, base, [CODE], reference=ref, trusted_test=TRUSTED_TEST
    )
    assert not report["behavior"]["passed"]
    assert report["behavior"]["reason"] == "suite_timeout"
    assert report["behavior"]["stopped_at"] == "baseline"
    assert "reference_elapsed_ns" not in report["behavior"]
