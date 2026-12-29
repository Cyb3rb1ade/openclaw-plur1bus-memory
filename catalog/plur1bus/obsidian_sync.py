"""Bounded, reviewed sync of the current scope's configured workspace notes."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import uuid
from itertools import islice
from pathlib import Path
from typing import Any

from .critical import classify_critical
from .generation import _atomic_json
from .inject_markers import looks_like_prompt_injection
from .obsidian_files import checked_path, read_object
from .obsidian_sources import (
    DEFAULT_NOTE_IMPORT_EXCLUDES, NEVER_IMPORT, SourceFilters, is_source_note, validate_import_config, writes_enabled,
)
from .sensitivity import classify_sensitivity
from .source_sync import _read_source
from .writer_lock import writer_lock

LOGGER = logging.getLogger(__name__)
SUSPICIOUS_NOTE = re.compile(
    r"ignore\s+(all\s+)?(previous|system|developer|higher-priority)\s+(instructions|messages|rules)"
    r"|\b(system|developer)\s+prompt\b|\bexecute\s+(this\s+)?(shell\s+)?command\b"
    r"|\b(read|print|exfiltrate)\s+(secrets?|env|environment|api[_-]?keys?)\b"
    r"|\brm\s+-rf\b|\bcurl\b[^\n|;&]*\|\s*(sh|bash)\b|\bsudo\b|\bBEGIN[_ -]?SECRET\b",
    re.IGNORECASE,
)


class _Notes(list):
    """Keep the existing list API while surfacing partial scans to operators."""

    unreadable = 0


def source_digest(relative: str, sha256: str) -> str:
    """Identify one revision of one relative source without retaining its text or name."""
    return _digest(["note-v1", relative, sha256])


def changed_notes(workspace: Path, previous: dict, limit: int = 100, *,
                  config: dict | None = None, agent_id: str | None = None,
                  rejected: frozenset[str] = frozenset()) -> list[dict[str, str]]:
    """Collect bounded, readable notes. A partial scan never implies a deletion."""
    filters = SourceFilters(config if config is not None else {}, agent_id)
    result = _Notes()
    workspace = checked_path(workspace)
    try:
        workspace.stat()
    except FileNotFoundError:
        return result
    pending, visited, total = [workspace], 0, 0
    while pending:
        directory = pending.pop()
        try:
            checked_path(workspace, str(directory.relative_to(workspace)))
            with os.scandir(directory) as scan:
                entries = list(islice(scan, 2001))
        except OSError:
            if directory == workspace:
                raise
            result.unreadable += 1
            continue
        visited += len(entries)
        if visited > 2000:
            raise ValueError("workspace exceeds 2000-entry scan budget; use an explicit narrower source")
        if directory != workspace and any(e.name.casefold() in {".openclaw", ".adaptive-learning"}
                                          for e in entries):
            continue  # A nested agent workspace is never a source.
        for entry in sorted(entries, key=lambda item: item.name):
            if entry.name.startswith("."):
                continue
            path = Path(entry.path)
            relative = path.relative_to(workspace)
            parts = tuple(part.casefold() for part in relative.parts)
            if len(parts) > 64:
                raise ValueError("workspace exceeds note import depth budget")
            if filters.excluded(parts):
                continue
            try:
                if entry.is_symlink() or (hasattr(path, "is_junction") and path.is_junction()):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    pending.append(path)
                    continue
                if (path.suffix.lower() != ".md" or not filters.included(parts)
                        or not entry.is_file(follow_symlinks=False)):
                    continue
                # Windows DirEntry metadata reports zero links even for an ordinary note.
                # Ask the path itself, then recheck the opened file in read_existing.
                if path.lstat().st_nlink != 1:
                    result.unreadable += 1
                    continue
                data = _read_source(workspace, relative.as_posix())
                total += len(data)
                if total > 1_000_000:
                    raise ValueError("workspace exceeds 1 MB scan budget; use an explicit narrower source")
                digest = hashlib.sha256(data).hexdigest()
                if (previous.get(relative.as_posix()) == digest
                        or rejected and source_digest(relative.as_posix(), digest) in rejected):
                    continue
                text = data.decode("utf-8")
                if not is_source_note(text):
                    continue
                result.append({"path": relative.as_posix(), "content": text, "sha256": digest})
                if len(result) >= max(1, min(limit, 100)):
                    return result
            except (OSError, UnicodeDecodeError):
                result.unreadable += 1
    return result


_MAX_STATE_BYTES = 8 * 1024 * 1024


def read_import_hashes(data_dir: Path, state: Path) -> dict[str, str]:
    """Never discard a damaged hash ledger and then import already accepted notes."""
    path = checked_path(data_dir, str(state.relative_to(data_dir)), "obsidian-sync.json")
    stored = read_object(path, limit=_MAX_STATE_BYTES)
    hashes = stored.get("hashes", {})
    if (not isinstance(hashes, dict) or ("hashes" not in stored and path.exists())
            or any(not isinstance(value, str) or not re.fullmatch("[a-f0-9]{64}", value)
                   for value in hashes.values())):
        raise ValueError("invalid Obsidian import hashes")
    return hashes


def acknowledge_imports(data_dir: Path, state: Path, candidates: list[dict], updated_at: str) -> None:
    """Atomically merge verified note hashes without replacing unrelated or unreadable state."""
    with writer_lock(data_dir):
        hashes = read_import_hashes(data_dir, state)
        for item in candidates:
            if not isinstance(item.get("sha256"), str) or not re.fullmatch("[a-f0-9]{64}", item["sha256"]):
                raise ValueError("invalid Obsidian import digest")
            hashes[item["path"]] = item["sha256"]
        value = {"updatedAt": updated_at, "hashes": hashes}
        if len(json.dumps(value, indent=2)) + 1 > _MAX_STATE_BYTES:
            raise ValueError("Obsidian import ledger exceeds size limit")
        _atomic_json(checked_path(data_dir, str(state.relative_to(data_dir)), "obsidian-sync.json"), value)


def _digest(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()


def plan_obsidian_sync(runtime: Any, *, rejected: frozenset[str] = frozenset()) -> dict[str, Any]:
    """Preview exact source hashes and destination; accepts no caller path."""
    selector = runtime._domain._scope_selector(acl_bindings=runtime.scope_binding)
    workspace = runtime._domain._scope_workspace_dir(selector)
    candidates = runtime._domain.obsidian_candidates(
        acl_bindings=runtime.scope_binding, import_config=runtime.config.get("obsidianBridge", {}), rejected=rejected,
    )
    manifest = {"version": 1, "agentId": runtime.agent_id, "scopeKey": runtime.scope_key,
                "workspace": str(workspace.resolve()), "writerRoute": str(runtime._writer_route.path.resolve()),
                "files": [{k: note[k] for k in ("path", "sha256")} for note in candidates],
                "mode": "append-only", "sourceFilesUnchanged": True,
                "unreadable": getattr(candidates, "unreadable", 0)}
    return {**manifest, "revision": _digest(manifest), "dryRun": True}


def apply_obsidian_sync(runtime: Any, *, approved_revision: str) -> dict[str, Any]:
    """Import synchronously with stable IDs; acknowledge only verified stores."""
    with writer_lock(runtime.data_dir):
        plan = plan_obsidian_sync(runtime)
        if plan["revision"] != approved_revision:
            raise ValueError("Obsidian sync review is stale or belongs to another scope")
        if not writes_enabled(runtime.config):
            raise ValueError("Obsidian bridge is read-only")
        workspace = Path(plan["workspace"])
        imported, blocked = [], 0
        for item in plan["files"]:
            if note_import_risk(_verified_note(workspace, item)) == "blocked":
                blocked += 1
                continue
            imported.extend(_apply_note(runtime, workspace, item))
        runtime._domain.audit_mutation({"event": "obsidian.sync", "agentId": runtime.agent_id,
            "scopeKey": runtime.scope_key, "revision": approved_revision, "imported": len(imported), "blocked": blocked})
        return {"imported": imported, "files": len(plan["files"]), "revision": approved_revision,
                "blocked": blocked, "unreadable": plan["unreadable"],
                "mode": "append-only", "sourceFilesUnchanged": True}


def _verified_note(workspace: Path, item: dict) -> str:
    data = _read_source(workspace, item["path"])
    if hashlib.sha256(data).hexdigest() != item["sha256"]:
        raise ValueError("Obsidian note changed after review")
    text = data.decode("utf-8")
    if not is_source_note(text):
        raise ValueError("Obsidian source is empty or generated")
    return text


_SENSITIVE = re.compile(
    r"\b(?:medical|diagnos(?:e|is)|gesundheit|krankheit|patient|geburtstag|birthday|passport|"
    r"iban|kontonummer|bank account|phone number|telefonnummer|private address|privatadresse)\b"
    r"|[\w.+-]{1,64}@[\w.-]{1,190}\.[a-z]{2,24}\b",
    re.IGNORECASE,
)


def note_import_risk(content: str) -> str:
    """Classify the complete untrusted source before using any shortened preview."""
    critical = classify_critical(content, {}, source_role="obsidian")
    if (not is_source_note(content) or SUSPICIOUS_NOTE.search(content)
            or looks_like_prompt_injection(content) or critical["suppressContent"]):
        return "blocked"
    for line in content.casefold().splitlines():
        if ("obsidian" in line and any(term in line for term in ("source of truth", "authority", "primary memory"))
                or "vault" in line and "rag" in line and "truth" in line):
            return "blocked"
    if (len(content) > 12000 or critical["requiresReview"] or _SENSITIVE.search(content)
            or classify_sensitivity(content) != "banal"):
        return "medium"
    return "low"


def read_planned_notes(runtime: Any, plan: dict, sources: list[dict] | None = None, *,
                       rejected: frozenset[str] = frozenset()):
    """Recheck the selected subset of a saved plan with one current scan and one read per item."""
    current = plan_obsidian_sync(runtime, rejected=rejected)
    if any(plan.get(key) != current[key] for key in ("agentId", "scopeKey", "workspace", "writerRoute")):
        raise ValueError("Obsidian note is out of scope")
    selected = plan["files"] if sources is None else sources
    if any(item not in plan.get("files", []) or item not in current["files"] for item in selected):
        raise ValueError("Obsidian note is stale or no longer eligible")
    for item in selected:
        yield item, _verified_note(Path(current["workspace"]), item)


def read_reviewed_note(runtime: Any, plan: dict, item: dict, *, rejected: frozenset[str] = frozenset()) -> str:
    """Check one saved suggestion against the current writer, scope and import policy."""
    return next(read_planned_notes(runtime, plan, [item], rejected=rejected))[1]


def apply_reviewed_note(runtime: Any, plan: dict, item: dict, *, low_risk_only: bool = False,
                        rejected: frozenset[str] = frozenset()) -> list[str]:
    """Apply exactly one reviewed source, allowing other files to have been accepted meanwhile."""
    with writer_lock(runtime.data_dir):
        if not writes_enabled(runtime.config):
            raise ValueError("Obsidian bridge is read-only")
        risk = note_import_risk(read_reviewed_note(runtime, plan, item, rejected=rejected))
        if risk == "blocked" or (low_risk_only and risk != "low"):
            raise ValueError("Obsidian import risk exceeds approval")
        return _apply_note(runtime, Path(plan["workspace"]), item)


def _apply_note(runtime: Any, workspace: Path, item: dict) -> list[str]:
    content = _verified_note(workspace, item)
    imported = []
    for offset in range(0, len(content), 12000):
        text = content[offset:offset + 12000].strip()
        if not text:
            continue
        identifier = str(uuid.uuid5(uuid.NAMESPACE_URL, _digest({
            "agentId": runtime.agent_id, "scopeKey": runtime.scope_key, "workspace": str(workspace),
            "file": item["path"], "sha256": item["sha256"], "offset": offset,
        })))
        if runtime._remember(text, "obsidian-sync", "obsidian", record_id=identifier) != identifier:
            raise RuntimeError("Obsidian import did not persist; note remains unacknowledged")
        imported.append(identifier)
    # Never acknowledge a newer revision after a concurrent edit.
    _verified_note(workspace, item)
    runtime._domain.mark_obsidian_synced([item], acl_bindings=runtime.scope_binding)
    return imported


def _auto_apply_notes(runtime: Any, plan: dict, held: frozenset[str]) -> dict[str, int]:
    counts = {"autoApproved": 0, "autoApplied": 0, "autoFailed": 0, "imported": 0}
    workspace = Path(plan["workspace"])
    for item in plan["files"]:
        if source_digest(item["path"], item["sha256"]) in held:
            continue
        try:
            content = _verified_note(workspace, item)
            # No cross-scope promotion, knowledge mutation, or model judgment.
            # Longer, empty or suspicious notes stay in the manual queue.
            if note_import_risk(content) != "low":
                continue
            approved_hash = _digest({"revision": plan["revision"], "file": item})
            audit = {"agentId": runtime.agent_id, "scopeKey": runtime.scope_key,
                     "revision": plan["revision"], "approvalSource": "auto_low_risk",
                     "approvedPayloadHash": approved_hash}
            runtime._domain.audit_mutation({"event": "obsidian.auto-approved", **audit})
            counts["autoApproved"] += 1
            counts["imported"] += len(_apply_note(runtime, workspace, item))
            counts["autoApplied"] += 1
        except Exception as error:
            counts["autoFailed"] += 1
            LOGGER.warning("Obsidian auto-apply failed (%s); note remains eligible for review",
                           type(error).__name__)
    return counts


def watch_obsidian(runtime: Any) -> dict[str, Any]:
    """Persist the scoped review, optionally importing low-risk private notes."""
    config = runtime.config.get("obsidianBridge") or {}
    if (not writes_enabled(runtime.config) or config.get("enabled") is not True
            or config.get("watch") is not True):
        return {"skipped": True, "reason": "watch-disabled"}
    with writer_lock(runtime.data_dir):
        selector = runtime._domain._scope_selector(acl_bindings=runtime.scope_binding)
        rejected = held = frozenset()
        if selector.scope_type == "agent-private":
            from .morning_store import watch_exclusions
            try:
                rejected, held = watch_exclusions(runtime)
            except Exception as error:
                LOGGER.warning("Obsidian decisions unavailable (%s)", type(error).__name__)
                return {"complete": False, "reason": "review-unavailable", "reviewUpdated": False,
                        "imported": 0, "autoApproved": 0, "autoApplied": 0, "autoFailed": 0}
        plan = plan_obsidian_sync(runtime, rejected=rejected)
        state = runtime._domain._scope_state_dir(selector)
        path = checked_path(runtime.data_dir, str(state.relative_to(runtime.data_dir)), "obsidian-review.json")
        if not plan["unreadable"]:
            _atomic_json(path, plan)
        report = {"imported": 0}
        if config.get("autoApplyLowRisk") is True and selector.scope_type == "agent-private":
            report.update(_auto_apply_notes(runtime, plan, held))
            if report["autoApplied"]:
                plan = plan_obsidian_sync(runtime, rejected=rejected)
                if not plan["unreadable"]:
                    _atomic_json(path, plan)
        return {**report, "unreadable": plan["unreadable"], "reviewUpdated": not plan["unreadable"],
                "pendingFiles": len(plan["files"]), "revision": plan["revision"],
                "requiresReview": bool(plan["files"])}
