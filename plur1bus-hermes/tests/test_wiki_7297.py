"""The Wiki uses the current writer and the admitted private owner, including every retry."""
from dataclasses import replace
import json
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest

from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity, _CURRENT_IDENTITY
from plur1bus_controls.telegram_reviews import _command_proof
from plur1bus_hermes.runtime import Plur1busRuntime
from plur1bus_hermes.tombstone import read_tombstones_from_registry

OWNER = RequestIdentity("telegram", "347", "347", "dm", "alpha", True, account="41", workspace_id="hermes")


def proof(text, owner=OWNER, **extra):
    bot = SimpleNamespace(username="WikiBot", id=41)
    raw = SimpleNamespace(text=text, from_user=SimpleNamespace(id=owner.user_id, is_bot=False),
                          chat=SimpleNamespace(type="private", id=owner.chat_id), message_id="17", **extra)
    event = SimpleNamespace(text=text, raw_message=raw, source=SimpleNamespace(message_id="17"), message_id="17")
    return _command_proof(event, owner, bot)


@pytest.fixture
def wiki(tmp_path, monkeypatch):
    config = {"agentId": "writer", "_hermesProfile": "alpha", "embedding": {"dimensions": 2},
              "controls": {"allowedUserIds": ["347"]}, "hermesHome": str(tmp_path)}
    runtime = Plur1busRuntime(tmp_path, config, "writer", OWNER.as_scope())
    runtime._embedding.embed = Mock(return_value=[1.0, 0.0])
    app = Plur1busControlsPlugin({"hermesHome": str(tmp_path)})
    monkeypatch.setattr(app, "_runtime", Mock(return_value=runtime))
    monkeypatch.setattr(app, "_shutdown_runtime", Mock())
    monkeypatch.setattr("plur1bus_hermes.review_routes.verified_telegram_owner", lambda *_: False)

    def send(args, actor=OWNER, current=OWNER, native=None, **extra):
        app._review_actor.set(actor)
        app._review_proof.set(proof(native if native is not None else "/wiki " + args, actor or OWNER, **extra))
        token = _CURRENT_IDENTITY.set(current)
        try:
            return json.loads(app.handle_command("wiki " + args))
        finally:
            _CURRENT_IDENTITY.reset(token)

    def table():
        return runtime._table(create=False)[0]

    def rows():
        return table().to_arrow().to_pylist()

    def add(text):
        result = send("add " + text)
        assert result["status"] == "added"
        return result["id"]

    yield SimpleNamespace(send=send, add=add, table=table, rows=rows, app=app, runtime=runtime,
                          domain=runtime._domain, config=runtime.config, root=tmp_path)
    runtime.shutdown()


def test_telegram_alias_binds_the_exact_human_message_including_quoted_and_punctuated_text():
    text = 'Add R&D: "a"   b*|_  € 🐇'
    alias = proof("/WiKi@WikiBot " + text)
    assert alias and alias == proof("/plur1bus WiKi " + text)
    assert alias != proof("/wiki " + text.replace("   ", " "))
    assert alias != proof("/wiki " + text.lower())
    assert not proof("/wiki@OtherBot " + text)
    assert not proof("/wiki " + text, forward_origin=True)
    assert proof("/wiki add Test: " + "a" * 1_000)
    assert not proof("/plur1bus review " + "a" * 1_000)


@pytest.mark.parametrize("case", ["no-actor", "no-current", "no-proof", "changed-message", "different-sender",
                                  "wrong-account", "group", "wrong-profile", "forwarded", "other-agent",
                                  "multi-user", "security-denial", "disabled"])
def test_missing_private_grant_or_changed_actor_is_never_authority(wiki, case):
    options, args = {
        "no-actor": (dict(actor=None), "add Test: secret"),
        "no-current": (dict(current=None), "add Test: secret"),
        "no-proof": (dict(native="/nothing"), "add Test: secret"),
        "changed-message": (dict(native="/wiki add Test: allowed"), "add Test: secret"),
        "different-sender": (dict(current=replace(OWNER, user_id="21")), "add Test: secret"),
        "wrong-account": (dict(current=replace(OWNER, account="42")), "add Test: secret"),
        "group": (dict(current=replace(OWNER, chat_type="group")), "add Test: secret"),
        "wrong-profile": (dict(current=replace(OWNER, profile="other")), "add Test: secret"),
        "forwarded": (dict(forward_origin=True), "add Test: secret"),
        "other-agent": ({}, "add Test: secret --agent other"),
    }.get(case, ({}, "add Test: secret"))
    if case == "multi-user":
        wiki.config["controls"]["allowedUserIds"] = ["347", "43"]
    if case == "security-denial":
        wiki.config["security"] = {"allowedChatIds": ["347"]}
    if case == "disabled":
        wiki.config["enabled"] = False
    result = wiki.send(args, **options)
    assert result["status"] in {"denied", "invalid"}
    assert "secret" not in str(result)
    assert wiki.table() is None
    wiki.runtime._embedding.embed.assert_not_called()


def test_wiki_add_keeps_exact_punctuation_and_never_enters_graph_trust_or_normal_recall(wiki):
    text = 'Paper: "a"  *b* _c_ | literal \\ and 👩‍🏫'
    key = wiki.add(text)
    row, = wiki.rows()
    assert row["id"] == key and row["content"] == text
    assert row["sourceRole"] == "wiki" and row["epistemicStatus"] == "untrusted"
    metadata, = wiki.domain._metadata_rows()
    data = wiki.domain._metadata_json(metadata)
    assert data["memoryKind"] == "wiki" and data["summary"] == "[Wiki] Paper"
    assert not data["emotionAttributable"] and not data["neverForget"]
    assert not (wiki.domain.workspace_dir / "plur1bus/memories" / f"{key}.md").exists()
    assert not (wiki.domain.neo_dir / "memory-cognition.jsonl").exists()
    assert not (wiki.domain.neo_dir / "memory-graph.jsonl").exists()
    assert wiki.send("aDd " + text)["status"] == "duplicate"
    assert len(wiki.rows()) == 1
    assert wiki.send("Paper")["entries"][0]["text"] == text
    assert "Paper" not in wiki.runtime.recall("Paper")
    assert wiki.runtime.expand_memory(key, session_id=row["sessionId"]) is None


def test_exact_entry_wins_beyond_the_ann_limit_and_ordinary_fallback_works(wiki):
    key = wiki.add("Material: Green oak")
    wiki.table().update(where=f"id = '{key}'", values={"vector": [-1.0, 0.0]})
    for n in range(10):
        wiki.add(f"Material list {n}: nearer vector")
    result = wiki.send("ＭＡＴＥＲＩＡＬ")
    assert result["status"] == "found" and result["entries"][0]["id"] == key
    assert result["more"] and len(result["entries"]) <= 8
    fallback = wiki.runtime._remember("The blue bird lives in the garden.", "direct", "user")
    answer = wiki.send("blue bird")
    assert answer["entries"][0]["id"] == fallback
    assert answer["entries"][0]["kind"] == "memory"
    assert wiki.send("delete id:" + fallback)["status"] in {"not-wiki", "not-found"}
    assert not read_tombstones_from_registry(wiki.root, "writer")


@pytest.mark.parametrize("change", [
    {"ownerUser": "987"}, {"chatScope": "987"}, {"agentId": "other"}, {"scopeKey": "other"},
    {"expiresAt": 1}, {"status": "archived"}, {"epistemicStatus": "disputed"},
    {"epistemicStatus": "invalidated"}, {"type": "person"},
])
def test_unavailable_origins_status_and_review_boundaries_apply_to_lookup_and_deletion(wiki, change):
    key = wiki.add("Glacier: protected")
    wiki.table().update(where=f"id = '{key}'", values=change)
    for args in ("glacier", "delete Glacier", "delete id:" + key):
        result = wiki.send(args)
        assert "protected" not in str(result) and key not in str(result)
        assert result["status"] in {"not-found", "unavailable"}
    assert not read_tombstones_from_registry(wiki.root, "writer")


def test_duplicate_and_similar_terms_offer_ids_only_without_deleting_or_escalating_to_nonce(wiki):
    keys = {wiki.add("Archiv: eins"), wiki.add("Archiv: zwei")}
    for command in ("DElete archiv", "löschen Arch", "loeschen Arch"):
        result = wiki.send(command)
        assert {row["id"] for row in result["entries"]} == keys
        assert result["status"] in {"ambiguous", "similar"} and "nonce" not in result
    assert all(row["status"] == "active" for row in wiki.rows())
    assert not read_tombstones_from_registry(wiki.root, "writer")


def test_name_deletion_requires_bound_confirmation_and_preserves_committed_tombstone_on_repeat(wiki):
    key = wiki.add("Kreis: runder Platz")
    other = wiki.add("Kreis mit Park: anderer Ort")
    preview = wiki.send("delete KREIS")
    assert preview["status"] == "confirmation_required"
    assert preview["id"] == key and key in preview["confirmWith"]
    assert not read_tombstones_from_registry(wiki.root, "writer")
    confirm = preview["confirmWith"].removeprefix("/plur1bus wiki ")
    assert wiki.send(confirm)["status"] == "deleted"
    committed = read_tombstones_from_registry(wiki.root, "writer")
    assert committed[-1]["status"] == "committed"
    assert wiki.send(confirm)["status"] == "deleted"
    assert wiki.send("delete id:" + key)["status"] == "deleted"
    assert read_tombstones_from_registry(wiki.root, "writer") == committed
    assert {r["id"] for r in wiki.rows() if r["status"] == "active"} == {other}
    assert wiki.send("add Kreis: runder Platz")["status"] == "blocked"
    assert len(wiki.rows()) == 2


@pytest.mark.parametrize("case", ["wrong-id", "old-row", "metadata", "duplicate-id", "expired", "different-route"])
def test_confirmation_never_authorizes_a_different_revision_or_another_row(wiki, case):
    key = wiki.add("One: first")
    other = wiki.add("Two: second")
    preview = wiki.send("delete id:" + key)
    confirm = preview["confirmWith"].removeprefix("/plur1bus wiki ")
    if case == "wrong-id":
        confirm = confirm.replace(key, other)
    elif case == "old-row":
        wiki.table().update(where=f"id = '{key}'", values={"content": "One: changed"})
    elif case == "metadata":
        table = wiki.domain._metadata_table()
        table.update(where=f"id = '{key}'", values={"metadataJson": "{}"})
    elif case == "duplicate-id":
        row = next(item for item in wiki.rows() if item["id"] == key)
        wiki.table().add([row])
    elif case == "expired":
        pending = wiki.app._confirmations._items
        pending[preview["nonce"]] = replace(pending[preview["nonce"]], expires_at=0)
    else:
        wiki.runtime._writer_route = replace(wiki.runtime._writer_route, name="new")
    assert wiki.send(confirm)["status"] not in {"deleted", "confirmation_required"}
    assert all(row["status"] == "active" for row in wiki.rows())
    assert not read_tombstones_from_registry(wiki.root, "writer")


def test_legacy_memory_kind_column_is_used_without_adding_it_to_other_tables(wiki):
    wiki.runtime._remember("Test first", "direct", "user")
    table = wiki.table()
    assert "memoryKind" not in table.schema.names
    table.add_columns({"memoryKind": "'memory'"})
    key = wiki.add("Wort: initial")
    assert next(row for row in wiki.rows() if row["id"] == key)["memoryKind"] == "wiki"
    assert wiki.send("wort")["entries"][0]["id"] == key
    assert "initial" not in wiki.runtime.recall("Wort")


def test_unreadable_store_is_an_error_and_never_echoes_a_path(wiki, monkeypatch):
    wiki.add("Atlas: bound")
    monkeypatch.setattr(wiki.runtime, "_table", Mock(side_effect=OSError("/private/source")))
    result = wiki.send("Atlas")
    assert result["status"] == "unavailable" and "private/source" not in str(result)
    assert "bound" not in str(result)


@pytest.mark.parametrize("text", ["add missing separator", "add : body", "add title:", "delete",
                                    "delete id:not-a-uuid", "delete id:" + str(uuid4()) + " trailing",
                                    "add Title: " + "a" * 5_000, "delete all --confirm", "add a:\0b"])
def test_invalid_input_is_rejected_before_read_or_embedding(wiki, text):
    result = wiki.send(text)
    assert result["status"] in {"invalid", "denied"}
    assert wiki.table() is None
    wiki.runtime._embedding.embed.assert_not_called()


@pytest.mark.parametrize("kind", ["native", "legacy"])
def test_wiki_kind_is_never_a_generic_edit_source_or_scheduled_automation_target(wiki, kind):
    from plur1bus_hermes import owner_review
    from plur1bus_hermes.critical import can_use_for_automation, reviewable_memory
    from plur1bus_hermes.reviewed_edits import reviewed_card
    from plur1bus_hermes.shared_pools import SharedPoolStore, SharedPrincipal
    key = wiki.add("Source: private wiki")
    if kind == "legacy":
        table = wiki.table()
        table.add_columns({"memoryKind": "'wiki'"})
        table.update(where=f"id = '{key}'", values={"sourceRole": "migration"})
    row, = wiki.rows()
    scope = wiki.runtime.scope_binding.as_dict()
    assert not can_use_for_automation(row)
    assert not reviewable_memory(row, 1_800_000_000_000)
    assert not reviewed_card(wiki.runtime, key)
    assert not wiki.domain._hydrate_ids(wiki.table(), {key}, 1, acl_bindings=scope)
    assert not wiki.domain._automation_rows([row], wiki.domain._scope_selector(acl_bindings=scope))
    assert wiki.domain._knowledge_source_lifecycle(row) != "eligible"
    with pytest.raises(ValueError):
        wiki.domain.share_memory(wiki.table(), key, acl_bindings=scope)
    with pytest.raises(ValueError):
        SharedPoolStore(wiki.root, SharedPrincipal(workspace="private")).copy(row, source_agent="writer")
    assert not owner_review.propose_operation(wiki.runtime, OWNER, "memory_forget", {"id": key})["ok"]
    assert not wiki.runtime._correct_locked(key, "replacement", "generic")
    assert not wiki.runtime.forget(key)
    assert wiki.rows() == [row]
    assert wiki.send("delete id:" + key)["status"] == "confirmation_required"


@pytest.mark.parametrize("projection", ["card", "metadata"])
def test_last_wiki_source_check_prevents_deleting_a_changed_card_after_confirmation(wiki, monkeypatch, projection):
    key = wiki.add("State: reviewed")
    preview = wiki.send("delete State")
    consume = wiki.app._confirmations.consume

    def changed(*args):
        accepted = consume(*args)
        if projection == "card":
            wiki.table().update(where=f"id = '{key}'", values={"content": "State: different"})
        else:
            metadata, = wiki.domain._metadata_rows()
            new = dict(wiki.domain._metadata_json(metadata), summary="Revised after confirmation")
            wiki.domain._metadata_table().update(where=f"id = '{key}'", values={"metadataJson": json.dumps(new)})
        return accepted

    monkeypatch.setattr(wiki.app._confirmations, "consume", changed)
    assert wiki.send(preview["confirmWith"].removeprefix("/plur1bus wiki "))["status"] != "deleted"
    assert wiki.rows()[0]["status"] == "active"
    assert not read_tombstones_from_registry(wiki.root, "writer")


@pytest.mark.parametrize("channel", ["discord", "slack"])
def test_messenger_alias_accepts_only_bound_original_text_and_mapped_owner(tmp_path, channel):
    from plur1bus_hermes.review_messenger import answer_command, command_key
    identity = replace(OWNER, platform=channel, chat_id="channel", user_id="member",
                       account="tenant:account", scope_type="agent-private")
    config = {"agentId": "writer", "_hermesProfile": "alpha", "embedding": {"dimensions": 2},
              "recall": {"contextWeighting": {"owners": {"writer": [f"{channel}:member"]}}},
              "hermesHome": str(tmp_path)}
    runtime = Plur1busRuntime(tmp_path, config, "writer", identity.as_scope())
    try:
        runtime._embedding.embed = Mock(return_value=[1.0, 0.0])
        bridge = SimpleNamespace(_controls=Plur1busControlsPlugin())
        args = "add Orchid: red   flowers"
        route = SimpleNamespace(identity=identity, owner=lambda: bridge, live=lambda: True, key=(tmp_path,),
                                command=command_key("/Wiki " + args))
        assert route.command is not None and route.command == command_key("/plur1bus wiki " + args)
        assert "added" not in answer_command(bridge, route, runtime, identity, "wiki", [args.replace("   ", " ")])
        assert runtime._table(create=False)[0] is None
        assert json.loads(answer_command(bridge, route, runtime, identity, "wiki", [args]))["status"] == "added"
        runtime.config["recall"]["contextWeighting"]["owners"]["writer"] = []
        assert json.loads(answer_command(bridge, route, runtime, identity, "wiki", [args]))["status"] == "denied"
    finally:
        runtime.shutdown()


@pytest.mark.parametrize("scope", ["agent-private", "workspace"])
def test_migration_retains_wiki_kind_and_original_owner_across_both_entry_points(scope):
    from plur1bus_hermes.migrate import _card_from_legacy
    from plur1bus_hermes.workspace_migrate import _workspace_card
    from plur1bus_hermes.memory_kind import memory_card, wiki_entry
    original = {"id": str(uuid4()), "scope": scope, "status": "active", "agentId": "source",
                "memoryKind": "wiki", "text": "Key: imported entry", "origin": "note", "vector": [.2, .1]}
    if scope == "workspace":
        original.update(workspaceId="docs", workspaceKey="docs")
    for row in (_card_from_legacy(original, "target", "source"),
                _workspace_card(original, "target", "source", [.1, .2])):
        assert wiki_entry(row) and not memory_card(row)
        assert row["agentId"] == "target" and row["scopeType"] == scope
        assert row["workspaceIdentity"] == ("docs" if scope == "workspace" else "")
        assert row["epistemicStatus"] == "untrusted"
    for foreign in (dict(original, storedBy="other-agent"), dict(original, origin="group")):
        with pytest.raises(ValueError):
            _card_from_legacy(foreign, "target", "source")


def test_private_wiki_import_is_searchable_and_workspace_wiki_never_changes_scope(wiki, tmp_path):
    import lancedb
    from plur1bus_hermes.migrate import _copy_agent_cards
    snapshot = tmp_path / "snapshot"
    records = [{"id": str(uuid4()), "scope": "agent-private", "status": "active", "agentId": "source",
                "memoryKind": "wiki", "storedBy": "source", "text": "Plant: native import", "origin": "note",
                "vector": [1., 0.],
                "workspaceId": "", "workspaceKey": "", "type": "observation"}]
    records.append(dict(records[0], id=str(uuid4()), scope="workspace", workspaceId="team", workspaceKey="team",
                        text="Plant: unavailable"))
    source = lancedb.connect(str(snapshot / "lancedb-namespaced/source"))
    source.create_table("memories", records)
    assert _copy_agent_cards(snapshot, tmp_path, "source", "writer")["cardsCopied"] == 2
    found = wiki.send("Plant")
    assert found["status"] == "found" and len(found["entries"]) == 1
    assert "native import" in found["entries"][0]["text"] and "unavailable" not in str(found)
    assert "Plant:" not in wiki.runtime.recall("Plant")
    from plur1bus_hermes.reembed_staged import plan_staged_reembed
    next_model = {"embedding": {"provider": "test", "model": "fixture", "dimensions": 3}}
    assert plan_staged_reembed(tmp_path, "writer", next_model)["sourceCards"] == 2


def test_verified_telegram_home_is_checked_on_every_request(wiki, monkeypatch):
    wiki.config["controls"].clear()
    assert wiki.send("add Lamp: blue")["status"] == "denied"
    check = Mock(return_value=True)
    monkeypatch.setattr("plur1bus_hermes.review_routes.verified_telegram_owner", check)
    wiki.add("Lamp: blue")
    check.assert_called_once()
    check.return_value = False
    assert wiki.send("Lamp")["status"] == "denied"
    assert check.call_count == 2


def test_quoted_command_name_never_bypasses_the_proof_or_opens_a_writer(wiki):
    result = json.loads(wiki.app.handle_command('"wiki" add Hello: text'))
    assert result["status"] == "denied"
    wiki.app._runtime.assert_not_called()


@pytest.mark.parametrize("vector", [None, [], [0., 0.], [float("nan"), 0.]])
def test_missing_query_embedding_never_uses_an_unranked_wiki_scan_as_memory_results(wiki, vector):
    wiki.add("Title: bound")
    wiki.runtime._embedding.embed.return_value = vector
    assert wiki.send("Title")["status"] == "unavailable"


def test_lists_keep_complete_entry_ids_inside_the_message_budget():
    from plur1bus_hermes.wiki import reply
    rows = [{"id": str(uuid4()), "kind": "wiki", "text": "🍋" * 300} for _ in range(8)]
    encoded = reply("found", german=True, entries=rows, more=False)
    answer = json.loads(encoded)
    assert 0 < len(encoded.encode("utf-16-le")) <= 7800
    assert answer["more"] is True
    assert answer["entries"] and answer["entries"] == rows[:len(answer["entries"])]


def test_term_only_scans_do_not_read_vectors(wiki):
    from plur1bus_hermes.wiki import _pages
    wiki.add("Term: stored")
    pages = list(_pages(wiki.table(), wiki))
    assert pages and "vector" not in pages[0][0]


@pytest.mark.parametrize("change", [
    {"agent_id": "beta"}, {"storedBy": "other"}, {"scope_type": "workspace"},
    {"sourceChatId": "321"}, {"source": {"agentId": "other"}}, {"id": str(uuid4())},
])
def test_wiki_visibility_checks_secondary_aliases_and_nested_stamps_on_the_same_entry(wiki, change):
    key = wiki.add("Cork: hidden")
    details, = wiki.domain._metadata_rows()
    payload = dict(wiki.domain._metadata_json(details), **change)
    wiki.domain._metadata_table().update(where=f"id = '{key}'", values={"metadataJson": json.dumps(payload)})
    for args in ("Cork", "delete Cork", "delete id:" + key):
        answer = wiki.send(args)
        assert answer["status"] in {"not-found", "unavailable"}
        assert key not in str(answer) and "hidden" not in str(answer)
