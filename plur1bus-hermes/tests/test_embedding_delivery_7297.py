"""Native wire, deadline and cache identity regressions, without external requests."""
import io
import json
import socket
from contextlib import contextmanager
from threading import Event, Thread
from unittest.mock import patch
from urllib.request import Request

import pytest

from plur1bus_hermes import runtime as rt
from plur1bus_hermes.cache import EmbeddingCache
from plur1bus_hermes.embedding_ipc import EngineIpcEmbedding, EngineIpcError
from plur1bus_hermes.recall_identities import rerank_fused
from test_embedding_ipc import config, serve, state_root, IPC_SUPPORTED  # noqa: F401


def test_exact_keys_include_whitespace_and_invalidate_pre_exact_cache(tmp_path):
    store = EmbeddingCache({"dimensions": 2, "cachePersist": True}, tmp_path)
    try:
        texts = ["ABC", "abc", " A B C", "A B C", "A  B C", "A\nB C", "A B C "]
        assert len({store.key(t) for t in texts}) == len(texts)
        store.set("1  2", [1.2, 1.])
        assert store.get("1 2") is None
    finally:
        store.close()


@pytest.mark.skipif(not IPC_SUPPORTED, reason="native peer credentials required")
def test_actual_ipc_splits_by_encoded_octets_utf16_units_and_items_before_sending(state_root):
    provider = EngineIpcEmbedding(config(state_root, timeoutSeconds=10))
    messages = ["ä" * 55_000, "b" * 50_000, "c" * 50_000, "語" * 50_000,
                "日" * 50_000, "\x01" * 43_000, *[str(n) for n in range(130)]]
    with serve(state_root) as calls:
        assert provider.embed_many(messages) == [[len(text), -1] for text in messages]
        assert [s for batch, _ in calls for s in batch] == messages
        assert all(len(batch) <= 64 and sum(len(s) for s in batch) <= 120_000 for batch, _ in calls)
        before = len(calls)
        with pytest.raises(EngineIpcError):
            provider.embed_many(["first"] * 65 + ["\x01" * 60_000])
        assert len(calls) == before


@pytest.mark.parametrize(("rows", "expected"), [
    ([{"embedding": [1]}, {"embedding": [2]}], [[1], [2]]),
    ([{"index": 1, "embedding": [2]}, {"index": 0, "embedding": [1]}], [[1], [2]]),
    ([{"index": 1, "embedding": [2]}, {"embedding": [1]}], None),
    ([{"index": 1, "embedding": [2]}, {"index": 1, "embedding": [1]}], None),
    ([{"index": True, "embedding": [2]}, {"index": 0, "embedding": [1]}], None),
    ([{"index": 4, "embedding": [2]}, {"index": 0, "embedding": [1]}], None),
    ([{"embedding": [False]}, {"embedding": [1]}], None),
    ([{"embedding": [float("inf")]}, {"embedding": [1]}], None),
])
def test_batched_embeddings_cannot_be_assigned_to_the_wrong_input(tmp_path, rows, expected):
    backend = rt.EmbeddingBackend({"provider": "omlx", "model": "test", "dimensions": 1}, tmp_path)
    try:
        with patch.object(rt, "_request_json", return_value={"data": rows}):
            if expected is None:
                with pytest.raises((ValueError, RuntimeError)):
                    backend.embed_many(["a", "b"])
            else:
                assert backend.embed_many(["a", "b"]) == expected
    finally:
        backend.close()


@pytest.mark.parametrize("change", [{}, {"model": "other"}, {"dimensions": 3}])
def test_remote_fallback_never_inherits_primary_access_or_mixes_vector_spaces(tmp_path, monkeypatch, change):
    sent = []
    fallback = {"provider": "openai-compatible", "baseUrl": "https://backup.example.org/v1", "model": "one",
                "dimensions": 2, **change}
    if change:
        fallback["apiKeyEnv"] = "BACKUP_KEY"

    def key(name, _home):
        return {"PLUR1BUS_EMBEDDING_API_KEY": "main-only", "BACKUP_KEY": "backup-only"}.get(name, "")

    @contextmanager
    def send(req, **_options):
        sent.append((req.full_url, req.get_header("Authorization")))
        raise OSError("transport")
        yield

    monkeypatch.setattr(rt, "profile_secret", key)
    monkeypatch.setattr(rt, "_open_retrieval", send)
    backend = rt.EmbeddingBackend({"provider": "openai-compatible", "model": "one",
        "baseUrl": "https://primary.example.org/v1", "dimensions": 2, "fallback": fallback}, tmp_path)
    try:
        with pytest.raises(RuntimeError, match="remote embedding request failed"):
            backend.embed("hello")
        assert sent == [("https://primary.example.org/v1/embeddings", "Bearer main-only")]
    finally:
        backend.close()


def test_fallback_keeps_primary_error_and_takes_own_credentials_and_declared_width(tmp_path, monkeypatch):
    sent = []

    @contextmanager
    def send(req, **_options):
        sent.append((req.get_header("Authorization"), json.loads(req.data)))
        if len(sent) == 1:
            raise OSError("transport")
        yield io.BytesIO(b'{"data":[{"embedding":[1.0,2.0]}]}')

    monkeypatch.setattr(rt, "_open_retrieval", send)
    backend = rt.EmbeddingBackend({"provider": "openai-compatible", "model": "text-embedding-3-small",
        "apiKey": "main-only", "dimensions": 2,
        "fallback": {"provider": "openai-compatible", "baseUrl": "https://backup.example.org/v1",
                     "apiKey": "backup-only"}}, tmp_path)
    try:
        assert backend.embed("select both dimensions") == [1, 2]
        assert [s[0] for s in sent] == ["Bearer main-only", "Bearer backup-only"]
        assert [s[1]["dimensions"] for s in sent] == [2, 2]
    finally:
        backend.close()


def test_strict_reranker_preserves_primary_error_for_single_and_fused_recall(tmp_path, monkeypatch):
    backend = rt.RerankerBackend({"provider": "cohere", "fallbackProvider": "local-transformers",
                                  "fallbackOnError": False}, tmp_path)
    attempts = []

    def fail(config, *_args):
        attempts.append(config["provider"])
        raise RuntimeError("provider unavailable")

    monkeypatch.setattr(backend, "_rerank_with", fail)
    with pytest.raises(RuntimeError, match="provider unavailable"):
        backend.rerank("q", [{"id": "a"}, {"id": "b"}])
    from concurrent.futures import ThreadPoolExecutor
    import time
    with ThreadPoolExecutor(1) as executor, pytest.raises(RuntimeError, match="provider unavailable"):
        rerank_fused("query", [{"id": "a"}, {"id": "b"}], backend.rerank, executor.submit,
                     time.monotonic() + 2, backend.config)
    assert attempts == ["cohere", "cohere"]


def test_slow_trickle_response_cannot_extend_total_request_deadline():
    with socket.socket() as endpoint:
        endpoint.bind(("127.0.0.1", 0))
        endpoint.listen(1)
        endpoint.settimeout(2)
        port = endpoint.getsockname()[1]
        done = Event()
        def serve_drip():
            with endpoint.accept()[0] as conn:
                conn.recv(4096)
                try:
                    conn.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\nConnection: close\r\n\r\n")
                    for _ in range(12):
                        if done.wait(0.035):
                            break
                        conn.sendall(b"a")
                except OSError as error:
                    if not isinstance(error, (ConnectionResetError, BrokenPipeError)):
                        raise

        thread = Thread(target=serve_drip)
        thread.start()
        try:
            with pytest.raises((TimeoutError, OSError)):
                with rt._open_retrieval(Request(f"http://127.0.0.1:{port}/v1", data=b"{}"), timeout=0.18) as response:
                    response.read()
        finally:
            done.set()
            thread.join(2)
