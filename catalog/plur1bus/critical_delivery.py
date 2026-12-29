"""Critical push state contains only routing, decision and suppression metadata."""

from __future__ import annotations

import json
from pathlib import Path

from .generation import _reject_symlink_components
from .validation import safe_memory_id


def critical_id(value):
    """Return a normalized, hyphenated UUID or an empty string for malformed IDs."""
    try:
        normalized = safe_memory_id(value)
    except ValueError:
        return ""
    return normalized if normalized == value.lower() else ""


def read_critical_journal(root: Path, path: Path) -> list[dict]:
    """Never skip a damaged decision or notification and retry the preceding state."""
    _reject_symlink_components(root, path, message="unsafe critical journal path")
    try:
        # Preserve the terminator. Universal translation would turn a torn CRLF into LF.
        handle = path.open("r", encoding="utf-8", newline="")
    except FileNotFoundError:
        return []
    entries = []
    with handle:
        for line in handle:
            if not line.endswith("\n"):
                raise ValueError("unfinished critical journal line")
            if not line.strip():
                continue
            row = json.loads(line)
            if not isinstance(row, dict) or not isinstance(row.get("id"), str) or not row["id"]:
                raise ValueError("invalid critical journal entry")
            if path.name == "critical-push.jsonl" and (
                row.get("status") not in ("pending_review", "budget_suppressed", "accepted", "rejected")
                or row.get("deliveryState") not in (None, "sending", "sent", "not_sent", "unknown")
            ):
                raise ValueError("invalid critical notification status")
            entries.append(row)
    return entries


def delivery_fields(item: dict) -> dict:
    """Project an append-only delivery transition without card content or embeddings."""
    return {key: item[key] for key in (
        "id", "agentId", "scopeKey", "aclBindings", "status", "createdAt", "classifiedAt", "reviewStartedAt",
        "reason", "sourceRole", "importance", "contentSuppressed", "notifiedAt",
        "deliveryAttempt", "deliveryState", "attemptedAt",
    ) if key in item}


def delivery_outcome(result):
    """Accept explicit positive receipts only and preserve uncertain sends for inspection."""
    get = result.get if isinstance(result, dict) else lambda key: getattr(result, key, None)
    flags = (get("success"), get("ok"))
    outcome = get("outcome")
    receipt = get("receipt")
    if isinstance(receipt, dict) and (receipt.get("ok") is False or receipt.get("success") is False
                                     or receipt.get("outcome") == "not_sent"):
        return "unknown"
    error = str(get("error") or "").casefold()
    if (any(value is not None and type(value) is not bool for value in flags)
            or outcome not in (None, "not_sent", "sent", "delivered")
            or any(word in error for word in ("timeout", "timed out", "cancel", "unknown"))):
        return "unknown"
    positive = True in flags or outcome in ("sent", "delivered")
    negative = result is False or False in flags or outcome == "not_sent"
    if negative and (positive or get("message_id") or get("messageId") or get("receipt")):
        return "unknown"
    if negative:
        return "not_sent"
    if positive and get("receipt") is not False and not error:
        return "sent"
    return "unknown"


def host_field(source, *aliases):
    """Read equivalent native host fields, rejecting conflicting identity claims."""
    values = {str(value) for key in aliases if (value := getattr(source, key, None)) not in (None, "")}
    if len(values) > 1:
        raise ValueError("conflicting critical delivery identity")
    return next(iter(values), "")


def host_route(runtime, source, platform):
    """Bind receipts to the Hermes profile, account, bot, owner, channel and thread."""
    config = getattr(runtime, "config", {})
    return {
        "deliveryPlatform": platform,
        "deliveryChatId": host_field(source, "chat_id", "chatId"),
        "deliveryThreadId": host_field(source, "thread_id", "threadId"),
        "deliveryProfile": str(config.get("_hermesProfile") or runtime.agent_id),
        "deliveryAccount": host_field(source, "account", "account_id", "accountId"),
        "deliveryBotId": host_field(source, "bot_id", "botId"),
        "deliveryUserId": host_field(source, "user_id", "userId"),
    }


def routed_entries(domain, runtime, folder):
    """Read only the current agent and ACL partition, including compatible legacy receipts."""
    from .evidence_scope import consistent_owner

    rows = read_critical_journal(getattr(domain, "data_dir", folder), folder / "critical-push.jsonl")
    expected = runtime.scope_binding.as_dict()
    return [row for row in rows if row.get("agentId") == runtime.agent_id
            and row.get("scopeKey") == runtime.scope_key and consistent_owner(row, expected)
            and critical_id(row.get("id"))]


def pending_reply_ids(entries, message_id, route, default_profile):
    """An old multi-card message must never become a different, smaller decision."""
    delivered = {}
    latest = {}
    for entry in entries:
        key = critical_id(entry["id"])
        latest[key] = entry
        if str(entry.get("deliveryMessageId") or "") != message_id:
            continue
        # Older receipts had a channel and thread only. Do not lift them
        # into a named profile, bot or account without positive evidence.
        if all(str(entry.get(field, default_profile if field == "deliveryProfile" else "") or "") == value
               for field, value in route.items()):
            delivered[key] = entry
    if any(latest[key] is not row or row.get("status") != "pending_review"
           or row.get("deliveryCount", len(delivered)) != len(delivered) for key, row in delivered.items()):
        return []
    return list(delivered)


def critical_snapshot_clause(row):
    """Recheck mutable lifecycle, content and ownership at the point of a type change."""
    def equal(name, value):
        if value is None:
            return f"{name} IS NULL"
        if type(value) in (bool, int, float):
            return f"{name} = {str(value).lower()}"
        return f"{name} = '{str(value).replace(chr(39), chr(39) * 2)}'"

    fields = (
        "type", "status", "sourceRole", "content", "createdAt", "expiresAt", "epistemicStatus",
        "memoryKind", "memoryClass", "hardDeleted", "origin", "scopeType", "ownerKey",
        "workspaceIdentity", "ownerPlatform", "ownerUser", "chatScope", "account", "sessionId",
        "sourceTurnId", "chunkGroupId", "validFrom", "validUntil",
    )
    guards = [equal(field, row[field]) for field in fields if field in row]
    if isinstance(row.get("aclBindings"), dict):
        for field in ("agentId", "scopeKey", "scopeType", "workspaceIdentity", "platform", "userId",
                      "chatId", "account", "workspace", "user", "chat", "key"):
            if field in row["aclBindings"]:
                guards.append(equal(f"aclBindings.{field}", row["aclBindings"][field]))
    return " AND ".join(guards) or "TRUE"
