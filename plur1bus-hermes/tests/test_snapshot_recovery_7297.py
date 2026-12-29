"""Real, disposable LanceDB and SQLite fixtures for deletion-safe offline restore."""
from contextlib import closing
from pathlib import Path
import json
import shutil
import sqlite3
import uuid

import lancedb
import pytest

from plur1bus_hermes import snapshot as api
from plur1bus_hermes.media_store import MediaStore
from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.restore_guard import restore_guard_path
from plur1bus_hermes import tombstone as ledger

OWNER = ScopeBinding("main")
OTHER = ScopeBinding("main", scope_type="workspace", workspace_identity="work")
SECOND = ScopeBinding("second")
ID = str(uuid.uuid4())


def card(binding=OWNER, **change):
    return {"id": ID, "agentId": binding.agent_id, "scopeType": binding.scope_type,
            "scopeKey": binding.scope_key, "ownerKey": binding.owner_key,
            "workspaceIdentity": binding.workspace_identity, "status": "active",
            "content": "Cobalt star", "vector": [0.5, 0.25], "createdAt": 10,
            "versionCreatedAt": 0, "canonicalOriginId": "", "validFrom": 1, "validUntil": 900,
            **change}


def export(data, *, media=False):
    dest = data.with_name("bundle")
    plan = api.plan_export([data], [], dest, include_media=media)
    api.export_snapshot([data], [], dest, confirmation=plan["confirmation"], stopped=True, include_media=media)
    return dest


def restore(data, dest, *, confirm=None, resume=False):
    confirm = confirm or api.plan_restore(dest, [data], [])["confirmation"]
    return api.restore_snapshot(dest, [data], [], confirmation=confirm, stopped=True, resume=resume)


def commit(data, source=None, **changes):
    source = source or card()
    path = ledger.archive_path_for(data, "main", OWNER.scope_key, source["id"])
    ledger.archive_card_atomically(path, source)
    row = {**ledger.build_tombstone(card=source, agent_id="main", deleted_at="2026-12-01T12:00:00Z",
                                   archive_ref=str(path), acl_bindings=OWNER.as_dict()), **changes}
    ledger.append_tombstone_to_registry(data, "main", row)
    return row


def rows(route):
    return lancedb.connect(str(route)).open_table("memories").to_arrow().to_pylist()


@pytest.mark.parametrize("route", ["lancedb/main", "lancedb-namespaces/notes/main",
                                   "lancedb/.main.reembed-staged-" + "a" * 24,
                                   "lancedb-namespaces/notes/.main.reembed-staged-" + "b" * 24])
def test_close_duplicates_lineage_and_old_text_without_crossing_owners(tmp_path, route):
    root = tmp_path.resolve() / "data"
    previous = str(uuid.uuid4())
    removed = [card(), card(content="same scoped ID"), card(id=previous, content="prior version"),
               card(id=str(uuid.uuid4()), content=" Cobalt \n STAR"), card(id=str(uuid.uuid4()),
               content="derived copy", canonicalOriginId=ID)]
    unchanged = [card(OTHER), card(id=str(uuid.uuid4()), content="allowed"),
                 card(id=str(uuid.uuid4()), versionCreatedAt=1800000000000)]
    lancedb.connect(str(root / route)).create_table("memories", removed + unchanged)
    lancedb.connect(str(root / "lancedb/second")).create_table("memories", [card(SECOND)])
    dest = export(root)
    event = commit(root, refs={"previousVersions": [previous]})
    before = api._root_inventory({"path": str(root), "data": True})
    plan = api.plan_restore(dest, [root], [])
    assert api._root_inventory({"path": str(root), "data": True}) == before
    result = restore(root, dest, confirm=plan["confirmation"])
    by_content = lambda row: json.dumps(row, sort_keys=True)
    expected = [dict(row, status="deleted") for row in removed] + unchanged
    assert sorted(rows(root / route), key=by_content) == sorted(expected, key=by_content)
    assert rows(root / "lancedb/second") == [card(SECOND)]
    assert ledger.read_tombstones_from_registry(root, "main") == [event]
    assert Path(event["archivePath"]).is_file()
    assert ledger.find_blocking_tombstone_for_capture(root, {
        "agentId": "main", "scope": "agent-private", "text": "cobalt star"})
    assert api._inventory(Path(result["retainedBackups"][0])) == before
    assert api.verify_snapshot(dest)["digest"] == plan["digest"]
    assert result["recovery"]["memoriesDeleted"] == len(removed)


@pytest.mark.parametrize("point", [1, 2])
def test_interrupted_reconciled_stage_resumes_without_reopening_deleted_row(tmp_path, monkeypatch, point):
    root = tmp_path.resolve() / "data"
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card()])
    dest = export(root)
    event = commit(root)
    plan = api.plan_restore(dest, [root], [])
    move = api._move_root
    moves = []

    def interrupted(src, dst):
        move(src, dst)
        moves.append(dst)
        if len(moves) == point:
            raise OSError("interrupted")

    with monkeypatch.context() as m:
        m.setattr(api, "_move_root", interrupted)
        with pytest.raises(OSError, match="interrupted"):
            restore(root, dest, confirm=plan["confirmation"])
    assert restore_guard_path(root).is_file()
    result = restore(root, dest, confirm=plan["confirmation"], resume=True)
    assert rows(root / "lancedb/main") == [card(status="deleted")]
    assert ledger.read_tombstones_from_registry(root, "main") == [event]
    assert not restore_guard_path(root).exists()
    assert result["complete"]


@pytest.mark.parametrize("place", ["snapshot", "current", "attempt", "conflict", "scope"])
def test_unreadable_or_unresolved_deletion_proof_never_replaces_live_data(tmp_path, place):
    root = tmp_path.resolve() / "data"
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card()])
    bad = root / "_tombstones/main.jsonl"
    bad.parent.mkdir()
    if place == "snapshot":
        bad.write_bytes(b"damaged\n")
    dest = export(root)
    bad.write_bytes(b"")
    if place == "current":
        bad.write_bytes(b'{"schemaVersion":')
    if place == "attempt":
        # This intent has an archive but no matching live source to prove the outcome.
        commit(root, source=card(id=str(uuid.uuid4())), status="attempted")
    if place == "scope":
        commit(root, scopeKey=OTHER.scope_key)
    if place == "conflict":
        event = commit(root)
        with bad.open("a") as stream:
            stream.write(json.dumps(dict(event, memoryId=str(uuid.uuid4()))) + "\n")
    before = api._inventory(root)
    with pytest.raises(ValueError):
        api.plan_restore(dest, [root], [])
    assert api._inventory(root) == before
    assert not restore_guard_path(root).exists()


def test_recovery_merges_disjoint_histories_and_audit_instead_of_losing_current_events(tmp_path):
    root = tmp_path.resolve() / "data"
    other = card(id=str(uuid.uuid4()), content="later deletion")
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card(), other])
    early = commit(root)
    dest = export(root)
    (root / "_tombstones/main.jsonl").unlink()
    late = commit(root, other)
    audit = root / "state/main/destructive-operations.jsonl"
    audit.parent.mkdir(parents=True)
    audit.write_text(json.dumps({"agentId": "main", "event": "memory.deleted", "memoryId": late["memoryId"],
                                 "scopeKey": OWNER.scope_key, "result": "committed"}) + "\n")
    restore(root, dest)
    events = ledger.read_tombstones_from_registry(root, "main")
    assert len(events) == 2 and early in events and late in events
    assert audit.is_file()
    assert all(row["status"] == "deleted" for row in rows(root / "lancedb/main"))


def test_missing_target_disaster_restore_uses_snapshot_deletions(tmp_path):
    root = tmp_path.resolve() / "data"
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card()])
    commit(root)
    dest = export(root)
    shutil.move(root, root.with_name("retired"))
    restore(root, dest)
    assert rows(root / "lancedb/main") == [card(status="deleted")]


def test_plan_cannot_silently_skip_unreadable_subtree(tmp_path, monkeypatch):
    root = tmp_path.resolve() / "data"
    protected = root / "_tombstones"
    protected.mkdir(parents=True)

    def unreadable(*args, **kwargs):
        yield str(root), ["_tombstones"], []
        if kwargs.get("onerror"):
            kwargs["onerror"](PermissionError("no registry access"))

    monkeypatch.setattr(api.os, "walk", unreadable)
    with pytest.raises((PermissionError, ValueError)):
        api.plan_export([root], [], root.with_name("copy"))


def test_included_media_purge_and_archive_expiry_survive_restore(tmp_path):
    root = tmp_path.resolve() / "data"
    store = MediaStore(root, "main", "owner", "model")

    def add(data, expiry=0):
        return store.admit(data, 100, 10000, record=("image", "label", expiry, b"vector"))["id"]

    lost = add(b"gone", 101)
    kept = add(b"still here")
    dbpath = next(root.rglob("media.sqlite3"))
    # Commit and close before the offline restore moves the whole root on Windows.
    with closing(sqlite3.connect(dbpath)) as db, db:
        db.execute("CREATE TABLE IF NOT EXISTS rebuild_plan (id TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS rebuild_vectors (id TEXT)")
        for table in ("rebuild_plan", "rebuild_vectors"):
            if tuple(item[1] for item in db.execute(f"PRAGMA table_info({table})")) == ("id",):
                db.execute(f"INSERT INTO {table} VALUES (?)", (lost,))
    dest = export(root, media=True)
    store.remove(110, 111)
    store.remove(112, 114)
    add(b"created after snapshot")
    restore(root, dest)
    assert [r["id"] for r in store.recent(100, 10)] == [kept]
    with closing(sqlite3.connect(dbpath)) as db, db:
        assert db.execute("SELECT COUNT(*) FROM archive").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM audit WHERE operation='purge'").fetchone()[0] == 1
        for table in ("rebuild_plan", "rebuild_vectors"):
            assert not db.execute(f"SELECT * FROM {table}").fetchall()


@pytest.mark.parametrize("mode", ["committed", "missing_ledger", "settled_before_commit", "before_update"])
def test_native_forget_generation_restore_preserves_only_intended_deletion(tmp_path, monkeypatch, mode):
    from plur1bus_hermes.generation import activate_staged_generation, read_generation
    from plur1bus_hermes.reembed_staged import plan_staged_reembed, apply_staged_reembed
    from plur1bus_hermes.runtime import Plur1busRuntime, EmbeddingBackend

    root = tmp_path.resolve() / "data"
    config = {"embedding": {"provider": "test", "model": "native", "dimensions": 2}}
    monkeypatch.setattr(EmbeddingBackend, "embed", lambda *args, **kwargs: [0.5, 0.25])
    runtime = Plur1busRuntime(root, config, "main")
    try:
        memory = runtime._remember("Do not restore this private folder", "sample", "user")
        survivor = runtime._remember("A separate garden project", "sample", "user")
        assert memory and survivor
    finally:
        runtime.shutdown()
    plan = plan_staged_reembed(root, "main", config)
    apply_staged_reembed(plan, root, "main", config)
    activate_staged_generation(plan, root, "main", config, approved_plan_id=plan["planId"])
    dest = export(root)
    runtime = Plur1busRuntime(root, config, "main")
    try:
        original = ledger.append_tombstone_to_registry

        def crash(base, agent, event):
            if mode == "settled_before_commit" and event["status"] == "committed":
                raise OSError("write cut")
            result = original(base, agent, event)
            if mode == "before_update" and event["status"] == "attempted":
                raise OSError("write cut")
            return result

        with monkeypatch.context() as m:
            m.setattr(ledger, "append_tombstone_to_registry", crash)
            if mode == "settled_before_commit":
                with pytest.raises(OSError, match="write cut"):
                    runtime.forget(memory)
            elif mode == "before_update":
                assert not runtime.forget(memory)
            else:
                assert runtime.forget(memory)
        if mode == "missing_ledger":
            (root / "_tombstones/main.jsonl").unlink()
    finally:
        runtime.shutdown()
    result = restore(root, dest)
    assert result["complete"]
    history = ledger.read_tombstones_from_registry(root, "main")
    deleted = mode != "before_update"
    assert history[-1]["status"] == ("committed" if deleted else "failed")
    active = read_generation(root, "main")
    assert active["targetRoute"] == plan["targetRoute"]
    for route in (Path(plan["sourceRoute"]), Path(plan["targetRoute"])):
        records = {r["id"]: r["status"] for r in rows(route)}
        assert records == {memory: "deleted" if deleted else "active", survivor: "active"}
        db = lancedb.connect(str(route))
        identifiers = {r["id"] for r in db.open_table("metadata").to_arrow().to_pylist()}
        assert identifiers == ({survivor} if deleted else {memory, survivor})
    runtime = Plur1busRuntime(root, config, "main")
    try:
        if deleted:
            assert "private folder" not in runtime.recall("private folder")
            assert not runtime._remember("Do not restore this private folder", "sample2", "user")
        assert "garden" in runtime.recall("garden")
    finally:
        runtime.shutdown()


def test_interrupted_restore_rejects_tampered_prepared_copy(tmp_path, monkeypatch):
    root = tmp_path.resolve() / "data"
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card()])
    dest = export(root)
    commit(root)
    plan = api.plan_restore(dest, [root], [])
    move = api._move_root

    def stop(src, dst):
        move(src, dst)
        raise OSError("interrupted")

    with monkeypatch.context() as m:
        m.setattr(api, "_move_root", stop)
        with pytest.raises(OSError, match="interrupted"):
            restore(root, dest, confirm=plan["confirmation"])
    new = next(root.parent.glob(".data.plur1bus-*-new"))
    (new / "_tombstones/main.jsonl").write_text("")
    with pytest.raises(ValueError, match="staging changed"):
        restore(root, dest, confirm=plan["confirmation"], resume=True)
    assert not root.exists() and restore_guard_path(root).is_file()


def test_media_delete_evidence_survives_intermediate_restore_before_profile_creation(tmp_path):
    root = tmp_path.resolve() / "data"
    root.mkdir()
    first = export(root, media=True)
    first.rename(root.with_name("empty-snapshot"))
    store = MediaStore(root, "main", "owner", "model")
    lost = store.admit(b"remove", 10, 10000, record=("image", "first", 0, b"v"))["id"]
    kept = store.admit(b"retain", 10, 10000, record=("image", "second", 0, b"v"))["id"]
    second = export(root, media=True)
    store.remove(12, 13, row_id=lost)
    store.remove(14, 16)
    restore(root, root.with_name("empty-snapshot"))
    assert not store.recent(20, 10)
    restore(root, second)
    assert [row["id"] for row in store.recent(20, 10)] == [kept]


def test_preview_refuses_ledger_forgery_when_archive_content_changed(tmp_path):
    root = tmp_path.resolve() / "data"
    lancedb.connect(str(root / "lancedb/main")).create_table("memories", [card()])
    dest = export(root)
    row = commit(root)
    (root / "_tombstones/main.jsonl").unlink()
    audit = root / "state/main/destructive-operations.jsonl"
    audit.parent.mkdir(parents=True)
    audit.write_text(json.dumps({**row, "result": "committed", "event": "memory.deleted"}) + "\n")
    Path(row["archivePath"]).write_text(json.dumps(card(content="not the archived record")))
    with pytest.raises(ValueError, match="archive"):
        api.plan_restore(dest, [root], [])
    assert not restore_guard_path(root).exists()
