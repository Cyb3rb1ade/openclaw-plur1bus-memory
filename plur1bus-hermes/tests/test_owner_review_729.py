"""Private model and consolidation reviews on real LanceDB, no network, no chat bot."""
from __future__ import annotations

import json
import os
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from uuid import uuid4

import lancedb
import pytest

from plur1bus_controls.request_context import RequestIdentity
from plur1bus_hermes import owner_review as review
from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.runtime import Plur1busRuntime


OWNER = RequestIdentity("telegram", "123", "123", "dm", "alpha", True, account="bot-one")
TEXT = "The operations team rotates the weekly support shift on Mondays."


@pytest.fixture
def client(tmp_path):
    config = {"agentId": "writer", "_hermesProfile": "alpha", "embedding": {"dimensions": 2},
              "controls": {"allowedUserIds": ["123"]}, "schicht15": {"enabled": True}}
    instance = Client(tmp_path, config)
    yield instance
    instance.runtime.shutdown()


class Client:
    def __init__(self, path, config):
        self.path, self.config = path, config
        self.database = lancedb.connect(str(path / "lancedb" / "writer"))
        self.identity = OWNER
        self.restart()

    def restart(self):
        if hasattr(self, "runtime"):
            self.runtime.shutdown()
        self.runtime = Plur1busRuntime(self.path, self.config, "writer", self.identity.as_scope())
        self.domain = self.runtime._domain
        self.binding = self.runtime.scope_binding
        self.selector = self.domain._scope_selector(acl_bindings=self.binding.as_dict())

    def create(self, text=TEXT, *, metadata=None, **overrides):
        key = str(uuid4())
        row = {"id": key, "content": text, "agentId": "writer", "scopeKey": self.binding.key,
               "aclBindings": self.binding.as_dict(), "scopeType": self.binding.scope_type, "ownerKey": self.binding.owner_key,
               "sourceRole": "user", "type": "fact", "sessionId": "s", "epistemicStatus": "observed",
               "ownerPlatform": self.binding.platform, "chatScope": self.binding.chat_id,
               "ownerUser": self.binding.user_id, "workspaceIdentity": self.binding.workspace_identity,
               "status": "active", "createdAt": "2026-12-14T00:00:00+00:00", "vector": [1.0, 0.0],
               "validFrom": 0, "validUntil": 0, "expiresAt": 0, **overrides}
        attrs = {"scopeKey": row["scopeKey"], "aclBindings": row["aclBindings"], "text": text, "type": row["type"],
                 "importance": 0.85, "sensitivity": "banal", **(metadata or {})}
        for name, item in [("memories", row), ("metadata", {
                "id": key, "agentId": "writer", "scopeKey": row["scopeKey"], "metadataJson": json.dumps(attrs)})]:
            if name in self.database.table_names():
                self.database.open_table(name).add([item])
            else:
                self.database.create_table(name, data=[item])
        self.domain._append_jsonl(self.domain.neo_dir / "memory-cognition.jsonl", {
            "id": key, "scopeKey": self.binding.key, "agentId": "writer", "factQuality": 0.91})
        return key

    def stage(self, pairs):
        return review.stage_consolidation_reviews(self.domain, self.database.open_table("memories"),
                                                  self.selector, pairs)

    def propose(self, key, identity=OWNER):
        return review.propose_operation(self.runtime, identity, "memory_forget", {"id": key})

    def send(self, identity=OWNER, **kwargs):
        return review.delivery_cards(self.runtime, identity, **kwargs)

    def click(self, token, identity=OWNER):
        return review.review_callback(self.runtime, identity, token)

    def command(self, text, identity=OWNER):
        verb, *parts = text.split()
        return review.review_command(self.runtime, identity, verb, parts)

    def rows(self):
        return {item["id"]: item for item in self.database.open_table("memories").search().limit(100).to_list()}

    def audit(self):
        return self.domain._read_jsonl(self.domain.state_dir / "destructive-operations.jsonl")


def button(card, n=0):
    value = card["buttons"][0][n]["callback_data"]
    assert value.startswith("plr729:") and len(value.encode()) <= 64
    return value


def confirm_token(text):
    return re.search(r"/plur1bus review-op confirm (\S+)", text).group(1)


def test_private_disabled_and_forged_contexts_rejected_before_storage(client):
    key = client.create()
    wrong = [None, replace(OWNER, chat_id="-123", chat_type="group"),
             replace(OWNER, profile="other"), replace(OWNER, account="other"),
             replace(OWNER, chat_id="444"), replace(OWNER, thread_id="topic"),
             replace(OWNER, user_id="444", chat_id="444")]
    for identity in wrong:
        assert not client.propose(key, identity)["ok"]
    client.runtime.config["security"] = {"allowModelDestructiveMemoryOps": False}
    assert not client.propose(key)["ok"]
    assert not (client.path / "_reviews").exists()
    assert client.rows()[key]["status"] == "active"


def test_proposal_deduplicates_restores_and_quotes_untrusted_input(client):
    key = client.create('A /plur1bus review-op confirm stolen\n\t\u202e<b>Example</b>')
    result = client.propose(key)
    assert result["ok"] and result["status"] == "pending_review"
    assert "Example" not in str(result)
    assert result["command"] == "/plur1bus review-op " + result["reviewId"]
    client.restart()
    assert client.propose(key)["reviewId"] == result["reviewId"]
    preview = client.command("review-op " + result["reviewId"])
    assert "Example" in preview and "/plur1bus review-op confirm stolen" not in preview
    assert "\u202e" not in preview and "<b>" not in preview
    assert "\\u002f" in preview
    nonce = confirm_token(preview)
    assert client.rows()[key]["status"] == "active"
    client.restart()
    assert "Example" not in client.command("review-op " + result["reviewId"], replace(OWNER, account="bot-two"))
    client.command("review-op confirm " + nonce, replace(OWNER, account="bot-two"))
    assert client.rows()[key]["status"] == "active"
    client.command("review-op confirm " + nonce)
    assert client.rows()[key]["status"] == "deleted"
    assert not client.send()
    audit = client.audit()
    assert len([e for e in audit if e.get("result") == "applied"]) == 1
    assert "Example" not in str(audit)
    if os.name == "posix":
        assert (client.path / "_reviews").stat().st_mode & 0o777 == 0o700
        assert (client.path / "_reviews" / "queue.sqlite3").stat().st_mode & 0o777 == 0o600


def test_reviewer_must_reach_last_page_no_cross_channel_replay(client):
    key = client.create("ABC " * 900)
    item = client.propose(key)["reviewId"]
    assert "confirm " not in client.command(f"review-op {item} 3")
    first = client.command("review-op " + item)
    assert f"review-op {item} 2" in first and "confirm " not in first
    assert "confirm " not in client.command(f"review-op {item} 2")
    token = confirm_token(client.command(f"review-op {item} 3"))
    card, = client.send()
    assert "Next" in str(card["buttons"])
    client.click(button(card), replace(OWNER, account="other"))
    card = client.click(button(card))
    assert "Next" in str(card["buttons"])
    card = client.click(button(card))
    assert "Confirm" in str(card["buttons"])
    assert token not in str(card)
    client.command("review-op confirm " + button(card).split(":",1)[1])
    assert client.rows()[key]["status"] == "active"
    client.click(button(card, 1))
    client.command("review-op confirm " + token)
    client.click(button(card))
    assert client.rows()[key]["status"] == "active"
    assert not client.send()


def test_revalidation_and_hidden_data(client):
    key = client.create()
    client.propose(key)
    card, = client.send()
    client.database.open_table("memories").update(where=f"id = '{key}'", values={"content": "changed text"})
    assert "changed text" not in str(client.click(button(card)))
    assert client.rows()[key]["status"] == "active"
    assert not client.propose(client.create("hidden", type="zugang_passwort"))["ok"]
    assert not client.propose(client.create("foreign", ownerUser="234", chatScope="234"))["ok"]


def test_model_limit_dedup_expiry_without_delivery(client, monkeypatch):
    clock = [1_900_000_000.0]
    monkeypatch.setattr("plur1bus_hermes.review_store.time.time", lambda: clock[0])
    keys = [client.create(f"{TEXT} {n}") for n in range(9)]
    client.runtime.config["review"] = {"modelButtons": False}
    for key in keys[:8]:
        assert client.propose(key)["ok"]
    assert client.propose(keys[0])["ok"]
    assert not client.propose(keys[8])["ok"]
    assert not client.send()
    clock[0] += 86_400
    assert review.expire_reviews(client.domain) == 8
    assert review.expire_reviews(client.domain) == 0
    assert client.propose(keys[8])["ok"]
    assert sum(e.get("result") == "expired" for e in client.audit()) == 8
    assert all(row["status"] == "active" for row in client.rows().values())


def test_parallel_click_only_one_executes(client):
    key = client.create()
    result = client.propose(key)
    card, = client.send()
    token = confirm_token(client.command("review-op " + result["reviewId"]))
    with ThreadPoolExecutor(3) as executor:
        jobs = [executor.submit(client.command, "review-op confirm " + token),
                executor.submit(client.click, button(card)), executor.submit(client.click, button(card))]
        for job in jobs:
            job.result(timeout=20)
    assert sum(e.get("event") == "memory.deleted" for e in client.audit()) == 1
    assert client.rows()[key]["status"] == "deleted"


def test_merge_summary_uses_only_original_ids_and_no_reannouncement(client):
    pairs = [[client.create(str(n) + TEXT), client.create(str(n) + TEXT)] for n in range(6)]
    assert client.stage(pairs) == 6
    summary, = client.send()
    assert "6" in summary["text"] and TEXT not in summary["text"]
    client.restart()
    assert not client.send()
    assert client.stage(pairs) == 0
    later = [client.create("later"), client.create("later")]
    assert client.stage([later]) == 1
    client.click(button(summary, 1))
    assert client.stage(pairs) == 0
    later_card, = client.send()
    assert "later" in later_card["text"]
    assert all(row["status"] == "active" for row in client.rows().values())
    client.click(button(later_card))
    assert sorted(client.rows()[key]["status"] for key in later) == ["active", "archived"]


def test_merge_scope_binding_stale_and_sensitive_filters(client):
    a = client.create()
    assert client.stage([[a, client.create(chatScope="999")]]) == 0
    assert client.stage([[a, client.create(type="zugang_passwort")]]) == 0
    assert client.stage([[a, client.create(metadata={"memoryClass": "core"})]]) == 0
    assert client.stage([[a, client.create(epistemicStatus="conflict")]]) == 0
    b = client.create(metadata={"sensitivity": "personal"})
    assert client.stage([[a,b]]) == 1
    entry = client.command("curation merges list").split()[0]
    preview = client.command(f"curation merges preview {entry}")
    assert "personal" in preview and TEXT in preview
    token = re.search(r"merges accept (\S+)", preview).group(1)
    client.database.open_table("memories").update(where=f"id = '{b}'", values={"sessionId": "changed"})
    client.command("curation merges accept " + token)
    assert client.rows()[a]["status"] == client.rows()[b]["status"] == "active"


def test_knowledge_draft_rejected_on_file_change_then_purged(client):
    key = client.create()
    source = client.domain.propose_knowledge_promotions(acl_bindings=client.binding.as_dict())["proposed"][0]
    result = review.propose_operation(client.runtime, OWNER, "knowledge_update", {"proposalId": source["proposalId"]})
    assert result["ok"]
    preview = client.command("review-op " + result["reviewId"])
    assert TEXT in preview and "KNOWLEDGE.md" in preview
    knowledge = client.domain.workspace_dir / "KNOWLEDGE.md"
    knowledge.parent.mkdir(parents=True, exist_ok=True)
    knowledge.write_text("manual notes")
    client.command("review-op confirm " + confirm_token(preview))
    assert knowledge.read_text() == "manual notes"
    result = review.propose_operation(client.runtime, OWNER, "knowledge_update", {})
    assert result["ok"]
    card, = client.send()
    assert "manual notes" not in card["text"]
    client.click(button(card))
    assert TEXT in knowledge.read_text() and str(key) in knowledge.read_text()
    with sqlite3.connect(client.path / "_reviews" / "queue.sqlite3") as db:
        assert db.execute("SELECT count(*) FROM reviews WHERE draft IS NOT NULL").fetchone()[0] == 0



def test_delivery_failure_revokes_buttons_but_keeps_private_commands(client):
    key = client.create()
    item = client.propose(key)["reviewId"]
    card, = client.send()
    assert review.revoke_card(client.runtime, replace(OWNER, account="wrong"), card) == 0
    assert review.revoke_card(client.runtime, OWNER, card) == 2
    assert review.revoke_card(client.runtime, OWNER, card) == 0
    client.click(button(card))
    assert client.rows()[key]["status"] == "active"
    assert not client.send()
    client.command("review-op confirm " + confirm_token(client.command(f"review-op {item}")))
    assert client.rows()[key]["status"] == "deleted"


def test_manual_consolidation_end_to_end_merge_and_expiry_wo_delivery(client, monkeypatch):
    one, two = client.create(), client.create()
    clock = [1_900_000_000.0]
    monkeypatch.setattr("plur1bus_hermes.review_store.time.time", lambda: clock[0])
    client.runtime.config["review"] = {"mergePush": "true"}
    report = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert report["pendingMergeReviews"] == 1
    assert not client.send()
    key = client.command("curation merges list").split()[0]
    assert len(key) == 24
    nonce = re.search(r"merges accept (\S+)", client.command("curation merges preview " + key)).group(1)
    clock[0] += 86_400
    client.restart()
    client.command("curation merges accept " + nonce)
    assert client.rows()[one]["status"] == client.rows()[two]["status"] == "active"
    assert client.stage([[one,two]]) == 0
    assert not client.send()
    assert any(row["result"] == "expired" for row in client.audit() if "result" in row)


def test_unbound_rows_require_explicit_owner_and_private_delivery(client):
    client.runtime.config["controls"] = {}
    key = client.create(aclBindings=ScopeBinding('writer').as_dict(), ownerPlatform="", ownerUser="", chatScope="")
    assert not client.propose(key)["ok"]
    result = review.propose_operation(client.runtime, OWNER, "memory_forget", {"id": key}, verified_owner=True)
    assert result["ok"]
    assert not client.send(replace(OWNER, chat_type="group"), verified_owner=True)
    assert not client.send(replace(OWNER, user_id="321", chat_id="321"), verified_owner=True)
    assert not client.send(replace(OWNER, account=""), verified_owner=True)
    assert client.rows()[key]["status"] == "active"
    card, = client.send(verified_owner=True)
    review.review_callback(client.runtime, OWNER, button(card), verified_owner=True)
    assert client.rows()[key]["status"] == "deleted"



@pytest.mark.parametrize("scope", ["user", "chat"])
def test_scoped_private_reviews_expire_without_requiring_the_original_actor(client, monkeypatch, scope):
    who = replace(OWNER, scope_type=scope)
    client.identity = who
    client.restart()
    clock = [1_900_000_000.0]
    monkeypatch.setattr("plur1bus_hermes.review_store.time.time", lambda: clock[0])
    a, b, c = client.create(), client.create(), client.create("An unrelated test card")
    assert client.stage([[a, b]]) == 1
    result = client.propose(c, who)
    assert result["ok"]
    assert client.command("curation merges list", who).startswith(tuple("0123456789abcdef"))
    client.identity = OWNER
    client.restart()
    assert not client.send()
    assert "test card" not in client.command("review-op " + result["reviewId"])
    clock[0] += 86400
    assert review.expire_reviews(client.domain) == 2
    assert review.expire_reviews(client.domain) == 0
    assert all(row["status"] == "active" for row in client.rows().values())


def test_no_verified_bot_private_fallback_and_forbidden_replay(client):
    human = replace(OWNER, account="")
    client.identity = human
    client.restart()
    key = client.create()
    result = client.propose(key, human)
    assert result["ok"] and not client.send(human)
    assert not client.send(OWNER)
    nonce = confirm_token(client.command("review-op " + result["reviewId"], human))
    client.command("review-op confirm " + nonce, OWNER)
    assert client.rows()[key]["status"] == "active"
    client.command("review-op confirm " + nonce, human)
    assert client.rows()[key]["status"] == "deleted"


def test_prepared_knowledge_edit_requires_one_call_and_same_source_after_restart(client):
    client.create()
    client.config["schicht15"]["llmIntegration"] = True
    client.restart()
    calls = []

    class Backend:
        def complete_knowledge(self, messages, **options):
            calls.append(len(messages))
            return "- " + TEXT, {"stopReason": "stop"}

    client.domain.set_llm_backend(Backend())
    result = review.propose_operation(client.runtime, OWNER, "knowledge_update", {})
    assert result["ok"]
    again = review.propose_operation(client.runtime, OWNER, "knowledge_update", {})
    assert result["reviewId"] == again["reviewId"] and len(calls) == 1
    assert not (client.domain.workspace_dir / "KNOWLEDGE.md").exists()
    client.restart()
    card, = client.send()
    assert TEXT in card["text"]
    client.click(button(card))
    assert TEXT in (client.domain.workspace_dir / "KNOWLEDGE.md").read_text()
    assert len(calls) == 1


def test_bulk_review_maintains_batch_and_sibling_invalidation(client):
    pairs = [[client.create(str(i) + TEXT), client.create(str(i) + TEXT)] for i in range(6)]
    assert client.stage(pairs) == 6
    summary, = client.send()
    page = client.click(button(summary))
    assert TEXT in page["text"]
    assert not client.click(button(summary, 1))["buttons"]
    for index in range(6):
        assert TEXT in page["text"]
        previous = page
        page = client.click(button(previous, 1 if index % 2 else 0))
        assert not client.click(button(previous))["buttons"]
    assert not page["buttons"]
    statuses = [row["status"] for row in client.rows().values()]
    assert statuses.count("archived") == 3 and statuses.count("active") == 9
    assert client.stage(pairs) == 0


def test_merge_long_preview_token_cannot_be_used_as_acceptance(client):
    a, b = client.create(TEXT * 22), client.create(TEXT * 22)
    assert client.stage([[a,b]]) == 1
    result = client.command("curation merges list")
    key = result.split()[0]
    assert "agent-private" in result
    preview = client.command("curation merges preview " + key)
    assert "private" in preview and "merges accept " not in preview
    more = re.search(r"merges more (\S+)", preview).group(1)
    client.command("curation merges accept " + more)
    for _ in range(3):
        preview = client.command("curation merges more " + more)
        assert "merges more " not in client.command("curation merges more " + more)
        if "merges accept " in preview:
            break
        more = re.search(r"merges more (\S+)", preview).group(1)
    token = re.search(r"merges accept (\S+)", preview).group(1)
    assert client.rows()[a]["status"] == client.rows()[b]["status"] == "active"
    client.command("curation merges accept " + token)
    assert sorted([client.rows()[a]["status"], client.rows()[b]["status"]]) == ["active", "archived"]



def test_native_memory_store_and_all_or_nothing_consent(client, monkeypatch):
    monkeypatch.setattr(client.runtime._embedding, "embed", lambda *a, **kw: [1.0, 0.0])
    key = client.runtime._remember(TEXT, "s", "user")
    client.runtime.config["security"] = {"requireModelDestructiveConfirmation": False}
    result = client.propose(key)
    assert result["ok"] and client.rows()[key]["status"] == "active"
    card, = client.send()
    client.runtime.config["security"] = {"allowModelDestructiveMemoryOps": False}
    client.click(button(card))
    assert client.rows()[key]["status"] == "active"
    client.runtime.config["security"] = {}
    client.click(button(card))
    assert client.rows()[key]["status"] == "active"
    assert "confirm " in client.command("review-op " + result["reviewId"])


def test_unauthorized_or_inconsistent_configuration_never_grants_button_rights(client):
    key = client.create()
    client.runtime.config["controls"]["allowedChatIds"] = ["998"]
    assert not review.propose_operation(client.runtime, OWNER, "memory_forget", {"id": key}, verified_owner=True)["ok"]
    client.runtime.config["controls"] = {"allowedChatIds": ["123"]}
    assert not client.propose(key)["ok"]
    client.runtime.config["controls"] = {"allowedUserIds": False}
    assert not client.propose(key)["ok"]
    client.runtime.config["controls"] = {"allowedUserIds": ["123"]}
    assert client.propose(key)["ok"]
    for policy in ({"modelButtons": "true"}, {"modelButtons": 1}, None, []):
        client.runtime.config["review"] = policy
        assert not client.send()
    client.runtime.config["review"] = {"modelButtons": True, "mergePush": False}
    card, = client.send()
    assert TEXT in card["text"]
    assert client.rows()[key]["status"] == "active"


def test_merge_requires_matching_origin_lifetime_and_profile(client):
    first = client.create()
    for override in ({"sourceRole": "assistant"}, {"sessionId": "other"}, {"expiresAt": 10},
                     {"validFrom": 100}, {"validUntil": 900}):
        assert client.stage([[first, client.create(**override)]]) == 0
    valid = client.create()
    assert client.stage([[first, valid]]) == 1
    client.config["_hermesProfile"] = "other"
    client.restart()
    assert not client.send(replace(OWNER, profile="other"))
    client.config["_hermesProfile"] = "alpha"
    client.restart()
    card, = client.send()
    client.domain._append_jsonl(client.domain.neo_dir / "contradiction-disclosure.jsonl", {
        "status": "requires_review", "agentId": "writer", "scopeKey": client.binding.key,
        "newMemoryId": first, "existingMemoryId": valid})
    client.click(button(card))
    assert client.rows()[first]["status"] == client.rows()[valid]["status"] == "active"


def test_failed_claim_terminal_and_no_tainted_text_in_storage(client, monkeypatch):
    key = client.create()
    result = client.propose(key)
    card, = client.send()
    nonce = confirm_token(client.command("review-op " + result["reviewId"]))

    def failure(*args):
        raise RuntimeError(TEXT)

    monkeypatch.setattr(client.runtime, "forget", failure)
    result = client.click(button(card))
    assert "audit" in result["text"] and TEXT not in str(result)
    client.restart()
    client.command("review-op confirm " + nonce)
    assert client.rows()[key]["status"] == "active"
    with sqlite3.connect(client.path / "_reviews" / "queue.sqlite3") as db:
        assert db.execute("SELECT status,draft FROM reviews").fetchall() == [("failed", None)]
        assert db.execute("SELECT count(*) FROM tickets").fetchone()[0] == 0
    assert TEXT not in str(client.audit())


@pytest.mark.skipif(os.name != "posix", reason="Windows symlink privileges are host dependent")
def test_queue_rejects_symlink_storage_and_audit(client, tmp_path):
    key = client.create()
    destination = tmp_path / "outside"
    destination.mkdir()
    queue = client.path / "_reviews"
    queue.symlink_to(destination, target_is_directory=True)
    assert not client.propose(key)["ok"]
    assert list(destination.iterdir()) == []
    queue.unlink()
    audit = client.domain.state_dir / "destructive-operations.jsonl"
    audit.parent.mkdir(exist_ok=True, parents=True)
    audit.symlink_to(destination / "audit")
    assert not client.propose(key)["ok"]
    assert list(destination.iterdir()) == []
    assert client.rows()[key]["status"] == "active"



def configure_messenger(client, platform="discord", *, mapped=True):
    identity = replace(OWNER, platform=platform, account="alpha",
                       chat_id="abc-412" if platform != "webchat" else OWNER.user_id,
                       workspace_id="private-123")
    if mapped:
        client.config["recall"] = {"contextWeighting": {"owners": {"writer": [platform + ":123"]}}}
    client.identity = identity
    client.restart()
    return identity


def test_proof_and_security_whitelist_are_both_required(client):
    who = configure_messenger(client, mapped=False)
    key = client.create()

    def propose(identity=who, verified=True):
        return review.propose_operation(client.runtime, identity, "memory_forget", {"id": key},
                                        verified_inbound=verified)

    assert not propose()["ok"]
    who = configure_messenger(client)
    for options in ({"allowedUserIds": ["999"]}, {"allowedChatIds": ["abc-412"]},
                    {"allowedUserIds": ["123"], "allowedChatIds": ["123"]}, {"allowedUserIds": "123"}):
        client.runtime.config["security"] = options
        assert not propose()["ok"]
    client.runtime.config["security"] = {"allowedUserIds": ["123"], "allowedChatIds": ["abc-412"]}
    for wrong in [replace(who, chat_type="group"), replace(who, platform="slack"), replace(who, account="unknown"),
                  replace(who, thread_id="topic"), replace(who, user_id="321")]:
        assert not propose(wrong)["ok"]
    assert not propose(verified=False)["ok"]
    assert propose()["ok"]


def test_cross_client_reference_is_per_page_and_not_model_callable(client):
    who = configure_messenger(client)
    key = client.create("Long " * 350)
    result = review.propose_operation(client.runtime, who, "memory_forget", {"id": key}, verified_inbound=True)
    assert result["ok"]

    def ask(text="", identity=who, **options):
        return review.review_question(client.runtime, identity, text=text, verified_inbound=True, **options)

    card = ask(review_id=result["reviewId"])
    assert not card["handled"] and "Next" in card["text"]
    first = card["buttons"][0][0]["command"]
    ref = re.search(r"\[PLUR1BUS ([a-f0-9]{16})\]", card["text"]).group(1)
    assert first == "/plur1bus yes " + ref
    assert not review.review_question(client.runtime, who, text=first)
    assert not ask(first, replace(who, account="other"))
    assert not ask(first, replace(who, chat_type="group"))
    assert not ask("Yes")
    assert not ask("Yes", reply_to_body=card["text"])
    assert not ask("Yes", reply_to_id="a", reply_to_body=card["text"], reply_is_external=True)
    assert not ask("Yes", reply_to_id="a", reply_to_body=card["text"] * 2)
    assert client.rows()[key]["status"] == "active"
    page = ask(first)
    assert page["handled"] and "Confirm" in page["text"] and page["reference"] != ref
    assert not ask(first)["buttons"]
    assert client.rows()[key]["status"] == "active"
    client.restart()
    assert not ask("yes " + ref)["buttons"]
    assert ask("Ja", reply_to_id="abc", reply_to_body=page["text"])["handled"]
    assert client.rows()[key]["status"] == "deleted"
    assert not ask("yes", reply_to_id="abc", reply_to_body=page["text"])["buttons"]
    assert sum(e.get("event") == "memory.deleted" for e in client.audit()) == 1


def test_fallback_requires_same_workspace_and_offers_only_one_proposal_per_turn(client):
    who = configure_messenger(client, "slack")
    assert client.stage([[client.create(str(i) + TEXT), client.create(str(i) + TEXT)] for i in range(2)]) == 2

    def ask(text="hello", **kwargs):
        return review.review_question(client.runtime, client.identity, text=text, verified_inbound=True, **kwargs)

    assert not ask(telegram_available=True)
    client.identity = replace(who, workspace_id="other")
    client.restart()
    assert not ask()
    client.identity = who
    client.restart()
    card = ask()
    assert len(card["buttons"][0]) == 2 and "Reject all" not in str(card)
    client.restart()
    result = ask("Nein " + card["reference"])
    assert result["handled"] and not result["buttons"]
    second = ask()
    assert second["reference"] != card["reference"]
    assert review.revoke_card(client.runtime, who, second, verified_inbound=True) == 1
    assert not ask("yes " + second["reference"])["buttons"]
    client.restart()
    assert not ask()
    assert all(row["status"] == "active" for row in client.rows().values())


def test_webchat_requires_admin_device_and_session_proof_even_for_mapped_owner(client):
    who = configure_messenger(client, "webchat")
    key = client.create()
    auth = {"verified_inbound": True, "is_admin": True, "device_id": "A", "session_id": "session-a"}
    for field in auth:
        args = {k: v for k, v in auth.items() if k != field}
        assert not review.propose_operation(client.runtime, who, "memory_forget", {"id": key}, **args)["ok"]
    result = review.propose_operation(client.runtime, who, "memory_forget", {"id": key}, **auth)
    assert result["ok"]
    page = review.review_question(client.runtime, who, review_id=result["reviewId"], **auth)
    answer = "yes " + page["reference"]
    for change in ({"device_id": "B"}, {"session_id": "session-b"}, {"is_admin": False}):
        review.review_question(client.runtime, who, text=answer, **{**auth, **change})
        assert client.rows()[key]["status"] == "active"
    review.review_question(client.runtime, who, text=answer, **auth)
    assert client.rows()[key]["status"] == "deleted"



def test_restored_snapshot_must_not_resurrect_spent_approvals(tmp_path):
    from plur1bus_hermes import snapshot
    data = tmp_path.resolve() / "data"
    bundle = tmp_path.resolve() / "snapshot"
    client = Client(data, {"agentId": "writer", "_hermesProfile": "alpha", "embedding": {"dimensions": 2},
                           "controls": {"allowedUserIds": ["123"]}})
    try:
        key = client.create()
        result = client.propose(key)
        card, = client.send()
        token = confirm_token(client.command("review-op " + result["reviewId"]))
        client.runtime.shutdown()
        plan = snapshot.plan_export([data], [], bundle)
        snapshot.export_snapshot([data], [], bundle, confirmation=plan["confirmation"], stopped=True)
        client.restart()
        client.click(button(card, 1))
        assert not client.send()
        client.runtime.shutdown()
        plan = snapshot.plan_restore(bundle, [data], [])
        snapshot.restore_snapshot(bundle, [data], [], confirmation=plan["confirmation"], stopped=True)
        client.restart()
        client.click(button(card))
        client.command("review-op confirm " + token)
        assert client.rows()[key]["status"] == "active"
        assert "confirm " not in client.command("review-op " + result["reviewId"])
        assert client.propose(key)["reviewId"] != result["reviewId"]
    finally:
        client.runtime.shutdown()



def test_summary_validates_sources_in_batches_and_rechecks_every_decision(client, monkeypatch):
    pairs = [[client.create(str(i) + TEXT), client.create(str(i) + TEXT)] for i in range(7)]
    assert client.stage(pairs) == 7
    table = client.database.open_table("memories")
    table.update(where=f"id = '{pairs[0][0]}'", values={"status": "archived"})
    calls = []
    read = client.domain._knowledge_sources_by_ids

    def tracked(selector, ids):
        calls.append(len(ids))
        return read(selector, ids)

    monkeypatch.setattr(client.domain, "_knowledge_sources_by_ids", tracked)
    summary, = client.send()
    assert "6" in summary["text"] and TEXT not in summary["text"]
    assert calls == [14]
    page = client.click(button(summary))
    assert TEXT in page["text"] and calls[-1] == 2
    source = re.search(r"A · ([a-f0-9-]{36})", page["text"]).group(1)
    table.update(where=f"id = '{source}'", values={"sessionId": "other"})
    page = client.click(button(page))
    assert client.rows()[source]["status"] == "active"
    assert source not in page["text"] and TEXT in page["text"]



@pytest.mark.parametrize("scope", ["user", "chat"])
def test_configured_private_scope_requires_exact_host_binding_when_event_omits_scope_type(client, scope):
    client.config["scopeType"] = scope
    client.identity = replace(OWNER, scope_type=scope)
    client.restart()
    key = client.create()
    result = client.propose(key, OWNER)
    assert result["ok"]
    assert not client.propose(key, replace(OWNER, scope_type="agent-private"))["ok"]
    assert not client.propose(key, replace(OWNER, user_id="900", chat_id="900"))["ok"]
    assert "confirm " in client.command("review-op " + result["reviewId"], client.identity)


def test_model_quota_belongs_to_the_agent_even_with_one_data_root(client):
    from plur1bus_hermes.review_store import open_reviews, MAX_PER_ACTOR
    first = client.domain
    with open_reviews(first, create=True) as store:
        for i in range(MAX_PER_ACTOR):
            store.add(client.binding.key, "memory_forget", {"ids": [str(uuid4())]}, actor="same")
    second = Plur1busRuntime(client.path, client.config, "second", {})
    try:
        with open_reviews(second._domain, create=True) as store:
            assert store.add(second.scope_key, "memory_forget", {"ids": [str(uuid4())]}, actor="same")
    finally:
        second.shutdown()


def test_similar_vectors_do_not_prove_conflict_or_consent(client):
    from unittest.mock import Mock
    client.create("The data backup runs at noon in Oslo.")
    client.create("The project owner in Bonn is called Kai.")
    backend = Mock()
    client.domain.set_llm_backend(backend)
    report = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert report["semanticHints"] == 1
    assert report["pendingMergeReviews"] == 0 and not client.send()
    backend.complete_json.assert_not_called()


@pytest.mark.parametrize("mode", ["approve", "reject", "stale", "model_loses_fact", "other_origin", "embedding_error"])
def test_nonidentical_consolidation_preview_and_safe_cutover(client, mode):
    from unittest.mock import Mock
    primary = "The project uses a weekly copy of the backup."
    specific = primary + " The copy runs in Oslo every Friday."
    first = client.create(primary, metadata={"sensitivity": "personal"})
    second = client.create(specific, sessionId="other" if mode == "other_origin" else "s")
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"merge": True, "reason": "complementary",
        "mergedText": primary if mode == "model_loses_fact" else specific}
    client.domain.set_llm_backend(backend)
    client.domain.config["merging"] = {"enabled": True}
    client.runtime._embedding.embed = lambda *a, **kw: [0.2, 0.8]
    table = client.database.open_table("memories")
    report = client.domain.run_consolidation(table, acl_bindings=client.binding.as_dict())
    if mode in {"model_loses_fact", "other_origin"}:
        assert not client.send() and not report["pendingMergeReviews"]
        if mode == "other_origin":
            backend.complete_json.assert_not_called()
        return
    assert report["pendingMergeReviews"] == 1
    card, = client.send()
    assert "New memory" in card["text"] and specific in card["text"]
    assert all(r["status"] == "active" for r in client.rows().values())
    if mode == "stale":
        table.update(where=f"id = '{first}'", values={"content": "Changed"})
    if mode == "embedding_error":
        client.runtime._embedding.embed = Mock(side_effect=RuntimeError("unavailable"))
    client.click(button(card, 1 if mode == "reject" else 0))
    rows = client.rows()
    if mode != "approve":
        assert rows[first]["status"] == rows[second]["status"] == "active"
        return
    assert rows[first]["status"] == rows[second]["status"] == "archived"
    replacement, = [r for r in rows.values() if r["status"] == "active"]
    assert replacement["content"] == specific
    assert {first, second}.issubset(json.loads(replacement["mergedFrom"]))
    metadata = client.domain._metadata_rows_by_ids(client.selector, [replacement["id"]])
    assert client.domain._metadata_json(metadata["rows"][0])["sensitivity"] == "personal"
    assert all(r["status"] != "deleted" for r in rows.values())


def test_paged_consolidation_defers_compatible_cards_until_complete(client):
    from unittest.mock import Mock
    client.domain.config["maintenance"] = {"consolidationPageSize": 1}
    client.domain.config["merging"] = {"enabled": True}
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"merge": True, "reason": "verified", "mergedText": TEXT + " All members participate."}
    client.domain.set_llm_backend(backend)
    client.create()
    client.create(TEXT + " All members participate.")
    def scan():
        return client.domain.run_consolidation(client.database.open_table("memories"), acl_bindings=client.binding.as_dict())
    assert not scan()["complete"]
    assert not client.send()
    assert scan()["pendingMergeReviews"] == 1
    assert len(client.send()) == 1


@pytest.mark.parametrize("mode", ["expired", "nan", "short", "changed"])
def test_materialization_requires_fresh_review_after_encoding(client, monkeypatch, mode):
    from unittest.mock import Mock
    import plur1bus_hermes.review_store as store
    current = [1_900_000_000_000]
    monkeypatch.setattr(store, "now_ms", lambda: current[0])
    first, second = client.create(), client.create(TEXT + " All members participate.")
    client.domain.config["merging"] = {"enabled": True}
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"merge": True, "reason": "verified", "mergedText": TEXT + " All members participate."}
    client.domain.set_llm_backend(backend)
    table = client.database.open_table("memories")
    client.domain.run_consolidation(table, acl_bindings=client.binding.as_dict())
    card, = client.send()
    def embed(*a, **kw):
        if mode == "expired":
            current[0] += store.LIFETIME_MS
        if mode == "changed":
            table.update(where=f"id = '{first}'", values={"content": "now different"})
        return {"nan": [float("nan"), 0.5], "short": [0.5]}.get(mode, [0.5, 0.3])
    client.runtime._embedding.embed = embed
    client.click(button(card))
    rows = client.rows()
    assert set(rows) == {first, second}
    assert all(row["status"] == "active" for row in rows.values())
    assert all(event.get("result") != "applying" for event in client.audit())


def test_scheduled_merge_uses_the_hermes_profile_and_its_aliased_agent(client, tmp_path):
    from plur1bus_hermes.jobs import _bind_profile_home
    a, b = client.create(), client.create()
    home = tmp_path / "profiles" / "alpha"
    client.domain.config = _bind_profile_home(
        {"agentId": "writer", "agentAliases": {"alpha": "writer"}, "retrieval": {"mode": "manual"},
         "embedding": client.config["embedding"]}, home / "plugins" / "plur1bus" / "config.json")
    assert client.stage([[a, b]]) == 1
    client.restart()
    card, = client.send()
    assert TEXT in card["text"]


@pytest.mark.parametrize("role", ["tool", "", "migration", "unknown", "note", "merge"])
def test_unattributed_duplicates_do_not_become_proposals_or_notifications(client, role):
    from unittest.mock import Mock
    client.create(sourceRole=role)
    client.create(sourceRole=role)
    client.create(TEXT + " Includes holidays.", sourceRole=role)
    backend = Mock()
    client.domain.set_llm_backend(backend)
    report = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert report["duplicateGroups"] == [] and report["mergeProposals"] == 0
    assert not report["pendingMergeReviews"] and not client.send()
    backend.complete_json.assert_not_called()


@pytest.mark.parametrize("role,author", [("user", "User"), ("assistant", "Assistant")])
def test_duplicate_reviews_are_author_labelled_and_only_tolerate_line_endings(client, role, author):
    old = client.create("Backup\r\nMonday", sourceRole=role)
    keep = client.create("Backup\nMonday", sourceRole=role)
    for variant in ("Backup Monday", "Backup  Monday", "backup\nMonday", "Backup\nMonday "):
        assert not client.stage([[old, client.create(variant, sourceRole=role)]])
    assert client.stage([[old, keep]]) == 1
    card, = client.send()
    assert card["text"].count(author) >= 2
    client.database.open_table("memories").update(where=f"id = '{keep}'", values={"sourceRole": "tool"})
    client.click(button(card))
    assert all(row["status"] == "active" for row in client.rows().values())


def test_mixed_origins_and_different_proofs_are_excluded_from_persisted_duplicate_groups(client):
    keys = [client.create(sourceRole=role, sourceUrl=url) for role, url in
            (("user", "a"), ("user", "b"), ("assistant", "a"), ("user", "a"))]
    report = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert report["duplicateGroups"] == [[keys[0], keys[3]]]
    assert report["mergeProposals"] == report["pendingMergeReviews"] == 1
    assert not client.stage([[keys[0], keys[1]]])


@pytest.mark.parametrize("mode", ["swapped", "negation", "extra", "number"])
def test_review_cannot_rewrite_participants_or_insert_model_facts(client, mode):
    from unittest.mock import Mock
    source = "Mara helps Jonas."
    detail = source + " The limit is 50 MB."
    client.create(source)
    client.create(detail)
    changed = {"swapped": detail.replace(source, "Jonas helps Mara."),
               "negation": detail.replace("helps", "never helps"),
               "extra": detail + " Another service is approved.",
               "number": detail.replace("50", "-50")}[mode]
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"merge": True, "reason": "test", "mergedText": changed}
    client.domain.set_llm_backend(backend)
    client.domain.config["merging"] = {"enabled": True}
    report = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert not report["pendingMergeReviews"] and not client.send()
    assert all(row["status"] == "active" for row in client.rows().values())


@pytest.mark.parametrize("short,long", [
    ("The amount is 5", "The amount is 50."),
    ("Mara helps Jonas.", "Yesterday, nobody said Mara helps Jonas."),
    ("The building is active", "The building is active only until noon."),
])
def test_fragments_and_qualifiers_are_not_standalone_facts(client, short, long):
    from unittest.mock import Mock
    client.create(short)
    client.create(long)
    client.domain.config["merging"] = {"enabled": True}
    backend = Mock()
    backend.available.return_value = True
    backend.complete_json.return_value = {"merge": True, "reason": "unsafe substring", "mergedText": long}
    client.domain.set_llm_backend(backend)
    result = client.domain.run_consolidation(client.database.open_table("memories"),
                                             acl_bindings=client.binding.as_dict())
    assert not result["pendingMergeReviews"] and not client.send()
    backend.complete_json.assert_not_called()


def test_legacy_unclassified_sources_require_equally_unclassified_owner_review(client):
    from unittest.mock import Mock
    first, second = client.create(metadata={"sensitivity": ""}), client.create(metadata={"sensitivity": ""})
    judged = client.create()
    assert client.stage([[first, judged]]) == 0
    assert client.stage([[first, second]]) == 1
    card, = client.send()
    assert "unclassified" in card["text"]
    client.click(button(card))
    assert client.rows()[judged]["status"] == "active"
    assert sorted(client.rows()[k]["status"] for k in (first, second)) == ["active", "archived"]

    client.create("Extra words.", metadata={"sensitivity": ""})
    client.create("Extra words. Plus another statement.", metadata={"sensitivity": ""})
    backend = Mock()
    client.domain.set_llm_backend(backend)
    client.domain.run_consolidation(client.database.open_table("memories"), acl_bindings=client.binding.as_dict())
    backend.complete_json.assert_not_called()
