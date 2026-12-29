"""Fail-safe deterministic critical-memory classification."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from .valid_time import is_entry_live, normalize_timestamp
from .memory_kind import memory_card, wiki_entry
from typing import Any

from .critical_review import keyword_eligible


CRITICAL_TYPES = frozenset({
    "critical",  # Native rule signal without a model-assigned category.
    "person",
    "beziehung",
    "geburtstag",
    "geld_konto",
    "gesundheit",
    "zugang_passwort",
})
NON_CRITICAL_TYPE = "note"


def is_confirmed(value: Any) -> bool:
    """Return whether a card uses one of the supported confirmed values."""
    if value is True or value == 1:
        return True
    if isinstance(value, str):
        return value.strip().lower() in {"true", "1"}
    return False


_WITHHELD = frozenset({
    "pending_review", "demoted", "invalidated", "pruned", "tombstoned",
    "deleted", "archived", "superseded",
})


def is_pending_critical_review(row: Mapping[str, Any]) -> bool:
    """Derive the decision from the authoritative card, never a delivery receipt."""
    return str(row.get("type") or "") in CRITICAL_TYPES and not is_confirmed(row.get("confirmed"))


def reviewable_memory(row: Mapping[str, Any], now: int, *, automatic: bool = False) -> bool:
    """Require a live, undecided memory. A disputed claim is for human inspection only."""
    return (memory_card(row)
            and row.get("status", "active") == "active"
            and not is_confirmed(row.get("confirmed"))
            and not row.get("hardDeleted") and not is_dream_card(row)
            and is_entry_live(row, now)
            and str(row.get("epistemicStatus") or "").strip().lower() not in
            ({"invalidated", "disputed"} if automatic else {"invalidated"}))


def is_withheld_from_recall(row: Mapping[str, Any] | None) -> bool:
    """Apply hard exclusions before ranking, adding derived evidence or rendering."""
    if not isinstance(row, Mapping):
        return True
    status = str(row.get("status") or row.get("plur1bus_status") or "").strip().lower()
    return (row.get("hardDeleted") is True or status in _WITHHELD
            or str(row.get("epistemicStatus") or "").strip().lower() == "invalidated"
            or is_pending_critical_review(row))


def can_use_for_automation(row: Mapping[str, Any]) -> bool:
    """Keep disputed evidence inspectable but out of merges, summaries and promotions."""
    return (not is_withheld_from_recall(row) and not wiki_entry(row)
            and str(row.get("status") or row.get("plur1bus_status") or "").strip().lower() != "conflict"
            and str(row.get("epistemicStatus") or "").strip().lower() != "disputed")


def critical_decision_clause() -> str:
    """Lance supports canonical Bool and legacy integer and text confirmations."""
    return "lower(trim(CAST(confirmed AS VARCHAR))) IN ('1', 'true')"


def critical_recall_clause(fields) -> str:
    """Keep pending rows from consuming an ANN or lexical candidate slot."""
    if "type" not in fields:
        return ""
    types = ", ".join(f"'{name}'" for name in sorted(CRITICAL_TYPES))
    decision = f" OR {critical_decision_clause()}" if "confirmed" in fields else ""
    return f"(type IS NULL OR type NOT IN ({types}){decision})"


_CRITICAL_PATTERNS = (
    r"\b(never forget|nie vergessen|unbedingt merken)\b",
    r"\b(emergency|notfall|lebenswichtig|critical|kritisch)\b",
)

_SECRET_LABEL = (
    r"(?:password|passwort|api[-_ ]?key|access[-_ ]?token|refresh[-_ ]?token|"
    r"token|secret|zugangs?code|wiederherstellungsschl(?:ü|ue)ssel)"
)
_SECRET_ASSIGNMENT_RE = re.compile(
    rf"(?<![\w]){_SECRET_LABEL}(?![\w])\s*"
    rf"(?:(?P<assignment>[:=])\s*|"
    rf"(?P<strong_copula>lautet|equals)\b\s*:?\s*|"
    rf"(?P<weak_copula>ist|is)\b\s*:?\s*)"
    rf"(?P<value>\"[^\"\r\n]{{1,512}}\"|'[^'\r\n]{{1,512}}'|[^\s,;]{{1,512}})",
    re.IGNORECASE,
)
_DIRECT_SECRET_VALUE_RES = (
    re.compile(r"\bsk-[A-Za-z0-9_-]{12,}\b"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}\b"),
    re.compile(r"\bxox[baprs]-[A-Za-z0-9-]{12,}\b", re.IGNORECASE),
    re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b"),
)
_BEARER_SECRET_RE = re.compile(
    r"\bBearer\s+(?P<value>[A-Za-z0-9_+=./-]{8,})(?=$|[\s,;])",
    re.IGNORECASE,
)
_CONNECTION_SECRET_RE = re.compile(
    r"\b[a-z][a-z0-9+.-]*://[^/\s:@]+:(?P<value>[^@\s/]+)@[^/\s]+",
    re.IGNORECASE,
)
_NON_SECRET_VALUES = frozenset({
    "absent",
    "configured",
    "empty",
    "fehlt",
    "gesetzt",
    "leer",
    "missing",
    "nicht",
    "noch",
    "none",
    "null",
    "optional",
    "required",
    "redacted",
    "masked",
    "hidden",
    "placeholder",
    "provided",
    "set",
    "unset",
    "unavailable",
    "unknown",
    "unbekannt",
})
_SECRET_PLACEHOLDER_RE = re.compile(
    r"^(?:"
    r"<[^>]*>|\[[^\]]*\]|\$\{[^}]+\}|\{\{?[^}]+\}\}?|"
    r"[*xX•._-]{4,}|(?:redacted|masked|hidden|placeholder|tbd|todo)|"
    r"(?:your|my|the)[-_ ]?(?:password|token|secret|api[-_ ]?key)(?:[-_ ]?here)?|"
    r"(?:enter|insert|replace)[-_ ]+(?:password|token|secret|api[-_ ]?key)(?:[-_ ]+here)?"
    r")$",
    re.IGNORECASE,
)


def _has_credible_weak_secret_syntax(value: str) -> bool:
    """Require syntax unlikely to be a free-form copular state description."""
    has_lower = any(char.islower() for char in value)
    has_upper = any(char.isupper() for char in value)
    has_digit = any(char.isdigit() for char in value)
    if value.isdigit():
        return len(value) >= 4
    if has_digit and (has_lower or has_upper):
        return len(value) >= 6
    return has_lower and has_upper and len(value) >= 8


def _is_concrete_secret_value(raw_value: str, *, weak_copula: bool = False) -> bool:
    """Reject state words, masks, and configuration placeholders."""
    raw = raw_value.strip()
    quoted = len(raw) >= 2 and raw[0] in "\"'" and raw[-1] == raw[0]
    value = (raw[1:-1] if quoted else raw).rstrip(".!?")
    if len(value) < 4 or value.casefold() in _NON_SECRET_VALUES:
        return False
    if _SECRET_PLACEHOLDER_RE.fullmatch(value) is not None:
        return False
    return not weak_copula or quoted or _has_credible_weak_secret_syntax(value)


def _contains_concrete_secret(text: str) -> bool:
    """Require a concrete credential value, not a credential-related word."""
    if any(pattern.search(text) for pattern in _DIRECT_SECRET_VALUE_RES):
        return True
    bearer = _BEARER_SECRET_RE.search(text)
    if bearer is not None and _is_concrete_secret_value(bearer.group("value")):
        return True
    connection = _CONNECTION_SECRET_RE.search(text)
    if connection is not None and _is_concrete_secret_value(connection.group("value")):
        return True
    return any(
        _is_concrete_secret_value(
            match.group("value"),
            weak_copula=match.group("weak_copula") is not None,
        )
        for match in _SECRET_ASSIGNMENT_RE.finditer(text)
    )


def is_dream_card(record: dict[str, Any]) -> bool:
    """Dream provenance always excludes a card from critical review."""
    return record.get("origin") == "dream" or record.get("memoryClass") == "dream"


def _normalized_content(record: dict[str, Any]) -> str:
    """Normalize content like the upstream whole/chunk coverage check."""
    text = str(record.get("content") or record.get("text") or "").lower()
    return re.sub(r"\s+", " ", re.sub(r"[^\w\s]|_", " ", text, flags=re.UNICODE)).strip()


def _chunk_source(record: Mapping[str, Any]) -> tuple:
    return tuple(str(record.get(key) or "") for key in (
        "sourceTurnId", "sourceMessageId", "sourceRole", "sourceMessageRole", "agentId",
        "scopeKey", "scopeType", "scope", "workspaceIdentity", "workspaceId", "workspaceKey",
        "ownerUser", "ownerUserId", "ownerPlatform", "chatScope", "storedBy", "account",
        "sessionId", "ownerKey", "speakerId", "groupSpeakerId", "speakerKey", "groupSpeakerKey",
    )) + (json.dumps(record.get("aclBindings"), sort_keys=True, default=str),)


def covered_chunks(records: list[dict[str, Any]]) -> dict[str, str]:
    """Map a chunk to a unique, same-author, same-scope whole message."""
    groups: dict[str, list[dict[str, Any]]] = {}
    wholes: dict[tuple, list[dict[str, Any]]] = {}
    for record in records:
        turn = record.get("sourceTurnId")
        if (not isinstance(turn, str) or not turn or not record.get("id")
                or record.get("status", "active") != "active" or is_dream_card(record)
                or not can_use_for_automation(record)):
            continue
        group_id = record.get("chunkGroupId")
        if group_id:
            groups.setdefault(str(group_id), []).append(record)
        else:
            wholes.setdefault(_chunk_source(record), []).append(record)
    covered: dict[str, str] = {}
    for parts in groups.values():
        source = _chunk_source(parts[0])
        if any(_chunk_source(part) != source for part in parts):
            continue
        texts = [value for part in parts if (value := _normalized_content(part))]
        if not texts:
            continue
        matches = []
        for whole in wholes.get(source, []):
            text = _normalized_content(whole)
            if sum(value in text for value in texts) * 2 >= len(texts):
                matches.append(str(whole["id"]))
        if len(matches) == 1:
            covered.update((str(part["id"]), matches[0]) for part in parts)
    return covered


def find_covered_chunk_ids(records: list[dict[str, Any]]) -> set[str]:
    """Only an unambiguous whole can substitute for classifying a chunk."""
    return set(covered_chunks(records))


def classify_critical(
    text: str,
    metadata: dict[str, Any],
    source_role: str = "user",
    *,
    status: str = "active",
) -> dict[str, Any]:
    """Classify critical-push eligibility without exposing secret-like content.

    Ein bloßer Schlüsselwort-Treffer zählt nur für geeignete Quellen (``user``,
    ``correction``, ``obsidian``, ``note`` …). Assistentenantworten wie
    „Dein API-Key ist nicht konfiguriert." werden weiterhin gespeichert, lösen
    aber keinen Critical-Push aus — ``neverForget`` und echte Importance-Signale
    bleiben unabhängig von der Quelle wirksam.
    """
    # Classification may be invoked from an asynchronous capture path.  A
    # non-active record is never eligible for a new critical-review proposal.
    if str(status or "active") != "active" or is_dream_card(metadata) or not can_use_for_automation(metadata):
        return {
            "eligible": False,
            "reason": "not_critical",
            "importance": float(metadata.get("importance") or 0),
            "requiresReview": False,
            "suppressContent": False,
            "sourceRole": str(source_role or ""),
        }
    value = str(text or "")
    importance = float(metadata.get("importance") or 0)
    never_forget = bool(metadata.get("neverForget"))
    matched = [
        pattern
        for pattern in _CRITICAL_PATTERNS
        if re.search(pattern, value, re.IGNORECASE)
    ]
    secret_like = _contains_concrete_secret(value)
    keyword_signal = (bool(matched) or secret_like) and keyword_eligible(source_role)
    eligible = never_forget or importance >= 0.9 or keyword_signal
    reason = (
        "never_forget"
        if never_forget
        else "high_importance"
        if importance >= 0.9
        else "explicit_critical_language"
        if keyword_signal
        else "not_critical"
    )
    return {
        "eligible": eligible,
        "reason": reason,
        "importance": importance,
        "requiresReview": eligible,
        "suppressContent": secret_like,
        "sourceRole": str(source_role or ""),
    }


def local_day_key(value, time_zone=None):
    """Calendar day in an operator-specified IANA zone, otherwise the host's local zone."""
    try:
        zone = ZoneInfo(time_zone) if isinstance(time_zone, str) and time_zone else None
    except (ValueError, ZoneInfoNotFoundError):
        zone = None
    if not isinstance(value, datetime):
        stamp = normalize_timestamp(value)
        if not stamp:
            return None
        value = datetime.fromtimestamp(stamp / 1000, timezone.utc)
    return value.astimezone(zone).date().isoformat()


def push_options(config):
    """Bound the native repair window independently of the daily notification quota."""
    raw = config.get("criticalPush", {})
    block = raw if isinstance(raw, dict) else {}
    def limit(key, default, minimum, maximum):
        value = block.get(key)
        return min(maximum, max(minimum, value)) if type(value) is int else default
    return {
        "enabled": raw is not False and block.get("enabled", True) is True,
        "maxPerDay": limit("maxPerDay", 3, 0, 500),
        "maxCardsPerRun": limit("maxCardsPerRun", 100, 1, 500),
        "lookbackHours": limit("lookbackHours", 24, 1, 168),
        "timezone": config.get("timezone"),
    }


def push_count(entries, now, zone, *, delivered=False, pending_ids=None):
    """Count actual sends and unresolved attempts once, plus unused open proposals."""
    day = local_day_key(now, zone)
    latest = {}
    spent = set()
    for entry in entries:
        key = str(entry.get("id") or "").lower()
        if not key:
            continue
        latest[key] = entry
        if entry.get("notifiedAt") and local_day_key(entry.get("attemptedAt") or entry["notifiedAt"], zone) == day:
            spent.add(key)
    for key, entry in latest.items():
        if entry.get("status") != "pending_review":
            continue
        if entry.get("deliveryState") in ("sending", "unknown"):
            if local_day_key(entry.get("attemptedAt"), zone) == day:
                spent.add(key)
        elif (not delivered and not entry.get("notifiedAt") and (pending_ids is None or key in pending_ids)
              and local_day_key(entry.get("createdAt"), zone) == day):
            spent.add(key)
    return len(spent)
