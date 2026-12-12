"""A result read cannot register jobs, replay attempts or return unchecked text."""

import json
import shutil
from pathlib import Path
from unittest.mock import patch

import pytest

from agent_dispatch.batch import SCHEMA
from agent_dispatch.batch_results import MAX_BYTES
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.private_files import encode_json
from agent_dispatch.project import load_project
from agent_dispatch.project_bridge import pinned_batch
from agent_dispatch.queue import Queue, digest

MANIFEST = Path("graph.json")
DB = Path("project/jobs.sqlite3")


def node(name, text, **kwargs):
    return {"id": name, "type": "unique-lines", "text": text, **kwargs}


def graph(*tasks):
    MANIFEST.write_bytes(encode_json(dict(id="sample", schema=SCHEMA, tasks=tasks)))


@pytest.fixture
def cli(tmp_path, capfdbinary, monkeypatch):
    monkeypatch.chdir(tmp_path)

    def call(*args, code=0):
        status = main(["--project", "project", *map(str, args)])
        out, err = capfdbinary.readouterr()
        assert status == code, (out, err)
        if status == 2:
            assert not out
            return json.loads(err)["error"]
        if "batch-results" in args:
            assert out == encode_json(json.loads(out)) + b"\n"
            assert len(out) <= (
                args[args.index("--max-bytes") + 1] if "--max-bytes" in args else 16384
            )
        return json.loads(out)

    call("init")
    return call


def run(cli, *tasks, code=0):
    graph(*tasks)
    approved = cli("batch", MANIFEST)["plan_sha256"]
    cli("batch", MANIFEST, "--if-plan", approved, "--execute", "--wait", 0, code=code)
    return ("batch-results", MANIFEST, "--if-plan", approved)


def test_no_preview_no_registration_no_creation_or_migration(cli):
    graph(node("a", "sample"))
    approved = cli("batch", MANIFEST)["plan_sha256"]
    args = ("batch-results", MANIFEST, "--if-plan", approved)
    assert cli("--db", "none.sqlite3", *args, code=2) == "storage_unavailable"
    assert not Path("none.sqlite3").exists()
    before = DB.read_bytes()
    assert cli(*args, code=2) == "batch_not_registered"
    assert DB.read_bytes() == before
    assert cli("list")["tasks"] == []


def test_filtered_results_are_read_only_and_in_manifest_order(cli):
    args = run(cli, node("aaa", "red\nblue\nred"), node("bbb", "hidden"), node("ccc", "✓"))
    original = DB.read_bytes()
    result = cli(*args, "--node", "ccc", "--node", "aaa")
    assert result == {
        "schema": "agent-dispatch.batch-results/v1",
        "id": "sample",
        "plan_sha256": args[-1],
        "next_after": None,
        "results": [
            dict(id=name, state="accepted", sha256=digest(value), untrusted_artifact=value)
            for name, value in (("aaa", "red\nblue"), ("ccc", "✓"))
        ],
    }
    assert DB.read_bytes() == original
    assert cli(*args, "--node", "other", code=2) == "invalid_result_nodes"
    assert cli(*args, "--node", "aaa", "--node", "aaa", code=2) == "invalid_result_nodes"
    assert cli(*args, "--node", "aaa", "--after", "bbb", code=2) == "invalid_result_cursor"
    assert cli(*args[:-1], "f" * 64, code=2) == "stale_batch_plan"
    assert cli(*args, "--max-bytes", 1023, code=2) == "invalid_result_budget"
    assert cli(*args, "--max-bytes", MAX_BYTES + 1, code=2) == "invalid_result_budget"
    assert cli(*args) == cli(*args)


def test_exact_budget_counts_utf8_escapes_and_framing(cli):
    payload = '颜色"\\' * 200
    args = run(cli, node("a", payload))
    page = cli(*args)
    exact = len(encode_json(page)) + 1
    assert page["results"][0]["untrusted_artifact"] == payload
    assert cli(*args, "--max-bytes", exact) == page
    omitted = cli(*args, "--max-bytes", exact - 1, code=1)["results"][0]
    assert omitted == dict(id="a", state="accepted", sha256=digest(payload), omitted="too_large")


def test_whole_item_paging_and_oversized_node_do_not_hide_following_nodes(cli):
    args = run(
        cli,
        node("one", "a" * 500),
        node("two", "b" * 500),
        node("big", "!" * 4200),
        node("tail", "end"),
    )
    opts = (*args, "--max-bytes", 1024)
    first = cli(*opts, code=1)
    assert first["next_after"] == "one"
    assert first["results"][0]["untrusted_artifact"] == "a" * 500
    second = cli(*opts, "--after", first["next_after"], code=1)
    assert second["next_after"] == "two"
    assert second["results"][0]["untrusted_artifact"] == "b" * 500
    third = cli(*opts, "--after", second["next_after"], code=1)
    assert third["next_after"] is None
    assert third["results"][0]["omitted"] == "too_large"
    assert third["results"][1]["untrusted_artifact"] == "end"
    assert cli(*args, "--node", "big")["results"][0]["untrusted_artifact"] == "!" * 4200


def test_review_and_blocked_nodes_return_status_only_until_verified(cli, monkeypatch):
    monkeypatch.setenv("DEMO_TOKEN", "offline")
    cli(
        "init",
        "--add",
        "--provider",
        "deepseek",
        "--model",
        "toy",
        "--key-env",
        "DEMO_TOKEN",
        "--type",
        "draft",
        "--pool",
        "sample",
    )
    with patch(
        "agent_dispatch.worker.run_api", return_value=Execution("untrusted", model="toy")
    ) as api:
        args = run(
            cli,
            node("review", "private brief", type="draft"),
            node("blocked", "later", after=["review"]),
            node("ok", "done"),
            code=1,
        )
        review, blocked, ok = cli(*args, code=1)["results"]
        assert review == dict(id="review", state="review", omitted="not_accepted")
        assert blocked == dict(id="blocked", state="pending", omitted="not_accepted")
        assert ok["untrusted_artifact"] == "done"
        entry = cli("batch-status", "sample")["tasks"][0]
        cli("review", entry["task_id"], "--accept", digest("untrusted"))
        value = cli(*args, "--node", "review")["results"][0]
        assert value["untrusted_artifact"] == "untrusted"
        assert api.call_count == 1
        assert cli("batch-status", "sample")["attempts"] == 2


@pytest.mark.parametrize(
    "damage",
    [
        "UPDATE jobs SET artifact='changed'",
        "UPDATE jobs SET artifact='changed',artifact_sha256='" + digest("changed") + "'",
        "UPDATE attempts SET observation='{}'",
        "UPDATE attempts SET state='review'",
        "UPDATE attempts SET reason='independent_review_required'",
        "DELETE FROM attempts",
    ],
)
def test_bad_evidence_aborts_page_and_legacy_single_read(cli, damage):
    args = run(cli, node("a", "one"))
    queue = Queue(DB)
    fixed = pinned_batch(
        load_project(Path("project")), queue, ("unique-lines",), MANIFEST, args[-1]
    )
    with queue._connect(write=True) as db:
        db.execute(damage)
    assert cli(*args, code=2) == "invalid_result_digest"
    with pytest.raises(ValueError, match="invalid_result_digest"):
        fixed.read_planned_result("a")


def test_project_and_manifest_bound_for_cli_and_mcp(cli):
    args = run(cli, node("a", "one"))
    fixed = pinned_batch(
        load_project(Path("project")), Queue(DB), ("unique-lines",), MANIFEST, args[-1]
    )
    assert fixed.read_planned_results() == cli(*args)
    assert fixed.read_planned_result("a") == dict(
        id="a", sha256=digest("one"), untrusted_artifact="one"
    )
    with pytest.raises(ValueError, match="invalid_result_nodes"):
        fixed.read_planned_results([])
    with pytest.raises(ValueError, match="invalid_result_budget"):
        fixed.read_planned_results(max_bytes=True)
    with pytest.raises(ValueError, match="no_accepted_result"):
        fixed.read_planned_result("b")
    shutil.copytree("project", "other")
    assert cli("--project", "other", *args, code=2) == "batch_conflict"
    graph(node("a", "different"))
    assert cli(*args, code=2) == "batch_conflict"
    with pytest.raises(ValueError, match="batch_conflict"):
        fixed.read_planned_results()


def test_even_filtered_reads_recheck_registration_of_all_nodes(cli):
    args = run(cli, node("a", "one"), node("b", "two"))
    with Queue(DB)._connect(write=True) as db:
        db.execute("UPDATE batch_nodes SET deps='[\"a\"]' WHERE name='b'")
    assert cli(*args, "--node", "a", code=2) == "stale_batch_plan"
