"""Constrain write-time comparisons without narrowing ordinary cross-turn recall."""
from __future__ import annotations

from collections.abc import Mapping

from .evidence_scope import consistent_owner
from .namespaces import scope_where_clause
from .valid_time import normalize_timestamp, normalize_validity_window


def _session(row):
    value = row.get("sessionId")
    if value is None:
        return ""
    if not isinstance(value, str) or value != value.strip() or "\x00" in value:
        return None
    return value


def _eligible(binding, session, *, routed=False):
    if session is None:
        return False
    messenger = binding.platform not in {"", "cli", "desktop", "tui", "local", "api_server"}
    if messenger or binding.user or binding.chat or binding.account:
        return bool(session and binding.platform and binding.user and binding.chat)
    return bool(session) or not (routed or binding.platform)


def _matches(binding, row):
    expected = binding.as_dict()
    if not consistent_owner(row, expected):
        return False
    # Agent-private ACL hashes alone do not identify the peer. Require positive
    # evidence for every messenger field, including the account when supplied.
    if binding.user or binding.chat or binding.account:
        stamp = row.get("aclBindings")
        if not isinstance(stamp, Mapping):
            return False
        for key, field in (("platform", "ownerPlatform"), ("chat", "chatScope"), ("user", "ownerUser")):
            if stamp.get(key) != expected[key] or row.get(field) != expected[key]:
                return False
        if (stamp.get("account") or "") != binding.account:
            return False
    return True


def same_graph_session(binding, record, neighbor):
    """Only compare assertions within one session during online graph materialization."""
    session = _session(record)
    if binding is None:
        return (session == _session(neighbor) == "" and not any(
            row.get(k) for row in (record, neighbor)
            for k in ("ownerPlatform", "ownerUser", "chatScope", "aclBindings")))
    return (_eligible(binding, session) and session == _session(neighbor)
            and _matches(binding, record) and _matches(binding, neighbor))


def _caller_session(runtime, incoming):
    session = _session(incoming)
    if (getattr(runtime, "_store_session_id", session) != session
            or not _eligible(runtime.scope_binding, session, routed=runtime.config.get("_hermesRoutedSession"))):
        return None
    return session


def same_store_session(runtime, incoming, row):
    """Check exact caller, physical scope and stamped origin even on journal replay."""
    session = _caller_session(runtime, incoming)
    return (session is not None and _session(row) == session
            and runtime._card_matches_scope(row) and _matches(runtime.scope_binding, row))


def store_session_clause(runtime, incoming):
    """Filter before limiting ANN results. None forbids any candidate lookup."""
    session = _caller_session(runtime, incoming)
    if session is None:
        return None
    if not session:
        return "(sessionId = '' OR sessionId IS NULL)"
    return "sessionId = '" + session.replace("'", "''") + "'"


def duplicate_tool_card(runtime, incoming):
    """Reuse an exact active tool write in this session, preserving distinct lifetimes."""
    clause = store_session_clause(runtime, incoming)
    if clause is None:
        return None
    table, _ = runtime._table(create=False)
    required = {"agentId", "scopeKey", "sessionId", "status", "sourceRole"}
    if table is None or not required.issubset(runtime._schema_names(table)):
        return None
    scope = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    rows = table.search(incoming["vector"]).where(
        f"{scope} AND {clause} AND status = 'active' AND sourceRole = 'tool'"
    ).limit(16).to_list()
    bounds = normalize_validity_window(incoming["validFrom"], incoming["validUntil"])
    for row in rows:
        if (row.get("id") and same_store_session(runtime, incoming, row)
                and row.get("sourceRole") == "tool" and row.get("status") == "active"
                and row.get("content") == incoming["content"]
                and normalize_validity_window(row.get("validFrom"), row.get("validUntil")) == bounds
                and normalize_timestamp(row.get("expiresAt")) == incoming["expiresAt"]
                and runtime._eligible_merge_source(row)):
            return row["id"]
    return None
