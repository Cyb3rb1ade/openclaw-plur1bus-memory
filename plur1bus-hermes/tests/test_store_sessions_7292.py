"""The Hermes host selects the session, never model arguments or speculative reads."""
import json
from unittest.mock import Mock, patch

import pytest

from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.runtime import Plur1busRuntime


@pytest.fixture
def provider(tmp_path):
    instance = Plur1busMemoryProvider({"embedding": {"provider": "omlx", "dimensions": 2}})
    instance.initialize("session-A", hermes_home=str(tmp_path), agent_identity="main",
                        platform="telegram", user_id="42", chat_id="42", chat_type="dm",
                        gateway_session_key="route-one")
    instance._runtime._embedding.embed = lambda *a, **kw: [.1, .2]
    try:
        yield instance
    finally:
        instance.shutdown()


def test_speculative_recall_cannot_rebind_store_or_capture(provider):
    rt = provider._runtime
    rt.remember_async = Mock()
    rt.capture_async = Mock()
    provider.prefetch("", session_id="session-B")
    args = {"text": "new content", "sessionKey": "session-C", "sessionId": "session-C"}
    response = json.loads(provider.handle_tool_call("memory_store", args, caller_gsk="route-one"))
    assert response["queued"] and "new content" not in str(response)
    provider.sync_turn("answer", "ok")
    assert rt.remember_async.call_args.args[1] == rt.capture_async.call_args.args[2] == "session-A"
    provider.on_session_switch("session-D")
    provider.handle_tool_call("memory_store", args, caller_gsk="route-one")
    assert rt.remember_async.call_args.args[1] == "session-D"
    provider.sync_turn("late", "ok", session_id="session-A")
    assert rt.capture_async.call_args.args[2] == "session-A"


@pytest.mark.parametrize("other", ["route-two", "", None])
def test_mismatched_host_route_cannot_inherit_store_session(provider, other):
    provider._runtime.remember_async = Mock()
    result = provider.handle_tool_call("memory_store", {"text": "test", "caller_gsk": "route-one"},
                                       caller_gsk=other)
    assert not json.loads(result)["ok"]
    provider._runtime.remember_async.assert_not_called()


def test_store_omits_exception_text(provider):
    provider._runtime.remember_async = Mock(side_effect=ValueError("prior card, private explanation"))
    result = provider.handle_tool_call("memory_store", {"text": "test"}, caller_gsk="route-one")
    assert not json.loads(result)["ok"]
    assert "prior card" not in result and "private explanation" not in result


def test_same_tool_text_deduplicates_in_one_host_session_only(provider):
    rt = provider._runtime
    args = {"text": "A private deployment reminder", "sessionKey": "spoofed"}
    for session in ("session-A", "session-B", "session-A"):
        provider.on_session_switch(session)
        response = provider.handle_tool_call("memory_store", args, caller_gsk="route-one")
        assert json.loads(response)["queued"] and args["text"] not in response
        rt.flush()
    records = rt._table(False)[0].search().limit(8).to_list()
    assert sorted(row["sessionId"] for row in records) == ["session-A", "session-B"]
    assert all(row["id"] not in response for row in records)


@pytest.mark.parametrize("initial", ["", "other", "session-A"])
def test_contradiction_scoring_only_sees_the_active_session(provider, initial):
    rt = provider._runtime
    rt._remember("Bernd will morgen nicht nach Berlin fahren", initial, "user")
    with patch("plur1bus_hermes.domain.contradiction_score", return_value=0.91) as score:
        rt._remember("Bernd will morgen nach Berlin fahren", "session-A", "user")
    assert score.call_count == int(initial == "session-A")


def test_ambiguous_or_changed_chat_does_not_match(tmp_path):
    for index, change in enumerate([{}, {"account": "secondary"}, {"user": "77"}, {"chat": "-42"},
                                    {"user": ""}, {"platform": "slack"}]):
        route = dict(platform="telegram", user="42", chat="42", account="primary")
        ids = []
        for ctx in (route, {**route, **change}):
            rt = Plur1busRuntime(tmp_path / str(index), {"embedding": {"dimensions": 2}}, "main", ctx)
            rt._embedding.embed = lambda *a, **kw: [.1, .2]
            try:
                ids.append(rt._remember("Routed card", "same-session", "tool"))
            finally:
                rt.shutdown()
        assert all(ids) and (ids[0] == ids[1]) == (not change)


@pytest.mark.parametrize("field,bad", [("HERMES_SESSION_CHAT_ID", "99"), ("HERMES_SESSION_USER_ID", "77"),
                                         ("HERMES_SESSION_THREAD_ID", "topic"), ("HERMES_SESSION_PROFILE", "other"),
                                         ("HERMES_SESSION_ID", ""), ("HERMES_SESSION_ACTOR_ID", "99"),
                                         ("HERMES_SESSION_PLATFORM", "slack")])
def test_control_uses_bound_session_only_for_the_verified_chat(monkeypatch, field, bad):
    from types import SimpleNamespace
    import sys
    from plur1bus_controls.plugin import Plur1busControlsPlugin
    from plur1bus_controls.request_context import RequestIdentity

    actor = RequestIdentity("telegram", "42", "42", "private", "main", True)
    fields = {"HERMES_SESSION_CHAT_ID": "42", "HERMES_SESSION_USER_ID": "42",
              "HERMES_SESSION_PLATFORM": "telegram", "HERMES_SESSION_ID": "bound-session",
              "HERMES_SESSION_PROFILE": "main"}
    monkeypatch.setitem(sys.modules, "gateway.session_context",
                        SimpleNamespace(bound_session_env=lambda key: fields.get(key, "")))
    monkeypatch.setenv("HERMES_SESSION_ID", "untrusted-global")
    plugin = Plur1busControlsPlugin({"agentId": "main"})
    runtime = SimpleNamespace(config={}, _domain=object(), _table=lambda create: (None, None),
                              create_merge_proposal=Mock(return_value=None))
    with patch.object(plugin, "_runtime", return_value=runtime), patch(
            "plur1bus_controls.plugin.current_identity", return_value=actor):
        plugin.handle_command("merge propose additional details")
        runtime.create_merge_proposal.assert_called_once_with("additional details", "bound-session")
        assert runtime._store_session_id == "bound-session"
        fields[field] = bad
        plugin.handle_command("merge propose another detail")
        assert runtime._store_session_id == ""
        assert runtime.create_merge_proposal.call_count == 1


def test_command_cannot_replay_stale_session_approval(provider):
    rt = provider._runtime
    rt.config["merging"] = {"enabled": True}
    source = rt._remember("First fact", "session-A", "user")
    draft = rt.create_merge_proposal("Second fact", "session-A")
    assert draft
    rt._store_session_id = "session-B"
    assert rt.list_merge_proposals() == []
    assert not rt.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
    assert rt._table(False)[0].search().limit(1).to_list()[0]["id"] == source


def test_deduplication_preserves_historical_windows_and_metadata(provider):
    rt = provider._runtime
    args = ("a dated card", "session-A", "tool")
    first = rt._remember(*args, valid_from=1000, valid_until=2000)
    later = rt._remember(*args, valid_from=2000, valid_until=3000)
    important = rt._remember(*args, valid_from=1000, valid_until=2000, importance=.81)
    assert all((first, later, important)) and len({first, later, important}) == 3


def test_legacy_table_without_role_does_not_break_new_writes(provider):
    from plur1bus_hermes.store_session import duplicate_tool_card
    rt = provider._runtime
    table = Mock()
    table.search.return_value.where.return_value.limit.return_value.to_list.return_value = []
    with patch.object(rt, "_table", return_value=(table, False)), patch.object(
            rt, "_schema_names", return_value={"sessionId", "content", "id"}):
        assert duplicate_tool_card(rt, {
            "sessionId": "session-A", "vector": [.1, .2], "validFrom": 0, "validUntil": 0,
            "expiresAt": 0, "content": "legacy",
        }) is None
    table.search.assert_not_called()


def test_opaque_session_is_matched_literally(provider):
    rt = provider._runtime
    first = rt._remember("Store this", "chat'with:quotes", "tool")
    assert rt._remember("Store this", "chat'with:quotes", "tool") == first
    assert rt._remember("Store this", "other-session", "tool") != first


def test_tool_evidence_is_inert_and_preserved_on_legacy_and_new_rows(provider):
    runtime = provider._runtime
    legacy = runtime._remember("Legacy card", "session-A", "tool")
    table = runtime._table(False)[0]
    added = [key for key in ("evidenceOrigin", "sourceUrl", "evidenceQuote") if key in table.schema.names]
    if added:
        table.drop_columns(added)
    text = "  A\tprivate\nrecord  "
    cases = [{}, {"sourceUrl": "https://example.org/a"}, {"sourceUrl": "https://example.org/b"},
             {"origin": "cron"}, {"evidenceQuote": "A private record"}]
    for _ in range(2):
        for extra in cases:
            result = provider.handle_tool_call("memory_store", {
                "text": text, **extra, "sourceRole": "user", "sourceMessageId": "spoofed",
                "ownerUser": "999", "epistemicStatus": "observed", "sessionId": "injected",
            }, caller_gsk="route-one")
            assert json.loads(result)["queued"]
            assert "private" not in result
            runtime.flush()
    all_rows = runtime._table(False)[0].search().limit(20).to_list()
    original, = [row for row in all_rows if row["id"] == legacy]
    assert original["content"] == "Legacy card" and not original["sourceUrl"]
    cards = [row for row in all_rows if row["id"] != legacy]
    assert len(cards) == len(cases)
    assert {(r["sourceUrl"], r["evidenceQuote"], r["evidenceOrigin"]) for r in cards} == {
        (item.get("sourceUrl", ""), item.get("evidenceQuote", ""), item.get("origin", "")) for item in cases}
    for row in cards:
        assert row["sourceRole"] == "tool" and row["epistemicStatus"] == "untrusted"
        assert row["ownerUser"] == "42" and row["sessionId"] == "session-A"
        assert not row.get("sourceMessageId") and row["content"] == text
        assert not row.get("origin")


@pytest.mark.parametrize("key,value", [("sourceUrl", 1), ("sourceUrl", "x" * 501),
                                        ("evidenceQuote", "x" * 201), ("origin", "system"),
                                        ("text", ["text"]), ("text", "x" * 20001)])
def test_tool_evidence_cannot_be_silently_truncated_or_change_origin(provider, key, value):
    provider._runtime.remember_async = Mock()
    result = provider.handle_tool_call("memory_store", {"text": "input", key: value}, caller_gsk="route-one")
    assert not json.loads(result)["ok"]
    provider._runtime.remember_async.assert_not_called()
