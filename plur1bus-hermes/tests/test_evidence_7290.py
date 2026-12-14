"""Hermes retrieval, promotion, and review all consume the canonical decision."""
from datetime import datetime, timedelta, timezone
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes import critical
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.durable_merge import build_proposal
from plur1bus_hermes.knowledge import is_eligible


def row(domain, n, **fields):
    scope = domain._scope_selector()
    return {
        "id": str(UUID(int=n)), "agentId": domain.agent_id,
        "scopeKey": scope.scope_key, "scopeType": scope.scope_type,
        "aclBindings": scope.acl_bindings, "content": f"Never forget fact number {n} for tomorrow",
        "sourceRole": "user", "type": "observation", "status": "active",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "confirmed": False, "epistemicStatus": "observed", "vector": [1.0, 0.0],
        **fields,
    }


@pytest.mark.parametrize("value,accepted", [
    (None, False), (0, False), (False, False), ("0", False), ("false", False),
    ("other", False), (" 1 ", True), (" True ", True), (1, True), (True, True),
])
def test_unconfirmed_type_and_automation_gate_share_the_decision(value, accepted):
    card = {"status": "active", "type": "person", "confirmed": value}
    assert critical.is_withheld_from_recall(card) is not accepted
    assert critical.can_use_for_automation(card) is accepted


@pytest.mark.parametrize("status", ["pending_review", "demoted", "tombstoned", "archived", "deleted",
                                    "superseded", "pruned", "invalidated"])
def test_hard_stops_apply_to_neo_and_lance(status):
    assert critical.is_withheld_from_recall({"plur1bus_status": status})
    assert not critical.can_use_for_automation({"status": status})
    assert critical.is_withheld_from_recall({"hardDeleted": True})


@pytest.mark.parametrize("true,false", [(1, 0), (True, False), (" TRUE ", "false")])
def test_sql_gate_runs_before_limit_and_matches_python(true, false, tmp_path):
    db = lancedb.connect(str(tmp_path / "gate"))
    table = db.create_table("memories", data=[
        {"id": "1", "type": "person", "confirmed": false},
        {"id": "2", "type": "gesundheit", "confirmed": true},
        {"id": "3", "type": "fact", "confirmed": false},
    ])
    where = critical.critical_recall_clause(set(table.schema.names))
    assert [r["id"] for r in table.search().where(where).limit(2).to_list()] == ["2", "3"]
    older = db.create_table("older", data=[{"id": "4", "type": "person"}, {"id": "5", "type": "note"}])
    legacy = critical.critical_recall_clause(set(older.schema.names))
    assert [r["id"] for r in older.search().where(legacy).limit(1).to_list()] == ["5"]
    assert critical.critical_recall_clause({"id"}) == ""


@pytest.mark.parametrize("state", [{"status": "conflict"}, {"epistemicStatus": "disputed"}])
def test_conflicts_remain_readable_but_never_automated(state):
    first = {"id": "first", "type": "fact", "importance": 1.0,
             "content": "Approve the maintenance window next Monday", **state}
    second = {"id": "next", "content": "The owner must review that window"}
    assert not critical.is_withheld_from_recall(first)
    assert not critical.can_use_for_automation(first)
    assert not is_eligible(first, {"factQuality": 1.0}, 0.5)
    merged = first["content"] + "\n" + second["content"]
    assert build_proposal("main", first, second, merged) is None
    assert build_proposal("main", second, first, merged) is None


def test_chunk_coverage_requires_one_whole_with_matching_identity():
    common = {"sourceTurnId": "same", "agentId": "main", "scopeKey": "here",
              "sourceMessageId": "one", "sourceRole": "user", "content": "Example"}
    part = {**common, "id": "part", "chunkGroupId": "group"}
    whole = {**common, "id": "full"}
    assert critical.find_covered_chunk_ids([part, whole]) == {"part"}
    for other in ({"scopeKey": "there"}, {"agentId": "foreign"}, {"sourceRole": "assistant"},
                  {"sourceMessageId": "two"}, {"status": "conflict"}, {"epistemicStatus": "disputed"}):
        assert not critical.find_covered_chunk_ids([part, {**whole, **other}])
    assert not critical.find_covered_chunk_ids([part, whole, {**whole, "id": "another"}])


@pytest.mark.parametrize("decision", ["accept", "reject"])
@pytest.mark.parametrize("confirmed", [False, 0, "0"])
def test_review_accepts_legacy_confirmation_types(tmp_path, decision, confirmed):
    domain = Plur1busDomain(tmp_path, "main")
    card = row(domain, 1, type="person", confirmed=confirmed)
    lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[card])
    result = domain.review_critical(card["id"], decision)
    assert result["updated"], result
    current = domain._memory_rows()[0]
    assert critical.is_confirmed(current["confirmed"])
    assert current["type"] == ("person" if decision == "accept" else "note")
    assert not critical.is_withheld_from_recall(current)


def test_unanswered_expiry_rechecks_exact_classification(tmp_path, monkeypatch):
    domain = Plur1busDomain(tmp_path, "main")
    age = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
    card = row(domain, 1, type="person", createdAt=age)
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[card])
    original = domain.critical_review_page

    def change_type(*args, **kwargs):
        page = original(*args, **kwargs)
        if kwargs.get("older_than_ms"):
            table.update(where="type = 'person'", values={"type": "gesundheit"})
        return page

    monkeypatch.setattr(domain, "critical_review_page", change_type)
    assert domain.auto_accept_stale_criticals()["count"] == 0
    assert domain._memory_rows()[0]["type"] == "gesundheit"


def test_rule_classification_holds_whole_and_chunks_even_with_no_push_budget(tmp_path):
    domain = Plur1busDomain(tmp_path, "main", {"criticalPush": {"maxPerDay": 0}})
    full = row(domain, 1, sourceTurnId="turn", chunkGroupId="",
               content="Never forget the schedule. Another sentence.")
    part = row(domain, 2, sourceTurnId="turn", chunkGroupId="group", content="Another sentence.")
    normal = row(domain, 3, sourceTurnId="other", chunkGroupId="", content="Ordinary text")
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[part, full, normal])
    result = domain.classify_recent_criticals(table)
    assert result["skippedChunks"] == 1
    assert {r["id"] for r in domain.critical_review_page()["items"]} == {full["id"], part["id"]}
    assert [r["id"] for r in domain._memory_rows() if not critical.is_withheld_from_recall(r)] == [normal["id"]]
    assert domain.limit_critical_notifications(domain.critical_review_page()["items"]) == []


def test_scoped_neo_filters_contradictory_stamps_in_the_owner_partition(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    selector = domain._scope_selector(acl_bindings={"scopeType": "workspace", "workspaceIdentity": "here"})
    directory = domain._scope_neo_dir(selector)
    for stamp in ({"agentId": "other"}, {"visibility": {"scope": "workspace", "workspaceIdentity": "there"}},
                  {"scopeType": "user"}, {"aclBindings": {"agentId": "other"}},
                  {"ownerKey": "wrong"}, {"scopeKey": "other"}, {"aclBindings": "broken"}, {}):
        domain._append_jsonl(directory / "sample.jsonl", {
            "agentId": "main", "scopeKey": selector.scope_key, "text": "foreign" if stamp else "own", **stamp,
        })
    assert [item["text"] for item in domain._scoped_jsonl(domain.neo_dir, directory, "sample.jsonl", selector)] == ["own"]


def test_disputed_and_pending_rows_cannot_drive_maintenance(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    cards = [row(domain, n, content="Duplicate", **extra) for n, extra in enumerate((
        {"type": "person"}, {"epistemicStatus": "disputed"}, {}, {}, {},
    ), 1)]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=cards)
    selector = domain._scope_selector()
    journal = domain.neo_dir / "contradiction-disclosure.jsonl"
    pair = {"newMemoryId": cards[2]["id"], "existingMemoryId": cards[3]["id"],
            "status": "requires_review", "scopeKey": selector.scope_key, "agentId": "main"}
    domain._append_jsonl(journal, pair)
    domain._append_jsonl(journal, {**pair, "agentId": "foreign", "status": "resolved"})
    assert domain._conflicted_ids(selector) == {cards[2]["id"], cards[3]["id"]}
    assert domain.run_dreaming(table)["activatedMemoryIds"] == [cards[4]["id"]]
    report = domain.run_consolidation(table)
    assert report["duplicateGroups"] == [] and report["pendingMergeReviews"] == 0
    domain._append_jsonl(journal, {**pair, "status": "resolved"})
    assert not domain._conflicted_ids(selector)


def test_echo_omits_unverified_or_foreign_evidence(tmp_path):
    domain = Plur1busDomain(tmp_path, "main", {"dreamEcho": {"enabled": True}})
    selector = domain._scope_selector()
    for extra in ({}, {"agentId": "other"}, {"visibility": {"agentId": "other", "scope": "agent-private"}},
                  {"type": "person"}, {"epistemicStatus": "disputed"}):
        domain._append_jsonl(domain.neo_dir / "dream-echo.jsonl", {
            "agentId": "main", "scopeKey": selector.scope_key, "createdAt": datetime.now(timezone.utc).isoformat(),
            "text": "foreign" if extra else "own", **extra,
        })
    for flag in (None, False, True):
        blocks = domain.cognitive_prompt_blocks(verified_owner_dm=flag, acl_bindings=selector.acl_bindings)
        assert ("own" in "".join(blocks)) is (flag is True)
        assert "foreign" not in "".join(blocks)


def test_cached_edges_require_both_matching_endpoints(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    selector = domain._scope_selector()
    stamp = {"scope": "agent-private", "agentId": "main", "schemaVersion": 1,
             "workspaceIdentity": "", "ownerUserId": ""}
    bound = {"ownershipStatus": "bound", "sourceOwnership": stamp, "targetOwnership": stamp,
             "ownership": {"source": stamp, "target": stamp}}
    foreign = {**stamp, "agentId": "foreign"}
    for name, extra in [
        ("other", {"targetOwnership": foreign, "ownership": {"source": stamp, "target": foreign}}),
        ("partial", {"targetOwnership": None}), ("nested-missing", {"ownership": {}}),
        ("visibility", {"visibility": {"scope": "user", "ownerUserId": "other"}}), ("own", {}),
    ]:
        domain._append_jsonl(domain.neo_dir / "memory-graph.jsonl", {
            "agentId": "main", "scopeKey": selector.scope_key, "source": "seed", "target": name,
            "type": "semantic", "strength": 0.7, **bound, **extra,
        })
    for _ in range(2):
        assert domain._graph_neighbor_ids({"seed"}) == {"own"}


def test_hydration_rechecks_ownership_and_lifecycle_before_limit(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    cards = [row(domain, n, expiresAt=expires, **extra) for n, (expires, extra) in enumerate((
        (0, {"type": "person"}), (0, {"epistemicStatus": "disputed"}), (1, {}),
        (0, {"aclBindings": {"agentId": "intruder"}}), (0, {}),
    ), 1)]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=cards)
    kept = domain._hydrate_ids(table, {item["id"] for item in cards}, 1)
    assert [item["id"] for item in kept] == [cards[-1]["id"]]


def test_proactive_and_reflection_consume_only_owned_activity(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    selector = domain._scope_selector()
    stamp = {"scopeKey": selector.scope_key, "agentId": "main"}
    for i, extra in enumerate(({"agentId": "other"}, {"type": "person"}, {"epistemicStatus": "disputed"},
                               {"aclBindings": {"userId": "other"}})):
        domain._append_jsonl(domain.neo_dir / "turn-journal.jsonl", {
            **stamp, "id": str(i), "role": "user", "content": "common repeated pattern", **extra,
        })
        domain._append_jsonl(domain.neo_dir / "open-threads.jsonl", {
            **stamp, "id": str(i), "text": "later reminder", "status": "open",
            "createdAt": (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat(), **extra,
        })
        domain._append_jsonl(domain.workspace_dir / ".adaptive-learning/feedback-log.jsonl",
                             {**stamp, "feedback": "incorrect", **extra})
    domain.record_feedback(str(UUID(int=1)), "useful")
    assert domain.run_meta_reflection()["feedbackCount"] == 1
    assert domain.run_afterthought()["skipped"]
    assert domain.proactive_check()["skipped"]
    assert not domain.proactive_messages()


def test_gc_and_encoding_avoid_pending_disputed_and_core_cards(tmp_path):
    import json
    from unittest.mock import Mock
    from plur1bus_hermes.encoding_job import run_encoding

    domain = Plur1busDomain(tmp_path, "main")
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"importance": 0.67}
    domain.set_llm_backend(backend)
    cards = [row(domain, n, **extra) for n, extra in enumerate((
        {"type": "person"}, {"epistemicStatus": "disputed"}, {}, {},
    ), 1)]
    db = lancedb.connect(str(domain._metadata_path))
    table = db.create_table("memories", data=cards)
    db.create_table("metadata", data=[{
        "id": card["id"], "agentId": "main", "scopeKey": card["scopeKey"], "metadataJson": json.dumps({
            "text": card["content"], "importanceStatus": "pending", "expiresAt": 100,
            "scopeKey": card["scopeKey"], "aclBindings": card["aclBindings"],
            "memoryClass": "core" if i == 2 else "standard",
        }),
    } for i, card in enumerate(cards)])
    run_encoding(domain, table)
    assert backend.complete_json.call_count == 2
    assert domain.run_gc(table, now_ms=200)["count"] == 1
    assert [c["id"] for c in domain._memory_rows() if c["status"] == "archived"] == [cards[3]["id"]]


def test_hourly_jobs_expire_both_review_queues_with_push_off(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock
    from plur1bus_hermes.jobs import run_jobs
    from plur1bus_hermes import owner_review

    config = {"criticalPush": {"enabled": False}, "experience": {"level": "basic"}}
    domain = Plur1busDomain(tmp_path, "main", config)
    stale = row(domain, 1, type="person", createdAt=(datetime.now(timezone.utc) - timedelta(hours=25)).isoformat())
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[stale])
    expire = Mock(return_value=3)
    monkeypatch.setattr(owner_review, "expire_reviews", expire)
    runtime = SimpleNamespace(_domain=domain, _table=lambda **kw: (table, False), shutdown=lambda **kw: None)
    result = run_jobs(tmp_path, config, "main", "hourly", runtime_factory=lambda *a: runtime)
    assert result["results"]["criticalAutoAccept"]["expired"] == [stale["id"]]
    assert result["results"]["ownerReviewExpiry"]["count"] == 3
    assert expire.call_count == 1
    assert domain._memory_rows()[0]["type"] == "note"


def test_capture_is_hidden_then_retrievable_after_24h_without_auto_confirmation(tmp_path, monkeypatch):
    from plur1bus_hermes.runtime import Plur1busRuntime

    runtime = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2}, "reranker": {"enabled": False},
                                        "merging": {"enabled": False}}, "main")
    try:
        runtime._embedding.embed = lambda _text, purpose="passage": [0.1, 0.2]
        domain = runtime._domain
        text = "Never forget the early November appointment"
        key = runtime._remember(text, "one", "user")
        assert critical.is_pending_critical_review(domain._memory_rows()[0])
        assert text not in runtime.recall("November appointment")
        created = domain._critical_timestamp(domain._memory_rows()[0]["createdAt"])
        monkeypatch.setattr("plur1bus_hermes.domain._now_ms", lambda: created + 86_399_999)
        assert not domain.auto_accept_stale_criticals()["count"]
        monkeypatch.setattr("plur1bus_hermes.domain._now_ms", lambda: created + 86_400_000)
        assert domain.auto_accept_stale_criticals()["expired"] == [key]
        assert domain._memory_rows()[0]["type"] == "note"
        assert text in runtime.recall("November appointment")
    finally:
        runtime.shutdown()


def test_expiry_reads_only_pending_rows_without_fetching_all_vectors(tmp_path, monkeypatch):
    domain = Plur1busDomain(tmp_path, "main")
    age = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
    waiting = row(domain, 1, type="person", createdAt=age)
    cards = [row(domain, n) for n in range(2, 510)] + [waiting]
    lancedb.connect(str(domain._metadata_path)).create_table("memories", data=cards)
    monkeypatch.setattr(domain, "_memory_rows", lambda: pytest.fail("full vector scan"))
    monkeypatch.setattr(domain, "_metadata_rows", lambda: pytest.fail("full metadata scan"))
    assert domain.auto_accept_stale_criticals() == {"expired": [waiting["id"]], "count": 1}


def test_duplicate_pending_identity_and_conflicting_ownership_never_mutate(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    first = row(domain, 1, type="person", ownerKey=domain._scope_selector().binding.owner_key)
    wrong = row(domain, 2, type="person", ownerKey="invalid-owner-key")
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[first, first, wrong])
    for key in (first["id"], wrong["id"]):
        assert not domain.review_critical(key, "reject")["updated"]
    assert all(c["type"] == "person" and not c["confirmed"] for c in domain._memory_rows())


def test_changed_created_at_between_stale_validation_and_commit_does_not_lapse(tmp_path, monkeypatch):
    domain = Plur1busDomain(tmp_path, "main")
    age = (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat()
    card = row(domain, 1, type="person", createdAt=age)
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[card])
    original = table.update

    def update(**kwargs):
        original(where="type = 'person'", values={"createdAt": datetime.now(timezone.utc).isoformat()})
        return original(**kwargs)

    monkeypatch.setattr(table, "update", update)
    monkeypatch.setattr(domain, "_memory_table", lambda: table)
    assert domain.auto_accept_stale_criticals()["count"] == 0
    assert domain._memory_rows()[0]["type"] == "person"


def test_dynamics_checks_canonical_decisions_even_when_metadata_lags(tmp_path, monkeypatch):
    import json

    domain = Plur1busDomain(tmp_path, "main")
    cards = [row(domain, n, **extra) for n, extra in enumerate((
        {"type": "person"}, {"epistemicStatus": "disputed"}, {}, {},
    ), 1)]
    db = lancedb.connect(str(domain._metadata_path))
    db.create_table("memories", data=cards)
    metadata = db.create_table("metadata", data=[{
        "id": card["id"], "agentId": "main", "scopeKey": card["scopeKey"], "metadataJson": json.dumps({
            "text": card["content"], "status": "active", "type": "observation",
            "scopeKey": card["scopeKey"], "aclBindings": card["aclBindings"],
            "memoryStrength": 1.0, "halfLifeDays": 30, "lastDynamicsAt": 1_700_000_000_000,
        }),
    } for card in cards])
    domain._append_jsonl(domain.neo_dir / "contradiction-disclosure.jsonl", {
        "agentId": "main", "scopeKey": cards[0]["scopeKey"], "status": "requires_review",
        "newMemoryId": cards[2]["id"], "existingMemoryId": str(UUID(int=99)),
    })
    before = {r["id"]: r["metadataJson"] for r in metadata.to_arrow().to_pylist()}
    monkeypatch.setattr("plur1bus_hermes.domain._now_ms", lambda: 1_700_086_400_000)
    result = domain.run_dynamics()
    after = {r["id"]: r["metadataJson"] for r in domain._metadata_rows()}
    assert result["complete"] and after[cards[3]["id"]] != before[cards[3]["id"]]
    assert all(after[card["id"]] == before[card["id"]] for card in cards[:3])


def test_neo_legacy_replay_prefers_partition_and_cannot_suppress_another_owner(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    selector = domain._scope_selector(acl_bindings={"scopeType": "workspace", "workspaceIdentity": "here"})
    directory = domain._scope_neo_dir(selector)
    base = {"agentId": "main", "scopeKey": selector.scope_key, "id": "turn", "sessionId": "same"}
    name = "turn-journal.jsonl"
    domain._append_jsonl(domain.neo_dir / name, {**base, "content": "legacy"})
    domain._append_jsonl(directory / name, {**base, "content": "current"})
    for key, claim in [("origin", {"ownerId": "stranger"}), ("origin", {"agentId": "foreign"}),
                       ("workspaceKey", "another-workspace"), ("visibility", {"scope": "unrecognized"})]:
        domain._append_jsonl(directory / name, {**base, "id": key, "content": "foreign", key: claim})
    domain._append_jsonl(domain.neo_dir / name, {**base, "id": "other-turn", "content": "current"})
    entries = domain._scoped_jsonl(domain.neo_dir, directory, name, selector)
    assert [(item["id"], item["content"]) for item in entries] == [("other-turn", "current"), ("turn", "current")]


def test_identical_turns_in_distinct_agents_have_independent_receipts_and_episodes(tmp_path):
    capture_id = str(UUID(int=17))
    turn_ids, episode_ids = set(), set()
    for agent in ("first", "second"):
        domain = Plur1busDomain(tmp_path, agent)
        for _ in range(2):
            domain.on_turn("Repeated private text", "Understood", "same-session", capture_id=capture_id)
        rows = domain._read_jsonl(domain.neo_dir / "turn-journal.jsonl")
        episodes = domain._read_jsonl(domain.neo_dir / "episodes.jsonl")
        assert len(rows) == 2 and len(episodes) == 1
        assert all(record["agentId"] == agent for record in rows + episodes)
        turn_ids.update(turn["id"] for turn in rows)
        episode_ids.add(episodes[0]["id"])
    assert len(turn_ids) == 4 and len(episode_ids) == 2


def test_legacy_unbound_journal_link_is_not_an_owner_partition(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    external = tmp_path / "other.jsonl"
    external.write_text('{"id":"foreign","content":"private"}\n')
    domain.neo_dir.mkdir(parents=True, exist_ok=True)
    try:
        (domain.neo_dir / "turn-journal.jsonl").symlink_to(external)
    except OSError:
        pytest.skip("symlinks are not permitted")
    assert not domain._scoped_jsonl(domain.neo_dir, domain.neo_dir, "turn-journal.jsonl", domain._scope_selector())


def test_domain_refuses_to_publish_pending_or_disputed_shared_cards(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    cards = [row(domain, 1, type="person"), row(domain, 2, epistemicStatus="disputed")]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=cards)
    for card in cards:
        with pytest.raises(ValueError, match="not found or inactive"):
            domain.share_memory(table, card["id"])


def test_conflict_prompt_carries_review_action_and_omits_hidden_peer(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    newer, older = row(domain, 1), row(domain, 2)
    domain._append_jsonl(domain.neo_dir / "contradiction-disclosure.jsonl", {
        "agentId": "main", "scopeKey": newer["scopeKey"], "status": "requires_review",
        "newMemoryId": newer["id"], "existingMemoryId": older["id"],
    })
    assert 'action="review_required"' in domain.contradiction_context([newer, older])
    older["type"] = "person"
    assert not domain.contradiction_context([newer, older])
    overlay = domain.recall_overlay("why", [newer, older])
    assert "reviewRequiredIds" in overlay and newer["id"] in overlay
    assert older["id"] not in overlay


def test_conflict_journal_reused_only_for_same_owner_and_unchanged_file(tmp_path, monkeypatch):
    from unittest.mock import Mock

    domain = Plur1busDomain(tmp_path, "main")
    first = domain._scope_selector(acl_bindings={"platform": "cli", "userId": "first"})
    second = domain._scope_selector(acl_bindings={"platform": "cli", "userId": "second"})
    assert first.scope_key == second.scope_key and first.acl_bindings != second.acl_bindings
    path = domain.neo_dir / "contradiction-disclosure.jsonl"
    conflict = {"newMemoryId": "one", "existingMemoryId": "two", "scopeKey": first.scope_key,
                "agentId": "main", "status": "requires_review", "aclBindings": first.acl_bindings}
    domain._append_jsonl(path, conflict)
    read = Mock(wraps=domain._read_jsonl)
    monkeypatch.setattr(domain, "_read_jsonl", read)
    assert domain._conflicted_ids(first) == {"one", "two"}
    assert domain._conflicted_ids(first) == {"one", "two"}
    assert read.call_count == 1
    assert not domain._conflicted_ids(second)
    domain._append_jsonl(path, {**conflict, "status": "resolved"})
    assert not domain._conflicted_ids(first)
    path.rename(path.with_suffix(".old"))
    domain._append_jsonl(path, conflict)
    assert domain._conflicted_ids(first) == {"one", "two"}
