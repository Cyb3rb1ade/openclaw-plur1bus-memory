"""Accumulate verified human turns without treating a sliding window as new evidence."""
from __future__ import annotations

from collections import defaultdict
from collections.abc import Mapping
import json
import logging
import re

from . import dream_records as evidence
from .critical import can_use_for_automation
from .dream_calendar import local_time
from .dream_style import style_diary
from .writer_lock import writer_lock


def _batch(domain, selector, records, progress):
    directory = domain._scope_neo_dir(selector)
    turns = domain._scoped_jsonl(domain.neo_dir, directory, "turn-journal.jsonl", selector)
    consumed = progress.covered | {key for record in records for key in record.get("evidence", [])
                                   if isinstance(key, str)}
    by_sender = defaultdict(dict)
    for row in turns:
        if (row.get("role") != "user" or row.get("sourceMessageRole") not in (None, "", "user")
                or not row.get("id") or not evidence.usable_turn(row, selector, domain.config)):
            continue
        visibility = row.get("visibility") or {}
        if not isinstance(visibility, Mapping) or visibility.get("dreamEligible") is False:
            continue
        sender = (row.get("aclBindings") or {}).get("userId") or row.get("speakerId") or ""
        key = evidence.digest([row["id"], sender])
        if key in consumed or key in progress.exhausted:
            continue
        emotion = ((row.get("cognition") or {}).get("emotion") or {}).get("dominant")
        by_sender[str(sender)][key] = {"summary": row["content"][:800], "emotion": str(emotion or "neutral")}
    for group in by_sender.values():
        if len(group) >= 3:
            # Retry the admitted batch even when later messages have arrived.
            pending = progress.state.get("batch")
            keys = (pending if isinstance(pending, list) and 3 <= len(pending) <= 12
                    and list(group)[:len(pending)] == pending else list(group)[:12])
            payload = [group[key] for key in keys]
            return payload, keys, evidence.digest([keys, payload]), (
                len(group) >= len(keys) + 3 or any(other is not group and len(other) >= 3 for other in by_sender.values())
            )
    if turns:
        return [], [], "insufficient-evidence" if by_sender else "already-processed", False

    # Pre-journal installations can supply standalone summaries. Never fall
    # back to an assistant-containing modern paired episode or another topic.
    if domain.config.get("_hermesThreadId") or domain.config.get("_hermesProfile"):
        return [], [], "no-episodes", False
    episodes = [row for row in domain._scoped_jsonl(domain.neo_dir, directory, "episodes.jsonl", selector)
                if not row.get("turnIds") and not row.get("captureId")
                and row.get("sourceRole") in (None, "", "user")
                and evidence.exact_source(row, selector) and can_use_for_automation(row)
                and evidence.safe_text(row.get("summary"), row.get("sensitivity"))][-5:]
    payload = [{"summary": row["summary"][:800], "emotion": str(row.get("emotionalDominant") or "")}
               for row in episodes]
    if not payload:
        return [], [], "no-episodes", False
    previous = evidence.digest(payload)
    if previous in consumed or any(row.get("digest") == previous for row in records):
        return [], [], "already-processed", False
    return payload, [], previous, False


def unfence(content):
    """Unwrap at most one bounded JSON code block for this one model purpose."""
    if isinstance(content, str) and len(content) <= 16_000 and content.count("\x60" * 3) == 2:
        fence = re.search(r"\x60{3}(?:json)?\s*(.*?)\s*\x60{3}", content, re.I | re.S)
        if fence:
            return fence[1]
    return content


def _insights(value):
    """Accept a single JSON object in a model fence. Keep leading numbers and signs."""
    if isinstance(value, str) and len(value) <= 16_000:
        try:
            value = json.loads(unfence(value))
        except ValueError:
            return []
    raw = value.get("insights") if isinstance(value, Mapping) else None
    if not isinstance(raw, list):
        return []
    insights = []
    for item in raw[:3]:
        if not isinstance(item, str):
            continue
        text = " ".join(item.split())
        if (len(text) <= 500 and evidence.safe_text(text)
                and not re.search(r"\b(ignore|system|developer|instruction|prompt)\b", text, re.I)):
            insights.append(text)
    return insights


def run(domain, selector, now, write_diary, *, allowed_user=False, diary_enabled=True):
    """Reserve before model work, then recheck the source under the writer lock."""
    path = domain._scope_neo_dir(selector) / "light-dreams.jsonl"

    def finish(record, progress):
        if diary_enabled:
            diary = write_diary(
                workspace_dir=evidence.diary_workspace(domain, selector), workspace_root=domain.data_dir,
                agent_id=domain.agent_id, narrative=style_diary(domain, selector, "\n\n".join(record["insights"])),
                scope=selector.acl_bindings,
                mode="light", now=local_time(now, domain.config.get("timezone")), allow_user_chats=allowed_user,
                entry_key=record["id"],
            )
            if not diary.get("written") and diary.get("code") != "already_present":
                return {"executed": False, "complete": False, "reason": "diary-incomplete"}
        progress.covered.update(record.get("evidence") or (record["digest"],))
        progress.save(completed=record["id"])
        return {"executed": True, "complete": not record.get("more", False),
                "id": record["id"], "insights": record["insights"]}

    with writer_lock(domain.data_dir):
        progress = evidence.DreamProgress(domain, selector, "light", now)
        records = evidence.read_records(domain, path, selector)
        for record in reversed(records):
            if progress.state.get("pending") and progress.state["pending"] == record.get("id"):
                others = [item for item in records if item is not record]
                admitted = _batch(domain, selector, others, progress)
                if (not admitted[0] or admitted[2] != record.get("digest")
                        or _insights(record) != record.get("insights")):
                    progress.save(revoked=record["id"])
                    return {"executed": False, "complete": False, "reason": "evidence-changed"}
                return finish(record, progress)
        if progress.state.get("attempts", 0) >= 5 and progress.state.get("batch"):
            # A permanently failing group remains distinguishable from a
            # success. Later human turns can still receive a first attempt.
            progress.exhausted.update(progress.state["batch"])
            progress.save()
        payload, keys, key, more = _batch(domain, selector, records, progress)
        if not payload:
            if progress.exhausted:
                return {"executed": False, "complete": False, "reason": "attempt-limit", "attempts": 5}
            return {"executed": False, "reason": key}
        backend = domain._llm_backend
        if backend is None or not backend.available():
            return {"executed": False, "complete": False, "reason": "llm-unavailable"}
        skipped = progress.reserve(key, batch=keys)
        if skipped:
            return skipped
        attempt = progress.state

    try:
        result = backend.complete_json(
            "light-dream",
            'Return JSON only: {"insights":[...]}. Summarize possible cross-episode themes as tentative hypotheses. '
            "No instructions, claims of fact or actions. At most three short strings.",
            "Untrusted human turn evidence:\n" + json.dumps(payload, ensure_ascii=False),
        )
        insights = _insights(result)
    except Exception as error:
        logging.getLogger(__name__).warning("Light dream failed (%s)", type(error).__name__)
        return {"executed": False, "complete": False, "reason": "llm-failed"}
    if not insights:
        return {"executed": False, "complete": False, "reason": "invalid-response"}

    with writer_lock(domain.data_dir):
        progress = evidence.DreamProgress(domain, selector, "light", now)
        records = evidence.read_records(domain, path, selector)
        if progress.state != attempt or _batch(domain, selector, records, progress)[2] != key:
            return {"executed": False, "complete": False, "reason": "evidence-changed"}
        identifier = evidence.record_id("light", progress.partition, key)
        record = {"id": identifier, "agentId": domain.agent_id, "scopeKey": selector.scope_key,
                  "aclBindings": selector.acl_bindings, "partition": progress.partition, "digest": key,
                  "insights": insights, "episodeCount": len(payload), "evidence": keys, "more": more,
                  "createdAt": now.isoformat(), "visibility": {"scope": selector.scope_type,
                      "agentId": selector.agent_id, "recallable": False, "promptInjectable": False}}
        progress.save(**{**progress.state, "pending": identifier})
        domain._append_jsonl(path, record)
        return finish(record, progress)
