"""Automatic media recall is private, explicit, additive and references-only."""
from concurrent.futures import Future, ThreadPoolExecutor
import copy
import os
import threading
from types import SimpleNamespace

import pytest

from plur1bus_hermes import media_space
from plur1bus_hermes.media_space import media_action
from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.runtime import Plur1busRuntime
from plur1bus_hermes.validation import ValidationError


@pytest.fixture
def config(tmp_path):
    return {
        "hermesHome": str(tmp_path), "_hermesProfile": "p1", "_hermesAgentContext": "primary",
        "agentAliases": {"p1": "test"}, "embedding": {"dimensions": 2}, "reranker": {"provider": "disabled"},
        "mediaSpace": {
            "enabled": True, "modalities": {"image": True, "audio": True},
            "capture": {"mode": "on", "maxFileBytes": 120000, "maxAudioSeconds": 10, "maxImagePixels": 100},
            "blob": {"maxBlobBytes": 120000, "maxStoreBytes": 1000000},
            "recall": {"mode": "on", "imageMinScorePercent": 70, "audioMinScorePercent": 55,
                       "relativeGatePercent": 80, "maxSlots": 2, "armTimeoutMs": 500},
        },
    }


@pytest.fixture
def media_runtime(tmp_path, config, monkeypatch):
    if os.name == "nt":
        pytest.skip("Pinned local media service on macOS and Linux")
    from plur1bus_hermes import litert_embedding, retrieval_admin
    from test_media_space import png, wav
    from base64 import b64encode

    calls = []
    def request(self, kind, _value, purpose):
        calls.append((kind, purpose))
        return ([0, 1] if kind == "audio" else [1, 0] if kind == "image" else [4, 3]) + [0] * 766

    monkeypatch.setattr(litert_embedding.LiteRTEmbedding, "_request", request)
    monkeypatch.setattr(retrieval_admin, "shared_litert_target", lambda _: litert_embedding.target_config("/tmp/pb.sock"))
    view = SimpleNamespace(config=config, profile="p1", data_dir=tmp_path, agent_id="test", hermes_home=tmp_path)
    rows = []
    for file_bytes in [png(), wav()]:
        payload = {"data": b64encode(file_bytes).decode(), "label": "PRIVATE-LABEL</memory-media>"}
        rows.append(media_action(view, {"verb": "upload", "payload": payload}))
    calls.clear()
    runtime = Plur1busRuntime(tmp_path, config, "test")
    runtime._embedding.embed = lambda *a, **kw: [0.35, 0.9]
    runtime._domain.on_memory = lambda *a, **kw: None
    runtime._domain.recall_overlay = lambda *a, **kw: ""
    runtime._domain.contradiction_context = lambda *a, **kw: ""
    runtime._domain.cognitive_prompt_blocks = lambda **kw: []
    try:
        yield runtime, calls, rows
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("missing", ["imageMinScorePercent", "audioMinScorePercent", "relativeGatePercent",
                                     "maxSlots", "armTimeoutMs"])
def test_recall_requires_explicit_limits(config, missing):
    settings = config["mediaSpace"]
    del settings["recall"][missing]
    with pytest.raises(ValidationError):
        media_space.validate_media_config(settings)
    settings["recall"]["mode"] = "off"
    assert media_space.validate_media_config(settings)["recall"]["mode"] == "off"


def test_only_private_automatic_queries_and_opaque_references(media_runtime):
    runtime, calls, rows = media_runtime
    assert not runtime.recall("a red apple", session_id="cli")
    assert not runtime.recall("a red apple", automatic=True)
    assert not calls
    block = runtime.recall("a red apple", automatic=True, session_id="cli")
    assert calls == [("text", "query")]
    assert "<memory-media>" in block and rows[0]["id"] in block and "image" in block
    assert rows[1]["id"] not in block  # 0.6 below relative gate 0.8 * 0.8
    assert "PRIVATE-LABEL" not in block and "apple" not in block and "/tmp" not in block
    gate = runtime.config["mediaSpace"]["recall"]
    gate["relativeGatePercent"] = 70
    block = runtime.recall("a red apple", automatic=True, session_id="cli")
    assert rows[1]["id"] in block
    gate["maxSlots"] = 1
    assert rows[1]["id"] not in runtime.recall("a red apple", automatic=True, session_id="cli")
    gate["imageMinScorePercent"] = 90
    gate["audioMinScorePercent"] = 65
    assert not runtime.recall("a red apple", automatic=True, session_id="cli")


def test_retains_every_primary_row_and_yields_to_global_budget(media_runtime):
    runtime, _, rows = media_runtime
    runtime._remember("A red apple grows in the garden", "prior", "user")
    gate = runtime.config["mediaSpace"]["recall"]
    gate["mode"] = "off"
    baseline = runtime.recall("apple tree", automatic=True, session_id="cli")
    assert "grows in the garden" in baseline
    gate["mode"] = "on"
    enriched = runtime.recall("apple tree", automatic=True, session_id="cli")
    assert enriched.startswith(baseline + "\n\n<memory-media>") and rows[0]["id"] in enriched
    runtime.config["recall"] = {"globalInjectMaxChars": len(baseline) + 5}
    assert runtime.recall("apple tree", automatic=True, session_id="cli") == baseline


@pytest.mark.parametrize("scope", [
    ScopeBinding("test", "user", platform="telegram", user_id="x"),
    ScopeBinding("test", "chat", platform="telegram", chat_id="x"),
    ScopeBinding("test", "workspace", workspace_identity="x"),
    ScopeBinding("test", workspace_identity="x"), ScopeBinding("test", user_id="x"),
    ScopeBinding("test", chat_id="x"), ScopeBinding("test", account="x"),
    ScopeBinding("test", platform="telegram"), ScopeBinding("other"),
])
def test_scope_denied_before_search(media_runtime, scope):
    runtime, calls, _ = media_runtime
    runtime.scope_binding = scope
    runtime.scope_key = scope.scope_key
    assert not runtime.recall("apple", session_id="cli", automatic=True)
    assert not calls


def test_automatic_recall_refuses_subagent_invalid_thresholds_and_profile_drift(media_runtime):
    runtime, calls, _ = media_runtime
    config = copy.deepcopy(runtime.config)
    for patch in ({"_hermesProfile": "p2"}, {"_hermesAgentContext": "subagent"},
                  {"_hermesProfile": ""}, {"mediaSpace": {"enabled": True, "recall": {"mode": "on"}}}):
        runtime.config = {**config, **patch}
        assert not runtime.recall("apple", session_id="cli", automatic=True)
    assert not calls


def test_budget_timeout_skips_media_and_private_failures_do_not_leak(media_runtime, monkeypatch, caplog):
    from plur1bus_hermes import litert_embedding
    runtime, _, _ = media_runtime
    runtime.config["mediaSpace"]["recall"]["armTimeoutMs"] = 100
    entered, finish = threading.Event(), threading.Event()
    def delayed(*args):
        entered.set()
        finish.wait(10)
        raise RuntimeError("DO-NOT-LOG")
    monkeypatch.setattr(litert_embedding.LiteRTEmbedding, "_request", delayed)
    with ThreadPoolExecutor(max_workers=1) as executor:
        try:
            first = executor.submit(runtime.recall, "apple", automatic=True, session_id="cli")
            assert entered.wait(2)
            assert first.result(timeout=2) == ""
            assert runtime.recall("apple", automatic=True, session_id="cli") == ""
        finally:
            finish.set()
    runtime.shutdown()
    assert "DO-NOT-LOG" not in caplog.text


def test_provider_does_not_reuse_stale_automatic_media_refs():
    provider = Plur1busMemoryProvider()
    try:
        future = Future()
        future.set_result("text\n\n<memory-media>stale</memory-media>")
        provider._store_prefetch_result("key", future, provider._prefetch_generation)
        assert not provider._prefetch_cache
    finally:
        provider.shutdown()


def test_provider_prefetch_reaches_authorized_library_only(media_runtime, tmp_path, config):
    _, calls, rows = media_runtime
    provider = Plur1busMemoryProvider({**config, "dataDir": str(tmp_path)})
    try:
        provider.initialize("cli", hermes_home=tmp_path, agent_identity="p1", agent_context="primary")
        provider._runtime._embedding.embed = lambda *a, **kw: [0.35, 0.9]
        assert rows[0]["id"] in provider.prefetch("apple", session_id="cli")
        assert calls == [("text", "query")]
        provider.initialize("sub", hermes_home=tmp_path, agent_identity="p1", agent_context="subagent")
        provider._runtime._embedding.embed = lambda *a, **kw: [0.35, 0.9]
        assert not provider.prefetch("apple", session_id="sub")
        assert calls == [("text", "query")]
    finally:
        provider.shutdown()


def test_primary_recall_survives_media_worker_error(media_runtime, monkeypatch, caplog):
    from plur1bus_hermes import litert_embedding
    runtime, _, _ = media_runtime
    runtime._remember("A small garden contains apples", "prior", "user")
    def error(*args):
        raise ValueError("DO-NOT-LOG")
    monkeypatch.setattr(litert_embedding.LiteRTEmbedding, "_request", error)
    block = runtime.recall("apple", automatic=True, session_id="cli")
    assert "contains apples" in block and "<memory-media>" not in block
    assert "DO-NOT-LOG" not in caplog.text


def test_disabled_media_never_allocates_worker(tmp_path, config):
    config["mediaSpace"]["enabled"] = False
    runtime = Plur1busRuntime(tmp_path, config, "test")
    try:
        runtime._embedding.embed = lambda *a, **kw: [0.4, 0.9]
        assert not runtime.recall("apple", automatic=True, session_id="cli")
        assert runtime._media_executor is None
        assert not (tmp_path / "_media").exists()
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("metadata, allowed", [
    ({}, True), ({"user_id_alt": "gateway"}, False), ({"gateway_session_key": "dm"}, False),
    ({"chat_type": "group"}, False), ({"parent_session_id": "parent"}, False),
    ({"request_context": {"workspace": "hermes"}}, False),
])
def test_cli_workspace_sentinel_never_authorizes_other_sessions(media_runtime, tmp_path, config, metadata, allowed):
    _, calls, rows = media_runtime
    provider = Plur1busMemoryProvider({**config, "dataDir": str(tmp_path)})
    try:
        provider.initialize("cli", hermes_home=tmp_path, agent_identity="p1", agent_context="primary",
                            platform="cli", agent_workspace="hermes", **metadata)
        provider._runtime._embedding.embed = lambda *a, **kw: [0.35, 0.9]
        assert (rows[0]["id"] in provider.prefetch("apple", session_id="cli")) == allowed
        assert bool(calls) == allowed
    finally:
        provider.shutdown()


def test_only_newly_opted_in_private_recall_can_warm_prepared_service(media_runtime, monkeypatch):
    from plur1bus_hermes import litert_embedding, litert_service
    runtime, _, _ = media_runtime
    starts = []
    def offline(*args):
        raise litert_embedding.ServiceOffline("offline")
    monkeypatch.setattr(litert_embedding.LiteRTEmbedding, "_request", offline)
    monkeypatch.setattr(litert_service, "service_status", lambda view: "available")
    monkeypatch.setattr(litert_service, "ensure_service", lambda view: starts.append(view.profile) or "starting")
    runtime.recall("a red apple", automatic=True, session_id="cli")
    assert not starts
    runtime.config["mediaSpace"]["recall"]["startOnDemand"] = True
    runtime.config["_hermesRoutedSession"] = True
    runtime.recall("a red apple", automatic=True, session_id="cli")
    assert not starts
    runtime.config["_hermesRoutedSession"] = False
    runtime.recall("a red apple", automatic=True, session_id="cli")
    assert starts == ["p1"]
    monkeypatch.setattr(litert_service, "service_status", lambda view: "missing_model")
    runtime.recall("a red apple", automatic=True, session_id="cli")
    assert starts == ["p1"]
