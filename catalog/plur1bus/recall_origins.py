"""Keep the original captured message ahead of redundant child fragments."""
from datetime import datetime, timezone
import math
import re

from .valid_time import has_disjoint_validity_windows, normalize_timestamp
from .validation import ValidationError, safe_memory_id
from .query_refinement import fallback_keywords


_RELATIVE_TIME_NOTE = (
    'RELATIVE TIME: Words inside a memory such as "yesterday", "last week", '
    '"next month", "gestern" or "letzte Woche" refer to its created-at time, '
    'not to today.'
)
_LIST_MARKER = re.compile(r"^[ \t]*(?:[-*•]|\d+[.)])[ \t]+", re.MULTILINE)
_MILLISECONDS_PER_DAY = 86_400_000
VOLATILE_STATE_NOTE = (
    "STATE AS OF: Words like aktuell/derzeit/läuft/live/latest/currently inside a record describe the "
    "state on its [Stand …] date (when the record was noted), not today. Do not present such a state "
    "as current without a live check."
)
_STATE_MARKER = re.compile(
    r"\b(?:aktuell(?:e[mnrs]?)?|derzeit(?:ig(?:e[mnrs]?)?)?|momentan(?:e[mnrs]?)?|"
    r"zurzeit|jetzt|gerade|läuft|laeuft|live|currently|now running|latest)\b", re.I,
)
_STATE_VALUE = re.compile(
    r"(?<![\w.])v?\d+(?:\.\d+){1,3}(?!\d)|"
    r"\b(?:claude|opus|sonnet|haiku|gpt|gemini|kimi|qwen|llama|mistral|deepseek|grok|glm|nemotron)(?![^\W\d_])", re.I,
)
_STATE_DATE = re.compile(
    r"(?<![\d.])(?:0?[1-9]|[12]\d|3[01])\.(?:0?[1-9]|1[0-2])\.(?:19|20)\d{2}(?!\d)|"
    r"(?<![\d.])(?:0?[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.(?!\d)|"
    r"\b(?:19|20)\d{2}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b|"
    r"\bStand\b|(?i:\bas of\b|\b\d{1,2}\.\s*(?:Januar|Februar|März|April|Mai|Juni|Juli|August|"
    r"September|Oktober|November|Dezember)\b|\b(?:January|February|March|April|May|June|July|"
    r"August|September|October|November|December)\s+\d{1,2}\b)",
)
_QUOTE = re.compile(r'„[^“”"\n]{0,400}[“”"]|"[^"\n]{0,400}"|«[^»\n]{0,400}»|»[^«\n]{0,400}«|“[^”\n]{0,400}”|`[^`\n]{0,400}`')


def _comparable_text(row):
    """Normalize whitespace and list markers, keeping all semantic text."""
    return " ".join(_LIST_MARKER.sub("", str(row.get("content") or "")).casefold().split())


def _origin(row):
    return (row.get("_namespace"), row.get("agentId"), row.get("scopeKey"), row.get("sessionId"), row.get("sourceRole"),
            str(row.get("sourceTurnId") or "").strip())


def prefer_whole_rows(rows, hydrated=()):
    """Promote a proven same-scope original to its first matching child's rank."""
    originals = {}
    for row in (*rows, *hydrated):
        origin = _origin(row)
        if origin[-1] and not str(row.get("chunkGroupId") or "").strip():
            originals.setdefault(origin, []).append((row, _comparable_text(row)))
    result, emitted = [], set()
    for row in rows:
        origin = _origin(row)
        if origin[-1] and str(row.get("chunkGroupId") or "").strip():
            part = _comparable_text(row)
            if part:
                row = next((whole for whole, text in originals.get(origin, [])
                            if f" {part} " in f" {text} "
                            and not has_disjoint_validity_windows(whole, row)), row)
        marker = (row.get("_namespace"), row.get("id") or id(row))
        if marker not in emitted:
            emitted.add(marker)
            result.append(row)
    return result


def additional_recall_rows(primary, candidates, *, group_cap=2, namespace=None):
    """Keep supplements additive across every read path, including late lens hits."""
    from .adaptive_width import recall_group
    from collections import Counter
    result = []
    known = set()
    prior = []
    groups = Counter()

    def index(row):
        known.add((row.get("_namespace") or namespace, row.get("id")))
        group = recall_group(row)
        if group:
            groups[group] += 1
        prior.append((_origin(row), _comparable_text(row), row))

    for row in primary:
        index(row)
    for row in candidates:
        if not row.get("id") or (row.get("_namespace") or namespace, row["id"]) in known:
            continue
        if namespace and not row.get("_namespace"):
            row = dict(row, _namespace=namespace)
        group = recall_group(row)
        if group and groups[group] >= group_cap:
            continue
        origin, text = _origin(row), _comparable_text(row)
        if text and any(
            other_text and (text == other_text or
                            (origin[-1] and origin == other_origin and
                             (f" {text} " in f" {other_text} " or f" {other_text} " in f" {text} ")))
            and not has_disjoint_validity_windows(other, row)
            for other_origin, other_text, other in prior
        ):
            continue
        result.append(row)
        index(row)
    return result


def _turn_part_key(row):
    if (row.get("chunkGroupId") or row.get("type") == "dream" or row.get("memoryClass") == "dream"
            or row.get("sourceRole") not in {"user", "assistant"}):
        return None
    try:
        turn = safe_memory_id(row.get("sourceTurnId"))
    except ValidationError:
        return None
    origin = tuple(row.get(key) for key in ("_namespace", "agentId", "scopeKey", "sessionId", "sourceRole"))
    if not all(isinstance(value, str) and value for value in origin):
        return None
    observed = normalize_timestamp(row.get("versionCreatedAt")) or normalize_timestamp(row.get("createdAt"))
    if not observed:
        return None
    bindings = tuple(row.get(key) for key in ("scopeType", "ownerKey", "workspaceIdentity", "ownerPlatform", "ownerUser", "chatScope"))
    if not all(value is None or isinstance(value, str) for value in bindings):
        return None
    acl = row.get("aclBindings")
    if acl is not None and (not isinstance(acl, dict) or not all(isinstance(key, str) and isinstance(value, str)
                                                                for key, value in acl.items())):
        return None
    return (*origin, *bindings, tuple(sorted((acl or {}).items())), turn, observed // _MILLISECONDS_PER_DAY,
            normalize_timestamp(row.get("validFrom")), normalize_timestamp(row.get("validUntil")))


def merge_turn_parts(rows):
    """Fold a proven turn and speaker into its best-ranked prompt entry."""
    groups = {}
    for rank, row in enumerate(rows):
        key = _turn_part_key(row)
        if key is not None:
            groups.setdefault(key, []).append(rank)
    replacements, absorbed = {}, set()
    for ranks in groups.values():
        if len(ranks) < 2:
            continue
        parts = []
        for rank in sorted(ranks, key=lambda index: (normalize_timestamp(rows[index].get("createdAt")), index)):
            text = str(rows[rank].get("content") or "")
            comparable = " ".join(text.casefold().split())
            if comparable and not any(f" {comparable} " in f" {prior} " for _, prior in parts):
                parts = [(part, prior) for part, prior in parts if f" {prior} " not in f" {comparable} "]
                parts.append((text, comparable))
        content = "\n\n".join(text for text, _ in parts)
        if content and len(content) <= 60_000:
            replacements[ranks[0]] = dict(rows[ranks[0]], content=content)
            absorbed.update(ranks[1:])
    return [replacements.get(rank, row) for rank, row in enumerate(rows) if rank not in absorbed]


def annotate_volatile_state(text, row, now_ms, config, timezone_name="UTC"):
    """Date old operational-state phrases in the prompt using capture time alone."""
    options = config if isinstance(config, dict) else {}
    if config is False or options.get("enabled") is False:
        return text, False
    observed = normalize_timestamp(row.get("versionCreatedAt")) or normalize_timestamp(row.get("createdAt"))
    age = options.get("minAgeDays", 2)
    if type(age) not in {int, float} or not 0 <= age < math.inf:
        age = 2
    if not observed or now_ms - observed < age * _MILLISECONDS_PER_DAY:
        return text, False
    cap = options.get("maxPerRecord", 2)
    cap = min(10, cap) if type(cap) is int and cap >= 1 else 2
    spans = iter(_QUOTE.finditer(text))
    span = next(spans, None)
    inserts = []
    last_end = -40
    for marker in _STATE_MARKER.finditer(text):
        start, end = marker.span()
        while span is not None and span.end() <= start:
            span = next(spans, None)
        if span is not None and span.start() <= start:
            continue
        if marker[0].lower() == "latest" and start and text[start - 1] in ":@/-_.":
            continue
        value = _STATE_VALUE.search(text, end, end + 70)
        if (end - last_end < 40 or value is None or value.start() - end > 30
                or _STATE_DATE.search(text[max(0, start - 60):end + 60])):
            continue
        inserts.append(end)
        last_end = end
        if len(inserts) >= cap:
            break
    if not inserts:
        return text, False
    try:
        from .recall_calendar import local_stamp
        date = local_stamp(datetime.fromtimestamp(observed / 1000, tz=timezone.utc), timezone_name).strftime("%d.%m.%Y")
    except (OverflowError, OSError, ValueError):
        return text, False
    for end in reversed(inserts):
        text = text[:end] + f" [Stand {date}]" + text[end:]
    return text, True


def created_at_label(row, timezone_name="UTC") -> str:
    """Render only an actual capture timestamp, independent of claim validity."""
    stamp = normalize_timestamp(row.get("createdAt"))
    if not stamp:
        return ""
    try:
        from .recall_calendar import local_stamp
        moment = local_stamp(datetime.fromtimestamp(stamp / 1000, tz=timezone.utc), timezone_name)
        return f'[created-at={moment.isoformat()}]'
    except (OverflowError, OSError, ValueError):
        return ""


def relative_time_note() -> str:
    """Return the meaning of a memory record's relative dates."""
    return _RELATIVE_TIME_NOTE


CHRONOLOGICAL_SCOPE_NOTE = (
    "CHRONOLOGICAL SCOPE ORDER: Within each known source conversation, records are "
    "listed from older to newer for readability. Position and date alone are not evidence "
    "that a claim replaces an earlier one."
)


def chronological_display_order(rows: list[dict]) -> list[int]:
    """Keep scope groups in relevance order and display dated members by capture time."""
    groups = {}
    for rank, row in enumerate(rows):
        session = row.get("sessionId")
        observed = normalize_timestamp(row.get("createdAt"))
        # A standalone bucket keeps missing provenance and unknown time in
        # relevance order. Namespaces and scope keys are part of the grouping.
        key = (row.get("_namespace"), row.get("scopeKey"), row.get("chatScope"), session) if (
            observed and isinstance(session, str) and session and row.get("scopeKey")
        ) else (rank,)
        groups.setdefault(key, []).append((observed, rank))
    return [rank for bucket in groups.values() for _, rank in sorted(bucket)]


_SENTENCE_BREAK = re.compile(r"(?<=[.!?])\s+|\n\s*\n")
_WORD = re.compile(r"[^\W_]+")


def query_matched_excerpt(text: str, query: str, max_chars: int) -> str | None:
    """Prefer a bounded, source-exact passage when the opening misses useful terms."""
    if max_chars < 24 or len(text) <= max_chars:
        return None
    terms = set(fallback_keywords(query))
    if not terms:
        return None

    def matches(value: str) -> set[str]:
        return terms.intersection(_WORD.findall(value.lower()))

    prefix_matches = matches(text[:max_chars])
    start = 0
    spans = []
    for boundary in _SENTENCE_BREAK.finditer(text):
        spans.append((start, boundary.start()))
        start = boundary.end()
    spans.append((start, len(text)))
    best = None
    best_count = len(prefix_matches)
    for index, (start, end) in enumerate(spans):
        lead = "… " if start else ""
        tail = " …" if end < len(text) else ""
        if end - start + len(lead) + len(tail) > max_chars:
            continue
        covered = matches(text[start:end])
        if len(covered) <= best_count or not covered - prefix_matches:
            continue
        best, best_count = index, len(covered)
    if best is None:
        return None
    start, end = spans[best]
    lead = "… " if start else ""
    # Prefer the following sentence, which often holds the answer or value.
    for _, following_end in spans[best + 1:]:
        if following_end - start + len(lead) + (2 if following_end < len(text) else 0) > max_chars:
            break
        end = following_end
    return lead + text[start:end] + (" …" if end < len(text) else "")


def recall_text(row, position, full_text=False):
    """Top three hits stay complete; every shortened lower hit is labeled."""
    text = str(row.get("content") or "")
    if full_text or position < 3 or len(text) <= 2000:
        return text
    return text[:2000] + " [gekürzt]"
