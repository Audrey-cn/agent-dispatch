"""Discovery uses an isolated HTTP server, never the operator's providers."""

import http.client
import json
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace

import pytest

from agent_dispatch.cli import main
from agent_dispatch.discovery import discover_models
from agent_dispatch.queue import Pool
from agent_dispatch.worker import Binding

KEY = "DISPATCH_CATALOG_FIXTURE_TOKEN"
TOKEN = "private-fixture-token"


@pytest.fixture
def catalog(monkeypatch):
    monkeypatch.setenv(KEY, TOKEN)
    state = SimpleNamespace(
        body={"data": []},
        status=200,
        requests=[],
        release=threading.Event(),
        lengths=None,
        encoding=None,
    )
    state.release.set()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            state.requests.append(
                (self.path, self.headers.get("Authorization"), self.headers.get("Content-Length"))
            )
            body = state.body if isinstance(state.body, bytes) else json.dumps(state.body).encode()
            self.send_response(state.status)
            for length in state.lengths if state.lengths is not None else [len(body)]:
                self.send_header("Content-Length", str(length))
            if state.encoding:
                self.send_header("Transfer-Encoding", state.encoding)
            self.send_header("Location", "/redirected")
            self.end_headers()
            state.release.wait(timeout=2)
            try:
                self.wfile.write(body)
            except OSError:
                pass

    with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
        state.binding = Binding(
            route="fixture",
            pool="shared",
            kind="api",
            model="manual/model:1",
            timeout=30,
            limits=Pool(1, 1),
            endpoint=f"http://127.0.0.1:{server.server_port}/proxy/v1/chat/completions",
            key_env=KEY,
            max_tokens=128,
        )
        worker = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
        worker.start()
        try:
            yield state
        finally:
            state.release.set()
            server.shutdown()
            worker.join(timeout=2)


@pytest.mark.parametrize("trailing", ["", "/"])
def test_one_direct_get_preserves_manual_model_and_distinct_listed_ids(
    catalog, monkeypatch, trailing
):
    monkeypatch.setenv("http_proxy", "http://127.0.0.1:1")
    monkeypatch.setenv("no_proxy", "")
    catalog.body = {
        "data": [{"id": "vendor/b:3", "owner": TOKEN}, {"id": "a"}, {"id": "vendor/b:3"}],
        "quota": 999,
        "has_more": False,
    }
    binding = replace(catalog.binding, endpoint=catalog.binding.endpoint + trailing)
    initial = binding.fingerprint
    assert discover_models(binding) == {
        "route": "fixture",
        "pool": "shared",
        "configured_model": "manual/model:1",
        "models": ["vendor/b:3", "a"],
        "quota": None,
        "error": None,
    }
    assert binding.fingerprint == initial
    assert catalog.requests == [("/proxy/v1/models", f"Bearer {TOKEN}", None)]


def test_empty_listing_does_not_imply_configured_model_unavailable(catalog):
    result = discover_models(catalog.binding)
    assert result["models"] == [] and result["error"] is None
    assert result["configured_model"] == "manual/model:1"


@pytest.mark.parametrize(
    ("status", "body", "error"),
    [
        (302, TOKEN.encode(), "redirect"),
        (403, {"error": TOKEN}, "auth_error"),
        (404, TOKEN.encode(), "http_error"),
        (429, {}, "rate_limited"),
        (200, b"\xff", "invalid_response"),
        (200, b'{"data": [], "data": []}', "invalid_response"),
        (200, b'{"data": [], "quota": NaN}', "invalid_response"),
        (200, {"data": [], "error": TOKEN}, "invalid_response"),
        (200, {"data": {}}, "invalid_response"),
        (200, {"data": ["a"]}, "invalid_response"),
        (200, {"data": [{"id": "a"}, {"id": "x" + TOKEN}]}, "invalid_response"),
        (200, {"data": [{"id": "a\n"}]}, "invalid_response"),
        (200, {"data": [{"id": ""}]}, "invalid_response"),
        (200, {"data": [{"id": "z" * 257}]}, "invalid_response"),
        (200, {"data": [{"id": "a"}], "has_more": True}, "incomplete_catalog"),
        (200, {"data": [], "next": "https://example.invalid/" + TOKEN}, "incomplete_catalog"),
        (200, {"data": [{"id": "a"}] * 4097}, "response_too_large"),
        (200, b"a" * (1024 * 1024 + 1), "response_too_large"),
    ],
)
def test_no_secret_or_partial_inventory_on_failure(catalog, status, body, error):
    catalog.status, catalog.body = status, body
    result = discover_models(catalog.binding)
    assert result["models"] == [] and result["error"] == error
    assert result["configured_model"] == "manual/model:1" and result["quota"] is None
    assert TOKEN not in repr(result)
    assert len(catalog.requests) == 1


@pytest.mark.parametrize("lengths", [[999], ["bogus"], [12, 13], ["9" * 5000]])
def test_bad_frame_does_not_count_as_a_valid_catalog(catalog, lengths):
    catalog.lengths = lengths
    assert discover_models(catalog.binding)["error"] == "invalid_response"


def test_unknown_length_still_enforces_response_limit(catalog):
    catalog.lengths = []
    catalog.body = b"a" * (1024 * 1024 + 1)
    assert discover_models(catalog.binding)["error"] == "response_too_large"


def test_invalid_binding_and_missing_credentials_never_connect(catalog, monkeypatch):
    binding = catalog.binding
    for changes, reason in [
        ({"kind": "cli"}, "api_binding_required"),
        ({"endpoint": binding.endpoint + "?key=" + TOKEN}, "invalid_api_config"),
        ({"model": TOKEN}, "invalid_binding"),
        ({"timeout": float("nan")}, "invalid_binding"),
    ]:
        with pytest.raises(ValueError, match=reason):
            discover_models(replace(binding, **changes))
    other = replace(binding, endpoint=binding.endpoint + "/custom")
    assert discover_models(other)["error"] == "unsupported_endpoint"
    monkeypatch.setenv(KEY, "bad\r\nkey")
    assert discover_models(binding)["error"] == "missing_credential"
    monkeypatch.delenv(KEY)
    assert discover_models(binding)["error"] == "missing_credential"
    assert catalog.requests == []


def test_timeout_honors_shorter_binding_and_does_not_retry(catalog):
    catalog.release.clear()
    result = discover_models(replace(catalog.binding, timeout=0.2))
    assert result["error"] == "timeout"
    assert len(catalog.requests) == 1


def test_connection_timeout_capped_and_exception_details_suppressed(catalog, monkeypatch):
    seen = []

    def fail(conn):
        seen.append(conn.timeout)
        raise OSError(TOKEN)

    monkeypatch.setattr(http.client.HTTPConnection, "connect", fail)
    result = discover_models(catalog.binding)
    assert result["error"] == "network_error" and TOKEN not in repr(result)
    assert seen == [10]


@pytest.mark.parametrize(("status", "code", "error"), [(200, 0, None), (403, 1, "auth_error")])
def test_cli_only_explicit_discovery_connects_and_never_writes(
    catalog, tmp_path, capsys, status, code, error
):
    catalog.status = status
    catalog.body = {"data": [{"id": "listed", "ignored": TOKEN}]}
    binding = catalog.binding
    config = json.dumps(
        {
            "version": 1,
            "kind": "api",
            "route": binding.route,
            "pool": binding.pool,
            "max_parallel": 1,
            "max_attempts": 1,
            "timeout": binding.timeout,
            "model": binding.model,
            "endpoint": binding.endpoint,
            "key_env": KEY,
            "max_tokens": binding.max_tokens,
        }
    )
    path = tmp_path / "binding.json"
    path.write_text(config, encoding="utf-8")
    db = tmp_path / "jobs.sqlite"
    for command, expected in (("doctor", 0), ("discover", code)):
        assert main(["--db", str(db), command, "--binding", str(path)]) == expected
        out, err = capsys.readouterr()
        assert not err and TOKEN not in out and binding.endpoint not in out
        result = json.loads(out)
        if command == "doctor":
            assert not catalog.requests and not result["live_probe"]
        else:
            assert len(catalog.requests) == 1 and result["error"] == error
            assert result["models"] == (["listed"] if code == 0 else [])
            assert result["configured_model"] == binding.model
        assert not db.exists() and path.read_text(encoding="utf-8") == config


def test_unrecognized_transfer_encoding_rejected(catalog):
    catalog.lengths = []
    catalog.encoding = "unknown"
    assert discover_models(catalog.binding)["error"] == "invalid_response"
