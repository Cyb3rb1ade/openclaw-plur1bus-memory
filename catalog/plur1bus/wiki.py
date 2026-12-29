"""Private owner Wiki over the canonical writer, with explicit version-bound deletes."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import unicodedata

from .card_ownership import validate_card
from .critical import classify_critical, is_withheld_from_recall
from .critical_review import is_suppressed_type
from .evidence_scope import consistent_owner
from .generation import current_memory_writer
from .memory_kind import memory_card, memory_clause, wiki_entry
from .namespaces import scope_where_clause
from .review_sources import _address, reviewer
from .review_store import Unavailable, digest, now_ms
from .valid_time import is_entry_live
from .validation import safe_memory_id
from .writer_lock import writer_lock


_LOG = logging.getLogger(__name__)
_PAGE = 100
_MESSAGES = {
    "invalid": ("Use /wiki TERM, /wiki add TERM: TEXT or /wiki delete TERM.",
                "Nutze /wiki BEGRIFF, /wiki add BEGRIFF: TEXT oder /wiki delete BEGRIFF."),
    "denied": ("Private owner access required.", "Nur im bestätigten privaten Besitzerchat verfügbar."),
    "blocked": ("The entry could not be stored.", "Der Eintrag wurde nicht gespeichert."),
    "duplicate": ("This entry already exists.", "Dieser Eintrag ist schon vorhanden."),
    "added": ("Wiki entry saved.", "Wiki-Eintrag gespeichert."),
    "found": ("Matching entries", "Passende Einträge"),
    "not-found": ("No matching entry.", "Kein passender Eintrag."),
    "deleted": ("Wiki entry deleted.", "Wiki-Eintrag gelöscht."),
    "ambiguous": ("Several matching entries. Choose /wiki delete id:UUID.",
                  "Mehrere passende Einträge. Wähle /wiki delete id:UUID."),
    "similar": ("Only similar entries. Choose /wiki delete id:UUID.",
                "Nur ähnliche Einträge. Wähle /wiki delete id:UUID."),
    "confirmation_required": ("Confirm this deletion.", "Bitte bestätige diese Löschung."),
    "unavailable": ("Wiki unavailable. Please try again later.", "Wiki derzeit nicht verfügbar. Bitte später erneut versuchen."),
}


def command_proof(text):
    """Preserve meaningful whitespace, punctuation and spelling in the human command."""
    if not isinstance(text, str) or len(text) > 4096:
        return None
    match = re.fullmatch(r"(?is)/(?:plur1bus\s+)?wiki(?:\s+(.*))?", text)
    if not match:
        return None
    return hashlib.sha256(("wiki\0" + (match[1] or "").strip()).encode()).digest()


def _parse(args):
    if (not isinstance(args, str) or not args.strip() or len(args) > 4096
            or re.search(r"[\x00-\x08\x0b-\x1f\x7f]|(?:^|\s)--agent(?:\s|=|$)", args, re.I)):
        raise ValueError("invalid Wiki input")
    parts = args.strip().split(None, 1)
    op, rest = parts[0].casefold(), parts[1] if len(parts) == 2 else ""
    nonce = None
    if op in ("delete", "löschen", "loeschen"):
        if match := re.fullmatch(r"(.+?)\s+--confirm\s+([a-zA-Z0-9_-]{24})", rest, re.S):
            rest, nonce = match.groups()
        if not rest or "--confirm" in rest:
            raise ValueError("invalid Wiki deletion")
        if rest[:3].casefold() == "id:":
            key = rest[3:].strip().lower()
            if safe_memory_id(key) != key:
                raise ValueError("invalid Wiki reference")
            return "id", key, nonce
        if nonce:
            raise ValueError("confirmations require the reviewed ID")
        return "delete", rest, None
    if op == "add":
        name, _, body = rest.partition(":")
        if not name.strip() or not body.strip() or len(name) > 256 or "\n" in name:
            raise ValueError("invalid Wiki entry")
        return "add", name.strip() + ": " + body.strip(), None
    return "search", args.strip(), None


def _fold(value):
    return " ".join(unicodedata.normalize("NFKC", value).casefold().split())


def _words(value):
    return set(re.findall(r"[^\W_]+", _fold(value)))


def _named(row, query):
    text = row["content"]
    return _fold(query) in (_fold(text.partition(":")[0]), _fold(text))


def _pages(table, actor, *, identifier=None, ordinary_vector=None, include_vector=False):
    """Scan every name before picking a delete target. Never interpolate a term into SQL."""
    if table is None:
        return
    where = scope_where_clause(actor.runtime.scope_binding, include_legacy_private=False)
    fields = set(table.schema.names)
    if identifier:
        where += f" AND id = '{safe_memory_id(identifier)}'"
        rows = table.search().where(where).limit(2).to_list()
        if len(rows) > 1:
            raise Unavailable()
        yield rows
        return
    where += " AND status = 'active'"
    if ordinary_vector is not None:
        yield (table.search(ordinary_vector).distance_type("cosine")
               .where(where + memory_clause(fields)).limit(_PAGE).to_list())
        return
    wiki = " OR ".join(f"{key} = 'wiki'" for key in ("memoryKind", "sourceRole") if key in fields)
    if not wiki:
        return
    where += f" AND ({wiki})"
    offset = 0
    columns = sorted(fields if include_vector else fields - {"vector"})
    while True:
        rows = table.search().where(where).select(columns).offset(offset).limit(_PAGE).to_list()
        if rows:
            yield rows
        if len(rows) < _PAGE:
            return
        offset += len(rows)


def _readable(row, now):
    """Wiki is human-only. Keep the critical, dispute, hidden and expiry gates."""
    return (not is_withheld_from_recall(row) and is_entry_live(row, now)
            and not row.get("hidden") and row.get("status", "active") == "active"
            and str(row.get("epistemicStatus") or "").strip().lower() not in ("disputed", "conflict"))


def _visible(actor, rows, disputed, *, ordinary=False, deleted=False):
    """Check card and metadata ownership and lifecycle before returning any ID or text."""
    hidden = (actor.runtime.config.get("criticalPush") or {}).get("hideTypes")
    now = now_ms()
    selected = {}
    owner = actor.selector.acl_bindings
    for row in rows:
        if (not actor.runtime._card_matches_scope(row) or not consistent_owner(row, owner)
                or row.get("id") in disputed or row.get("hardDeleted") or row.get("hidden")
                or row.get("memoryKind") not in (None, "", "memory", "wiki")
                or (not memory_card(row) if ordinary else not wiki_entry(row))):
            continue
        if not (deleted and row.get("status") == "deleted") and not _readable(row, now):
            continue
        text = row.get("content")
        if (not isinstance(text, str) or not text.strip() or len(text) > 100_000
                or is_suppressed_type(row.get("type"), hidden) or classify_critical(text, {})["suppressContent"]):
            continue
        key = safe_memory_id(row["id"])
        if key in selected:
            raise Unavailable()
        selected[key] = row
    if not selected:
        return
    result = actor.domain._metadata_rows_by_ids(actor.selector, list(selected))
    if not result["complete"] or len(result["rows"]) != len(selected):
        raise Unavailable()
    for meta in result["rows"]:
        row = selected[meta["id"]]
        validate_card(actor.runtime.agent_id, row, meta)
        data = actor.domain._metadata_json(meta)
        if (not data or data.get("text") != row["content"] or data.get("type") != row.get("type")
                or not consistent_owner(data, owner) or not consistent_owner(meta, owner)
                or data.get("memoryKind") not in (None, "", "memory" if ordinary else "wiki")):
            raise Unavailable()
        if (not _readable(data, now)
                or any(value and value != bound for value, bound in zip(
                    _address(row, data, actor.selector), actor.address, strict=True))):
            continue
        yield row, data


def _distance(vector, row):
    values = row.get("vector") or []
    if not vector or len(values) != len(vector):
        return 2.0
    denom = math.hypot(*values) * math.hypot(*vector)
    if not math.isfinite(denom) or not denom:
        return 2.0
    return 1 - sum(a * b for a, b in zip(vector, values, strict=True)) / denom


def _entry(row, *, ordinary=False, cap=300):
    text = row["content"]
    return {"id": row["id"], "kind": "memory" if ordinary else "wiki",
            "text": text if len(text) <= cap else text[:cap - 1] + "…"}


def _list(status, rows, maximum):
    return {"status": status, "entries": rows[:maximum], "more": len(rows) > maximum}


def _search(actor, table, query, vector, disputed):
    words = _words(query)
    matches, fallback = [], []

    def rank(row, ordinary=False):
        text = row["content"]
        term = text.partition(":")[0]
        distance = _distance(vector, row)
        exact = not ordinary and _named(row, query)
        named = not ordinary and words and words <= _words(term)
        lexical = words and words <= _words(text)
        if not ordinary and (exact or lexical):
            tier = 0 if exact else 1 if named else 2
            bucket = matches
        else:
            mentioned = not ordinary and _words(term) and _words(term) <= words
            if not (lexical or mentioned) and distance > .8:
                return
            tier = 0 if lexical or mentioned else 1
            bucket = fallback
        bucket.append((tier, distance, row["id"], _entry(row, ordinary=ordinary)))
        bucket.sort(key=lambda item: item[:3])
        del bucket[9:]

    for page in _pages(table, actor, include_vector=True):
        for row, _ in _visible(actor, page, disputed):
            rank(row)
    if not matches:
        for page in _pages(table, actor, ordinary_vector=vector):
            for row, _ in _visible(actor, page, disputed, ordinary=True):
                rank(row, ordinary=True)
    best = matches or fallback
    return _list("found", [hit[-1] for hit in best], 8) if best else {"status": "not-found"}


def _delete(actor, table, key, nonce, confirmations, identity, disputed):
    for page in _pages(table, actor, identifier=key):
        for row, metadata in _visible(actor, page, disputed, deleted=True):
            if row["status"] == "active":
                revision = digest([actor.domain._knowledge_writer_identity, row, metadata])
                claim = [actor.actor, actor.route, actor.scope, key, revision]
                if nonce is None:
                    token = confirmations.issue("wiki-delete", claim, identity)
                    return {"status": "confirmation_required", **_entry(row), "nonce": token,
                            "confirmWith": f"/plur1bus wiki delete id:{key} --confirm {token}",
                            "expiresInSeconds": confirmations.ttl_seconds}
                if not confirmations.consume(nonce, "wiki-delete", claim, identity):
                    return {"status": "denied"}
                # forget verifies the full card again. The projection and dispute list
                # can change independently, so bind those through the final handoff too.
                current = _visible(actor, [row], actor.domain._conflicted_ids(actor.selector))
                if list(current) != [(row, metadata)]:
                    raise Unavailable()
            # A deleted row is accepted only through forget's exact archive and registry check.
            if not actor.runtime.forget(key, _wiki_source=row):
                raise Unavailable()
            return {"status": "deleted", "id": key}
    return {"status": "not-found"}


def _execute(actor, operation, confirmations, identity):
    runtime = actor.runtime
    op, query, nonce = operation
    if not current_memory_writer(runtime):
        raise Unavailable()
    if op in {"add", "search"} and classify_critical(query, {})["suppressContent"]:
        return {"status": "blocked"}
    vector = None
    if op == "search":
        vector = runtime._embedding.embed(query, purpose="query")
        norm = math.hypot(*vector) if vector is not None else 0.0
        if not norm or not math.isfinite(norm):
            raise Unavailable()
    with writer_lock(runtime.data_dir):
        if not current_memory_writer(runtime):
            raise Unavailable()
        table, _ = runtime._table(create=False)
        if table is None and (runtime._writer_route.path / "memories.lance").exists():
            raise Unavailable()
        disputed = actor.domain._conflicted_ids(actor.selector)
        if op == "search":
            return _search(actor, table, query, vector, disputed)
        if op == "id":
            return _delete(actor, table, query, nonce, confirmations, identity, disputed)
        named, similar = [], []
        for page in _pages(table, actor):
            for row, _ in _visible(actor, page, disputed):
                if op == "add":
                    if _fold(row["content"]) == _fold(query):
                        return {"status": "duplicate", "id": row["id"]}
                elif _named(row, query):
                    if len(named) < 21:
                        named.append(_entry(row, cap=80))
                elif len(similar) < 21 and (_fold(query) in _fold(row["content"])
                                            or _words(query) & _words(row["content"])):
                    similar.append(_entry(row, cap=80))
        if op == "add":
            key = runtime._remember(query, "wiki:" + actor.route, "wiki", force_untrusted=True)
            return {"status": "added", "id": key} if key else {"status": "blocked"}
        if len(named) == 1:
            return _delete(actor, table, named[0]["id"], None, confirmations, identity, disputed)
        if named or similar:
            return _list("ambiguous" if named else "similar", named or similar, 20)
        return {"status": "not-found"}


def reply(status, german=False, **data):
    """Use the native Controls result format with a localized, bounded human message."""
    result = {"status": status, "message": _MESSAGES[status][int(german)], **data}
    while True:
        text = json.dumps(result, ensure_ascii=False)
        if not result.get("entries") or len(text.encode("utf-16-le")) <= 7800:
            return text
        result["entries"] = result["entries"][:-1]
        result["more"] = True


def wiki_command(runtime, identity, args, confirmations, *, verified_owner=False, verified_inbound=False):
    """Dispatch one literal human request bound to an already verified private transport."""
    german = str(runtime.config.get("language", "")).lower().startswith("de")
    try:
        actor = reviewer(runtime, identity, verified_owner, verified_inbound=verified_inbound)
    except Unavailable:
        return reply("denied", german)
    if not actor.owner or not identity.account or runtime.config.get("enabled", True) is not True:
        return reply("denied", german)
    try:
        operation = _parse(args)
    except ValueError:
        return reply("invalid", german)
    try:
        return reply(german=german, **_execute(actor, operation, confirmations, identity))
    except Exception as error:
        _LOG.warning("Private Wiki operation unavailable (%s)", type(error).__name__)
        return reply("unavailable", german)
