"""Verified private actors and immutable source snapshots for human reviews."""

from __future__ import annotations

from .agent_options import option_row

from dataclasses import dataclass
from datetime import datetime, timezone
import json
import re
from typing import Any

from .critical import can_use_for_automation
from .critical_review import is_suppressed_type
from .knowledge import knowledge_path, prepare_knowledge_edit, read_knowledge
from .knowledge_budget import resolve_knowledge_budget, resolve_knowledge_fallbacks
from .merge_policy import blocked_for_merge, duplicate_key, merge_author, metadata_consistent
from .namespaces import scope_where_clause
from .review_store import MAX_MERGES, Unavailable, digest, now_ms, open_reviews
from .sensitivity import evidence_sensitivity
from .tombstone import archive_card_atomically, archive_path_for
from .valid_time import is_entry_live
from .validation import safe_memory_id, safe_type
from .writer_lock import writer_lock


_PRIVATE_SCOPES = frozenset({"agent-private", "user", "chat"})


def _require(condition):
    if not condition:
        raise Unavailable()


def _profile(domain):
    return digest(domain.config.get("_hermesProfile") or domain.agent_id)


@dataclass(frozen=True)
class Reviewer:
    runtime: Any
    selector: Any
    actor: str
    route: str
    owner: bool
    address: tuple[str, ...]
    buttons: bool
    german: bool

    @property
    def domain(self):
        return self.runtime._domain

    @property
    def scope(self):
        return self.selector.scope_key

    def model_enabled(self):
        policy = self.runtime.config.get("security", {})
        return isinstance(policy, dict) and policy.get("allowModelDestructiveMemoryOps", True) is True

    def delivery_enabled(self, kind):
        review = self.runtime.config.get("review", {})
        key = "mergePush" if kind == "merge" else "modelButtons"
        return isinstance(review, dict) and review.get(key, True) is True

    def push(self, kind):
        return self.buttons and self.delivery_enabled(kind)

    def permits(self, row):
        if not row or row["scope"] != self.scope:
            return False
        if row["kind"] == "merge":
            draft = json.loads(row["draft"])
            return self.owner and draft["profile"] == _profile(self.domain) and all(
                not value or value == current
                for value, current in zip(draft["binding"], map(digest, self.address), strict=True)
            )
        return row["route"] == self.route and row["actor"] == self.actor and (
            self.owner or (row["kind"] == "memory_forget" and not json.loads(row["draft"]).get("ownerOnly", True))
        )


def reviewer(runtime, identity, verified_owner=False, *, verified_inbound=False,
             device_id="", session_id="", is_admin=False) -> Reviewer:
    """Accept only a trusted host identity. Agent-private keys alone cannot identify a person."""
    config, binding = runtime.config, runtime.scope_binding
    _require(identity and not identity.thread_id and identity.chat_type.lower() in ("dm", "direct", "private"))
    _require(identity.profile == (config.get("_hermesProfile") or runtime.agent_id))
    # Provider initialization uses the configured private scope when the
    # admitted event has no selector. Explicitly conflicting selectors still fail.
    event_scope = identity.scope_type or config.get("scopeType") or "agent-private"
    _require(binding.scope_type in _PRIVATE_SCOPES and event_scope == binding.scope_type)
    if binding.scope_type != "agent-private":
        _require(binding.user_id and binding.chat_id and binding.platform)
    _require(binding.agent_id == runtime.agent_id == runtime._domain.agent_id)
    platform, user, chat = identity.platform.lower(), identity.user_id, identity.chat_id
    account = identity.account
    address = (platform, user, chat, account, identity.workspace_id)
    _require(all(isinstance(v, str) and len(v) <= 256 and v == v.strip() for v in address))
    _require(platform and user and chat)
    device = None
    if platform == "telegram":
        _require(user == chat and re.fullmatch("[1-9][0-9]{0,19}", user))
    else:
        # A messenger whitelist alone is not a platform-qualified owner mapping.
        # Hermes Discord/Slack DM channel IDs differ from the verified sender ID.
        _require(verified_inbound is True and platform in {"discord", "slack", "webchat"})
        _require(account and account != "*" and re.fullmatch(r"[a-zA-Z0-9_.+@-]{1,128}", user))
        owners = config.get("recall", {}).get("contextWeighting", {}).get("owners", {})
        _require(isinstance(owners, dict))
        mapping = option_row(owners, runtime.agent_id)
        _require(isinstance(mapping, list) and f"{platform}:{user}" in mapping)
        if platform == "webchat":
            _require(user == chat and is_admin is True)
            _require(all(isinstance(v, str) and v.strip() and len(v) <= 512 for v in (device_id, session_id)))
            device = [device_id, session_id]
        verified_owner = True
    bound = (binding.platform, binding.user_id, binding.chat_id, binding.account, binding.workspace_identity)
    _require(all(not stored or stored == actual for stored, actual in zip(bound, address)))
    controls = config.get("controls", {})
    _require(isinstance(controls, dict))

    def allowed(name, *sources):
        for source in sources:
            values = source.get(name, [])
            _require(isinstance(values, (list, tuple, set)))
            if values:
                _require(all(type(v) in (str, int) and str(v).strip() for v in values))
                return {str(v) for v in values}
        return set()

    security = config.get("security", {})
    _require(isinstance(security, dict))
    users = allowed("allowedUserIds", controls, config)
    chats = allowed("allowedChatIds", controls, config)
    for permitted_users, permitted_chats in (
        (users, chats),
        (allowed("allowedUserIds", security), allowed("allowedChatIds", security)),
    ):
        if permitted_users or permitted_chats:
            _require(user in permitted_users and (not permitted_chats or chat in permitted_chats))
    owner = verified_owner is True or users == {user}
    _require(owner or binding.scope_type == "agent-private")
    selector = runtime._domain._scope_selector(acl_bindings=binding)
    route = digest([runtime.agent_id, identity.profile, selector.scope_key, address,
                    str(runtime._domain.workspace_dir.resolve()), device])
    return Reviewer(runtime, selector, digest([platform, user]), route, owner, address,
                    bool(platform == "telegram" and account and account != "*"),
                    str(config.get("language", "")).lower().startswith("de"))


_ALIASES = (("ownerPlatform", "platform"), ("ownerUser", "userId", "user"),
            ("chatScope", "chatId", "chat"), ("account", "accountId"), ("workspaceIdentity", "workspace"))
_LEVELS = ("banal", "personal", "confidential")


def _address(row, metadata, selector):
    # For agent-private, ownerKey/scopeKey deliberately omit sender, chat and bot.
    # Require even optional origin stamps to agree across both projections.
    stamps = [row, metadata]
    for record in (row, metadata):
        acl = record.get("aclBindings")
        if isinstance(acl, str):
            acl = json.loads(acl)
        if acl is not None:
            _require(isinstance(acl, dict))
            stamps.append(acl)
    for stamp in stamps:
        for key, canonical in (("scopeKey", selector.scope_key), ("scopeType", selector.scope_type),
                               ("agentId", selector.agent_id), ("ownerKey", selector.binding.owner_key)):
            _require(stamp.get(key) in (None, "", canonical))
    address = []
    for aliases in _ALIASES:
        values = {str(stamp[key]) for stamp in stamps for key in aliases if stamp.get(key) not in (None, "")}
        _require(len(values) <= 1)
        address.append(next(iter(values), ""))
    if address[0] == "telegram" and address[2]:
        _require(address[1] == address[2] and re.fullmatch("[1-9][0-9]{0,19}", address[2]))
    return tuple(address)


@dataclass(frozen=True)
class Source:
    row: dict
    address: tuple[str, ...]
    sensitivity: str
    revision: str
    merge_eligible: bool
    classified: bool

    def visible_to(self, who):
        _require(all(not value or value == target for value, target in zip(self.address, who.address)))
        _require(who.owner or all(self.address[:3]))


def _source(domain, selector, row, metadata):
    _require(row.get("scopeKey") == selector.scope_key and row.get("status") == "active")
    text = row.get("content")
    _require(isinstance(text, str) and text.strip() and len(text) <= 100_000)
    _require(metadata and metadata.get("text", text) == text and metadata.get("type") == row["type"])
    _require(metadata.get("status", "active") == "active")
    hidden = (domain.config.get("criticalPush") or {}).get("hideTypes")
    _require(not is_suppressed_type(safe_type(row["type"]), hidden))
    for record in (row, metadata):
        _require(can_use_for_automation(record) and is_entry_live(record, now_ms()))
        _require(record.get("epistemicStatus") not in {"disputed", "conflict", "invalidated"})
        _require(not record.get("neverForget") and record.get("memoryClass") != "core")
        _require(not record.get("hidden") and record.get("visibility") in (None, "", "private", "agent-private"))
    # Legacy rows can have an explicitly empty label. They remain inspectable
    # as unclassified originals. Never upgrade that value to a stored verdict.
    evidence = metadata if metadata.get("sensitivity") != "" else {
        key: value for key, value in metadata.items() if key != "sensitivity"
    }
    sensitivity = evidence_sensitivity(row, evidence)
    _require(sensitivity in _LEVELS)
    canonical = {key: value for key, value in row.items() if key != "vector"}
    # A first write to a legacy table adds these neutral columns. Bind all
    # non-default values, but never invalidate a preview solely by that migration.
    for key, default in (("mergedFrom", "[]"), ("sourceTurnId", ""), ("chunkGroupId", "")):
        canonical.setdefault(key, default)
    access = {key: metadata.get(key) for key in (
        "status", "scopeKey", "aclBindings", "epistemicStatus", "visibility", "confirmed", "sensitivity",
        "neverForget", "memoryClass", "validFrom", "validUntil", "expiresAt", "importance",
    )}
    address = _address(row, metadata, selector)
    revision = digest([domain._knowledge_writer_identity, canonical, access, address, sensitivity])
    eligible = metadata_consistent(row, metadata) and not blocked_for_merge(domain, selector, text)
    return Source(row, address, sensitivity, revision, eligible, bool(metadata.get("sensitivity")))


def _sources(domain, selector, ids):
    """Read the active writer, never a cached preview or a read-only namespace."""
    _require(selector.scope_type in _PRIVATE_SCOPES and selector.binding)
    ids = list(dict.fromkeys(safe_memory_id(key) for key in ids))
    result = {}
    for offset in range(0, len(ids), 100):
        batch = ids[offset:offset + 100]
        canonical = domain._knowledge_sources_by_ids(selector, batch)
        lookup = domain._metadata_rows_by_ids(selector, batch)
        _require(canonical["complete"] and lookup["complete"])
        metadata = {row["id"]: domain._metadata_json(row) for row in lookup["rows"]
                    if row.get("scopeKey") == selector.scope_key}
        for row in canonical["rows"]:
            key = row["id"]
            # The authoritative reader applies unresolved contradiction stamps.
            if key in metadata:
                try:
                    result[key] = _source(domain, selector, row, metadata[key])
                except (ValueError, TypeError, KeyError):
                    # Reject an unsafe pair without preventing unrelated proposals.
                    result[key] = None
    return result


def _merge_key(source):
    key = duplicate_key(source.row, review=True) if source.merge_eligible else None
    # Two unjudged originals can be compared by their private owner. Do
    # not let either one disappear behind a less protected, judged card.
    return (source.address, source.classified, key) if key else None


def _merge_draft(domain, a, b, merged=None):
    _require(a and b and a.row["id"] != b.row["id"])
    extra = {}
    if merged is None:
        key = _merge_key(a)
        _require(key and key == _merge_key(b))
        _require(_LEVELS.index(a.sensitivity) <= _LEVELS.index(b.sensitivity))
    else:
        from .review_compaction import validate_text
        extra = {"mergedText": merged, "sensitivity": validate_text(domain, a, b, merged)}
    return {**extra, "profile": _profile(domain), "ids": [a.row["id"], b.row["id"]], "sources": [a.revision, b.revision],
            "binding": [digest(v) if v else "" for v in a.address]}


def stage_consolidation_reviews(domain, table, selector, duplicates, *, verified_groups=None) -> int:
    """Stage native exact duplicates for human review. No model calls or source writes."""
    if not duplicates or table is None or selector.scope_type not in _PRIVATE_SCOPES or not selector.binding:
        return 0
    binding = selector.binding
    if selector.scope_type != "agent-private" and not (binding.platform and binding.user_id and binding.chat_id):
        return 0
    if binding.platform == "telegram" and binding.chat_id and binding.user_id != binding.chat_id:
        return 0
    added = 0
    with open_reviews(domain, create=True) as store:
        limit = MAX_MERGES - len(store.pending(selector.scope_key, kind="merge"))
        if limit <= 0:
            return 0
        groups, ids = [], set()
        for group in duplicates:
            try:
                keys = list(dict.fromkeys(safe_memory_id(k) for k in group))
            except ValueError:
                continue
            if len(keys) >= 2:
                groups.append(keys)
                ids.update(keys)
        try:
            sources = _sources(domain, selector, ids)
        except Unavailable:
            # Canonical lookup marks conflicting owner stamps as incomplete.
            # Never abort the remaining non-destructive consolidation work.
            return 0
        for group in groups:
            buckets = {}
            for key in group:
                source = sources.get(key)
                identity = _merge_key(source) if source else None
                if identity:
                    buckets.setdefault(identity, []).append(source)
            for duplicates in buckets.values():
                if len(duplicates) < 2:
                    continue
                if verified_groups is not None:
                    verified_groups.append([item.row["id"] for item in duplicates])
                # Never downgrade a sensitivity verdict. Prefer the newest equally sensitive card.
                keep = max(duplicates, key=lambda item: (_LEVELS.index(item.sensitivity),
                                                        str(item.row.get("createdAt")), item.row["id"]))
                for old in duplicates:
                    if old != keep and store.add(selector.scope_key, "merge", _merge_draft(domain, old, keep)):
                        added += 1
                        if added >= limit:
                            return added
    return added


def _archive_duplicate(who, a, b):
    """Archiving a duplicate must not tombstone a fingerprint shared with the surviving card."""
    runtime = who.runtime
    _require(_merge_key(a) and _merge_key(a) == _merge_key(b))
    _require(_LEVELS.index(a.sensitivity) <= _LEVELS.index(b.sensitivity))
    key = safe_memory_id(a.row["id"])
    path = archive_path_for(runtime.data_dir, runtime.agent_id, who.scope, key)
    archive_card_atomically(path, a.row)
    table, _ = runtime._table(create=False)
    clause = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    ids = [key, safe_memory_id(b.row["id"])]
    current = _sources(who.domain, who.selector, ids)
    _require(current.get(key) == a and current.get(ids[1]) == b)
    result = table.update(where=f"id = '{key}' AND {clause} AND status = 'active'", values={"status": "archived"})
    count = getattr(result, "rows_updated", None)
    _require(count is None or count == 1)
    check = who.domain._knowledge_sources_by_ids(who.selector, ids)
    rows = {row["id"]: row for row in check["rows"]}
    _require(check["complete"] and rows[key]["status"] == "archived" and rows[ids[1]] == b.row)
    return True


def _knowledge_snapshot(who, proposal_id):
    """Bind every source, the writer generation, and even out-of-block file changes."""
    _require(who.owner)
    plan = who.domain._knowledge_confirmation_plan(proposal_id, who.selector)
    _require("confirmed" not in plan and plan["entries"])
    ids = [safe_memory_id(item["id"]) for item in plan["entries"]]
    _require(ids[-1] == plan["proposal"]["memoryId"])
    sources = _sources(who.domain, who.selector, ids)
    for entry in plan["entries"]:
        source = sources.get(entry["id"])
        _require(source and source.sensitivity != "confidential")
        source.visible_to(who)
        _require(" ".join(source.row["content"].split()) == entry["text"])
    previous, _, revision = read_knowledge(plan["path"])
    draft = {"ids": ids, "promotion": proposal_id,
             "proof": digest([previous, revision, plan["proposal"], plan["entries"], plan["model"],
                              plan["previousDigest"], [sources[key].revision for key in ids]])}
    return draft, plan, revision


def _choose_promotion(who):
    domain = who.domain
    path = knowledge_path(domain.data_dir, "state", domain.agent_id, "knowledge-promotions.jsonl")
    latest = domain._latest_knowledge_events(domain._read_jsonl(path), who.selector)
    for key, item in latest.items():
        if item.get("status") == "pending":
            try:
                return _knowledge_snapshot(who, safe_memory_id(key))
            except Unavailable:
                continue
    candidates = domain.propose_knowledge_promotions(acl_bindings=who.selector.acl_bindings)
    for item in candidates.get("proposed", []):
        try:
            return _knowledge_snapshot(who, item["proposalId"])
        except Unavailable:
            continue
    raise Unavailable()


def _propose_knowledge(who, arguments):
    _require(who.owner and who.selector.scope_type == "agent-private" and set(arguments) <= {"proposalId"})
    key = safe_memory_id(arguments["proposalId"]) if "proposalId" in arguments else ""
    with open_reviews(who.domain, create=True) as store:
        draft, plan, revision = _knowledge_snapshot(who, key) if key else _choose_promotion(who)
        for row in store.pending(who.scope, kind="knowledge_update"):
            if who.permits(row) and json.loads(row["draft"])["proof"] == draft["proof"]:
                return row
        if not plan["model"]:
            return store.add(who.scope, "knowledge_update", draft, actor=who.actor, route=who.route)
        settings = who.domain.experience.knowledge_settings()
        cap = resolve_knowledge_budget(settings, who.domain.agent_id)["cap"]
        fallbacks = resolve_knowledge_fallbacks(settings, who.domain.agent_id)

    # A model call must never hold a writer lease or the queue's SQLite transaction.
    edit = prepare_knowledge_edit(
        plan["path"], plan["entries"], previous_digest=plan["previousDigest"],
        backend=who.domain._llm_backend, cap=cap, fallback_models=fallbacks,
    )
    _require(edit.get("ok") and edit.get("revision") == revision and edit.get("body"))
    with open_reviews(who.domain, create=True) as store:
        current, _, _ = _knowledge_snapshot(who, draft["promotion"])
        _require(current == draft and who.model_enabled())
        draft["body"] = edit["body"]
        return store.add(who.scope, "knowledge_update", draft, actor=who.actor, route=who.route)


def propose(who, tool_name, arguments):
    _require(who.model_enabled() and isinstance(arguments, dict))
    if tool_name == "knowledge_update":
        return _propose_knowledge(who, arguments)
    _require(tool_name == "memory_forget" and len(arguments) == 1)
    key, reference = next(iter(arguments.items()))
    _require(isinstance(reference, str) and 0 < len(reference.strip()) <= 2000)
    _require(key in ("id", "memoryId", "query"))
    # Resolve at most once. No model text, queries or executable parameters survive into the queue.
    memory_id = safe_memory_id(who.runtime.resolve_memory_id(reference) if key == "query" else reference)
    with writer_lock(who.domain.data_dir):
        source = _sources(who.domain, who.selector, [memory_id]).get(memory_id)
        _require(source)
        source.visible_to(who)
        draft = {"ids": [memory_id], "sources": [source.revision],
                 "ownerOnly": not all(source.address[:3])}
        with open_reviews(who.domain, create=True) as store:
            return store.add(who.scope, tool_name, draft, actor=who.actor, route=who.route)


def _draft(who, row):
    draft = json.loads(row["draft"])
    _require(digest([row["agent"], who.scope, row["kind"], row["route"], draft]) == row["revision"])
    return draft


def validate_merge_batch(who, rows):
    """Check list and summary eligibility in bounded batches, never return reusable source data."""
    if not rows:
        return
    drafts = [_draft(who, row) for row in rows]
    sources = _sources(who.domain, who.selector, [key for draft in drafts for key in draft["ids"]])
    for row, draft in zip(rows, drafts, strict=True):
        a, b = (sources.get(key) for key in draft["ids"])
        try:
            _require(draft == _merge_draft(who.domain, a, b, draft.get("mergedText")))
            if "mergedText" in draft:
                from .review_compaction import _blocked
                _require(not _blocked(who.domain, who.selector, draft["mergedText"]))
            a.visible_to(who)
            b.visible_to(who)
        except Unavailable:
            yield row, False
        else:
            yield row, True


def prepare_review(who, row):
    """Return the human-visible values and a one-shot operation under the caller's lease."""
    draft = _draft(who, row)
    kind = row["kind"]
    if kind == "knowledge_update":
        current, plan, revision = _knowledge_snapshot(who, draft["promotion"])
        body = draft.get("body")
        _require(bool(body) == plan["model"] and current == {k: v for k, v in draft.items() if k != "body"})
        edit = {"ok": True, "revision": revision, "body": body} if body else None
        rendered = body or "\n".join("- " + item["text"] for item in plan["entries"])

        def approve():
            _require(read_knowledge(plan["path"])[2] == revision)
            result = who.domain._commit_knowledge_confirmation(
                plan, datetime.now(timezone.utc).isoformat(), edit)
            return result["confirmed"]

        return [("KNOWLEDGE.md", rendered)], approve
    ids = draft["ids"]
    sources = _sources(who.domain, who.selector, ids)
    cards = []
    for key in ids:
        source = sources.get(key)
        _require(source)
        source.visible_to(who)
        origin = ("Privatchat" if who.german else "private chat") if all(source.address[:3]) else (
            "ohne Chatbindung" if who.german else "no chat binding")
        label = f"{key} · {origin} · {source.sensitivity}"
        if kind == "merge":
            role = merge_author(source.row)
            _require(role in ("user", "assistant"))
            author = (("Nutzer" if who.german else "User") if role == "user"
                      else ("Agent" if who.german else "Assistant"))
            level = source.sensitivity if source.classified else ("nicht eingestuft" if who.german else "unclassified")
            label = f"{key} · {author} · {origin} · {source.row['type']} · {level}"
        cards.append((label, source.row["content"]))
    _require([sources[key].revision for key in ids] == draft["sources"])
    if kind == "memory_forget":
        _require(len(ids) == 1)
        return cards, lambda: who.runtime.forget(ids[0])
    _require(kind == "merge" and len(ids) == 2)
    a, b = (sources[key] for key in ids)
    _require(draft == _merge_draft(who.domain, a, b, draft.get("mergedText")))
    if "mergedText" in draft:
        from .review_compaction import _blocked, apply_compatible
        _require(not _blocked(who.domain, who.selector, draft["mergedText"]))
        label = "Neue Erinnerung" if who.german else "New memory"
        cards.append((label + " · " + draft["sensitivity"], draft["mergedText"]))
        return cards, lambda vector: apply_compatible(who, a, b, draft, vector)
    return cards, lambda: _archive_duplicate(who, a, b)
