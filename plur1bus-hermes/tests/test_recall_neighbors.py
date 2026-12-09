import time
from concurrent.futures import ThreadPoolExecutor

from plur1bus_hermes.recall_neighbors import find_recall_neighbors


def row(card_id, time_offset, **values):
    return {"id": card_id, "_namespace": "private", "sessionId": "thread",
            "createdAt": 1_800_000_000_000 + time_offset, "sourceRole": "user",
            "sourceTurnId": card_id, **values}


def test_bundled_neighbors_pass_through_scope_gate_and_omit_truncated_reads():
    anchors = [row("anchor-1", 0, sourceTurnId="origin"), row("anchor-2", 6_000)]
    candidates = [row("prev", -2_000), row("secret", -200, hidden=True), row("next", 2_000),
                  row("same-origin", 20, sourceTurnId="origin"), row("later", 8_000),
                  row("unproven", -10, sourceTurnId="")]
    candidates.append({**row("wrong-origin", -100), "sessionId": "other"})
    calls = []

    def search(namespace, session, windows, limit):
        calls.append((namespace, session, windows, limit))
        return candidates

    allow = lambda item: not item.get("hidden")
    with ThreadPoolExecutor() as executor:
        def find(searcher):
            return find_recall_neighbors(anchors, {"enabled": True}, executor, searcher,
                                         allow, time.monotonic() + 2)

        assert [hit["id"] for hit in find(search)] == ["prev", "next", "later"]
        assert len(calls) == 1
        assert calls[0][:2] == ("private", "thread")
        assert len(calls[0][2]) == 2
        assert find(lambda *args: candidates * args[-1]) == []


def test_conversation_index_maintenance_targets_only_missing_indexes(tmp_path):
    import lancedb
    from lancedb.index import BTree

    from plur1bus_hermes.fts_index_maintenance import (
        _ensure_conversation_indexes, conversation_indexes_enabled,
    )

    assert conversation_indexes_enabled({})
    assert not conversation_indexes_enabled({"setupProfile": "safe"})
    assert not conversation_indexes_enabled({"recall": {
        "scopeArm": False, "neighborExpansion": {"enabled": "true"},
    }})
    assert conversation_indexes_enabled({"recall": {"scopeArm": {"enabled": True}}})
    db = lancedb.connect(tmp_path)
    table = db.create_table("memories", [{"sessionId": "thread", "createdAt": "2026-12-09", "content": "text"}])
    table.create_index("sessionId", config=BTree(), name="existing_session_index")
    assert _ensure_conversation_indexes(table) == {"status": "built", "columns": ["createdAt"]}
    assert _ensure_conversation_indexes(table) == {"status": "no-changes", "columns": []}
    assert {index.name for index in table.list_indices()} == {"existing_session_index", "plur1bus_createdAt_btree"}
