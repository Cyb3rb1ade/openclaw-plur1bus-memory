"""One-question-per-turn reviews on an authenticated, live private messenger route."""

from __future__ import annotations

import re

from .review_sources import reviewer
from .review_store import Unavailable, open_reviews


_ANSWER = re.compile(r"(?:/plur1bus )?(ja|nein|yes|no)(?: ([a-f0-9]{16}))?", re.IGNORECASE | re.ASCII)
_MARKER = re.compile(r"\[PLUR1BUS ([a-f0-9]{16})\]")


def parse_review_answer(text, *, reply_to_id="", reply_to_body="", reply_is_external=False):
    """Parse a whole human reply only. Never choose the newest proposal or page implicitly."""
    if not isinstance(text, str) or len(text) > 80:
        return None
    match = _ANSWER.fullmatch(text.strip())
    if not match:
        return None
    ref = match[2]
    if not ref:
        if (not reply_to_id or reply_is_external is not False or not isinstance(reply_to_body, str)
                or len(reply_to_body) > 8192):
            return None
        markers = _MARKER.findall(reply_to_body)
        if len(markers) != 1:
            return None
        ref = markers[0]
    return match[1].lower() in ("ja", "yes"), ref.lower()


def _question(store, who, row, page, *, handled):
    from .owner_review import _local, _page

    text, last = _page(store, who, row, page)
    ref = store.ticket(who.route, "question", "confirm" if last else "next", row["id"],
                       row["deadline"], page=page + 1)
    yes = _local(who, "Yes", "Ja")
    no = _local(who, "No", "Nein")
    prompt = (_local(who, "Confirm this change?", "Diese Änderung bestätigen?") if last else
              _local(who, "Next page? Yes only shows more.", "Nächste Seite? Ja blättert nur weiter."))
    hint = _local(who, "No rejects this proposal. Quote this message or answer with the reference.",
                  "Nein verwirft diesen Vorschlag. Zitiere die Nachricht oder antworte mit der Referenz.")
    if who.address[0] == "slack":
        hint = _local(who, "No rejects this proposal. Answer with the reference.",
                      "Nein verwirft diesen Vorschlag. Antworte mit der Referenz.")
    return {
        "text": f"{text}\n\n{prompt}\n{hint}\n[PLUR1BUS {ref}]\n{yes} {ref} / {no} {ref}",
        "buttons": [[{"text": yes, "command": "/plur1bus yes " + ref},
                     {"text": no, "command": "/plur1bus no " + ref}]],
        "reference": ref, "handled": handled,
    }


def review_question(runtime, identity, *, text="", reply_to_id="", reply_to_body="",
                    reply_is_external=False, verified_owner=False, verified_inbound=False,
                    review_id=None, device_id="", session_id="", is_admin=False,
                    telegram_available=False) -> dict | None:
    """Dispatch an explicit answer or reserve a single question on the proved route.

    The adapter must verify the private, human, admitted inbound turn before
    calling. A background job, model suggestion or session key is not an
    authenticated contact. Webchat additionally requires device and admin proof.
    """
    from .owner_review import _decide, _missing, _reported

    if not verified_inbound or not identity or str(identity.platform).lower() == "telegram":
        return None
    answer = parse_review_answer(text, reply_to_id=reply_to_id, reply_to_body=reply_to_body,
                                 reply_is_external=reply_is_external)
    if not answer and isinstance(text, str) and _ANSWER.fullmatch(text.strip()):
        return None
    who = None
    try:
        who = reviewer(runtime, identity, verified_owner, verified_inbound=verified_inbound,
                       device_id=device_id, session_id=session_id, is_admin=is_admin)
        with open_reviews(who.domain) as store:
            if not store:
                raise Unavailable()
            if answer:
                yes, ref = answer
                ticket = store.redeem(who.route, "question", ref, reply_to_id=reply_to_id)
                if ticket["verb"].startswith("morning:"):
                    from . import morning_review
                    return {**morning_review.answer(store, who, ticket, yes=yes, reply_to_id=reply_to_id),
                            "handled": True}
                row = store.get(who.scope, ticket["proposal"])
                if not who.permits(row) or not who.delivery_enabled(row["kind"]):
                    raise Unavailable()
                if yes and ticket["verb"] == "next":
                    return _question(store, who, row, ticket["page"], handled=True)
                if ticket["verb"] not in ("confirm", "next"):
                    raise Unavailable()
                return {"text": _decide(store, who, row, yes), "buttons": [], "handled": True}

            # A model proposal is delivered only in its originating private
            # conversation. A merge can wait for the next proven owner turn.
            for row in store.pending(who.scope, unsent=True):
                if review_id is not None:
                    if review_id != row["id"] or row["kind"] == "merge":
                        continue
                elif row["kind"] == "merge" and telegram_available:
                    continue
                if not who.delivery_enabled(row["kind"]) or not who.permits(row):
                    continue
                try:
                    card = _question(store, who, row, 1, handled=False)
                except Unavailable:
                    continue
                store.db.execute("UPDATE reviews SET sent=1 WHERE id=?", (row["id"],))
                return card
            if who.address[0] == "discord" and (review_id == "morning" or (
                    review_id is None and not telegram_available)):
                from . import morning_review
                return morning_review.delivery(store, who)
    except Exception as error:
        _reported(error)
        if who and answer:
            return {"text": _missing(who), "buttons": [], "handled": True}
    return None
