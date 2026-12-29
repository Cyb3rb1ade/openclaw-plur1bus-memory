"""Exercise the provider HTTP connection, staged job and service boundary together."""
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Thread
from types import SimpleNamespace

import pytest

from plur1bus_hermes import retrieval_operations as ops, retrieval_admin as admin
from plur1bus_hermes.namespaces import binding_from_scope
from test_reembed_recovery_7297 import database


@pytest.fixture
def operation(tmp_path, monkeypatch):
    home = tmp_path / "profile"
    root = home / "plur1bus"
    database(root)
    view = SimpleNamespace(hermes_home=home, profile="default", agent_id="alpha", data_dir=root,
            config={"embedding": {"provider": "local-transformers", "model": "previous", "dimensions": 1}},
            _writer_route=SimpleNamespace(path=root / "lancedb/alpha"), scope_binding=binding_from_scope("alpha"))
    monkeypatch.setattr(ops, "_retrieval_reviews", {})
    monkeypatch.setattr(ops, "_retrieval_jobs", {})
    monkeypatch.setattr(ops._retrieval_executor, "submit", lambda *_a, **_kw: None)
    monkeypatch.setenv("TEST_SERVER_KEY", "test-credential")
    return view


@pytest.mark.parametrize("status,reason", [(429, "rate_limit"), (503, "outage"), (402, "quota")])
def test_staging_resumes_only_with_reviewed_target_after_actual_provider_pause(operation, status, reason):
    view = operation
    payloads = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            payloads.append(body["input"])
            refused = len(payloads) == 2
            self.send_response(status if refused else 200)
            self.send_header("Retry-After", "17")
            self.send_header("X-Debug", "private-header")
            self.end_headers()
            if not refused:
                self.wfile.write(b'{"data":[{"embedding":[0.4,0.7]}]}')

        def log_message(self, *_args):
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    target = {"provider": "openai-compatible", "model": "test", "dimensions": 2, "apiKeyEnv": "TEST_SERVER_KEY",
              "baseUrl": f"http://127.0.0.1:{server.server_address[1]}/v1"}
    def reviewed():
        return ops.retrieval_preview(view, "owner", kind="embedding", target=target)
    def consent(review):
        identifier = ops.retrieval_commit(view, "owner", nonce=review["nonce"], confirmation="embedding")["job"]
        ops._run_retrieval_job(identifier, view)
        return ops.retrieval_job(view, "owner", identifier)
    try:
        preview = reviewed()
        assert not payloads
        outcome = consent(preview)
        assert outcome["status"] == "failed" and outcome["error"] == "provider_paused"
        assert outcome["progress"] == {"cursor": 1, "cards": 2, "pauseKind": reason,
                                        "retryAfterMs": 0 if reason == "quota" else 17_000}
        assert len(payloads) == 2
        resumption = reviewed()
        assert resumption["planId"] == preview["planId"]
        assert resumption["progress"]["completion"] == "in_progress"
        assert resumption["progress"]["cursor"] == 1 and len(payloads) == 2
        public = json.dumps([preview, outcome, resumption, ops.retrieval_jobs(view, "owner")])
        for private in ["first record", "second record", "private-header", "test-credential"]:
            assert private not in public
        assert not ops.retrieval_jobs(view, "different")["jobs"]
        with pytest.raises(ops.RetrievalError):
            consent(preview)
        finished = consent(resumption)
        assert finished["status"] == "done" and finished["result"]["validated"] and not finished["result"]["active"]
        assert len(payloads) == 3 and payloads[1] == payloads[2] != payloads[0]
        assert reviewed()["progress"]["completion"] == "staged" and len(payloads) == 3
    finally:
        server.shutdown()
        server.server_close()
        thread.join(2)


def test_preview_rejects_redirecting_an_existing_embedding_credential_even_with_implicit_default(operation):
    view = operation
    original = {"provider": "openai-compatible", "model": "m", "baseUrl": "https://first.example.org", "dimensions": 1}
    view.config["embedding"] = original
    target = {**original, "baseUrl": "https://changed.example.org"}
    for change in ({}, {"apiKeyEnv": "PLUR1BUS_EMBEDDING_API_KEY"}):
        with pytest.raises(ops.RetrievalError):
            ops.retrieval_preview(view, "owner", kind="embedding", target={**target, **change})
    response = ops.retrieval_preview(view, "owner", kind="embedding", target={**target, "apiKeyEnv": "NEW_ACCESS"})
    assert response["credentialEffect"] == "replace-target"


def test_damaged_or_credential_bearing_endpoints_do_not_break_options_or_expose_values():
    for address in ("https://[broken:secret", "https://example.org:secret", "https://example.org/#secret",
                    "https://secret@localhost/v1", "https://host/api?key=secret"):
        assert "baseUrl" not in admin.public_config({"baseUrl": address})
