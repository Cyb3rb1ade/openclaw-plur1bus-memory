"""Bounded post-rerank widening for automatic recall."""
from __future__ import annotations

import math
from collections import Counter
from collections.abc import Mapping


def _number(config, key, default, low, high):
    value = config.get(key)
    if type(value) not in (int, float) or not (low <= value <= high):
        return default
    return value


def recall_group(row):
    """Distinguish source message groups across authorized storage routes."""
    group = row.get("chunkGroupId")
    if isinstance(group, str) and group.strip():
        return (row.get("_namespace"), row.get("scopeKey"), row.get("sessionId"),
                row.get("sourceMessageId"), row.get("sourceTurnId"), group)
    return None


def select_recall_width(rows, base_width, config):
    """Return the effective result limit, per-group cap, and optional char cap."""
    if not isinstance(config, Mapping) or config.get("mode") not in ("on", "shadow") or not rows:
        return base_width, 2, None
    scores = []
    for row in rows:
        value = row.get("rerankScore")
        scores.append(value if type(value) in (float, int) and math.isfinite(value) else None)
    threshold = _number(config, "minCandidateScore", 0.35, 0.05, 0.99)
    group_counts = Counter(
        group for row, score in zip(rows, scores)
        if score is not None and score >= threshold and (group := recall_group(row))
    )
    anchor = scores[min(2, len(scores) - 1)]
    tail_ratio = _number(config, "minTailRatio", 0.55, 0.1, 1)
    maximum = int(_number(config, "maxExpandedMemories", 50, 1, 100))
    tail = scores[base_width:]
    qualified = 0
    if (anchor is not None and anchor >= _number(config, "minAnchorScore", 0.50, 0, 0.99)
            and tail and tail[0] is not None):
        floor = max(threshold, anchor * tail_ratio)
        if tail[0] >= floor:
            qualified = sum(score is not None and score >= floor for score in tail)
    widens = maximum > base_width and qualified >= _number(config, "minQualifyingTailCount", 6, 1, 50)
    group_relaxed = widens or any(count > 2 for count in group_counts.values())
    if config.get("mode") == "shadow":
        return base_width, 2, None
    return (
        min(base_width + qualified, maximum) if widens else base_width,
        int(_number(config, "expandedMaxPerGroup", 4, 2, 8)) if group_relaxed else 2,
        int(_number(config, "maxExpandedChars", 32_000, 4_000, 100_000)) if widens else None,
    )
