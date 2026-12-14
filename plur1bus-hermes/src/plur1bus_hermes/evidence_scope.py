"""Recheck the origin of derived evidence on every read, including cached edges."""

from __future__ import annotations

from collections.abc import Mapping

from .namespaces import legacy_agent_private_scope_key

_LEGACY_PRIVATE = legacy_agent_private_scope_key()
_SCOPES = {"agent_private": "agent-private", "workspace_shared": "workspace", "global_user": "user"}
_FIELDS = {
    "agentId": "agentId", "scopeType": "scopeType", "scopeKey": "scopeKey",
    "ownerKey": "ownerKey", "workspaceIdentity": "workspaceIdentity",
    "ownerUser": "userId", "ownerUserId": "userId", "ownerId": "userId",
    "ownerPlatform": "platform", "chatScope": "chatId",
}
_NESTED = {**_FIELDS, "scope": "scopeType", "key": "scopeKey", "workspace": "workspaceIdentity",
           "userId": "userId", "user": "userId", "chat": "chatId", "chatId": "chatId",
           "platform": "platform", "account": "account"}


def _matches(stamp, expected, fields):
    if not isinstance(stamp, Mapping):
        return False
    for key, destination in fields.items():
        value = stamp.get(key)
        if value is None or value == "":
            continue
        if not isinstance(value, str) or not value.strip():
            return False
        if destination == "scopeType":
            value = _SCOPES.get(value, value)
        if (destination == "scopeKey" and expected.get("scopeType") == "agent-private"
                and value == _LEGACY_PRIVATE):
            continue
        if value != expected.get(destination):
            return False
    return True


def consistent_owner(row: Mapping, expected: Mapping) -> bool:
    """Missing legacy stamps inherit the physical partition. Contradictory stamps never do."""
    if not _matches(row, expected, _FIELDS):
        return False
    for name in ("workspaceKey", "workspaceId"):
        if row.get(name) not in (None, "", expected.get("workspaceIdentity"), expected.get("agentId")):
            return False
    for key in ("aclBindings", "visibility", "origin"):
        stamp = row.get(key)
        if stamp is not None and not _matches(stamp, expected, _NESTED):
            return False
    if not any(key in row for key in ("sourceOwnership", "targetOwnership", "ownership", "ownershipStatus")):
        return True
    # Ownership-aware graph edges may never fall back to the parent agent alone.
    if row.get("ownershipStatus") != "bound":
        return False
    ownership = row.get("ownership")
    if not isinstance(ownership, Mapping):
        return False
    for end in ("source", "target"):
        stamp = row.get(end + "Ownership")
        if (not _matches(stamp, expected, _NESTED) or not stamp.get("agentId")
                or not stamp.get("scope") or stamp.get("schemaVersion") != 1):
            return False
        if stamp != ownership.get(end):
            return False
        identity = {"workspace": "workspaceIdentity", "user": "ownerUserId", "chat": "chatId"}.get(
            expected.get("scopeType"))
        if identity and not stamp.get(identity):
            return False
    return True
