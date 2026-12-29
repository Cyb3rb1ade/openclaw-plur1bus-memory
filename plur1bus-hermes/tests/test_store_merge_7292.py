"""Store-time merging must never borrow a candidate or a receipt from another chat."""

from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from plur1bus_hermes.durable_merge import persist_proposal, proposal_revision
from plur1bus_hermes.runtime import Plur1busRuntime


@pytest.fixture
def runtime(tmp_path):
    config = {"merging": {"enabled": True, "policy": "semantic"}, "embedding": {"dimensions": 2}}
    scope = {"platform": "telegram", "user": "42", "chat": "42", "account": "primary"}
    r = Plur1busRuntime(tmp_path, config, "main", scope)
    r._embedding.embed = lambda *_a, **_kw: [.1, .2]
    r._domain.on_memory = Mock(wraps=r._domain.on_memory)
    r._internal_llm.available = lambda: True
    r._internal_llm.complete_json = Mock(return_value={
        "merge": True, "sameTopic": True, "contradiction": False, "reason": "private explanation",
    })
    try:
        yield r
    finally:
        r.shutdown()


def rows(runtime):
    table, _ = runtime._table(False)
    return {row["id"]: row for row in table.search().limit(30).to_list()}


@pytest.mark.parametrize("original,incoming", [
    ("private-a", "private-b"), ("", "private-b"), ("private-a", ""), ("", ""),
])
def test_messenger_does_not_offer_foreign_or_unbound_text_to_model(runtime, original, incoming):
    source = runtime._remember("Private seed", original, "user")
    runtime.config["merging"]["autoApply"] = True
    new = runtime._remember("Added detail", incoming, "user")
    runtime._internal_llm.complete_json.assert_not_called()
    after = rows(runtime)
    assert len(after) == 2 and after[source]["status"] == "active"
    assert after[new]["content"] == "Added detail"
    assert not runtime.list_merge_proposals()


@pytest.mark.parametrize("field,value", [("ownerUser", "77"), ("chatScope", "-100"), ("account", "other")])
def test_reused_session_does_not_authorize_another_actor_even_for_an_llm_preview(runtime, field, value):
    source = runtime._remember("Private seed", "shared", "user")
    table, _ = runtime._table(False)
    if field == "account":
        binding = dict(runtime.scope_binding.as_dict(), account=value)
        table.update(where=f"id = '{source}'", values={"aclBindings": binding})
    else:
        table.update(where=f"id = '{source}'", values={field: value})
    runtime.config["merging"]["autoApply"] = True
    runtime._remember("Added detail", "shared", "user")
    runtime._internal_llm.complete_json.assert_not_called()
    assert rows(runtime)[source]["status"] == "active"


@pytest.mark.parametrize("automatic", [False, True])
def test_session_is_constrained_before_nearest_neighbor_limit(runtime, automatic):
    seed = runtime._remember("Private seed", "elsewhere", "user")
    table, _ = runtime._table(False)
    row = rows(runtime)[seed]
    table.add([{**row, "id": str(uuid4())} for _ in range(7)])
    runtime._embedding.embed = lambda *_a, **_kw: [.11, .2]
    source = runtime._remember("Same session", "current", "user")
    runtime._embedding.embed = lambda *_a, **_kw: [.1, .2]
    if automatic:
        runtime.config["merging"]["autoApply"] = True
        result = runtime._remember("Added detail", "current", "user")
        assert rows(runtime)[result]["content"] == "Same session\nAdded detail"
        decision = runtime._internal_llm.complete_json.call_args.args[-1]
        assert "Same session" in decision and "Private seed" not in decision
        assert "private explanation" not in str(runtime.list_merge_proposals())
    else:
        proposal = runtime.create_merge_proposal("Added detail", "current")
        assert proposal and proposal["candidateId"] == source
    assert rows(runtime)[seed]["status"] == "active"


@pytest.mark.parametrize("session", ["different", ""])
def test_explicit_merge_declines_a_different_session_and_unbound_legacy_rows(runtime, session):
    runtime._remember("Private seed", session, "user")
    assert runtime.create_merge_proposal("Added detail", "current") is None


def test_legacy_journal_cannot_approve_two_different_sessions(runtime):
    source = runtime._remember("Private seed", "current", "user")
    proposal = runtime.create_merge_proposal("Added detail", "current")
    proposal["incomingSnapshot"]["sessionId"] = "other"
    proposal["revision"] = proposal_revision(proposal)
    path = runtime.data_dir / "state" / "merge-proposals" / f"{proposal['proposalId']}.json"
    persist_proposal(path, proposal)
    assert not runtime.apply_merge_proposal(proposal["proposalId"], approved_revision=proposal["revision"])
    assert runtime.list_merge_proposals() == []
    assert len(rows(runtime)) == 1 and rows(runtime)[source]["status"] == "active"


@pytest.mark.parametrize("phase", ["decision", "materialization"])
def test_candidate_rebound_during_merge_is_never_retired(runtime, phase):
    source = runtime._remember("Private seed", "current", "user")
    table, _ = runtime._table(False)
    def rebind(*args, **kwargs):
        table.update(where=f"id = '{source}'", values={"sessionId": "other"})
        return {"merge": True, "sameTopic": True, "contradiction": False}
    if phase == "decision":
        runtime._internal_llm.complete_json.side_effect = rebind
    else:
        runtime._domain.on_memory.side_effect = rebind
    runtime.config["merging"]["autoApply"] = True
    with pytest.raises(RuntimeError, match="unresolved"):
        runtime._remember("Added detail", "current", "user")
    assert [r["id"] for r in rows(runtime).values() if r["status"] == "active"] == [source]


@pytest.mark.parametrize("phase", ["repair", "retry", "applied"])
@pytest.mark.parametrize("rebind", ["candidateId", "replacementId"])
def test_replayed_merge_requires_both_rows_to_retain_the_approved_session(runtime, phase, rebind):
    runtime._remember("Private seed", "current", "user")
    proposal = runtime.create_merge_proposal("Added detail", "current")
    args = dict(proposal_id=proposal["proposalId"], approved_revision=proposal["revision"])
    if phase == "repair":
        with patch.object(runtime._domain, "on_memory", side_effect=RuntimeError("interrupted")):
            with pytest.raises(RuntimeError, match="interrupted"):
                runtime.apply_merge_proposal(**args)
    elif phase == "retry":
        with patch.object(runtime, "forget", return_value=False):
            assert not runtime.apply_merge_proposal(**args)
    else:
        assert runtime.apply_merge_proposal(**args)
    table, _ = runtime._table(False)
    table.update(where=f"id = '{proposal[rebind]}'", values={"sessionId": "other"})
    before = rows(runtime)
    assert not runtime.repair_merge_proposal(**args)
    assert not runtime.apply_merge_proposal(**args)
    assert rows(runtime) == before


def test_replacement_moved_during_insert_does_not_retire_source(runtime):
    source = runtime._remember("Private seed", "current", "user")
    proposal = runtime.create_merge_proposal("Added detail", "current")

    def move_replacement(record, table, **kwargs):
        table.update(where=f"id = '{record['id']}'", values={"sessionId": "other"})

    runtime._domain.on_memory.side_effect = move_replacement
    assert not runtime.apply_merge_proposal(proposal["proposalId"], approved_revision=proposal["revision"])
    assert rows(runtime)[source]["status"] == "active"


def test_pending_approval_is_hidden_from_another_session_of_the_same_actor(runtime):
    runtime._remember("Private seed", "current", "user")
    proposal = runtime.create_merge_proposal("Added detail", "current")
    runtime._store_session_id = "other"
    assert not runtime.list_merge_proposals()
    assert not runtime.apply_merge_proposal(proposal["proposalId"], approved_revision=proposal["revision"])
    runtime._store_session_id = "current"
    assert runtime.list_merge_proposals() == [proposal]
    assert runtime.apply_merge_proposal(proposal["proposalId"], approved_revision=proposal["revision"])


def test_another_chat_cannot_replay_an_automatic_receipt_with_a_shared_key(runtime):
    runtime._remember("Private seed", "shared", "user")
    runtime.config["merging"]["autoApply"] = True
    first = runtime._remember("Added detail", "shared", "user")
    other = Plur1busRuntime(runtime.data_dir, runtime.config, "main", {
        "platform": "telegram", "user": "77", "chat": "77", "account": "primary",
    })
    try:
        other._embedding.embed = runtime._embedding.embed
        other._domain.on_memory = Mock()
        other._internal_llm.available = lambda: True
        other._internal_llm.complete_json = Mock()
        second = other._remember("Added detail", "shared", "user")
        assert second and second != first
        other._internal_llm.complete_json.assert_not_called()
        assert not other.list_merge_proposals()
        assert rows(other)[second]["content"] == "Added detail"
    finally:
        other.shutdown()


def test_repair_must_revalidate_sessions_after_restoring_materialization(runtime):
    source = runtime._remember("Private seed", "current", "user")
    proposal = runtime.create_merge_proposal("Added detail", "current")
    args = dict(proposal_id=proposal["proposalId"], approved_revision=proposal["revision"])
    with patch.object(runtime._domain, "on_memory", side_effect=RuntimeError("interrupted")):
        with pytest.raises(RuntimeError, match="interrupted"):
            runtime.apply_merge_proposal(**args)

    def changed(_domain, _record, table):
        table.update(where=f"id = '{source}'", values={"sessionId": "other"})
        return {"complete": True}

    with patch("plur1bus_hermes.materialization_repair.repair_materialization", side_effect=changed):
        assert not runtime.repair_merge_proposal(**args)
    assert not runtime.apply_merge_proposal(**args)
    assert rows(runtime)[source]["status"] == "active"
