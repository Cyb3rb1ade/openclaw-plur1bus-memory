import json
from types import SimpleNamespace

import lancedb
import pytest

from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.runtime import Plur1busRuntime, RerankerBackend
from plur1bus_hermes.recall_origins import query_matched_excerpt


@pytest.fixture
def runtime(tmp_path):
    runtime = Plur1busRuntime.__new__(Plur1busRuntime)
    runtime._closed = False
    runtime._writer_route = SimpleNamespace(path=tmp_path)
    runtime.scope_binding = ScopeBinding("main")
    runtime.scope_key = runtime.scope_binding.scope_key
    runtime.agent_id = runtime.scope_binding.agent_id
    return runtime


def test_memory_expand_pages_only_safe_active_content_in_the_current_session(runtime):
    ids = [f"00000000-0000-4000-8000-00000000000{i}" for i in range(1, 7)]
    source = {"agentId": runtime.agent_id, "scopeKey": runtime.scope_key, "status": "active",
              "sessionId": "session-a", "epistemicStatus": "observed", "expiresAt": 0}
    text = "a" * 499 + "🙂" + "continued"
    records = [
        {**source, "id": ids[0], "content": text},
        {**source, "id": ids[1], "content": "other", "sessionId": "session-b"},
        {**source, "id": ids[2], "content": "archived", "status": "archived"},
        {**source, "id": ids[3], "content": "expired", "expiresAt": 1},
        {**source, "id": ids[4], "content": "invalidated", "epistemicStatus": "invalidated"},
        {**source, "id": ids[5], "content": "other scope", "agentId": "other"},
    ]
    lancedb.connect(str(runtime._writer_route.path)).create_table("memories", records)
    provider = Plur1busMemoryProvider({})
    provider._runtime = runtime
    provider._session_id = "session-a"
    first = json.loads(provider.handle_tool_call("memory_expand", {"id": ids[0], "maxChars": 500}))
    assert first["text"] == text[:500] and first["nextOffset"] == 500
    rest = runtime.expand_memory(ids[0], session_id="session-a", offset=500)
    assert rest["text"] == "continued" and rest["nextOffset"] is None
    for rejected in ids[1:]:
        assert runtime.expand_memory(rejected, session_id="session-a") is None
    assert runtime.expand_memory(ids[0], session_id="") is None
    with pytest.raises(ValueError, match="UUID"):
        runtime.expand_memory("invalid", session_id="session-a")
    assert not json.loads(provider.handle_tool_call("memory_expand", {"id": ids[0], "offset": True}))["ok"]


def test_memory_expand_neighbors_are_scoped_live_and_chronological(runtime):
    source = {"agentId": runtime.agent_id, "scopeKey": runtime.scope_key, "status": "active",
              "sessionId": "thread's-session", "epistemicStatus": "observed", "expiresAt": 0,
              "sourceRole": "user", "chunkGroupId": "", "sensitivity": "banal"}

    def row(number, hour, **extra):
        return {**source, "id": f"00000000-0000-4000-8000-00000000000{number}",
                "createdAt": f"2026-12-09T{hour:02d}:00:00+00:00", "content": f"message {number}", **extra}

    anchor = row(1, 15)
    records = [row(3, 16, sourceRole="assistant"), row(2, 14), anchor,
               row(4, 17, sessionId="another-session"), row(5, 15, status="archived"),
               row(6, 15, chunkGroupId="a-segment"), row(7, 16, sensitivity="confidential"),
               row(8, 15, scopeKey="separate-thread")]
    lancedb.connect(str(runtime._writer_route.path)).create_table("memories", records)
    result = runtime.expand_memory(anchor["id"], session_id=source["sessionId"], mode="neighbors")
    assert [entry["text"] for entry in result["neighbors"]] == ["message 2", "message 3"]


def test_excerpt_keeps_a_late_hit_and_its_value_within_the_reranker_limit():
    sentence = "The calibration code was confirmed. Its value is 49152 🙂."
    text = "Routine checks all passed. " * 120 + sentence
    result = query_matched_excerpt(text, "calibration", 400)
    assert result == "… " + sentence
    assert query_matched_excerpt("Calibration passed. " + text, "calibration", 400) is None
    assert RerankerBackend._rerank_document({"content": text}, "calibration", {"maxDocChars": 70}) == result
