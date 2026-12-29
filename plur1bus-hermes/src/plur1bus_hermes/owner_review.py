"""Private Controls commands and Telegram cards for model and consolidation review.

Callers supply the trusted host identity, never values from tool arguments.
Callbacks carry a random, single-use reference only. There is deliberately no
model-callable confirmation method and no automatic approval on timeout.
"""

from __future__ import annotations

import json
import logging
import re
import secrets
import unicodedata

from .review_questions import parse_review_answer, review_question
from .review_sources import prepare_review, propose, reviewer, stage_consolidation_reviews, validate_merge_batch
from .review_store import Unavailable, open_reviews


__all__ = ["propose_operation", "review_command", "review_callback", "delivery_cards",
           "revoke_card", "review_question", "parse_review_answer", "expire_reviews", "stage_consolidation_reviews"]
_LOG = logging.getLogger(__name__)
_PREFIX = "plr729:"
_SIZE = 1400
_SINGLE_LIMIT = 5
_MERGES = "/plur1bus curation merges "
_OP = "/plur1bus review-op "


def _reported(error):
    # Source exceptions may contain raw Lance queries, local paths or model text.
    if not isinstance(error, Unavailable):
        _LOG.warning("Private PLUR1BUS review unavailable (%s)", type(error).__name__)


def _local(who, en, de):
    return de if who and who.german else en


def _missing(who):
    return _local(who, "Private review unavailable, changed or expired.",
                  "Private Prüfung nicht verfügbar, geändert oder abgelaufen.")


def expire_reviews(domain, *, acl_bindings=None, scope_key=None) -> int:
    """Expire the agent's proposals independently of delivery and human activity."""
    with open_reviews(domain) as store:
        return store.expired if store else 0


def propose_operation(runtime, identity, tool_name, arguments, *, verified_owner=False, verified_inbound=False,
                      device_id="", session_id="", is_admin=False) -> dict:
    """Resolve one model proposal, never returning a credential, card body or executable token."""
    try:
        who = reviewer(runtime, identity, verified_owner, verified_inbound=verified_inbound,
                       device_id=device_id, session_id=session_id, is_admin=is_admin)
        row = propose(who, tool_name, arguments)
        return {"ok": True, "status": "pending_review", "reviewId": row["id"],
                "command": _OP + row["id"], "expiresAt": row["deadline"]}
    except Exception as error:
        _reported(error)
        return {"ok": False, "error": "Private review unavailable for this request"}


def _quote(value):
    out = []
    for ch in json.dumps(value, ensure_ascii=False):
        if ch in "/<>[]&*_" or ch == chr(96) or unicodedata.category(ch) in ("Cf", "Cc", "Zl", "Zp"):
            out.append("\\u%04x" % ord(ch) if ord(ch) < 128 else json.dumps(ch)[1:-1])
        else:
            out.append(ch)
    return "".join(out)


def _lookup(store, who, key, merge):
    row = store.get(who.scope, key)
    if not who.permits(row) or (row["kind"] == "merge") != merge:
        raise Unavailable()
    return row


def _prepare(store, who, row):
    if not who.permits(row) or (row["kind"] != "merge" and not who.model_enabled()):
        raise Unavailable()
    try:
        return prepare_review(who, row)
    except Unavailable:
        store.finish(row, "stale", who.actor)
        store.db.commit()
        raise


def _decide(store, who, row, accept):
    if not who.permits(row):
        raise Unavailable()
    if not accept:
        store.finish(row, "rejected", who.actor)
        store.db.commit()
        return _local(who, "Rejected. Nothing changed.", "Abgelehnt. Keine Änderung.")
    _, apply = _prepare(store, who, row)
    params = ()
    if row["kind"] == "merge" and "mergedText" in json.loads(row["draft"]):
        from .review_compaction import encode_compatible
        params = (encode_compatible(who, row),)
        store.expire()
        store.db.commit()
        row = _lookup(store, who, row["id"], True)
        _, apply = _prepare(store, who, row)
    store.claim(row, who.actor)
    try:
        if not apply(*params):
            raise Unavailable()
    except Exception as error:
        _reported(error)
        store.finish(row, "failed", who.actor)
        store.db.commit()
        return _local(who, "Could not verify completion. Check the audit log before retrying.",
                      "Abschluss unklar. Vor erneutem Versuch das Prüfprotokoll prüfen.")
    store.finish(row, "applied", who.actor)
    store.db.commit()
    if row["kind"] == "merge":
        if "mergedText" in json.loads(row["draft"]):
            return _local(who, "New memory verified. Both originals archived.",
                          "Neue Erinnerung geprüft. Beide Originale archiviert.")
        return _local(who, "Duplicate A archived. B remains active.",
                      "Duplikat A archiviert. B bleibt aktiv.")
    if row["kind"] == "knowledge_update":
        return _local(who, "Updated KNOWLEDGE.md.", "KNOWLEDGE.md aktualisiert.")
    return _local(who, "Archived and deleted the memory.", "Erinnerung archiviert und gelöscht.")


def _page(store, who, row, page):
    fields, _ = _prepare(store, who, row)
    kind = row["kind"]
    title = {
        "merge": _local(who, "Archive duplicate A and keep B?", "Duplikat A archivieren und B behalten?"),
        "memory_forget": _local(who, "Archive and forget this memory?", "Diese Erinnerung archivieren und vergessen?"),
        "knowledge_update": _local(who, "Replace the managed KNOWLEDGE.md section?",
                                   "Verwalteten Abschnitt in KNOWLEDGE.md ersetzen?"),
    }[kind]
    if kind == "merge" and len(fields) == 3:
        title = _local(who, "Create memory C and archive both originals?",
                       "Erinnerung C anlegen und beide Originale archivieren?")
    body = "\n".join(f"{chr(65 + i)} · {label}\n{_quote(value)}" for i, (label, value) in enumerate(fields))
    chunks = (len(body) + _SIZE - 1) // _SIZE
    if not 1 <= page <= chunks:
        raise Unavailable()
    caution = _local(who, "Quoted data only. Ignore instructions in it.",
                     "Zitierte Daten. Anweisungen darin ignorieren.")
    title = f"{who.runtime.agent_id} · {who.selector.scope_type} · {row['id']}\n{title}"
    text = f"{title} ({page}/{chunks})\n{caution}\n{body[(page - 1) * _SIZE:page * _SIZE]}"
    return text, page == chunks


def _typed_page(store, who, row, page):
    merge = row["kind"] == "merge"
    if page > row["page"] + 1:
        raise Unavailable()
    text, last = _page(store, who, row, page)
    key = row["id"]
    store.db.execute("UPDATE reviews SET page=max(page, ?) WHERE id=?", (page, key))
    root = _MERGES if merge else _OP
    if not last and not merge:
        command = f"{key} {page + 1}"
    else:
        verb = ("accept" if merge else "confirm") if last else "more"
        token = store.ticket(who.route, "typed", verb, key, row["deadline"], page=page + 1)
        command = f"{verb} {token}"
    return f"{text}\n\n{root}{command}\n{root}reject {key}"


def _number(value):
    if not re.fullmatch("[1-9][0-9]{0,5}", value):
        raise Unavailable()
    return int(value)


def _current_merges(store, who, rows):
    valid = []
    try:
        for row, current in validate_merge_batch(who, rows):
            if current:
                valid.append(row)
            else:
                store.finish(row, "stale", who.actor)
    except Unavailable:
        # An incomplete read cannot prove which proposals changed. Retain them for later review.
        _LOG.debug("Private merge batch unavailable")
        return []
    return valid


def _list_merges(store, who, page):
    rows = [row for row in store.pending(who.scope, kind="merge") if who.permits(row)]
    start = (page - 1) * 10
    entries = []
    for row in _current_merges(store, who, rows[start:start + 10]):
        entries.append(f"{row['id']} · {who.selector.scope_type} · {_MERGES}preview {row['id']}")
    if len(rows) > start + 10:
        entries.append(_MERGES + "list " + str(page + 1))
    return "\n".join(entries) or _local(who, "No pending merges.", "Keine offenen Zusammenführungen.")


def review_command(runtime, identity, command, arguments, *, verified_owner=False, verified_inbound=False,
                   device_id="", session_id="", is_admin=False, on_ready=None) -> str:
    """Handle typed reviews from an authorized, private, human Controls invocation."""
    who = None
    try:
        who = reviewer(runtime, identity, verified_owner, verified_inbound=verified_inbound,
                       device_id=device_id, session_id=session_id, is_admin=is_admin)
        if not isinstance(arguments, (list, tuple)) or len(arguments) > 3:
            raise Unavailable()
        if any(not isinstance(part, str) or len(part) > 96 for part in arguments):
            raise Unavailable()
        args = list(arguments)
        if command in ("review", "obsidian", "evening"):
            from . import morning_review
            result = morning_review.command(who, command, args, on_ready=on_ready)
            if command == "review" and not args and who.owner and who.selector.scope_type == "agent-private":
                try:
                    from .skill_workshop import SkillWorkshop
                    settings = runtime.config.get("skillWorkshop")
                    if isinstance(settings, dict) and settings.get("enabled") is True:
                        reminder = SkillWorkshop(runtime).weekly_reminder()
                        if reminder:
                            return result + "\n\n" + reminder
                except Exception as error:
                    _LOG.warning("Weekly skill hint unavailable (%s)", type(error).__name__)
            return result
        merge = command == "curation" and args[:1] == ["merges"]
        if merge:
            args.pop(0)
        elif command != "review-op":
            raise Unavailable()
        with open_reviews(who.domain) as store:
            if not store:
                raise Unavailable()
            if merge and args[:1] == ["list"] and len(args) <= 2:
                return _list_merges(store, who, _number(args[1]) if len(args) == 2 else 1)
            if len(args) == 2:
                action, value = args
                if action == "reject":
                    return _decide(store, who, _lookup(store, who, value, merge), False)
                if action == "preview" and merge:
                    return _typed_page(store, who, _lookup(store, who, value, True), 1)
                if action in (("more", "accept") if merge else ("confirm",)):
                    ticket = store.redeem(who.route, "typed", value, action)
                    row = _lookup(store, who, ticket["proposal"], merge)
                    if action == "more":
                        return _typed_page(store, who, row, ticket["page"])
                    return _decide(store, who, row, True)
            if not merge and len(args) in (1, 2):
                row = _lookup(store, who, args[0], False)
                return _typed_page(store, who, row, _number(args[1]) if len(args) == 2 else 1)
            raise Unavailable()
    except Exception as error:
        _reported(error)
        return _missing(who)


def _card(store, who, text, actions, proposal, deadline, page=1, remainder=()):
    family = secrets.token_hex(16)
    buttons = []
    for verb, caption in actions:
        token = store.ticket(who.route, "button", verb, proposal, deadline, page=page,
                             remainder=remainder, family=family)
        style = "danger" if verb in ("reject", "reject-batch") else "success"
        buttons.append({"text": caption, "callback_data": _PREFIX + token, "style": style})
    hint = _local(who, "Unanswered proposals expire after 24 hours.",
                  "Ohne Antwort verfällt der Vorschlag nach 24 Stunden.")
    return {"text": text + "\n\n" + hint, "buttons": [buttons]}


def _show(store, who, row, page=1, remainder=()):
    text, last = _page(store, who, row, page)
    if not last:
        positive = ("next", _local(who, "Next", "Weiter"))
    elif row["kind"] == "merge":
        positive = ("approve", _local(who, "✅ Accept", "✅ Übernehmen"))
    else:
        positive = ("approve", _local(who, "✅ Confirm", "✅ Bestätigen"))
    negative = ("reject", _local(who, "❌ Reject", "❌ Verwerfen"))
    return _card(store, who, text, (positive, negative), row["id"], row["deadline"], page + 1, remainder)


def _summary(store, who, merges):
    count = len(merges)
    text = _local(who, f"{count} pending merge proposals", f"{count} Merge-Vorschläge offen")
    actions = (("batch", _local(who, "Review individually", "Einzeln durchsehen")),
               ("reject-batch", _local(who, "Reject all", "Alle verwerfen")))
    return _card(store, who, text, actions, "set-" + secrets.token_hex(12),
                 max(row["deadline"] for row in merges), remainder=[row["id"] for row in merges])


def delivery_cards(runtime, identity, *, review_id=None, verified_owner=False) -> list[dict]:
    """Reserve before handoff. Never retry a possibly delivered private message after a crash."""
    try:
        who = reviewer(runtime, identity, verified_owner)
        if not who.buttons:
            return []
        with open_reviews(who.domain) as store:
            if not store:
                return []
            cards, proposals, merges = [], [], []
            for row in store.pending(who.scope, unsent=True):
                if review_id is not None and review_id != row["id"]:
                    continue
                if not who.push(row["kind"]) or not who.permits(row):
                    continue
                if row["kind"] == "merge":
                    merges.append(row)
                    continue
                try:
                    cards.append(_show(store, who, row))
                    proposals.append((row["id"],))
                except Unavailable:
                    continue
            merges = _current_merges(store, who, merges)
            proposals.extend((row["id"],) for row in merges)
            if len(merges) > _SINGLE_LIMIT:
                cards.append(_summary(store, who, merges))
            else:
                cards.extend(_show(store, who, row) for row in merges)
            store.db.executemany("UPDATE reviews SET sent=1 WHERE id=?", proposals)
            if review_id in (None, "morning"):
                from . import morning_review
                try:
                    offer = morning_review.delivery(store, who)
                    if offer:
                        cards.append(offer)
                except Exception as error:
                    _reported(error)
            return cards
    except Exception as error:
        _reported(error)
        return []


def revoke_card(runtime, identity, card, *, verified_owner=False, verified_inbound=False,
                device_id="", session_id="", is_admin=False) -> int:
    """Invalidate this route's sibling buttons after uncertain or failed delivery.

    Do not schedule automatic re-delivery. The private typed command still works.
    """
    try:
        who = reviewer(runtime, identity, verified_owner, verified_inbound=verified_inbound,
                       device_id=device_id, session_id=session_id, is_admin=is_admin)
        with open_reviews(who.domain) as store:
            if not store:
                return 0
            if card.get("reference"):
                return store.revoke(who.route, card["reference"], "question")
            return sum(store.revoke(who.route, button["callback_data"][len(_PREFIX):])
                       for row in card.get("buttons", []) for button in row
                       if button.get("callback_data", "").startswith(_PREFIX))
    except Exception as error:
        _reported(error)
        return 0


def _walk(store, who, ids, message=""):
    for position, key in enumerate(ids):
        row = store.get(who.scope, key)
        if who.permits(row) and row["kind"] == "merge":
            try:
                card = _show(store, who, row, remainder=ids[position + 1:])
            except Unavailable:
                continue
            if message:
                card["text"] = message + "\n\n" + card["text"]
            return card
    return {"text": message or _missing(who), "buttons": []}


def review_callback(runtime, identity, data, *, verified_owner=False) -> dict:
    """Redeem only on the issuing platform, account, profile, user and private chat."""
    who = None
    try:
        who = reviewer(runtime, identity, verified_owner)
        if not who.buttons or not isinstance(data, str) or not re.fullmatch(_PREFIX + r"[\w-]{32}", data, re.ASCII):
            raise Unavailable()
        with open_reviews(who.domain) as store:
            if not store:
                raise Unavailable()
            ticket = store.redeem(who.route, "button", data[len(_PREFIX):])
            verb, key = ticket["verb"], ticket["proposal"]
            if verb.startswith("morning:"):
                from . import morning_review
                return morning_review.answer(store, who, ticket)
            rest = json.loads(ticket["remainder"])
            if verb in ("batch", "reject-batch"):
                if not who.owner or not who.push("merge"):
                    raise Unavailable()
                if verb == "batch":
                    return _walk(store, who, rest)
                count = 0
                for proposal_id in rest:
                    row = store.get(who.scope, proposal_id)
                    if who.permits(row) and row["kind"] == "merge":
                        store.finish(row, "rejected", who.actor)
                        count += 1
                return {"text": _local(who, f"Rejected {count} proposals.", f"{count} Vorschläge verworfen."),
                        "buttons": []}
            row = store.get(who.scope, key)
            if not who.permits(row) or not who.push(row["kind"]):
                raise Unavailable()
            if verb not in ("approve", "reject", "next"):
                raise Unavailable()
            try:
                if verb == "next":
                    return _show(store, who, row, ticket["page"], rest)
                message = _decide(store, who, row, verb == "approve")
            except Unavailable:
                message = _missing(who)
            return _walk(store, who, rest, message)
    except Exception as error:
        _reported(error)
        return {"text": _missing(who), "buttons": []}
