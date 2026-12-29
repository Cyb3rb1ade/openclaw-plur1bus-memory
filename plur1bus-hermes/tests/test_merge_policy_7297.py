"""Real, isolated LanceDB writes under the Hermes authorship and duplicate policy."""
import json
from unittest.mock import Mock, patch
from uuid import uuid4

import pytest

from plur1bus_hermes.durable_merge import persist_proposal, proposal_revision
from plur1bus_hermes.runtime import Plur1busRuntime


@pytest.fixture
def runtime(tmp_path):
    config = {"embedding": {"dimensions": 2}, "merging": {"enabled": True, "autoApply": True},
              "criticalPush": {"enabled": False}}
    r = Plur1busRuntime(tmp_path, config, "main")
    r._embedding.embed = lambda *_args, **_kw: [1., 0.]
    r._internal_llm.available = Mock(return_value=True)
    r._internal_llm.complete_json = Mock(return_value={"merge": True, "sameTopic": True, "contradiction": False})
    try:
        yield r
    finally:
        r.shutdown()


def rows(r):
    return r._table(False)[0].search().limit(100).to_list()


@pytest.mark.parametrize("policy", [None, "exact", "Semantic", "bad", True])
def test_default_and_invalid_policies_do_not_invoke_a_model_even_with_auto_apply(runtime, policy):
    if policy is not None:
        runtime.config["merging"]["policy"] = policy
    values = ("Alpha helps Beta.", "Beta helps Alpha.", "Alpha  helps Beta.", "alpha helps Beta.",
              "Alpha helps Beta", "Alpha helps Beta. ", " Alpha helps Beta.", "Alpha helps Beta.\n")
    for text in values:
        assert runtime._remember(text, "s", "user")
    runtime._internal_llm.complete_json.assert_not_called()
    assert {r["content"] for r in rows(runtime) if r["status"] == "active"} == set(values)
    assert not runtime.list_merge_proposals()


@pytest.mark.parametrize("role", ["tool", "user", "assistant"])
def test_only_line_endings_are_folded_and_exact_lookup_is_not_ann_limited(runtime, role):
    first = runtime._remember("One\\two's\r\nThree\rFour", "s", role)
    runtime._embedding.embed = lambda *_args, **_kw: [0., 1.]
    table = runtime._table(False)[0]
    row, = rows(runtime)
    table.add([{**row, "id": str(uuid4()), "vector": [0., 1.], "content": f"other {n}"} for n in range(18)])
    assert runtime._remember("One\\two's\nThree\nFour", "s", role) == first
    assert runtime._remember("One\\two's Three Four", "s", role) != first
    assert runtime._remember("One\\two's\nThree\nFour", "other", role) != first
    assert len(rows(runtime)) == 21
    runtime._internal_llm.complete_json.assert_not_called()


@pytest.mark.parametrize("role", ["assistant", "tool", "note", "merge", "migration", "", "unknown"])
def test_non_user_candidates_are_neither_offered_to_the_model_nor_proposed(runtime, role):
    runtime.config["merging"]["policy"] = "semantic"
    original = runtime._remember("An original sentence.", "s", role)
    assert runtime.create_merge_proposal("An additional sentence.", "s") is None
    assert runtime._remember("An additional sentence.", "s", "user") != original
    assert len(rows(runtime)) == 2 and all(r["status"] == "active" for r in rows(runtime))
    runtime._internal_llm.complete_json.assert_not_called()


def test_explicit_proposal_filters_author_before_the_neighbor_limit(runtime):
    runtime._remember("Assistant", "s", "assistant")
    runtime._embedding.embed = lambda *_args, **_kw: [.99, .01]
    key = runtime._remember("User", "s", "user")
    runtime._embedding.embed = lambda *_args, **_kw: [1., 0.]
    proposal = runtime.create_merge_proposal("An addition", "s")
    assert proposal["candidateId"] == key
    assert proposal["incomingSnapshot"]["sourceRole"] == "user"


@pytest.mark.parametrize("column", ["sourceRole", "sourceTurnId", "chunkGroupId", "epistemicStatus"])
def test_open_draft_rejects_changed_stamps_before_and_after_preparation(runtime, column):
    first = runtime._remember("First.", "s", "user")
    draft = runtime.create_merge_proposal("Second.", "s")
    table = runtime._table(False)[0]

    def rebind(*_args, **_kwargs):
        table.update(where=f"id = '{first}'", values={column: "assistant"})

    with patch.object(runtime._domain, "on_memory", side_effect=rebind):
        assert not runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert [r["id"] for r in rows(runtime) if r["status"] == "active"] == [first]
    assert not runtime.list_merge_proposals()


@pytest.mark.parametrize("role", [None, "tool", "assistant", "unknown", "merge"])
def test_legacy_missing_or_incompatible_authorship_is_not_approval(runtime, role):
    first = runtime._remember("First.", "s", "user")
    draft = runtime.create_merge_proposal("Second.", "s")
    if role is None:
        draft["incomingSnapshot"].pop("sourceRole", None)
    else:
        draft["incomingSnapshot"]["sourceRole"] = role
    draft["revision"] = proposal_revision(draft)
    persist_proposal(runtime.data_dir / "state" / "merge-proposals" / f"{draft['proposalId']}.json", draft)
    assert not runtime.list_merge_proposals()
    assert not runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert [r["id"] for r in rows(runtime)] == [first]


def test_retired_receipt_cannot_confer_authorship_on_a_replacement(runtime):
    runtime._remember("First.", "s", "user")
    draft = runtime.create_merge_proposal("Second.", "s")
    assert runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    table = runtime._table(False)[0]
    table.update(where=f"id = '{draft['replacementId']}'", values={"sourceRole": "user"})
    assert not runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert runtime.create_merge_proposal("Third.", "s") is None


def test_pending_automatic_write_cannot_retire_source_after_policy_switch(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    runtime._remember("First fact", "s", "user")
    with patch.object(runtime, "forget", return_value=False), pytest.raises(RuntimeError, match="unresolved"):
        runtime._remember("Second fact", "s", "user")
    draft, = runtime.list_merge_proposals()
    assert draft["state"] == "materialized"
    runtime.config["merging"]["policy"] = "exact"
    assert not runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert len(rows(runtime)) == 2 and all(r["status"] == "active" for r in rows(runtime))
    assert not runtime.list_merge_proposals()


@pytest.mark.parametrize("change", [
    {"neverForget": True}, {"memoryClass": "core"}, {"hidden": True}, {"coreMemoryReason": "manual_importance_marker"},
    {"epistemicStatus": "disputed"}, {"sourceRole": "assistant"}, {"sensitivity": "confidential"},
])
def test_authoritative_metadata_protections_are_rechecked_before_decision_and_apply(runtime, change):
    runtime.config["merging"]["policy"] = "semantic"
    first = runtime._remember("A user comment", "s", "user")
    draft = runtime.create_merge_proposal("A second comment", "s")
    domain = runtime._domain
    table = domain._metadata_table()
    meta = domain._metadata_json(table.search().where(f"id = '{first}'").limit(1).to_list()[0])
    table.update(where=f"id = '{first}'", values={"metadataJson": json.dumps({**meta, **change})})
    assert not runtime.list_merge_proposals()
    assert not runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert runtime._remember("A second comment", "s", "user") != first
    assert len(rows(runtime)) == 2 and all(r["status"] == "active" for r in rows(runtime))
    runtime._internal_llm.complete_json.assert_not_called()


@pytest.mark.parametrize("column", ["sourceTurnId", "chunkGroupId", "sourceMessageId", "sourceMessageRole",
                                    "speakerId", "sourceUrl", "evidenceQuote", "mergedFrom"])
def test_tool_write_cannot_claim_a_message_or_unsupported_provenance(runtime, column):
    key = runtime._remember("Evidence", "s", "tool")
    table = runtime._table(False)[0]
    if column not in table.schema.names:
        table.add_columns({column: "''"})
    table.update(where=f"id = '{key}'", values={column: "user"})
    assert runtime._remember("Evidence", "s", "tool") != key
    assert len(rows(runtime)) == 2


def test_duplicate_id_ambiguity_never_authorizes_source_selection_or_discard(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    key = runtime._remember("A confirmed sentence", "s", "user")
    table = runtime._table(False)[0]
    row, = rows(runtime)
    table.add([row])
    assert not runtime.create_merge_proposal("Further details", "s")
    assert runtime._remember("A confirmed sentence", "s", "user") != key
    assert runtime._remember("Further details", "s", "user")
    assert all(r["status"] == "active" for r in rows(runtime) if r["id"] == key)


def test_distinct_validity_windows_expiry_and_roles_do_not_collapse(runtime):
    writes = [
        ("user", {}), ("assistant", {}), ("tool", {}), ("unknown", {}), ("unknown", {}),
        ("tool", {"valid_from": 100, "valid_until": 300}),
        ("tool", {"valid_from": 100, "valid_until": 400}),
        ("tool", {"expires_at": 9_000_000_000_000}),
        ("tool", {"expires_at": 9_000_000_000_001}),
    ]
    ids = [runtime._remember("The same text", "s", role, **kwargs) for role, kwargs in writes]
    assert len(set(ids)) == len(writes) == len(rows(runtime))
    assert runtime._remember("The same text", "s", "tool", **writes[-1][1]) == ids[-1]


def test_canonical_full_text_confidentiality_takes_precedence_over_milder_sidecar(runtime):
    text = "My password is TestOnly1234."
    key = runtime._remember(text, "s", "tool")
    domain = runtime._domain
    table = domain._metadata_table()
    meta = domain._metadata_json(table.search().where(f"id = '{key}'").limit(1).to_list()[0])
    table.update(where=f"id = '{key}'", values={"metadataJson": json.dumps({**meta, "sensitivity": "banal"})})
    assert runtime._remember(text, "s", "tool") != key
    assert len(rows(runtime)) == 2


@pytest.mark.parametrize("role", ["tool", "user", "assistant"])
@pytest.mark.parametrize("auto_apply", [True, False])
def test_semantic_plain_prose_near_copy_does_not_need_a_model(runtime, role, auto_apply):
    runtime.config["merging"].update(policy="semantic", autoApply=auto_apply)
    first = runtime._remember("Montags ist Training.", "s", role)
    second = runtime._remember("montags ist training", "s", role)
    assert (first == second) == (role != "assistant")
    assert len(rows(runtime)) == (2 if role == "assistant" else 1)
    runtime._internal_llm.complete_json.assert_not_called()


@pytest.mark.parametrize("a,b", [
    ("Mara helps Jonas.", "Jonas helps Mara."), ("The limit is 5 GB.", "The limit is 5 Gb."),
    ("The flag is X_Y.", "the flag is x-y"), ("Übung täglich.", "Uebung taeglich."),
    ("Upload to host.example", "Upload to hostexample"), ("The password is Example1234", "the password is example1234"),
    ("Today is Friday.", "today  is friday"), ("Use /Public/Admin", "Use /public/admin"),
    ("The value is 9.", "The value is -9."), ("The rule is enabled.", "The rule is not enabled."),
])
def test_semantic_duplicate_check_does_not_erase_differences(runtime, a, b):
    runtime.config["merging"].update(policy="semantic", autoApply=False)
    assert runtime._remember(a, "s", "tool") != runtime._remember(b, "s", "tool")
    assert len(rows(runtime)) == 2
    runtime._internal_llm.complete_json.assert_not_called()


def test_semantic_near_copy_keeps_evidence_and_requires_similarity(runtime):
    runtime.config["merging"].update(policy="semantic", autoApply=False)
    key = runtime._remember("The build passes.", "s", "tool")
    assert runtime._remember("the build passes", "s", "tool", evidence={"evidenceQuote": "different"}) != key
    runtime._embedding.embed = lambda *_args, **_kw: [0., 1.]
    assert runtime._remember("the build passes", "s", "tool") != key
    assert len(rows(runtime)) == 3


@pytest.mark.parametrize("column,limit", [("sourceUrl", 500), ("evidenceQuote", 200)])
def test_a_legacy_prefix_at_the_limit_cannot_prove_shared_evidence(runtime, column, limit):
    args = ("Equal wording.", "s", "tool")
    evidence = {column: "a" * limit}
    assert runtime._remember(*args, evidence=evidence) != runtime._remember(*args, evidence=evidence)


def test_automatic_decision_rechecks_policy_after_model_and_before_retirement(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    runtime._remember("Original user detail.", "s", "user")
    on_memory = runtime._domain.on_memory

    def opt_out(*args, **kwargs):
        on_memory(*args, **kwargs)
        runtime.config["merging"]["autoApply"] = False

    with patch.object(runtime._domain, "on_memory", side_effect=opt_out), pytest.raises(RuntimeError, match="unresolved"):
        runtime._remember("Another user detail.", "s", "user")
    assert len(rows(runtime)) == 2 and all(r["status"] == "active" for r in rows(runtime))


def test_automatic_synthesis_carries_personal_protection_across_repair(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    first = runtime._remember("First sentence.", "s", "user")
    domain = runtime._domain
    table = domain._metadata_table()
    original, = table.search().limit(1).to_list()
    meta = domain._metadata_json(original)
    table.update(where=f"id = '{first}'", values={"metadataJson": json.dumps({**meta, "sensitivity": "personal"})})
    with patch.object(domain, "on_memory", side_effect=RuntimeError("interrupted")), pytest.raises(RuntimeError):
        runtime._remember("Another sentence.", "s", "user")
    draft, = runtime.list_merge_proposals()
    assert runtime.repair_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert runtime._remember("Another sentence.", "s", "user") == draft["replacementId"]
    replacement, = domain._metadata_table().search().where(f"id = '{draft['replacementId']}'").limit(1).to_list()
    assert domain._metadata_json(replacement)["sensitivity"] == "personal"
    assert len([r for r in rows(runtime) if r["status"] == "active"]) == 1


def test_stable_turn_ids_keep_author_and_evidence_separate(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    for _ in range(2):
        runtime._capture_turn("Same words", "Same words", "s")
    assert len(rows(runtime)) == 4
    assert {row["sourceRole"] for row in rows(runtime)} == {"user", "assistant"}
    assert len({row["sourceTurnId"] for row in rows(runtime)}) == 4
    assert runtime._remember("Same words", "s", "tool")
    assert len(rows(runtime)) == 5
    runtime._internal_llm.complete_json.assert_not_called()


@pytest.mark.parametrize("mode", ["hidden", "missing_verdict", "importance", "wrong_kind", "tombstoned"])
def test_no_model_or_proposal_when_access_cannot_be_established(runtime, mode):
    from plur1bus_hermes.tombstone import append_tombstone_to_registry, build_tombstone
    runtime.config["merging"]["policy"] = "semantic"
    key = runtime._remember("Private factual source", "s", "user")
    domain = runtime._domain
    table = domain._metadata_table()
    original, = table.search().limit(1).to_list()
    if mode == "hidden":
        runtime.config["criticalPush"]["hideTypes"] = ["observation"]
    elif mode == "tombstoned":
        marker = build_tombstone(card=rows(runtime)[0], agent_id=runtime.agent_id, actor="owner",
                                 actor_type="human", reason="test", source_op="forget",
                                 scope_key=runtime.scope_key, acl_bindings=runtime.scope_binding.as_dict())
        append_tombstone_to_registry(runtime.data_dir, runtime.agent_id, marker)
    else:
        change = {"missing_verdict": {"sensitivity": ""}, "importance": {"importance": .95},
                  "wrong_kind": {"memoryKind": "reminder"}}[mode]
        meta = {**domain._metadata_json(original), **change}
        table.update(where=f"id = '{key}'", values={"metadataJson": json.dumps(meta)})
    assert runtime.create_merge_proposal("Second fact", "s") is None
    assert runtime._remember("Second fact", "s", "user") != key
    assert len(rows(runtime)) == 2 and all(r["status"] == "active" for r in rows(runtime))
    runtime._internal_llm.complete_json.assert_not_called()


def test_unusable_legacy_id_cannot_block_a_new_write(runtime):
    runtime.config["merging"]["policy"] = "semantic"
    runtime._remember("A first source", "s", "user")
    runtime._table(False)[0].update(where="true", values={"id": "malformed"})
    assert not runtime.create_merge_proposal("A second source", "s")
    assert runtime._remember("A first source", "s", "user") != "malformed"
    assert len(rows(runtime)) == 2
    runtime._internal_llm.complete_json.assert_not_called()
