"""Build private Semantic Lens communities from stored vectors and serve ID-only lookups."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import struct
import time
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

from .critical import can_use_for_automation, critical_recall_clause
from .evidence_scope import consistent_owner
from .generation import _reject_symlink_components
from .namespaces import legacy_agent_private_scope_key
from .validation import safe_memory_id
from .valid_time import is_entry_live, normalize_timestamp

_LOG = logging.getLogger(__name__)
_MAX_BYTES = 64 * 1024 * 1024
_PAGE = 250


def _hash(value) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _communities(entries, records):
    """Deterministic Louvain local moves and representative, bridge and faded roles."""
    graph = defaultdict(set)
    for key, entry in entries.items():
        for peer in entry["similar"]:
            if peer in records and peer != key:
                graph[key].add(peer)
                graph[peer].add(key)
    nodes = sorted(graph)
    labels = {k: k for k in nodes}
    total = {k: len(graph[k]) for k in nodes}
    twice_edges = sum(total.values())
    for _ in range(20):
        moved = False
        for key in nodes:
            old = labels[key]
            degree = len(graph[key])
            total[old] -= degree
            counts = Counter(labels[peer] for peer in graph[key])

            def gain(label):
                return counts[label] - total[label] * degree / twice_edges

            winner = old
            for candidate in sorted(counts):
                if gain(candidate) > gain(winner) + 1e-12:
                    winner = candidate
            total[winner] += degree
            if winner != old:
                labels[key] = winner
                moved = True
        if not moved:
            break
    groups = defaultdict(list)
    for key, label in labels.items():
        groups[label].append(key)
    membership, clusters = {}, {}
    for ids in groups.values():
        if len(ids) < 2:
            continue
        cluster = "lens-" + ids[0]
        members = set(ids)
        internal = {k: len(graph[k] & members) for k in ids}
        external = {k: len(graph[k]) - internal[k] for k in ids}
        representatives = sorted(ids, key=lambda k: (-internal[k], -records[k][0], k))[:3]
        bridges = sorted((k for k in ids if external[k]), key=lambda k: (-external[k], k))[:5]
        faded = sorted(members.difference(representatives),
                       key=lambda k: (records[k][1], records[k][0], k))[:3]
        membership.update(dict.fromkeys(ids, cluster))
        clusters[cluster] = {"id": cluster, "size": len(ids), "representativeMemoryIds": representatives,
                             "bridgeMemoryIds": bridges, "fadedCandidateMemoryIds": faded}
    return {"memoryToCommunity": membership, "communities": clusters,
            "stats": {"memories": len(records), "linkedMemories": len(nodes),
                      "edges": twice_edges // 2, "communities": len(clusters)}}


class AgentLens:
    """The checkpoint is private to the job. Readers see only the last complete index."""

    def __init__(self, domain):
        self.domain = domain
        self._cached = None

    def _location(self, selector):
        domain = self.domain
        if selector.scope_type != "agent-private":
            raise ValueError("only the private writer can own a lens")
        identity = domain._current_knowledge_writer_identity()
        if not identity or identity != domain._knowledge_writer_identity:
            raise ValueError("writer generation changed")
        # Retain no path, configuration or credentials in the published files.
        binding = _hash([domain.agent_id, str(domain.workspace_dir.resolve()), selector.scope_key])
        space = _hash([identity, domain._embedding_fingerprint])
        directory = domain.data_dir / "_semantic-lens"
        path = directory / (binding + ".json")
        checkpoint = directory / (binding + ".links.json")
        self._check_path(path)
        return path, checkpoint, {"binding": binding, "embeddingSpace": space, "version": 1,
                                  "scopeKey": selector.scope_key, "agentId": domain.agent_id}

    def _check_path(self, path):
        _reject_symlink_components(self.domain.data_dir, path, message="unsafe lens path")

    def _read(self, path: Path):
        self._check_path(path)
        if not path.exists():
            return None
        if not path.is_file():
            raise ValueError("invalid lens file")
        info = path.stat()
        key = (path, info.st_ino, info.st_mtime_ns, info.st_ctime_ns, info.st_size)
        cached = self._cached
        if cached and cached[0] == key:
            return cached[1]
        value = self.domain._dynamics_read_private(path, max_bytes=_MAX_BYTES)
        self._cached = (key, value)
        return value

    def index(self, selector, *, links=False):
        """Absence permits a legacy fallback. A broken or stale private file never does."""
        try:
            if selector.scope_type == "agent-private":
                path, _, stamp = self._location(selector)
                value = self._read(path)
                if value is not None:
                    if (not all(value.get(k) == v for k, v in stamp.items())
                            or not consistent_owner(value, selector.acl_bindings)
                            or not all(isinstance(value.get(k), dict) for k in ("memoryToCommunity", "communities"))):
                        return {}
                    return value
            name = "link-index.json" if links else "semantic-lens-index.json"
            for workspace in dict.fromkeys((self.domain._scope_workspace_dir(selector), self.domain.workspace_dir)):
                value = self._read(workspace / ".plur1bus" / name)
                if value is None:
                    continue
                if ("binding" in value or not consistent_owner(value, selector.acl_bindings)
                        or value.get("workspaceId") not in (None, "", selector.agent_id,
                                                           selector.acl_bindings.get("workspaceIdentity"))
                        or (selector.scope_type != "agent-private" and value.get("scopeKey") != selector.scope_key)):
                    return {}
                return value
        except (OSError, RuntimeError, ValueError, OverflowError, RecursionError) as error:
            _LOG.debug("unavailable lens (%s)", type(error).__name__)
        return {}

    def refresh(self, table, max_searches):
        """Scan every active writer ID, reusing only still-valid nearest neighbours."""
        domain = self.domain
        selector = domain._scope_selector()
        path, checkpoint, stamp = self._location(selector)
        self._check_path(checkpoint)
        previous = domain._dynamics_read_private(checkpoint, max_bytes=_MAX_BYTES)
        prior = {}
        if (previous and all(previous.get(k) == v for k, v in stamp.items())
                and isinstance(previous.get("entries"), dict)):
            prior = previous["entries"]
        fields = set(getattr(table.schema, "names", ()))
        selected = sorted(fields.intersection({
            "id", "agentId", "scope", "scopeKey", "scopeType", "ownerUser", "ownerUserId", "ownerKey",
            "workspaceIdentity", "workspaceId", "workspaceKey", "ownerPlatform", "chatScope", "aclBindings",
            "visibility", "type", "confirmed", "status", "epistemicStatus", "hardDeleted", "expiresAt",
            "memoryKind", "importance", "createdAt", "vector",
        }))
        now = int(time.time() * 1000)
        disputed = domain._conflicted_ids(selector)
        where = selector.where(" AND status = 'active'")
        if gate := critical_recall_clause(fields):
            where += f" AND {gate}"
        if "epistemicStatus" in fields:
            where += " AND (epistemicStatus IS NULL OR epistemicStatus NOT IN ('disputed', 'invalidated'))"
        if "expiresAt" in fields:
            where += f" AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > {now})"
        expected = selector.acl_bindings

        def eligible(row):
            return (row.get("agentId") == selector.agent_id
                    and row.get("scopeKey") in (selector.scope_key, legacy_agent_private_scope_key())
                    and row.get("scope") in (None, "", "agent-private")
                    and not (row.get("workspaceId") or row.get("workspaceKey"))
                    and row.get("memoryKind") in (None, "", "memory")
                    and row.get("status") == "active" and row.get("id") not in disputed
                    and consistent_owner(row, expected) and is_entry_live(row, now)
                    and can_use_for_automation(row))

        entries, records, changed, reused = {}, {}, set(), set()
        offset = processed = errors = deferred = 0
        while True:
            page = table.search().where(where).select(selected).offset(offset).limit(_PAGE).to_list()
            for row in page:
                if not eligible(row) or not row.get("vector"):
                    continue
                try:
                    key = safe_memory_id(row["id"])
                    vector = row["vector"]
                    if not all(math.isfinite(v) for v in vector) or not any(vector):
                        continue
                    digest = hashlib.sha256(struct.pack(f"<{len(vector)}f", *vector)).hexdigest()
                except (ValueError, TypeError, OverflowError, struct.error):
                    continue
                if key in records:
                    raise ValueError("ambiguous private lens card")
                importance = row.get("importance")
                if not isinstance(importance, (float, int)) or not math.isfinite(importance):
                    importance = 0.5
                records[key] = importance, normalize_timestamp(row.get("createdAt"))
                old = prior.get(key)
                if isinstance(old, dict):
                    if old.get("hash") != digest:
                        changed.add(key)
                    elif (not old.get("retry") and isinstance(old.get("similar"), list)
                          and all(isinstance(v, str) for v in old["similar"])):
                        entries[key] = {"hash": digest, "similar": old["similar"][:5]}
                        reused.add(key)
                        continue
                if processed + errors >= max_searches:
                    deferred += 1
                    continue
                try:
                    hits = (table.search(vector).distance_type("cosine").where(where)
                            .select(selected).limit(15).to_list())
                    similar = [item["id"] for item in hits if item.get("id") != key
                               and item.get("_distance", 1.0) <= 0.22 and eligible(item)]
                    entries[key] = {"hash": digest, "similar": similar[:5]}
                    processed += 1
                except Exception as error:
                    _LOG.warning("lens neighbour search failed (%s)", type(error).__name__)
                    errors += 1
            if len(page) < _PAGE:
                break
            offset += len(page)
        for key, entry in entries.items():
            current = [peer for peer in entry["similar"]
                       if peer in records and not (key in reused and peer in changed)]
            if current != entry["similar"]:
                entry.update(similar=current, retry=True)
        if self._location(selector) != (path, checkpoint, stamp):
            raise ValueError("writer changed during private scan")
        domain._dynamics_write_private(checkpoint, {**stamp, "entries": entries}, max_bytes=_MAX_BYTES)
        complete = not deferred and not errors
        result = {"written": True, "complete": complete, "deferred": deferred, "errors": errors,
                  "processed": processed, "unchanged": len(reused), "memories": len(records)}
        if complete:
            index = _communities(entries, records)
            # CRR must never read a partially built checkpoint.
            links = {key: {"links": value["similar"]} for key, value in entries.items() if value["similar"]}
            domain._dynamics_write_private(path, {**stamp, **index, "entries": links,
                "generatedAt": datetime.now(timezone.utc).isoformat()}, max_bytes=_MAX_BYTES)
            result.update(index["stats"])
        return result
