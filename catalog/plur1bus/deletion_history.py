"""One scope-aware deletion decision for offline recovery and explicit shared copies."""
from __future__ import annotations

from collections import defaultdict
import json

from .card_ownership import identity_key
from .evidence_scope import consistent_owner
from .namespaces import ScopeBinding, legacy_agent_private_scope_key
from .tombstone import content_fingerprint, read_tombstones_from_registry
from .valid_time import normalize_timestamp
from .validation import ValidationError, safe_agent_id, safe_memory_id


def _owner(event):
    acl = event.get("aclBindings") or {}
    binding = ScopeBinding(
        event["agentId"], event["scope"],
        workspace_identity=event.get("workspaceId") or event.get("workspaceKey") or acl.get("workspaceIdentity", ""),
        platform=event.get("ownerPlatform") or acl.get("platform", ""),
        user_id=event.get("ownerUserId") or acl.get("userId", ""),
        chat_id=event.get("chatId") or acl.get("chatId", ""),
        account=acl.get("account", ""),
    )
    if (event.get("scopeKey") not in (None, "", binding.scope_key)
            or not consistent_owner({"aclBindings": acl}, binding.as_dict())):
        raise ValidationError("deletion scope does not match its owner")
    return binding


def _resolved(events):
    """Require a settled, immutable identity for each recorded deletion attempt."""
    groups = defaultdict(list)
    for event in events:
        key = event.get("tombstoneId")
        if not key:
            if event["status"] != "committed":
                raise ValidationError("unidentified deletion attempt")
            yield event
        else:
            groups[safe_memory_id(key)].append(event)
    for rows in groups.values():
        identities = {json.dumps({k: v for k, v in row.items() if k not in {
            "status", "settlement", "deleteSettledAt", "repairedAt", "repairSource",
        }}, sort_keys=True) for row in rows}
        states = {row["status"] for row in rows}
        if len(identities) != 1 or {"committed", "failed"} <= states:
            raise ValidationError("conflicting deletion history")
        if "committed" in states:
            yield next(row for row in rows if row["status"] == "committed")
        elif "failed" not in states or any(row.get("settlement") for row in rows):
            raise ValidationError("unfinished deletion, repair the registry before recovery")


class DeletionIndex:
    """Match IDs, lineage and older text only under the original agent and scope."""

    def __init__(self, agent, events):
        self.agent = safe_agent_id(agent)
        self.ids = defaultdict(dict)
        self.text = defaultdict(dict)
        self.committed = list(_resolved(events))
        for event in self.committed:
            owner = _owner(event)
            if owner.agent_id != self.agent:
                raise ValidationError("foreign deletion history")
            refs = event.get("refs") or {}
            if not isinstance(refs, dict) or not isinstance(refs.get("previousVersions", []), list):
                raise ValidationError("invalid deletion lineage")
            for identifier in (event["memoryId"], event.get("canonicalOriginId"),
                               event.get("previousVersion"), *refs.get("previousVersions", [])):
                if identifier:
                    self.ids[safe_memory_id(identifier)][owner.scope_key] = owner
            fingerprint = event["contentFingerprint"]
            if fingerprint != content_fingerprint(""):
                entries = self.text[fingerprint]
                deleted = normalize_timestamp(event.get("deletedAt")) or float("inf")
                prior = entries.get(owner.scope_key)
                entries[owner.scope_key] = (owner, max(deleted, prior[1] if prior else 0))

    @classmethod
    def read(cls, root, agent):
        """Read without allowing a lookup or restore preview to change the registry."""
        return cls(agent, read_tombstones_from_registry(root, agent, repair_torn_tail=False))

    def blocks(self, row, *, shared=False):
        """Reject ambiguous ownership of a matching row before it can be published."""
        if not self.committed:
            return False
        candidates = {}
        for field in (("originId", "canonicalOriginId") if shared else ("id", "canonicalOriginId")):
            identifier = row.get(field)
            if identifier:
                candidates.update(self.ids.get(identity_key(identifier), {}))
        if not shared:
            fingerprint = content_fingerprint(row.get("content") or row.get("text"))
            written = max(normalize_timestamp(row.get(k)) for k in ("createdAt", "versionCreatedAt"))
            for key, (owner, deleted) in self.text.get(fingerprint, {}).items():
                if written <= deleted:
                    candidates[key] = owner
        if not candidates:
            return False
        key = row.get("scopeKey")
        if key in (None, "", "private", legacy_agent_private_scope_key()):
            if row.get("scopeType") not in (None, "", "agent-private"):
                raise ValidationError("unbound deletion candidate")
            key = ScopeBinding(self.agent).scope_key
            row = dict(row, scopeKey=key)
        owner = candidates.get(key)
        if not owner:
            return False
        if not consistent_owner(row, owner.as_dict()):
            raise ValidationError("deletion candidate has contradictory ownership")
        return True
