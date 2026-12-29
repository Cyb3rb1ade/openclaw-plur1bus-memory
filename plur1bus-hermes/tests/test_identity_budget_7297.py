"""Multi-space recall must keep provenance and enforce independent stage budgets."""
from concurrent.futures import Future, ThreadPoolExecutor
from types import SimpleNamespace
from threading import Event

import pytest

from plur1bus_hermes import recall_identities as ids
from plur1bus_hermes.recall_origins import annotate_volatile_state, created_at_label
from plur1bus_hermes.runtime import Plur1busRuntime, RerankerBackend
from plur1bus_hermes.runtime_scheduler import AdmissionRejected
from test_multi_identity_recall import stores  # noqa: F401


def inline(fn, *args, **kwargs):
    future = Future()
    try:
        future.set_result(fn(*args, **kwargs))
    except Exception as error:
        future.set_exception(error)
    return future


def test_query_cutoff_includes_synchronous_admission_and_encoder_finish(monkeypatch):
    route = SimpleNamespace(name="writer", embedding_fingerprint="real", embedding_dimensions=2)
    router = ids.RecallIdentityRouter(route, [route], {}, None)
    now = [44.0]
    monkeypatch.setattr(ids, "time", SimpleNamespace(monotonic=lambda: now[0]))

    def embed(*_args, **_kwargs):
        now[0] += .8
        return [1.0, 2.0]

    assert router.query_vectors("q", "q", SimpleNamespace(embed=embed), inline, 44.4) == {}


def candidates():
    return [dict(id="same", _namespace=name, content=content, rrfScore=0.02, scopeKey="ok")
            for name, content in [("live", "one"), ("formal", "two"), ("older", "three")]]


def test_ranking_keeps_provider_order_completes_partial_results_and_preserves_original_rows():
    rows = candidates()

    def rank(query, data):
        assert query == "q" and len(data) == 2
        return [
            dict(data[1], rerankScore=0.3, content="untrusted", scopeKey="wrong"),
            dict(data[1], rerankScore=0.4), dict(data[0], rerankScore=0.8),
            dict(data[0], _fusionIndex=True, rerankScore=0.9),
        ]
    import time
    out = ids.rerank_fused("q", rows, rank, inline, time.monotonic() + 7, {}, limit=2)
    assert [row["content"] for row in out] == ["two", "one", "three"]
    assert [row["rerankScore"] for row in out] == [0.3, 0.3, 0]
    assert all(row["scopeKey"] == "ok" and "_fusionIndex" not in row for row in out)
    assert rows == candidates()


@pytest.mark.parametrize("failure", ["budget", "late", "busy", "bad", "error", "empty"])
def test_unusable_ranking_keeps_original_fusion(failure, monkeypatch):
    now = [123.]
    monkeypatch.setattr(ids, "time", SimpleNamespace(monotonic=lambda: now[0]))
    rows = candidates()

    def rank(_query, data):
        if failure == "late":
            now[0] += .601
            return [dict(data[1], rerankScore=1)]
        if failure == "error":
            raise ValueError("provider error")
        return [dict(data[1], _fusionIndex=-1, rerankScore=0.6),
                dict(data[1], rerankScore=float('nan'))] if failure == "bad" else []

    def submit(*args, **kwargs):
        if failure == "busy":
            raise AdmissionRejected("full")
        if failure == "budget":
            pytest.fail("an expired budget must not schedule the reranker")
        return inline(*args, **kwargs)

    end = 123. if failure == "budget" else 130.
    assert ids.rerank_fused("q", rows, rank, submit, end, {"timeoutSeconds": 45}) == rows


def test_timeout_keeps_fast_rows_even_when_provider_is_still_busy():
    waiting, release = Event(), Event()

    def rank(_query, rows):
        waiting.set()
        assert release.wait(4)
        return [dict(rows[1], rerankScore=0.5)]

    import time
    with ThreadPoolExecutor(1) as executor:
        try:
            rows = candidates()
            result = ids.rerank_fused("q", rows, rank, executor.submit, time.monotonic() + 1,
                                      {"timeoutMs": 80})
            assert waiting.is_set() and result == rows
        finally:
            release.set()


@pytest.mark.parametrize("automatic", [True, False])
def test_real_recall_routes_each_phase_with_its_own_budget(stores, monkeypatch, automatic):
    root, config, scope, _calls, _paths = stores
    config["reranker"] = {"provider": "local-transformers", "timeoutSeconds": 5}
    runtime = Plur1busRuntime(root, config, "a", scope=scope)
    original = runtime._recall_identities.query_vectors
    captured = []
    import time

    def observe(*args, **kwargs):
        captured.append(("encode", args[4] - time.monotonic()))
        return original(*args, **kwargs)

    def rank(_query, rows, **_kwargs):
        captured.append(("rank", len(rows)))
        return [dict(next(row for row in rows if row["_namespace"] == "archive"), rerankScore=0.9)]

    monkeypatch.setattr(runtime._recall_identities, "query_vectors", observe)
    monkeypatch.setattr(runtime._reranker, "rerank", rank)
    try:
        found = runtime.recall("a memory", automatic=automatic)
        assert captured and 0 < captured[0][1] <= 0.401
        assert captured[-1] == ("rank", 2)
        assert "archive scope" in found and "writer scope" in found and "Foreign secret" not in found
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("bad", [{"index": True, "score": 10}, {"index": 1, "score": False},
                                  {"index": 1, "score": float("inf")}, {"index": 1}])
def test_invalid_remote_score_or_index_is_not_a_ranking(tmp_path, monkeypatch, bad):
    import plur1bus_hermes.runtime as rt
    monkeypatch.setattr(rt, "_request_json",
                        lambda *_args, **_kwargs: {"results": [{"index": 0, "score": 0.6}, bad]})
    backend = RerankerBackend({"provider": "omlx", "model": "fake"}, tmp_path)
    rows = candidates()[:2]
    assert backend.rerank("query", rows) == rows


def test_volatile_claim_and_timestamp_use_the_same_local_date():
    row = {"createdAt": "2026-12-31T23:30:00Z"}
    output, marked = annotate_volatile_state("Zurzeit läuft v7.29.7", row, 1_900_000_000_000,
                                             {}, "Europe/Berlin")
    assert marked and "Stand 01.01.2027" in output
    assert "2027-01-01" in created_at_label(row, "Europe/Berlin")
