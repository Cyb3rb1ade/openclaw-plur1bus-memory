"""Verified Slack and Discord DM questions. No inferred bot, user, chat or device."""
from __future__ import annotations

import asyncio
from dataclasses import replace
import hashlib
import logging
from pathlib import Path
import re

from . import owner_review

_LOG = logging.getLogger(__name__)
_DENIED = "PLUR1BUS: private review unavailable."


def account_for(adapter, source, platform):
    """Tenant and bot IDs come from the connected adapter, never a display name."""
    if platform == "discord":
        uid = str(getattr(getattr(getattr(adapter, "_client", None), "user", None), "id", ""))
        return uid if re.fullmatch(r"[1-9][0-9]{0,19}", uid) else ""
    if platform == "slack":
        team = getattr(source, "scope_id", "") or ""
        uid = getattr(adapter, "_team_bot_user_ids", {}).get(team, "")
        if re.fullmatch("T[A-Z0-9]+", team) and re.fullmatch("[UW][A-Z0-9]+", uid):
            return f"{team}:{uid}"
    return ""


def messenger_identity(event, identity, adapter):
    """Require the admitted sender to match the original, direct native message."""
    source, raw = event.source, getattr(event, "raw_message", None)
    account = account_for(adapter, source, identity.platform)
    if not account or identity.account not in ("", account):
        return None
    if identity.platform == "discord":
        channel, author = getattr(raw, "channel", None), getattr(raw, "author", None)
        if (getattr(raw, "guild", None) or getattr(raw, "webhook_id", None) or getattr(author, "bot", True)
                or getattr(raw, "message_snapshots", None) or getattr(raw, "application_id", None)
                or str(getattr(author, "id", "")) != identity.user_id
                or str(getattr(getattr(channel, "recipient", None), "id", "")) != identity.user_id
                or str(getattr(channel, "id", "")) != identity.chat_id
                or str(getattr(raw, "id", "")) != str(event.message_id)):
            return None
    elif (not isinstance(raw, dict) or raw.get("channel_type") != "im" or raw.get("user") != identity.user_id
          or raw.get("channel") != identity.chat_id or raw.get("ts") != str(event.message_id)
          or raw.get("team", source.scope_id) != source.scope_id or raw.get("subtype")
          or raw.get("bot_id") or raw.get("attachments") or raw.get("thread_ts") not in (None, "", raw["ts"])
          or identity.thread_id not in ("", raw["ts"])):
        return None
    # Hermes gives a top-level Slack DM its own session by default, using
    # thread_id = ts. Keep that key on the native source and bound turn.
    # Only the review ledger identifies these flat messages as the same DM.
    return replace(identity, account=account, thread_id="")


def _original(event):
    raw = event.raw_message
    return raw.get("text") if isinstance(raw, dict) else getattr(raw, "content", None)


def command_key(text):
    """Keep a fingerprint of a human slash command, never its arguments."""
    from .wiki import command_proof
    if proof := command_proof(text):
        return proof
    if isinstance(text, str) and len(text) <= 512 and text.startswith("/plur1bus "):
        return hashlib.sha256(" ".join(text.split()).encode()).digest()
    return None


def inbound_answer(event, route):
    """A quoted yes/no must refer to this exact bot's own message in this DM."""
    raw = _original(event)
    if not isinstance(raw, str) or raw != getattr(event, "text", None):
        return None
    route.command = command_key(raw)
    direct = owner_review.parse_review_answer(raw)
    if direct or route.identity.platform != "discord":
        return direct
    ref = getattr(event.raw_message, "reference", None)
    reply = getattr(ref, "resolved", None)
    if (not reply or str(getattr(reply, "id", "")) != str(getattr(ref, "message_id", None))
            or str(reply.id) != str(getattr(event, "reply_to_message_id", None))
            or str(getattr(getattr(reply, "author", None), "id", "")) != route.identity.account
            or str(getattr(getattr(reply, "channel", None), "id", "")) != route.identity.chat_id):
        return None
    route.reply_id = str(reply.id)
    return owner_review.parse_review_answer(raw, reply_to_id=route.reply_id, reply_to_body=reply.content)


def _read(bridge, route, text, review_id):
    """Run authorization, disk I/O and finalization in the bounded Controls pool."""
    if not route.live():
        return None
    controls, identity = bridge._controls, route.identity
    runtime = controls._review_runtime(identity, Path(route.key[0]))
    if runtime is None:
        return None
    card = None
    try:
        if not route.live():
            return None
        who = controls._review_scope(runtime, identity)
        card = owner_review.review_question(runtime, who, text=text, verified_inbound=True, review_id=review_id,
                                            reply_to_id=route.reply_id,
                                            telegram_available=bridge.has_telegram_owner(route.key[0], runtime.config))
        return (runtime, who, card) if card else None
    finally:
        if not card:
            controls._shutdown_runtime(runtime)


def _finish(controls, result, confirmed, message_id=""):
    runtime, who, card = result
    try:
        if not confirmed and card.get("reference"):
            owner_review.revoke_card(runtime, who, card, verified_inbound=True)
        elif card.get("morning") and message_id:
            from .morning_cards import bind_question
            from .review_sources import reviewer
            from .review_store import open_reviews
            try:
                actor = reviewer(runtime, who, verified_inbound=True)
                with open_reviews(runtime._domain) as store:
                    if store:
                        bind_question(store, actor, card["reference"], message_id)
            except Exception as exc:
                _LOG.warning("Private morning receipt failed (%s)", type(exc).__name__)
                owner_review.revoke_card(runtime, who, card, verified_inbound=True)
    finally:
        controls._shutdown_runtime(runtime)


async def _deliver(bridge, route, *, text="", review_id=None):
    pending, confirmed, message_id = None, False, ""
    try:
        async with route.delivery:
            if not route.live() or route.delivered:
                return
            # A cancelled hook cannot abandon a reservation that may already
            # have reached durable storage. Drain its worker off the message loop.
            reservation = route.loop.create_task(bridge._controls._delivery_io(_read, bridge, route, text, review_id))
            try:
                pending = await asyncio.shield(reservation)
            except asyncio.CancelledError:
                pending = await asyncio.shield(reservation)
                raise
            if not pending or not pending[2].get("text") or not route.live():
                return
            card = pending[2]
            route.delivered = True
            metadata = None
            if route.identity.platform == "slack":
                metadata = {"scope_id": route.source.scope_id, "slack_team_id": route.source.scope_id,
                            "user_id": route.identity.user_id}
            result = await route.adapter().send(route.identity.chat_id, card["text"], metadata=metadata)
            confirmed = getattr(result, "success", False) is True
            message_id = getattr(result, "message_id", "")
            if not confirmed:
                _LOG.warning("Private review delivery was not confirmed")
    except Exception as exc:
        _LOG.warning("Private review delivery unavailable (%s)", type(exc).__name__)
    finally:
        if pending:
            await bridge._controls._delivery_io(_finish, bridge._controls, pending, confirmed, message_id)


def schedule_question(bridge, route, review_id=None, *, text=""):
    """Never make the running message wait for an index writer, SDK or cleanup."""
    if bridge.closed or len(bridge._tasks) >= 32:
        return False
    task = route.loop.create_task(_deliver(bridge, route, text=text, review_id=review_id))
    bridge._tasks.add(task)
    task.add_done_callback(bridge._tasks.discard)
    return True


def on_admitted(bridge, route, text):
    if route.answer:
        yes, reference = route.answer
        answer = ("yes " if yes else "no ") + reference
        # A rewritten model prompt, old message, or unrelated yes never confirms anything.
        if not isinstance(text, str) or hashlib.sha256(text.encode()).digest() != route.text_digest:
            return None
        queued = schedule_question(bridge, route, text=answer)
        return {"action": "handled"} if queued else {"action": "handled", "reply": _DENIED}
    if not (isinstance(text, str) and re.fullmatch(r"(?:/plur1bus )?(yes|no|ja|nein)", text.strip(), re.I)):
        schedule_question(bridge, route)
    return None


def answer_command(bridge, route, runtime, identity, command, arguments):
    """A slash command is dispatched by Hermes only after authorization."""
    if (not route or route.owner() is not bridge or not route.live() or not route.command
            or bridge._controls._review_scope(runtime, route.identity) != identity
            or Path(runtime.config["hermesHome"]).resolve() != Path(route.key[0])
            or not isinstance(arguments, list) or any(not isinstance(v, str) for v in arguments)):
        return _DENIED
    text = " ".join(["/plur1bus", command, *arguments])
    if route.command != command_key(text):
        return _DENIED
    if command == "wiki" and len(arguments) == 1:
        from .wiki import wiki_command
        return wiki_command(runtime, identity, arguments[0], bridge._controls._confirmations, verified_inbound=True)
    if command in {"yes", "no", "ja", "nein"} and route.answer:
        yes, reference = route.answer
        reply = owner_review.review_question(runtime, identity, text=("yes " if yes else "no ") + reference,
                                             verified_inbound=True, reply_to_id=route.reply_id)
        return reply["text"] if reply and reply.get("handled") else _DENIED
    if command in {"review-op", "curation", "obsidian", "review", "evening"}:
        return owner_review.review_command(runtime, identity, command, arguments, verified_inbound=True,
                                           on_ready=lambda: bridge.morning_ready(runtime, identity, route))
    return _DENIED
