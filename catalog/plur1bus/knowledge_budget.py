"""Pure limits, Markdown checks and card verification for KNOWLEDGE.md edits."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import logging
import math
import re

from .feature_models import display_model
from .llm_cache import normalize_stop_reason

DEFAULT_CAP = 32_000
MIN_USEFUL_BATCH = 8
_HEADROOM = 1_500
# The upstream estimator budgets two UTF-16 code units per token plus 15%.
_UNITS_PER_TOKEN = 2 / 1.15


def units(text: str) -> int:
    """Count characters in the same units as the JavaScript engine."""
    return len(text.encode("utf-16-le")) // 2


def valid_knowledge_cap(value: object) -> bool:
    """Accept only authored integral limits."""
    return type(value) is int and 4_000 <= value <= 128_000


def resolve_knowledge_fallbacks(schicht15: Mapping | None, agent_id: str | None = None) -> list[str]:
    """An explicit agent list replaces the global order, including the empty list."""
    settings = schicht15 if isinstance(schicht15, Mapping) else {}
    agents = settings.get("agents")
    row = agents.get(agent_id) if agent_id and isinstance(agents, Mapping) else None
    values = row if isinstance(row, Mapping) and "knowledgeFallbackModels" in row else settings
    raw = values.get("knowledgeFallbackModels")
    return list(dict.fromkeys(name for name in raw if display_model(name))) if isinstance(raw, list) else []


def resolve_knowledge_budget(schicht15: Mapping | None, agent_id: str | None = None) -> dict:
    """Resolve a per-agent limit, the global limit or the fallback for an invalid leaf."""
    settings = schicht15 if isinstance(schicht15, Mapping) else {}
    agents = settings.get("agents")
    row = agents.get(agent_id) if agent_id and isinstance(agents, Mapping) else None
    own = isinstance(row, Mapping) and "knowledgeMaxTokens" in row
    source, values = ("agent", row) if own else ("global", settings)
    cap = values.get("knowledgeMaxTokens")
    if valid_knowledge_cap(cap):
        return {"cap": cap, "source": source}
    if "knowledgeMaxTokens" in values:
        logging.getLogger(__name__).warning("Invalid %s knowledgeMaxTokens, using %d", source, DEFAULT_CAP)
    return {"cap": DEFAULT_CAP, "source": "default"}


def compaction_limits(cap: int = DEFAULT_CAP) -> tuple[int, int, int]:
    """Return body capacity, inclusive trigger and target in characters."""
    capacity = max(0, math.floor((cap - _HEADROOM) * _UNITS_PER_TOKEN))
    return capacity, math.ceil(capacity * 0.85), round(capacity * 0.60)


def fit_batch(body_chars: int, cards: Sequence[int], *, note_chars: int = 0, cap: int = DEFAULT_CAP) -> int:
    """Count the largest prefix that fits, including newlines between cards."""
    remaining = compaction_limits(cap)[0] - max(body_chars, 0) - max(note_chars, 0)
    for i, size in enumerate(cards):
        remaining -= max(0, size) + (1 if i else 0)
        if remaining < 0:
            return i
    return len(cards)


def plan_batch(body_chars: int, cards: Sequence[int], *, note_chars: int = 0,
               cap: int = DEFAULT_CAP) -> tuple[int, bool]:
    """Size one initial batch. After pre-compaction refit once without another trigger."""
    fitted = fit_batch(body_chars, cards, note_chars=note_chars, cap=cap)
    minimum = min(MIN_USEFUL_BATCH, len(cards))
    trigger = compaction_limits(cap)[1]
    return fitted, body_chars > 0 and (body_chars >= trigger or fitted < minimum)


def max_tokens(body: str, *, cap: int = DEFAULT_CAP, extra_chars: int = 0, floor: int = 3000) -> int:
    """Scale a request to the existing body and new entries."""
    needed = math.ceil((units(body) + max(0, extra_chars)) / _UNITS_PER_TOKEN) + _HEADROOM
    return min(cap, max(floor, needed))


def timeout_seconds(tokens: int) -> float:
    """Budget 25 ms per output token, between thirty seconds and fifteen minutes."""
    return min(900, max(30, tokens * 0.025))


_FENCE = re.compile(r"^\s*```[\w-]*[ \t]*\r?\n(.*?)\r?\n[ \t]*```\s*$", re.S)
_HEADING = re.compile(r"^[ \t]{0,3}#{1,6}[ \t]+\S", re.M)
_BULLET = re.compile(r"^[ \t]*[-*+][ \t]+\S", re.M)
_REFUSAL = re.compile(
    r"^\s*(?:I\s+(?:can['’]?t|cannot|can\s+not|am\s+(?:unable|not\s+able)|won['’]?t|apologi[sz]e)"
    r"|I['’]m\s+(?:sorry|unable|not\s+able)|Sorry|Unfortunately|Ich\s+(?:kann|könnte|darf|bin\s+nicht\s+in\s+der\s+Lage)"
    r"|Leider|Entschuldigung)\b", re.I)
_BULLET_STUB = re.compile(r"\s*[-*+]\s*(?:\*\*)?\d{0,4}(?:-\d{0,2}){0,2}(?:\*\*)?:?\s*")
_RULE = re.compile(r"\s*([-*_])(?:\s*\1){2,}\s*")


def strip_fence(text: str) -> str:
    """Remove a complete outer Markdown fence, preserving inner code samples."""
    match = _FENCE.fullmatch(text)
    return match[1] if match else text


def _stub(line: str) -> bool:
    return bool(_BULLET_STUB.fullmatch(line) and not _RULE.fullmatch(line))


def drop_incomplete_tail(body: str) -> str:
    """Drop old bullet stubs only. An unclosed bold marker might be authored text."""
    prefix, _, tail = body.rstrip().rpartition("\n")
    return prefix.rstrip() if _stub(tail) else body


def _refusal(before: str, text: str) -> bool:
    if _REFUSAL.match(text):
        return True
    if not (_HEADING.search(before) or _BULLET.search(before)):
        return False
    if not (_HEADING.search(text) or _BULLET.search(text)):
        return True
    return bool((_HEADING.match(before) or _BULLET.match(before))
                and not (_HEADING.match(text) or _BULLET.match(text)))


def assess_result(body: str, response: str, *, stop: str | None = None, output_tokens: int | None = None,
                  limit: int = 0, compact: bool = False, pre: bool = False, cap: int = DEFAULT_CAP) -> str | None:
    """Return an explicit rejection reason or None for a complete, structurally sound edit."""
    before, text = body.strip(), strip_fence(response).strip()
    stop = normalize_stop_reason(stop)
    if stop == "length":
        return "stop-reason-length"
    if stop == "refusal":
        return "refusal"
    if stop and stop != "stop":
        return "unexpected-stop"
    if not text:
        return "empty"
    usage = type(output_tokens) in (int, float) and 0 <= output_tokens < math.inf and limit > 0
    if not stop and usage and output_tokens >= 0.98 * limit:
        return "output-at-limit"
    if _refusal(before, text):
        return "refusal"
    tail = text.rpartition("\n")[2]
    if _stub(tail) or (_BULLET.match(tail) and tail.count("**") % 2 and not _RULE.fullmatch(tail)
                       and (compact or tail.strip() != before.rpartition("\n")[2].strip())):
        return "incomplete-last-line"
    old, new = units(before), units(text)
    if not compact:
        return "shorter-than-before" if new < old * (0.60 if stop or usage else 0.85) else None
    if new >= old * (0.98 if pre else 0.90):
        return "not-shorter"
    capacity, _, target = compaction_limits(cap)
    if new < (target / 2 if old > capacity else old * 0.35):
        return "collapsed"
    bullets = len(_BULLET.findall(before))
    if bullets >= 20 and len(_BULLET.findall(text)) < max(3, bullets // 10):
        return "refusal"
    if _HEADING.search(before) and not _HEADING.search(text):
        return "lost-headings"
    return None


_STOPWORDS = frozenset("""
    werden wurde wurden nicht dieser diese dieses haben einer einen sollte können konnte wieder jedoch
    bereits sowie immer damit dafür dabei because should would about there their which wollen müssen
""".split())


def integrated(body: str, card: str) -> bool:
    """Require distinctive words alongside shared dates. Short cards need a literal match."""
    haystack, lower = body.lower(), card.lower()
    numbers = list(dict.fromkeys(re.findall(r"\d[\d.,:/-]*\d", lower)))[:3]
    terms = dict.fromkeys(word for word in re.findall(r"[^\W\d_]{6,}", lower) if word not in _STOPWORDS)
    words = list(dict.fromkeys(word[:6] if len(word) > 7 else word
                               for word in sorted(terms, key=len, reverse=True)))[:6 - len(numbers)]
    total = len(numbers) + len(words)
    if not total:
        return bool(lower.strip()) and " ".join(lower.split()) in " ".join(haystack.split())
    required = total if total <= 2 else math.ceil(total / 2)
    found_words = sum(word in haystack for word in words)
    return (not words or found_words > 0) and found_words + sum(n in haystack for n in numbers) >= required
