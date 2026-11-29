"""Hermes lexical recall over a real LanceDB full-text index."""

from __future__ import annotations

import logging
import threading
import time
import uuid

import pytest

from plur1bus_hermes.runtime import Plur1busRuntime


@pytest.fixture
def indexed_runtime(tmp_path):
    config = {
        "embedding": {"dimensions": 2},
        "recall": {"candidateTopK": 6, "maxPromptMemories": 6,
                   "queryRefinement": False, "lexicalArm": {"mode": "off"}},
    }
    runtime = Plur1busRuntime(tmp_path, config, "default")
    runtime._domain.on_memory = lambda *_args, **_kwargs: None
    runtime._domain.recall_overlay = lambda *_args, **_kwargs: ""
    runtime._domain.contradiction_context = lambda *_args, **_kwargs: ""
    runtime._domain.cognitive_prompt_blocks = lambda **_kwargs: []
    runtime._embedding.embed = lambda _query, **_kwargs: [0.0, 0.0]
    for number in range(6):
        runtime._remember(f"General maintenance record number {number}", str(number), "user")
    table, _ = runtime._table(create=False)
    base = table.search().limit(1).to_list()[0]

    def add(content, **fields):
        table.add([{**base, "id": str(uuid.uuid4()), "vector": [1.0, 0.0], "content": content, **fields}])

    add("Polaris snapshots preserve registered metadata")
    add("Polaris different scope", scopeKey="other")
    add("Polaris different agent", agentId="other")
    add("Polaris expired card", expiresAt=1)
    add("Polaris invalidated card", epistemicStatus="invalidated")
    add("Polaris archived card", status="archived")
    add("Polaris archived diagnosis")
    add("Polaris future validity", validFrom=2_000_000_000_000)
    from lancedb.index import FTS
    table.create_index("content", config=FTS(stem=False, remove_stop_words=False))
    try:
        yield runtime, runtime.config["recall"]["lexicalArm"], table
    finally:
        runtime.shutdown()


def recall(runtime, **kwargs):
    return runtime.recall("Find the Polaris snapshot project", automatic=True, **kwargs)


def test_off_shadow_on_and_candidate_gates(indexed_runtime, caplog):
    runtime, lexical, _table = indexed_runtime
    valid_at = "2026-01-01T00:00:00Z"
    with caplog.at_level(logging.DEBUG):
        off = recall(runtime, valid_at=valid_at)
        assert "lexical arm" not in caplog.text
        lexical["mode"] = "shadow"
        assert recall(runtime, valid_at=valid_at) == off
        assert "lexical arm" in caplog.text
        assert "added=1" in caplog.text
    lexical["mode"] = "on"
    assert "registered metadata" not in off
    on = recall(runtime, valid_at=valid_at)
    assert "registered metadata" in on
    for forbidden in ("different scope", "different agent", "expired card", "invalidated card",
                      "archived card", "diagnosis", "future validity"):
        assert forbidden not in on
    assert "registered metadata" not in runtime.recall("Find the Polaris snapshot project")


@pytest.mark.parametrize("blocked_stage", ["discovery", "query"])
def test_arm_timeout_returns_exact_vector_output(indexed_runtime, monkeypatch, blocked_stage):
    import lancedb

    from plur1bus_hermes import lexical_arm

    runtime, lexical, _table = indexed_runtime
    off = recall(runtime)
    entered, release = threading.Event(), threading.Event()

    def stall(*_args, **_kwargs):
        entered.set()
        release.wait(3)
        raise ValueError("simulated index fault")

    if blocked_stage == "discovery":
        connect = lancedb.connect

        def block_worker_only(*args, **kwargs):
            if threading.current_thread().name.startswith("plur1bus-lexical-recall"):
                return stall(*args, **kwargs)
            return connect(*args, **kwargs)

        monkeypatch.setattr(lancedb, "connect", block_worker_only)
    else:
        monkeypatch.setattr(lexical_arm, "search_lexical_index", stall)

    def embed(_query, **_kwargs):
        assert entered.wait(0.5), "lexical work must start alongside embedding"
        return [0.0, 0.0]

    runtime._embedding.embed = embed
    lexical.update(mode="on", timeoutMs=150)
    try:
        start = time.monotonic()
        assert recall(runtime) == off
        assert entered.is_set()
        assert time.monotonic() - start < 1.5
    finally:
        release.set()


def test_missing_index_returns_untouched_results_and_never_builds(indexed_runtime):
    runtime, lexical, table = indexed_runtime
    for index in table.list_indices():
        table.drop_index(index.name)
    off = recall(runtime)
    lexical["mode"] = "on"
    assert recall(runtime) == off
    assert table.list_indices() == []


def test_lexical_fragments_do_not_hydrate_restricted_originals(indexed_runtime):
    runtime, lexical, table = indexed_runtime
    template = table.search().limit(1).to_list()[0]
    turn = str(uuid.uuid4())
    snippet = "Beacon snapshots preserve registered metadata"
    table.add([
        {**template, "id": str(uuid.uuid4()), "sourceTurnId": turn,
         "content": snippet, "vector": [1.0, 0.0], "chunkGroupId": turn},
        {**template, "id": str(uuid.uuid4()), "sourceTurnId": turn,
         "content": f"{snippet} and the diagnosis attachment must remain private", "vector": [2.0, 0.0]},
    ])
    lexical["mode"] = "on"
    found = runtime.recall("Find Beacon project snapshots", automatic=True)
    assert snippet in found
    assert "diagnosis attachment" not in found


def test_rrf_contributes_safe_candidates_before_a_bounded_reranker(indexed_runtime, monkeypatch):
    runtime, lexical, _table = indexed_runtime
    runtime.config["reranker"] = {"provider": "local-transformers", "candidates": 3}
    runtime._reranker.config = runtime.config["reranker"]
    lexical.update(mode="on", fusion="rrf", slots=0)
    shortlist = []

    def rerank(_config, _query, rows):
        shortlist.extend(row["content"] for row in rows)
        return rows

    monkeypatch.setattr(runtime._reranker, "_rerank_with", rerank)
    found = recall(runtime, limit=3, valid_at="2026-01-01T00:00:00Z")
    assert len(shortlist) == 3
    assert "Polaris snapshots preserve registered metadata" in shortlist
    assert "registered metadata" in found
    assert "diagnosis" not in " ".join(shortlist)


def test_config_query_bounds_and_same_turn_lexical_deduplication():
    from plur1bus_hermes.lexical_arm import fuse_lexical_candidates, lexical_query, normalize_lexical_arm_config

    config = normalize_lexical_arm_config({"mode": "on", "topK": 10**1_000, "timeoutMs": float("inf"),
                                           "maxTerms": 2, "minTermChars": 3})
    assert config.top_k == 100 and config.timeout_ms == 2_000
    assert lexical_query("Der API! API and MERLIN-Bücher " + "x" * 100, config) == "merlin bücher"
    common = {"agentId": "owner", "scopeKey": "private", "sessionId": "chat",
              "sourceRole": "user", "sourceTurnId": str(uuid.uuid4()), "vector": [1.0]}
    ranked = [{**common, "id": "first"}]
    groups = [[{**common, "id": "duplicate"}, {**common, "id": "different-turn", "sourceTurnId": str(uuid.uuid4())}]]
    fused, added = fuse_lexical_candidates(ranked, groups, vector_for=lambda _row: [1.0], config=config,
                                          limit=6, deadline=time.monotonic() + 1)
    assert added == 1
    assert [row["id"] for row in fused] == ["first", "different-turn"]
