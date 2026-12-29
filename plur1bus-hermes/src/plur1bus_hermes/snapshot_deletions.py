"""Reconcile offline backups with the current deletion history before a root swap.

Only the reviewed staging tree is writable. Never open a live LanceDB table in
preview, construct a path from an archive reference, or trust row counts alone.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import uuid
from contextlib import closing

from .deletion_history import DeletionIndex
from .file_lock import open_existing
from .file_io import sync_parent
from .namespaces import ScopeBinding
from .tombstone import (
    TombstoneRegistryReadError, archive_path_for, build_tombstone, content_fingerprint,
    is_valid_tombstone, read_tombstones_from_registry,
)
from .validation import ValidationError, resolve_inside, safe_agent_id, safe_memory_id

_AGENT = r"[A-Za-z0-9][A-Za-z0-9_-]{0,63}"
_REGISTRY = re.compile(rf"_tombstones/({_AGENT})\.jsonl")
_AUDIT = re.compile(rf"state/({_AGENT})/(?:scopes/[^/]+/)?destructive-operations\.jsonl")
_STORE = re.compile(rf"(?:lancedb|lancedb-namespaces/{_AGENT})/(?:({_AGENT})|\.({_AGENT})\.reembed-staged-[a-f0-9]{{24}})/memories\.lance")
_MEDIA = re.compile(rf"(?i:_media)/({_AGENT})/([0-9a-f]{{64}})/media\.sqlite3")


def _audit_events(source, relative):
    with os.fdopen(open_existing(resolve_inside(str(source), relative)), "rb") as stream:
        for line in stream:
            if not line.strip():
                continue
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValidationError("unreadable destructive operation log")
            yield event


def _unique_events(first, second):
    """Keep existing order and duplicates, append only missing historical events."""
    seen = {json.dumps(row, sort_keys=True) for row in first}
    return [row for row in second if json.dumps(row, sort_keys=True) not in seen]


def _protected(relative):
    return (relative.startswith(("_tombstones/", "archives/")) or _AUDIT.fullmatch(relative))


def _verified_archive(current, saved, live, event):
    """Bind an operation to its canonical archive, ignoring untrusted path directives."""
    agent, key = event["agentId"], event["scopeKey"]
    canonical = archive_path_for(current, agent, key, event["memoryId"])
    if event.get("archivePath") != str(canonical):
        raise ValidationError("unverified deletion archive path")
    name = canonical.relative_to(current).as_posix()
    path = resolve_inside(str(current if name in live else saved), name)
    try:
        with os.fdopen(open_existing(path), "rb") as stream:
            raw = stream.read(1_000_001)
            if len(raw) > 1_000_000:
                raise ValidationError("deletion archive is oversized")
            card = json.loads(raw)
    except (OSError, ValueError) as error:
        raise ValidationError("unavailable deletion archive") from error
    if (not isinstance(card, dict) or card.get("id") != event["memoryId"] or card.get("status") != "active"
            or card.get("agentId") != agent or card.get("scopeKey") != key
            or content_fingerprint(card.get("content") or card.get("text")) != event.get("contentFingerprint")):
        raise ValidationError("deletion archive does not prove the operation")
    return card


def _settle_attempt(event, current, before, saved, saved_inventory):
    """Consult the exact reviewed source. Never infer a deletion from an attempt alone."""
    import lancedb

    agent = safe_agent_id(event["agentId"])
    memory = safe_memory_id(event["memoryId"])
    live = before["files"] if before else {}
    card = _verified_archive(current, saved, live, event)
    refs = event.get("refs") or {}
    if not isinstance(refs, dict) or event.get("sourceOp") != "forget":
        raise ValidationError("unidentified deletion attempt")
    relative = refs.get("route")
    # Use the replaced store. A genuinely absent target can use only a proof
    # that was already included in the same snapshot as this intent.
    root, inventory = (current, before) if before is not None else (saved, saved_inventory)
    candidates = []
    for directory in inventory["directories"]:
        match = _STORE.fullmatch(directory)
        if not match or (match[1] or match[2]) != agent:
            continue
        candidate = Path(directory).parent.as_posix()
        if relative is not None and relative != candidate:
            continue
        db = lancedb.connect(str(resolve_inside(str(root), candidate)))
        candidates.extend(db.open_table("memories").search().where(
            f"id = '{memory}' AND agentId = '{agent}' AND scopeKey = '{card['scopeKey']}'"
        ).limit(2).to_list())
    if len(candidates) != 1 or {**candidates[0], "status": "active"} != card:
        raise ValidationError("unfinished deletion cannot be verified against its exact source")
    status = candidates[0]["status"]
    if status not in ("active", "deleted") or status == "active" and event.get("settlement"):
        raise ValidationError("unfinished deletion has contradictory lifecycle evidence")
    return {**event, "status": "committed" if status == "deleted" else "failed", "repairSource": "snapshot"}


def _rebuild_event(event, current, saved, live):
    card = _verified_archive(current, saved, live, event)
    original = safe_memory_id(event.get("tombstoneId"))
    deleted = event.get("deletedAt") or event.get("timestamp")
    if not deleted:
        raise ValidationError("deletion audit lacks a timestamp")
    recovered = build_tombstone(card=card, agent_id=event["agentId"], archive_ref=event["archivePath"],
                                acl_bindings=event.get("aclBindings"), deleted_at=deleted,
                                tombstone_id=str(uuid.uuid5(uuid.NAMESPACE_URL, "hermes-audit:" + original)))
    recovered.update(refs=event.get("refs") or {}, repairSource="snapshot-audit", originalTombstoneId=original)
    if not is_valid_tombstone(recovered, event["agentId"]):
        raise ValidationError("failed to reconstruct audited deletion")
    return recovered


def protection(saved, saved_inventory, current, before, include_media):
    """Plan a read-only union of current and snapshot records with canonical paths."""
    live = before["files"] if before else {}
    archived = saved_inventory["files"]
    histories, audit, additions = {}, {}, {}
    resolved = rebuilt = 0
    carry = {key: info for key, info in live.items() if _protected(key) and archived.get(key) != info}
    for key in sorted(set(carry) | set(archived)):
        match = _REGISTRY.fullmatch(key)
        if match:
            agent = safe_agent_id(match[1])
            try:
                old = read_tombstones_from_registry(saved, agent, repair_torn_tail=False) if key in archived else []
                new = read_tombstones_from_registry(current, agent, repair_torn_tail=False) if key in live else []
            except TombstoneRegistryReadError as error:
                raise ValidationError("unreadable deletion registry") from error
            extra = _unique_events(new, old)
            if key in live and extra:
                additions[key] = extra
            combined = new + extra
            settled = {row.get("tombstoneId") for row in combined if row["status"] != "attempted"}
            pending = {row.get("tombstoneId"): row for row in combined if row.get("tombstoneId") not in settled}
            for intent in pending.values():
                final = _settle_attempt(intent, current, before, saved, saved_inventory)
                additions.setdefault(key, []).append(final)
                combined.append(final)
                resolved += 1
            histories[agent] = DeletionIndex(agent, combined)
        elif key.startswith("_tombstones/") and key.endswith(".jsonl"):
            raise ValidationError("unexpected deletion registry path")
        elif _AUDIT.fullmatch(key):
            old = list(_audit_events(saved, key)) if key in archived else []
            new = list(_audit_events(current, key)) if key in live else []
            extra = _unique_events(new, old)
            if key in live and extra:
                additions[key] = extra
            audit[key] = new + extra
        elif key.startswith("archives/") and key in live and key in archived and archived[key] != live[key]:
            raise ValidationError("immutable deletion archive collision")
    for key, events in audit.items():
        agent = _AUDIT.fullmatch(key)[1]
        history = histories.get(agent)
        for event in events:
            if event.get("event") != "memory.deleted" or event.get("result") not in ("committed", "already_tombstoned"):
                continue
            owners = history.ids.get(safe_memory_id(event.get("memoryId")), {}) if history else {}
            if agent != event.get("agentId"):
                raise ValidationError("foreign deletion audit")
            if event.get("scopeKey") not in owners:
                recovered = _rebuild_event(event, current, saved, live)
                additions.setdefault(f"_tombstones/{agent}.jsonl", []).append(recovered)
                history = histories[agent] = DeletionIndex(agent, (history.committed if history else []) + [recovered])
                rebuilt += 1
    media = []
    if include_media:
        for key in sorted(set(archived) | set(live)):
            match = _MEDIA.fullmatch(key)
            if match:
                if any(key + suffix in files for files in (archived, live) for suffix in ("-journal", "-wal", "-shm")):
                    raise ValidationError("media database needs an offline checkpoint")
                scope = _media_scope(current, match[1], match[2])
                if key in archived:
                    _verify_media(resolve_inside(str(saved), key), scope)
                if key in live:
                    location = resolve_inside(str(current), key)
                    _verify_media(location, scope)
                    if key not in archived:
                        # Even a rollback to before a profile was created must
                        # retain its deletion history for a later restore.
                        with closing(sqlite3.connect(_readonly(location), uri=True)) as db:
                            if not db.execute("SELECT 1 FROM audit WHERE operation IN ('purge', 'delete') "
                                              "UNION ALL SELECT 1 FROM archive LIMIT 1").fetchone():
                                continue
                        carry[key] = live[key]
                media.append((key, key in live, key in archived, scope))
    return {"carry": carry, "additions": additions, "histories": histories, "media": media,
            "summary": {"committed": sum(len(h.committed) for h in histories.values()),
                        "mediaStores": len(media), "protectedFiles": len(carry),
                        "reconstructed": rebuilt, "resolvedAttempts": resolved}}


def _media_scope(root, agent, profile):
    acl = ScopeBinding(safe_agent_id(agent)).acl_binding
    return hashlib.sha256(f"{root.resolve()}\0{acl}\0{profile}".encode("utf-8")).hexdigest()


def _readonly(path):
    return path.as_uri() + "?mode=ro&immutable=1"


def _verify_media(path, scope):
    with closing(sqlite3.connect(_readonly(path), uri=True)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        if (db.execute("SELECT 1 FROM sqlite_master WHERE type IN ('trigger', 'view')").fetchone()
                or db.execute("SELECT scope FROM room WHERE singleton=1").fetchall() != [(scope,)]
                or db.execute("PRAGMA quick_check").fetchall() != [("ok",)]):
            raise ValidationError("unsafe or foreign media store")


def _reconcile_media(path, current, in_snapshot, scope):
    """Never replay removed blobs, purged archives or partially rebuilt vectors."""
    _verify_media(path, scope)
    removed = 0
    with closing(sqlite3.connect(path.as_uri() + "?mode=rw", uri=True)) as db, db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("PRAGMA secure_delete=ON")
        db.execute("PRAGMA synchronous=FULL")
        if current:
            _verify_media(current, scope)
            db.execute("ATTACH DATABASE ? AS retained", (_readonly(current),))
        db.execute("BEGIN IMMEDIATE")
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        for name in ("rebuild_vectors", "rebuild_plan"):
            if name in tables:
                db.execute(f"DELETE FROM {name}")
        if not in_snapshot:
            db.execute("DELETE FROM main.live")
        elif current:
            if db.execute("SELECT 1 FROM main.live m JOIN retained.live r ON m.id=r.id "
                          "WHERE m.digest<>r.digest OR m.modality<>r.modality OR m.createdAt<>r.createdAt LIMIT 1").fetchone():
                raise ValidationError("media source identity changed")
            db.execute("DELETE FROM main.archive")
            db.execute("INSERT INTO main.archive SELECT * FROM retained.archive")
            db.execute("INSERT INTO main.audit SELECT r.* FROM retained.audit r "
                       "WHERE NOT EXISTS (SELECT 1 FROM main.audit a WHERE a.at=r.at AND a.operation=r.operation "
                       "AND a.id IS r.id AND a.count=r.count) ORDER BY r.rowid")
        # Historical purge records carry only a count and timestamp. Reapply
        # them only to items already expired at that time, including after
        # archive expiry. An absent live ID alone does not prove deletion.
        predicate = ("id IN (SELECT id FROM main.audit WHERE operation='delete' AND id IS NOT NULL) "
                     "OR id IN (SELECT id FROM main.archive) "
                     "OR (expiresAt>0 AND expiresAt<=(SELECT MAX(at) FROM main.audit WHERE operation='purge'))")
        removed = db.execute(f"DELETE FROM main.live WHERE {predicate}").rowcount
        if db.execute(f"SELECT 1 FROM main.live WHERE {predicate} LIMIT 1").fetchone():
            raise ValidationError("media deletion replay did not settle")
        if db.execute("PRAGMA main.quick_check").fetchall() != [("ok",)]:
            raise ValidationError("restored media store did not verify")
    return removed


def _close_rows(directory, history):
    """Change only status on exact matches and prove every other field by Arrow readback."""
    import lancedb
    import pyarrow as pa

    db = lancedb.connect(str(directory))
    table = db.open_table("memories")
    original = table.to_arrow()
    # Read only identity columns into Python. Keep original Arrow vectors intact.
    names = [key for key in original.column_names if key != "vector"]
    rows = original.select(names).to_pylist()
    affected = [i for i, row in enumerate(rows) if history.blocks(row)]
    if affected and (directory / "metadata.lance").is_dir():
        identities = {(rows[i]["id"], rows[i].get("scopeKey")) for i in affected}
        data = db.open_table("metadata").to_arrow()
        keep = []
        for row in data.to_pylist():
            match = (row.get("id"), row.get("scopeKey")) in identities
            if match and row.get("agentId") not in (None, "", history.agent):
                raise ValidationError("foreign metadata for a deleted memory")
            keep.append(not match)
        if not all(keep):
            remaining = data.filter(pa.array(keep, type=pa.bool_()))
            db.create_table("metadata", data=remaining, mode="overwrite")
            if not db.open_table("metadata").to_arrow().equals(remaining):
                raise ValidationError("restored metadata did not verify")
    selected = [i for i in affected if rows[i].get("status") != "deleted"]
    if not selected:
        return 0
    pos = original.schema.get_field_index("status")
    if pos < 0:
        raise ValidationError("cannot close a legacy row without a status column")
    statuses = original.column(pos).to_pylist()
    for i in selected:
        statuses[i] = "deleted"
    field = original.schema.field(pos)
    updated = original.set_column(pos, field, pa.array(statuses, type=field.type))
    db.create_table("memories", data=updated, mode="overwrite")
    if not db.open_table("memories").to_arrow().equals(updated):
        raise ValidationError("restored memory contents did not verify")
    return len(selected)


def reconcile(stage: Path, current: Path, inventory, plan):
    """Apply the validated overlay inside the new private tree, never on live roots."""
    for key, events in plan["additions"].items():
        path = resolve_inside(str(stage), key)
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
            path.touch(mode=0o600, exist_ok=False)
            sync_parent(path)
        with os.fdopen(open_existing(path, writable=True), "r+b") as stream:
            if stream.seek(0, os.SEEK_END):
                stream.seek(-1, os.SEEK_END)
                if stream.read(1) != b"\n":
                    stream.write(b"\n")
            for event in events:
                stream.write((json.dumps(event, sort_keys=True, allow_nan=False) + "\n").encode("utf-8"))
            stream.flush()
            os.fsync(stream.fileno())
    count = removed = 0
    for agent, expected in plan["histories"].items():
        if DeletionIndex.read(stage, agent).committed != expected.committed:
            raise ValidationError("restored deletion history differs from reviewed records")
    for relative in inventory["directories"]:
        match = _STORE.fullmatch(relative)
        if match:
            history = plan["histories"].get(match[1] or match[2])
            if history and history.committed:
                count += _close_rows(resolve_inside(str(stage), relative).parent, history)
    for key, retained, in_snapshot, scope in plan["media"]:
        removed += _reconcile_media(resolve_inside(str(stage), key),
                                    resolve_inside(str(current), key) if retained else None, in_snapshot, scope)
    return {"memoriesDeleted": count, "mediaDeleted": removed}
