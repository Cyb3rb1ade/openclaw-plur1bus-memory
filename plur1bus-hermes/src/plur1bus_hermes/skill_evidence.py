"""Source authority and independence checks for native Skill Workshop proposals."""
from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping

from .critical import can_use_for_automation
from .inject_markers import is_injected_context_text, looks_like_prompt_injection
from .neo_evidence import matching_claims, permits_prompt
from .sensitivity import evidence_sensitivity
from .validation import safe_memory_id

_ORIGINS = ("sourceMessageId", "sourceTurnId", "chunkGroupId")
_PROOF_FIELDS = (
    "agentId", "scopeKey", "scopeType", "scope", "ownerKey", "ownerUser", "account", "userId",
    "chatId", "platform", "workspaceIdentity", "sourceRole", "sourceMessageRole", "sourceUrl",
    "origin", "rawOrigin", "visibility", "sessionId", "sessionKey", "sourceSessionKey", "groupTitle",
    "evidenceOrigin", "evidenceQuote", "scopeBinding", "aclBindings", "type", "memoryKind",
    "status", "sensitivity", "sensitivitySource", "validFrom", "validUntil", "expiresAt", *_ORIGINS,
)
_STATES = ("", "observed", "corroborated", "trusted", "verified")


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()


def origin_keys(row):
    """Hash identifiers so independent counts do not disclose message or session IDs."""
    tokens = []
    for key in _ORIGINS:
        value = row.get(key)
        if value in (None, ""):
            continue
        if not isinstance(value, str) or not value.strip():
            return []
        tokens.append(_digest([key, value.strip()]))
    return tokens or [_digest(["id", row["id"]])]


def independent_count(evidence):
    """Merge transitive overlaps across host message, turn and chunk origins."""
    groups = []
    for source in evidence:
        if not isinstance(source, Mapping) or not source.get("id"):
            return 0
        keys = source["_skillEvidence"]["originKeys"] if "_skillEvidence" in source else (
            source["originKeys"] if "originKeys" in source else origin_keys(source))
        if not isinstance(keys, list) or not keys or not all(isinstance(k, str) and k for k in keys):
            return 0
        merged = set(keys)
        for group in groups[:]:
            if group.intersection(merged):
                merged.update(group)
                groups.remove(group)
        groups.append(merged)
    return len(groups)


def _safe_record(row, binding):
    if (row.get("status", "active") != "active" or row.get("mergedFrom") not in (None, "", [], "[]")
            or row.get("expiresAt") not in (None, "", 0, "0") or row.get("contradictory")
            or row.get("epistemicStatus", "") not in _STATES or not can_use_for_automation(row)):
        return False
    if row.get("origin") == "dm":
        row = {k: v for k, v in row.items() if k != "origin"}
    if row.get("epistemicStatus") == "corroborated":
        row = {**row, "epistemicStatus": "verified"}
    return matching_claims(row, binding.as_dict()) and permits_prompt(row)


def eligible(row, binding, metadata):
    """Check the complete text and contradictory source claims before any bounded model input."""
    if (not isinstance(row, Mapping) or not isinstance(row.get("id"), str) or not row["id"].strip()
            or row.get("status") != "active" or row.get("agentId") != binding.agent_id
            or row.get("scopeKey") != binding.scope_key or not origin_keys(row)
            or row.get("sourceRole") not in ("user", "obsidian")
            or row.get("sourceMessageRole") not in (None, "", row["sourceRole"])
            or row.get("rawOrigin") not in (None, "", "dm")
            or not _safe_record(row, binding) or not _safe_record(metadata, binding)):
        return False
    if any(key in metadata and metadata[key] != row.get(key)
           for key in ("sourceRole", "sourceMessageRole", "sessionId", *_ORIGINS)):
        return False
    content = row.get("content")
    return (isinstance(content, str) and bool(content.strip())
            and evidence_sensitivity(row, metadata) in ("banal", "personal")
            and not is_injected_context_text(content) and not looks_like_prompt_injection(content))


def stamp(row, metadata):
    """Bind evidence to stable provenance. Publication tracks its own trust transition separately."""
    facts = [{key: item[key] for key in _PROOF_FIELDS if item.get(key) not in (None, "", 0)}
             for item in (row, metadata)]
    return {
        "sourceProof": _digest(facts),
        "originKeys": origin_keys(row),
        "epistemicStatus": row.get("epistemicStatus", ""),
        "autoEligible": (row["sourceRole"] == "user" and row.get("epistemicStatus") in
                         ("observed", "corroborated", "trusted")
                         and row.get("evidenceOrigin") in (None, "", "dm") and not row.get("groupTitle")
                         and not any(value in str(row.get(key) or "").lower().split(":")
                                     for key in ("sessionKey", "sourceSessionKey", "sessionId")
                                     for value in ("group", "supergroup", "channel", "cron", "subagent", "helper"))),
    }


def qualify(domain, binding, records):
    """Apply bounded exact metadata and dispute reads whenever the native projection exists."""
    projections, canonical = {}, set()
    lookup = getattr(domain, "_metadata_rows_by_ids", None)
    if callable(lookup):
        for row in records:
            try:
                canonical.add(safe_memory_id(row.get("id")))
            except (TypeError, ValueError):
                continue  # Historical opaque documents do not have a UUID-indexed projection.
        selector = domain._scope_selector(acl_bindings=binding.as_dict())
        if canonical:
            result = lookup(selector, sorted(canonical))
            if not result["complete"]:
                return []
            disputed = domain._conflicted_ids(selector)
            projections = {item["id"]: domain._metadata_json(item) for item in result["rows"]
                           if item["id"] not in disputed}
    by_id = {}
    for row in records:
        key = row.get("id")
        if not isinstance(key, str):
            continue
        if key in by_id:
            by_id[key] = None
            continue
        metadata = projections.get(key, {})
        if (key not in canonical or metadata) and eligible(row, binding, metadata):
            by_id[key] = {**row, "_skillEvidence": stamp(row, metadata)}
        else:
            by_id[key] = None
    return [row for row in by_id.values() if row]


def current(source, snapshot, promotion=None):
    """Allow only a trust update recorded by this publication's own retry ledger."""
    if source is None:
        return False
    facts = source["_skillEvidence"]
    if "sourceProof" not in snapshot:
        return True  # Legacy revisions retain their exact identity and content checks.
    if any(snapshot.get(k) != facts[k] for k in ("sourceProof", "originKeys")):
        return False
    if snapshot.get("epistemicStatus") == facts["epistemicStatus"]:
        return True
    return (isinstance(promotion, Mapping) and promotion.get("to") == facts["epistemicStatus"]
            and promotion.get("from") == snapshot.get("epistemicStatus")
            and promotion.get("actor") in ("human", "operator", "system:skill-workshop"))
