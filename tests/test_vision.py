"""Synthetic images on disk and a private HTTP loopback. No real photos or accounts."""

import base64
import json
import os
import struct
import threading
import zlib
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from agent_dispatch.comparison import compare
from agent_dispatch.execution import Execution
from agent_dispatch.queue import Queue
from agent_dispatch.receipt import receipt
from agent_dispatch.registry import load_registry, register
from agent_dispatch.routing import plan
from agent_dispatch.selection import Selection
from agent_dispatch.vision import read_vision
from agent_dispatch.worker import parse_binding, prepare_text, run_job

KEY = "SYNTHETIC_VISION_KEY"
CAP = "vision"
POOL = "sample"
ROUTE = {
    "id": "eye",
    "kind": "api",
    "capabilities": [CAP, "summarize"],
    "priority": 1,
    "pool": POOL,
    "enabled": True,
}
PROFILE = {"version": 1, "routes": [{**ROUTE, "kind": "cli", "id": "first", "priority": 0}, ROUTE]}
QUESTION = "Which color is shown?"
REGION = "top-left"
CONFIG = {
    "kind": "api",
    "version": 1,
    "key_env": KEY,
    "route": "eye",
    "model": "sample-model",
    "pool": POOL,
    "max_parallel": 1,
    "max_attempts": 20,
    "max_tokens": 256,
    "timeout": 3,
    "endpoint": "https://example.invalid/v1/chat/completions",
}
POSIX = pytest.mark.skipif(os.name != "posix", reason="POSIX workspace files")


def png(rgb, width=1):
    def block(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    return (
        b"\x89PNG\r\n\x1a\n"
        + block(b"IHDR", struct.pack(">IIBBBBB", width, 1, 8, 2, 0, 0, 0))
        + block(b"IDAT", zlib.compress(b"\0" + rgb))
        + block(b"IEND", b"")
    )


RED = png(b"\xff\x00\x00")
BLUE = png(b"\x00\x00\xff")


def job(tmp_path, vision, **options):
    return prepare_text(
        **{
            "text": QUESTION,
            "key": "intent",
            "profile": PROFILE,
            "pool": POOL,
            "binding": parse_binding(CONFIG, tmp_path),
            "capability": CAP,
            "vision": vision,
            **options,
        }
    )


@POSIX
def test_fixed_snapshot_identity_and_independent_review(tmp_path):
    p = tmp_path / "file.png"
    p.write_bytes(RED)
    red = read_vision(tmp_path, "file.png", REGION)
    focused = read_vision(tmp_path, "file.png", "another")
    p.write_bytes(BLUE)
    blue = read_vision(tmp_path, "file.png", REGION)
    q = Queue(tmp_path / "db")
    task = q.submit(job(tmp_path, red))
    q2 = Queue(q.path)
    assert q2.submit(job(tmp_path, red)) == task
    for edited in (job(tmp_path, blue), job(tmp_path, focused), job(tmp_path, red, text="changed")):
        with pytest.raises(ValueError, match="key_conflict"):
            q.submit(edited)
        other = q.submit(replace(edited, key="new-" + str(len(q.recent()))))
        assert (
            q.inspect(other)["vision"]["request_sha256"]
            != q.inspect(task)["vision"]["request_sha256"]
        )
        with pytest.raises(ValueError, match="comparison_mismatch"):
            compare(q, task, other)

    cfg = parse_binding(CONFIG, tmp_path)
    delivery = json.dumps(
        {"answer": "red", "regions": [{"region": "one", "evidence": "red"}], "uncertain": []}
    )
    q.finish(q.claim(task, cfg.limits, timeout=1), Execution(delivery), 5)
    snapshot = q.inspect(task)
    assert snapshot["state"] == "review" and snapshot["vision"]["bytes"] == len(RED)
    handoff = receipt(snapshot)
    assert handoff["vision"] == snapshot["vision"] and handoff["next_action"] == "review"
    assert handoff["evidence"][0]["verification"]["region_count"] == 1
    raw = json.dumps(snapshot)
    for private in (base64.b64encode(RED).decode(), QUESTION, REGION, str(p), delivery, "file.png"):
        assert private not in raw and private not in json.dumps(handoff)
    assert q.inspect(task, show_artifact=True)["artifact"] == delivery
    q.review(task, snapshot["artifact_sha256"], accept=True)
    assert q.inspect(task)["state"] == "accepted"


@pytest.fixture
def lab(tmp_path, monkeypatch):
    store = SimpleNamespace(calls=[], answers={})
    monkeypatch.setenv(KEY, "fake-vision-token")

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            store.calls.append(payload)
            messages = payload["messages"]
            if len(messages) != 2 or not isinstance(messages[1]["content"], list):
                self.send_error(400)
                return
            parts = messages[1]["content"]
            raw = base64.b64decode(parts[1]["image_url"]["url"].split(",", 1)[1], validate=True)
            focus = json.loads(parts[0]["text"])
            answer = store.answers.get((raw, focus["question"], focus["region"]), "not_matched")
            artifact = json.dumps(
                {
                    "answer": answer,
                    "regions": [{"region": "center", "evidence": answer}],
                    "uncertain": [],
                }
            )
            if payload["stream"]:
                records = [
                    {"choices": [{"delta": {"content": artifact}, "finish_reason": "stop"}]},
                    {"choices": [], "usage": {"total_tokens": 12}},
                ]
                body = (
                    "".join(f"data: {json.dumps(record)}\n\n" for record in records)
                    + "data: [DONE]\n\n"
                ).encode()
                mime = "text/event-stream"
            else:
                body = json.dumps(
                    {
                        "choices": [{"message": {"content": artifact}, "finish_reason": "stop"}],
                        "usage": {"total_tokens": 12},
                    }
                ).encode()
                mime = "application/json"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        store.config = {
            **CONFIG,
            "endpoint": f"http://127.0.0.1:{server.server_port}/v1/chat/completions",
            "max_parallel": 4,
        }
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield store
        finally:
            server.shutdown()
            thread.join(timeout=2)


@POSIX
@pytest.mark.parametrize("stream", [False, True])
def test_two_images_and_two_questions_reopened_from_queue_remain_distinct(lab, tmp_path, stream):
    from concurrent.futures import ThreadPoolExecutor

    cases = [
        (RED, QUESTION, REGION, "red"),
        (BLUE, QUESTION, REGION, "blue"),
        (RED, "How many pixels?", REGION, "one"),
        (RED, QUESTION, "bottom", "another-focus"),
    ]
    if stream:
        lab.config["supervision"] = {"progress_timeout": 2, "reasoning_limit": 1024}
    registry = tmp_path / "registry.json"
    profile = tmp_path / "profile.json"
    binding = tmp_path / "binding.json"
    profile.write_text(json.dumps(PROFILE))
    binding.write_text(json.dumps(lab.config))
    register(profile, [binding], registry)
    policy = Selection(load_registry(registry), POOL, CAP)
    q = Queue(tmp_path / "db")
    tasks = []
    path = tmp_path / "shot.png"
    for i, (raw, question, region, answer) in enumerate(cases):
        path.write_bytes(raw)
        lab.answers[raw, question, region] = answer
        vision = read_vision(tmp_path, path.name, region)
        if i:
            with pytest.raises(ValueError, match="key_conflict"):
                policy.submit(q, key="case0", text=question, vision=vision)
        t = policy.submit(q, key=f"case{i}", text=question, vision=vision)
        tasks.append(t)
        assert policy.submit(q, key=f"case{i}", text=question, vision=vision) == t
    path.unlink()
    assert not lab.calls

    def execute(t):
        reopened = Queue(q.path)
        run_job(reopened, t, policy.binding_for(reopened.get_job(t)))
        return reopened.inspect(t, show_artifact=True)

    with ThreadPoolExecutor(max_workers=len(tasks)) as workers:
        results = list(workers.map(execute, tasks))
    assert len(lab.calls) == len(cases)
    assert len({r["vision"]["request_sha256"] for r in results}) == len(cases)
    for record, (_, _, _, answer) in zip(results, cases, strict=True):
        assert record["state"] == "review"
        assert json.loads(record["artifact"])["answer"] == answer
        assert receipt(record)["total_tokens"] == 12
    for call in lab.calls:
        assert call["stream"] is stream
        system, user = call["messages"]
        assert system["role"] == "system" and "uncertain" in system["content"]
        assert user["role"] == "user"
        assert user["content"][1]["image_url"]["url"].startswith("data:image/png;base64,")
        assert "shot.png" not in repr(call)


def test_vision_routes_must_be_explicit_api_bindings():
    preview = plan(PROFILE, CAP, pool=POOL)
    assert preview["selected"] == "eye" and preview["excluded"] == [
        {"id": "first", "reason": "vision_requires_api"}
    ]
    assert not plan(PROFILE, CAP, pool=POOL, route_id="first")["selected"]
    assert not plan(PROFILE, CAP, local_only=True)["selected"]
    assert not plan(PROFILE, CAP, pool="other")["selected"]
    assert not plan(
        {"version": 1, "routes": [{**ROUTE, "capabilities": ["text"]}]}, CAP, pool=POOL
    )["selected"]


def test_absent_or_incomplete_options_do_not_read_user_files(tmp_path):
    assert read_vision(None, None) is None
    with pytest.raises(ValueError, match="workspace_required"):
        read_vision(None, "shot")
    with pytest.raises(ValueError, match="vision_image_required"):
        read_vision(tmp_path, None, REGION)
    with pytest.raises(ValueError, match="vision_image_required"):
        job(tmp_path, None)


@pytest.mark.parametrize(
    "name", ["data:text/plain;hello", "file:/file", "https://example.invalid/shot", 42]
)
def test_urls_and_other_external_inputs_never_read(tmp_path, name):
    with pytest.raises(ValueError, match="invalid_image_path"):
        read_vision(tmp_path, name)


@POSIX
def test_filesystem_boundaries(tmp_path):
    from agent_dispatch.vision import MAX_IMAGE_BYTES

    work = tmp_path / "work"
    work.mkdir()
    image = tmp_path / "sensitive.png"
    image.write_bytes(RED)
    (work / "link.png").symlink_to(image)
    (work / "hard.png").hardlink_to(image)
    (work / "dir").symlink_to(tmp_path, target_is_directory=True)
    os.mkfifo(work / "pipe")
    for name in ["link.png", "hard.png", "dir/sensitive.png", "pipe", "missing.png"]:
        with pytest.raises(ValueError, match="image_unavailable"):
            read_vision(work, name)
    for name in ["../sensitive.png", str(image), "C:/sensitive.png", ""]:
        with pytest.raises(ValueError, match="invalid_image_path"):
            read_vision(work, name)
    with (work / "oversized").open("wb") as f:
        f.truncate(MAX_IMAGE_BYTES + 1)
    with pytest.raises(ValueError, match="image_too_large"):
        read_vision(work, "oversized")


@POSIX
@pytest.mark.parametrize("region", [" " * 8, "", "x" * 257, "\x00", "\u200b", True])
def test_invalid_region(tmp_path, region):
    (tmp_path / "img").write_bytes(BLUE)
    with pytest.raises(ValueError, match="invalid_vision_region"):
        read_vision(tmp_path, "img", region)


# Minimal 1x1 grayscale JPEG. No filesystem or camera metadata.
JPEG = (
    b"\xff\xd8\xff\xdb\x00\x43\x00"
    + b"\x01" * 64
    + b"\xff\xc0\x00\x0b\x08\x00\x01\x00\x01\x01\x01\x11\x00"
    + b"\xff\xc4\x00\x26\x00\x01"
    + bytes(16)
    + b"\x10\x01"
    + bytes(16)
    + b"\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00\x3f\xff\xd9"
)


@POSIX
def test_jpeg_and_region_fingerprint(tmp_path):
    from agent_dispatch.vision import messages, request_summary, summary

    (tmp_path / "shot").write_bytes(JPEG)
    vision = read_vision(tmp_path, "shot", "右上角")
    metadata = summary(vision)
    assert metadata["mime"] == "image/jpeg" and metadata["width"] == metadata["height"] == 1
    assert "右上角" not in repr(metadata)
    image = messages(vision, "question")[-1]["content"][1]
    assert image["image_url"]["url"] == "data:image/jpeg;base64," + base64.b64encode(JPEG).decode()
    assert (
        len(
            {
                request_summary(vision, QUESTION, b, m)["request_sha256"]
                for b, m in (("a", "model"), ("a", "changed"), ("b", "model"))
            }
        )
        == 3
    )


@POSIX
@pytest.mark.parametrize(
    "raw",
    [
        b"",
        b"not an image",
        RED[:-1],
        RED + b"trailing",
        RED[:17] + b"X" + RED[18:],
        RED[:8] + RED[-12:],
        RED[:33] + RED[8:],
        RED[:33] + RED[-12:],
        png(b"abc", width=8193),
        JPEG[:-1],
        JPEG[:3] + b"\xff\xdb\x00\x00\xff\xd9",
        JPEG[:71] + b"\xff\xc0\x00\x02\xff\xd9",
        JPEG[:71] + b"\xff\xda\x00\x02\xff\xd9",
    ],
)
def test_invalid_or_excessive_frames_rejected_before_dispatch(tmp_path, raw):
    (tmp_path / "img").write_bytes(raw)
    with pytest.raises(ValueError, match="invalid_image"):
        read_vision(tmp_path, "img")


@POSIX
def test_no_automatic_acceptance_or_replay_and_no_text_only_route(tmp_path):
    (tmp_path / "shot").write_bytes(RED)
    v = read_vision(tmp_path, "shot")
    original = job(tmp_path, v)
    for changes in (
        {"retry_on_reject": True},
        {"expected_sha256": "a" * 64},
        {"acceptance": "{}"},
        {"kind": "cli"},
        {"kind": "local"},
        {"capability": "summarize"},
    ):
        with pytest.raises(ValueError, match="invalid_vision_policy"):
            replace(original, **changes)
    with pytest.raises(ValueError, match="no_eligible_route"):
        job(tmp_path, v, route_id="first")
    with pytest.raises(ValueError, match="invalid_vision_policy"):
        job(tmp_path, v, route_id="eye", capability="summarize")


@POSIX
def test_snapshot_tampering_cannot_send_payload_or_fetch_remote_urls(lab, tmp_path):
    from agent_dispatch.http_api import run_api

    (tmp_path / "shot").write_bytes(RED)
    spec = json.loads(read_vision(tmp_path, "shot"))
    for broken in (
        "[]",
        "{",
        42,
        *(
            json.dumps({**spec, k: v})
            for k, v in (
                ("data", "https://example.invalid/arbitrary"),
                ("width", 44),
                ("template", "future"),
                ("image_sha256", "f" * 64),
                ("data", base64.b64encode(BLUE).decode()),
            )
        ),
    ):
        with pytest.raises(ValueError, match="invalid_vision_snapshot"):
            job(tmp_path, broken)
        assert (
            run_api(
                lab.config["endpoint"],
                "model",
                KEY,
                QUESTION,
                timeout=3,
                max_tokens=7,
                cancelled=lambda: False,
                vision=broken,
            ).error
            == "invalid_config"
        )
    assert not lab.calls


@pytest.mark.parametrize(
    "artifact",
    [
        "unstructured",
        "{}",
        "x" * 65537,
        '{"answer":"ok","regions":[],"uncertain":[]}',
        '{"answer":"ok","regions":[null],"uncertain":[]}',
        '{"answer":"ok","regions":[{"region":"here","evidence":true}],"uncertain":[]}',
        '{"answer":"ok","regions":[{"region":"here","evidence":"yes","command":"run"}],"uncertain":[]}',
        '{"answer":"ok","answer":"ok","regions":[],"uncertain":["unknown"]}',
        '{"answer":"ok","regions":[],"uncertain":["unclear"],"execute":true}',
        json.dumps({"answer": "\u200b", "regions": [], "uncertain": ["unknown"]}),
        json.dumps({"answer": "answer", "regions": [], "uncertain": ["\ud800"]}),
        json.dumps({"answer": "answer", "regions": [], "uncertain": ["a"] * 33}),
    ],
)
def test_invalid_visual_evidence_cannot_claim_success(artifact):
    from agent_dispatch.vision import verify

    assert verify(artifact) == {"schema": "agent-dispatch.vision/v1", "passed": False}


def test_vision_accepts_single_markdown_json_fence_and_rejects_surrounding_prose(tmp_path):
    from agent_dispatch.vision import verify

    payload = json.dumps(
        {
            "answer": "Red",
            "regions": [{"region": "entire image", "evidence": "solid red"}],
            "uncertain": [],
        }
    )
    fenced = f"```json\n{payload}\n```"
    assert verify(fenced) == {
        "schema": "agent-dispatch.vision/v1",
        "passed": True,
        "region_count": 1,
        "uncertain_count": 0,
    }
    # Prose around a code fence is still strictly rejected.
    assert verify(f"Here is the answer:\n{fenced}") == {
        "schema": "agent-dispatch.vision/v1",
        "passed": False,
    }

    (tmp_path / "shot").write_bytes(RED)
    v = read_vision(tmp_path, "shot")
    q = Queue(tmp_path / "db")
    limits = parse_binding(CONFIG, tmp_path).limits
    t = q.submit(job(tmp_path, v, key="fenced-ok"))
    q.finish(q.claim(t, limits, timeout=2), Execution(fenced), 5)
    r = q.inspect(t, show_artifact=True)
    assert r["state"] == "review"
    assert json.loads(r["artifact"])["answer"] == "Red"
    from agent_dispatch.queue import digest

    with q._connect() as db:
        observation = json.loads(
            db.execute("SELECT observation FROM attempts WHERE task_id=?", (t,)).fetchone()[0]
        )
        row = db.execute(
            "SELECT artifact,artifact_sha256 FROM jobs WHERE task_id=?", (t,)
        ).fetchone()
    assert observation["artifact_sha256"] == row["artifact_sha256"] == digest(row["artifact"])


@POSIX
def test_uncertainty_is_reviewable_and_unstructured_delivery_fails(tmp_path):
    (tmp_path / "shot").write_bytes(RED)
    v = read_vision(tmp_path, "shot")
    q = Queue(tmp_path / "db")
    limits = parse_binding(CONFIG, tmp_path).limits
    for text, expected in [
        ("untrusted", "failed"),
        (json.dumps({"answer": "unknown", "regions": [], "uncertain": ["illegible"]}), "review"),
    ]:
        t = q.submit(job(tmp_path, v, key=expected))
        assert not q.finish(q.claim(t, limits, timeout=2), Execution(text), 5)
        r = q.inspect(t, show_artifact=True)
        assert r["state"] == expected
        if expected == "review":
            assert receipt(r)["evidence"][0]["verification"]["uncertain_count"] == 1
        else:
            assert receipt(r)["reason"] == "invalid_vision_evidence" and r["artifact"] is None
            assert "untrusted" not in repr(r)


@POSIX
@pytest.mark.parametrize("registry", [False, True])
def test_mcp_cannot_swap_operator_image_even_when_route_is_the_same(lab, tmp_path, registry):
    import asyncio

    from agent_dispatch.bridge import DispatchTools

    q = Queue(tmp_path / "db")
    if registry:
        p = tmp_path / "reg"
        f = tmp_path / "profile"
        f.write_text(json.dumps(PROFILE))
        b = tmp_path / "binding"
        b.write_text(json.dumps(lab.config))
        register(f, [b], p)
        opts = {"selection": Selection(load_registry(p), POOL, CAP)}
        binding = None
    else:
        binding = parse_binding(lab.config, tmp_path)
        opts = {}

    def host(rgb):
        (tmp_path / "file").write_bytes(rgb)
        return DispatchTools(q, PROFILE, CAP, binding, vision=read_vision(tmp_path, "file"), **opts)

    authorized = host(RED)
    tid = authorized.submit_task("a", QUESTION)["task_id"]
    img = authorized.dispatch_info()["vision"]
    assert "data" not in img and authorized.dispatch_info()["requires_review"]
    other = host(BLUE)
    with pytest.raises(ValueError, match="unknown_task"):
        other.inspect_task(tid, True)
    with pytest.raises(ValueError, match="unknown_task"):
        asyncio.run(other.run_task(tid))
    assert not lab.calls
    lab.answers[(RED, QUESTION, None)] = "red"
    assert asyncio.run(authorized.run_task(tid))["next_action"] == "review"
    assert json.loads(authorized.inspect_task(tid, True)["untrusted_artifact"])["answer"] == "red"


@POSIX
def test_real_cli_submit_with_explicit_image_and_resume_after_files_disappear(tmp_path, lab):
    import subprocess
    import sys

    def cli(*args, code=0):
        proc = subprocess.run(
            [sys.executable, "-m", "agent_dispatch", "--db", "queue.db", *args],
            cwd=tmp_path,
            capture_output=True,
            timeout=20,
        )
        assert proc.returncode == code, proc.stderr
        return json.loads(proc.stderr if code == 2 else proc.stdout)

    (tmp_path / "shot.png").write_bytes(BLUE)
    (tmp_path / "question.txt").write_text(QUESTION)
    (tmp_path / "binding.json").write_text(json.dumps(lab.config))
    (tmp_path / "profile.json").write_text(json.dumps(PROFILE))
    lab.answers[(BLUE, QUESTION, REGION)] = "blue"
    submit = (
        "submit",
        "--key",
        "one",
        "--workspace",
        ".",
        "--brief",
        "question.txt",
        "--binding",
        "binding.json",
        "--profile",
        "profile.json",
        "--pool",
        POOL,
    )
    image = ("--image", "shot.png", "--region", REGION)
    assert cli(*submit, "--capability", "vision", code=2)["error"] == "vision_image_required"
    assert (
        cli(*submit, "--capability", "summarize", "--route", "eye", *image, code=2)["error"]
        == "invalid_vision_policy"
    )
    record = cli(*submit, "--capability", "vision", *image)
    assert record["state"] == "pending" and not lab.calls
    task = record["task_id"]
    (tmp_path / "shot.png").unlink()
    (tmp_path / "question.txt").unlink()
    result = cli("run", task, "--binding", "binding.json", code=1)
    assert result["state"] == "review" and result["vision"] == record["vision"]
    assert len(lab.calls) == 1
    for private in (REGION, QUESTION, "blue", "shot.png", base64.b64encode(BLUE).decode()):
        assert private not in json.dumps(result)
    artifact = cli("inspect", task, "--show-artifact")["artifact"]
    assert json.loads(artifact)["answer"] == "blue"
    assert cli("review", task, "--accept", result["artifact_sha256"])["state"] == "accepted"
