"""Archive the owner's expired cards from every own chat, each one rechecked before the write."""

from __future__ import annotations

from collections.abc import Mapping
import logging
import time
from typing import Any

from .critical import can_use_for_automation
from .domain import _own_chat, _row_matches_scope
from .valid_time import normalize_timestamp
from .validation import safe_memory_id
from .writer_lock import WriterLockTimeout, writer_lock

LOGGER = logging.getLogger(__name__)
PAGE = 2_000
MAX_SECONDS = 120
_COLLECTABLE = "(status = 'active' OR status = 'superseded')"


def _projections(domain: Any, table: Any, selector: Any, ids: list[str]) -> dict[str, dict]:
    """Return only the readable metadata that belongs to exactly one row."""
    found: dict[str, list] = {}
    keys = ", ".join(f"'{memory_id}'" for memory_id in ids)
    if ids:
        for row in table.search().where(selector.where(f" AND id IN ({keys})")).select(
                ["id", "metadataJson"]).limit(1_000_000).to_list():
            found.setdefault(str(row["id"]), []).append(row)
    result = {}
    for memory_id, rows in found.items():
        details = domain._metadata_json(rows[0]) if len(rows) == 1 else {}
        if details:
            result[memory_id] = details
    return result


def _is_expired(row: Mapping[str, Any], details: Mapping[str, Any] | None, selector: Any, disputed: set[str],
                now: int) -> bool:
    """Whether a card may be archived. Unknown or contradictory protection always keeps it."""
    chat = _own_chat(row, selector)
    if chat is None or not details or row.get("id") in disputed:
        return False
    if not _row_matches_scope(row, chat) or not _row_matches_scope(details, chat):
        return False
    if row.get("status") not in ("active", "superseded"):
        return False
    if any(item.get(name) not in (None, "", "active", "superseded")
           for item in (row, details) for name in ("status", "plur1bus_status")):
        return False
    if any(item.get("memoryClass") == "core" or item.get("neverForget") in (True, 1) for item in (row, details)):
        return False
    # The canonical row carries the owner's decision on the type. Every other mark counts from both.
    decision = {"status": "active", "type": row.get("type"), "confirmed": row.get("confirmed")}
    if not can_use_for_automation({**row, **decision}) or not can_use_for_automation({**details, **decision}):
        return False
    expiry = max(normalize_timestamp(row.get("expiresAt")), normalize_timestamp(details.get("expiresAt")))
    return bool(expiry) and expiry <= now


def _archive_if_still_expired(domain: Any, table: Any, metadata_table: Any, selector: Any, memory_id: str,
                              now: int, timeout: float) -> bool:
    """Read the card again under the writer lock. Another process may have protected,
    moved or duplicated it since the page was read."""
    with writer_lock(domain.data_dir, timeout=timeout):
        table.checkout_latest()
        metadata_table.checkout_latest()
        current = table.search().where(selector.where(f" AND id = '{memory_id}'")).limit(2).to_list()
        if len(current) != 1:
            return False
        details = _projections(domain, metadata_table, selector, [memory_id]).get(memory_id)
        if not _is_expired(current[0], details, selector, domain._conflicted_ids(selector), now):
            return False
        domain._archive_expired_card(table, _own_chat(current[0], selector), current[0])
        return True


def expire_own_cards(domain: Any, table: Any, selector: Any, *, now_ms: int | None = None) -> dict[str, Any]:
    """Walk the whole table by ID and archive what has expired. Nothing is deleted.

    The position is an ID, so cards that others add or archive meanwhile cannot hide one.
    """
    from lancedb.query import ColumnOrdering

    now = int(time.time() * 1000) if now_ms is None else now_ms
    metadata_table = domain._metadata_table()
    if metadata_table is None:
        return {"skipped": True, "reason": "metadata-table-unavailable"}
    path = domain._scope_state_dir(selector) / "job-cursors" / "gc-own.json"
    saved = domain._read_json(path)
    position = saved.get("afterId") if saved.get("scopeKey") == selector.scope_key else ""
    position = position if isinstance(position, str) else ""
    columns = [name for name in table.schema.names if name != "vector"]
    archived: list[str] = []
    scanned = malformed = attempts = 0
    finished = stopped = interrupted = False
    deadline = time.monotonic() + MAX_SECONDS
    while not finished and not stopped:
        rows = table.search().where(selector.where(
            f" AND {_COLLECTABLE} AND id > '{domain._dynamics_sql(position)}'")).select(columns).order_by(
            [ColumnOrdering(column_name="id", ascending=True)]).limit(PAGE).to_list()
        finished = len(rows) < PAGE
        cards = {}
        for row in rows:
            try:
                cards[safe_memory_id(row["id"])] = row
            except ValueError:
                malformed += 1
        scanned += len(rows)
        disputed = domain._conflicted_ids(selector)
        details = _projections(domain, metadata_table, selector, list(cards))
        for memory_id, row in cards.items():
            if _is_expired(row, details.get(memory_id), selector, disputed, now):
                # Always try one card, so a slow store cannot stall the walk for good.
                if attempts and time.monotonic() >= deadline:
                    stopped = interrupted = True
                    break
                attempts += 1
                try:
                    if _archive_if_still_expired(domain, table, metadata_table, selector, memory_id, now,
                                                 max(1, deadline - time.monotonic())):
                        archived.append(memory_id)
                except WriterLockTimeout:
                    stopped = interrupted = True
                    break
            position = str(row["id"])
        if not interrupted:
            position = "" if finished else str(rows[-1]["id"])
            stopped = time.monotonic() >= deadline
        domain._write_json(path, {"schemaVersion": 1, "agentId": selector.agent_id,
                                  "scopeKey": selector.scope_key, "afterId": position})
    if malformed:
        LOGGER.warning("expiry skipped %d cards without a valid ID", malformed)
    return {"scanned": scanned, "archived": archived, "count": len(archived), "hardDeleted": 0,
            "malformed": malformed, "complete": finished and not interrupted}
