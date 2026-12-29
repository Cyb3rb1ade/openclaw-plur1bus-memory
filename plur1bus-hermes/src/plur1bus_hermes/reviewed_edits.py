"""Read the exact reviewed source and change epistemic state under writer ownership."""
from __future__ import annotations

import hashlib
import json
from typing import Any

from .evidence_scope import consistent_owner
from .generation import current_memory_writer
from .memory_kind import memory_card
from .namespaces import scope_where_clause
from .validation import safe_memory_id
from .valid_time import within_edit_lifetime
from .writer_lock import writer_lock

TRUST_STATES = frozenset({"untrusted", "observed", "corroborated", "trusted", "disputed", "invalidated"})


def legal_change(old, new):
    """Invalidated evidence must first return to untrusted under human approval."""
    return new in TRUST_STATES and (
        str(old or "").strip().lower() != "invalidated" or new in {"invalidated", "untrusted"}
    )


def _predicate(runtime, card_id):
    identifier = safe_memory_id(card_id)
    scope = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    return f"id = '{identifier}' AND {scope}"


def reviewed_card(runtime, card_id: str) -> dict[str, Any] | None:
    """Do not choose one duplicate for a write. A merged, foreign or ambiguous target is ineligible."""
    table, _ = runtime._table(create=False)
    if table is None:
        return None
    rows = table.search().where(_predicate(runtime, card_id)).limit(2).to_list()
    if len(rows) != 1:
        return None
    record = rows[0]
    if (record.get("id") != card_id or record.get("status") != "active" or not memory_card(record)
            or not runtime._card_matches_scope(record)
            or not consistent_owner(record, runtime.scope_binding.as_dict())):
        return None
    return record


def revision(runtime, row) -> str:
    """Bind edits to the actual agent, gateway home, route and complete preimage."""
    context = [str(runtime.data_dir.resolve()), runtime.agent_id, str(runtime._writer_route.path),
               runtime.config.get("hermesHome"), runtime.config.get("_hermesProfile"),
               runtime.scope_binding.as_dict(), row]
    # Timestamps and Arrow scalar values may be typed. Never expose their representation.
    return hashlib.sha256(json.dumps(context, sort_keys=True, ensure_ascii=True,
                                     default=str, separators=(",", ":")).encode()).hexdigest()


def apply_reviewed(runtime, card_id: str, approved: str, *, actor: str,
                   trust: str | None = None, replacement: str | None = None) -> bool:
    """Caller verified destructive authorization and routing. Revalidate inside the write lock."""
    with writer_lock(runtime.data_dir):
        if not current_memory_writer(runtime):
            return False
        card = reviewed_card(runtime, card_id)
        if not card or approved != revision(runtime, card):
            return False
        if (trust is not None or replacement is not None) and not within_edit_lifetime(card):
            return False
        before = card.get("epistemicStatus")
        if trust is not None and (replacement is not None or not legal_change(before, trust)):
            return False
        event = "memory.trust" if trust is not None else "memory.correction" if replacement is not None else "memory.removal"
        receipt = {"event": event, "memoryId": card_id, "agentId": runtime.agent_id, "actor": actor,
                   "scopeKey": runtime.scope_key, "aclBindings": runtime.scope_binding.as_dict(),
                   "approvedRevision": approved}
        if trust is not None:
            receipt.update(previous=before if before in TRUST_STATES else "untrusted", requested=trust)
        runtime._domain.audit_mutation({**receipt, "result": "attempted"})
        success = False
        try:
            if trust is not None:
                table, _ = runtime._table(create=False)
                if (table is None or "epistemicStatus" not in runtime._schema_names(table)
                        or not current_memory_writer(runtime) or reviewed_card(runtime, card_id) != card
                        or not within_edit_lifetime(card)):
                    return False
                predicate = _predicate(runtime, card_id) + " AND status = 'active'"
                if before is None:
                    predicate += " AND epistemicStatus IS NULL"
                elif before == "" or before in TRUST_STATES:
                    predicate += f" AND epistemicStatus = '{before}'"
                else:
                    return False
                table.update(where=predicate, values={"epistemicStatus": trust})
                success = reviewed_card(runtime, card_id) == {**card, "epistemicStatus": trust}
            elif replacement is not None:
                # The same thread must keep the re-entrant lease. Scheduling another
                # thread and awaiting it here would wait on our own writer lock.
                success = runtime._correct_locked(card_id, replacement, "plur1bus-command")
            else:
                success = runtime.forget(card_id)
            return success
        finally:
            runtime._domain.audit_mutation({**receipt, "result": "committed" if success else "unconfirmed"})
