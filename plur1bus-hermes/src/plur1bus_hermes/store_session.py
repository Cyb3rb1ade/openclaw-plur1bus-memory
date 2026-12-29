"""Constrain write-time comparisons without narrowing ordinary cross-turn recall."""
from __future__ import annotations

from collections.abc import Mapping

from .evidence_scope import consistent_owner
from .namespaces import scope_where_clause
from .merge_policy import (
    blocked_for_merge, duplicate_key, metadata_consistent, prose_variant, protected, semantic_enabled,
    similar_vectors, strictest_level,
)
from .sensitivity import SENSITIVITY_LEVELS, classify_sensitivity
from .validation import safe_memory_id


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
            and all(row.get(field) in (None, "", runtime.scope_binding.account) for field in ("account", "accountId"))
            and runtime._card_matches_scope(row) and _matches(runtime.scope_binding, row))


def store_session_clause(runtime, incoming):
    """Filter before limiting ANN results. None forbids any candidate lookup."""
    session = _caller_session(runtime, incoming)
    if session is None:
        return None
    if not session:
        return "(sessionId = '' OR sessionId IS NULL)"
    return "sessionId = '" + session.replace("'", "''") + "'"


def unique_row(runtime, table, key):
    """A reused ID cannot authorize a write even if the first hit looks valid."""
    try:
        identifier = safe_memory_id(key)
    except ValueError:
        return None
    scope = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    matches = table.search().where(f"id = '{identifier}' AND {scope}").limit(2).to_list()
    return matches[0] if len(matches) == 1 else None


def source_level(runtime, row, *, duplicate=False):
    """Read protection from this writer's scoped metadata, never from an ANN hit alone."""
    if not runtime._eligible_merge_source(row) or protected(row):
        return None
    domain = runtime._domain
    selector = domain._scope_selector(acl_bindings=runtime.scope_binding)
    lookup = domain._metadata_rows_by_ids(selector, [row["id"]])
    if not lookup["complete"] or len(lookup["rows"]) != 1:
        return None
    metadata = domain._metadata_json(lookup["rows"][0])
    if (not metadata.get("sensitivity") or not metadata_consistent(row, metadata)
            or blocked_for_merge(domain, selector, row["content"])):
        return None
    level = strictest_level(row, metadata)
    if duplicate:
        # A downgraded persisted verdict must never subsume the incoming
        # full-text protection just because both texts currently look alike.
        floor = SENSITIVITY_LEVELS.index(classify_sensitivity(row["content"]))
        if any(SENSITIVITY_LEVELS.index(item["sensitivity"]) < floor
               for item in (row, metadata) if item.get("sensitivity")):
            return None
    elif level == "confidential":
        return None
    return level


def duplicate_store_card(runtime, incoming):
    """Reuse only interchangeable plain writes, independent of vector rank."""
    clause = store_session_clause(runtime, incoming)
    key = duplicate_key(incoming)
    if clause is None or key is None or "\x00" in incoming["content"]:
        return None
    table, _ = runtime._table(create=False)
    required = {"id", "content", "agentId", "scopeKey", "sessionId", "status", "sourceRole"}
    if table is None or not required.issubset(runtime._schema_names(table)):
        return None
    scope = scope_where_clause(runtime.scope_binding, include_legacy_private=False)
    role, text = key[:2]
    escaped = text.replace("'", "''")
    where = f"{scope} AND {clause} AND status = 'active' AND sourceRole = '{role}'"
    exact = f"replace(replace(content, '\r\n', '\n'), '\r', '\n') = '{escaped}'"
    offset = 0
    while True:
        matches = table.search().where(f"{where} AND {exact}").offset(offset).limit(64).to_list()
        for row in matches:
            if (same_store_session(runtime, incoming, row) and duplicate_key(row) == key
                    and unique_row(runtime, table, row["id"]) == row and source_level(runtime, row, duplicate=True)):
                return row["id"]
        if len(matches) < 64:
            break
        offset += len(matches)
    if (role == "assistant" or not semantic_enabled(runtime.config) or not runtime.experience.enabled("merging")
            or classify_sensitivity(text) == "confidential"):
        return None
    for row in table.search(incoming["vector"]).where(where).limit(5).to_list():
        other = duplicate_key(row)
        if (not other or key[2:] != other[2:] or not same_store_session(runtime, incoming, row)
                or not prose_variant(text, other[1]) or not similar_vectors(row.get("vector"), incoming["vector"], .95)):
            continue
        current = unique_row(runtime, table, row["id"])
        if (current and duplicate_key(current) == other and same_store_session(runtime, incoming, current)
                and source_level(runtime, current, duplicate=True) == classify_sensitivity(text)):
            return current["id"]
    return None


def duplicate_tool_card(runtime, incoming):
    """Compatibility entry point restricted to manual tool writes."""
    return duplicate_store_card(runtime, incoming) if incoming.get("sourceRole") == "tool" else None
