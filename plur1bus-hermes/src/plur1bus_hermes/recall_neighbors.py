"""Read complete time windows around authorized recall anchors."""
import logging
import time
from collections import defaultdict
from collections.abc import Mapping
from concurrent.futures import TimeoutError as FutureTimeout

from .recall_origins import additional_recall_rows
from .valid_time import normalize_timestamp
from .runtime_scheduler import AdmissionRejected

LOGGER = logging.getLogger(__name__)
_WINDOW_MS = 3 * 24 * 60 * 60 * 1000


def _bounded(config, name, default, low, high):
    value = config.get(name)
    return min(high, max(low, value)) if type(value) is int else default


def find_recall_neighbors(rows, config, executor, search, allowed, recall_deadline):
    """Append nearest visible turns from complete, bundled conversation reads."""
    if not isinstance(config, Mapping) or config.get("enabled") is not True:
        return []
    max_anchors = _bounded(config, "maxAnchorRecords", 8, 1, 20)
    max_added = _bounded(config, "maxAddedRecords", 12, 1, 30)
    width = _bounded(config, "window", 1, 1, 2)
    deadline = min(recall_deadline, time.monotonic() + _bounded(config, "timeoutMs", 400, 50, 3000) / 1000)
    groups = defaultdict(list)
    for row in rows[:max_anchors]:
        namespace, session, card_id, turn = (
            row.get(key) for key in ("_namespace", "sessionId", "id", "sourceTurnId")
        )
        stamp = normalize_timestamp(row.get("createdAt"))
        if stamp and all(isinstance(value, str) and value for value in (namespace, session, card_id, turn)) and allowed(row):
            groups[namespace, session].append(((stamp, card_id), turn))
    if not groups or time.monotonic() >= deadline:
        return []
    seen = {(row.get("_namespace"), row.get("id")) for row in rows}

    def collect():
        result = []
        for (namespace, session), anchors in groups.items():
            if time.monotonic() >= deadline:
                break
            bounds = [(max(0, stamp - _WINDOW_MS), stamp + _WINDOW_MS) for (stamp, _), _ in anchors]
            cap = 80 * len(anchors)
            candidates = search(namespace, session, bounds, cap)
            if len(candidates) >= cap:
                continue
            eligible = []
            for row in candidates:
                if ((row.get("_namespace"), row.get("sessionId")) != (namespace, session)
                        or row.get("sourceRole") not in {"user", "assistant"}
                        or row.get("chunkGroupId") or not row.get("sourceTurnId") or not allowed(row)):
                    continue
                stamp = normalize_timestamp(row.get("createdAt"))
                card_id = row.get("id")
                if stamp and isinstance(card_id, str) and card_id:
                    eligible.append(((stamp, card_id), row))
            eligible.sort(key=lambda hit: hit[0])
            for (pivot, source_turn), (lo, hi) in zip(anchors, bounds):
                distinct = [(key, row) for key, row in eligible
                            if row.get("sourceTurnId") != source_turn]
                before = [row for key, row in distinct if lo <= key[0] and key < pivot][-width:]
                after = [row for key, row in distinct if key[0] <= hi and key > pivot][:width]
                for row in before + after:
                    marker = namespace, row["id"]
                    if marker not in seen:
                        seen.add(marker)
                        result.append({**row, "_neighborExpansion": True})
                        if len(result) >= max_added:
                            return result
        return result

    try:
        future = executor.submit(collect)
    except AdmissionRejected:
        LOGGER.debug("recall neighbor worker busy")
        return []
    try:
        candidates = future.result(timeout=max(0.0, deadline - time.monotonic()))
        if time.monotonic() >= deadline:
            return []
        return additional_recall_rows(rows, candidates)
    except FutureTimeout:
        future.cancel()
        LOGGER.debug("recall neighbor lookup timed out")
    except Exception as error:
        LOGGER.debug("recall neighbor lookup unavailable (%s)", type(error).__name__)
    return []
