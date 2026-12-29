"""Idempotent missing-artifact repair; the authoritative source is never retired here."""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Any
import uuid

from .cognition import analyze_text, contradiction_score
from .memory_kind import memory_card, memory_clause, wiki_entry
from .validation import safe_memory_id
from .writer_lock import writer_lock


def repair_materialization(domain: Any, record: dict[str, Any], table: Any,
                           *, importance: float | None = None) -> dict[str, Any]:
    """Fill missing scoped metadata, mirror and graph entries without overwrites."""
    report = {"complete": False, "repaired": [], "conflicts": []}
    identifier = safe_memory_id(record.get("id"))
    selector = domain._scope_selector(record=record)
    if (record.get("status") != "active" or record.get("agentId") != domain.agent_id
        or record.get("scopeKey") != selector.scope_key):
        report["conflicts"].append("scope-or-status")
        return report
    with writer_lock(domain.data_dir):
        rows = [row for row in domain._metadata_rows_for_scope(selector) if row.get("id") == identifier]
        if len(rows) > 1 or (rows and domain._metadata_json(rows[0]).get("text") != record.get("content")):
            report["conflicts"].append("metadata")
            return report
        if not rows:
            domain._store_metadata(record, importance=importance)
            report["repaired"].append("metadata")
        if wiki_entry(record):
            report["complete"] = True
            return report
        mirror = domain._write_obsidian_note(record, repair=True)
        if mirror in {"conflict", "unreadable"}:
            report["conflicts"].append("manual-mirror-change" if mirror == "conflict" else "mirror-unavailable")
            return report
        if mirror == "written":
            report["repaired"].append("mirror")
        # A disabled bridge or withheld card must not disable cognition and graph repair.
        neo = domain._scope_neo_dir(selector)
        cognition = domain._read_jsonl(neo / "memory-cognition.jsonl")
        stamp = {"agentId": domain.agent_id, "scopeKey": selector.scope_key,
                 "aclBindings": selector.acl_bindings,
                 "createdAt": datetime.now(timezone.utc).isoformat()}
        if not any(row.get("id") == identifier and row.get("scopeKey") == selector.scope_key for row in cognition):
            domain._append_jsonl(neo / "memory-cognition.jsonl", {
                **stamp, "id": identifier, **analyze_text(str(record.get("content") or "")),
            })
        edges = domain._read_jsonl(neo / "memory-graph.jsonl")
        known = {(row.get("source"), row.get("target"), row.get("type"), row.get("scopeKey")) for row in edges}
        fields = getattr(getattr(table, "schema", None), "names", ())
        columns = fields if isinstance(fields, (tuple, list, set, frozenset)) else ()
        neighbors = domain._filter_rows(table.search(record["vector"]).where(
            selector.where(" AND status = 'active'") + memory_clause(columns)
        ).limit(4).to_list(), selector)
        for neighbor in neighbors:
            if not memory_card(neighbor):
                continue
            target = safe_memory_id(neighbor.get("id"))
            if target == identifier:
                continue
            contradiction = contradiction_score(str(record.get("content") or ""), str(neighbor.get("content") or ""))
            semantic = max(0.0, min(1.0, 1.0 - float(neighbor.get("_distance", 1.0))))
            for kind, strength in (("contradiction", contradiction), ("semantic", semantic if semantic >= 0.5 else 0)):
                key = (identifier, target, kind, selector.scope_key)
                if strength and key not in known:
                    domain._append_jsonl(neo / "memory-graph.jsonl", {
                        **stamp, "source": identifier, "target": target, "type": kind,
                        "strength": strength, "directed": False, "observations": 1,
                        "updatedAt": stamp["createdAt"], "lastReinforcedAt": stamp["createdAt"],
                        "algorithmVersion": "hermes-1.0",
                    })
                    known.add(key)
                    report["repaired"].append("graph-edge")
                if kind == "contradiction" and strength:
                    disclosures = domain._read_jsonl(neo / "contradiction-disclosure.jsonl")
                    if not any(row.get("newMemoryId") == identifier and row.get("existingMemoryId") == target for row in disclosures):
                        domain._append_jsonl(neo / "contradiction-disclosure.jsonl", {
                            **stamp, "id": str(uuid.uuid4()), "newMemoryId": identifier,
                            "existingMemoryId": target, "score": strength, "status": "requires_review",
                        })
        domain._classify_materialized_memory(record, domain._metadata_for(record), selector)
        domain.audit_mutation({**stamp, "event": "memory.materialization_repair",
                               "memoryId": identifier, "result": "repaired", "components": report["repaired"]})
        # Managed mirror links are handled by the existing explicit index rebuild;
        # repairing JSON graph edges never overwrites a user's mirror blocks.
        report["complete"] = True
        report["mirrorLinksRequireRebuild"] = True
        return report
