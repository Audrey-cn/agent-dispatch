"""Independent engineering evidence, entirely local. Never execute either source tree."""

import difflib
import json
import os
import shutil
import subprocess
from types import SimpleNamespace

import pytest

from agent_dispatch import patch_verify
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.patch_verify import patch_plan, verify_patch
from agent_dispatch.queue import Job, Pool, Queue, digest

pytestmark = pytest.mark.skipif(not shutil.which("git"), reason="requires Git")
CODE = "src/demo.py"
RULES = "rules.json"
OTHER = "notes.txt"
OLD = "def calc():\n    return 1\n"
GOAL = "def calc():\n    return 2\n"


def patch(new=GOAL, name=CODE, old=OLD):
    return "".join(
        difflib.unified_diff(old.splitlines(True), new.splitlines(True), f"a/{name}", f"b/{name}")
    ).encode()


@pytest.fixture(scope="module")
def source(tmp_path_factory):
    repo = tmp_path_factory.mktemp("engineering")
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1")

    def git(*args):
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

    def commit(message):
        git("commit", "-qm", message)
        return git("rev-parse", "HEAD").decode().strip()

    git("init", "-q")
    (repo / "src").mkdir()
    (repo / CODE).write_bytes(OLD.encode())
    (repo / RULES).write_bytes(b'{"max":1}\n')
    (repo / OTHER).write_bytes(b"pinned\n")
    git("add", ".")
    base = commit("base")
    (repo / CODE).write_bytes(GOAL.encode())
    (repo / RULES).write_bytes(b'{"max":2}\n')
    git("add", ".")
    reference = commit("independent goal")
    raw = git("diff", "--no-color", base, reference, "--", CODE, RULES)
    (repo / CODE).write_bytes(OLD.replace("1", "(1)").encode())
    git("add", ".")
    style = commit("format only")
    (repo / CODE).write_bytes(b"def broken(:\n")
    (repo / RULES).write_bytes(b'{"max":1,"max":2}\n')
    git("add", ".")
    broken = commit("invalid goals")
    git("update-index", "--chmod=+x", CODE)
    mode = commit("mode drift")
    (repo / CODE).write_bytes(b"uncommitted work\n")
    args = (repo, base, reference, [CODE])
    ids = {m: patch_plan(*args, mode=m)["plan_sha256"] for m in ("bytes", "python-ast")}

    def verify(data=None, mode="bytes", **kwargs):
        return verify_patch(*args, mode=mode, plan_sha256=ids[mode], patch=data, **kwargs)

    return SimpleNamespace(
        repo=repo,
        base=base,
        reference=reference,
        raw=raw,
        style=style,
        broken=broken,
        mode=mode,
        args=args,
        ids=ids,
        verify=verify,
    )


def test_exact_multifile_replay_and_fixed_scope(source):
    args = (*source.args[:3], [OTHER, RULES, CODE])
    plan = patch_plan(*args)
    assert plan == patch_plan(*source.args[:3], [CODE, RULES, OTHER])
    assert [e["changed"] for e in plan["files"]] == [False, True, True]
    result = verify_patch(*args, plan_sha256=plan["plan_sha256"], patch=source.raw)
    assert result["passed"] and all(e["byte_match"] for e in result["files"])
    assert not result["candidate_executed"] and not result["behavior_verified"]
    assert result["job"] is None and result["artifact_sha256"] == digest(source.raw.decode())
    assert (source.repo / CODE).read_bytes() == b"uncommitted work\n"
    for incomplete in (patch(), source.raw + patch("edited\n", OTHER, "pinned\n")):
        failure = verify_patch(*args, plan_sha256=plan["plan_sha256"], patch=incomplete)
        assert not failure["passed"] and failure["reason"] == "patch_change_set_mismatch"
    with pytest.raises(ValueError, match="stale_patch_plan"):
        verify_patch(*source.args, plan_sha256=plan["plan_sha256"], patch=patch())


def test_shape_only_allows_equivalent_tree_and_preserved_comments(source):
    alt = patch(GOAL.replace("2", "(2)"))
    assert source.verify(alt)["reason"] == "target_mismatch"
    result = source.verify(alt, "python-ast")
    assert result["passed"] and not result["files"][0]["byte_match"]
    assert result["plan_sha256"] != source.ids["bytes"]
    assert source.verify(alt, "python-ast", expected_evidence=result["evidence_sha256"]) == result
    with pytest.raises(ValueError, match="stale_patch_evidence"):
        source.verify(patch(), "python-ast", expected_evidence=result["evidence_sha256"])


@pytest.mark.parametrize(
    "body",
    [
        GOAL.replace("2", "3"),
        "def invalid(:\n",
        "# coding: latin-1\n" + GOAL,
        "\ufeff" + GOAL,
        GOAL + "# \u202e\n",
        GOAL + "# noqa\n",
        "x = [" + "0," * 16001 + "]\n",
        "x = " + "1+" * 90 + "0\n",
    ],
)
def test_ast_rejects_wrong_content_directives_and_excessive_trees(source, body):
    result = source.verify(patch(body), "python-ast")
    assert not result["passed"] and result["reason"] == "target_mismatch"


def test_never_execute_and_independently_check_reconstruction(source, tmp_path, monkeypatch):
    marker = tmp_path / "should-not-exist"
    danger = patch(GOAL + f"open({str(marker)!r},'w').close()\n")
    assert not source.verify(danger, "python-ast")["passed"]
    assert not marker.exists()
    monkeypatch.setattr(patch_verify, "_git", lambda *a, **kw: b"")
    assert source.verify(patch())["reason"] == "patch_reconstruction_mismatch"


@pytest.mark.parametrize(
    "invalid",
    [
        b'{"passed":true}\n',
        b"\xff\n",
        patch(name="tests/test_demo.py"),
        patch().replace(b"+++ b/src/demo.py", b"+++ b/src/moved.py"),
        b"diff --git a/src/demo.py b/src/demo.py\nindex 1111..2222 100755\n" + patch(),
        b"diff --git a/src/demo.py b/src/demo.py\nold mode 100644\nnew mode 100755\n" + patch(),
        patch() + patch(),
        patch().replace(b"return 1", b"return 7"),
    ],
)
def test_rejects_forged_verdict_paths_modes_and_stale_diff(source, invalid):
    report = source.verify(invalid)
    assert not report["passed"] and report["files"] == []


def test_invalid_reference_policy_and_sources(source):
    def invalid(why, ref, path=CODE, mode="bytes"):
        with pytest.raises(ValueError, match=why):
            patch_plan(source.repo, source.base, ref, [path], mode=mode)

    invalid("invalid_patch_plan", source.base)
    invalid("invalid_patch_plan", source.reference, RULES, "python-ast")
    invalid("invalid_patch_base", "HEAD")
    invalid("invalid_patch_policy", source.reference, "tests/test_demo.py")
    invalid("invalid_patch_reference", source.broken)
    invalid("invalid_patch_reference", source.broken, RULES)
    invalid("empty_patch_target", source.reference, OTHER)
    invalid("indistinct_ast_target", source.style, CODE, "python-ast")
    invalid("patch_mode_changed", source.mode)
    with pytest.raises(ValueError, match="invalid_patch_size"):
        source.verify(b"x" * 65537)
    with pytest.raises(ValueError, match="invalid_patch_source"):
        source.verify(patch(), task_id="some-task")
    with pytest.raises(ValueError, match="patch_job_required"):
        source.verify()


@pytest.fixture
def job(tmp_path):
    q = Queue(tmp_path / "jobs.sqlite3")
    task = q.submit(Job("sample", "private brief", "patch", "example", "api", "shared", "a" * 64))
    q.finish(q.claim(task, Pool(1, 2), timeout=5), Execution(artifact=patch().decode()), 100)
    return dict(queue=q, task_id=task, brief_sha256=digest("private brief"))


def test_original_task_replay_is_read_only_and_bound_to_evidence(source, job):
    q, task = job["queue"], job["task_id"]
    before = q.inspect(task)
    result = source.verify(**job)
    assert result["passed"] and "private brief" not in json.dumps(result)
    assert result["job"]["attempt_id"] == before["attempts"][-1]["attempt_id"]
    assert result["job"]["state"] == "review" and before == q.inspect(task)
    with pytest.raises(ValueError, match="patch_brief_mismatch"):
        source.verify(**{**job, "brief_sha256": "0" * 64})
    q.review(task, result["artifact_sha256"], accept=True)
    assert source.verify(**job)["job"]["state"] == "accepted"
    with pytest.raises(ValueError, match="stale_patch_evidence"):
        source.verify(**job, expected_evidence=result["evidence_sha256"])


@pytest.mark.parametrize(
    "sql",
    [
        "UPDATE jobs SET artifact='modified'",
        "UPDATE attempts SET observation='{}'",
        "UPDATE attempts SET settled_at=NULL",
        "UPDATE attempts SET reason='verified'",
        "DELETE FROM events",
    ],
)
def test_job_must_match_attempt_and_state(source, job, sql):
    with job["queue"]._connect(write=True) as db:
        db.execute(sql)
    with pytest.raises(ValueError, match="patch_evidence_mismatch"):
        source.verify(**job)


@pytest.mark.parametrize(
    "field,value",
    [
        ("error", "cancelled"),
        ("reported_success", False),
        ("exit_code", 7),
        ("http_status", 429),
        ("tool_receipt", "ok"),
    ],
)
def test_job_conflicting_transport_receipt(job, field, value):
    q, task = job["queue"], job["task_id"]
    ob = q.inspect(task)["attempts"][-1]["observation"]
    ob[field] = value
    with q._connect(write=True) as db:
        db.execute("UPDATE attempts SET observation=?", (json.dumps(ob),))
    with pytest.raises(ValueError, match="patch_evidence_mismatch"):
        patch_verify._from_job(q, task, job["brief_sha256"])


def test_journal_digest_records_corrections(source, job):
    snapshot = source.verify(**job)
    with job["queue"]._connect(write=True) as db:
        db.execute("UPDATE attempts SET elapsed_ns=elapsed_ns+1")
    with pytest.raises(ValueError, match="stale_patch_evidence"):
        source.verify(**job, expected_evidence=snapshot["evidence_sha256"])


def test_rejected_job_fails_closed(source, job):
    job["queue"].review(job["task_id"], digest(patch().decode()), accept=False)
    with pytest.raises(ValueError, match="invalid_patch_job"):
        source.verify(**job)


def test_operator_commands(source, job, tmp_path, capsys):
    options = [
        "--repo",
        str(source.repo),
        "--base",
        source.base,
        "--reference",
        source.reference,
        "--allow",
        CODE,
    ]
    db = tmp_path / "absent.sqlite3"
    assert main(["--db", str(db), "patch-plan", *options]) == 0
    plan = json.loads(capsys.readouterr().out)
    check = ["patch-verify", *options, "--if-plan", plan["plan_sha256"]]
    file = tmp_path / "candidate.patch"
    args = ["--db", str(db), *check, "--patch", str(file)]
    file.write_bytes(patch())
    assert main(args) == 0 and not db.exists()
    evidence = json.loads(capsys.readouterr().out)["evidence_sha256"]
    file.write_bytes(b'{"passed":true}\n')
    assert main(args) == 1
    assert not json.loads(capsys.readouterr().out)["passed"]
    assert main([*args, "--if-evidence", evidence]) == 2
    assert "stale_patch_evidence" in capsys.readouterr().err
    db = job["queue"].path
    previous = db.read_bytes()
    args = ["--db", str(db), *check, "--task", job["task_id"]]
    assert main(args) == 2 and "patch_job_required" in capsys.readouterr().err
    assert main([*args, "--if-brief", job["brief_sha256"]]) == 0
    assert json.loads(capsys.readouterr().out)["job"]["task_id"] == job["task_id"]
    assert db.read_bytes() == previous
