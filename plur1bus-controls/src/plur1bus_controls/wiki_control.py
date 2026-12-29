"""Human-command proof and live route checks for the private Wiki."""

from __future__ import annotations

import logging

from plur1bus_hermes import review_routes
from plur1bus_hermes.wiki import command_proof, reply, wiki_command
from .request_context import current_identity


def handle_wiki(controls, args):
    """Consume this invocation once. Never infer a profile or an owner from command text."""
    actor, source = controls._review_actor.get(), current_identity()
    proof = controls._review_proof.get()
    controls._review_actor.set(None)
    controls._review_proof.set(None)
    if (not actor or not source or actor.platform not in ("telegram", "slack", "discord")
            or source.chat_type.lower() not in ("private", "dm", "direct")
            or (source.platform, source.user_id, source.chat_id) != (actor.platform, actor.user_id, actor.chat_id)
            or any(getattr(source, field) not in ("", getattr(actor, field))
                   for field in ("profile", "account", "workspace_id", "scope_type"))
            or source.thread_id and source.platform != "slack"):
        return reply("denied")
    if actor.platform == "telegram" and (not proof or proof != command_proof("/wiki " + args)):
        return reply("denied")
    runtime = None
    try:
        runtime = controls._runtime(actor.profile, actor, True, review_only=True)
        if runtime is None:
            return reply("denied")
        identity = controls._review_scope(runtime, actor)
        if actor.platform != "telegram":
            result = controls._review_routes.command(runtime, identity, "wiki", [args])
            return result if result.startswith("{") else reply("denied")
        return wiki_command(runtime, identity, args, controls._confirmations,
                            verified_owner=review_routes.verified_telegram_owner(identity, controls._hermes_home()))
    except Exception as error:
        logging.getLogger(__name__).warning("Private Wiki unavailable (%s)", type(error).__name__)
        return reply("unavailable")
    finally:
        if runtime is not None:
            controls._shutdown_runtime(runtime)
