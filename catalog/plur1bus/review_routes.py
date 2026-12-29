"""Bind memory proposals to an admitted Hermes turn, never a model-supplied destination.

The pre-dispatch hook has live routing objects but runs before gateway authorization.
The admission hook has an authorized snapshot but no adapter. Join the two on the
profile home, native session key and message ID. Only the Controls instance that
owns a route can deliver it. Unloading it revokes outstanding wakeups.
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from contextvars import ContextVar
from copy import copy
from dataclasses import dataclass, field, replace
import hashlib
import json
import logging
import re
import threading
from time import monotonic
from typing import Any
import weakref

from . import credentials

_LOG = logging.getLogger(__name__)
_NUMERIC = re.compile(r"[1-9][0-9]{0,19}")
_TOOLS = {"memory_forget", "knowledge_update"}
_PRIVATE = {"dm", "private", "direct"}
_LIMIT = 128
_LOCK = threading.RLock()
# The general plugin and memory provider are different instances in Hermes.
# Weak entries never own a gateway, profile or plugin beyond its lifecycle.
_ACTIVE = weakref.WeakValueDictionary()
_COMMAND = ContextVar("plur1bus_review_command", default=None)


def verified_telegram_owner(identity, home) -> bool:
    """An explicit positive home channel may identify an owner only in that user's private DM."""
    if not (identity and home and identity.platform == "telegram" and not identity.thread_id
            and identity.chat_type in _PRIVATE and identity.chat_id == identity.user_id
            and isinstance(identity.user_id, str) and _NUMERIC.fullmatch(identity.user_id)):
        return False
    try:
        return credentials.profile_secret("TELEGRAM_HOME_CHANNEL", home) == identity.user_id
    except Exception as exc:
        _LOG.warning("Cannot verify home channel (%s)", type(exc).__name__)
        return False


def _home(path=None):
    from hermes_constants import get_hermes_home, hermes_home_key
    return hermes_home_key(path if path is not None else get_hermes_home())


def _platform(source):
    return getattr(source.platform, "value", source.platform)


def _address(source):
    return tuple(str(source.get(key) or "") for key in (
        "platform", "user_id", "chat_id", "chat_type", "thread_id", "profile", "scope_id", "message_id"
    ))


def _turn():
    """Check the actual turn actor. Hermes clears it when two senders share a turn."""
    from gateway.session_context import bound_session_env as read, bound_session_key, bound_turn_origin
    key = (_home(), bound_session_key(), read("HERMES_SESSION_MESSAGE_ID"))
    with _LOCK:
        route = _ACTIVE.get(key)
    if not route or bound_turn_origin() or not route.live():
        return None
    who = route.identity
    fields = {"PLATFORM": who.platform, "CHAT_ID": who.chat_id, "CHAT_TYPE": who.chat_type,
              "USER_ID": who.user_id, "ACTOR_ID": who.user_id,
              "THREAD_ID": str(getattr(route.source, "thread_id", "") or ""),
              "SCOPE_ID": str(getattr(route.source, "scope_id", "") or "")}
    if (read("HERMES_SESSION_PROFILE") not in ("", who.profile)
            or any(read("HERMES_SESSION_" + k) != v for k, v in fields.items())):
        return None
    return route


@dataclass
class _Route:
    key: tuple[str, str, str]
    identity: Any
    source: Any
    loop: Any
    gateway: Any
    adapter: Any
    owner: Any
    expires: float
    answer: tuple | None = None
    reply_id: str = ""
    admitted_at: float | None = None
    command: bytes | None = None
    text_digest: bytes | None = None
    delivered: bool = False
    delivery: Any = field(default_factory=asyncio.Lock)
    minted: set = field(default_factory=set)

    def live(self):
        return monotonic() < self.expires and self.attached()

    def attached(self):
        from .review_messenger import account_for
        owner = self.owner()
        gateway, adapter = self.gateway(), self.adapter()
        return bool(owner and not owner.closed and not self.loop.is_closed()
                    and gateway and adapter and gateway._adapter_for_source(self.source) is adapter
                    and (str(getattr(getattr(adapter, "_bot", None), "id", "")) == self.identity.account
                         if self.identity.platform == "telegram" else
                         account_for(adapter, self.source, self.identity.platform) == self.identity.account))


def _candidate(event, gateway, identity, home, owner):
    source = event.source
    if not identity or identity.platform not in {"telegram", "discord", "slack"}:
        return None
    if (not home or not identity.profile or not identity.user_id or not identity.chat_id
            or identity.chat_type not in _PRIVATE or (identity.thread_id and identity.platform != "slack")
            or identity.scope_type not in ("", "agent-private", "user", "chat") or _platform(source) != identity.platform
            or any(str(getattr(source, field, None) or "") != getattr(identity, field)
                   for field in ("user_id", "chat_id", "chat_type", "thread_id"))
            or getattr(source, "profile", None) not in (None, "", identity.profile)
            or any(getattr(source, flag, False) for flag in ("is_bot", "shared_session", "profile_route_rejected",
                                                             "detached_route", "delivered_via_upstream_relay"))
            or getattr(event, "internal", False) or getattr(event, "allow_gateway_control", True) is not True
            or getattr(event, "is_forwarded", False) or getattr(getattr(event, "raw_message", None), "forward_origin", None)
            or getattr(event, "user_id", None) not in (None, identity.user_id)):
        return None
    adapter = gateway._adapter_for_source(source)
    if not adapter:
        return None
    stamp = getattr(source, "_identity", None)
    if stamp:
        if (stamp.runtime_profile != identity.profile or _home(stamp.runtime_home) != _home(home)
                or stamp.transport_inferred or stamp.adapter() is not adapter):
            return None
    elif getattr(getattr(gateway, "config", None), "multiplex_profiles", False):
        return None
    message_id = str(getattr(event, "message_id", None) or "")
    session_key = gateway._session_key_for_source(source)
    if (not session_key or not message_id or len(message_id) > 128
            or str(getattr(source, "message_id", None) or "") != message_id):
        return None
    if identity.platform == "telegram":
        if (identity.user_id != identity.chat_id or not _NUMERIC.fullmatch(identity.user_id)
                or not _NUMERIC.fullmatch(identity.account)):
            return None
    else:
        from .review_messenger import messenger_identity
        identity = messenger_identity(event, identity, adapter)
        if identity is None:
            return None
    # Preserve the host's wire-invisible transport identity and weak adapter
    # reference. Never hold on to the MessageEvent, user text or raw SDK object.
    snapshot = copy(source)
    for field_name in ("chat_name", "user_name", "chat_topic"):
        if hasattr(snapshot, field_name):
            setattr(snapshot, field_name, None)
    route = _Route((_home(home), session_key, message_id), identity, snapshot,
                   asyncio.get_running_loop(), weakref.ref(gateway), weakref.ref(adapter),
                   weakref.ref(owner), monotonic() + 120)
    return route if route.live() else None


def _insert(table, route):
    table[route.key] = route
    table.move_to_end(route.key)
    if len(table) > _LIMIT:
        table.popitem(last=False)


class ReviewRoutes:
    """Register one set of bounded private routes for a Controls plugin instance."""

    def __init__(self, wake, *, controls=None):
        self._wake = wake
        self._controls = controls
        self._pending = OrderedDict()
        self._routes = OrderedDict()
        self._tasks = set()
        self.closed = False

    def observe(self, event, gateway, identity, *, home):
        """Candidate only. Do not read the store, grant rights or dispatch here."""
        _COMMAND.set(None)
        if self.closed:
            return
        try:
            route = _candidate(event, gateway, identity, home, self)
            if not route:
                return
            if identity.platform != "telegram":
                from .review_messenger import inbound_answer
                route.answer = inbound_answer(event, route)
                if route.answer:
                    route.text_digest = hashlib.sha256(event.text.encode()).digest()
            if identity.platform == "telegram" or route.command:
                _COMMAND.set(route)
            with _LOCK:
                _insert(self._pending, route)
            return route.identity
        except Exception as exc:
            _LOG.warning("Private review route unavailable (%s)", type(exc).__name__)

    async def admit(self, *, source, session_key, platform, message_id, text="", **kwargs):
        """A post-admission snapshot is necessary even if a candidate matched."""
        key = (_home(), session_key, str(message_id or ""))
        with _LOCK:
            route = self._pending.pop(key, None)
        if (not route or platform != route.identity.platform or not isinstance(source, dict)
                or source.get("shared_session") or _address(source) != _address(route.source.to_dict())
                or route.loop is not asyncio.get_running_loop() or not route.live()):
            return None
        with _LOCK:
            if self.closed:
                return None
            route.admitted_at = monotonic()
            route.expires = route.admitted_at + 600
            _insert(self._routes, route)
            _ACTIVE[key] = route
        if route.identity.platform == "telegram":
            self._wake(route.gateway(), route.source, route.identity, None)
        elif self._controls:
            from .review_messenger import on_admitted
            return on_admitted(self, route, text)
        return None

    def after_tool(self, *, tool_name, result, status="ok", **kwargs):
        """May run on a worker. Only awaken a pending review minted by this call's route."""
        if self.closed or tool_name not in _TOOLS or status not in ("ok", "success"):
            return
        try:
            if not isinstance(result, str) or len(result) > 2048:
                return
            data = json.loads(result)
            if not isinstance(data, dict) or data.get("ok") is not True or data.get("status") != "pending_review":
                return
            route = _turn()
            if not route or route.owner() is not self:
                return
            token = (tool_name, data.get("reviewId"))
            with _LOCK:
                if token not in route.minted:
                    return
                route.minted.remove(token)
            route.loop.call_soon_threadsafe(self._dispatch, route, token[1])
        except Exception as exc:
            _LOG.warning("Review wakeup unavailable (%s)", type(exc).__name__)

    def _dispatch(self, route, review_id):
        if not route.live() or self._routes.get(route.key) is not route:
            return
        if route.identity.platform == "telegram":
            self._wake(route.gateway(), route.source, route.identity, review_id)
        elif self._controls:
            from .review_messenger import schedule_question
            schedule_question(self, route, review_id)

    def telegram_candidate(self, gateway, source):
        """Pair the existing opt-in delivery timer with this exact ingress, never an older turn."""
        route = _COMMAND.get()
        if (route and route.owner() is self and route.identity.platform == "telegram"
                and route.gateway() is gateway and str(getattr(source, "message_id", "")) == route.key[2]
                and route.live()):
            return route

    def background_authorized(self, route):
        """An admitted destination may receive notices within the timer's original 24-hour lease.

        This separate capability never extends the 10-minute model or command context.
        """
        with _LOCK:
            return bool(route.admitted_at is not None and self._routes.get(route.key) is route
                        and monotonic() - route.admitted_at < 86_400 and route.attached())

    def morning_ready(self, runtime, identity, route=None):
        """Hand off the new offer only on the authenticated command's own live adapter."""
        if route is None:
            route = _COMMAND.get()
            _COMMAND.set(None)
        if (not route or route.owner() is not self or not route.live() or not self._controls
                or self._controls._review_scope(runtime, route.identity) != identity):
            return

        def send():
            if not route.live() or self.closed:
                return
            if route.identity.platform == "telegram":
                self._wake(route.gateway(), route.source, route.identity, "morning")
            elif route.identity.platform == "discord":
                from .review_messenger import schedule_question
                schedule_question(self, route, "morning")
        route.loop.call_soon_threadsafe(send)

    def command(self, runtime, identity, command, arguments):
        from .review_messenger import answer_command
        route = _COMMAND.get()
        _COMMAND.set(None)
        return answer_command(self, route, runtime, identity, command, arguments)

    def has_telegram_owner(self, home, config):
        """Only a live, private, explicitly bound owner bot can supersede messenger fallback."""
        with _LOCK:
            routes = tuple(self._routes.values())
        if not self._controls:
            return False
        controls, security = config.get("controls", {}), config.get("security", {})
        if not isinstance(controls, dict) or not isinstance(security, dict):
            return False
        permissions = []
        for policy, fallback in ((controls, config), (security, {})):
            users = policy.get("allowedUserIds") or fallback.get("allowedUserIds", [])
            chats = policy.get("allowedChatIds") or fallback.get("allowedChatIds", [])
            if not isinstance(users, list) or not isinstance(chats, list):
                return False
            permissions.append((set(map(str, users)), set(map(str, chats))))
        checked = set()
        for candidate in reversed(routes):
            who = candidate.identity
            if (candidate.key[0] != home or who.platform != "telegram" or not candidate.live()
                    or not self._controls._bound_bot(candidate.adapter(), who)):
                continue
            actor = (who.user_id, who.account)
            if actor in checked:
                continue
            checked.add(actor)
            if any((users or chats) and (who.user_id not in users or (chats and who.chat_id not in chats))
                   for users, chats in permissions):
                continue
            check = getattr(candidate.adapter(), "_is_callback_user_authorized", None)
            if (callable(check) and check(who.user_id, chat_id=who.chat_id, chat_type="dm") is True
                    and (permissions[0][0] == {who.user_id} or verified_telegram_owner(who, home))):
                return True
        return False

    def close(self):
        """Revoke candidates and pending deliveries when the plugin unloads."""
        with _LOCK:
            self.closed = True
            for key, route in self._routes.items():
                if _ACTIVE.get(key) is route:
                    _ACTIVE.pop(key, None)
            self._pending.clear()
            self._routes.clear()
        for task in tuple(self._tasks):
            task.get_loop().call_soon_threadsafe(task.cancel)


@dataclass(frozen=True)
class ReviewBinding:
    address: tuple[str, str]
    identity: Any
    owner: bool
    model_enabled: bool


def current_owner(bound) -> bool:
    """A gateway can reuse its provider across turns, including a mixed-actor turn."""
    if not bound or not bound.owner:
        return False
    try:
        route = _turn()
        return bool(route and route.key[:2] == bound.address and route.identity == bound.identity)
    except Exception as exc:
        _LOG.debug("Current owner cannot be verified (%s)", type(exc).__name__)
        return False


def bind_runtime(runtime, params):
    """Bind a new or reused provider only to its own trusted, primary direct-message turn."""
    runtime._verified_owner_dm = False
    if (params.get("platform") not in {"telegram", "discord", "slack"} or not params.get("gateway_session_key")
            or params.get("parent_session_id")
            or params.get("agent_context", "primary") != "primary"):
        return None
    try:
        route = _turn()
        if (not route or route.key[:2] != (_home(params["hermes_home"]), params["gateway_session_key"])
                or route.identity.profile != params.get("agent_identity")
                or str(params.get("thread_id") or "") != str(getattr(route.source, "thread_id", None) or "")
                or any(str(params.get(key) or "") != getattr(route.identity, key)
                       for key in ("user_id", "chat_id", "chat_type", "platform"))):
            return None
        actor = _reviewer(runtime, route)
        runtime._verified_owner_dm = actor.owner
        return ReviewBinding(route.key[:2], route.identity, actor.owner, actor.model_enabled())
    except Exception as exc:
        _LOG.debug("No trusted owner context (%s)", type(exc).__name__)
        return None


def _reviewer(runtime, route):
    from .review_sources import reviewer
    who = _scope(runtime, route.identity)
    if who.platform == "telegram":
        return reviewer(runtime, who, verified_owner=verified_telegram_owner(who, route.key[0]))
    return reviewer(runtime, who, verified_inbound=True)


def _scope(runtime, identity):
    return replace(identity, scope_type=runtime.scope_binding.scope_type) if runtime.scope_binding.scope_type != "agent-private" and not identity.scope_type else identity


def request_review(runtime, bound, tool_name, arguments, caller):
    """Validate the current human actor again, then stage only. No tool applies an operation."""
    denied = {"ok": False, "error": "Private review unavailable for this request"}
    if not runtime or not bound or not bound.model_enabled:
        return denied
    try:
        address, identity = bound.address, bound.identity
        route = _turn()
        if (not route or route.key[:2] != address or route.identity != identity
                or caller.get("caller_gsk") != address[1] or not caller.get("hermes_home")
                or _home(caller["hermes_home"]) != address[0] or caller.get("agent_identity") != identity.profile):
            return denied
        actor = _reviewer(runtime, route)
        if not actor.model_enabled() or (tool_name == "knowledge_update" and not actor.owner):
            return denied
        from .owner_review import propose_operation
        proof = {"verified_owner": actor.owner} if identity.platform == "telegram" else {"verified_inbound": True}
        result = propose_operation(runtime, _scope(runtime, identity), tool_name, arguments, **proof)
        if result.get("ok") is True and len(route.minted) < 32:
            with _LOCK:
                route.minted.add((tool_name, result["reviewId"]))
        return result
    except Exception as exc:
        _LOG.warning("Private review unavailable (%s)", type(exc).__name__)
        return denied
