"""Bind Telegram approval cards to one live Hermes transport and one private profile."""

from __future__ import annotations

import asyncio
import hashlib
import logging
import re
import weakref
from dataclasses import replace
from pathlib import Path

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
    if (not isinstance(text, str) or len(text) > 512 or text != getattr(event, "text", None)
            or getattr(raw, "forward_origin", None) or getattr(raw, "via_bot", None)
            or getattr(raw, "sender_chat", None) or getattr(raw, "message_thread_id", None)
            or getattr(user, "is_bot", True) or str(getattr(user, "id", "")) != who.user_id
            or not getattr(raw, "message_id", None) or str(raw.message_id) != str(event.message_id)
            or str(raw.message_id) != str(getattr(event.source, "message_id", ""))
            or getattr(chat, "type", None) != "private" or str(chat.id) != who.chat_id):
        return None
    parts = text.split()
    if len(parts) < 2:
        return None
    name, suffix, target = parts[0].partition("@")
    if name.lower() != "/plur1bus" or suffix and (
            not target or target.lower() != str(getattr(bot, "username", "")).lower()):
        return None
    return hashlib.sha256(" ".join([parts[1].lower(), *parts[2:]]).encode()).digest()


def _authorized(adapter, who):
    checker = getattr(adapter, "_is_callback_user_authorized", None)
    return callable(checker) and checker(who.user_id, chat_id=who.chat_id, chat_type="dm") is True


def _markup(card):
    from telegram import InlineKeyboardButton, InlineKeyboardMarkup
    if not card.get("buttons"):
        return None
    return InlineKeyboardMarkup([[InlineKeyboardButton(**button) for button in row] for row in card["buttons"]])


def _review(runtime, who, action, value):
    from plur1bus_hermes.review_routes import verified_telegram_owner
    verified = verified_telegram_owner(who, Path(runtime.config["hermesHome"]))
    if action == "tap":
        return owner_review.review_callback(runtime, who, value, verified_owner=verified)
    if action == "revoke":
        return owner_review.revoke_card(runtime, who, value, verified_owner=verified)
    return owner_review.delivery_cards(runtime, who, review_id=value, verified_owner=verified)


class TelegramReviews:
    """Scoped handler factory and bounded, asynchronous delivery for the Controls plugin."""

    def _register_reviews(self, ctx):
        from plur1bus_hermes.review_routes import ReviewRoutes
        self._review_bots = weakref.WeakKeyDictionary()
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
        launch = self._hermes_home()
        if not self.config.get("hermesHome"):
            try:
                from hermes_constants import get_routing_process_hermes_home
            except ImportError:
                _LOG.debug("Using the standalone Telegram profile")
            else:
                launch = Path(get_routing_process_hermes_home())
        profile, home = _binding(adapter, launch)
        bot = app.bot

        async def handle(update, context):
            query = getattr(update, "callback_query", None)
            if query is None or getattr(context, "bot", None) is not bot:
                return
            try:
                await self._review_tap(adapter, profile, home, bot, query)
            except Exception as exc:
                _LOG.warning("Private Telegram review unavailable (%s)", type(exc).__name__)

        app.add_handler(CallbackQueryHandler(handle, pattern=_PATTERN))
        self._review_bots[adapter] = (profile, home, bot)

    def _bound_bot(self, adapter, who):
        if (who is None or who.platform != "telegram" or who.thread_id or who.user_id != who.chat_id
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

    async def _dispatch_reviews(self, gateway, source, identity, review_id):
        if (self._host_platform(source) != "telegram"
                or str(getattr(source, "chat_id", "")) != identity.chat_id
                or str(getattr(source, "user_id", "")) != identity.user_id
                or getattr(source, "thread_id", None)):
            return
        adapter = gateway._adapter_for_source(source)
        bot = self._bound_bot(adapter, identity)
        if bot is None or not await self._delivery_io(_authorized, adapter, identity):
            return
        home = self._review_bots[adapter][1]
        runtime = await self._delivery_io(self._review_runtime, identity, home, dispose=self._shutdown_runtime)
        if runtime is None:
            return
        try:
            who = self._review_scope(runtime, identity)
            cards = await self._delivery_step(runtime, _review, runtime, who, "send", review_id)
            for n, card in enumerate(cards):
                try:
                    if (gateway._adapter_for_source(source) is not adapter or self._bound_bot(adapter, who) is not bot):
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

    async def _review_tap(self, adapter, profile, home, bot, query):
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
        runtime = await self._delivery_io(self._review_runtime, identity, home, dispose=self._shutdown_runtime)
        if runtime is None:
            return
        try:
            who = self._review_scope(runtime, identity)
            if self._bound_bot(adapter, who) is not bot:
                return
            card = await self._delivery_step(runtime, _review, runtime, who, "tap", query.data)
            try:
                await query.edit_message_text(text=card["text"], reply_markup=_markup(card),
                                              parse_mode=None, disable_web_page_preview=True)
            except (Exception, asyncio.CancelledError):
                await self._delivery_step(runtime, _review, runtime, who, "revoke", card)
                raise
        finally:
            self._shutdown_runtime(runtime)
