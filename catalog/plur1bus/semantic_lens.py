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
from .memory_kind import memory_card, memory_clause
from .obsidian_mirrors import mirror_digest, publish_graph_links
from .validation import safe_memory_id
from .writer_lock import writer_lock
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


def _version(table):
    version = getattr(table, "version", None)
    return version() if callable(version) else version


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

    def refresh(self, table, max_searches, *, discovery=None, publish_lens=True):
        """Scan every active writer ID, reusing only still-valid nearest neighbours."""
        domain = self.domain
        selector = domain._scope_selector()
        path, checkpoint, stamp = self._location(selector)
        scan_version = _version(table)
        self._check_path(checkpoint)
        scan_stamp = {**stamp, "discovery": discovery}
        previous = domain._dynamics_read_private(checkpoint, max_bytes=_MAX_BYTES)
        prior, failed = {}, {}
        if (previous and all(previous.get(k) == v for k, v in scan_stamp.items())
                and isinstance(previous.get("entries"), dict)):
            prior = previous["entries"]
            if isinstance(previous.get("failed"), list):
                failed = dict(previous["failed"])
        fields = set(getattr(table.schema, "names", ()))
        selected = sorted(fields.intersection({
            "id", "agentId", "scope", "scopeKey", "scopeType", "ownerUser", "ownerUserId", "ownerKey",
            "workspaceIdentity", "workspaceId", "workspaceKey", "ownerPlatform", "chatScope", "aclBindings",
            "visibility", "type", "confirmed", "status", "epistemicStatus", "hardDeleted", "expiresAt",
            "memoryKind", "sourceRole", "importance", "createdAt", "vector",
        }))
        projected = [name for name in selected if name not in ("vector", "createdAt", "importance")]
        if discovery and "content" in fields:
            selected.append("content")
        now = int(time.time() * 1000)
        disputed = domain._conflicted_ids(selector)
        where = selector.where(" AND status = 'active'") + memory_clause(fields)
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
                    and memory_card(row)
                    and row.get("status") == "active" and row.get("id") not in disputed
                    and consistent_owner(row, expected) and is_entry_live(row, now)
                    and can_use_for_automation(row))

        entries, records, changed, reused = {}, {}, set(), set()
        mirror_hashes = {}
        offset = processed = errors = deferred = attempted = 0
        later, retry = {}, {}
        limits = {"similar": 5}
        if discovery:
            limits["vault"] = discovery["maxLinksPerRecord"]

        def valid_old(old):
            return (isinstance(old, dict) and all(
                isinstance(old.get(key), list) and all(isinstance(v, str) for v in old[key])
                for key in limits))

        def retain(key, old):
            if valid_old(old):
                entries[key] = {**old, "retry": True}

        def search(key, vector, digest, old):
            nonlocal attempted, processed, errors
            attempted += 1
            try:
                hits = (table.search(vector).distance_type("cosine").where(where)
                        .select([*projected, "_distance"]).limit(max(15, max(limits.values()) * 3)).to_list())
                scores = {}
                for item in hits:
                    if item.get("id") == key or not eligible(item):
                        continue
                    distance = item.get("_distance")
                    if type(distance) not in (int, float) or not math.isfinite(distance):
                        raise ValueError("invalid distance")
                    scores.setdefault(safe_memory_id(item["id"]), 1 - distance)
                entries[key] = {"hash": digest, "similar": [k for k, score in scores.items() if score >= 0.78][:5]}
                if discovery:
                    entries[key]["vault"] = [
                        k for k, score in scores.items() if score >= discovery["threshold"]
                    ][:limits["vault"]]
                if valid_old(old) and old.get("hash") != digest:
                    changed.add(key)
                processed += 1
            except Exception as error:
                _LOG.warning("lens neighbour search failed (%s)", type(error).__name__)
                errors += 1
                retry[key] = digest
                retain(key, old)

        while True:
            page = table.search().where(where).select(selected).offset(offset).limit(_PAGE).to_list()
            for row in page:
                if not eligible(row):
                    continue
                key = safe_memory_id(row["id"])
                if key in records:
                    raise ValueError("ambiguous private lens card")
                importance = row.get("importance")
                if not isinstance(importance, (float, int)) or not math.isfinite(importance):
                    importance = 0.5
                records[key] = importance, normalize_timestamp(row.get("createdAt"))
                old = prior.get(key)
                if discovery and (proof := mirror_digest(selector.agent_id, key, row)):
                    mirror_hashes[key] = proof
                try:
                    vector = row.get("vector")
                    if not vector or not all(math.isfinite(v) for v in vector) or not any(vector):
                        raise ValueError("missing or invalid vector")
                    digest = hashlib.sha256(struct.pack(f"<{len(vector)}f", *vector)).hexdigest()
                except (ValueError, TypeError, OverflowError, struct.error):
                    errors += 1
                    retain(key, old)
                    continue
                if valid_old(old) and old.get("hash") == digest and not old.get("retry"):
                    entries[key] = {"hash": digest, **{field: old[field][:cap] for field, cap in limits.items()}}
                    reused.add(key)
                    continue
                # Previous failures come after fresh work. Keep only IDs in memory
                # so a batch of unavailable rows never accumulates vectors.
                if failed.get(key) == digest:
                    later[key] = digest
                elif attempted < max_searches:
                    search(key, vector, digest, old)
                else:
                    deferred += 1
                    retain(key, old)
            if len(page) < _PAGE:
                break
            offset += len(page)
        # Preserve queue order and move failures to the end for the next run.
        pending = [key for key in failed if key in later]
        remaining = max_searches - attempted
        for key in pending[remaining:]:
            retain(key, prior.get(key))
            deferred += 1
        for i in range(0, min(len(pending), remaining), _PAGE):
            keys = pending[i:min(i + _PAGE, remaining)]
            ids = ",".join(f"'{safe_memory_id(key)}'" for key in keys)
            rows = (table.search().where(f"{where} AND id IN ({ids})")
                    .select(["id", "vector"]).limit(len(keys) + 1).to_list())
            if len(rows) != len(keys) or {row["id"] for row in rows} != set(keys):
                raise ValueError("changed retry page")
            for row in rows:
                key = row["id"]
                search(key, row["vector"], later[key], prior.get(key))
        retry = {**{key: later[key] for key in pending[remaining:]}, **retry}
        for key, entry in entries.items():
            for field in limits:
                current = [peer for peer in entry[field] if peer in records and not (key in reused and peer in changed)]
                if current != entry[field]:
                    entry[field] = current
                    entry["retry"] = True
        complete = not deferred and not errors
        index = _communities(entries, records) if complete and publish_lens else None
        result = {"written": bool(index), "complete": complete, "deferred": deferred, "errors": errors,
                  "processed": processed, "unchanged": len(reused), "memories": len(records)}
        with writer_lock(domain.data_dir):
            if self._location(selector) != (path, checkpoint, stamp) or _version(table) != scan_version:
                raise ValueError("writer changed during private scan")
            domain._dynamics_write_private(checkpoint, {**scan_stamp, "entries": entries, "failed": list(retry.items())},
                                           max_bytes=_MAX_BYTES)
            if index:
                # CRR must never read a partially built checkpoint.
                links = {key: {"links": value["similar"]} for key, value in entries.items() if value["similar"]}
                domain._dynamics_write_private(path, {**stamp, **index, "entries": links,
                    "generatedAt": datetime.now(timezone.utc).isoformat()}, max_bytes=_MAX_BYTES)
                result.update(index["stats"])
            if complete and discovery:
                try:
                    result["vaultLinks"] = publish_graph_links(domain, selector, entries, mirror_hashes)
                except (OSError, RuntimeError, ValueError, RecursionError) as error:
                    _LOG.warning("vault link export failed (%s)", type(error).__name__)
                    result["vaultLinks"] = {"written": False, "errors": 1, "reason": type(error).__name__}
        return result
