"""Exercise native full-text recall on real certified LanceDB shared pools."""

import time
from uuid import uuid4

import lancedb
from lancedb.index import FTS

from plur1bus_hermes.shared_pools import SharedPoolStore, SharedPrincipal


PRIMARY = "a" * 64
OTHER = "b" * 64


def card(content, **values):
    return {
        "id": str(uuid4()), "content": content, "status": "active",
        "vector": [0.2, 0.3], "epistemicStatus": "observed", "sensitivity": "",
        "visibility": {"recallable": True, "promptInjectable": True},
        **values,
    }


def store_at(root, *, workspace="test team", user="owner", fingerprint=PRIMARY, width=2):
    return SharedPoolStore(root, SharedPrincipal(workspace, "cli", "account", user),
                           embedding_fingerprint=fingerprint, embedding_dimensions=width)


def share(store, text, *, user_scope=False, fingerprint=PRIMARY, **values):
    return store.copy(card(text, **values), source_agent="alpha", user_scope=user_scope,
                      embedding_fingerprint=fingerprint)


def table_at(store, user_scope=False, fingerprint=PRIMARY):
    return lancedb.connect(str(store._path(user_scope))).open_table(store._table_name(fingerprint))


def index(table):
    table.create_index("content", config=FTS(stem=False, remove_stop_words=False))


def test_bm25_only_opens_certified_index_and_keeps_independent_pool_ranks(tmp_path):
    store = store_at(tmp_path)
    share(store, "Atlas workspace instructions")
    share(store, "Atlas user instructions", user_scope=True)
    share(store, "Atlas legacy text", fingerprint=None)
    share(store, "Atlas incompatible same-width text", fingerprint=OTHER)
    foreign = store_at(tmp_path, workspace="other workspace")
    share(foreign, "Atlas not our workspace")
    index(table_at(foreign))
    another_user = store_at(tmp_path, user="someone else")
    share(another_user, "Atlas not our user", user_scope=True)
    index(table_at(another_user, user_scope=True))

    workspace = table_at(store)
    user = table_at(store, user_scope=True)
    assert store.recall_bm25_rows("atlas", 1) == []
    assert workspace.list_indices() == []
    index(workspace)
    index(user)
    index(table_at(store, fingerprint=None))
    index(table_at(store, fingerprint=OTHER))

    matches = store.recall_bm25_rows("atlas", 1)
    assert [(row["_namespace"], row["content"]) for row in matches] == [
        ("workspace-shared", "Atlas workspace instructions"),
        ("user-shared", "Atlas user instructions"),
    ]
    assert all(row["embeddingFingerprint"] == PRIMARY and len(row["vector"]) == 2
               and "_distance" not in row and "_score" not in row for row in matches)
    assert store_at(tmp_path, width=3).recall_bm25_rows("atlas", 10) == []
    assert store_at(tmp_path, fingerprint=None).recall_bm25_rows("atlas", 10) == []
    assert store.recall_bm25_rows("atlas", 0) == []
    assert store.recall_bm25_rows('atlas "unsafe query expression"', 10) == []
    assert store.recall_bm25_rows("atlas", 10, deadline=time.monotonic() - 1) == []
    assert {row["content"] for row in store.recall_lexical_rows("Atlas", 10)} == {
        "Atlas legacy text", "Atlas incompatible same-width text",
    }


def test_bm25_enforces_current_scope_lifecycle_and_visibility(tmp_path):
    store = store_at(tmp_path)
    share(store, "Atlas valid signed copy", validFrom=20, validUntil=110)
    share(store, "Atlas future claim", validFrom=150)
    share(store, "Atlas ended claim", validUntil=80)
    share(store, "Atlas expired claim", expiresAt=50)
    share(store, "Atlas archived claim", status="archived")
    share(store, "Atlas invalidated claim", epistemicStatus=" INVALIDATED ")
    share(store, "Atlas denied injection", visibility={"recallable": True, "promptInjectable": False})
    share(store, "Atlas denied recall", visibility={"recallable": False, "promptInjectable": True})
    tagged = share(store, "Atlas wrong row fingerprint")
    shared_scope = share(store, "Atlas wrong row scope")
    principal = share(store, "Atlas wrong row principal")
    sensitive = share(store, "Atlas restricted after sharing")
    missing = share(store, "Atlas absent ownership receipt")
    stale = card("Atlas old signed copy")
    store.copy(stale, source_agent="alpha", embedding_fingerprint=PRIMARY)
    store.copy({**stale, "content": "Atlas copied to new identity"}, source_agent="alpha",
               embedding_fingerprint=OTHER)

    table = table_at(store)
    for item, changes in (
        (tagged, {"embeddingFingerprint": OTHER}),
        (shared_scope, {"sharedScope": "user"}),
        (principal, {"principalHash": "foreign"}),
        (sensitive, {"sensitivity": "confidential"}),
    ):
        table.update(where=f"id = '{item['id']}'", values=changes)
    store._receipt_path(store._path(False), missing["id"]).unlink()
    index(table)

    matches = store.recall_bm25_rows("atlas", 10, valid_at=100, now_ms=100)
    assert [row["content"] for row in matches] == ["Atlas valid signed copy"]


def test_bm25_deadline_prevents_second_pool_after_native_search(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import lexical_arm, shared_pools

    store = store_at(tmp_path)
    share(store, "Atlas workspace entry")
    share(store, "Atlas user entry", user_scope=True)
    index(table_at(store))
    index(table_at(store, user_scope=True))
    clock = [0.0]
    calls = []
    native_search = lexical_arm.search_lexical_index

    def search_then_expire(table, text, where, limit):
        calls.append(limit)
        rows = native_search(table, text, where, limit)
        assert rows and rows[0]["content"] == "Atlas workspace entry"
        clock[0] = 3.0
        return rows

    monkeypatch.setattr(shared_pools, "time", SimpleNamespace(monotonic=lambda: clock[0]))
    monkeypatch.setattr(lexical_arm, "search_lexical_index", search_then_expire)
    assert store.recall_bm25_rows("atlas", 1_000, now_ms=100, deadline=2.0) == []
    assert calls == [200]
