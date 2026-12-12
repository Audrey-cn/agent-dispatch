"""Race two synthetic credentials for one SQLite slot. Never call an executor."""

import io
import json
import multiprocessing
import os
from concurrent.futures import ProcessPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from agent_dispatch.cli import main
from agent_dispatch.execution import Execution
from agent_dispatch.project import load_project
from agent_dispatch.queue import Queue, digest

ROUTES = ("alpha", "beta")
ROUNDS = 16


def require(condition):
    if not condition:
        raise RuntimeError("guarded_pool_invariant")


def worker_start(barrier):
    global gate
    gate = barrier


def compete(db, task, binding, wait=True):
    queue = Queue(db)
    if wait:
        gate.wait(timeout=20)
    try:
        claim = queue.claim(
            task, binding.limits, timeout=30, credential_refs=binding.credential_refs
        )
        return os.getpid(), claim
    except ValueError as error:
        if str(error) not in ("pool_busy", "pool_identity_changed"):
            raise
        return os.getpid(), str(error)


def exercise(root):
    project = root / "project"
    q = Queue(project / "jobs.sqlite3")

    def cli(*args):
        with redirect_stdout(io.StringIO()) as out, redirect_stderr(io.StringIO()):
            require(main(["--project", str(project), *args]) == 0)
        return json.loads(out.getvalue())

    for i, name in enumerate(ROUTES):
        cli(
            "init",
            *(["--add"] if i else []),
            "--provider",
            "deepseek",
            "--prefix",
            name,
            "--model",
            name + "-fixture",
            "--type",
            name,
            "--pool",
            "common",
            "--key-env",
            "FIXTURE_" + name.upper(),
            "--max-parallel",
            "1",
            "--max-attempts",
            str(ROUNDS * 4),
        )

    def bind():
        args = ("pool-guard", "bind", "common", "--account", "demo")
        plan = cli(*args)
        require(plan["distinct_credentials"] == 2 and not plan["provider_account_verified"])
        return cli(*args, "--if-plan", plan["plan_sha256"])

    require(bind()["changed"])
    cfg = load_project(project)
    bindings = [cfg.registry.resolve(name + "-01") for name in ROUTES]

    def submit(n):
        return [
            cfg.policy(name, name + "-01").submit(
                q, key=f"{name}-{n}", text="fixture", expected_sha256=digest("ok")
            )
            for name in ROUTES
        ]

    def status():
        return q.pool_status("common", bindings[0].limits)

    def finish(claim):
        job = q.get_job(claim.task_id)
        model = cfg.registry.resolve(job.route).model
        require(not q.finish(claim, Execution("ok", model=model), 1))
        require(q.inspect(claim.task_id)["state"] == "accepted")

    def hosts():
        context = multiprocessing.get_context("spawn")
        return ProcessPoolExecutor(
            max_workers=2,
            mp_context=context,
            initializer=worker_start,
            initargs=(context.Barrier(2),),
        )

    def race(pool, tasks):
        pending = [pool.submit(compete, q.path, t, b) for t, b in zip(tasks, bindings, strict=True)]
        results = [f.result(timeout=40) for f in pending]
        require(results[0][0] != results[1][0])
        answers = [r[1] for r in results]
        require(answers.count("pool_busy") == 1 and status()["held"] == 1)
        loser = answers.index("pool_busy")
        finish(answers[1 - loser])
        _, second = pool.submit(compete, q.path, tasks[loser], bindings[loser], False).result(
            timeout=40
        )
        require(not isinstance(second, str))
        finish(second)
        require(status()["held"] == 0)

    with hosts() as before:
        for n in range(ROUNDS):
            race(before, submit(n))
        os.environ["FIXTURE_ALPHA"] = "fixture-rotated"
        require(bind()["rotated_credentials"] == 1)
        tasks = submit(ROUNDS)
        # A worker started before rotation still sees the old process environment.
        _, stale = before.submit(compete, q.path, tasks[0], bindings[0], False).result(timeout=40)
        require(stale == "pool_identity_changed" and status()["reserved_total"] == 2 * ROUNDS)
    with hosts() as after:
        race(after, tasks)
        for n in range(ROUNDS + 1, 2 * ROUNDS):
            race(after, submit(n))
    final = status()
    require(final["reserved_total"] == 4 * ROUNDS and final["reason"] == "pool_exhausted")
    return {
        "synthetic": True,
        "rounds": ROUNDS * 2,
        "accepted": ROUNDS * 4,
        "busy_then_resumed": ROUNDS * 2,
        "stale_worker": stale,
        "reserved_total": final["reserved_total"],
        "held": final["held"],
        "provider_account_verified": False,
        "executor_requests": 0,
    }


def run():
    with (
        TemporaryDirectory() as tmp,
        patch.dict(
            os.environ,
            {
                "AGENT_DISPATCH_CONFIG_DIR": str(Path(tmp) / "settings"),
                "AGENT_DISPATCH_RESEARCH": "off",
                "FIXTURE_ALPHA": "fixture-alpha",
                "FIXTURE_BETA": "fixture-beta",
            },
        ),
    ):
        return exercise(Path(tmp))


if __name__ == "__main__":
    print(json.dumps(run(), indent=2))
