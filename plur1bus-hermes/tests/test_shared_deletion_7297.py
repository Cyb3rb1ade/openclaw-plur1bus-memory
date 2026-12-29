"""Explicit shared copies keep their exact private origin and current deletion guard."""
import uuid

import lancedb
import pytest

from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.shared_pools import SharedPoolStore, SharedPrincipal
from plur1bus_hermes.tombstone import append_tombstone_to_registry, build_tombstone

MODEL = "b" * 64
ID = str(uuid.uuid4())


def card(agent="alpha", chat=""):
    binding = ScopeBinding(agent, scope_type="chat" if chat else "agent-private",
                           platform="telegram" if chat else "", chat_id=chat)
    return {"id": ID, "agentId": agent, "content": f"Parcel {agent} {chat}", "status": "active",
            "scopeType": binding.scope_type, "scopeKey": binding.scope_key, "ownerKey": binding.owner_key,
            "ownerPlatform": binding.platform, "chatScope": chat, "epistemicStatus": "observed", "vector": [0.2, 0.4]}


def store_at(root):
    return SharedPoolStore(root, SharedPrincipal("docs", "telegram", "", "owner"),
                           embedding_fingerprint=MODEL, embedding_dimensions=2)


@pytest.mark.parametrize("user_scope", [True, False])
def test_same_id_distinct_owners_and_forgotten_source(tmp_path, user_scope):
    store = store_at(tmp_path)
    originals = [card(), card("beta"), card("alpha", "one"), card("alpha", "two")]
    copies = [store.copy(source, source_agent=source["agentId"], embedding_fingerprint=MODEL, user_scope=user_scope)
              for source in originals]
    assert len({c["id"] for c in copies}) == 4
    forgotten = originals[2]
    append_tombstone_to_registry(tmp_path, "alpha", build_tombstone(card=forgotten, agent_id="alpha"))
    expected = {row["content"] for row in originals if row != forgotten}
    assert {r["content"] for r in store.recall_rows([0.2, 0.4], 10)} == expected
    assert {r["content"] for r in store.recall_lexical_rows("Parcel", 10, include_compatible=True)} == expected
    with pytest.raises(ValueError):
        store.copy(forgotten, source_agent="alpha", embedding_fingerprint=MODEL, user_scope=user_scope)


def test_registry_unavailable_hides_only_affected_copies(tmp_path):
    store = store_at(tmp_path)
    for agent in ["alpha", "beta"]:
        store.copy(card(agent), source_agent=agent, embedding_fingerprint=MODEL)
    (tmp_path / "_tombstones").mkdir()
    (tmp_path / "_tombstones" / "alpha.jsonl").write_text("damaged\n")
    assert [r["agentId"] for r in store.recall_rows([0.2, 0.4], 10)] == ["beta"]


def test_duplicate_shared_copy_never_turns_into_multiple_updates(tmp_path):
    store = store_at(tmp_path)
    store.copy(card(), source_agent="alpha")
    db = lancedb.connect(str(store._path(False)))
    table = db.open_table("memories")
    table.add(table.to_arrow())
    before = table.to_arrow().to_pylist()
    with pytest.raises(ValueError):
        store.copy(dict(card(), content="overwritten"), source_agent="alpha")
    assert db.open_table("memories").to_arrow().to_pylist() == before


def test_adopt_only_matching_legacy_copy_and_reject_forged_source(tmp_path):
    store = store_at(tmp_path)
    path = store._path(False)
    original = str(uuid.uuid5(uuid.NAMESPACE_URL, f"plur1bus:workspace:{path}:{ID}"))
    legacy = dict(card(), id=original, sharedScope="workspace", originId=ID, originAgent="alpha",
                  principalHash=store.principal.workspace_key, validFrom=0, validUntil=0, expiresAt=0)
    path.mkdir(parents=True)
    lancedb.connect(str(path)).create_table("memories", [legacy])
    assert store.copy(card(), source_agent="alpha")["id"] == original
    assert store.copy(card("beta"), source_agent="beta")["id"] != original
    with pytest.raises(ValueError):
        store.copy(card(), source_agent="beta")
    with pytest.raises(ValueError):
        store.copy(dict(card(), status="deleted"), source_agent="alpha")


def test_direct_shared_read_is_blocked_until_restore_finishes(tmp_path):
    from plur1bus_hermes.restore_guard import restore_guard_path

    store = store_at(tmp_path)
    store.copy(card(), source_agent="alpha", embedding_fingerprint=MODEL)
    restore_guard_path(tmp_path).write_text("{}")
    with pytest.raises(RuntimeError, match="unfinished"):
        store.recall_rows([0.2, 0.4], 10)
    with pytest.raises(RuntimeError, match="unfinished"):
        store.recall_lexical_rows("Parcel", 10, include_compatible=True)
    with pytest.raises(RuntimeError, match="unfinished"):
        store.recall_bm25_rows("parcel", 10)


def test_duplicate_high_level_share_and_stale_domain_rejected_before_publish(tmp_path):
    from plur1bus_hermes.domain import Plur1busDomain

    domain = Plur1busDomain(tmp_path, "alpha")
    db = lancedb.connect(str(tmp_path / "lancedb/alpha"))
    table = db.create_table("memories", [card(), dict(card(), status="deleted")])
    with pytest.raises(ValueError):
        domain.share_memory(table, ID, acl_bindings=ScopeBinding("alpha").as_dict())
    table.delete("status = 'deleted'")
    domain._current_knowledge_writer_identity = lambda: ("new", "generation", "different")
    with pytest.raises(ValueError):
        domain.share_memory(table, ID, acl_bindings=ScopeBinding("alpha").as_dict())
    assert not (tmp_path / ".plur1bus-shared").exists()
