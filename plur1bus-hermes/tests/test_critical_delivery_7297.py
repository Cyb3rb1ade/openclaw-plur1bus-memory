"""Hermes critical decisions must be whole replies on a verified private route."""
from __future__ import annotations

import asyncio
from dataclasses import replace
from types import SimpleNamespace

import pytest

from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity
from plur1bus_hermes.critical_reply_intent import build_critical_reply_command, parse_critical_reply_intent
from plur1bus_hermes.namespaces import ScopeBinding
from test_critical_host_wiring import _Domain, _runtime
import test_proactive_delivery as delivery


@pytest.mark.parametrize("body", [
    "Bitte nicht ablehnen", "Nicht alle ablehnen", "Soll ich alle akzeptieren oder ablehnen?",
    "Soll ich alle akzeptieren", "Übernehmen?", "Bitte ablehnen oder annehmen",
    "Don't reject all", "Reject all?", "Don't highlight all except the first",
    "Please accept and reject", "Can I accept both?", "acceptance", "Ablehnung", "accept\nreject",
])
def test_questions_negation_and_mixed_decisions_never_act(body):
    assert parse_critical_reply_intent(body) is None


@pytest.mark.parametrize("body,action,many", [
    ("Alle annehmen, danke", "accept", True), ("Übernehmen", "accept", False),
    ("Bitte alle übernehmen", "accept", True), ("Bitte, beide ablehnen!", "reject", True),
    ("Don’t highlight both!", "reject", True), ("Nicht hervorheben.", "reject", False),
    ("Please confirm, thank you.", "accept", False), ("Do not highlight", "reject", False),
])
def test_explicit_replies_preserve_german_and_english(body, action, many):
    assert parse_critical_reply_intent(body) == {"action": action, "all": many}


@pytest.mark.parametrize("body", ["Beide annehmen", "reject both!", "Bitte beide ablehnen", "Accept both"])
def test_both_means_two_distinct_delivered_cards(body):
    headline = "PLUR1BUS recognized a memory as possibly especially important."
    for refs in (["a0011"], ["a0011", "A0011"], ["a0011", "b0022"], ["a0011", "b0022", "c0033"]):
        push = headline + "".join(f"\nReference: {ref}" for ref in refs)
        command = build_critical_reply_command(body=body, reply_to_body=push)
        assert bool(command) == (len(set(r.lower() for r in refs)) == 2)


def _route(tmp_path, count=1):
    binding = ScopeBinding("main")
    domain = _Domain(tmp_path, binding)
    runtime = _runtime(tmp_path, binding, domain)
    runtime.config = {"_hermesProfile": "research"}
    source = SimpleNamespace(platform="telegram", chat_id="chat", thread_id="topic",
                             user_id="owner", account="bot-A", profile="research", bot_id="bot-1")
    identity = RequestIdentity("telegram", "owner", "chat", "private", "research", True,
                               account="bot-A", thread_id="topic")
    plugin = Plur1busControlsPlugin()
    rows = [{"id": f"11111111-1111-4111-8111-11111111111{i}", "status": "pending_review",
             "content": "private example", "vector": [0.1]} for i in range(count)]
    plugin._record_critical_delivery(domain, runtime, rows, source, "msg-1")
    event = SimpleNamespace(source=source, text="accept", reply_to_message_id="msg-1",
                            reply_to_is_own_message=True)
    return plugin, domain, runtime, identity, event, rows


@pytest.mark.parametrize("change", ["account", "profile", "bot_id", "user_id", "chat_type", "source_only"])
def test_delivery_binds_identity_account_bot_profile_and_private_route(tmp_path, change):
    plugin, domain, runtime, identity, event, _ = _route(tmp_path)
    runtime.config["controls"] = {"allowedUserIds": ["owner", "other"]}
    if change == "source_only":
        event.source.user_id = "other"
    else:
        setattr(event.source, change, "other")
        if change != "bot_id":
            identity = replace(identity, **{change: "other"})
    plugin._apply_trusted_critical_reply(event, runtime, identity)
    assert not domain.reviewed and not domain.feedback


def test_binding_never_copies_message_content_or_vectors(tmp_path):
    _, domain, _, _, _, _ = _route(tmp_path)
    row = domain._read_jsonl(tmp_path / "critical-push.jsonl")[0]
    assert row["deliveryAccount"] == "bot-A" and row["deliveryProfile"] == "research"
    assert "private example" not in str(row) and "vector" not in row


@pytest.mark.parametrize("count", [1, 2, 3])
def test_host_reply_requires_exact_group_size(tmp_path, count):
    plugin, domain, runtime, identity, event, rows = _route(tmp_path, count)
    event.text = "reject both!"
    plugin._apply_trusted_critical_reply(event, runtime, identity)
    assert domain.reviewed == ([(row["id"], "reject") for row in rows] if count == 2 else [])


def test_single_decision_cannot_retarget_remainder_after_first_of_two_was_decided(tmp_path):
    plugin, domain, runtime, identity, event, rows = _route(tmp_path, 2)
    domain.review_critical(rows[0]["id"], "reject")
    plugin._apply_trusted_critical_reply(event, runtime, identity)
    assert domain.reviewed == [(rows[0]["id"], "reject")]


@pytest.mark.parametrize("receipt", [
    {"success": True, "ok": False}, {"success": True, "outcome": "not_sent"},
    {"success": "false"}, SimpleNamespace(success=True, ok=False),
])
def test_negative_or_non_boolean_receipt_is_not_delivery(receipt):
    domain = delivery._Domain()
    runtime = delivery.ProactiveDeliveryTests._runtime(domain)
    gateway = SimpleNamespace(_adapter_for_source=lambda source: delivery._Adapter(receipt))
    event = SimpleNamespace(source=SimpleNamespace(platform="telegram", chat_id="chat"))
    asyncio.run(Plur1busControlsPlugin()._deliver_proactive(
        event, gateway, runtime, delivery.ProactiveDeliveryTests._identity()))
    assert not domain.presented and not domain.notified


def _delivery_domain(tmp_path, count=1, budget=2):
    from test_critical_eligibility_7297 import _fixture

    domain, table, rows = _fixture(tmp_path, *({} for _ in range(count)),
                                    config={"criticalPush": {"maxPerDay": budget}})
    domain.proactive_messages = lambda: []
    domain.due_reminders = lambda **kwargs: []
    domain.mark_proactive_sent = lambda ids: None
    runtime = _runtime(tmp_path, ScopeBinding("main"), domain)
    runtime.config = domain.config
    source = SimpleNamespace(platform="telegram", chat_id="chat", user_id="owner")
    identity = RequestIdentity("telegram", "owner", "chat", "private", "main", True)
    return runtime, domain, table, rows, SimpleNamespace(source=source), identity


def _send(runtime, event, identity, adapter):
    gateway = SimpleNamespace(_adapter_for_source=lambda source: adapter)
    return Plur1busControlsPlugin()._deliver_proactive(event, gateway, runtime, identity)


def test_native_receipts_are_minimal_and_idempotent(tmp_path):
    runtime, domain, _, _, event, identity = _delivery_domain(tmp_path)
    adapter = delivery._Adapter({"success": True, "message_id": "id-1"})
    for _ in range(2):
        asyncio.run(_send(runtime, event, identity, adapter))
    assert len(adapter.sent) == 1
    ledger = domain.state_dir / "critical-push.jsonl"
    assert "Never forget" not in ledger.read_text() and "content" not in domain._read_jsonl(ledger)[-1]
    final = domain._read_jsonl(ledger)[-1]
    assert final["deliveryMessageId"] == "id-1" and final["notifiedAt"]
    assert domain.mark_criticals_notified([final["id"], final["id"]])["count"] == 0


def test_inflight_claim_prevents_two_senders_and_releases_only_definite_failures(tmp_path):
    runtime, domain, _, _, event, identity = _delivery_domain(tmp_path)
    adapter = delivery._Adapter({"success": True, "message_id": "id-1"})

    async def scenario():
        started, release = asyncio.Event(), asyncio.Event()

        async def hold(*args, **kwargs):
            started.set()
            await release.wait()
            return {"success": False, "outcome": "not_sent"}

        first = asyncio.create_task(_send(runtime, event, identity, SimpleNamespace(send=hold)))
        await asyncio.wait_for(started.wait(), timeout=5)
        try:
            await _send(runtime, event, identity, adapter)
            assert not adapter.sent
        finally:
            release.set()
            await first
        await _send(runtime, event, identity, adapter)
        assert len(adapter.sent) == 1

    asyncio.run(scenario())


@pytest.mark.parametrize("result", [{"outcome": "unknown"}, TimeoutError("uncertain send")])
def test_uncertain_receipt_never_blindly_retries(tmp_path, result):
    runtime, domain, _, _, event, identity = _delivery_domain(tmp_path)
    adapter = delivery._Adapter({"success": True})

    async def send(*args, **kwargs):
        if isinstance(result, Exception):
            raise result
        return result

    if isinstance(result, Exception):
        with pytest.raises(TimeoutError):
            asyncio.run(_send(runtime, event, identity, SimpleNamespace(send=send)))
    else:
        asyncio.run(_send(runtime, event, identity, SimpleNamespace(send=send)))
    asyncio.run(_send(runtime, event, identity, adapter))
    assert not adapter.sent
    rows = domain._read_jsonl(domain.state_dir / "critical-push.jsonl")
    assert rows[-1].get("deliveryState") in {"unknown", "sending"}
    assert not rows[-1].get("notifiedAt")
    assert len(domain.critical_review_page()["items"]) == 1


def test_covered_chunks_remain_reviewable_without_extra_push(tmp_path):
    from test_critical_eligibility_7297 import _append

    runtime, domain, _, rows, event, identity = _delivery_domain(tmp_path, 2)
    _append(domain, rows[0], "critical-classification.jsonl", classificationStatus="skipped", reason="covered_chunk")
    adapter = delivery._Adapter({"success": True})
    asyncio.run(_send(runtime, event, identity, adapter))
    assert "00001" not in adapter.sent[0][1] and "00002" in adapter.sent[0][1]
    assert len(domain.critical_review_page()["items"]) == 2


def test_pending_notification_does_not_starve_behind_five_hundred_delivered_rows(tmp_path):
    from test_critical_eligibility_7297 import _append

    runtime, domain, _, rows, event, identity = _delivery_domain(tmp_path, 501)
    for row in rows[:-1]:
        _append(domain, row, status="pending_review", notifiedAt="2001-01-01T00:00:00Z")
    adapter = delivery._Adapter({"success": True, "message_id": "late"})
    asyncio.run(_send(runtime, event, identity, adapter))
    assert len(adapter.sent) == 1
    latest = domain._read_jsonl(domain.state_dir / "critical-push.jsonl")[-1]
    assert latest["id"] == rows[-1]["id"] and latest["deliveryMessageId"] == "late"


def test_damaged_critical_state_does_not_block_unrelated_reminders(tmp_path):
    runtime, domain, _, _, event, identity = _delivery_domain(tmp_path)
    ledger = domain.state_dir / "critical-push.jsonl"
    ledger.parent.mkdir(exist_ok=True, parents=True)
    ledger.write_text("{", encoding="utf-8")
    domain.due_reminders = lambda **kwargs: [{
        "id": "11111111-1111-4111-8111-111111111111", "text": "ordinary reminder", "reminderKey": "fixture",
    }]
    domain.reserve_reminder_delivery = lambda *args, **kwargs: {
        "reserved": True, "attemptId": "22222222-2222-4222-8222-222222222222", "text": "ordinary reminder",
    }
    domain.update_reminder = lambda *args, **kwargs: None
    adapter = delivery._Adapter({"success": True})
    asyncio.run(_send(runtime, event, identity, adapter))
    assert len(adapter.sent) == 1 and "ordinary reminder" in adapter.sent[0][1]
    assert "Never forget" not in adapter.sent[0][1] and ledger.read_text() == "{"


@pytest.mark.parametrize("receipt", [
    {"success": True, "ok": False}, {"success": True, "outcome": "not_sent"},
    {"success": False, "message_id": "id"}, {"success": True, "receipt": False},
    {"success": False, "outcome": "timeout"}, {"ok": False, "outcome": "unknown"},
    {"success": False, "ok": "true"}, {"success": False, "outcome": "cancelled"},
    {"success": False, "error": "gateway timeout"},
])
def test_contradictory_or_indeterminate_receipts_hold_the_attempt(receipt):
    from plur1bus_hermes.critical_delivery import delivery_outcome

    assert delivery_outcome(receipt) == "unknown"


@pytest.mark.parametrize("receipt", [False, {"success": False}, {"ok": False}, {"outcome": "not_sent"}])
def test_definite_rejection_is_retryable(receipt):
    from plur1bus_hermes.critical_delivery import delivery_outcome

    assert delivery_outcome(receipt) == "not_sent"


def test_generated_push_reference_cannot_retarget_an_unrelated_same_suffix(tmp_path):
    from plur1bus_hermes.critical_review import resolve_short_ref
    from plur1bus_hermes.critical_reply_intent import extract_critical_refs

    runtime, domain, _, (row,), event, identity = _delivery_domain(tmp_path)
    adapter = delivery._Adapter({"success": True, "message_id": "id-1"})
    asyncio.run(_send(runtime, event, identity, adapter))
    text = adapter.sent[0][1]
    ref = next(line.split()[-1] for line in text.splitlines() if "critical accept" in line)
    assert ref.startswith("00001.") and len(ref) == 28
    assert extract_critical_refs(text) == ["00001"]
    assert build_critical_reply_command(body="accept", reply_to_body=text)["refs"] == [ref]
    assert resolve_short_ref(ref, [row]) == {"ok": True, "id": row["id"]}
    replacement = {**row, "id": "FFFFFFFF-0000-4000-8000-000000000001"}
    assert not resolve_short_ref(ref, [replacement])["ok"]
    assert not resolve_short_ref("00002." + ref.split(".")[1], [row])["ok"]
    assert not resolve_short_ref(ref[:-1] + "R", [row])["ok"]


def test_duplicate_bound_reference_with_longer_suffix_is_still_one_card():
    from plur1bus_hermes.critical_review import bind_critical_ref

    key = "a4563cc9-7611-4528-992a-075f8889a018"
    refs = [bind_critical_ref(key, suffix) for suffix in ("9a018", "89a018")]
    body = "PLUR1BUS recognized a memory as possibly especially important."
    body += "".join("\nReference: " + ref for ref in refs)
    assert build_critical_reply_command(body="accept both", reply_to_body=body) is None


@pytest.mark.parametrize("field", ["platform", "chat_id", "user_id", "account"])
def test_nonempty_binding_cannot_be_ignored_on_private_route(tmp_path, field):
    plugin, _, runtime, identity, event, _ = _route(tmp_path)
    runtime.scope_binding = ScopeBinding("main", **{field: "foreign"})
    assert not plugin._is_private_owner_route(event.source, runtime, identity)


def test_reservation_day_controls_late_delivery_debit():
    from plur1bus_hermes.critical import push_count

    attempted = "2026-12-20T23:59:59+00:00"
    notified = "2026-12-21T00:00:03+00:00"
    rows = [{"id": "11111111-1111-4111-8111-111111111111", "status": "pending_review",
             "attemptedAt": attempted, "notifiedAt": notified, "deliveryState": "sent"}]
    assert push_count(rows, attempted, "UTC", delivered=True) == 1
    assert push_count(rows, notified, "UTC", delivered=True) == 0


@pytest.mark.parametrize("receipt", [{"ok": False}, {"success": False}, {"outcome": "not_sent"}])
def test_nested_negative_receipt_cannot_authorize_confirmation(receipt):
    from plur1bus_hermes.critical_delivery import delivery_outcome

    assert delivery_outcome({"success": True, "receipt": receipt}) == "unknown"
