"""Bounded same-conversation candidate search for automatic recall."""

import logging
import time
from collections import Counter
from collections.abc import Mapping
from concurrent.futures import TimeoutError as FutureTimeout

from .runtime_scheduler import AdmissionRejected


LOGGER = logging.getLogger(__name__)


def find_scope_candidates(rows, config, executor, search, allowed, deadline):
    """Search the dominant proven conversations without changing the primary hits."""
    if not isinstance(config, Mapping) or config.get("enabled") is not True:
        return []

    def bounded(name, default, minimum, maximum):
        value = config.get(name)
        return min(maximum, max(minimum, value)) if type(value) is int else default

    needles = Counter(
        (row["_namespace"], row["sessionId"]) for row in rows[:3]
        if isinstance(row.get("_namespace"), str) and isinstance(row.get("sessionId"), str)
        and 0 < len(row["sessionId"]) <= 512 and allowed(row)
    )
    if not needles:
        return []
    scopes = [key for key, _ in needles.most_common(bounded("maxScopes", 2, 1, 4))]
    candidate_limit = bounded("maxCandidates", 15, 1, 40)
    deadline = min(deadline, time.monotonic() + bounded("timeoutMs", 300, 50, 3000) / 1000)
    if deadline <= time.monotonic():
        return []
    seen = {(row.get("_namespace"), row.get("id")) for row in rows}

    def collect():
        hits = []
        for namespace, session in scopes:
            if time.monotonic() >= deadline:
                break
            for candidate in search(namespace, session, candidate_limit):
                if time.monotonic() >= deadline:
                    return []
                marker = (namespace, candidate.get("id"))
                if (marker not in seen and candidate.get("_namespace") == namespace
                        and candidate.get("sessionId") == session and allowed(candidate)):
                    seen.add(marker)
                    hits.append({**candidate, "_scopeArm": True})
        return hits[:candidate_limit]

    try:
        future = executor.submit(collect)
    except AdmissionRejected:
        return []
    try:
        return future.result(timeout=max(0.0, deadline - time.monotonic()))
    except FutureTimeout:
        future.cancel()
        return []
    except Exception as error:
        LOGGER.debug("same-conversation recall unavailable (%s)", type(error).__name__)
        return []



def reserve_scope_slots(rows, candidates):
    """Use spare rerank slots without displacing lexical or canonical evidence."""
    count = min(3, len(rows) // 3, len(candidates))
    removable = [index for index in reversed(range(len(rows)))
                 if rows[index].get("_retrievalArm") != "lexical"
                 and rows[index].get("category") != "canonical"
                 and rows[index].get("type") != "canonical"]
    if not count or not removable:
        return rows
    removed = set(removable[:count])
    return [row for index, row in enumerate(rows) if index not in removed] + candidates[:len(removed)]
