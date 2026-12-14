"""Exercise actual Hermes admission, worker dispatch and command routing offline.

With Hermes and PLUR1BUS dependencies available:
    PYTHONPATH=/path/to/hermes-agent python hermes-dashboard/tests/verify_review_gateway.py

The host's own plugin registry, session variables, provider manager, tool
dispatcher and command executor run against a disposable profile. Only the
external Telegram transport and the embedding model are simulated.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
from unittest.mock import patch


class TelegramTransport:
    """A single private Telegram account. No token, polling or network."""

    id = 777
    _hermes_profile_name = "default"

    def __init__(self):
        self._bot = self
        self.cards = []

    def _is_callback_user_authorized(self, user_id, **kwargs):
        return user_id == "123"

    async def send_message(self, **kwargs):
        self.cards.append(kwargs)
        return SimpleNamespace(message_id=str(len(self.cards)))


async def verify(home: Path):
    from agent.agent_init_memory_provider import _memory_provider_init_kwargs
    from agent.agent_init_params import _GATEWAY_IDENTITY_PARAMS
    from agent.inline_tool_executors import resolve_invoke_tool_executor
    from agent.memory_manager import MemoryManager
    from gateway.config import GatewayConfig, Platform
    from gateway.platforms.event import MessageEvent
    from gateway.run import GatewayRunner
    from gateway.run_inbound_consumer import run_post_admission_hook
    from gateway.session import SessionSource, build_session_context
    from gateway.session_identity import resolve_identity
    from hermes_cli import plugins
    from hermes_cli.profiles import get_active_profile_name
    from hermes_constants import get_hermes_home
    from tools.calls import _emit_post_tool_call_hook

    from plur1bus_controls.plugin import Plur1busControlsPlugin
    from plur1bus_hermes.provider import Plur1busMemoryProvider

    assert get_hermes_home() == home and get_active_profile_name() == "default"
    path = home / "plugins" / "plur1bus" / "config.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({
        "agentAliases": {"default": "writer"}, "controls": {"allowedUserIds": ["123"]},
        "retrieval": {"mode": "manual"},
        "embedding": {"provider": "omlx", "model": "embed", "dimensions": 4},
        "reranker": {"provider": "disabled"}, "criticalPush": {"enabled": False},
        "obsidianBridge": {"enabled": False}, "schicht15": {"enabled": False},
        "autoRecall": False, "autoCapture": False,
    }), encoding="utf-8")
    manager = plugins.PluginManager(owner_home=home)
    manager._discovered = True  # Do not discover other plugins.
    context = plugins.PluginContext(plugins.PluginManifest(name="plur1bus-controls", key="plur1bus-controls"), manager)
    controls = Plur1busControlsPlugin()
    adapter = TelegramTransport()
    runner = object.__new__(GatewayRunner)
    runner.session_store = None
    runner.config = GatewayConfig()
    runner.adapters = {Platform.TELEGRAM: adapter}
    runner._primary_profile_name = "default"
    runner._resident_agent_for = lambda *_: None
    runner._owning_profile = lambda *_: (True, "default")
    runner._adapter_for_source = lambda _: adapter
    runner._is_user_authorized_for_source = lambda source: source.user_id == "123" and source.chat_id == "123"

    def message(mid, text, *, group=False, raw=None):
        chat = "-456" if group else "123"
        source = SessionSource(platform=Platform.TELEGRAM, chat_type="group" if group else "dm",
                               user_id="123", chat_id=chat, message_id=mid)
        resolve_identity(source, runner=runner, adapter=adapter)
        return MessageEvent(source=source, text=text, message_id=mid, raw_message=SimpleNamespace(
            from_user=SimpleNamespace(id=123, is_bot=False),
            chat=SimpleNamespace(id=int(chat), type="group" if group else "private"),
            message_id=int(mid), text=raw if raw is not None else text))

    async def drain():
        await asyncio.sleep(0)
        while controls._dispatch_tasks:
            await asyncio.gather(*tuple(controls._dispatch_tasks))
            await asyncio.sleep(0)

    async def ingress(event):
        assert await runner._hm_pre_gateway_dispatch_hook(event, event.source) is event
        await drain()

    sdk = SimpleNamespace(InlineKeyboardButton=SimpleNamespace, InlineKeyboardMarkup=lambda rows: rows)
    handlers = SimpleNamespace(CallbackQueryHandler=lambda *args, **kwargs: (args, kwargs))
    with patch.object(plugins, "get_plugin_manager", return_value=manager), \
            patch.dict(sys.modules, {"telegram": sdk, "telegram.ext": handlers}):
        controls.bootstrap(context)
        controls._wire_telegram(SimpleNamespace(bot=adapter, add_handler=lambda _: None), adapter)
        provider = Plur1busMemoryProvider()
        try:
            event = message("88", "Review a memory")
            key = runner._session_key_for_source(event.source)
            await ingress(event)
            assert await run_post_admission_hook(runner, event, event.source, key) == (False, None)
            await drain()
            turn = build_session_context(event.source, runner.config, event=event)
            turn.session_key, turn.session_id = key, "test-session"
            memory = MemoryManager()
            agent = SimpleNamespace(_memory_manager=memory, _session_db=None, _emit_notice=lambda *_: None,
                                    session_id=turn.session_id, session_cwd="")
            for name in _GATEWAY_IDENTITY_PARAMS:
                value = key if name == "gateway_session_key" else getattr(event.source, name, None)
                setattr(agent, "_" + name, value)
            with runner._session_env_scope(turn):
                memory.add_provider(provider)
                assert memory.initialize_for_agent(**_memory_provider_init_kwargs(agent, "telegram"))
                runtime = provider._runtime
                assert runtime.agent_id == "writer" and runtime._verified_owner_dm
                assert "memory_forget" in {schema["name"] for schema in provider.get_tool_schemas()}
                assert runtime.config["embedding"]["dimensions"] == 4
                runtime._embedding.embed = lambda *_args, **_kwargs: [1., 0., 0., 0.]
                store = resolve_invoke_tool_executor(agent, "memory_store")
                params = {"text": "This note belongs to this session.", "sessionKey": "model-supplied"}
                provider.prefetch("", session_id="unrelated-read")
                for _ in range(2):
                    queued = await asyncio.to_thread(store, agent, params, None)
                    assert json.loads(queued)["queued"] and params["text"] not in queued
                await asyncio.to_thread(runtime.flush)
                written = runtime._table(False)[0].search().limit(3).to_list()
                assert len(written) == 1 and written[0]["sessionId"] == turn.session_id
                assert written[0]["content"] == params["text"] and written[0]["id"] not in queued
                assert written[0]["ownerUser"] == written[0]["chatScope"] == event.source.user_id
                print("PASS · Hermes selected the write session. Repeated tool writes stored one private card.")
                uid = runtime._remember("The team meets on Monday.", turn.session_id, "user")
                tool, args = "memory_forget", {"id": uid}
                executor = resolve_invoke_tool_executor(agent, tool)
                raw = await asyncio.to_thread(executor, agent, args, None)
                result = json.loads(raw)
                assert result.get("status") == "pending_review" and not adapter.cards
                await asyncio.to_thread(_emit_post_tool_call_hook, function_name=tool,
                                        function_args=args, result=raw, session_id=turn.session_id,
                                        tool_call_id="test")
                await drain()
                assert len(adapter.cards) == 1 and adapter.cards[0]["chat_id"] == "123"
                assert "Monday" in adapter.cards[0]["text"] and adapter.cards[0]["reply_markup"]

            for case, visible in ((message("89", result["command"]), True),
                                  (message("90", result["command"], group=True), False),
                                  (message("91", result["command"], raw="unrelated message"), False)):
                await ingress(case)
                reply = await runner._hm_run_plugin_handler(controls.handle_command, case, case.source)
                assert ("Monday" in reply) is visible
            assert runtime._table(False)[0].search().where(f"id = '{uid}'").limit(1).to_list()[0]["status"] == "active"
            print("PASS · Hermes admitted a private proposal and delivered one review card. "
                  "Only the original DM command returned its preview. The memory is unchanged.")
        finally:
            controls._review_routes.close()
            provider.shutdown()
            await controls._background.close()


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("Run this check with assertions enabled.")
    root = Path(__file__).resolve().parents[2]
    sys.path[:0] = [str(root / package / "src") for package in ("plur1bus-hermes", "plur1bus-controls")]
    with tempfile.TemporaryDirectory() as temporary:
        base = Path(temporary).resolve()
        profile = base / ".hermes"
        profile.mkdir()
        for name in list(os.environ):
            if name.startswith(("TELEGRAM_", "HERMES_")):
                del os.environ[name]
        os.environ.update(HOME=str(base), USERPROFILE=str(base), HERMES_HOME=str(profile),
                          HERMES_RUNTIME_DIR=str(base / "run"), HERMES_DISABLE_LAZY_INSTALLS="1",
                          HF_HUB_OFFLINE="1")
        asyncio.run(verify(profile))
