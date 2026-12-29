"""Usage belongs only to the delivered card, writer and exact actor."""

import json
from uuid import UUID, uuid4

import lancedb
import pytest

from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.encoding_job import reinforce_recall
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.runtime import Plur1busRuntime, PreparedRecall


def actor(name="123", account="a"):
    return binding_from_scope("main", {"platform": "telegram", "userId": name, "chatId": name, "account": account})


def metadata(db):
    return [(row["id"], json.loads(row["metadataJson"])) for row in db.open_table("metadata").to_arrow().to_pylist()]


def used(db):
    return [(key, row["retrievalCount"]) for key, row in metadata(db) if row.get("retrievalCount")]


def test_prepared_prompt_only_credits_the_rendered_card_once(tmp_path):
    runtime = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2},
                                        "recall": {"queryRefinement": False, "memoriesMaxChars": 160}},
                              "main", actor().as_dict())
    provider = Plur1busMemoryProvider({"autoRecall": True})
    runtime._embedding.embed = lambda t, *_a, **_k: [0.9, 0.23] if "omitted" in t else [1., 0.]
    db = lancedb.connect(str(runtime._writer_route.path))
    try:
        first = runtime._remember("A separate first fact.", "other", "user")
        second = runtime._remember("An omitted second fact. " + "x" * 460, "other", "user")
        assert first and second and first != second
        preview = provider._run_recall("Remember the chair?", "s", runtime)
        assert isinstance(preview, PreparedRecall)
        assert used(db) == []
        prompt = provider._format_recall_context(preview)
        assert "separate first fact" in prompt and "omitted second fact" not in prompt
        provider._format_recall_context(preview)
    finally:
        provider.shutdown()
        runtime.shutdown()
        assert runtime._shutdown_complete.wait(5)
    assert used(db) == [(first, 1)]


@pytest.mark.parametrize("edited", [False, True])
def test_prepared_merged_turn_checks_the_original_leader_revision(tmp_path, edited):
    runtime = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2}, "recall": {"queryRefinement": False}}, "main")
    provider = Plur1busMemoryProvider({"autoRecall": True})
    runtime._embedding.embed = lambda t, *_a, **_k: [0.9, 0.23] if "wine" in t else [1., 0.]
    db = lancedb.connect(str(runtime._writer_route.path))
    try:
        turn = str(uuid4())
        first = runtime._remember("A yellow chair.", "s", "user", source_turn_id=turn)
        second = runtime._remember("A bottle of wine.", "s", "user", source_turn_id=turn)
        preview = provider._run_recall("Remember the chair?", "s", runtime)
        assert isinstance(preview, PreparedRecall)
        assert "yellow chair" in preview and "bottle of wine" in preview
        assert f"memory-id={first}" in preview and f"memory-id={second}" not in preview
        if edited:
            where = f"id = '{first}'"
            replacement = "Replaced after rendering."
            db.open_table("memories").update(where=where, values={"content": replacement})
            updated = dict(dict(metadata(db))[first], text=replacement)
            db.open_table("metadata").update(where=where, values={"metadataJson": json.dumps(updated)})
        provider._format_recall_context(preview)
    finally:
        provider.shutdown()
        runtime.shutdown()
        assert runtime._shutdown_complete.wait(5)
    assert used(db) == ([] if edited else [(first, 1)])


def example(number, binding):
    key = str(UUID(int=number))
    stamp = {"id": key, "agentId": "main", "scopeKey": binding.scope_key}
    fields = {"status": "active", "aclBindings": binding.as_dict()}
    content = f"Example {number}."
    details = {**fields, "scopeKey": binding.scope_key, "text": content, "lastDynamicsAt": 1_600_000_000_000,
               "halfLifeDays": 30, "memoryStrength": 1.0}
    return {**stamp, **fields, "content": content}, {**stamp, "metadataJson": json.dumps(details)}


def store(root, owners, *, namespace="", cards=True, limit=300, duplicate=""):
    config = {"dailyConsolidation": {"dynamicsDecayMaxRows": limit}}
    path = root / "lancedb/main"
    if namespace:
        config["namespaces"] = {"activeWriteNamespace": namespace, "activeRecallNamespaces": [namespace]}
        path = root / "lancedb-namespaces" / namespace / "main"
    domain = Plur1busDomain(root, "main", config, metadata_path=path)
    db = lancedb.connect(str(path))
    canonical, sidecars = map(list, zip(*(example(i, who) for i, who in enumerate(owners, 1))))
    if duplicate == "archived":
        canonical.append(dict(canonical[0], status="archived"))
    if duplicate == "metadata":
        sidecars.append(sidecars[0].copy())
    if cards:
        db.create_table("memories", data=canonical)
    db.create_table("metadata", data=sidecars)
    visible = [dict(row, _namespace=namespace or "default") for row in canonical[:len(owners)]]
    return domain, db, visible


@pytest.mark.parametrize("wrong", ["namespace", "user", "account", "content", "unstamped", "moved-writer"])
def test_delayed_usage_rejects_a_different_display_binding_even_when_id_is_equal(tmp_path, wrong):
    who = actor()
    domain, db, visible = store(tmp_path, [who])
    if wrong == "namespace":
        visible[0]["_namespace"] = "shared-readonly"
    if wrong == "user":
        visible[0]["aclBindings"] = actor("456").as_dict()
    if wrong == "account":
        visible[0]["aclBindings"] = actor(account="b").as_dict()
    if wrong == "content":
        visible[0]["content"] = "The version shown earlier."
    if wrong == "unstamped":
        visible[0].pop("aclBindings")
    if wrong == "moved-writer":
        _, db, _ = store(tmp_path, [who], namespace="new")
        domain._metadata_path = tmp_path / "lancedb-namespaces/new/main"
    reinforce_recall(domain, visible, acl_bindings=who.as_dict())
    assert not used(db)


@pytest.mark.parametrize("duplicate", ["archived", "metadata"])
def test_usage_skips_an_ambiguous_id_but_keeps_the_other_exact_credit(tmp_path, duplicate):
    who = actor()
    domain, db, visible = store(tmp_path, [who, who], duplicate=duplicate)
    reinforce_recall(domain, visible + visible, acl_bindings=who.as_dict())
    assert used(db) == [(visible[1]["id"], 1)]


@pytest.mark.parametrize("duplicate", ["archived", "metadata"])
def test_ambiguous_id_cannot_block_decay_of_an_unrelated_card(tmp_path, duplicate):
    who = actor()
    domain, db, visible = store(tmp_path, [who, who], duplicate=duplicate)
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert result["complete"] and result["changed"] == 1
    assert [key for key, row in metadata(db) if row["memoryStrength"] < 1.0] == [visible[1]["id"]]


@pytest.mark.parametrize("cards", [True, False])
def test_decay_resume_point_belongs_to_the_account_even_for_same_scope_key(tmp_path, cards):
    one, two = actor(), actor(account="b")
    assert one.scope_key == two.scope_key
    domain, db, visible = store(tmp_path, [two, one], cards=cards, limit=1)
    first = domain.run_dynamics(acl_bindings=one.as_dict())
    assert first["nextCursor"] == visible[0]["id"] and first["changed"] == 0
    second = domain.run_dynamics(acl_bindings=two.as_dict())
    assert second["nextCursor"] == visible[0]["id"] and second["changed"] == 1
    assert [key for key, row in metadata(db) if row["memoryStrength"] < 1.0] == [visible[0]["id"]]
    assert domain.run_dynamics(acl_bindings=one.as_dict())["changed"] == 1


def test_decay_cannot_resume_another_writer_namespace(tmp_path):
    who = actor()
    first, _, _ = store(tmp_path, [who, who], namespace="alpha", limit=1)
    second, db, visible = store(tmp_path, [who, who], namespace="beta", limit=1)
    first.run_dynamics(acl_bindings=who.as_dict())
    result = second.run_dynamics(acl_bindings=who.as_dict())
    assert result["nextCursor"] == visible[0]["id"] and result["changed"] == 1
    assert [key for key, row in metadata(db) if row["memoryStrength"] < 1.0] == [visible[0]["id"]]


def test_decay_rejects_mismatched_physical_table_even_when_both_rows_look_identical(tmp_path):
    who = actor()
    domain, _, _ = store(tmp_path, [who])
    other, db, _ = store(tmp_path, [who], namespace="other")
    domain._metadata_path = other._metadata_path
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert not result["complete"] and not result["changed"]
    assert all(row["memoryStrength"] == 1.0 for _, row in metadata(db))


def test_an_unstamped_canonical_card_cannot_inherit_a_named_chat(tmp_path):
    who = actor()
    domain, db, _ = store(tmp_path, [who], cards=False)
    row, _ = example(1, binding_from_scope("main"))
    db.create_table("memories", data=[row])
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert result["complete"] and not result["changed"] and result["skipped"] == 1


def test_aggregate_decay_skips_unprovable_metadata_instead_of_guessing_a_chat(tmp_path):
    who = actor()
    domain, db, _ = store(tmp_path, [who], cards=False)
    result = domain.run_dynamics(acl_bindings=domain.own_cards_selector(lambda row: who))
    assert result["complete"] and not result["changed"] and result["skipped"] == 1
    assert all(row["memoryStrength"] == 1.0 for _, row in metadata(db))


@pytest.mark.parametrize("change", ["account", "writer"])
def test_hourly_rate_gate_runs_once_for_each_writer_and_account(tmp_path, change):
    from types import SimpleNamespace
    from plur1bus_hermes.jobs import run_jobs

    one, two = actor(), actor(account="b")
    first = store(tmp_path, [one, two], namespace="alpha")
    second = first if change == "account" else store(tmp_path, [one], namespace="beta")

    def run(target, owner):
        domain, db, _ = target

        def factory(*args):
            return SimpleNamespace(_domain=domain, _table=lambda **kw: (db.open_table("memories"), False),
                                   config=domain.config, shutdown=lambda **kw: None, agent_id="main",
                                   scope_binding=owner)

        report = run_jobs(tmp_path, domain.config, "main", "hourly", runtime_factory=factory, scope=owner.as_dict())
        return report["results"]["dynamics"]

    assert run(first, one)["changed"] == 1
    assert run(first, one)["reason"] == "rate-limited"
    target = two if change == "account" else one
    assert run(second, target).get("changed") == 1
    assert run(second, target)["reason"] == "rate-limited"


def test_metadata_duplicate_on_page_boundary_is_skipped_without_a_stuck_cursor(tmp_path):
    who = actor()
    domain, db, visible = store(tmp_path, [who, who], limit=1, duplicate="metadata")
    first = domain.run_dynamics(acl_bindings=who.as_dict())
    assert first["nextCursor"] == visible[0]["id"] and first["changed"] == 0
    second = domain.run_dynamics(acl_bindings=who.as_dict())
    assert second["complete"] and second["changed"] == 1
    assert [key for key, row in metadata(db) if row["memoryStrength"] < 1.0] == [visible[1]["id"]]


@pytest.mark.parametrize("kind", ["metadata", "memories"])
def test_usage_and_decay_do_not_follow_symlinked_sibling_tables(tmp_path, kind):
    who = actor()
    domain, _, visible = store(tmp_path, [who])
    other, db, _ = store(tmp_path, [who], namespace="other")
    link = domain._metadata_path / f"{kind}.lance"
    link.rename(link.with_suffix(".bak"))
    link.symlink_to(other._metadata_path / f"{kind}.lance", target_is_directory=True)
    reinforce_recall(domain, visible, acl_bindings=who.as_dict())
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert not result["complete"] and not result["changed"] and not used(db)
    assert all(row["memoryStrength"] == 1.0 for _, row in metadata(db))


@pytest.mark.parametrize("tamper", ["missing-actor", "disputed", "pending", "invalid-id", "empty", "null"])
def test_usage_drops_invalid_credit_and_preserves_valid_sibling(tmp_path, tamper):
    who = actor()
    domain, db, visible = store(tmp_path, [who, who])
    key = visible[0]["id"]
    details = dict(metadata(db))[key]
    if tamper == "missing-actor":
        details.pop("aclBindings")
    if tamper == "disputed":
        details.update(epistemicStatus="disputed")
    if tamper == "pending":
        details.update(plur1bus_status="pending_review")
    if tamper == "invalid-id":
        visible[0]["id"] = "' malformed"
    if tamper == "empty":
        visible[0]["id"] = ""
    if tamper == "null":
        visible[0] = None
    db.open_table("metadata").update(where=f"id = '{key}'", values={"metadataJson": json.dumps(details)})
    reinforce_recall(domain, visible, acl_bindings=who.as_dict())
    assert used(db) == [(visible[1]["id"], 1)]


def test_prepared_batch_cannot_be_replayed_by_another_account(tmp_path, monkeypatch):
    one, two = actor(), actor(account="b")
    domain, db, visible = store(tmp_path, [one, two])
    with monkeypatch.context() as isolated:
        isolated.setattr(domain, "_dynamics_execute_batch", lambda *a: (False, "interrupted"))
        assert not domain.run_dynamics(acl_bindings=one.as_dict())["complete"]
    journal = list((domain.state_dir / "job-cursors").glob("dynamics-decay-*-prepared.json"))
    assert len(journal) == 1
    assert domain.run_dynamics(acl_bindings=two.as_dict())["changed"] == 1
    assert [key for key, row in metadata(db) if row["memoryStrength"] < 1.0] == [visible[1]["id"]]
    assert journal[0].exists()
    reopened = Plur1busDomain(tmp_path, "main", domain.config)
    assert reopened.run_dynamics(acl_bindings=one.as_dict())["changed"] == 1
    assert not journal[0].exists()


def test_ambiguous_batches_stop_querying_when_the_deadline_expires(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import domain as domain_module

    who = actor()
    domain, db, _ = store(tmp_path, [who] * 9, duplicate="archived")
    table = db.open_table("memories")
    calls = []
    original = table.search

    def search(*args, **kwargs):
        calls.append(True)
        return original(*args, **kwargs)

    monkeypatch.setattr(table, "search", search)
    monkeypatch.setattr(domain, "_memory_table", lambda: table)
    monkeypatch.setattr(domain_module, "time", SimpleNamespace(
        monotonic=lambda: 241.0 if calls else 0.0, time=lambda: 1_800_000_000))
    job = domain.run_dynamics(acl_bindings=who.as_dict())
    assert job["deadlineHit"] and not job["complete"] and not job["changed"]
    assert len(calls) == 1
    assert all(row["memoryStrength"] == 1.0 for _, row in metadata(db))


def test_named_private_workspace_does_not_share_cursor_or_inherit_unnamed_data(tmp_path):
    one, two = [binding_from_scope("main", {"workspaceIdentity": label}) for label in ("alpha", "beta")]
    assert one.scope_key == two.scope_key
    domain, db, visible = store(tmp_path, [two, one], limit=1)
    domain.run_dynamics(acl_bindings=one.as_dict())
    result = domain.run_dynamics(acl_bindings=two.as_dict())
    assert result["nextCursor"] == visible[0]["id"] and result["changed"] == 1
    visible[1].pop("aclBindings")
    reinforce_recall(domain, visible[1:], acl_bindings=one.as_dict())
    assert not used(db)


@pytest.mark.parametrize("claim,other", [("account", "other"), ("userId", "999"), ("platform", "signal"),
                                          ("chatId", "999"), ("scope", "workspace"), ("sourceRole", "wiki")])
def test_a_contradictory_sparse_metadata_claim_blocks_only_that_card(tmp_path, claim, other):
    who = actor()
    domain, db, visible = store(tmp_path, [who, who])
    sidecars = [dict(example(i, who)[1], **{claim: other if i == 1 else ""}) for i in (1, 2)]
    db.create_table("metadata", data=sidecars, mode="overwrite")
    reinforce_recall(domain, visible, acl_bindings=who.as_dict())
    assert used(db) == [(visible[1]["id"], 1)]
    before = dict(metadata(db))[visible[0]["id"]]
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert result["complete"] and result["skipped"] == 1
    assert dict(metadata(db))[visible[0]["id"]] == before


def test_ancestor_symlink_cannot_redirect_private_decay_state(tmp_path):
    who = actor()
    root = tmp_path / "profile"
    domain, db, _ = store(root, [who])
    foreign = tmp_path / "other"
    foreign.mkdir()
    (root / "state").mkdir(exist_ok=True)
    domain.state_dir.symlink_to(foreign, target_is_directory=True)
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert not result["complete"] and not list(foreign.iterdir())
    assert all(row["memoryStrength"] == 1.0 for _, row in metadata(db))


def test_recovered_batch_preserves_external_updates_to_an_opaque_sidecar_column(tmp_path, monkeypatch):
    who = actor()
    domain, db, visible = store(tmp_path, [who])
    db.create_table("metadata", data=[dict(example(1, who)[1], provenance="before")], mode="overwrite")
    with monkeypatch.context() as isolated:
        isolated.setattr(domain, "_dynamics_execute_batch", lambda *a: (False, "interrupted"))
        assert not domain.run_dynamics(acl_bindings=who.as_dict())["complete"]
    db.open_table("metadata").update(where=f"id = '{visible[0]['id']}'", values={"provenance": "after"})
    result = domain.run_dynamics(acl_bindings=who.as_dict())
    assert not result["complete"] and not result["changed"]
    assert db.open_table("metadata").search().limit(1).to_list()[0]["provenance"] == "after"
