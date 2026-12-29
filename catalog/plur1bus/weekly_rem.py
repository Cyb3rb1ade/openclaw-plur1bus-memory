"""Weekly, per-owner REM selection. A manual dream retains its existing active-card page."""
from __future__ import annotations

from collections.abc import Mapping
from datetime import datetime, timezone
import logging

from . import dream_records as evidence
from .dream_calendar import local_time, previous_week, week_key
from .dream_style import style_diary
from .valid_time import is_entry_live, normalize_timestamp

_BATCH = 128
_SCAN_LIMIT = 4096


def _page(domain, selector, table, window, start, limit, now):
    """Filter exact timestamps in Python for mixed legacy ISO and epoch-ms schemas.

    Bound the raw scan independently of the number of eligible cards. Store the
    offset of the first unprocessed card, so irrelevant pages don't count toward
    the small synthesis cap. Avoid loading high-dimensional vectors.
    """
    fields = list(getattr(getattr(table, "schema", None), "names", ()))
    def timestamp(item):
        value = item.get("sourceTimestamp")
        return normalize_timestamp(item.get("createdAt") if value in (None, "", 0, "0") else value)

    rows = []
    offset = start
    limit = max(1, min(int(limit), 128))
    while offset - start < _SCAN_LIMIT:
        query = table.search().where(selector.where(" AND status = 'active'"))
        if fields and "vector" in fields:
            query = query.select([field for field in fields if field != "vector"])
        if offset:
            query = query.offset(offset)
        batch = query.limit(_BATCH + 1).to_list()
        stamped = [{**item, "_remRow": index} for index, item in enumerate(batch[:_BATCH])
                   if window["startMs"] <= timestamp(item) < window["endMs"]
                   and is_entry_live(item, round(now.timestamp() * 1_000))]
        if stamped:
            candidates = domain._automation_rows(stamped, selector)
            for item in evidence.public_rem_rows(domain, selector, candidates):
                if len(rows) == limit:
                    return rows, offset + item["_remRow"]
                rows.append(item)
        if len(batch) <= _BATCH:
            return rows, None
        offset += _BATCH
    return rows, offset


def run(domain, table, selector, limit, *, now, render):
    """Consume a clean page under one route's bounded weekly attempt state."""
    now = now or datetime.now(timezone.utc)
    window = previous_week(now, domain.config.get("timezone"))
    key = window["weekOf"]
    try:
        progress = evidence.DreamProgress(domain, selector, "rem", now)
        same = week_key(progress.state.get("weekOf")) == key
        if same and progress.state.get("complete") is True:
            return {"executed": False, "complete": True, "reason": "already-processed", "weekOf": key}
        if same and week_key(progress.state.get("key")) == key:
            progress.state["key"] = key
        start = progress.state.get("nextOffset", 0) if same else 0
        if type(start) is not int or start < 0:
            raise ValueError("invalid REM offset")
        skipped = progress.reserve(key, weekOf=key, nextOffset=start)
        if skipped:
            return {**skipped, "weekOf": key}
        rows, resume = _page(domain, selector, table, window, start, limit, now)
        result = render(rows, selector, now, week=key, page={
            "selected": len(rows), "complete": resume is None, "truncated": resume is not None,
            "nextCursor": resume,
        })
        if result.get("reason") is None:
            progress.save(weekOf=key, complete=resume is None, nextOffset=resume or 0)
        return result
    except Exception as error:
        logging.getLogger(__name__).warning("Weekly REM incomplete (%s)", type(error).__name__)
        return {"complete": False, "executed": False, "reason": "weekly-rem-failed", "weekOf": key}


def persist(domain, selector, dream, now, *, echo_enabled, write_diary):
    """Commit each derivative once even if a later write or cursor advance fails."""
    directory = domain._scope_neo_dir(selector)
    journal = directory / "dream-diary.jsonl"
    echo = directory / "dream-echo.jsonl"
    key = dream["id"]
    previous = next((row for row in evidence.read_records(domain, journal, selector) if row.get("id") == key), None)
    if previous is None:
        domain._append_jsonl(journal, dream)
    text = evidence.echo_text(dream.get("narrative"))
    if text and echo_enabled and not any(
        row.get("sourceDreamId") == key for row in evidence.read_records(domain, echo, selector)
    ):
        domain._append_jsonl(echo, {
            "agentId": domain.agent_id, "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
            "partition": dream["partition"], "createdAt": (previous or dream)["createdAt"],
            "text": text, "sourceDreamId": key,
        })
    config = domain.config.get("dreaming")
    options = config.get("narrative") if isinstance(config, Mapping) else None
    if text and selector.scope_type == "agent-private" and not (
        isinstance(options, Mapping) and options.get("diary") is False
    ):
        diary = write_diary(
            workspace_dir=evidence.diary_workspace(domain, selector), workspace_root=domain.data_dir,
            agent_id=domain.agent_id, narrative=style_diary(domain, selector, dream["narrative"]),
            scope=selector.acl_bindings, mode="rem",
            now=local_time(now, domain.config.get("timezone")), entry_key=key,
        )
        if not diary.get("written") and diary.get("code") != "already_present":
            return {**dream, "complete": False, "reason": "diary-incomplete"}
    return {**dream, "persisted": int(previous is None), "executed": 1}
