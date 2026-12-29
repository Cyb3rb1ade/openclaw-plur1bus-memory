"""Map one validated legacy owner to Hermes without granting a broader scope."""

from __future__ import annotations

import re
from collections.abc import Mapping

from .critical import is_confirmed
from .memory_kind import wiki_entry
from .namespaces import canonical_scope_binding, legacy_agent_private_scope_key
from .tombstone import partition_cards_by_tombstone_guard
from .validation import ValidationError, safe_agent_id
from .valid_time import normalize_timestamp

_SCOPE_NAMES = {"workspace_shared": "workspace", "agent_private": "agent-private", "global_user": "user"}
_GROUP = re.compile(r"(?:^|[:/])(?:group|supergroup|channel|guild|room)(?:$|[:/])", re.I)


def mapped_owner(row, source_agent, target_agent, *, require_agent=False):
    """Only unstamped cards from an agent's own table inherit that agent."""
    source_agent, target_agent = safe_agent_id(source_agent), safe_agent_id(target_agent)
    claims = [row]
    if isinstance(row.get("source"), Mapping):
        claims.append(row["source"])
    for key in ("aclBindings", "visibility", "origin"):
        stamp = row.get(key)
        if stamp is not None and stamp != "":
            if key == "origin" and stamp == "note" and wiki_entry(row):
                # OpenClaw's Wiki emitter uses the literal "note" as a provenance label.
                continue
            if key == "origin" and isinstance(stamp, str) and stamp in ("dm", "group"):
                # OpenClaw stores this as chat provenance on memory rows. Neo
                # may instead supply an ownership mapping under the same name.
                continue
            if not isinstance(stamp, Mapping):
                raise ValidationError("invalid migration ownership stamp")
            claims.append(stamp)

    def identity(*keys, normalize=None):
        values = set()
        for item in claims:
            for key in keys:
                value = item.get(key)
                if value is None or value == "":
                    continue
                if not isinstance(value, str) or not value.strip():
                    raise ValidationError("invalid migration ownership field")
                values.add(normalize.get(value, value) if normalize else value)
        if len(values) > 1:
            raise ValidationError("conflicting migration ownership fields")
        return next(iter(values), "")

    actor = identity("agentId", "storedBy")
    if actor != source_agent and (actor or require_agent):
        raise ValidationError("foreign or unbound migration agent")
    scope = identity("scope", "scopeType", "scope_type", normalize=_SCOPE_NAMES) or "agent-private"
    if scope not in {"agent-private", "workspace", "user", "chat"}:
        raise ValidationError("unrecognized migration scope")
    if not actor and scope != "agent-private":
        raise ValidationError("unattributed shared migration card")
    if row.get("sharedScope") or row.get("principalHash"):
        raise ValidationError("shared pool records require a separate migration")
    identity("workspaceId", "workspaceKey")  # Reject contradictory legacy routing aliases.
    workspace = identity("workspaceIdentity")
    if scope == "workspace":
        workspace = identity("workspaceIdentity", "workspaceId", "workspaceKey", "workspace")
    platform = identity("platform", "ownerPlatform")
    user = identity("userId", "ownerUser", "ownerUserId", "ownerId", "user")
    chat = identity("chatId", "chatScope", "sourceChatId", "chat")
    account = identity("account", "accountId")
    kinds = {str(item[key]).lower() for item in claims for key in ("chatType", "sourceChatType", "chatKind")
             if item.get(key) not in (None, "")}
    grouped = (row.get("origin") == "group" or bool(kinds.difference({"direct", "dm", "private", "one-to-one"}))
               or any(_GROUP.search(str(item.get(key) or "")) for item in claims
                      for key in ("sessionId", "sessionKey", "sourceSessionId", "sourceSessionKey"))
               or any(item.get(key) for item in claims for key in ("groupId", "sourceGroupId", "channelId", "isGroup")))
    if grouped and scope != "chat":
        raise ValidationError("group evidence requires an explicit chat binding")
    if ((scope == "agent-private" and (user or chat))
            or (scope == "workspace" and (not workspace or user or chat))
            or (scope == "user" and (not platform or not user))
            or (scope == "chat" and (not platform or not chat))):
        raise ValidationError("unbound migration scope or owner")
    options = dict(scopeType=scope, workspaceIdentity=workspace, platform=platform,
                   userId=user, chatId=chat, account=account)
    source = canonical_scope_binding(source_agent, **options)
    key = identity("scopeKey")
    if key and key != source.scope_key and not (scope == "agent-private" and key == legacy_agent_private_scope_key()):
        raise ValidationError("inconsistent migration scope key")
    if any(stamp.get("key") not in (None, "", source.scope_key, key) for stamp in claims[1:]):
        raise ValidationError("inconsistent nested migration scope key")
    if identity("ownerKey") not in ("", source.owner_key):
        raise ValidationError("inconsistent migration owner key")
    return canonical_scope_binding(target_agent, **options)


def keep_wiki_identity(row, card):
    """Import human-only records without granting them ordinary memory privileges."""
    if wiki_entry(row):
        card["sourceRole"] = "wiki"
        state = str(row.get("epistemicStatus") or "").strip().lower()
        card["epistemicStatus"] = state if state in ("disputed", "invalidated") else "untrusted"
    return card


def card_fields(row, source_agent, target_agent):
    """Keep critical decisions and validity bounds on the canonical target row."""
    binding = mapped_owner(row, source_agent, target_agent)
    return {
        "agentId": binding.agent_id, "scopeKey": binding.scope_key, "scopeType": binding.scope_type,
        "ownerKey": binding.owner_key, "workspaceIdentity": binding.workspace_identity,
        "ownerPlatform": binding.platform, "ownerUser": binding.user_id, "chatScope": binding.chat_id,
        "aclBindings": binding.as_dict(), "confirmed": is_confirmed(row.get("confirmed")),
        "validFrom": normalize_timestamp(row.get("validFrom")),
        "validUntil": normalize_timestamp(row.get("validUntil")),
        "expiresAt": normalize_timestamp(row.get("expiresAt")),
    }


def partition_import(base, agent_id, cards):
    """Respect the target's exact scope plus the original private import registry."""
    approved, blocked = [], []
    for card in cards:
        scope = card["scopeType"]
        if scope == "agent-private":
            _, denied = partition_cards_by_tombstone_guard(
                base, agent_id, [card], scope="workspace", workspace_identity="default")
            if denied:
                blocked.append(card)
                continue
        _, denied = partition_cards_by_tombstone_guard(
            base, agent_id, [card], scope=scope, workspace_identity=card["workspaceIdentity"],
            owner_user_id=card["ownerUser"], platform=card["ownerPlatform"], chat=card["chatScope"],
        )
        (blocked if denied else approved).append(card)
    return approved, blocked
