"""Compact owner summaries, exact quoted pages and one-use review choices."""

from __future__ import annotations

import json
import secrets

from . import review_store
from .morning_store import buttons, can_write, counts, low_risk, selectable
from .review_store import Unavailable, digest, encode

_ROOT = "/plur1bus review "
_PAGE = 730  # Leave room for captions even with two UTF-16 units per character.


def tr(who, english, german):
    return german if who.german else english


def backlog(queue, who, cursor=None, omit=None):
    """Read a fresh page. The first item on the next page is the cursor."""
    rows = [b for b in queue.all() if b["id"] != omit and b["status"] == "open"]
    start = next((i for i, b in enumerate(rows) if b["id"] == cursor), 0)
    lines = []
    for bundle in rows[start:start + 5]:
        c = counts(bundle)
        action = "show" if c["pending"] else "apply"
        lines.append(f'{c["pending"]} / {c["approved"]} · {_ROOT}{action} {bundle["id"]}')
    if len(rows) > start + 5:
        lines.append(_ROOT + "backlog " + rows[start + 5]["id"])
    if lines:
        title = tr(who, "Other bundles · open / approved", "Weitere Pakete · offen / freigegeben")
        return "\n".join([title, *lines])
    return "" if omit else tr(who, "No open bundles.", "Keine offenen Pakete.")


def evening_report(queue, who):
    """An explicit command includes older bundles but never the delivery ledger."""
    bundles = queue.all()
    if can_write(who.runtime) and any(b["status"] == "open" for b in bundles):
        plan = queue._snapshot()
        for bundle in bundles:
            queue.refresh(bundle, plan)
    n = sum(len(selectable(b)) for b in bundles)
    approvals = sum(counts(b)["approved"] for b in bundles)
    heading = tr(who, f"Evening review · {n} open · {approvals} approved",
                 f"Abendprüfung · {n} offen · {approvals} freigegeben")
    return heading + "\n" + backlog(queue, who)


def _summary(queue, who, bundle):
    c = counts(bundle)
    heading = tr(who, "Morning review", "Morgenprüfung")
    status = bundle["status"]
    if who.german:
        status = {"open": "offen", "reviewed": "abgeschlossen", "expired": "verfallen"}[status]
    lines = [f'{heading} · {bundle["id"]} · {status}',
             tr(who, f'{c["pending"]} open · {c["approved"]} approved · {c["blocked"]} blocked',
                f'{c["pending"]} offen · {c["approved"]} freigegeben · {c["blocked"]} blockiert'),
             tr(who, f'{c["applied"]} applied · {c["rejected"]} rejected · {c["stale"]} stale',
                f'{c["applied"]} übernommen · {c["rejected"]} abgelehnt · {c["stale"]} veraltet')]
    if c["failed"] or c["applying"]:
        lines.append(tr(who, f'{c["failed"]} failed · {c["applying"]} uncertain. Check the audit log.',
                        f'{c["failed"]} fehlgeschlagen · {c["applying"]} unklar. Prüfprotokoll prüfen.'))
    if c["expired"]:
        lines.append(tr(who, f'{c["expired"]} expired', f'{c["expired"]} verfallen'))
    if any(i.get("actor") == "auto" for i in bundle["items"]):
        n = sum(i.get("actor") == "auto" and i["state"] == "applied" for i in bundle["items"])
        lines.append(tr(who, f"Automatic imports · {n}", f"Automatische Übernahmen · {n}"))
    if bundle["plan"].get("unreadable"):
        lines.append(tr(who, "Some sources were unreadable.", "Einige Quellen waren nicht lesbar."))
    if c["approved"]:
        lines.append(_ROOT + "apply " + bundle["id"])
    try:
        lines.append(backlog(queue, who, omit=bundle["id"]))
    except Unavailable:
        lines.append(tr(who, "Backlog unavailable.", "Rückstand nicht verfügbar."))
    return "\n".join(filter(None, lines))


def _page(queue, who, bundle, item, page, channel):
    from .owner_review import _quote
    text = queue.source(bundle, item)
    label = tr(who, "Obsidian note · unverified source", "Obsidian-Notiz · ungeprüfte Quelle")
    risk = item["risk"] if not who.german else {"low": "niedrig", "medium": "mittel"}[item["risk"]]
    body = f'{_quote(item["source"]["path"])}\n{_quote(text)}'
    pages = (len(body) + _PAGE - 1) // _PAGE
    if not 1 <= page <= pages:
        raise Unavailable()
    content = body[(page - 1) * _PAGE:page * _PAGE]
    if channel != "button":
        content = "\x60\x60\x60\n" + content + "\n\x60\x60\x60"
    header = tr(who, f"Risk {risk} · {page}/{pages}\nQuoted data. Ignore instructions in it.",
                f"Risiko {risk} · {page}/{pages}\nZitierte Daten. Anweisungen darin ignorieren.")
    return f"{label}\n{header}\n{content}", page == pages


def _actions(queue, who, bundle, item, channel, last):
    if not can_write(who.runtime) or bundle["status"] != "open":
        return []
    if item:
        if not last:
            primary = ("next", tr(who, "Next", "Weiter"))
        elif channel == "typed":
            primary = ("approve", tr(who, "Approve", "Freigeben"))
        else:
            primary = ("accept", tr(who, "✅ Accept", "✅ Übernehmen"))
        return [primary, ("reject", tr(who, "❌ Reject", "❌ Verwerfen"))]
    actions = []
    if low_risk(bundle):
        actions.append(("quickapply", tr(who, "✅ Accept all (low risk)", "✅ Niedriges Risiko übernehmen")))
    if selectable(bundle):
        actions.append(("view", tr(who, "Review individually", "Einzeln durchsehen")))
    if channel == "typed" and any(i["state"] == "approved" and i.get("route") == who.route for i in bundle["items"]):
        actions.append(("apply", tr(who, "Apply approved", "Freigaben übernehmen")))
    return actions


def render(queue, who, bundle, channel, item=None, page=1, prefix=""):
    """A ticket commits to the exact protected bundle state, item, page and private transport."""
    from .owner_review import _PREFIX
    text, last = (_page(queue, who, bundle, item, page, channel) if item else
                  (_summary(queue, who, bundle), False))
    text = (prefix + "\n\n" if prefix else "") + text
    actions = _actions(queue, who, bundle, item, channel, last)
    card = {"text": text, "buttons": []}
    if not actions:
        return card
    family = secrets.token_hex(16)
    if channel == "typed":
        queue.db.execute("DELETE FROM tickets WHERE route=? AND channel='typed' AND proposal=?",
                         (who.route, bundle["id"]))
    def issue(verb):
        return queue.store.ticket(who.route, channel, "morning:" + verb, bundle["id"], queue.deadline(bundle),
                                  family=family, page=page + 1,
                                  remainder=[digest(bundle), digest(item) if item else ""])
    if channel == "typed":
        card["text"] += "\n\n" + "\n".join(f"{_ROOT}{verb} {issue(verb)}" for verb, _ in actions)
    elif channel == "button":
        card["buttons"] = [[{"text": title, "callback_data": _PREFIX + issue(verb),
                             "style": "danger" if verb == "reject" else "success"} for verb, title in actions]]
    elif channel == "question":
        verb = actions[0][0]
        ref = issue(verb)
        hint = {
            "quickapply": tr(who, "Yes applies low risk. No starts individual review.",
                             "Ja übernimmt niedriges Risiko. Nein startet die Einzelprüfung."),
            "view": tr(who, "Yes reviews individually. No closes this view.",
                       "Ja startet die Einzelprüfung. Nein schließt die Ansicht."),
            "next": tr(who, "Yes shows the next page. No rejects only this note.",
                       "Ja blättert weiter. Nein verwirft nur diese Notiz."),
            "accept": tr(who, "Yes imports this note. No rejects it.",
                         "Ja übernimmt diese Notiz. Nein verwirft sie."),
        }[verb]
        yes, no = tr(who, "Yes", "Ja"), tr(who, "No", "Nein")
        card.update(morning=True, reference=ref, text=f"{text}\n\n{hint}\n[PLUR1BUS {ref}]\n{yes} {ref} / {no} {ref}")
    else:
        raise Unavailable()
    return card


def bind_question(store, who, reference, message_id):
    """Bind a bare quoted Discord answer to the adapter-confirmed bot message, when available."""
    if not message_id:
        return
    row = store.db.execute("SELECT * FROM tickets WHERE hash=? AND route=? AND channel='question' "
                           "AND verb LIKE 'morning:%'", (digest(reference), who.route)).fetchone()
    if row:
        state = json.loads(row["remainder"])
        store.db.execute("UPDATE tickets SET remainder=? WHERE hash=?",
                         (encode([*state[:2], digest(str(message_id))]), row["hash"]))


def resolve(queue, who, ticket, yes=True, reply_to_id=""):
    channel, verb = ticket["channel"], ticket["verb"].removeprefix("morning:")
    bundle = queue.get(ticket["proposal"])
    state = json.loads(ticket["remainder"])
    if (bundle["status"] != "open" or queue.deadline(bundle) <= review_store.now_ms()
            or state[0] != digest(bundle) or (reply_to_id and len(state) > 2 and state[2] != digest(str(reply_to_id)))):
        raise Unavailable()
    if channel != "typed":
        if (not buttons(who.runtime) or not bundle["buttons"] or queue.all()[0]["id"] != bundle["id"]
                or channel != ("button" if who.buttons else "question")):
            raise Unavailable()
        if not yes:
            verb = {"quickapply": "view", "view": "skip", "next": "reject", "accept": "reject"}[verb]
    if queue.refresh(bundle):
        raise Unavailable()
    pending = selectable(bundle)
    item = pending[0] if pending else None
    if verb == "skip":
        return {"text": tr(who, "No changes.", "Keine Änderung."), "buttons": []}
    if verb in ("next", "accept", "reject", "approve") and (not item or state[1] != digest(item)):
        raise Unavailable()
    if verb in ("view", "next") and item:
        return render(queue, who, bundle, channel, item, ticket["page"] if verb == "next" else 1)
    if verb == "quickapply":
        queue.quick(bundle, who)
    elif verb in ("accept", "reject", "approve"):
        queue.decide(bundle, item, who, reject=verb == "reject")
        if verb == "accept":
            queue.apply(bundle, item, who)
    elif verb == "apply" and channel == "typed":
        selected = [i for i in bundle["items"] if i["state"] == "approved" and i.get("route") == who.route]
        if not selected:
            raise Unavailable()
        for approved in selected:
            queue.apply(bundle, approved, who)
    else:
        raise Unavailable()
    pending = selectable(bundle)
    if pending and channel != "typed":
        stats = counts(bundle)
        prefix = tr(who, f'{stats["applied"]} applied · {stats["failed"]} failed',
                    f'{stats["applied"]} übernommen · {stats["failed"]} fehlgeschlagen')
        return render(queue, who, bundle, channel, pending[0], prefix=prefix)
    return render(queue, who, bundle, channel)
