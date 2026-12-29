"""Shared ownership, evidence and retry rules for derived narratives and dreams."""
from __future__ import annotations

import hashlib
import json
import re
import uuid

from .critical import _contains_concrete_secret, can_use_for_automation, is_dream_card
from .evidence_scope import consistent_owner, exact_owner as exact_source
from .generation import _reject_symlink_components
from .inject_markers import is_host_notice, is_injected_context_text, looks_like_prompt_injection
from .sensitivity import evidence_sensitivity, is_confidential


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=True, default=str).encode()).hexdigest()


def route(config):
    return {"profile": str(config.get("_hermesProfile") or ""), "thread": str(config.get("_hermesThreadId") or "")}


def partition_key(config, scope):
    return digest([route(config), scope.as_dict() if hasattr(scope, "as_dict") else scope])[:32]


def record_id(mode, partition, key):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"plur1bus:{mode}:{partition}:{key}"))


def safe_text(text, recorded=None):
    return (isinstance(text, str) and bool(text.strip()) and not is_confidential(text, recorded)
            and not _contains_concrete_secret(text) and not is_host_notice(text)
            and not is_injected_context_text(text) and not looks_like_prompt_injection(text))


def usable_turn(row, selector, config):
    cognition = row.get("cognition")
    stamp = cognition.get("route") if isinstance(cognition, dict) else None
    if stamp is not None and stamp != route(config):
        return False
    if stamp is None and (config.get("_hermesThreadId")
                          or config.get("_hermesProfile") not in (None, "", "default", selector.agent_id)):
        return False
    return (row.get("role") in ("user", "assistant") and row.get("sourceRole") in (None, "", row["role"])
            and row.get("sourceMessageRole") in (None, "", row["role"]) and exact_source(row, selector)
            and can_use_for_automation(row) and safe_text(row.get("content"), row.get("sensitivity")))


def public_rem_rows(domain, selector, rows):
    """Respect both stored sidecar sensitivity and the current textual rule floor."""
    eligible = [row for row in rows if exact_source(row, selector) and not is_dream_card(row)
                and row.get("id") not in (None, "", "__schema__")
                and evidence_sensitivity(row, {}) in ("personal", "banal")
                and safe_text(row.get("content"), row.get("sensitivity"))]
    if not eligible:
        return []
    if domain._metadata_table() is None:
        if (domain._metadata_path / "metadata.lance").exists():
            raise ValueError("unavailable dream metadata")
        return eligible
    snapshot = domain._metadata_rows_by_ids(selector, [item.get("id") for item in eligible])
    if not snapshot["complete"]:
        raise ValueError("unavailable dream evidence")
    blocked = set()
    cards = {item["id"]: item for item in eligible}
    for projection in snapshot["rows"]:
        metadata = domain._metadata_json(projection)
        if (not metadata or is_dream_card(metadata) or not consistent_owner(metadata, selector.acl_bindings)
                or not can_use_for_automation(metadata) or metadata.get("status") not in (None, "", "active")
                or evidence_sensitivity(cards[projection["id"]], metadata) not in ("personal", "banal")):
            blocked.add(projection["id"])
    return [row for row in eligible if row.get("id") not in blocked]


def diary_workspace(domain, selector):
    """A route-specific private narrative never becomes another profile's diary entry."""
    workspace = domain._scope_workspace_dir(selector)
    fields = selector.acl_bindings
    if (any(fields.get(name) for name in ("userId", "chatId", "account")) or domain.config.get("_hermesThreadId")
            or domain.config.get("_hermesProfile") not in (None, "", "default", domain.agent_id)):
        workspace /= ".dream-partitions/" + partition_key(domain.config, fields)
    return workspace


def read_records(domain, path, selector):
    """A torn receipt is unknown. Silently skipping it could duplicate external work."""
    _reject_symlink_components(domain.data_dir, path, message="unsafe dream journal")
    if not path.exists():
        return []
    entries = []
    partition = partition_key(domain.config, selector.acl_bindings)
    with path.open(encoding="utf-8", newline="") as handle:
        for line in handle:
            value = json.loads(line)
            if not line.endswith("\n") or not isinstance(value, dict):
                raise ValueError("invalid dream journal")
            if (value.get("scopeKey") == selector.scope_key and exact_source(value, selector)
                    and value.get("partition", partition) == partition):
                entries.append(value)
    return entries


class DreamProgress:
    """A bounded, text-free, per-owner attempt record, separate from the report."""

    def __init__(self, domain, selector, mode, now):
        self.domain = domain
        self.now = now.timestamp()
        self.partition = partition_key(domain.config, selector.acl_bindings)
        folder = domain._scope_state_dir(selector) / "dream-progress"
        self.path = folder / f"{mode}-{self.partition}.json"
        _reject_symlink_components(domain.data_dir, self.path, message="unsafe dream progress")
        _reject_symlink_components(domain.data_dir, self.path.with_suffix(".json.tmp"), message="unsafe dream progress")
        self.state = json.loads(self.path.read_text(encoding="utf-8")) if self.path.exists() else {}
        if not isinstance(self.state, dict) or self.state.get("partition", self.partition) != self.partition:
            raise ValueError("invalid dream progress")

        # Human turn IDs are stable even after Neo archives derived output.
        # Keep only hashes, independent of the size of a model context.
        covered = self.state.get("covered", [])
        if (not isinstance(covered, list)
                or any(not isinstance(item, str) or not re.fullmatch(r"[0-9a-f]{64}", item) for item in covered)):
            raise ValueError("invalid dream coverage")
        self.covered = set(covered)
        exhausted = self.state.get("exhausted", [])
        if (not isinstance(exhausted, list)
                or any(not isinstance(item, str) or not re.fullmatch(r"[0-9a-f]{64}", item) for item in exhausted)):
            raise ValueError("invalid dream retry record")
        self.exhausted = set(exhausted)

    def save(self, **state):
        if self.covered:
            state["covered"] = sorted(self.covered)
        if self.exhausted:
            state["exhausted"] = sorted(self.exhausted)
        self.state = {**state, "partition": self.partition}
        self.domain._write_json(self.path, self.state)

    def reserve(self, key, **context):
        """Retain a failed batch with increasing delay. Never spin indefinitely."""
        attempts = 0
        if self.state.get("key") == key:
            attempts = self.state.get("attempts", 0)
            if attempts >= 5:
                return {"executed": False, "complete": False, "reason": "attempt-limit", "attempts": attempts}
            if self.now < self.state.get("retryAfter", 0):
                return {"executed": False, "complete": False, "reason": "retry-later", "attempts": attempts}
        self.save(key=key, attempts=attempts + 1, retryAfter=self.now + min(3600, 60 * 2 ** attempts), **context)
        return None


def echo_text(raw, sensitivity=None):
    """Preserve the ending of a bounded, nonconfidential hypothesis."""
    if not safe_text(raw, sensitivity):
        return ""
    text = " ".join(raw.split())
    return text if len(text) <= 500 else text[:298].rstrip() + " … " + text[-199:].lstrip()
