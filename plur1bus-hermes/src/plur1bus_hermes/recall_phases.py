"""Numeric-only wall time for native recall. No request data enters a phase line."""

import logging
import time


_DETAIL = ("setupMs", "queryEmbedMs", "annMs", "fallbackMs", "refineMs", "lexicalMs", "scopeMs",
           "rerankMs", "mergeMs", "graphMs", "neighborMs", "smallToBigMs", "emotionMs", "finishMs")
_FORMAT = "recall phases " + " ".join(
    f"{key}=%.1f" for key in ("embedMs", "retrievalMs", "filterMs", "renderMs", "totalMs", *_DETAIL, "otherMs")
)


class RecallPhases:
    """Account for each span once, including waits on concurrent lexical work."""

    __slots__ = ("_clock", "_log", "_start", "_last", "_embed_end", "_filter_end", "_elapsed")

    def __init__(self, logger, start, *, clock=time.monotonic):
        self._log = logger if logger.isEnabledFor(logging.INFO) else None
        self._clock = clock
        self._start = self._last = self._embed_end = start
        self._filter_end = None
        self._elapsed = {}

    def mark(self, field: str | None) -> None:
        """Close one disjoint interval. None leaves unclassified time in otherMs."""
        if self._log is None:
            return
        now = max(self._last, self._clock())
        if field:
            self._elapsed[field] = self._elapsed.get(field, 0) + (now - self._last) * 1_000
        if field == "queryEmbedMs":
            self._embed_end = now
        elif field == "filterMs":
            self._filter_end = now
        self._last = now

    def finish(self) -> None:
        """Keep the four historic aggregate fields first, followed by the breakdown."""
        if self._log is None:
            return
        filter_end = self._last if self._filter_end is None else self._filter_end
        self.mark("finishMs")
        total = (self._last - self._start) * 1_000
        filtering = self._elapsed.get("filterMs", 0)
        details = [self._elapsed.get(field, 0) for field in _DETAIL]
        self._log.info(
            _FORMAT, (self._embed_end - self._start) * 1_000,
            max(0, (filter_end - self._embed_end) * 1_000 - filtering),
            filtering, (self._last - filter_end) * 1_000, total, *details,
            max(0, total - filtering - sum(details)),
        )
