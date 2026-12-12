"""The opt-in live smoke test can be checked with all external calls stubbed out."""

import http.client
import json
import os
import runpy
import sys
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

import pytest

from agent_dispatch.execution import Execution

SCRIPT = Path(__file__).resolve().parents[1] / "integrations" / "cli_meter.py"


@pytest.fixture
def meter(monkeypatch):
    f = runpy.run_path(str(SCRIPT))
    monkeypatch.setattr(
        http.client, "HTTPSConnection", lambda *_a, **_k: pytest.fail("external call")
    )
    return SimpleNamespace(**f)


def test_preview_is_completely_local(meter, capsys, monkeypatch):
    monkeypatch.setattr(
        sys, "argv", ["meter", "--model", "MiniMax-Example", "--pool", "test", "--client", "all"]
    )
    meter.main()
    assert json.loads(capsys.readouterr().out)["max_requests"] == 3
    monkeypatch.setenv("MINIMAX_PLAN_KEY", "synthetic-other-key")
    monkeypatch.setattr(sys, "argv", [*sys.argv, "--execute"])
    with pytest.raises(SystemExit, match="missing_plan_key"):
        meter.main()


def test_stream_usage_includes_cache_without_combining_with_input(meter):
    raw = (
        b'data: {"message":{"model":"sample","usage":{"input_tokens":11,"cache_read_input_tokens":3}}}\n'
        b'data: {"usage":{"output_tokens":7}}\n'
        b'data: {"response":{"model":"other","usage":{"output_tokens":9,"total_tokens":true}}}\n'
        b"data: [DONE]\n"
    )
    assert meter.metrics(raw, "sample") == {
        "model_matches": False,
        "usage": {"input_tokens": 11, "cache_read_input_tokens": 3, "output_tokens": 9},
    }
    assert meter.metrics(b"{}", "sample") == {"model_matches": None, "usage": {}}


@pytest.mark.parametrize(
    ("artifact", "match", "accepted"),
    [('{"jobs":2}', True, True), ('{"jobs":1}', True, False), ('{"jobs":2}', False, False)],
)
def test_direct_rechecks_provenance_and_exact_json(meter, monkeypatch, artifact, match, accepted):
    monkeypatch.setitem(
        meter.check.__globals__,
        "run_api",
        lambda *a, **k: Execution(artifact, model="test" if match else None),
    )
    out = meter.check("api", "test", "fixture", "test")
    assert (out["state"] == "accepted") == accepted


@pytest.mark.skipif(os.name != "posix", reason="managed cli transport")
@pytest.mark.parametrize("client", ["claude", "codex"])
def test_cli_bound_and_filter_before_request(meter, monkeypatch, client):
    outgoing = []
    key = "never-forward-to-child"

    class Response:
        status = 200

        def read(self, _n):
            return b'{"model":"sample","usage":{"input_tokens":2}}'

    class Conn:
        def __init__(self, host, timeout):
            assert host == "api.minimax.cn"

        def request(self, method, path, body, headers):
            outgoing.append((path, json.loads(body)))
            assert headers["Authorization"] == "Bearer " + key

        def getresponse(self):
            return Response()

        def close(self):
            pass

    def fake_cli(q, task, b):
        assert key not in os.environ.values()
        parsed = urlsplit(b.session.base_url)
        url = "/v1/messages" if client == "claude" else "/v1/responses"

        def send(payload):
            con = http.client.HTTPConnection(parsed.hostname, parsed.port, timeout=3)
            con.request(
                "POST",
                url,
                json.dumps(payload),
                {"Authorization": "Bearer " + os.environ["METER_TOKEN"]},
            )
            r = con.getresponse()
            r.read()
            con.close()
            return r.status

        body = {
            "messages" if client == "claude" else "input": meter.PROMPT,
            "model": "sample",
            "metadata": {"id": "private"},
        }
        assert send({**body, "tools": [{"name": "anything"}]}) == 403
        assert send({**body, "model": "other"}) == 403
        assert send(body) == 200 and send(body) == 403
        q.finish(q.claim(task, b.limits, timeout=3), Execution('{"jobs":2}'), 10)

    monkeypatch.setattr(http.client, "HTTPSConnection", Conn)
    monkeypatch.setattr(meter.shutil, "which", lambda _: sys.executable)
    monkeypatch.setitem(meter.check.__globals__, "run_job", fake_cli)
    out = meter.check(client, "sample", key, "demo")
    assert out["state"] == "accepted" and out["forwarded"] == 1 and out["denied"] == 3
    assert len(outgoing) == 1
    path, req = outgoing[0]
    assert path == ("/anthropic/v1/messages" if client == "claude" else "/v1/responses")
    assert req["max_tokens" if client == "claude" else "max_output_tokens"] == 512
    assert "metadata" not in req
