"""Canonical, private and revision-bound PLUR1BUS memory command handling."""
from __future__ import annotations

import logging
import shlex

from plur1bus_hermes.reviewed_edits import TRUST_STATES, apply_reviewed, legal_change, reviewed_card, revision

from plur1bus_hermes.valid_time import within_edit_lifetime

from .command_parse import edit_reference, parse_correction

LOG = logging.getLogger(__name__)
DENIED = {"status": "denied", "reason": "review-expired-or-changed"}
_USAGE = {
    "correct": "correct UUID TEXT | correct OLD -> NEW | correct trust STATUS UUID",
    "forget": "forget UUID | forget QUERY",
}


def _parts(command, args):
    if command == "forget":
        return edit_reference(" ".join(args)), None, None
    if args and args[0].lower() == "trust":
        if len(args) < 3:
            raise ValueError("missing status or query")
        return edit_reference(" ".join(args[2:])), args[1].lower(), None
    pair = parse_correction(args)
    if not pair:
        raise ValueError("invalid or ambiguous correction")
    return edit_reference(pair[0]), None, pair[1]


def handle_edit(runtime, book, actor, command, arguments, nonce):
    """Current route and destructive authorization have already been verified by Controls."""
    if not arguments or sum(map(len, arguments)) > 32768 or any("\0" in word for word in arguments):
        return {"status": "invalid", "usage": "/plur1bus " + _USAGE[command]}
    if arguments[0].lower() == "confirm":
        if nonce or len(arguments) != 2:
            return DENIED
        nonce = arguments[1]
        saved = book.pending(nonce, command, actor)
        if not saved:
            return DENIED
        arguments = list(saved)
    try:
        query, trust, replacement = _parts(command, arguments)
    except ValueError:
        return {"status": "invalid", "usage": "/plur1bus " + _USAGE[command]}
    if trust is not None and trust not in TRUST_STATES:
        return {"status": "denied", "reason": "invalid-trust-status", "states": sorted(TRUST_STATES)}
    try:
        card_id = runtime.resolve_memory_id(query)
        card = reviewed_card(runtime, card_id) if card_id else None
        if not card or command == "correct" and not within_edit_lifetime(card):
            return {"status": "denied", "reason": "no-unique-active-target"}
        if trust is not None and not legal_change(card.get("epistemicStatus"), trust):
            return {"status": "denied", "reason": "invalid-transition"}
        approved = revision(runtime, card)
        # A short confirmation never re-runs a semantic query. Bind the resolved ID
        # and full replacement, including whitespace, to the reviewed row.
        replay = (("trust", trust, card_id) if trust is not None else
                  (card_id, "->", replacement) if replacement is not None else (card_id,))
        proof = [approved, *replay]
        if nonce is not None:
            if not book.consume(nonce, command, proof, actor):
                return DENIED
        elif actor is not None or trust is not None:
            nonce = book.issue(command, proof, actor, replay=replay)
            confirm = [command, "confirm", nonce]
            if actor is None:
                confirm.extend(["--agent", runtime.agent_id])
            response = {"status": "confirmation_required", "id": card_id, "nonce": nonce,
                        "confirmWith": "/plur1bus " + shlex.join(confirm), "expiresInSeconds": book.ttl_seconds}
            if trust is not None:
                response.update(trustStatus=trust, previousStatus=card.get("epistemicStatus") or "untrusted")
            if replacement is not None:
                response["replacement"] = replacement
            return response
        who = "operator" if actor is None else "human"
        outcome = apply_reviewed(runtime, card_id, approved, actor=who, trust=trust, replacement=replacement)
        if trust is not None:
            return {"updated": outcome, "id": card_id, "trustStatus": trust}
        if command == "forget":
            return {"archived": outcome, "id": card_id}
        return {"corrected": outcome, "archivedId": card_id}
    except Exception as error:
        LOG.warning("PLUR1BUS reviewed edit failed (%s)", type(error).__name__)
        return {"status": "error", "reason": "edit-unconfirmed"}
