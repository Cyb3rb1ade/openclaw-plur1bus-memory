"""Regression coverage for a single embedding owner across profile runtimes."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, nullcontext
import math
from pathlib import Path
import sys
import tempfile
from threading import Thread

import pytest

from plur1bus_hermes import litert_embedding as litert
from plur1bus_hermes.retrieval_admin import validate_target
from plur1bus_hermes.runtime import EmbeddingBackend
from plur1bus_hermes.validation import ValidationError

pytestmark = pytest.mark.skipif(sys.platform not in {"darwin", "linux"}, reason="owner-only Unix socket")


@contextmanager
def shared_server():
    with tempfile.TemporaryDirectory(prefix="pb-litert-", dir="/tmp") as directory:
        path = Path(directory) / "embed.sock"
        calls = []
        loads = []

        def open_model():
            loads.append(1)
            def embed(kind, value, purpose, dimensions):
                calls.append((kind, value, purpose, dimensions))
                return [1 if kind == "text" else 2] * dimensions
            yield embed

        with litert.shared_server(path, contextmanager(open_model)) as server:
            worker = Thread(target=server.serve_forever)
            worker.start()
            try:
                yield litert.target_config(path, 256), calls, loads
            finally:
                server.shutdown()
                worker.join()


def test_profiles_and_modalities_share_one_loaded_model(tmp_path):
    with shared_server() as (target, calls, loads):
        assert validate_target("embedding", target) == target
        text = EmbeddingBackend(target, tmp_path / "default")
        media = EmbeddingBackend({**target, "dimensions": 128}, tmp_path / "coder")
        try:
            with ThreadPoolExecutor(3) as executor:
                first = executor.submit(text.embed, "find the red apple", purpose="query")
                second = executor.submit(media.embed_media, "image", b"image bytes")
                third = executor.submit(media.embed_media, "audio", b"audio bytes")
                assert first.result() == [1] * 256
                assert second.result() == third.result() == [2] * 128
            media.close()
            assert text.embed("separate passage") == [1] * 256
            assert loads == [1]
            assert set(calls) == {
                ("text", "find the red apple", "query", 256),
                ("text", "separate passage", "passage", 256),
                ("image", b"image bytes", "passage", 128),
                ("audio", b"audio bytes", "passage", 128),
            }
        finally:
            text.close()
            media.close()


def test_existing_owner_and_profile_routes_are_checked():
    with shared_server() as (target, calls, loads):
        path = Path(target["socketPath"])
        with pytest.raises(RuntimeError, match="already running"):
            with litert.shared_server(path, None):
                pytest.fail("second service opened")
        for changed in (
            {**target, "revision": "different vector space"},
            {**target, "fallback": {"provider": "local-transformers"}},
            {**target, "socketPath": "relative.sock"},
            {**target, "baseUrl": "https://example.test/v1"},
        ):
            with pytest.raises(ValidationError):
                litert.validate_config(changed)
        assert not calls
        assert loads == [1]


def test_media_needs_explicit_provider_and_valid_typed_bytes(tmp_path):
    other = EmbeddingBackend({"provider": "local-transformers"}, tmp_path)
    try:
        with pytest.raises(ValidationError, match="LiteRT"):
            other.embed_media("image", b"image bytes")
    finally:
        other.close()
    with shared_server() as (target, calls, _loads):
        backend = EmbeddingBackend(target, tmp_path)
        try:
            for kind, data in (("video", b"video"), ("image", b""), ("audio", "/some/path")):
                with pytest.raises(ValidationError):
                    backend.embed_media(kind, data)
            assert not calls
        finally:
            backend.close()


def test_sdk_uses_text_tasks_and_passes_media_bytes(monkeypatch, tmp_path):
    from dataclasses import dataclass
    from types import SimpleNamespace

    @dataclass
    class Options:
        normalize: bool
        output_size: int

    class FakeEngine:
        def __init__(self, _model, **_kwargs):
            self.closed = False

        def __enter__(self):
            return self

        def __exit__(self, *_exc):
            self.closed = True

        def compute_embedding(self, content, options):
            calls.append((content, options))
            return SimpleNamespace(embedding=[1 / math.sqrt(128)] * 128)

    calls = []
    fake_sdk = SimpleNamespace(
        Content=SimpleNamespace(ImageBytes=lambda data: ("image", data), AudioBytes=lambda data: ("audio", data)),
        Backend=SimpleNamespace(CPU=lambda **_kwargs: "CPU"),
        EmbeddingEngine=FakeEngine, EmbeddingOptions=Options,
    )
    import hashlib
    model = tmp_path / "test.litertlm"
    model.write_bytes(b"fake model")
    monkeypatch.setitem(sys.modules, "litert_lm", fake_sdk)
    monkeypatch.setattr(litert, "MODEL_SHA256", hashlib.sha256(b"fake model").hexdigest())
    monkeypatch.setattr(litert, "version", lambda _distribution: litert.SDK_VERSION)

    with litert.open_engine(model) as embed:
        embed("text", "an apple", "query", 128)
        embed("text", "red fruit", "passage", 128)
        embed("image", b"img", "passage", 128)
        embed("audio", b"wav", "passage", 128)
    assert calls == [
        ("task: search result | query: an apple", Options(True, 128)),
        ("title: none | text: red fruit", Options(True, 128)),
        (("image", b"img"), Options(True, 128)),
        (("audio", b"wav"), Options(True, 128)),
    ]


def test_local_dashboard_uses_one_server_owned_socket_for_each_profile(monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import retrieval_operations as ops
    from plur1bus_hermes import settings_admin

    def profile_view(params):
        profile = params["expectedProfile"]
        root = Path("/tmp/plur1bus-test-home")
        home = root if profile == "default" else root / "profiles" / profile
        return SimpleNamespace(profile=profile, hermes_home=home, config={})

    def preview(view, _actor, *, kind, target):
        return {"profile": view.profile, "kind": kind, "target": target}

    monkeypatch.setattr(settings_admin, "rpc_profile_view", profile_view)
    monkeypatch.setattr(ops, "retrieval_preview", preview)

    def call(profile, action, **fields):
        return ops.local_retrieval_rpc({"expectedProfile": profile, "client": "1" * 32,
                                       "action": action, **fields})

    default = call("default", "options")["sharedLitert"]
    coder = call("coder", "options")["sharedLitert"]
    assert default == coder
    result = call("coder", "preview", kind="embedding", modelVariant="litert-lm", dimensions=128)
    assert result == {"profile": "coder", "kind": "embedding", "target": {**coder, "dimensions": 128}}
    with pytest.raises(ValueError):
        call("coder", "preview", kind="embedding", modelVariant="litert-lm", dimensions=128,
             socketPath="/tmp/unreviewed.sock")


def test_stale_socket_is_reclaimed_without_replacing_a_listener():
    import socket
    with tempfile.TemporaryDirectory(prefix="pb-litert-", dir="/tmp") as directory:
        path = Path(directory) / "embed.sock"
        with socket.socket(socket.AF_UNIX) as old:
            old.bind(str(path))
            old.listen()
            with pytest.raises(RuntimeError, match="another listener"):
                with litert.shared_server(path, None):
                    pytest.fail("live socket replaced")
        assert path.exists()
        with litert.shared_server(path, nullcontext):
            assert path.stat().st_mode & 0o777 == 0o600
        assert not path.exists()
