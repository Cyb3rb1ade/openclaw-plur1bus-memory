"""End-to-end review visibility in the native Lance writer and search readers."""

import pytest

from plur1bus_hermes.runtime import Plur1busRuntime


@pytest.fixture
def runtime(tmp_path):
    r = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2}, "criticalPush": {"enabled": True},
                                   "merging": {"enabled": True}}, "default")
    r._embedding.embed = lambda *_a, **_kw: [.1, .2]
    r._domain.on_memory = lambda *_a, **_kw: None
    try:
        yield r
    finally:
        r.shutdown()


def test_pending_from_first_write_without_sidecar(runtime):
    mid = runtime._remember("Never forget the Polaris launch site", "session", "user", importance=1)
    table, _ = runtime._table(False)
    assert table.search().limit(1).to_list()[0]["type"] == "critical"
    assert "Polaris" not in runtime.recall("launch site")
    assert runtime.expand_memory(mid, session_id="session") is None
    assert runtime.create_merge_proposal("launch site", "session") is None


def test_pending_cannot_starve_search_or_be_expanded(runtime):
    mid = runtime._remember("Pending memory for Polaris", "session", "user")
    table, _ = runtime._table(False)
    table.update(where=f"id = '{mid}'", values={"type": "critical"})
    assert runtime.expand_memory(mid, session_id="session") is None
    seed = table.search().limit(1).to_list()[0]
    from uuid import uuid4
    table.add([{**seed, "id": str(uuid4())} for _ in range(65)])
    runtime._embedding.embed = lambda *_a, **_kw: [.11, .21]
    runtime._remember("The public Polaris project", "old", "user", importance=.2)
    runtime._embedding.embed = lambda *_a, **_kw: [.1, .2]
    result = runtime.recall("Polaris", limit=1)
    assert "public Polaris" in result and "Pending memory" not in result
    table, _ = runtime._table(False)
    table.add_columns({"confirmed": "0"})
    table.update(where=f"id = '{mid}'", values={"confirmed": 1})
    assert "Pending memory" in runtime.recall("Polaris", limit=1)
    assert runtime.expand_memory(mid, session_id="session") is not None


def test_reviewed_proposal_cannot_retire_newly_disputed_source(runtime):
    # Merge consent requires the canonical row and its original protection record.
    del runtime._domain.on_memory
    source = runtime._remember("Alpha project", "session", "user")
    proposal = runtime.create_merge_proposal("Beta facts", "session")
    runtime._domain._conflicted_ids = lambda _: {source}
    assert not runtime.apply_merge_proposal(proposal["proposalId"], approved_revision=proposal["revision"])
    table, _ = runtime._table(False)
    assert table.count_rows() == 1
    assert table.search().limit(1).to_list()[0]["status"] == "active"


def test_three_distinct_pending_knowledge_promotions_only_nudge_verified_owner(runtime):
    from uuid import uuid4
    from plur1bus_hermes.knowledge import knowledge_path
    runtime._remember("General baseline from an old session", "s", "user")
    runtime._verified_owner_dm = True
    runtime.config["schicht15"] = {"enabled": True}
    ledger = knowledge_path(runtime.data_dir, "state", runtime.agent_id, "knowledge-promotions.jsonl")
    def add(**extra):
        row = dict(proposalId=str(uuid4()), memoryId=str(uuid4()), scopeKey=runtime.scope_key,
                   agentId=runtime.agent_id, status="pending", aclBindings=runtime.scope_binding.as_dict())
        row.update(extra)
        runtime._domain._append_jsonl(ledger, row)
        return row
    def recall():
        return runtime.recall("baseline project details", automatic=True)
    first = add()
    add(memoryId=first["memoryId"])
    add()
    add(agentId="foreign")
    assert "knowledge_update" not in recall()
    third = add()
    assert "<knowledge-update-reminder>" in recall()
    runtime._verified_owner_dm = False
    assert "knowledge_update" not in recall()
    runtime._verified_owner_dm = True
    runtime.config["schicht15"]["enabled"] = False
    assert "knowledge_update" not in recall()
    runtime.config["schicht15"]["enabled"] = True
    runtime._domain._append_jsonl(ledger, {**third, "status": "confirmed"})
    assert "knowledge_update" not in recall()


def test_disputed_primary_hit_is_labelled_without_a_continuity_overlay(runtime):
    mid = runtime._remember("Atlas now uses the Zurich region", "s", "user")
    table, _ = runtime._table(False)
    table.update(where=f"id = '{mid}'", values={"epistemicStatus": "disputed"})
    runtime._domain.cognitive_prompt_blocks = lambda **_: []
    runtime._domain.contradiction_context = lambda *a, **kw: ""
    result = runtime.recall("Atlas region")
    assert "Zurich" in result and 'action="review_required"' in result
    table.update(where=f"id = '{mid}'", values={"epistemicStatus": "observed"})
    assert 'action="review_required"' not in runtime.recall("Atlas region")
