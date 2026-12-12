"""Offline transport contracts for the three native retrieval request paths."""
from io import BytesIO
import socket
from unittest.mock import Mock

import pytest

from plur1bus_hermes import runtime
from plur1bus_hermes.validation import ValidationError


@pytest.mark.parametrize("url", [
    "http://example.invalid/v1", "http://127.0.0.1.example.invalid/v1", "http://192.168.1.9/v1",
    "http://127.0.0.1:8080@outside.invalid/v1", "http://localhost:0/v1", "https://[::1]suffix/",
    "https://user:password@example.invalid/v1", "https://example.invalid/v1?key=private",
    "https://example.invalid/v1#fragment", "https://example.invalid:70000/v1",
    "https://example.invalid\\other", "https://example.invalid\n/v1", "https://169.254.169.254/v1",
    "file:///tmp/local-data", "ftp://example.invalid/v1",
])
def test_invalid_retrieval_targets_rejected_before_credentials_or_network(tmp_path, monkeypatch, url):
    key = Mock(return_value="fixture")
    connect = Mock(side_effect=AssertionError("network disallowed"))
    monkeypatch.setattr(runtime, "profile_secret", key)
    monkeypatch.setattr("urllib.request.urlopen", connect)
    monkeypatch.setattr("socket.getaddrinfo", connect)
    for provider in ("openai-compatible", "omlx"):
        backend = runtime.EmbeddingBackend({"provider": provider, "model": "fixture", "baseUrl": url}, tmp_path)
        try:
            with pytest.raises(ValidationError):
                backend.embed("private material")
        finally:
            backend.close()
    connect.assert_not_called()
    key.assert_not_called()


def _wire(monkeypatch, addresses, response):
    stream = Mock()
    stream.makefile.return_value = BytesIO(response)
    resolve = Mock(return_value=[
        (socket.AF_INET6 if ":" in ip else socket.AF_INET, socket.SOCK_STREAM, 0, "", (ip, 8111))
        for ip in addresses
    ])
    connect = Mock(return_value=stream)
    monkeypatch.setattr("socket.getaddrinfo", resolve)
    monkeypatch.setattr("socket.create_connection", connect)
    monkeypatch.setattr("urllib.request.urlopen", Mock(side_effect=AssertionError("global opener")))
    monkeypatch.setenv("http_proxy", "http://proxy.invalid:9100")
    monkeypatch.setenv("https_proxy", "https://proxy.invalid:9100")
    monkeypatch.setenv("no_proxy", "")
    monkeypatch.setattr(runtime, "profile_secret", lambda *_: "fixture")
    return stream, resolve, connect


@pytest.mark.parametrize("code", [301, 302, 303, 307, 308])
def test_http_embedding_ignores_ambient_proxy_and_never_follows_redirects(tmp_path, monkeypatch, code):
    stream, resolve, connect = _wire(monkeypatch, ["127.0.0.1"],
        f"HTTP/1.1 {code} Redirect\r\nLocation: https://elsewhere.invalid/redirect\r\n\r\n".encode())
    backend = runtime.EmbeddingBackend({"provider": "openai-compatible", "model": "fixture",
                                        "baseUrl": "http://localhost:8111/path/v1"}, tmp_path)
    try:
        with pytest.raises(RuntimeError, match="request failed"):
            backend.embed("private")
    finally:
        backend.close()
    assert resolve.call_count == 1 and resolve.call_args.args[:2] == ("localhost", 8111)
    assert connect.call_count == 1 and connect.call_args.args[0] == ("127.0.0.1", 8111)
    headers = stream.sendall.call_args_list[0].args[0]
    assert b"POST /path/v1/embeddings HTTP/1.1" in headers and b"Host: localhost:8111" in headers
    assert b"proxy" not in headers.lower() and b"elsewhere" not in headers.lower()


def test_loopback_mixed_dns_answer_cannot_send_secret_or_input(tmp_path, monkeypatch):
    _, _, connect = _wire(monkeypatch, ["127.0.0.1", "203.0.113.9"], b"")
    backend = runtime.EmbeddingBackend({"provider": "omlx", "model": "fixture",
                                        "baseUrl": "http://localhost:8111/v1"}, tmp_path)
    try:
        with pytest.raises(ValidationError):
            backend.embed("private")
    finally:
        backend.close()
    connect.assert_not_called()


def test_omlx_direct_request_preserves_auth_headers_and_batch(tmp_path, monkeypatch):
    stream, _, connect = _wire(monkeypatch, ["127.0.0.1"],
        b'HTTP/1.1 200 OK\r\n\r\n{"data":[{"index":1,"embedding":[0.2]},{"index":0,"embedding":[0.1]}]}')
    backend = runtime.EmbeddingBackend({"provider": "omlx", "model": "fixture", "dimensions": 1}, tmp_path)
    try:
        assert backend.embed_many(["a", "b"]) == [[0.1], [0.2]]
    finally:
        backend.close()
    assert connect.call_args.args[0] == ("127.0.0.1", 8000)
    headers = stream.sendall.call_args_list[0].args[0].lower()
    assert b"x-api-key: fixture" in headers and b"authorization: bearer fixture" in headers


def test_cohere_redirect_stays_on_tls_host_and_preserves_original_ranking(tmp_path, monkeypatch):
    stream, _, connect = _wire(monkeypatch, ["203.0.113.43"],
        b"HTTP/1.1 302 Redirect\r\nLocation: https://elsewhere.invalid/redirect\r\n\r\n")
    tls = Mock()
    tls.wrap_socket.return_value = stream
    monkeypatch.setattr("ssl._create_default_https_context", lambda *args, **kwargs: tls)
    backend = runtime.RerankerBackend({"provider": "cohere"}, tmp_path)
    rows = [{"content": "fixture"}]
    try:
        assert backend.rerank("test", rows) == rows
    finally:
        backend.close()
    assert tls.wrap_socket.call_args.kwargs["server_hostname"] == "api.cohere.com"
    assert connect.call_count == 1 and connect.call_args.args[0] == ("203.0.113.43", 443)
    assert b"POST /v2/rerank HTTP/1.1" in stream.sendall.call_args_list[0].args[0]


def test_ipv6_http_loopback_preserves_authority(tmp_path, monkeypatch):
    stream, _, connect = _wire(monkeypatch, ["::1"], b'HTTP/1.1 200 OK\r\n\r\n{"data":[{"embedding":[0.5]}]}')
    backend = runtime.EmbeddingBackend({"provider": "openai-compatible", "model": "fixture",
                                        "baseUrl": "http://[::1]:8111/v1"}, tmp_path)
    try:
        assert backend.embed("test") == [0.5]
    finally:
        backend.close()
    assert connect.call_count == 1 and connect.call_args.args[0] == ("::1", 8111)
    assert b"Host: [::1]:8111" in stream.sendall.call_args_list[0].args[0]


def test_bad_http_status_line_cannot_leak_provider_text(tmp_path, monkeypatch):
    _wire(monkeypatch, ["127.0.0.1"], b"private upstream status line\r\n")
    backend = runtime.EmbeddingBackend({"provider": "omlx", "model": "fixture"}, tmp_path)
    try:
        with pytest.raises(RuntimeError, match="oMLX request failed") as failure:
            backend.embed("private")
    finally:
        backend.close()
    assert "private" not in str(failure.value)
    assert failure.value.__cause__ is None and failure.value.__suppress_context__
