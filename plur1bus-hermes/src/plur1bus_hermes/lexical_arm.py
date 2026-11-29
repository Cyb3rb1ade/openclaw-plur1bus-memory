"""Bounded, read-only BM25 candidates for automatic Hermes recall."""

from __future__ import annotations

import logging
import math
import re
import time
import unicodedata
from collections.abc import Mapping
from dataclasses import dataclass

from .query_refinement import _KEYWORD_FILLERS
from .runtime_scheduler import AdmissionRejected
from .sensitivity import SENSITIVITY_LEVELS, is_confidential
from .valid_time import has_disjoint_validity_windows


LOGGER = logging.getLogger(__name__)
LEXICAL_COLUMN = "content"
_TOKENS = re.compile(r"[^\W_]+", re.UNICODE)
_STOPWORDS = _KEYWORD_FILLERS | set("""
    und der die das den dem des ein ist war ich mit für bei aus von vom zum zur
    was wer wie hat sie wir ihr uns man nur nun the and for are was you how who
    why its his her has had not but any all can did our out she him they too yet
""".split())


@dataclass(frozen=True)
class LexicalArmConfig:
    mode: str = "off"
    top_k: int = 30
    timeout_ms: int = 2_000
    fusion: str = "slots"
    slots: int = 30
    rrf_k: int = 60
    max_terms: int = 16
    min_term_chars: int = 3
    min_arm_score: float = 0.1

    @property
    def active(self) -> bool:
        return self.mode != "off"


def normalize_lexical_arm_config(value: object) -> LexicalArmConfig:
    """Normalize the portable recall.lexicalArm contract."""
    config = value if isinstance(value, Mapping) else {}

    def bounded(key, default, minimum, maximum):
        number = config.get(key)
        if type(number) not in (int, float) or (type(number) is float and not math.isfinite(number)):
            return default
        return min(maximum, max(minimum, number))

    mode, fusion = config.get("mode"), config.get("fusion")
    return LexicalArmConfig(
        mode=mode if mode in ("off", "shadow", "on") else "off",
        top_k=int(bounded("topK", 30, 1, 100)),
        timeout_ms=int(bounded("timeoutMs", 2_000, 10, 5_000)),
        fusion=fusion if fusion in ("slots", "rrf") else "slots",
        slots=int(bounded("slots", 30, 0, 100)),
        rrf_k=int(bounded("rrfK", 60, 1, 1_000)),
        max_terms=int(bounded("maxTerms", 16, 1, 64)),
        min_term_chars=int(bounded("minTermChars", 3, 1, 10)),
        min_arm_score=bounded("minArmScore", 0.1, 0, 1),
    )


def lexical_query(query: str, config: LexicalArmConfig) -> str:
    """Build bounded, language-neutral query terms without FTS syntax."""
    source = unicodedata.normalize("NFC", query[:4_000]).lower()
    terms = dict.fromkeys(token for token in _TOKENS.findall(source)
                          if config.min_term_chars <= len(token) <= 40
                          and token.isalnum() and token not in _STOPWORDS)
    return " ".join(sorted(terms, key=len, reverse=True)[:config.max_terms])


def search_lexical_index(table, text: str, where: str, limit: int) -> list[dict]:
    """Read BM25-ranked hits from an existing content index."""
    from .fts_index_maintenance import has_lexical_fts_index

    if not has_lexical_fts_index(table):
        return []
    return (table.search(text, query_type="fts", fts_columns=LEXICAL_COLUMN)
            .where(where, prefilter=True).limit(limit).to_list())


def lexical_visibility_allows(row: Mapping) -> bool:
    """A new retrieval arm must honor explicit privacy and injection vetoes."""
    visibility = row.get("visibility")
    if visibility is not None and (not isinstance(visibility, Mapping) or any(
        value is not None and value is not True
        for value in (visibility.get("recallable"), visibility.get("promptInjectable"))
    )):
        return False
    sensitivity = row.get("sensitivity")
    if sensitivity is not None and not isinstance(sensitivity, str):
        return False
    level = (sensitivity or "").strip().casefold()
    content = row.get("content")
    return (isinstance(content, str) and bool(content.strip())
            and (not level or level in SENSITIVITY_LEVELS) and not is_confidential(content, level))


def lance_distance(query_vector, row_vector) -> float | None:
    """Return LanceDB's default squared L2 distance within one vector space."""
    if (not isinstance(query_vector, (list, tuple)) or not isinstance(row_vector, (list, tuple))
            or not query_vector or len(query_vector) != len(row_vector)):
        return None
    if any(type(x) not in (float, int) or type(y) not in (float, int)
           for x, y in zip(query_vector, row_vector)):
        return None
    distance = sum((x - y) * (x - y) for x, y in zip(query_vector, row_vector))
    return distance if math.isfinite(distance) else None


def candidate_distance_key(row):
    """Order a single vector space by finite LanceDB distance."""
    value = row.get("_distance")
    return value if type(value) in (int, float) and math.isfinite(value) else math.inf


def _candidate_key(row):
    return (row.get("agentId"), row.get("scopeKey"), row.get("id"))


def _origin_key(row):
    scope_origin = tuple(row.get(key) for key in ("agentId", "scopeKey", "sessionId", "sourceRole", "sourceTurnId"))
    return scope_origin if all(isinstance(part, str) and part for part in scope_origin) else None


def _ranked_groups(groups):
    # BM25 values are table-corpus dependent. Merge independent tables by
    # position and keep stable route order for ties.
    for rank in range(max(map(len, groups), default=0)):
        for group in groups:
            if rank < len(group):
                yield group[rank]


def fuse_lexical_candidates(vector_rows, lexical_groups, *, vector_for, config, limit, deadline,
                            mixed_identities=False):
    """Admit lexical rows by same-space vector similarity and fuse by rank."""
    if not lexical_groups or time.monotonic() >= deadline:
        return vector_rows, 0
    items, originals = {}, {}
    seen_origins = {}
    for row in vector_rows:
        originals.setdefault(_candidate_key(row), row)
        origin = _origin_key(row)
        if origin is not None:
            seen_origins.setdefault(origin, []).append(row)
    for row in _ranked_groups(lexical_groups):
        if time.monotonic() >= deadline:
            return vector_rows, 0
        key = _candidate_key(row)
        origin = _origin_key(row)
        if key in originals or key in items or (origin is not None and any(
                not has_disjoint_validity_windows(previous, row) for previous in seen_origins.get(origin, ())
        )):
            continue
        distance = lance_distance(vector_for(row), row.get("vector"))
        if distance is None or 1 / (1 + distance) < config.min_arm_score:
            continue
        item = {name: value for name, value in row.items() if name not in {"_distance", "_score"}}
        item["_retrievalArm"] = "lexical"
        if not mixed_identities:
            item["_distance"] = distance
        items[key] = item
        if origin is not None:
            seen_origins.setdefault(origin, []).append(row)
        if len(items) >= config.top_k:
            break
    if not items:
        return vector_rows, 0
    if config.fusion == "rrf":
        scores = {}
        for ranked_list in (originals, items):
            for rank, key in enumerate(ranked_list, start=1):
                scores[key] = scores.get(key, 0) + 1 / (config.rrf_k + rank)
        selected = sorted(scores, key=scores.get, reverse=True)[:limit]
    else:
        slots = min(config.slots, limit // 3)
        ids = list(originals)
        keep = limit - slots
        selected = (ids[:keep] + list(items)[:slots] + ids[keep:])[:limit]
    added = sum(key in items for key in selected)
    if not added:
        return vector_rows, 0
    return [originals[key] if key in originals else items[key] for key in selected], added


def start_lexical_search(executor, config, query, deadline, search):
    """Launch one optional lookup without delaying the embedding path."""
    text = lexical_query(query, config)
    if not text or time.monotonic() >= deadline:
        return None
    try:
        return executor.submit(search, text)
    except AdmissionRejected:
        LOGGER.debug("lexical arm unavailable: worker busy")
        return None
