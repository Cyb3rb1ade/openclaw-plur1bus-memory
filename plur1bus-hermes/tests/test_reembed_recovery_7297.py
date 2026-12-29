"""Fault injection for versioned staged writes, source isolation and provider recovery."""
from pathlib import Path
import json
from unittest.mock import patch
import uuid

import lancedb
import pytest

from plur1bus_hermes import generation, reembed as classic, reembed_staged as stage
from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.restore_guard import restore_guard_path
from plur1bus_hermes.runtime_lease import acquire_runtime_lease
from plur1bus_hermes.tombstone import append_tombstone_to_registry, build_tombstone
from plur1bus_hermes.validation import ValidationError

OWNER = ScopeBinding("alpha")
CONFIG = {"embedding": {"provider": "test", "model": "fixture", "dimensions": 2}}
FIRST = {"id": str(uuid.uuid4()), "agentId": "alpha", "scopeKey": OWNER.scope_key,
         "content": "first record", "status": "active", "vector": [0.75]}
SECOND = dict(FIRST, id=str(uuid.uuid4()), content="second record")


class Backend:
    calls = []

    def __init__(self, *_args, **_kwargs):
        pass

    def embed(self, text):
        self.calls.append(text)
        return [0.2, len(text) / 100]

    def close(self):
        pass


def database(tmp_path, records=(FIRST, SECOND), *, named=False):
    Backend.calls.clear()
    route = "lancedb-namespaces/docs/alpha" if named else "lancedb/alpha"
    db = lancedb.connect(str(tmp_path / route))
    db.create_table("memories", data=list(records))
    db.create_table("metadata", data=[{"id": FIRST["id"], "agentId": "alpha", "scopeKey": OWNER.scope_key,
                                       "metadataJson": '{"reminder":"retain me"}'}])
    return db


def plan_at(root):
    return stage.plan_staged_reembed(root, "alpha", CONFIG)


def apply(root, plan, batch=100, backend=Backend):
    return stage.apply_staged_reembed(plan, root, "alpha", CONFIG, batch_size=batch, backend_factory=backend)


def progress(root, plan):
    return stage.staged_reembed_progress(plan, root, "alpha", CONFIG)


def activate(root, plan):
    return generation.activate_staged_generation(plan, root, "alpha", CONFIG, approved_plan_id=plan["planId"])


@pytest.mark.parametrize("bad", [dict(SECOND, id=FIRST["id"]), dict(SECOND, id=""),
                                 dict(SECOND, agentId="beta"), dict(SECOND, id=FIRST["id"], status="deleted")])
def test_ambiguous_source_refused_before_embedding(tmp_path, bad):
    database(tmp_path, [FIRST, bad])
    with pytest.raises(ValueError):
        plan_at(tmp_path)
    assert not Backend.calls


@pytest.mark.parametrize("first", [True, False])
def test_resume_after_committed_write_before_checkpoint_never_reembeds(tmp_path, first):
    db = database(tmp_path)
    plan = plan_at(tmp_path)
    if not first:
        apply(tmp_path, plan, batch=1)
    original = stage._write_checkpoint

    def crash(path, value):
        if value["cursor"] == (1 if first else 2):
            raise OSError("checkpoint disk full")
        original(path, value)

    with patch.object(stage, "_write_checkpoint", side_effect=crash):
        with pytest.raises(OSError, match="disk full"):
            apply(tmp_path, plan, batch=1)
    path = Path(plan["targetRoute"]) / "reembed-staged-checkpoint.json"
    before = path.read_bytes()
    assert progress(tmp_path, plan)["cursor"] == (1 if first else 2)
    assert path.read_bytes() == before
    result = apply(tmp_path, plan, batch=1)
    if result["completion"] != "staged":
        result = apply(tmp_path, plan, batch=1)
    assert result["completion"] == "staged"
    assert Backend.calls == [FIRST["content"], SECOND["content"]]
    assert db.open_table("memories").to_arrow().to_pylist() == [FIRST, SECOND]
    assert lancedb.connect(plan["targetRoute"]).open_table("memories").count_rows() == 2


def test_initial_checkpoint_failure_leaves_a_retryable_empty_target(tmp_path):
    database(tmp_path)
    plan = plan_at(tmp_path)
    with patch.object(stage, "_write_checkpoint", side_effect=OSError("out of space")):
        with pytest.raises(OSError, match="space"):
            apply(tmp_path, plan)
    assert apply(tmp_path, plan)["completion"] == "staged"


@pytest.mark.parametrize("kind,status,code,header,delay", [
    ("rate_limit", 429, "", {"Retry-After": "2"}, 2000),
    ("outage", 503, "", {"Retry-After-Ms": "1500"}, 1500),
    ("quota", 429, "insufficient_quota", {}, 0),
])
def test_remote_pause_keeps_paid_prefix_and_safe_resume(tmp_path, kind, status, code, header, delay):
    class Interrupted(Backend):
        def embed(self, text):
            if text == SECOND["content"]:
                error = RuntimeError("sensitive connector details never in progress or status")
                error.status_code = status
                error.code = code
                error.headers = header
                raise error
            return super().embed(text)

    database(tmp_path)
    plan = plan_at(tmp_path)
    with pytest.raises(RuntimeError) as failure:
        apply(tmp_path, plan, backend=Interrupted)
    assert failure.value.kind == kind
    assert failure.value.cursor == 1 and failure.value.cards == 2
    assert failure.value.retry_after_ms == delay
    assert "sensitive" not in str(failure.value)
    assert progress(tmp_path, plan) == {"completion": "in_progress", "cursor": 1, "cards": 2,
                                       "pauseKind": kind, "retryAfterMs": delay}
    checkpoint = (Path(plan["targetRoute"]) / "reembed-staged-checkpoint.json").read_text()
    assert "sensitive" not in checkpoint and FIRST["content"] not in checkpoint
    assert apply(tmp_path, plan)["completion"] == "staged"
    assert Backend.calls == [FIRST["content"], SECOND["content"]]
    assert progress(tmp_path, plan)["pauseKind"] == ""


@pytest.mark.parametrize("completed", [True, False])
@pytest.mark.parametrize("change", ["identity", "vector", "cursor", "receipt"])
def test_target_drifts_rejected_before_inference_or_activation(tmp_path, completed, change):
    database(tmp_path)
    plan = plan_at(tmp_path)
    apply(tmp_path, plan, batch=2 if completed else 1)
    table = lancedb.connect(plan["targetRoute"]).open_table("memories")
    if change in {"identity", "vector"}:
        table.update(where=f"id = '{FIRST['id']}'",
                     values={"content": "forged"} if change == "identity" else {"vector": [0.5, 0.5]})
    else:
        receipt = Path(plan["targetRoute"]) / "reembed-staged-checkpoint.json"
        value = json.loads(receipt.read_text())
        value["cursor" if change == "cursor" else "digest"] = True if change == "cursor" else "wrong"
        receipt.write_text(json.dumps(value))
    previous = list(Backend.calls)
    with pytest.raises(ValueError):
        apply(tmp_path, plan)
    assert Backend.calls == previous
    with pytest.raises(ValueError):
        progress(tmp_path, plan)
    with pytest.raises(ValueError):
        activate(tmp_path, plan)
    assert generation.read_generation(tmp_path, "alpha") is None


def test_preview_checks_pins_without_creating_files_or_opening_a_provider(tmp_path):
    db = database(tmp_path)
    plan = plan_at(tmp_path)
    before = list(tmp_path.rglob("*"))
    assert progress(tmp_path, plan)["completion"] == "planned"
    assert list(tmp_path.rglob("*")) == before and not Backend.calls
    apply(tmp_path, plan, batch=1)
    db.open_table("metadata").update(where=f"id = '{FIRST['id']}'", values={"metadataJson": "{}"})
    with pytest.raises(ValueError, match="changed"):
        progress(tmp_path, plan)


def test_active_or_restore_guarded_target_never_reopens_for_staging(tmp_path):
    database(tmp_path)
    plan = plan_at(tmp_path)
    marker = restore_guard_path(tmp_path)
    marker.write_text("{}")
    with pytest.raises(RuntimeError, match="unfinished"):
        apply(tmp_path, plan)
    assert not Backend.calls and not Path(plan["targetRoute"]).exists()
    marker.unlink()
    apply(tmp_path, plan)
    activate(tmp_path, plan)
    with pytest.raises(ValidationError):
        apply(tmp_path, plan)
    assert activate(tmp_path, plan)["idempotent"]


def test_committed_deletion_during_outage_stops_resume_before_provider(tmp_path):
    database(tmp_path)
    plan = plan_at(tmp_path)
    apply(tmp_path, plan, batch=1)
    append_tombstone_to_registry(tmp_path, "alpha", build_tombstone(card=SECOND, agent_id="alpha"))
    with pytest.raises(ValueError, match="delet"):
        apply(tmp_path, plan)
    assert Backend.calls == [FIRST["content"]]


def test_deleted_text_never_sent_to_provider(tmp_path):
    database(tmp_path, [FIRST, dict(SECOND, status="deleted")])
    plan = plan_at(tmp_path)
    apply(tmp_path, plan)
    assert Backend.calls == [FIRST["content"]]
    assert activate(tmp_path, plan)["activated"]
    rows = lancedb.connect(plan["targetRoute"]).open_table("memories").to_arrow().to_pylist()
    assert rows[1]["status"] == "deleted" and rows[1]["vector"] == [0.0, 0.0]


@pytest.mark.parametrize("named", [False, True])
def test_classic_apply_uses_certified_generation_preserving_metadata_and_all_source_files(tmp_path, named):
    db = database(tmp_path, named=named)
    config = dict(CONFIG)
    route = tmp_path / "lancedb/alpha"
    if named:
        config["namespaces"] = {"activeWriteNamespace": "docs", "activeRecallNamespaces": ["docs"]}
        route = tmp_path / "lancedb-namespaces/docs/alpha"
    (route / "operator-note").write_text("must survive")
    with patch.object(classic, "EmbeddingBackend", Backend):
        result = classic.reembed(tmp_path, "alpha", config, apply=True)
    assert (route / "operator-note").read_text() == "must survive"
    assert db.open_table("memories").to_arrow().to_pylist() == [FIRST, SECOND]
    active = generation.read_generation(tmp_path, "alpha", "docs" if named else None)
    assert result["status"] == "completed" and result["backupPath"] == str(route.resolve())
    target = lancedb.connect(active["targetRoute"])
    assert db.open_table("metadata").to_arrow().equals(target.open_table("metadata").to_arrow())
    assert target.open_table("memories").schema.field("vector").type.list_size == 2


def test_classic_apply_stops_before_provider_if_runtime_holds_lease(tmp_path):
    database(tmp_path)
    lease = acquire_runtime_lease(tmp_path)
    try:
        with patch.object(classic, "EmbeddingBackend", Backend), pytest.raises(RuntimeError, match="lease"):
            classic.reembed(tmp_path, "alpha", CONFIG, apply=True)
        assert not Backend.calls
    finally:
        lease.close()


def test_active_legacy_v1_preview_is_read_only_and_stages_v2_alongside_it(tmp_path):
    db = database(tmp_path)
    original = plan_at(tmp_path)
    legacy_id = stage._digest({"source": original["sourceRoute"], "sourceVersion": original["sourceVersion"],
                               "sourceFingerprint": original["sourceFingerprint"],
                               "target": original["targetEmbedding"]["fingerprint"]})[:24]
    target = Path(original["sourceRoute"]).parent / (".alpha.reembed-staged-" + legacy_id)
    legacy = dict(original, planVersion=1, planId=legacy_id, targetRoute=str(target))
    active = lancedb.connect(str(target))
    active.create_table("memories", data=[dict(FIRST, vector=[1.0, 0.0]), dict(SECOND, vector=[2.0, 0.0])])
    active.create_table("metadata", data=db.open_table("metadata").to_arrow())
    manifest = generation._manifest(legacy, Path(legacy["sourceRoute"]), target, "alpha", CONFIG)
    directory = generation._generation_dir(tmp_path, "alpha")
    generation._atomic_json(directory / "active.json", manifest)
    generation._atomic_json(directory / f"journal-{legacy_id}.json",
                            generation._journal_record("verified", legacy, manifest))
    before = list(tmp_path.rglob("*"))
    plan = plan_at(tmp_path)
    assert plan["planVersion"] == 2 and plan["sourceRoute"] == str(target)
    assert plan["planId"] != legacy_id
    assert progress(tmp_path, plan)["completion"] == "planned"
    assert list(tmp_path.rglob("*")) == before
    assert apply(tmp_path, plan)["completion"] == "staged"
    assert activate(tmp_path, plan)["activated"]
    assert generation.read_generation(tmp_path, "alpha")["planId"] == plan["planId"]
    assert active.open_table("memories").count_rows() == 2


@pytest.mark.parametrize("damage", ["lost-pointer", "retired-pointer", "source-version", "source-count", "lost-table"])
def test_never_fall_back_to_a_retired_generation(tmp_path, damage):
    database(tmp_path)
    plan = plan_at(tmp_path)
    apply(tmp_path, plan)
    activate(tmp_path, plan)
    directory = generation._generation_dir(tmp_path, "alpha")
    pointer = directory / "active.json"
    if damage == "lost-pointer":
        pointer.unlink()
    elif damage == "retired-pointer":
        first = pointer.read_bytes()
        second = plan_at(tmp_path)
        apply(tmp_path, second)
        activate(tmp_path, second)
        pointer.write_bytes(first)
    elif damage == "lost-table":
        table = Path(plan["targetRoute"]) / "memories.lance"
        table.rename(table.with_name("offline"))
    else:
        journal_path = directory / f'journal-{plan["planId"]}.json'
        journal = json.loads(journal_path.read_text())
        journal["plan"]["sourceVersion" if damage == "source-version" else "sourceCards"] = 99
        generation._atomic_json(journal_path, journal)
    with pytest.raises(ValidationError):
        generation.read_generation(tmp_path, "alpha")


def test_conflicting_nested_scope_is_never_sent_to_encoder(tmp_path):
    database(tmp_path, [dict(FIRST, scopeKey="unrelated", aclBindings=OWNER.as_dict())])
    with pytest.raises(ValidationError, match="ownership"):
        plan_at(tmp_path)
    assert not Backend.calls


@pytest.mark.parametrize("change", [
    {"scopeKey": ScopeBinding("alpha", "workspace", "elsewhere").scope_key},
    {"metadataJson": json.dumps({"agentId": "beta", "aclBindings": {"agentId": "beta"}})},
    {"metadataJson": json.dumps({"id": SECOND["id"]})},
    {"metadataJson": json.dumps({"scopeKey": "different"})},
    {"metadataJson": json.dumps({"ownerKey": "different"})},
    {"metadataJson": json.dumps({"scopeType": "workspace", "workspaceIdentity": "docs"})},
    {"metadataJson": json.dumps({"visibility": {"agentId": "beta"}})},
    {"metadataJson": json.dumps({"storedBy": "beta"})},
    {"metadataJson": json.dumps({"source": {"agentId": "beta"}})},
    {"metadataJson": json.dumps({"targetOwnership": {"agentId": "beta"}})},
    {"metadataJson": json.dumps({"ownership": {"source": {"scopeKey": "different"}}})},
    {"metadataJson": json.dumps({"workspaceId": "other"})},
    {"metadataJson": json.dumps({"legacyStatus": "deleted"})},
    {"metadataJson": json.dumps({"origin": {"scopeKey": "different"}})},
    {"metadataJson": json.dumps({"aclBindings": {"scopeKey": "different"}})},
    {"metadataJson": json.dumps({"aclBindings": {"scopeType": "user", "platform": "tg", "userId": "other"}})},
    {"metadataJson": json.dumps({"aclBindings": {"visibility": {"agentId": "beta"}}})},
    {"metadataJson": json.dumps({"status": "deleted", "sensitivity": "confidential"})},
    {"metadataJson": json.dumps({"hardDeleted": True})},
    {"metadataJson": json.dumps({"plur1bus_status": "deleted"})},
    {"metadataJson": '{"agentId":"beta","agentId":"alpha"}'},
    {"metadataJson": '{"agentId":'},
    {"metadataJson": '[]'},
])
def test_contradictory_projection_rejected_before_any_provider_call(tmp_path, change):
    db = database(tmp_path)
    db.open_table("metadata").update(where=f"id = '{FIRST['id']}'", values=change)
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


@pytest.mark.parametrize("change", [
    {"ownerUser": "456"}, {"userId": "456"}, {"chatScope": "456"}, {"sourceChatId": "456"},
    {"aclBindings": {"account": "second"}}, {"visibility": {"workspaceIdentity": "foreign"}},
    {"origin": {"platform": "slack"}}, {"ownerKey": "different"},
])
def test_matching_private_scope_never_conceals_origin_disagreement(tmp_path, change):
    binding = ScopeBinding("alpha", "agent-private", "hermes", "telegram", "123", "123", "bot")
    db = database(tmp_path, [dict(FIRST, aclBindings=binding.as_dict())])
    db.open_table("metadata").update(where=f"id = '{FIRST['id']}'",
                                     values={"metadataJson": json.dumps(change)})
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


@pytest.mark.parametrize("change", [
    {"metadataJson": json.dumps({"agentId": "beta"})}, {"hardDeleted": True},
    {"scopeType": "agent-private", "ownerKey": "wrong"}, {"origin": {"agentId": "other"}},
    {"aclBindings": {"userId": "one", "user": "two"}},
])
def test_embedded_memory_projection_is_also_checked(tmp_path, change):
    database(tmp_path, [dict(FIRST, **change)])
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


def test_consistent_private_metadata_and_missing_legacy_projection_are_preserved(tmp_path):
    binding = ScopeBinding("alpha", "agent-private", "hermes", "telegram", "123", "123", "bot")
    db = database(tmp_path, [dict(FIRST, aclBindings=binding.as_dict()), dict(SECOND, aclBindings=binding.as_dict())])
    payload = json.dumps({"scope": "agent-private", "aclBindings": binding.as_dict(),
                          "sensitivity": "confidential", "text": FIRST["content"]})
    db.open_table("metadata").update(where=f"id = '{FIRST['id']}'", values={"metadataJson": payload})
    plan = plan_at(tmp_path)
    assert apply(tmp_path, plan)["completion"] == "staged"
    assert Backend.calls == [FIRST["content"], SECOND["content"]]
    copied = lancedb.connect(plan["targetRoute"]).open_table("metadata").to_arrow()
    assert copied.equals(db.open_table("metadata").to_arrow())


def test_deleted_source_retains_original_metadata_but_never_reembeds_text(tmp_path):
    db = database(tmp_path, [dict(FIRST, status="deleted")])
    db.open_table("metadata").update(where=f"id = '{FIRST['id']}'",
                                     values={"metadataJson": '{"status":"active"}'})
    plan = plan_at(tmp_path)
    assert apply(tmp_path, plan)["completion"] == "staged" and not Backend.calls
    assert lancedb.connect(plan["targetRoute"]).open_table("metadata").count_rows() == 1


@pytest.mark.parametrize("problem", ["orphan", "duplicate"])
def test_metadata_rows_must_join_to_one_original_card(tmp_path, problem):
    db = database(tmp_path)
    table = db.open_table("metadata")
    details, = table.to_arrow().to_pylist()
    if problem == "orphan":
        details["id"] = str(uuid.uuid4())
    table.add([details])
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


@pytest.mark.parametrize("alias", [FIRST["id"].upper(), uuid.UUID(FIRST["id"]).hex, "{" + FIRST["id"] + "}"])
def test_aliased_uuid_never_creates_two_distinct_billable_rows(tmp_path, alias):
    database(tmp_path, [FIRST, dict(SECOND, id=alias)])
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


@pytest.mark.parametrize("role", ["wiki", "user", "migration", "workspace-migration"])
def test_an_unrelated_original_id_is_not_authority_for_a_different_card(tmp_path, role):
    db = database(tmp_path, [dict(FIRST, sourceRole=role)])
    table = db.open_table("metadata")
    table.add_columns({"originalId": "''", "sourceAgent": "''"})
    table.update(where=f"id = '{FIRST['id']}'", values={
        "originalId": SECOND["id"], "sourceAgent": "legacy",
        "metadataJson": json.dumps({"id": SECOND["id"], "agentId": "alpha"}),
    })
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls


def test_workspace_migration_non_uuid_remapping_is_allowed_only_for_the_same_original():
    from plur1bus_hermes.card_ownership import validate_card
    from plur1bus_hermes.workspace_migrate import _portable_memory_id
    key = _portable_memory_id("example-name", "legacy")
    card = dict(FIRST, sourceRole="workspace-migration", id=key)
    detail = {"id": key, "agentId": "alpha", "originalId": "example-name", "sourceAgent": "legacy",
              "metadataJson": json.dumps({"id": "example-name", "agentId": "alpha", "storedBy": "legacy"})}
    validate_card("alpha", card, detail)
    with pytest.raises(ValidationError):
        validate_card("alpha", card, dict(detail, id=SECOND["id"]))


@pytest.mark.parametrize("alias", ["hex", "braces", "old-private"])
def test_uuid_spelling_or_private_legacy_scope_cannot_evade_a_committed_deletion(tmp_path, alias):
    entry = dict(SECOND, content="replaced after deletion")
    if alias == "old-private":
        entry["scopeKey"] = "private"
    else:
        entry["id"] = uuid.UUID(SECOND["id"]).hex if alias == "hex" else "{" + SECOND["id"] + "}"
    database(tmp_path, [FIRST, entry])
    append_tombstone_to_registry(tmp_path, "alpha", build_tombstone(card=SECOND, agent_id="alpha"))
    with pytest.raises(ValidationError):
        apply(tmp_path, plan_at(tmp_path))
    assert not Backend.calls
