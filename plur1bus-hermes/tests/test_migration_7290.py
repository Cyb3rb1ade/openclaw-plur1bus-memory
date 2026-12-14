"""Offline ownership and review preservation across both legacy migration paths."""

import json
from unittest.mock import Mock
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.legacy_assets import stage_complete_assets
from plur1bus_hermes.migrate import _card_from_legacy, _copy_agent_cards
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.tombstone import build_tombstone, append_tombstone_to_registry
from plur1bus_hermes.validation import ValidationError
from plur1bus_hermes.workspace_migrate import _stage_agents, _workspace_card


def card(n=1, **extra):
    return {"id": str(UUID(int=n)), "type": "person", "confirmed": 0, "status": "active",
            "content": f"Example {n}", "vector": [0.1, 0.2], "createdAt": "2026-12-13T00:00:00Z", **extra}


@pytest.mark.parametrize("workspace", [True, False])
def test_imported_critical_state_is_decidable_and_imported_confirmation_is_not_lost(tmp_path, monkeypatch, workspace):
    snapshot, target = tmp_path / "snapshot", tmp_path / "staging"
    rows = [card(), card(2, confirmed=1), card(3, agentId="old", type="note", confirmed=1)]
    lancedb.connect(str(snapshot / "lancedb-namespaced" / "old")).create_table("memories", data=rows)
    if workspace:
        backend = Mock()
        backend.embed_many.side_effect = lambda batch: [[0.1, 0.2] for _ in batch]
        monkeypatch.setattr("plur1bus_hermes.workspace_migrate.EmbeddingBackend", lambda *_: backend)
        _stage_agents(snapshot, target, {"old": "new"}, {"embedding": {}}, 1)
    else:
        _copy_agent_cards(snapshot, target, "old", "new")
    domain = Plur1busDomain(target, "new")
    converted = {row["id"]: row for row in domain._memory_rows()}
    assert all(row["scopeKey"] == domain._scope_selector().scope_key for row in converted.values())
    assert converted[rows[1]["id"]]["confirmed"] is True
    pending = domain.critical_review_page()["items"]
    assert [item["id"] for item in pending] == [rows[0]["id"]]
    assert domain.review_critical(rows[0]["id"], "reject")["updated"]
    assert not domain.critical_review_page()["items"]


@pytest.mark.parametrize("claim", [
    {"scope": "workspace"}, {"scope": "user"}, {"scopeType": "chat"},
    {"scope": "agent-private", "sourceChatType": "group"},
    {"agentId": "other"}, {"storedBy": "other"}, {"ownerUserId": "someone"},
    {"sessionId": "agent:main:telegram:group:-1234"}, {"scopeKey": "unknown"},
    {"visibility": {"scope": "workspace_shared"}}, {"aclBindings": {"agentId": "other"}},
    {"scope": "agent-private", "aclBindings": {"scopeType": "workspace", "workspaceIdentity": "team"}},
])
def test_unbound_or_conflicting_source_never_defaults_to_private(claim):
    source = card(**claim)
    with pytest.raises(ValidationError):
        _card_from_legacy(source, "main")
    with pytest.raises(ValidationError):
        _workspace_card(source, "main", "main", [0.1, 0.2])


def test_canonical_group_does_not_become_private_or_visible_to_another_group(tmp_path):
    group = binding_from_scope("old", {"scopeType": "chat", "platform": "telegram", "chatId": "-123"})
    source = card(agentId="old", scopeKey=group.key, aclBindings=group.as_dict(), sourceChatType="group")
    converted = _workspace_card(source, "new", "old", [0.1, 0.2])
    domain = Plur1busDomain(tmp_path, "new")
    lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[converted])
    assert not domain.critical_review_page()["items"]
    for chat in ("-123", "-456"):
        owner = binding_from_scope("new", {"scopeType": "chat", "platform": "telegram", "chatId": chat})
        assert len(domain.critical_review_page(acl_bindings=owner.as_dict())["items"]) == int(chat == "-123")


def test_reject_unbound_share_before_embedding_or_writing_metadata(tmp_path, monkeypatch):
    backend = Mock()
    monkeypatch.setattr("plur1bus_hermes.workspace_migrate.EmbeddingBackend", lambda *_: backend)
    snapshot, staging = tmp_path / "snapshot", tmp_path / "staging"
    lancedb.connect(str(snapshot / "lancedb-namespaced" / "old")).create_table(
        "memories", data=[card(scope="workspace")])
    with pytest.raises(ValidationError):
        _stage_agents(snapshot, staging, {"old": "new"}, {"embedding": {}}, 1)
    backend.embed_many.assert_not_called()
    assert not (staging / "lancedb/new/metadata.lance").exists()


def test_legacy_neo_rejects_reassignment_of_foreign_or_ambiguous_shared_evidence(tmp_path):
    snapshot, staging = tmp_path / "snapshot", tmp_path / "staging"
    journal = snapshot / "lancedb-namespaced/_neo/workspaces/main"
    journal.mkdir(parents=True)
    records = [{"id": "own", "agentId": "main", "content": "own text"},
               {"id": "unknown", "content": "unattributed"},
               {"id": "other", "agentId": "other", "content": "foreign text"},
               {"id": "spoof", "agentId": "main", "origin": {"agentId": "other"}},
               {"id": "shared", "agentId": "main", "visibility": {"scope": "workspace_shared"}}]
    (journal / "turn-journal.jsonl").write_text("".join(json.dumps(r) + "\n" for r in records))
    (journal / "hook-state.json").write_text(json.dumps({"openEpisode": {"text": "foreign"}}))
    report = stage_complete_assets(snapshot, staging, {"main": "new"}, {"main": {}})
    domain = Plur1busDomain(staging, "new")
    rows = domain._read_jsonl(domain.neo_dir / "turn-journal.jsonl")
    assert [(item["id"], item["agentId"]) for item in rows] == [("own", "new")]
    assert report["neoRecordsExcluded"] == 4
    assert not list(domain.neo_dir.rglob("hook-state.json"))


def test_live_private_tombstone_prevents_workspace_metadata_and_embedding(tmp_path, monkeypatch):
    snapshot, staging, live = tmp_path / "snapshot", tmp_path / "staging", tmp_path / "target"
    source = card()
    lancedb.connect(str(snapshot / "lancedb-namespaced" / "old")).create_table("memories", data=[source])
    marker = build_tombstone(card={**source, "scope": "agent-private"}, agent_id="new")
    append_tombstone_to_registry(live, "new", {**marker, "status": "committed"})
    backend = Mock()
    backend.embed_many.return_value = [[0.1, 0.2]]
    monkeypatch.setattr("plur1bus_hermes.workspace_migrate.EmbeddingBackend", lambda *_: backend)
    report, _, _ = _stage_agents(snapshot, staging, {"old": "new"}, {"embedding": {}}, 1, tombstone_base=live)
    assert report[0]["cardsTombstoneBlocked"] == 1
    backend.embed_many.assert_not_called()
    assert report[0]["metadataPreserved"] == 0


@pytest.mark.parametrize("claim", [
    {"aclBindings": {"user": "unknown"}},
    {"aclBindings": {"chat": "-10007"}},
    {"source": {"chatType": "group"}},
    {"scope": "workspace", "workspaceIdentity": "team"},
    {"scope": "agent-private", "workspaceKey": "one", "workspaceId": "two"},
    {"sourceChatType": "unrecognized"},
])
def test_aliases_cannot_hide_a_shared_route(claim):
    with pytest.raises(ValidationError):
        _workspace_card(card(**claim), "target", "old", [0.2, 0.1])


def test_resume_reuses_valid_legacy_decisions_and_rejects_changed_ones(tmp_path, monkeypatch):
    snapshot, staging = tmp_path / "snapshot", tmp_path / "staging"
    backend = Mock()
    backend.embed_many.return_value = [[0.2, 0.1]]
    monkeypatch.setattr("plur1bus_hermes.workspace_migrate.EmbeddingBackend", lambda *_: backend)
    db = lancedb.connect(str(snapshot / "lancedb-namespaced" / "old"))
    source = db.create_table("memories", data=[card(epistemicStatus=""), card(2, epistemicStatus="observed")])
    args = (snapshot, staging, {"old": "new"}, {"embedding": {}}, 1)
    _stage_agents(*args)
    backend.embed_many.reset_mock()
    result, _, _ = _stage_agents(*args)
    assert result[0]["cardsResumed"] == 2
    backend.embed_many.assert_not_called()
    source.update(where=f"id = '{card()['id']}'", values={"confirmed": 1})
    with pytest.raises(ValidationError, match="staging ownership"):
        _stage_agents(*args)
    backend.embed_many.assert_not_called()


def test_resume_cannot_use_live_target_as_staging(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import workspace_migrate

    target = tmp_path / "live"
    target.mkdir()
    marker = target / "preserve"
    marker.write_text("owner data")
    monkeypatch.setattr(workspace_migrate, "run_dry_run", lambda _: {"status": "ready", "agentMap": {}})
    start = Mock(side_effect=RuntimeError("staging must not begin"))
    monkeypatch.setattr(workspace_migrate, "_stage_agents", start)
    options = SimpleNamespace(snapshot=str(tmp_path / "snapshot"), target=str(target), apply=True,
        source=str(tmp_path / "source"), resume_staging=str(target), log_file="", batch_size=1, config={})
    assert workspace_migrate.run_migrate(options)["status"] == "blocked"
    start.assert_not_called()
    assert list(target.iterdir()) == [marker] and marker.read_text() == "owner data"


def test_upstream_scalar_origin_is_provenance_not_an_owner_mapping():
    row = {"id": str(UUID(int=1)), "agentId": "main", "storedBy": "main", "origin": "dm",
           "scope": "agent-private", "text": "A private fact", "type": "memory",
           "confirmed": False, "vector": [0.1, 0.2], "status": "active"}
    assert _card_from_legacy(row, "main")["content"] == row["text"]
    assert _workspace_card(row, "main", "main", row["vector"])["content"] == row["text"]
    for origin in ("group", "bogus", 1, ["dm"]):
        with pytest.raises(ValidationError):
            _card_from_legacy({**row, "origin": origin}, "main")
    bound = binding_from_scope("main", {"scopeType": "chat", "platform": "telegram", "chatId": "-44"})
    assert _workspace_card({**row, "scope": "chat", "origin": "group", "aclBindings": bound.as_dict()},
                           "main", "main", row["vector"])["scopeKey"] == bound.key
