"""Fail-closed durable merge proposal contracts.

Auto-apply is deliberately outside this module: a proposal is an immutable
snapshot which must be revalidated by an explicit operator/apply path.
"""
from __future__ import annotations

import hashlib
import json
import os
from .file_io import replace_file, sync_parent
import uuid
from pathlib import Path
from typing import Any

from .critical import critical_recall_clause
from .merge_policy import EVIDENCE_COLUMNS, automatic_merge_enabled, compatible_users, extends_assertion, line_feeds
from .namespaces import scope_where_clause
from .sensitivity import classify_sensitivity
from .store_session import same_store_session, source_level, store_session_clause, unique_row
from .valid_time import normalize_validity_window


def candidate_clause(runtime: Any, table: Any, incoming: dict[str, Any]) -> str | None:
    """Filter sessions before the ANN limit in both the automatic and explicit paths."""
    fields = runtime._schema_names(table)
    if not {"sessionId", "sourceRole"} <= fields or incoming.get("sourceRole") != "user":
        return None
    session = store_session_clause(runtime, incoming)
    if not session:
        return None
    scope = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    where = f"{scope} AND status = 'active' AND sourceRole = 'user' AND ({session})"
    decision = critical_recall_clause(fields)
    return f"{where} AND {decision}" if decision else where


def proposal_matches_session(runtime: Any, proposal: dict[str, Any]) -> bool:
    """Old approvals may bind two different chats despite a valid journal revision."""
    incoming = proposal.get("incomingSnapshot")
    candidate = proposal.get("candidateSnapshot")
    return (isinstance(incoming, dict) and isinstance(candidate, dict)
            and compatible_users(candidate, incoming)
            and same_store_session(runtime, incoming, candidate)
            and (not proposal.get("automaticInputDigest") or proposal.get("state") == "applied"
                 or automatic_merge_enabled(runtime.config)))


def source_snapshot(row):
    """Bind every persisted field except the computed embedding and query annotations."""
    snapshot = {k: v for k, v in row.items() if k != "vector" and not k.startswith("_")}
    # Adding neutral columns to an older table does not change a source.
    for key in (*EVIDENCE_COLUMNS, "sourceMessageId", "sourceMessageRole", "sourceTurnId", "chunkGroupId"):
        if snapshot.get(key) in (None, ""):
            snapshot.pop(key, None)
    return snapshot


def checked_candidate(runtime, table, row, incoming):
    """Do not show unproven candidates to an operator or a model."""
    if (not same_store_session(runtime, incoming, row) or not compatible_users(row, incoming)
            or len(row["content"]) + len(incoming["content"]) + 1 > 12_000
            or classify_sensitivity(incoming["content"]) == "confidential"):
        return None
    current = unique_row(runtime, table, row.get("id"))
    if current is None or source_snapshot(current) != source_snapshot(row):
        return None
    level = source_level(runtime, current)
    if not level:
        return None
    return source_snapshot(current), level


def stable_replacement_id(agent_id: str, candidate_id: str, incoming_text: str) -> str:
    """Stable UUID prevents retry from creating competing replacements."""
    material = hashlib.sha256(incoming_text.encode("utf-8")).hexdigest()
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"plur1bus:merge:{agent_id}:{candidate_id}:{material}"))


def proposal_revision(proposal: dict[str, Any]) -> str:
    """Bind approval to all immutable proposal fields, not execution state."""
    immutable = {key: value for key, value in proposal.items() if key not in {"state", "revision"}}
    return hashlib.sha256(json.dumps(immutable, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def valid_time_marker(record: dict[str, Any]) -> str:
    start, end = normalize_validity_window(record.get("validFrom"), record.get("validUntil"))
    return f"valid-time:{start}:{end}"


def preserves_facts(a: str, b: str, merged: str) -> bool:
    """No model-authored words. Preserve order, punctuation, units and negation."""
    if not all(isinstance(text, str) and text.strip() for text in (a, b, merged)):
        return False
    left, right, result = map(line_feeds, (a, b, merged))
    return result == left + "\n" + right or (extends_assertion(left, right) and result == right)


def build_proposal(agent_id: str, candidate: dict[str, Any], incoming: dict[str, Any], merged_text: str,
                   *, sensitivity: str | None = None) -> dict[str, Any] | None:
    """Build an immutable proposal or refuse unsafe/disjoint/fact-losing input."""
    if (not compatible_users(candidate, incoming) or sensitivity not in ("banal", "personal")
            or not preserves_facts(candidate["content"], incoming["content"], merged_text)
            or classify_sensitivity(merged_text) == "confidential"):
        return None
    replacement_id = stable_replacement_id(agent_id, str(candidate.get("id") or ""), str(incoming.get("content") or ""))
    return {"proposalId": str(uuid.uuid4()), "state": "proposed", "agentId": agent_id,
            "candidateId": str(candidate.get("id") or ""), "replacementId": replacement_id,
            "candidateSnapshot": candidate, "incomingSnapshot": incoming, "mergedText": merged_text,
            "candidateSensitivity": sensitivity,
            "mergedFrom": [str(candidate.get("id") or ""), valid_time_marker(candidate)]}


def persist_proposal(path: Path, proposal: dict[str, Any]) -> None:
    """Atomically persist a proposal before any possible apply workflow."""
    serialized = json.dumps(proposal, sort_keys=True)
    if len(serialized.encode("utf-8")) > 1_000_000:
        raise ValueError("merge proposal exceeds storage limit")
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.is_symlink() or path.parent.is_symlink():
        raise ValueError("unsafe proposal storage path")
    temp = path.with_name(path.name + "." + uuid.uuid4().hex + ".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(serialized); handle.flush(); os.fsync(handle.fileno())
    replace_file(temp, path)
    sync_parent(path)


def combined_window(candidate: dict[str, Any], incoming: dict[str, Any]) -> tuple[int, int]:
    """Conservative union preserves an unknown direction as unknown."""
    a, b = normalize_validity_window(candidate.get("validFrom"), candidate.get("validUntil"))
    c, d = normalize_validity_window(incoming.get("validFrom"), incoming.get("validUntil"))
    return (min(a, c) if a and c else 0, max(b, d) if b and d else 0)
