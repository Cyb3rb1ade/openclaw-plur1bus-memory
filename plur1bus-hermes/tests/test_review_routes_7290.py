"""Use Hermes' real route context when available, never a bot token or production profile."""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, replace
import json
from pathlib import Path
import sys
from types import SimpleNamespace
from uuid import uuid4

import pytest

from plur1bus_hermes import credentials, owner_review
from plur1bus_hermes.provider import Plur1busMemoryProvider


@dataclass(frozen=True)
class Identity:
    profile: str = "alpha"
    user_id: str = "123"
    chat_id: str = "123"
    account: str = "777"
    platform: str = "telegram"
    chat_type: str = "dm"
    thread_id: str = ""
    workspace_id: str = "hermes"
    scope_type: str = ""


OWNER = Identity()
REAL_PROPOSE = owner_review.propose_operation
TOOLS = {"memory_forget", "knowledge_update"}
KEY = "agent:alpha:telegram:dm:123"
SCOPE = {"platform": "telegram", "chat_id": "123", "chat_type": "dm", "thread_id": "", "user_id": "123",
         "actor_id": "123", "profile": "alpha", "message_id": "88", "session_key": KEY}


def names(provider):
    return {schema["name"] for schema in provider.get_tool_schemas()}


def test_memory_manager_can_index_proposals_before_initialize():
    provider = Plur1busMemoryProvider()
    try:
        by_name = {schema["name"]: schema for schema in provider.get_tool_schemas()}
        assert TOOLS <= by_name.keys()
        for key in TOOLS:
            assert "confirm" in by_name[key]["description"].lower()
            assert by_name[key]["parameters"]["additionalProperties"] is False
        assert set(by_name["memory_forget"]["parameters"]["properties"]) == {"id", "memoryId", "query"}
        assert set(by_name["knowledge_update"]["parameters"]["properties"]) == {"proposalId"}
        assert not {"review_op", "review_callback", "memory_correct", "review-op"}.intersection(by_name)
        assert not any(json.loads(provider.handle_tool_call(name, {}))["ok"] for name in TOOLS)
    finally:
        provider.shutdown()


@pytest.fixture
def routes():
    from plur1bus_hermes import review_routes
    return review_routes


@pytest.mark.parametrize("channel", ["", "-100", "0", "123:45", "0123", "@123", "123\n", "124", "１２３", "123,456"])
def test_home_channel_is_not_an_allowlist(routes, tmp_path, monkeypatch, channel):
    monkeypatch.setattr(credentials, "profile_secret", lambda *args: channel)
    assert not routes.verified_telegram_owner(OWNER, tmp_path)


def test_owner_uses_profile_scoped_home_channel_and_private_dm(routes, tmp_path, monkeypatch):
    monkeypatch.setenv("TELEGRAM_HOME_CHANNEL", "999")
    monkeypatch.setattr(credentials, "profile_secret",
                        lambda name, home: "123" if name == "TELEGRAM_HOME_CHANNEL" and Path(home) == tmp_path else "")
    assert routes.verified_telegram_owner(OWNER, tmp_path)
    assert not routes.verified_telegram_owner(OWNER, tmp_path / "other")
    for change in ({"chat_type": "group"}, {"thread_id": "2"}, {"user_id": "999"}, {"platform": "discord"}):
        assert not routes.verified_telegram_owner(replace(OWNER, **change), tmp_path)


class Gateway:
    def __init__(self):
        self._bot = SimpleNamespace(id=777)
        self.adapter = self
        self.config = SimpleNamespace(multiplex_profiles=False)
        self._primary_profile_name = "alpha"

    def _session_key_for_source(self, source):
        return KEY

    def _adapter_for_source(self, source):
        return self.adapter

    def _owning_profile(self, adapter, platform):
        return True, "alpha"


class Harness:
    def __init__(self, routes, home, monkeypatch):
        self.home = home
        self.owner = "123"
        monkeypatch.setattr(credentials, "profile_secret", lambda *args: self.owner)
        self.sent = []
        self.gateway = Gateway()
        self.routes = routes.ReviewRoutes(lambda *args: self.sent.append(args))
        self.provider = Plur1busMemoryProvider({"agentAliases": {"alpha": "writer"},
            "embedding": {"provider": "omlx", "model": "embed", "dimensions": 4},
            "reranker": {"provider": "disabled"}})
        self.params = {"agent_identity": "alpha", "agent_workspace": "hermes", "hermes_home": str(home),
                       "gateway_session_key": KEY, "chat_id": "123", "user_id": "123",
                       "platform": "telegram", "chat_type": "dm"}
        self.calls = []
        self.review = str(uuid4())

    def propose(self, runtime, identity, name, arguments, *, verified_owner):
        self.calls.append((runtime.agent_id, identity, name, arguments, verified_owner))
        return {"ok": True, "status": "pending_review", "reviewId": self.review}

    def observe(self, identity=OWNER, **kwargs):
        self.routes.observe(self.event, self.gateway, identity, home=kwargs.get("home", self.home))

    async def admit(self, **kwargs):
        payload = {"source": self.source.to_dict(), "session_key": KEY, "platform": "telegram",
                   "message_id": "88", "text": "sensitive input"}
        return await self.routes.admit(**{**payload, **kwargs})

    def initialize(self, **params):
        self.provider.initialize("session", **{**self.params, **params})

    def call(self, name="memory_forget", args=None, **kwargs):
        env = {"caller_gsk": KEY, "agent_identity": "alpha", "hermes_home": str(self.home)}
        return json.loads(self.provider.handle_tool_call(name, args or {}, **{**env, **kwargs}))


@pytest.fixture
def client(routes, tmp_path, monkeypatch):
    h = Harness(routes, tmp_path, monkeypatch)
    monkeypatch.setattr(owner_review, "propose_operation", h.propose)
    try:
        from gateway.config import Platform
        from gateway.session import SessionSource
        from gateway.session_context import set_session_vars, clear_session_vars
        from gateway.session_identity import resolve_identity
        import hermes_constants
    except ImportError:
        # Standalone package CI doesn't ship NousResearch/hermes-agent.
        scope = ContextVar("bound", default={})
        def bound(name):
            return scope.get().get(name.removeprefix("HERMES_SESSION_").lower(), "")
        context = SimpleNamespace(bound_session_env=bound, bound_session_key=lambda: scope.get().get("session_key", ""),
                                  bound_turn_origin=lambda: None)
        monkeypatch.setitem(sys.modules, "gateway.session_context", context)
        monkeypatch.setitem(sys.modules, "hermes_constants", SimpleNamespace(
            get_hermes_home=lambda: tmp_path, hermes_home_key=lambda value=None: str(Path(value or tmp_path).resolve())))
        def set_session_vars(**kwargs):
            return scope.set(kwargs)
        clear_session_vars = scope.reset
        class Source(SimpleNamespace):
            def to_dict(self):
                return {"platform": "telegram", "user_id": "123", "chat_id": "123",
                        "chat_type": "dm", "profile": self.profile, "message_id": "88"}
        h.source = Source(platform=SimpleNamespace(value="telegram"), user_id="123", chat_id="123", chat_type="dm",
                          profile="alpha", message_id="88", thread_id=None)
        h.native = False
    else:
        monkeypatch.setattr(hermes_constants, "get_hermes_home", lambda: tmp_path)
        h.source = SessionSource(platform=Platform.TELEGRAM, chat_id="123", user_id="123",
                                 chat_type="dm", profile="alpha", message_id="88")
        resolve_identity(h.source, runner=h.gateway, adapter=h.gateway)
        h.native = True
    @contextmanager
    def turn(**kwargs):
        tokens = set_session_vars(**{**SCOPE, **kwargs})
        try:
            yield
        finally:
            clear_session_vars(tokens)
    h.turn = turn
    h.event = SimpleNamespace(source=h.source, message_id="88", text="sensitive input", internal=False)
    try:
        yield h
    finally:
        h.routes.close()
        h.provider.shutdown()


def test_unauthorized_ingress_cannot_register_model_tools(client):
    async def check():
        client.observe()
        with client.turn():
            client.initialize()
            assert TOOLS.isdisjoint(names(client.provider))
            assert not client.provider._runtime._verified_owner_dm
            assert not client.call()["ok"]
            assert not client.calls
    asyncio.run(check())


@pytest.mark.parametrize("change", [{"message_id": "89"}, {"session_key": "wrong"}, {"platform": "discord"},
    {"source": {"platform": "telegram", "user_id": "123", "chat_id": "123", "chat_type": "group"}}])
def test_admission_must_match_ingress(client, change):
    async def check():
        client.observe()
        await client.admit(**change)
        with client.turn():
            client.initialize()
            assert not client.call()["ok"]
            assert not client.calls
    asyncio.run(check())


@pytest.mark.parametrize("change", [{"chat_type": "group"}, {"thread_id": "7"}, {"user_id": "987"},
    {"profile": "beta"}, {"account": "888"}, {"platform": "slack"}, {"scope_type": "workspace"}])
def test_foreign_controls_identity_cannot_bind_even_if_host_admits(client, change):
    async def check():
        client.observe(replace(OWNER, **change))
        await client.admit()
        with client.turn():
            client.initialize()
            assert not client.provider._runtime._verified_owner_dm
            assert not client.call()["ok"]
    asyncio.run(check())


def test_admitted_actor_must_still_match_current_turn_and_profile(client):
    async def check():
        client.observe()
        await client.admit()
        with client.turn():
            client.initialize()
            assert client.provider._runtime._verified_owner_dm is True
            assert TOOLS <= names(client.provider)
            for override in ({"caller_gsk": "another"}, {"hermes_home": "/different/home"},
                             {"agent_identity": "beta"}, {"agent_context": "subagent"}):
                assert not client.call(**override)["ok"]
            for key in ("actor_id", "session_key", "profile", "chat_type", "message_id", "user_id", "chat_id",
                        "thread_id", "platform"):
                with client.turn(**{key: "" if key == "actor_id" else "mismatch"}):
                    assert not client.call()["ok"], key
            assert not client.calls
            client.gateway._bot.id = 12345
            assert not client.call()["ok"]
            client.gateway._bot.id = 777
            client.gateway.adapter = None
            assert not client.call()["ok"]
        assert not client.call()["ok"]
    asyncio.run(check())


@pytest.mark.parametrize("tool", sorted(TOOLS))
def test_host_worker_can_only_wake_its_own_minted_review_once(client, tool):
    async def check():
        client.observe()
        await client.admit()
        with client.turn():
            client.initialize()
            params = {"id": str(uuid4())} if tool == "memory_forget" else {}
            result = await asyncio.to_thread(client.call, tool, params)
            assert result["ok"] and client.calls == [("writer", OWNER, tool, params, True)]
            assert len(client.sent) == 1 and client.sent.pop()[-1] is None
            for fake in ({"reviewId": str(uuid4())}, {"reviewId": client.review, "status": "completed"}):
                await asyncio.to_thread(client.routes.after_tool, tool_name=tool, result=json.dumps({**result, **fake}))
            await asyncio.sleep(0)
            assert not client.sent
            for _ in range(2):
                await asyncio.to_thread(client.routes.after_tool, tool_name=tool, result=json.dumps(result))
            await asyncio.sleep(0)
            assert len(client.sent) == 1
            gateway, source, identity, review_id = client.sent[0]
            assert gateway is client.gateway and identity == OWNER and review_id == client.review
            assert source.chat_id == "123" and not hasattr(source, "text")
            client.routes.close()
            assert not client.call(tool, params)["ok"]
    asyncio.run(check())


@pytest.mark.parametrize("users,owner", [(["123"], True), (["123", "124"], False), ([], False), (["124"], False)])
def test_owner_only_prompt_needs_home_or_the_explicit_singleton(client, users, owner):
    async def check():
        client.owner = ""
        client.observe()
        await client.admit()
        with client.turn():
            client.initialize(config={"controls": {"allowedUserIds": users}})
            assert client.provider._runtime._verified_owner_dm is owner
            assert ("knowledge_update" in names(client.provider)) is owner
            if not owner:
                assert not client.call("knowledge_update")["ok"]
                assert not client.calls
    asyncio.run(check())


def test_disabled_model_ops_and_nonprimary_agents_remain_unavailable(client):
    async def check():
        client.observe()
        await client.admit()
        with client.turn():
            for params in ({"agent_context": "subagent"}, {"parent_session_id": "outer"},
                           {"config": {"security": {"allowModelDestructiveMemoryOps": False}}}):
                client.initialize(**params)
                assert TOOLS.isdisjoint(names(client.provider))
                assert not client.call()["ok"]
            assert not client.calls
    asyncio.run(check())


@pytest.mark.parametrize("delivery", ["ok", "uncertain", "failed", "cancelled"])
def test_messenger_owner_can_answer_one_card_only_in_the_originating_chat(client, monkeypatch, delivery):
    import lancedb

    monkeypatch.setattr(owner_review, "propose_operation", REAL_PROPOSE)
    gateway = client.gateway
    gateway._client = SimpleNamespace(user=SimpleNamespace(id=777))
    sender = replace(OWNER, platform="discord", chat_id="456")
    channel = SimpleNamespace(id=456, recipient=SimpleNamespace(id=123))
    source = client.source
    source.chat_id = sender.chat_id
    if client.native:
        from gateway.config import Platform
        source.platform = Platform.DISCORD
    else:
        source.platform.value = "discord"
        source.to_dict = lambda: {"platform": "discord", "user_id": "123", "chat_id": "456",
            "chat_type": "dm", "profile": "alpha", "message_id": source.message_id}
    client.params.update(platform="discord", chat_id="456")
    client.params["config"] = {"recall": {"contextWeighting": {"owners": {"writer": ["discord:123"]}}}}
    cards = []
    async def send(chat_id, text, **kwargs):
        assert chat_id == sender.chat_id
        cards.append(text)
        if len(cards) == 1:
            if delivery == "failed":
                raise OSError("fake chat send failed")
            if delivery == "cancelled":
                raise asyncio.CancelledError()
        return SimpleNamespace(success=delivery != "uncertain", message_id=str(100 + len(cards)))
    gateway.send = send
    client.routes._controls = SimpleNamespace(
        _delivery_io=asyncio.to_thread, _shutdown_runtime=lambda rt: None,
        _review_runtime=lambda who, home: client.provider._runtime,
        _review_scope=lambda rt, who: replace(who, scope_type=rt.scope_binding.scope_type))
    async def message(mid, text, reference=None, **params):
        source.message_id = mid
        event = client.event
        event.message_id, event.text = mid, text
        event.raw_message = SimpleNamespace(id=int(mid), content=text, channel=channel, author=SimpleNamespace(id=123, bot=False),
                                            reference=reference, **params)
        event.reply_to_message_id = None if not reference else str(reference.message_id)
        event.reply_to_text = None if not reference else reference.resolved.content
        client.observe(replace(sender, account=""))
        return await client.admit(message_id=mid, text=text, platform=sender.platform)
    async def flush():
        if client.routes._tasks:
            await asyncio.gather(*tuple(client.routes._tasks), return_exceptions=True)
    async def check():
        await message("88", "please review")
        with client.turn(platform="discord", chat_id="456"):
            client.initialize()
            await flush()
            runtime = client.provider._runtime
            assert runtime._verified_owner_dm
            binding = runtime.scope_binding
            db = lancedb.connect(str(runtime.data_dir / "lancedb" / "writer"))
            memory = str(uuid4())
            row = {"id": memory, "content": "The team meets on Monday.", "agentId": "writer",
                   "scopeKey": binding.key, "aclBindings": binding.as_dict(), "scopeType": "agent-private",
                   "ownerKey": binding.owner_key, "sourceRole": "user", "type": "fact", "sessionId": "s",
                   "epistemicStatus": "observed", "ownerPlatform": "discord", "chatScope": "456",
                   "ownerUser": "123", "workspaceIdentity": "", "status": "active",
                   "createdAt": "2026-12-14T00:00:00+00:00", "vector": [1.0, 0.0, 0.0, 0.0],
                   "validFrom": 0, "validUntil": 0, "expiresAt": 0}
            db.create_table("memories", data=[row])
            db.create_table("metadata", data=[{"id": memory, "agentId": "writer", "scopeKey": binding.key,
                "metadataJson": json.dumps({"scopeKey": binding.key, "aclBindings": binding.as_dict(),
                "text": row["content"], "type": row["type"], "importance": 0.85, "sensitivity": "banal"})}])
            result = await asyncio.to_thread(client.call, "memory_forget", {"id": memory})
            assert result["ok"]
            await asyncio.to_thread(client.routes.after_tool, tool_name="memory_forget", result=json.dumps(result))
            await asyncio.sleep(0)
            await flush()
            assert len(cards) == 1 and "[PLUR1BUS " in cards[0]
            assert db.open_table("memories").search().limit(1).to_list()[0]["status"] == "active"
            reference = SimpleNamespace(message_id=101, resolved=SimpleNamespace(
                id=101, content=cards[0], author=SimpleNamespace(id=777), channel=channel))
            assert await message("89", "yes") is None
            await flush()
            reference.resolved.author.id = 999
            assert await message("90", "yes", reference) is None
            await flush()
            assert len(cards) == 1
            reference.resolved.author.id = 777
            result = await message("91", "yes", reference)
            assert result["action"] == "handled"
            await flush()
            assert db.open_table("memories").search().limit(1).to_list()[0]["status"] == (
                "deleted" if delivery == "ok" else "active")
    asyncio.run(check())


@pytest.mark.parametrize("thread", ["", "88"])
def test_slack_requires_exact_bot_team_and_direct_sender(client, monkeypatch, thread):
    gateway = client.gateway
    gateway._team_bot_user_ids = {"T0": "U0"}
    sender = replace(OWNER, platform="slack", account="", user_id="U1", chat_id="D2", thread_id=thread)
    source = client.source
    source.chat_id, source.user_id, source.scope_id, source.thread_id = "D2", "U1", "T0", thread or None
    if client.native:
        from gateway.config import Platform
        source.platform = Platform.SLACK
    else:
        source.platform.value = "slack"
        source.to_dict = lambda: {"platform": "slack", "user_id": "U1", "chat_id": "D2", "scope_id": "T0", "thread_id": thread,
            "chat_type": "dm", "profile": "alpha", "message_id": source.message_id}
    client.event.raw_message = {"text": "a real request", "user": "U1", "channel": "D2", "ts": "88",
                                "team": "T0", "channel_type": "im"}
    client.event.text = client.event.raw_message["text"]
    client.params.update(platform="slack", user_id="U1", chat_id="D2", thread_id=thread)
    calls = []
    def propose(runtime, identity, tool_name, arguments, **proof):
        assert not identity.thread_id
        calls.append((identity.account, proof))
        return {"ok": True, "status": "pending_review", "reviewId": client.review}
    monkeypatch.setattr(owner_review, "propose_operation", propose)

    async def check():
        raw = client.event.raw_message
        for changed in ({"user": "other"}, {"team": "T1"}, {"channel": "D3"}, {"channel_type": "mpim"},
                        {"bot_id": "B1"}, {"thread_ts": "99"}, {"subtype": "message_changed"}):
            client.event.raw_message = {**raw, **changed}
            assert not client.routes.observe(client.event, gateway, sender, home=client.home)
        client.event.raw_message = raw
        assert not client.routes.observe(client.event, gateway, replace(sender, thread_id="89"), home=client.home)
        client.observe(sender)
        await client.admit(platform="slack")
        with client.turn(platform="slack", user_id="U1", actor_id="U1", chat_id="D2", scope_id="T0", thread_id=thread):
            client.initialize(config={"controls": {"allowedUserIds": ["U1"]}})
            assert not client.call()["ok"]
            client.initialize(config={"recall": {"contextWeighting": {"owners": {"writer": ["slack:U1"]}}}})
            assert client.call()["ok"]
            assert calls == [("T0:U0", {"verified_inbound": True})]
            gateway._team_bot_user_ids["T0"] = "U9"
            assert not client.call()["ok"]
    asyncio.run(check())


def test_cached_provider_does_not_lend_owner_prompt_to_a_mixed_turn(client, monkeypatch):
    async def check():
        client.observe()
        await client.admit()
        with client.turn():
            client.initialize()
            runtime = client.provider._runtime
            monkeypatch.setattr(runtime, "recall", lambda *a, **kw: "owner" if runtime._verified_owner_dm else "other")
            assert client.call("memory_recall", {"query": "fact"})["context"] == "owner"
        with client.turn(actor_id=""):
            assert client.call("memory_recall", {"query": "fact"})["context"] == "other"
        with client.turn():
            assert client.call("memory_recall", {"query": "fact"})["context"] == "owner"
            client.routes.close()
            assert client.call("memory_recall", {"query": "fact"})["context"] == "other"
    asyncio.run(check())


def test_cron_uses_only_the_verified_session_and_original_host_argument_object(client, monkeypatch):
    # An approved execution is an opaque host object. Rebuilding its argument
    # dictionary would break the pre-tool/on-tool-start proof, even for {}.
    token, original, observations = object(), {}, []
    def bind(runtime, session_id, params):
        assert session_id == "cron-test"
        assert params.get("platform") == "cron"
        return token
    def process(runtime, binding, args, caller):
        observations.append((binding is token, args is original, caller.get("agent_identity")))
        return {"ok": observations[-1] == (True, True, "alpha")}
    scheduled = SimpleNamespace(
        bind_scheduled_knowledge=bind,
        supports_scheduled_knowledge=lambda runtime, value: value is token,
        scheduled_knowledge_update=process)
    monkeypatch.setitem(sys.modules, "plur1bus_hermes.scheduled_knowledge", scheduled)
    provider = client.provider
    provider.initialize("cron-test", hermes_home=client.home, platform="cron", agent_context="cron", agent_identity="alpha")
    schema = {item["name"]: item for item in provider.get_tool_schemas()}
    assert TOOLS.intersection(schema) == {"knowledge_update"}
    assert schema["knowledge_update"]["parameters"]["properties"] == {}
    assert not client.call("memory_forget")["ok"]
    assert json.loads(provider.handle_tool_call("knowledge_update", original, agent_identity="alpha"))["ok"]
    assert not json.loads(provider.handle_tool_call("knowledge_update", {}, agent_identity="alpha"))["ok"]
    assert observations == [(True, True, "alpha"), (True, False, "alpha")]
    client.initialize()
    assert TOOLS.isdisjoint(names(provider))
    assert not json.loads(provider.handle_tool_call("knowledge_update", original, agent_identity="alpha"))["ok"]
    assert len(observations) == 2


def test_only_an_active_authorized_telegram_owner_suppresses_fallback(client):
    client.routes._controls = SimpleNamespace(_bound_bot=lambda adapter, who: adapter._bot)
    client.gateway._is_callback_user_authorized = lambda *args, **kwargs: True
    async def check():
        client.observe()
        await client.admit()
        home = str(client.home.resolve())
        assert client.routes.has_telegram_owner(home, {})
        assert not client.routes.has_telegram_owner(home, {"security": {"allowedUserIds": ["555"]}})
        assert not client.routes.has_telegram_owner(home, {"controls": {"allowedChatIds": ["999"]}})
        client.gateway._is_callback_user_authorized = lambda *args, **kwargs: False
        assert not client.routes.has_telegram_owner(home, {})
    asyncio.run(check())
