"""Hermes callback factory, private route and real persistent approvals, entirely offline."""

import asyncio
import json
import re
import sys
from types import SimpleNamespace as Obj
from unittest.mock import AsyncMock, Mock

import pytest

from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity
from plur1bus_hermes.owner_review import propose_operation


class Adapter:
    def __init__(self):
        self._bot = Obj(id=917, send_message=AsyncMock())
        self._is_callback_user_authorized = Mock(return_value=True)


@pytest.fixture
def fixture(tmp_path, monkeypatch):
    monkeypatch.setitem(sys.modules, "telegram", Obj(InlineKeyboardButton=Obj,
                        InlineKeyboardMarkup=lambda rows: rows))
    monkeypatch.setitem(sys.modules, "telegram.ext", Obj(
        CallbackQueryHandler=lambda fn, pattern: Obj(callback=fn, pattern=pattern)))
    p = Plur1busControlsPlugin({"hermesHome": tmp_path})
    path = p._config_path()
    path.parent.mkdir(parents=True)
    config = {"agentId": "writer", "agentAliases": {"default": "writer"}, "embedding": {"dimensions": 2},
              "retrieval": {"mode": "manual"},
              "profileSettings": {"default": {"controls": {"allowedUserIds": ["123"]},
                                      "review": {"modelButtons": True, "mergePush": False}}}}
    path.write_text(json.dumps(config))
    a = Adapter()
    handlers = []
    ctx = Obj(register_telegram_handler=lambda factory: factory(Obj(bot=a._bot, add_handler=handlers.append), a),
              register_hook=Mock(), register_command=Mock())
    p.bootstrap(ctx)
    assert len(handlers) == 1
    h = handlers[0]
    assert re.match(h.pattern, "plr729:" + "x" * 32)
    assert not re.match(h.pattern, "approve:hermes")
    identity = RequestIdentity("telegram", "123", "123", "dm", "default", False, "hermes", "", "917")
    runtime = p._runtime("default", identity)
    assert runtime.agent_id == "writer" and runtime.config["review"]["mergePush"] is False
    runtime._embedding.embed = lambda *_, **kw: [.1, .2]
    key = runtime._remember("The Polaris project meets every Friday around noon.", "s", "user")
    result = propose_operation(runtime, identity, "memory_forget", {"id": key})
    assert result["ok"]
    runtime.shutdown()
    yield p, a, h, identity, result, key


def test_private_button_after_restart_and_replay(fixture):
    p, a, h, identity, result, key = fixture
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm", thread_id=None)
    gateway = Obj(_adapter_for_source=lambda _: a)

    async def exercise():
        await p._dispatch_reviews(gateway, source, identity, result["reviewId"])
        sent = a._bot.send_message.await_args.kwargs
        assert "Polaris" in sent["text"] and str(sent["chat_id"]) == "123"
        token = sent["reply_markup"][0][0].callback_data
        assert len(token) <= 64 and key not in token
        q = Obj(from_user=Obj(id=123, is_bot=False), data=token,
                message=Obj(chat=Obj(id=123, type="private"), from_user=Obj(id=917, is_bot=True)),
                answer=AsyncMock(), edit_message_text=AsyncMock())
        async def click():
            await h.callback(Obj(callback_query=q), Obj(bot=a._bot))
        q.from_user.id = 124
        await click()
        q.from_user.id = 123
        q.message.chat.type = "group"
        await click()
        q.message.chat.type = "private"
        q.message.from_user.id = 777
        await click()
        q.message.from_user.id = 917
        a._is_callback_user_authorized.return_value = False
        await click()
        q.edit_message_text.assert_not_called()
        a._is_callback_user_authorized.return_value = True
        await click()
        assert q.edit_message_text.await_count == 1
        await click()
        assert "unavailable" in q.edit_message_text.await_args.kwargs["text"].lower()
    asyncio.run(exercise())
    r = p._runtime("default", identity)
    try:
        table, _ = r._table(False)
        assert not table.search().where(f"id = '{key}' AND status = 'active'").limit(1).to_list()
    finally:
        r.shutdown()


@pytest.mark.parametrize("mode", ["auth", "disabled", "stale", "unregistered"])
def test_delivery_rechecks_live_profile_and_bot(fixture, mode):
    p, a, h, identity, result, key = fixture
    path = p._config_path()
    conf = json.loads(path.read_text())
    if mode == "auth":
        conf["profileSettings"]["default"]["controls"]["allowedUserIds"] = ["456"]
    if mode == "disabled":
        conf["profileSettings"]["default"]["review"]["modelButtons"] = False
    if mode == "stale":
        a._bot.id = 918
    if mode == "unregistered":
        a = Adapter()
    path.write_text(json.dumps(conf))
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm")
    asyncio.run(p._dispatch_reviews(Obj(_adapter_for_source=lambda _: a), source, identity, result["reviewId"]))
    a._bot.send_message.assert_not_called()


@pytest.mark.parametrize("alteration", ["none", "rewritten", "forwarded", "bot", "wrong chat", "different message"])
def test_typed_review_requires_the_original_private_command(fixture, alteration):
    from plur1bus_controls.request_context import capture_gateway_identity
    p, adapter, _, identity, result, _ = fixture
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm", thread_id=None, message_id="16")
    text = result["command"]
    raw = Obj(from_user=Obj(id=123, is_bot=alteration == "bot"),
              chat=Obj(type="private", id=125 if alteration == "wrong chat" else 123),
              text="/plur1bus status" if alteration == "rewritten" else text,
              message_id=17 if alteration == "different message" else 16,
              forward_origin=Obj() if alteration == "forwarded" else None)
    event = Obj(text=text, message_id="16", source=source, raw_message=raw)
    gateway = Obj(_adapter_for_source=lambda _: adapter)
    p._review_routes.observe = Mock(return_value=identity)
    p._observe_review(event, gateway, capture_gateway_identity(event))
    p._review_actor.set(identity)
    response = p.handle_command(text.split(" ", 1)[1])
    assert ("Polaris" in response) == (alteration == "none")
    assert "Polaris" not in p.handle_command(text.split(" ", 1)[1])


def test_uncertain_delivery_revokes_buttons_but_keeps_the_typed_review(fixture):
    p, a, h, identity, result, key = fixture
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm")
    a._bot.send_message.side_effect = TimeoutError("lost response")
    with pytest.raises(TimeoutError):
        asyncio.run(p._dispatch_reviews(Obj(_adapter_for_source=lambda _: a), source, identity, result["reviewId"]))
    token = a._bot.send_message.await_args.kwargs["reply_markup"][0][0].callback_data
    from plur1bus_hermes.owner_review import review_command, review_callback
    runtime = p._runtime("default", identity)
    try:
        assert "unavailable" in review_callback(runtime, identity, token)["text"].lower()
        assert "Polaris" in review_command(runtime, identity, "review-op", [result["reviewId"]])
    finally:
        runtime.shutdown()


def test_writer_identity_matches_provider_even_when_defaults_are_implicit(tmp_path):
    from plur1bus_hermes.provider import Plur1busMemoryProvider
    from plur1bus_hermes.owner_review import delivery_cards
    plugin = Plur1busControlsPlugin({"hermesHome": tmp_path})
    path = plugin._config_path()
    path.parent.mkdir(parents=True)
    conf = {"agentAliases": {"default": "writer"}, "controls": {"allowedUserIds": ["123"]}}
    path.write_text(json.dumps(conf))
    provider = Plur1busMemoryProvider()
    identity = RequestIdentity("telegram", "123", "123", "dm", "default", False, "hermes", "", "917")
    provider.initialize("s", hermes_home=str(tmp_path), agent_identity="default", agent_workspace="hermes",
                        platform="telegram", user_id="123", chat_id="123", chat_type="dm")
    runtime = provider._runtime
    try:
        runtime._embedding.embed = lambda *a, **kw: [0.1] * runtime.config["embedding"]["dimensions"]
        key = runtime._remember("The project has two branches in Bonn.", "s", "user")
        result = propose_operation(runtime, identity, "memory_forget", {"id": key})
        assert result["ok"]
        delivery = plugin._review_runtime(identity, tmp_path)
        try:
            assert len(delivery_cards(delivery, identity)) == 1
        finally:
            delivery.shutdown()
    finally:
        provider.shutdown()


def _app(adapter):
    # PTB dispatches only the first matching callback of a group. A later
    # handler cannot recover a click swallowed by an obsolete profile.
    handlers = {0: []}
    return Obj(bot=adapter._bot, add_handler=handlers[0].append, handlers=handlers)


def _query(token):
    return Obj(from_user=Obj(id=123, is_bot=False), data=token,
               message=Obj(chat=Obj(id=123, type="private"), from_user=Obj(id=917, is_bot=True)),
               answer=AsyncMock(), edit_message_text=AsyncMock())


def test_same_telegram_application_has_one_review_handler_after_profile_switch(fixture):
    p, a, _, identity, _, _ = fixture
    app = _app(a)
    a._app = app
    foreign = Obj(callback=AsyncMock(), pattern=r"^plurq:")
    app.add_handler(foreign)
    p._wire_telegram(app, a)
    p._wire_telegram(app, a)
    a._hermes_profile_name = "alpha"
    p._wire_telegram(app, a)
    token = "plr729:" + "A" * 32
    matches = [h for h in app.handlers[0] if re.match(h.pattern, token)]
    assert len(matches) == 1
    assert app.handlers[0][0] is foreign
    p._review_runtime = Mock(return_value=None)
    asyncio.run(matches[0].callback(Obj(callback_query=_query(token)), Obj(bot=app.bot)))
    caller, home = p._review_runtime.call_args.args
    assert caller.profile == "alpha" and home == p._hermes_home() / "profiles" / "alpha"
    assert p._bound_bot(a, identity) is None
    # Hermes may remove the native handler before re-installing it on reload.
    app.handlers[0].remove(matches[0])
    p._wire_telegram(app, a)
    assert len([h for h in app.handlers[0] if re.match(h.pattern, token)]) == 1


def test_review_handler_does_not_claim_openclaw_reminders_or_foreign_buttons(fixture):
    p, a, h, _, _, _ = fixture
    p._review_runtime = Mock(return_value=None)
    for token in ["approve:hermes", "plurr:p:" + "f" * 48, "plr729:" + "x" * 32 + "\n",
                  "plr729:" + "x" * 31, "plr729:" + "x" * 33, "plr729:" + "ü" * 32,
                  *(f"{namespace}:{code}:main:" + "A" * 22
                    for namespace in ("plurr", "plurq") for code in "ynht")]:
        assert re.match(h.pattern, token) is None
        q = _query(token)
        asyncio.run(h.callback(Obj(callback_query=q), Obj(bot=a._bot)))
        q.answer.assert_not_called()
    p._review_runtime.assert_not_called()


def test_old_telegram_card_survives_reconnect_but_obsolete_handler_is_inert(fixture):
    p, a, old, identity, proposal, key = fixture
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm", thread_id=None)
    gateway = Obj(_adapter_for_source=lambda _: a)

    async def exercise():
        await p._dispatch_reviews(gateway, source, identity, proposal["reviewId"])
        data = a._bot.send_message.await_args.kwargs["reply_markup"][0][0].callback_data
        assert re.fullmatch(r"plr729:[a-zA-Z0-9_-]{32}", data)
        q = _query(data)
        # Rebuild the PTB application with the same bot and private address.
        app = _app(a)
        a._app = app
        p._wire_telegram(app, a)
        await old.callback(Obj(callback_query=q), Obj(bot=a._bot))
        q.answer.assert_not_called()
        current, = app.handlers[0]
        await current.callback(Obj(callback_query=q), Obj(bot=a._bot))
        assert q.edit_message_text.await_count == 1
        assert "unavailable" not in q.edit_message_text.await_args.kwargs["text"].lower()

    asyncio.run(exercise())
    runtime = p._runtime("default", identity)
    try:
        table, _ = runtime._table(False)
        assert not table.search().where(f"id = '{key}' AND status = 'active'").limit(1).to_list()
    finally:
        runtime.shutdown()


def test_unload_disables_in_flight_and_future_review_taps(fixture):
    p, a, handler, _, _, _ = fixture
    q = _query("plr729:" + "A" * 32)
    p._review_runtime = Mock(return_value=None)
    q.answer.side_effect = p._review_routes.close
    for _ in range(2):
        asyncio.run(handler.callback(Obj(callback_query=q), Obj(bot=a._bot)))
    p._review_runtime.assert_not_called()
    q.answer.assert_awaited_once()


def test_expired_button_after_reconnect_does_not_extend_or_execute(fixture, monkeypatch):
    from plur1bus_hermes import review_store
    p, a, _, identity, proposal, key = fixture
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm", thread_id=None)
    asyncio.run(p._dispatch_reviews(Obj(_adapter_for_source=lambda _: a), source, identity, proposal["reviewId"]))
    q = _query(a._bot.send_message.await_args.kwargs["reply_markup"][0][0].callback_data)
    after = review_store.now_ms() + review_store.LIFETIME_MS + 1
    monkeypatch.setattr(review_store, "now_ms", lambda: after)
    app = _app(a)
    p._wire_telegram(app, a)
    asyncio.run(app.handlers[0][0].callback(Obj(callback_query=q), Obj(bot=a._bot)))
    assert "unavailable" in q.edit_message_text.await_args.kwargs["text"].lower()
    runtime = p._runtime("default", identity)
    try:
        table, _ = runtime._table(False)
        assert table.search().where(f"id = '{key}' AND status = 'active'").limit(1).to_list()
    finally:
        runtime.shutdown()


def test_identical_rewire_keeps_the_current_tap_but_cross_profile_rewire_aborts(fixture):
    p, a, _, _, _, _ = fixture
    app = _app(a)
    p._wire_telegram(app, a)
    handler, = app.handlers[0]
    p._review_runtime = Mock(return_value=None)
    q = _query("plr729:" + "A" * 32)
    q.answer.side_effect = lambda: p._wire_telegram(app, a)
    asyncio.run(handler.callback(Obj(callback_query=q), Obj(bot=a._bot)))
    p._review_runtime.assert_called_once()

    def switch():
        a._hermes_profile_name = "other"
        p._wire_telegram(app, a)

    q.answer.side_effect = switch
    asyncio.run(handler.callback(Obj(callback_query=q), Obj(bot=a._bot)))
    p._review_runtime.assert_called_once()


def test_switch_during_outbound_authorization_never_opens_another_profile(fixture):
    p, a, _, identity, proposal, _ = fixture
    app = _app(a)
    p._wire_telegram(app, a)
    source = Obj(platform="telegram", user_id="123", chat_id="123", chat_type="dm")
    gateway = Obj(_adapter_for_source=lambda _: a)
    p._review_runtime = Mock(return_value=None)
    delivery_io = p._delivery_io

    async def switch_after_auth(operation, *args, **kwargs):
        result = await delivery_io(operation, *args, **kwargs)
        if result is True:
            a._hermes_profile_name = "other"
            p._wire_telegram(app, a)
        return result

    p._delivery_io = switch_after_auth
    asyncio.run(p._dispatch_reviews(gateway, source, identity, proposal["reviewId"]))
    p._review_runtime.assert_not_called()
    a._bot.send_message.assert_not_called()


@pytest.mark.parametrize("german", [True, False])
def test_telegram_card_copy_and_styles_match_openclaw(monkeypatch, german):
    from plur1bus_hermes import owner_review
    from plur1bus_controls.telegram_reviews import _markup
    store = Obj(ticket=Mock(return_value="X" * 32))
    who = Obj(route="route", german=german)
    row = {"kind": "merge", "id": "id", "deadline": 123}
    monkeypatch.setattr(owner_review, "_page", lambda *args: ("A, B", True))
    card = owner_review._show(store, who, row)
    expected = ["✅ Übernehmen", "❌ Verwerfen"] if german else ["✅ Accept", "❌ Reject"]
    assert [b["text"] for b in card["buttons"][0]] == expected
    assert card["text"].endswith("nach 24 Stunden." if german else "after 24 hours.")
    row["kind"] = "memory_forget"
    assert owner_review._show(store, who, row)["buttons"][0][0]["text"] == (
        "✅ Bestätigen" if german else "✅ Confirm")
    summary = owner_review._summary(store, who, [row] * 6)
    assert [b["text"] for b in summary["buttons"][0]] == (
        ["Einzeln durchsehen", "Alle verwerfen"] if german else ["Review individually", "Reject all"])
    # Older python-telegram-bot releases accept only the text and callback fields.
    class Button:
        def __init__(self, text, callback_data):
            self.text, self.callback_data = text, callback_data

    class StyledButton(Button):
        style = None

        def __init__(self, text, callback_data, style):
            super().__init__(text, callback_data)
            self.style = style

    sdk = Obj(InlineKeyboardButton=Button, InlineKeyboardMarkup=lambda rows: rows)
    monkeypatch.setitem(sys.modules, "telegram", sdk)
    assert [b.text for b in _markup(card)[0]] == expected
    sdk.InlineKeyboardButton = StyledButton
    assert [b.style for b in _markup(card)[0]] == ["success", "danger"]
