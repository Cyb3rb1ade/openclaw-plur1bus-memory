"""Bind Telegram approval cards to one live Hermes transport and one private profile."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import weakref
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

from plur1bus_hermes import owner_review
from .request_context import RequestIdentity

_LOG = logging.getLogger(__name__)
_PATTERN = r"^plr729:[A-Za-z0-9_-]{32}\Z"


def _profile(home: Path) -> str:
    return home.name if home.parent.name == "profiles" else "default"


def _binding(adapter, launch: Path):
    """Callbacks run outside the turn, so select the adapter's installation, never the last turn."""
    name = getattr(adapter, "_hermes_profile_name", None) or _profile(launch)
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_-]{0,63}", name):
        raise ValueError("invalid Telegram profile")
    root = launch.parent.parent if launch.parent.name == "profiles" else launch
    return name, root if name == "default" else root / "profiles" / name


def _command_proof(event, who, bot):
    """Bind only literal Telegram slash arguments to this invocation's human sender."""
    raw = getattr(event, "raw_message", None)
    user, chat = getattr(raw, "from_user", None), getattr(raw, "chat", None)
    text = getattr(raw, "text", None)
    if (not isinstance(text, str) or len(text) > 4096 or text != getattr(event, "text", None)
            or getattr(raw, "forward_origin", None) or getattr(raw, "via_bot", None)
            or getattr(raw, "sender_chat", None) or getattr(raw, "message_thread_id", None)
            or getattr(user, "is_bot", True) or str(getattr(user, "id", "")) != who.user_id
            or not getattr(raw, "message_id", None) or str(raw.message_id) != str(event.message_id)
            or str(raw.message_id) != str(getattr(event.source, "message_id", ""))
            or getattr(chat, "type", None) != "private" or str(chat.id) != who.chat_id):
        return None
    parts = text.split()
    if not parts:
        return None
    name, suffix, target = parts[0].partition("@")
    if suffix and (not target or target.lower() != str(getattr(bot, "username", "")).lower()):
        return None
    from plur1bus_hermes.wiki import command_proof
    wiki = command_proof(name + text[len(parts[0]):])
    if wiki:
        return wiki
    if len(text) > 512 or len(parts) < 2 or name.lower() != "/plur1bus":
        return None
    return hashlib.sha256(" ".join([parts[1].lower(), *parts[2:]]).encode()).digest()


def _authorized(adapter, who):
    checker = getattr(adapter, "_is_callback_user_authorized", None)
    return callable(checker) and checker(who.user_id, chat_id=who.chat_id, chat_type="dm") is True


def _markup(card):
    from telegram import InlineKeyboardButton, InlineKeyboardMarkup
    if not card.get("buttons"):
        return None
    styled = hasattr(InlineKeyboardButton, "style")

    def make_button(button):
        if styled:
            return InlineKeyboardButton(**button)
        return InlineKeyboardButton(text=button["text"], callback_data=button["callback_data"])

    return InlineKeyboardMarkup([[make_button(button) for button in row] for row in card["buttons"]])


def _review(runtime, who, action, value):
    from plur1bus_hermes.review_routes import verified_telegram_owner
    verified = verified_telegram_owner(who, Path(runtime.config["hermesHome"]))
    if action == "tap":
        return owner_review.review_callback(runtime, who, value, verified_owner=verified)
    if action == "revoke":
        return owner_review.revoke_card(runtime, who, value, verified_owner=verified)
    return owner_review.delivery_cards(runtime, who, review_id=value, verified_owner=verified)


@dataclass(eq=False)
class _ReviewHandler:
    """One first-match PTB handler per application, with a replaceable profile binding."""

    controls: TelegramReviews
    app: Any
    adapter: Any
    route: tuple[str, Path, Any]

    async def dispatch(self, update, context):
        query = getattr(update, "callback_query", None)
        adapter, route = self.adapter, self.route
        if (query is None or getattr(context, "bot", None) is not route[2]
                or getattr(adapter, "_app", self.app) is not self.app
                or self.controls._review_bots.get(adapter) is not route):
            return
        try:
            await self.controls._review_tap(adapter, route, query)
        except Exception as exc:
            _LOG.warning("Private Telegram review unavailable (%s)", type(exc).__name__)

    def attached(self):
        # When Hermes has removed the old handler during a reload, wire a fresh one.
        table = getattr(self.app, "handlers", None)
        return not isinstance(table, dict) or any(
            getattr(getattr(h, "callback", None), "__self__", None) is self for h in table.get(0, ())
        )


class TelegramReviews:
    """Scoped handler factory and bounded, asynchronous delivery for the Controls plugin."""

    def _register_reviews(self, ctx):
        from plur1bus_hermes.review_routes import ReviewRoutes
        self._review_bots = weakref.WeakKeyDictionary()
        self._review_handlers = weakref.WeakValueDictionary()
        self._review_routes = ReviewRoutes(self._wake_model_review, controls=self)
        hook = getattr(ctx, "register_hook", None)
        if callable(hook):
            hook("post_gateway_admission", self._review_routes.admit)
            hook("post_tool_call", self._review_routes.after_tool)
        unload = getattr(ctx, "on_unload", None)
        if callable(unload):
            unload(self._review_routes.close)
        telegram = getattr(ctx, "register_telegram_handler", None)
        if callable(telegram):
            telegram(self._wire_telegram)

    def _wire_telegram(self, app, adapter):
        # Hermes registers its own catch-all afterwards. Claim only our nonce namespace.
        from telegram.ext import CallbackQueryHandler
        if self._review_routes.closed or getattr(adapter, "_app", app) is not app:
            return
        launch = self._hermes_home()
        if not self.config.get("hermesHome"):
            try:
                from hermes_constants import get_routing_process_hermes_home
            except ImportError:
                _LOG.debug("Using the standalone Telegram profile")
            else:
                launch = Path(get_routing_process_hermes_home())
        profile, home = _binding(adapter, launch)
        route = (profile, home, app.bot)
        handler = self._review_handlers.get(id(app))
        if handler is not None and handler.attached():
            if self._review_bots.get(handler.adapter) is handler.route:
                if (handler.adapter is adapter and handler.route[:2] == (profile, home)
                        and handler.route[2] is app.bot):
                    return
                self._review_bots.pop(handler.adapter)
            handler.adapter, handler.route = adapter, route
        else:
            handler = _ReviewHandler(self, app, adapter, route)
            app.add_handler(CallbackQueryHandler(handler.dispatch, pattern=_PATTERN))
            self._review_handlers[id(app)] = handler
        self._review_bots[adapter] = route

    def _bound_bot(self, adapter, who):
        if (self._review_routes.closed or who is None or who.platform != "telegram" or who.thread_id
                or who.user_id != who.chat_id
                or who.chat_type.lower() not in {"dm", "direct", "private"}
                or not re.fullmatch("[1-9][0-9]{0,19}", who.user_id)):
            return None
        route = self._review_bots.get(adapter)
        if route is None:
            return None
        name, home, bot = route
        if (name != who.profile or bot is not getattr(adapter, "_bot", None)
                or who.account != str(bot.id) or (getattr(adapter, "_hermes_profile_name", None) or name) != name):
            return None
        return bot

    def _current_binding(self, adapter, route, who):
        """A reconnect or profile switch invalidates I/O awaiting the prior binding."""
        return (route is not None and self._review_bots.get(adapter) is route
                and self._bound_bot(adapter, who) is route[2])

    def _observe_review(self, event, gateway, who):
        self._review_proof.set(None)
        source = getattr(event, "source", None)
        if source is None or not hasattr(self, "_review_routes") or not who:
            return None
        if (who.chat_type.lower() not in {"dm", "private", "direct"} or (who.thread_id and who.platform != "slack")
                or getattr(source, "delivered_via_upstream_relay", False)
                or any(getattr(event, field, False) for field in ("is_bot", "is_forwarded", "is_internal"))
                or getattr(getattr(getattr(event, "raw_message", None), "message", None), "forward_origin", None)):
            return None
        try:
            from gateway.session_identity import identity_of
        except ImportError:
            route = None
        else:
            route = identity_of(source)
        home = self._hermes_home()
        profile = _profile(home)
        if route is not None:
            if (Path(route.runtime_home) != home or route.runtime_profile != profile
                    or getattr(route, "transport_inferred", False)):
                return None
        if who.profile and who.profile != profile:
            return None
        if not who.user_id or not who.chat_id:
            return None
        who = replace(who, profile=profile, workspace_id=who.workspace_id or "hermes")
        if who.platform == "telegram":
            if who.user_id != who.chat_id:
                return None
            resolve = getattr(gateway, "_adapter_for_source", None)
            adapter = resolve(source) if callable(resolve) else None
            if adapter is None or (route is not None and route.adapter() is not adapter):
                return None
            if (registered := self._review_bots.get(adapter)) is not None:
                if registered[1] != home or who.account and who.account != str(registered[2].id):
                    return None
                who = replace(who, account=str(registered[2].id))
                if self._bound_bot(adapter, who) is None:
                    return None
                self._review_proof.set(_command_proof(event, who, registered[2]))
        return self._review_routes.observe(event, gateway, who, home=home)

    def _wake_model_review(self, gateway, source, identity, review_id):
        if identity.platform != "telegram" or len(self._dispatch_tasks) >= 32:
            return
        task = asyncio.get_running_loop().create_task(self._dispatch_reviews(gateway, source, identity, review_id))
        self._track_dispatch(task)

    def _morning_pickup(self, gateway, source, runtime):
        """Use the existing opt-in timer only. Never persist or infer a destination."""
        from plur1bus_hermes.morning_store import options
        if not hasattr(self, "_review_routes") or not options(runtime):
            return None
        candidate = self._review_routes.telegram_candidate(gateway, source)
        if not candidate:
            return None
        who = candidate.identity
        binding = self._review_bots.get(candidate.adapter())
        if not binding or not self._current_binding(candidate.adapter(), binding, who):
            return None

        def target(current):
            return (current.agent_id, current.config.get("_hermesProfile"), current.config.get("hermesHome"),
                    current.data_dir, current._writer_route.path, current._domain.workspace_dir)

        installed = target(runtime)

        def permitted(current):
            return (self._review_routes.background_authorized(candidate)
                    and self._current_binding(candidate.adapter(), binding, who)
                    and self._hermes_home() == binding[1] and self._background_enabled(current)
                    and bool(options(current)) and target(current) == installed)

        async def pickup(live_gateway):
            if live_gateway is candidate.gateway() and self._review_routes.background_authorized(candidate):
                await self._dispatch_reviews(live_gateway, candidate.source, who, "morning", guard=permitted)
        return pickup

    async def _dispatch_reviews(self, gateway, source, identity, review_id, *, guard=None):
        if (self._host_platform(source) != "telegram"
                or str(getattr(source, "chat_id", "")) != identity.chat_id
                or str(getattr(source, "user_id", "")) != identity.user_id
                or getattr(source, "thread_id", None)):
            return
        adapter = gateway._adapter_for_source(source)
        bot = self._bound_bot(adapter, identity)
        route = self._review_bots.get(adapter)
        if bot is None or not await self._delivery_io(_authorized, adapter, identity):
            return
        if gateway._adapter_for_source(source) is not adapter or not self._current_binding(adapter, route, identity):
            return
        home = route[1]
        runtime = await self._delivery_io(self._review_runtime, identity, home, dispose=self._shutdown_runtime)
        if runtime is None:
            return
        try:
            who = self._review_scope(runtime, identity)
            if not self._current_binding(adapter, route, who) or guard and not guard(runtime):
                return
            cards = await self._delivery_step(runtime, _review, runtime, who, "send", review_id)
            for n, card in enumerate(cards):
                try:
                    if (gateway._adapter_for_source(source) is not adapter or not self._current_binding(adapter, route, who)
                            or guard and not guard(runtime)):
                        raise ValueError("Telegram route changed")
                    await bot.send_message(chat_id=who.chat_id, text=card["text"], reply_markup=_markup(card),
                                           parse_mode=None, disable_web_page_preview=True, protect_content=True)
                except (Exception, asyncio.CancelledError):
                    for unsent in cards[n:]:
                        await self._delivery_step(runtime, _review, runtime, who, "revoke", unsent)
                    raise
        finally:
            self._shutdown_runtime(runtime)

    def _review_runtime(self, identity, home):
        return self._runtime(identity.profile, identity, True, bound_home=home, review_only=True)

    @staticmethod
    def _review_scope(runtime, identity):
        return replace(identity, scope_type=identity.scope_type or runtime.scope_binding.scope_type)

    async def _review_tap(self, adapter, route, query):
        profile, home, bot = route
        msg = getattr(query, "message", None)
        chat, actor = getattr(msg, "chat", None), getattr(query, "from_user", None)
        sender = getattr(msg, "from_user", None)
        if (not isinstance(query.data, str) or not re.fullmatch(_PATTERN, query.data)
                or getattr(chat, "type", None) != "private" or getattr(actor, "is_bot", True)
                or getattr(sender, "id", None) != bot.id or getattr(msg, "forward_origin", None)
                or getattr(msg, "message_thread_id", None) or getattr(query, "inline_message_id", None)):
            return
        identity = RequestIdentity("telegram", str(actor.id), str(chat.id), "dm", profile, False,
                                   workspace_id="hermes", account=str(bot.id))
        if self._bound_bot(adapter, identity) is not bot or not await self._delivery_io(_authorized, adapter, identity):
            return
        await query.answer()
        if not self._current_binding(adapter, route, identity):
            return
        runtime = await self._delivery_io(self._review_runtime, identity, home, dispose=self._shutdown_runtime)
        if runtime is None:
            return
        try:
            who = self._review_scope(runtime, identity)
            if not self._current_binding(adapter, route, who):
                return
            card = await self._delivery_step(runtime, _review, runtime, who, "tap", query.data)
            try:
                if not self._current_binding(adapter, route, who):
                    raise ValueError("Telegram route changed")
                await query.edit_message_text(text=card["text"], reply_markup=_markup(card),
                                              parse_mode=None, disable_web_page_preview=True)
            except (Exception, asyncio.CancelledError):
                await self._delivery_step(runtime, _review, runtime, who, "revoke", card)
                raise
        finally:
            self._shutdown_runtime(runtime)
