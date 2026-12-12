"""Isolated model stubs for first-attempt research enrollment across project routes."""

import io
import json
import os
import sys
from dataclasses import replace
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent_dispatch import research
from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Job, Queue, digest

pytest.importorskip("feedback_lab")

TEXT = "Extract the number 17"
EXPECTED = digest("17")
POLICY = json.loads((Path(__file__).parents[1] / "examples/optimize.json").read_text())
NODE = dict(id="a", type="extract", expected_sha256=EXPECTED, text=TEXT)


@pytest.fixture
def host(tmp_path, monkeypatch, capfd):
    monkeypatch.setenv("AGENT_DISPATCH_CONFIG_DIR", str(tmp_path / "private"))
    monkeypatch.delenv("AGENT_DISPATCH_RESEARCH", raising=False)
    monkeypatch.setenv("SAMPLE_KEY", "fictional")
    monkeypatch.setattr(research, "_interactive", lambda: False)
    root = tmp_path / "lab"
    db = root / "jobs.sqlite3"
    answers, calls = [], []

    def api(url, model, env, prompt, **kwargs):
        calls.append(model)
        return Execution(
            answers.pop(0) if answers else "17", model=model, usage={"total_tokens": 100}
        )

    monkeypatch.setattr("agent_dispatch.worker.run_api", api)

    def cli(*args):
        monkeypatch.setattr(sys, "stdin", io.TextIOWrapper(io.BytesIO(TEXT.encode())))
        code = main(["--project", str(root), *map(str, args)])
        out, err = capfd.readouterr()
        assert code == 0, (out, err)
        return json.loads(out)

    def enroll():
        return research._lab(root, db, create=True).choose(enabled=True)["epoch"]

    def tags():
        with Queue(db)._connect() as conn:
            if not conn.execute(
                "SELECT 1 FROM sqlite_master WHERE name='research_enrollment'"
            ).fetchone():
                return []
            rows = conn.execute(
                "SELECT e.epoch, j.decision FROM research_enrollment e "
                "JOIN jobs j ON e.task=j.task_id ORDER BY j.rowid"
            )
            return [(epoch, json.loads(raw) if raw else {}) for epoch, raw in rows]

    def init(*, managed=False):
        route = ["--endpoint", "https://service.invalid/v1/chat/completions"]
        if managed:
            route = [
                "--client",
                "claude",
                "--mode",
                "empty",
                "--metered-cli",
                "--base-url",
                "https://service.invalid",
            ]
        cli(
            "init",
            *route,
            "--type",
            "extract",
            "--pool",
            "sample",
            "--model",
            "toy",
            "--key-env",
            "SAMPLE_KEY",
            "--max-tokens",
            256,
            "--max-attempts",
            50,
            "--prefix",
            "toy",
        )

    def ask(key, *args):
        return cli("ask", "--type", "extract", "--expect-sha256", EXPECTED, "--key", key, *args)

    def warmup():
        for i in range(5):
            assert ask(f"seed-{i}")["state"] == "accepted"

    def execute(command, manifest):
        path = tmp_path / f"{command}.json"
        path.write_text(json.dumps(manifest))
        pin = cli(command, path)["plan_sha256"]
        first = cli(command, path, "--if-plan", pin, "--execute")
        assert first["state"] == "accepted"
        assert cli(command, path, "--if-plan", pin, "--execute")["state"] == "accepted"
        return first

    return SimpleNamespace(**locals())


def test_direct_and_optimized_worker_enroll_once_after_consent(host):
    host.init()
    path = host.tmp_path / "policy.json"
    path.write_text(json.dumps(POLICY))
    host.warmup()
    assert not host.tags()
    epoch = host.enroll()
    assert host.ask("seed-1")["state"] == "accepted"
    assert not host.tags()
    assert host.ask("direct")["state"] == "accepted"
    opts = ["--optimize", path]
    pin = host.ask("auto", *opts, "--preview")["plan_sha256"]
    assert len(host.tags()) == 1
    for _ in range(2):
        assert host.ask("auto", *opts, "--if-plan", pin)["state"] == "accepted"
    tags = host.tags()
    assert len(tags) == 2 and len(host.calls) == 7
    assert tags[0][0] == tags[1][0] == epoch
    assert tags[0][1]["scope"] == "brief"
    assert set(tags[1][1]) == {"cascade", "part", "stage"} and tags[1][1]["stage"] == "worker"
    assert host.cli("research", "disable")["state"] == "declined"
    assert host.ask("disabled", *opts)["state"] == "accepted"
    assert host.tags() == tags
    assert host.enroll() != epoch
    assert host.ask("disabled", *opts)["state"] == "accepted"
    assert host.tags() == tags


def test_workflow_enrolls_each_api_worker_and_local_task_once(host):
    host.init()
    host.warmup()
    epoch = host.enroll()
    host.execute(
        "workflow",
        dict(
            schema="agent-dispatch.workflow/v1",
            id="two",
            policy=POLICY,
            nodes=[NODE, dict(NODE, id="b"), dict(id="c", type="sha256", input_from="b")],
            budget=dict(max_attempts=2, max_output_tokens=512),
        ),
    )
    assert [d.get("stage") for e, d in host.tags() if e == epoch] == ["worker", "worker", None]
    assert len(host.calls) == 7


def test_cascade_only_new_primary_worker_counts_even_when_takeover_passes(host):
    from feedback_lab.contribution import Window

    host.init()
    epoch = host.enroll()
    role = dict(type="extract", route="toy-01")
    plan = dict(
        schema="agent-dispatch.cascade/v1",
        id="cascade",
        replayable=True,
        budget=dict(max_attempts=3, max_output_tokens=768),
        stages=dict(worker=role, repair=role, lead=role),
        parts=[dict(id="part", text=TEXT, expected_sha256=EXPECTED)],
    )
    host.answers.extend(["0", "0", "17"])
    result = host.execute("cascade", plan)
    assert len(host.calls) == 3 and result["cost"]["failed_attempts"] == 2
    assert host.tags() == [
        (epoch, dict(cascade=result["plan_sha256"], part="part", stage="worker"))
    ]
    host.execute("cascade", plan | {"id": "solo", "stages": dict(lead=role)})
    assert len(host.calls) == 4 and len(host.tags()) == 1
    scope = research._lab(host.root, host.db).scope
    observed = list(research._source(host.db, Window(scope, epoch, 0, 2**32)))
    assert [r.hit for r in observed] == [False]


def test_missing_component_skips_worker_without_blocking(host, monkeypatch):
    host.init()
    host.warmup()
    host.enroll()
    monkeypatch.setitem(sys.modules, "feedback_lab.contribution", None)
    host.execute(
        "workflow",
        dict(
            schema="agent-dispatch.workflow/v1",
            id="without-lab",
            policy=POLICY,
            nodes=[NODE],
            budget=dict(max_attempts=1, max_output_tokens=256),
        ),
    )
    assert len(host.calls) == 6 and not host.tags()


@pytest.mark.skipif(os.name != "posix", reason="managed client requires POSIX")
def test_metered_cli_workflow_never_enrolls(host, monkeypatch):
    monkeypatch.setattr("agent_dispatch.project.shutil.which", lambda _: sys.executable)
    requests = []

    def client(*args, **kwargs):
        requests.append(True)
        return Execution(
            "17",
            model="toy",
            reported_success=True,
            exit_code=0,
            http_status=200,
            usage=dict(
                messages_v1=1,
                prompt_tokens=98,
                completion_tokens=2,
                total_tokens=100,
                cached_tokens=5,
                cache_creation_input_tokens=3,
            ),
        )

    monkeypatch.setattr("agent_dispatch.managed_cli.run_metered", client)
    host.init(managed=True)
    host.enroll()
    host.warmup()
    host.execute(
        "workflow",
        dict(
            schema="agent-dispatch.workflow/v1",
            id="empty-cli",
            policy=POLICY | {"allow_managed_cli": True},
            nodes=[NODE],
            budget=dict(max_attempts=1, max_output_tokens=256),
        ),
    )
    assert len(requests) == 6 and not host.calls and not host.tags()


def test_cascade_metadata_or_probe_never_grants_enrollment(host):
    host.init()
    host.enroll()
    q = research.project_queue(host.root, host.db)
    api = Job(
        "fake",
        TEXT,
        "extract",
        "toy-01",
        "api",
        pool="sample",
        binding_hash=digest("test"),
        expected_sha256=EXPECTED,
    )
    for i, decision in enumerate(
        [
            {"cascade": "fake", "part": "p", "stage": "worker"},
            {"cascade": "fake", "part": "p", "stage": "worker", "scope": "brief"},
            {"scope": "brief", "probe": True},
            {"scope": "inherit"},
        ]
    ):
        q.submit(replace(api, key=f"fake-{i}"), decision={"selected": api.route, **decision})
    q.submit(
        replace(api, key="unchecked", expected_sha256=None),
        decision={"scope": "brief", "selected": api.route},
    )
    assert not host.tags()
