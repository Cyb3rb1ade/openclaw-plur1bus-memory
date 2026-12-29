"""Scope and revision checks for the native reminder proposal and dispatch logs."""
from __future__ import annotations

import hashlib
import json
from pathlib import Path
import uuid

from .evidence_scope import consistent_owner
from .generation import _reject_symlink_components
from .reminder_parser import HORIZON_MS
from .valid_time import is_entry_live
from .validation import safe_memory_id


def private_scope(selector) -> bool:
    """Private storage only. A Telegram group is never a private source."""
    binding = selector.binding
    if selector.scope_type != "agent-private" or selector.own or not binding:
        return False
    if not (binding.user_id or binding.chat_id):
        return binding.platform.lower() in {"", "cli", "local"}
    if not (binding.user_id and binding.chat_id and binding.platform):
        return False
    if binding.platform.lower() == "telegram":
        return (binding.chat_id == binding.user_id and binding.chat_id.isascii() and
                binding.chat_id.isdigit() and not binding.chat_id.startswith("0"))
    return True


def private_source(domain, selector):
    """Require host evidence for routed chats whose user and chat IDs differ."""
    if not private_scope(selector):
        return False
    config = domain.config
    kind = str(config.get("_hermesChatType") or "").lower()
    if kind and kind not in {"private", "direct", "dm", "cli", "local"}:
        return False
    binding = selector.binding
    if not binding.user_id or not binding.chat_id:
        return not config.get("_hermesRoutedSession")
    return binding.platform.lower() == "telegram" or kind in {"private", "direct", "dm"}


def route_stamp(domain):
    """Bind a suggestion and any resulting schedule to its profile and DM topic."""
    return {"profile": str(domain.config.get("_hermesProfile") or domain.agent_id),
            "threadId": str(domain.config.get("_hermesThreadId") or "")}


def _current_route(domain, record):
    route = route_stamp(domain)
    if "reminderRoute" in record:
        return record["reminderRoute"] == route
    return route["profile"] in {"default", domain.agent_id} and not route["threadId"]


def ledger_path(domain, selector, *, proposals=False) -> Path:
    name = "pending-reminder-proposals.jsonl" if proposals else "reminder-dispatch-ledger.jsonl"
    path = domain._scope_neo_dir(selector) / name
    _reject_symlink_components(domain.data_dir, path, message="unsafe reminder ledger")
    return path


def proposal_rows(path: Path):
    """A torn terminal event must not turn a closed proposal back into a pending one."""
    if not path.exists():
        return
    with path.open(encoding="utf-8", newline="") as handle:
        for line in handle:
            entry = json.loads(line)
            if not line.endswith("\n") or not isinstance(entry, dict):
                raise ValueError("invalid reminder proposal ledger")
            yield entry


def review_fields(row):
    """Bind a nonce to the same public proposal fields presented to its owner."""
    return {key: row[key] for key in ("proposalId", "text", "dueAt", "status")}


def pending(domain, selector, now: int) -> dict[str, dict]:
    """A claim, decision or duplicate closes the original proposal for all readers."""
    if not private_source(domain, selector):
        return {}
    result = {}
    seen = set()
    for row in proposal_rows(ledger_path(domain, selector, proposals=True)):
        key = row.get("proposalId")
        if not isinstance(key, str):
            raise ValueError("invalid reminder proposal id")
        if key in seen:
            result.pop(key, None)
            continue
        seen.add(key)
        due = row.get("dueAt")
        text = row.get("text")
        if (row.get("status") == "pending-confirmation" and row.get("agentId") == selector.agent_id
                and row.get("scopeKey") == selector.scope_key and row.get("aclBindings") == selector.acl_bindings
                and consistent_owner(row, selector.acl_bindings) and _current_route(domain, row)
                and type(due) is int and now < due <= now + HORIZON_MS
                and isinstance(text, str) and 0 < len(text.strip()) <= 1000 and str(uuid.UUID(key)) == key):
            result[key] = row
    return result


def card_table(domain):
    """Only an absent memories table permits the legacy metadata-only path."""
    import lancedb

    path = domain._metadata_path
    _reject_symlink_components(domain.data_dir, path, message="unsafe reminder card path")
    database = lancedb.connect(str(path))
    return database.open_table("memories") if "memories" in database.table_names() else None


def _active(card, selector, now):
    return (consistent_owner(card, selector.acl_bindings) and card.get("status") in (None, "", "active")
            and not card.get("hardDeleted") and is_entry_live(card, now))


def eligible_card(domain, selector, row, metadata, now, *, memories=None) -> bool:
    """Recheck current status and owner in both the sidecar and authoritative row."""
    if (row.get("scopeKey") != selector.scope_key or row.get("agentId") != selector.agent_id
            or not metadata or not _active(row, selector, now) or not _active(metadata, selector, now)
            or metadata.get("reminderBinding", selector.acl_bindings) != selector.acl_bindings
            or reminder_time(metadata) and not _current_route(domain, metadata)):
        return False
    if memories is None:
        # Some native installs and standalone APIs have metadata-only cards.
        return True
    memory_id = safe_memory_id(row["id"])
    cards = memories.search().where(f"id = '{memory_id}' AND {selector.where()}").limit(2).to_list()
    return len(cards) == 1 and _active(cards[0], selector, now)


def reminder_target(domain, selector, memory_id, now):
    """Find exactly one current owner card in the active writer namespace."""
    if (not domain._knowledge_writer_identity or
            domain._knowledge_writer_identity != domain._current_knowledge_writer_identity()):
        return None
    found = domain._metadata_rows_by_ids(selector, [memory_id])
    if not found["complete"] or len(found["rows"]) != 1:
        return None
    row = found["rows"][0]
    metadata = domain._metadata_json(row)
    if not eligible_card(domain, selector, row, metadata, now, memories=card_table(domain)):
        return None
    return row, metadata


def update_card(table, row, metadata) -> bool:
    """Use one compare-and-set update in the resolved writer, never rewrite a table."""
    safe_memory_id(row["id"])
    predicate = " AND ".join(
        key + " = '" + str(row[key]).replace("'", "''") + "'"
        for key in ("id", "agentId", "scopeKey", "metadataJson")
    )
    encoded = json.dumps(metadata, ensure_ascii=False, sort_keys=True)
    result = table.update(where=predicate, values={"metadataJson": encoded})
    count = getattr(result, "rows_updated", None)
    if count is not None:
        return int(count) == 1
    # Older Lance clients did not return an update count.
    current = table.search().where(f"id = '{row['id']}'").limit(2).to_list()
    return len(current) == 1 and current[0].get("metadataJson") == encoded


def schedule_key(row, metadata) -> str:
    """Use a stable fingerprint for schedules written before reminderKey existed."""
    if metadata.get("reminderKey"):
        return str(metadata["reminderKey"])
    return hashlib.sha256(str(row["metadataJson"]).encode("utf-8")).hexdigest()


def reminder_time(metadata) -> int:
    value = metadata.get("remindAt")
    if type(value) is int:
        return value
    if isinstance(value, str) and 0 < len(value) <= 16 and value.isdecimal():
        return int(value)
    return 0
