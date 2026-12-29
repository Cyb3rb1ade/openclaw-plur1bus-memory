"""Parse only unambiguous replies to a PLUR1BUS Critical Push.

This module deliberately has no Hermes hook integration.  A caller must supply
trusted quoted-message text from a registered host API; untrusted text that
merely contains a reference line must never become a review action.
"""

from __future__ import annotations

import re
from typing import Any

from .critical_review import normalize_short_ref

MAX_REPLY_LENGTH = 200
_REF_LINE_RE = re.compile(r"^\s*(?:Referenz|Reference)\s*:\s*([0-9a-f]{5,32})(?:\.([a-z0-9_-]{22}))?\s*$", re.I | re.M)
_HEADLINES = (
    "plur1bus hat eine erinnerung als möglicherweise besonders wichtig erkannt.",
    "plur1bus recognized a memory as possibly especially important.",
)
_REJECT_RE = re.compile(
    r"ablehn(?:en|e|t)?|abgelehnt|verwerfen|verwirf|verworfen|reject(?:ed)?|dismiss(?:ed)?|declined?"
    r"|nicht hervorheben|don'?t highlight|do not highlight"
)
_ACCEPT_RE = re.compile(
    r"akzeptier(?:en|e|t)?|annehmen|angenommen|bestätig(?:en|e|t)?|übernehmen|übernommen"
    r"|hervorheben|accept(?:ed)?|approved?|confirm(?:ed)?|highlight(?:ed)?"
)
_QUANTITIES = {"alle", "alles", "allesamt", "sämtliche", "beide", "all", "both", "everything"}
_GERMAN_RE = re.compile(r"\b(akzeptier\w*|annehm\w*|angenommen|bestätig\w*|übernehm\w*|übernommen|hervorheb\w*|ablehn\w*|abgelehnt|verwerf\w*|verworfen|alle|alles|sämtliche|beide|bitte|nicht)\b", re.I)


def _squash(value: Any) -> str:
    return " ".join(str(value or "").split()).casefold()


def looks_like_critical_push(text: Any) -> bool:
    """Return whether text carries the fixed PLUR1BUS Critical-Push headline."""
    haystack = _squash(text)
    return bool(haystack and any(headline in haystack for headline in _HEADLINES))


def extract_critical_refs(text: Any, *, bound: bool = False) -> list[str]:
    """Extract unique short references from a rendered Critical Push."""
    seen: set[str] = set()
    refs: list[str] = []
    for match in _REF_LINE_RE.finditer(text if isinstance(text, str) else ""):
        ref = match.group(1).lower()
        if bound and match.group(2):
            ref += "." + match.group(2)
        normalized = normalize_short_ref(ref)
        if not normalized["ok"]:
            return []
        if normalized["value"] not in seen:
            seen.add(normalized["value"])
            refs.append(ref)
    return refs


def detect_reply_language(body: Any) -> str:
    """Return German when the reply uses German decision language, else English."""
    return "de" if _GERMAN_RE.search(body if isinstance(body, str) else "") else "en"


def parse_critical_reply_intent(body: Any, reference_count: int | None = None) -> dict[str, Any] | None:
    """Parse an explicit accept/reject decision, returning ``None`` when unsure."""
    text = body.strip() if isinstance(body, str) else ""
    if not text or len(text) > MAX_REPLY_LENGTH:
        return None
    text = _squash(text).replace("’", "'").rstrip(".!")
    text = re.sub(r"^(?:bitte|please),? ", "", text)
    words = re.sub(r",? (?:danke|bitte|please|thanks|thank you)$", "", text).split()
    quantity = None
    if words and words[0] in _QUANTITIES:
        quantity = words.pop(0)
    elif words and words[-1] in _QUANTITIES:
        quantity = words.pop()
    if quantity in {"beide", "both"} and reference_count not in {None, 2}:
        return None
    decision = " ".join(words)
    for pattern, action in ((_REJECT_RE, "reject"), (_ACCEPT_RE, "accept")):
        if pattern.fullmatch(decision):
            return {"action": action, "all": quantity is not None}
    return None


def build_critical_reply_command(*, body: Any = None, reply_to_body: Any = None) -> dict[str, Any] | None:
    """Build a review command only for an unambiguous reply to a real push."""
    if not looks_like_critical_push(reply_to_body):
        return None
    refs = extract_critical_refs(reply_to_body, bound=True)
    intent = parse_critical_reply_intent(body, len(refs))
    if not refs or intent is None or (len(refs) > 1 and not intent["all"]):
        return None
    return {
        "action": intent["action"],
        "refs": refs,
        "args": f"critical {intent['action']} {' '.join(refs)}",
        "lang": detect_reply_language(body),
    }
