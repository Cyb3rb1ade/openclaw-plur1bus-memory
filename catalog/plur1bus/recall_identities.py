"""Route query embeddings by certified generation and fuse rank positions."""

from __future__ import annotations

import logging
import math
import threading
import time
from collections import defaultdict
from collections.abc import Mapping
from concurrent.futures import wait

from .embedding_text import configured_text_mode, prepare_embedding_query
from .runtime_scheduler import AdmissionRejected
from .valid_time import normalize_timestamp


LOGGER = logging.getLogger(__name__)


def _distance(row):
    value = row.get("_distance")
    return value if type(value) in (int, float) and math.isfinite(value) else math.inf


def _row_identity(row, ordinal):
    if not row.get("id"):
        return (None, ordinal)
    return (
        row.get("agentId"), row.get("scopeKey"), row.get("id"), row.get("content"),
        normalize_timestamp(row.get("validFrom")), normalize_timestamp(row.get("validUntil")),
    )


def fuse_recall_identities(rows: list[dict], k: float = 60, *, primary_identity: str | None = None) -> list[dict]:
    """Fuse distinct identity-ranked lists and keep the first admitted copy."""
    groups = defaultdict(list)
    for ordinal, row in enumerate(rows):
        groups[row.get("_embeddingIdentity")].append((ordinal, row))
    if not groups or (len(groups) == 1 and (primary_identity is None or primary_identity in groups)):
        return rows
    k = k if type(k) in (int, float) and math.isfinite(k) and k > 0 else 60
    scores, winners = {}, {}
    for group in groups.values():
        seen = set()
        for ordinal, row in sorted(group, key=lambda entry: _distance(entry[1])):
            key = _row_identity(row, ordinal)
            if key in seen:
                continue
            seen.add(key)
            scores[key] = scores.get(key, 0) + 1 / (k + len(seen))
            winners.setdefault(key, row)
    return [
        {**{key: value for key, value in winners[identity].items() if key != "_distance"},
         "rrfScore": scores[identity]}
        for identity in sorted(winners, key=scores.__getitem__, reverse=True)
    ]


def rerank_fused(query, rows, rerank, submit, deadline, config, *, limit=None):
    """Reorder admitted rows using only timely, unique indices into this request."""
    started = time.monotonic()
    if len(rows) < 2 or deadline <= started:
        return rows
    config = config if isinstance(config, Mapping) else {}
    timeout = config.get("timeoutMs")
    if timeout is None:
        seconds = config.get("timeoutSeconds")
        timeout = seconds * 1000 if type(seconds) in (int, float) else 200
    if type(timeout) not in (int, float) or not math.isfinite(timeout) or timeout <= 0:
        timeout = 200
    end = min(deadline, started + min(600, timeout) / 1000)
    request = [dict(row, _fusionIndex=i) for i, row in enumerate(rows[:limit])]

    def rank():
        if time.monotonic() >= end:
            raise TimeoutError("recall ranking expired before admission")
        ranking = rerank(query, request)
        return ranking, time.monotonic()

    future = None
    try:
        future = submit(rank)
        ranking, finished = future.result(timeout=max(0, end - time.monotonic()))
        if finished > end:
            raise TimeoutError("late recall ranking")
        if not isinstance(ranking, list):
            raise RuntimeError("invalid recall ranking")
        result, used, ceiling = [], set(), math.inf
        for item in ranking:
            if not isinstance(item, Mapping):
                continue
            index, score = item.get("_fusionIndex"), item.get("rerankScore")
            if (type(index) is not int or not 0 <= index < len(request) or index in used
                    or type(score) not in (int, float) or not math.isfinite(score)):
                continue
            used.add(index)
            ceiling = min(ceiling, score)
            result.append(dict(rows[index], rerankScore=ceiling))
        if not result:
            raise RuntimeError("no valid ranking positions")
        result.extend(dict(row, rerankScore=min(0, ceiling))
                      for i, row in enumerate(rows) if i not in used)
        return result
    except Exception as error:
        if future is not None:
            future.cancel()
        if config.get("fallbackOnError") is False:
            raise
        LOGGER.debug("keeping recall rank fusion (%s)", type(error).__name__)
        return rows


class RecallIdentityRouter:
    """One profile-owned query encoder per approved, certified embedding identity."""

    def __init__(self, writer, routes, config, backend_factory):
        self.primary = writer.embedding_fingerprint
        self._identities = {route.name: route.embedding_fingerprint for route in routes}
        self.active = len(set(self._identities.values())) > 1
        self._routes = {route.embedding_fingerprint: route for route in routes}
        self._routes[self.primary] = writer
        self._factory = backend_factory
        self._lock = threading.Lock()
        self._configs = {}
        self._backends = {}
        if not self.active:
            return
        from .reembed_staged import _embedding_fingerprint
        approved = config["namespaces"].get("recallEmbeddings", {})
        if not isinstance(approved, Mapping):
            raise ValueError("namespaces.recallEmbeddings must be an object")
        for route in routes:
            identity = route.embedding_fingerprint
            if identity == self.primary:
                continue
            approved_embedding = approved.get(route.name)
            if not isinstance(approved_embedding, Mapping):
                continue
            try:
                fingerprint = _embedding_fingerprint({"embedding": approved_embedding})
            except ValueError:
                LOGGER.warning("recall encoder settings invalid for namespace %s", route.name)
                continue
            if (fingerprint["fingerprint"] == identity
                    and fingerprint["dimensions"] == route.embedding_dimensions):
                self._configs[identity] = dict(approved_embedding)
            else:
                LOGGER.warning("recall encoder settings do not match generation for namespace %s", route.name)

    def route_identity(self, namespace):
        """Return a configured namespace's identity; shared pools use the writer."""
        return self._identities[namespace]

    def _embed_secondary(self, identity, query, clean_text):
        with self._lock:
            if identity not in self._backends:
                self._backends[identity] = self._factory(self._configs[identity])
            backend = self._backends[identity]
        if clean_text:
            mode = configured_text_mode({"embedding": self._configs[identity]})
            query = prepare_embedding_query(query, mode)
        return backend.embed(query, purpose="query")

    def query_vectors(self, query, primary_query, primary_backend, submit, deadline, *, clean_text=False):
        """Return completed vectors once per identity within a common deadline."""
        if time.monotonic() >= deadline:
            return {}

        def before_deadline(embed, *args, **kwargs):
            if time.monotonic() >= deadline:
                raise TimeoutError("recall embedding deadline reached before admission")
            vector = embed(*args, **kwargs)
            if time.monotonic() >= deadline:
                raise TimeoutError("recall embedding completed after deadline")
            return vector

        jobs = {}
        try:
            jobs[self.primary] = submit(before_deadline, primary_backend.embed, primary_query, purpose="query")
        except AdmissionRejected:
            LOGGER.debug("primary recall encoder is busy")
        for identity in self._configs:
            if time.monotonic() >= deadline:
                break
            try:
                jobs[identity] = submit(before_deadline, self._embed_secondary, identity, query, clean_text)
            except AdmissionRejected:
                LOGGER.debug("secondary recall encoder is busy")
        completed, outstanding = wait(jobs.values(), timeout=max(0, deadline - time.monotonic()))
        for pending in outstanding:
            pending.cancel()
        vectors = {}
        for identity, future in jobs.items():
            if future not in completed:
                continue
            try:
                vector = future.result()
                if (len(vector) != self._routes[identity].embedding_dimensions
                        or any(type(value) not in (int, float) or not math.isfinite(value) for value in vector)):
                    raise ValueError("query vector does not match verified generation")
            except Exception as error:
                LOGGER.debug("recall identity has no eligible vector (%s)", type(error).__name__)
                continue
            vectors[identity] = vector
        return vectors

    def close(self):
        """Dispose secondary encoders after the runtime has drained query I/O."""
        with self._lock:
            for backend in self._backends.values():
                try:
                    backend.close()
                except Exception as error:
                    LOGGER.warning("recall encoder close failed (%s)", type(error).__name__)
            self._backends.clear()
