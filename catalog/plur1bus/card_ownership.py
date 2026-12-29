"""Cross-check the canonical writer row against ownership claims in both projections."""

from __future__ import annotations

from collections.abc import Mapping
import json
import re
import uuid

from .namespaces import ScopeBinding, legacy_agent_private_scope_key
from .validation import ValidationError, safe_memory_id


_ALIASES = {
    "agent": ("agentId", "agent_id", "storedBy"),
    "scope": ("scope", "scopeType", "scope_type"),
    "scopeKey": ("scopeKey",),
    "ownerKey": ("ownerKey",),
    "workspace": ("workspaceIdentity", "workspace"),
    "workspaceId": ("workspaceId", "workspaceKey"),
    "platform": ("platform", "ownerPlatform"),
    "user": ("user", "userId", "ownerUser", "ownerUserId", "ownerId"),
    "chat": ("chat", "chatId", "chatScope", "sourceChatId"),
    "account": ("account", "accountId"),
}
_SCOPES = {"agent_private": "agent-private", "workspace_shared": "workspace", "global_user": "user"}
_CONFLICT = "source identity contradicts its ownership"


def identity_key(value):
    """Compare equivalent UUID spellings while retaining opaque pre-UUID identifiers."""
    try:
        return safe_memory_id(value)
    except ValidationError:
        return value


def portable_memory_id(raw_id, source_agent: str) -> str:
    """Preserve valid UUIDs and deterministically translate legacy identifiers."""
    value = str(raw_id or "").strip()
    try:
        return safe_memory_id(value)
    except ValidationError:
        if not value:
            raise ValidationError("legacy memory has no id")
        return str(uuid.uuid5(uuid.NAMESPACE_URL, f"plur1bus-openclaw:{source_agent}:{value}"))


def _unique(fields):
    value = dict(fields)
    if len(value) != len(fields):
        raise ValidationError("ambiguous source metadata")
    return value


def _stamps(record, *, depth=0, migrated=False):
    if depth > 5 or not isinstance(record, Mapping):
        raise ValidationError("invalid source ownership stamp")
    yield record, depth
    for name in ("aclBindings", "visibility", "origin", "ownership", "scopeBinding",
                 "sourceOwnership", "targetOwnership", "source", "target"):
        stamp = record.get(name)
        if name in ("source", "target") and not isinstance(stamp, Mapping):
            continue
        if stamp in (None, ""):
            continue
        if name == "origin" and stamp in ("dm", "group", "note"):
            continue
        if name == "visibility" and stamp in ("private", "agent-private"):
            continue
        yield from _stamps(stamp, depth=depth + 1)
    raw = record.get("metadataJson")
    if raw not in (None, ""):
        try:
            data = json.loads(raw, object_pairs_hook=_unique)
        except (ValueError, TypeError, RecursionError) as error:
            raise ValidationError("invalid source metadata") from error
        if not isinstance(data, Mapping):
            raise ValidationError("invalid source metadata")
        if data.get("id") not in (None, "", record.get("id")) and not (
                migrated and data["id"] == record.get("originalId")):
            raise ValidationError("inconsistent source metadata ID")
        # A migrated sidecar retains OpenClaw's original author next to the
        # remapped agent and the original ID. Only that exact provenance tuple
        # may explain a different storedBy on the original top-level payload.
        if (migrated and record.get("originalId") and record["originalId"] == data.get("id")
                and record.get("agentId") == data.get("agentId") and record.get("sourceAgent")
                and record["sourceAgent"] == data.get("storedBy")):
            del data["storedBy"]
        yield from _stamps(data, depth=depth + 1)


def validate_card(agent, card, metadata=None):
    """An absent legacy stamp is neutral. Two explicit, conflicting claims are never neutral."""
    claims = {"agent": agent}
    imported = False
    if metadata is not None:
        if metadata.get("id") != card.get("id"):
            raise ValidationError("inconsistent source metadata ID")
        original, source = metadata.get("originalId"), metadata.get("sourceAgent")
        imported = (card.get("sourceRole") in ("migration", "workspace-migration", "wiki")
                    and bool(original and source) and portable_memory_id(original, source) == card.get("id"))
        if original not in (None, "", card.get("id")) and not imported:
            raise ValidationError("inconsistent source metadata original ID")
    for projection in (card, metadata):
        if projection is None:
            continue
        for record, depth in _stamps(projection, migrated=imported and projection is metadata):
            if card.get("status") != "deleted" and (
                    record.get("hardDeleted") not in (None, False, 0, "", "0", "false")
                    or any(str(record.get(key) or "").strip().lower() in ("deleted", "tombstoned")
                           for key in ("status", "plur1bus_status", "legacyStatus"))):
                raise ValidationError("source lifecycle contradicts a deletion")
            for field, names in _ALIASES.items():
                if depth and field == "scopeKey":
                    names = (*names, "key")
                for name in names:
                    value = record.get(name)
                    if value in (None, ""):
                        continue
                    if not isinstance(value, str) or value != value.strip():
                        raise ValidationError(_CONFLICT)
                    if field == "scope":
                        value = _SCOPES.get(value, value)
                    if claims.setdefault(field, value) != value:
                        raise ValidationError(_CONFLICT)
    # Some early stores have only an opaque scope label. Compare labels exactly
    # above, and verify a native binding whenever the owning scope is specified.
    key, scope = claims.get("scopeKey"), claims.get("scope")
    if key in ("private", legacy_agent_private_scope_key(), ScopeBinding(agent).scope_key):
        if scope not in (None, "agent-private"):
            raise ValidationError(_CONFLICT)
        scope = "agent-private"
    if not scope:
        return
    workspace = claims.get("workspace", "")
    if scope == "workspace":
        if workspace and claims.get("workspaceId", workspace) != workspace:
            raise ValidationError(_CONFLICT)
        workspace = workspace or claims.get("workspaceId", "")
    elif claims.get("workspaceId") not in (None, agent, workspace):
        raise ValidationError(_CONFLICT)
    try:
        binding = ScopeBinding(agent, scope, workspace, claims.get("platform", ""),
                               claims.get("user", ""), claims.get("chat", ""), claims.get("account", ""))
    except ValueError as error:
        raise ValidationError(_CONFLICT) from error
    if (key and re.fullmatch("[a-fA-F0-9]{64}", key) and binding.scope_key != key
            or claims.get("ownerKey", binding.owner_key) != binding.owner_key):
        raise ValidationError(_CONFLICT)
