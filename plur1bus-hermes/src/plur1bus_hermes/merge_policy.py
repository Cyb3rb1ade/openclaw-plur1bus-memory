"""Shared authorship, evidence and protection checks for native memory merges."""

from __future__ import annotations

from collections.abc import Mapping
import json
import math

from .critical import can_use_for_automation, is_confirmed
from .encoding import AGENT_BAND_MIN
from .sensitivity import SENSITIVITY_LEVELS, evidence_sensitivity
from .valid_time import has_disjoint_validity_windows, normalize_timestamp
from .validation import ValidationError

# A model may attach these as evidence only. In particular, evidenceOrigin
# is never the ownership-bearing origin object used by Hermes.
TOOL_ORIGINS = ("dm", "group", "cron", "internal")
EVIDENCE_COLUMNS = ("sourceUrl", "evidenceQuote", "evidenceOrigin")
_MESSAGE_FIELDS = ("sourceMessageId", "sourceTurnId", "chunkGroupId", "speakerId",
                   "groupSpeakerId", "groupSpeakerKey", "speakerKey")
_TIMES = ("validFrom", "validUntil", "expiresAt")
_PROVENANCE = ("sourceRole", "sourceMessageRole", "sessionId", "origin", "visibility",
               "epistemicStatus", "epistemicStatusActor", "epistemicStatusReason",
               "previousEpistemicStatus", "epistemicStatusUpdatedAt", *_MESSAGE_FIELDS, *EVIDENCE_COLUMNS)


def semantic_enabled(config):
    """Unknown values and old configurations retain the exact comparison."""
    options = config.get("merging")
    return (isinstance(options, Mapping) and options.get("policy") == "semantic"
            and options.get("enabled") is True)


def automatic_merge_enabled(config):
    """Require affirmative policy and application consent, even during recovery."""
    return semantic_enabled(config) and config["merging"].get("autoApply") is True


def similar_vectors(a, b, threshold):
    """Reject malformed vectors or thresholds before asking for a merge decision."""
    if (type(threshold) not in (int, float) or not math.isfinite(threshold)
            or not a or not b or len(a) != len(b)
            or any(type(x) not in (int, float) or not math.isfinite(x) for values in (a, b) for x in values)):
        return False
    norm = math.hypot(*a) * math.hypot(*b)
    return (math.isfinite(norm) and norm > 0
            and sum(x*y for x, y in zip(a, b, strict=True)) / norm >= threshold)


def prose_variant(left, right):
    """Conservative semantic mode: only case or a final period in plain prose."""
    a, b = left.removesuffix("."), right.removesuffix(".")
    if a.lower() != b.lower() or left == right:
        return False
    # No identifiers, acronyms, code, numbers, units, addresses or operators.
    for value in (a, b):
        words = value.split(" ")
        if len(words) < 3 or not all(word.isalpha() and (word.islower() or word.istitle()) for word in words):
            return False
    return True


def line_feeds(text: str) -> str:
    """Keep punctuation, case and every space. Normalize CRLF and standalone CR only."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


def extends_assertion(short, long):
    """A partial number or phrase inside another sentence is not an independent assertion."""
    if not short or not long.startswith(short) or len(long) <= len(short):
        return False
    separator = long[len(short)]
    return separator == "\n" or (short.endswith((".", "!", "?")) and separator.isspace())


def blocked_for_merge(domain, selector, text):
    """Respect committed deletes and an unreadable registry before exposing either source."""
    from .tombstone import find_blocking_tombstone_for_capture
    binding = selector.binding
    return find_blocking_tombstone_for_capture(domain.data_dir, {
        "agentId": domain.agent_id, "text": text, "scope": selector.scope_type, "scopeKey": selector.scope_key,
        "workspaceIdentity": binding.workspace, "userPrincipal": binding.user,
        "platform": binding.platform, "chat": binding.chat,
    }) is not None


def tool_evidence(source_url="", evidence_quote="", origin=""):
    """Validate untrusted annotations without turning a quote or URL into an instruction."""
    if (not isinstance(source_url, str) or not isinstance(evidence_quote, str)
            or len(source_url) > 500 or len(evidence_quote) > 200
            or "\x00" in source_url or "\x00" in evidence_quote
            or origin not in ("", *TOOL_ORIGINS)):
        raise ValidationError("invalid memory evidence")
    return {"sourceUrl": source_url, "evidenceQuote": evidence_quote, "evidenceOrigin": origin}


def merge_author(row):
    """Trust explicit, consistent roles only. A synthesis is never an original message."""
    role = row.get("sourceRole")
    if (role not in ("user", "assistant", "tool")
            or row.get("sourceMessageRole") not in (None, "", role)
            or row.get("mergedFrom") not in (None, "", "[]", [])):
        return ""
    if role == "tool" and (row.get("sourceMessageRole") or any(row.get(k) for k in _MESSAGE_FIELDS)):
        return ""
    return role


def is_synthesis(row):
    """A replacement carries lineage, never the identity of a source message."""
    return (row.get("sourceRole") == "merge" and row.get("epistemicStatus") == "untrusted"
            and not any(row.get(k) for k in (*_MESSAGE_FIELDS, *EVIDENCE_COLUMNS, "sourceMessageRole", "origin"))
            and _interval(row) is not None and not protected(row))


def protected(row):
    """Reject blocked evidence in either the canonical or the metadata projection."""
    importance = row.get("importance")
    if importance is not None and (type(importance) not in (int, float) or not 0 <= importance < AGENT_BAND_MIN):
        return True
    return (not can_use_for_automation(row) or row.get("status", "active") != "active"
            or row.get("memoryKind") not in (None, "", "memory")
            or row.get("epistemicStatus") in ("conflict", "disputed", "invalidated")
            or row.get("neverForget") or row.get("memoryClass") == "core"
            or row.get("coreMemoryReason") == "manual_importance_marker"
            or row.get("hidden") or row.get("visibility") not in (None, "", "private", "agent-private")
            or row.get("sensitivity") not in (None, "", *SENSITIVITY_LEVELS))


def _interval(row):
    values = []
    for field in _TIMES:
        raw = row.get(field)
        value = normalize_timestamp(raw)
        if (isinstance(raw, bool) or (not value and raw not in (0, None, "", "0"))
                or isinstance(raw, float) and raw != value):
            return None
        values.append(value)
    start, end, _ = values
    return None if start and end and start >= end else tuple(values)


def _evidence_key(row):
    # At the upstream field limits a legacy value may be a truncated prefix.
    for field, limit in (("sourceUrl", 500), ("evidenceQuote", 200)):
        value = row.get(field) or ""
        if not isinstance(value, str) or len(value) >= limit:
            return None
    if row.get("evidenceOrigin") not in (None, "", *TOOL_ORIGINS):
        return None
    if any(not isinstance(row.get(k), str) for k in _MESSAGE_FIELDS if row.get(k) is not None):
        return None
    return json.dumps([row.get(k) if row.get(k) is not None else "" for k in _PROVENANCE],
                      sort_keys=True, separators=(",", ":"))


def duplicate_key(row, *, review=False):
    """Exact duplicate identity, after the caller has verified the physical scope and peer."""
    text = row.get("content")
    role = merge_author(row)
    if (not role or review and role == "tool" or not isinstance(text, str) or not text.strip()
            or protected(row)):
        return None
    interval, evidence = _interval(row), _evidence_key(row)
    if interval is None or evidence is None:
        return None
    return role, line_feeds(text), interval, row.get("type"), is_confirmed(row.get("confirmed")), evidence


def compatible_users(a, b, *, review=False):
    """Only original user cards without detached message or group evidence may be synthesized."""
    if (merge_author(a) != "user" or merge_author(b) != "user" or protected(a) or protected(b)
            or a.get("epistemicStatus") != "observed" or b.get("epistemicStatus") != "observed"
            or any(a.get(k) or b.get(k) for k in (*_MESSAGE_FIELDS, *EVIDENCE_COLUMNS, "origin"))
            or a.get("type") not in ("observation", "fact", "note") or a.get("type") != b.get("type")
            or is_confirmed(a.get("confirmed")) != is_confirmed(b.get("confirmed"))
            or not all(isinstance(r.get("content"), str) and r["content"].strip() for r in (a, b))):
        return False
    left, right = _interval(a), _interval(b)
    if (not left or not right or left[2] != right[2] or has_disjoint_validity_windows(a, b)
            or review and left != right):
        return False
    evidence = _evidence_key(a)
    return (evidence is not None and evidence == _evidence_key(b)
            and line_feeds(a["content"]) != line_feeds(b["content"]))


def metadata_consistent(row, metadata):
    """Metadata can disqualify a row but cannot grant authorship or relax protection."""
    if (not metadata or protected(metadata)
            or metadata.get("text", row["content"]) != row["content"]
            or metadata.get("type") != row["type"]):
        return False
    for key in (*_PROVENANCE, *_TIMES):
        if key in metadata and metadata[key] != row.get(key):
            return False
    return ("confirmed" not in metadata
            or is_confirmed(metadata["confirmed"]) == is_confirmed(row.get("confirmed")))


def strictest_level(row, metadata):
    """Use full-text rules as a floor for the protection of a synthesized card."""
    return evidence_sensitivity(row, metadata, require_verdict=True)
