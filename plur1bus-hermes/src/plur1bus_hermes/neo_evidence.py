"""Scope, approval and sensitivity evidence for prompt-adjacent Neo material."""
from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import re
from collections.abc import Mapping

from .critical import can_use_for_automation, is_dream_card, is_withheld_from_recall
from .evidence_scope import consistent_owner
from .file_lock import open_existing
from .generation import _reject_symlink_components
from .inject_markers import is_injected_context_text, looks_like_prompt_injection
from .merge_policy import merge_author
from .sensitivity import classify_sensitivity, evidence_sensitivity
from .valid_time import is_entry_live, normalize_validity_window
from .validation import safe_memory_id


def matching_claims(row, selector):
    """Check nested and direct identity claims against the physical partition."""
    claims = selector if isinstance(selector, Mapping) else selector.acl_bindings
    if not consistent_owner(row, claims):
        return False
    for key in ("platform", "account", "userId", "chatId"):
        if row.get(key) not in (None, "", claims.get(key)):
            return False
    scope = row.get("scope")
    if scope in (None, ""):
        return True
    aliases = {"agent_private": "agent-private", "workspace_shared": "workspace", "global_user": "user"}
    return isinstance(scope, str) and aliases.get(scope, scope) == claims.get("scopeType")


def latest_neo_evidence(domain, selector, name):
    """Select the current exact-scope decisions from both legacy and scoped files."""
    return latest_owned_events(
        domain.data_dir, (domain.neo_dir, domain._scope_neo_dir(selector)), name,
        lambda event: domain._filter_rows([event], selector) and matching_claims(event, selector),
    )


def latest_owned_events(root, folders, name, belongs):
    """Fold ownership before visibility. An interrupted decision cannot revive its predecessor."""
    if name not in {"memory-cognition.jsonl", "open-threads.jsonl", "proactive-outbox.jsonl"}:
        raise ValueError("unexpected Neo evidence journal")
    latest = {}
    try:
        for folder in dict.fromkeys(folders):
            path = folder / name
            _reject_symlink_components(root, path, message="unsafe Neo evidence journal")
            try:
                descriptor = open_existing(path)
            except FileNotFoundError:
                continue
            with os.fdopen(descriptor, "rb") as handle:
                for line in handle:
                    if not line.strip():
                        continue
                    try:
                        event = json.loads(line.decode("utf-8"))
                        if not isinstance(event, dict) or not isinstance(event.get("id"), str) or not event["id"]:
                            raise ValueError("missing evidence identity")
                    except ValueError:
                        # Only an intact leading ID can narrow the damage. Later
                        # complete entries may restore the evidence independently.
                        found = re.match(rb'^\s*\{\s*"id"\s*:\s*"([A-Za-z0-9_-]+)"', line)
                        if found:
                            latest.pop(found[1].decode("ascii"), None)
                        else:
                            latest.clear()
                        continue
                    if belongs(event):
                        latest.pop(event["id"], None)
                        latest[event["id"]] = event
    except (OSError, ValueError) as error:
        logging.getLogger(__name__).warning("Neo evidence unavailable (%s)", type(error).__name__)
        return {}
    return latest


def _visible(record):
    return all(record.get(field, True) is True for field in ("promptInjectable", "recallable"))


def visible_overlay_row(row, selector, now):
    """Keep inspection of disputed results while omitting hidden or foreign identifiers."""
    visibility = row.get("visibility")
    return (matching_claims(row, selector) and not row.get("hidden") and not is_withheld_from_recall(row)
            and is_entry_live(row, now) and _visible(row)
            and (not isinstance(visibility, Mapping) or _visible(visibility)))


def permits_prompt(record):
    """Explicit source restrictions apply even in an otherwise matching scope."""
    visibility = record.get("visibility")
    if isinstance(visibility, Mapping):
        if not _visible(visibility):
            return False
    elif visibility not in (None, "", "private", "agent-private"):
        return False
    return (not record.get("hidden") and not is_dream_card(record)
            and record.get("memoryKind") in (None, "", "memory")
            and record.get("epistemicStatus") in (None, "", "observed", "verified", "trusted")
            and _visible(record))


def thread_evidence(text):
    """Classify a complete human turn before shortening it into open-thread records."""
    return {
        "sourceRole": "user",
        "sensitivity": classify_sensitivity(text),
        "sensitivitySource": "rules",
        "promptInjectable": not (is_injected_context_text(text) or looks_like_prompt_injection(text)
                                 or "<memory-" in text.lower() or "</memory-" in text.lower()),
    }


def direct_nudge_eligible(row, owner, now):
    """A direct owner nudge requires private user evidence. It never authorizes model injection."""
    content = row.get("content")
    if (not isinstance(content, str) or not content.strip() or row.get("role") != "user"
            or not isinstance(row.get("id"), str) or not row["id"]
            or row.get("status", "active") != "active" or row.get("proactiveEligible", True) is not True
            or any(row.get(key) not in (None, "", "user") for key in ("sourceRole", "sourceMessageRole"))
            or not matching_claims(row, owner) or not can_use_for_automation(row) or not is_entry_live(row, now)):
        return False
    visibility = row.get("visibility")
    if isinstance(visibility, Mapping):
        if visibility.get("proactiveEligible", True) is not True:
            return False
        # Native turn journals always exclude direct prompt injection. A
        # separate, persisted admission decision can allow an owner-only nudge.
        if visibility.get("promptInjectable") is False:
            cognition = row.get("cognition")
            if (not isinstance(cognition, Mapping) or cognition.get("proactiveEligible") is not True
                    or visibility.get("recallable") is not True or owner.get("scopeType") != "agent-private"):
                return False
            row = {**row, "visibility": {k: v for k, v in visibility.items() if k != "promptInjectable"}}
    return (permits_prompt(row) and evidence_sensitivity(row, {}) in ("banal", "personal")
            and not is_injected_context_text(content) and not looks_like_prompt_injection(content)
            and "<memory-" not in content.lower() and "</memory-" not in content.lower())


def evidence_score(value):
    """Never include arbitrary fields from a damaged numeric score in the prompt."""
    if isinstance(value, bool):
        return None
    try:
        score = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return score if math.isfinite(score) else None


def visible_thread(row, selector, now, *, include_corrected=False):
    """Validate a single latest open-thread event before admitting any text to a prompt."""
    text = row.get("text")
    statuses = ("open", "corrected") if include_corrected else ("open",)
    if (row.get("status") not in statuses or not isinstance(text, str) or not text.strip()
            or any(row.get(field) not in (None, "", "user", "correction")
                   for field in ("role", "sourceRole", "sourceMessageRole"))
            or len(text) > 2000 or not permits_prompt(row) or not can_use_for_automation(row)
            or not is_entry_live(row, now) or is_injected_context_text(text)
            or looks_like_prompt_injection(text) or "<memory-" in text.lower() or "</memory-" in text.lower()):
        return False
    return matching_claims(row, selector) and evidence_sensitivity(row, {}) in ("banal", "personal")


def _lineage(value):
    if value in (None, ""):
        return [], None
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, list) or len(value) > 100:
        raise ValueError("invalid merge ancestry")
    marker = None
    if len(value) == 2 and isinstance(value[1], str) and value[1].startswith("valid-time:"):
        value, marker = value[:1], value[1]
    ids = [safe_memory_id(key) for key in value]
    if len(set(ids)) != len(ids):
        raise ValueError("duplicate merge ancestor")
    return ids, marker


_FIELDS = (
    "id", "agentId", "scopeKey", "scopeType", "aclBindings", "ownerKey", "scope", "workspaceIdentity",
    "ownerUser", "ownerPlatform", "chatScope", "account", "sessionId", "sourceTurnId", "sourceRole",
    "sourceMessageRole", "sourceMessageId", "chunkGroupId", "sourceUrl", "evidenceQuote", "evidenceOrigin",
    "platform", "chatId", "userId", "speakerId", "speakerKey", "groupSpeakerId", "groupSpeakerKey",
    "origin", "visibility", "promptInjectable", "recallable", "memoryKind", "memoryClass", "neverForget",
    "epistemicStatus", "epistemicStatusActor", "epistemicStatusReason", "epistemicStatusUpdatedAt",
    "previousEpistemicStatus", "type", "status", "confirmed",
    "content", "text", "validFrom", "validUntil", "expiresAt", "sensitivity", "sensitivitySource",
)


def _stamp(record):
    return {field: record[field] for field in _FIELDS if field in record}


def knowledge_duplicate_key(source, metadata):
    """Compare eligible originals by all approval fields except the two row IDs."""
    if merge_author(source) not in ("user", "assistant"):
        return None
    stamps = [_stamp(record) for record in (source, metadata)]
    for stamp in stamps:
        stamp.pop("id", None)
    return json.dumps(stamps, sort_keys=True, separators=(",", ":"), allow_nan=False)


def knowledge_proof(domain, selector, source, metadata):
    """Digest the canonical source and all same-scope ancestor decisions without exposing their texts."""
    if not source or not metadata:
        return None
    try:
        key = safe_memory_id(source["id"])
        pending = [(key, source, metadata, False)]
        seen = {key}
        evidence = []
        while pending:
            key, card, projection, ancestor = pending.pop()
            if (not projection or not permits_prompt(card) or not permits_prompt(projection)
                    or not matching_claims(card, selector) or not matching_claims(projection, selector)):
                return None
            for item in (card, projection):
                if (item.get("status", "active") not in ("active", "archived", "superseded")
                        or item.get("expiresAt") not in (None, "", 0, "0")):
                    return None
                # Replaced ancestors may be archived. Archival itself carries no
                # permission to ignore a deletion, dispute or confidentiality.
                if not can_use_for_automation({**item, "status": "active"}):
                    return None
            level = evidence_sensitivity(card, projection, require_verdict=ancestor)
            if level not in ("banal", "personal"):
                return None
            ids, marker = _lineage(card.get("mergedFrom"))
            if projection.get("mergedFrom") and _lineage(projection["mergedFrom"]) != (ids, marker):
                return None
            evidence.append((_stamp(card), _stamp(projection), level, ids, marker))
            if not ids:
                continue
            if seen.intersection(ids) or len(seen) + len(ids) > 100:
                return None
            seen.update(ids)
            sources = domain._knowledge_sources_by_ids(selector, ids)
            parents = domain._metadata_rows_by_ids(selector, ids)
            if not sources["complete"] or not parents["complete"]:
                return None
            rows = {row["id"]: row for row in sources["rows"]}
            projections = {row["id"]: domain._metadata_json(row) for row in parents["rows"]}
            if set(ids) != set(rows) or set(ids) != set(projections):
                return None
            for parent_id in ids:
                parent = rows[parent_id]
                if marker:
                    start, end = normalize_validity_window(parent.get("validFrom"), parent.get("validUntil"))
                    if marker != f"valid-time:{start}:{end}":
                        return None
                pending.append((parent_id, parent, projections[parent_id], True))
        encoded = json.dumps(evidence, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    except (TypeError, KeyError, ValueError, OverflowError):
        return None
    return hashlib.sha256(encoded).hexdigest()
