"""Deletion and repair must bind one exact owner, row and registry history."""
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
import uuid

import lancedb
import pytest

from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.runtime import Plur1busRuntime
from plur1bus_hermes import tombstone as ledger

AGENT = "main"
OWNER = ScopeBinding(AGENT)
CARD = {"id": str(uuid.uuid4()), "agentId": AGENT, "scopeType": "agent-private",
        "scopeKey": OWNER.scope_key, "ownerKey": OWNER.owner_key, "status": "active",
        "content": "Orange paper in folder", "vector": [0.25, 0.5]}


def runtime_for(root, rows):
    runtime = object.__new__(Plur1busRuntime)
    runtime.data_dir = root.resolve()
    runtime.agent_id = AGENT
    runtime.request_scope = {}
    runtime.scope_binding = OWNER
    runtime.scope_key = OWNER.scope_key
    runtime._domain = SimpleNamespace(audit_mutation=Mock())
    table = lancedb.connect(str(runtime.data_dir / "lancedb/main")).create_table("memories", rows)
    runtime._table = lambda **kwargs: (table, False)
    return runtime, table


def event(root, card=CARD):
    archive = ledger.archive_path_for(root, AGENT, OWNER.scope_key, card["id"])
    return ledger.build_tombstone(card=card, agent_id=AGENT, archive_ref=str(archive),
                                  acl_bindings=OWNER.as_dict())


@pytest.mark.parametrize("action", ["forget", "correct", "abandon"])
@pytest.mark.parametrize("second_status", ["active", "deleted"])
def test_duplicate_scoped_id_stops_before_any_destructive_write(tmp_path, action, second_status):
    runtime, table = runtime_for(tmp_path, [CARD, dict(CARD, content="Separate record", status=second_status)])
    before = table.to_arrow().to_pylist()
    runtime._remember = Mock(return_value=None)
    if action == "forget":
        assert not runtime.forget(CARD["id"])
    elif action == "correct":
        assert not runtime._correct_locked(CARD["id"], "changed", "test")
    else:
        with pytest.raises(RuntimeError):
            runtime._abandon_correction_replacement(CARD["id"], "stale")
    runtime._remember.assert_not_called()
    assert table.to_arrow().to_pylist() == before
    assert not (tmp_path / "archives").exists()
    assert not (tmp_path / "_tombstones").exists()
    runtime._domain.audit_mutation.assert_not_called()


def test_before_write_recheck_rejects_changed_source(tmp_path):
    runtime, table = runtime_for(tmp_path, [CARD])
    append = ledger.append_tombstone_to_registry

    def intervening_write(*args):
        result = append(*args)
        if args[-1]["status"] == "attempted":
            table.update(where="status = 'active'", values={"content": "changed before delete"})
        return result

    with patch.object(ledger, "append_tombstone_to_registry", side_effect=intervening_write):
        assert not runtime.forget(CARD["id"])
    assert table.to_arrow().to_pylist() == [dict(CARD, content="changed before delete")]
    runtime._domain.audit_mutation.assert_not_called()
    assert [r["status"] for r in ledger.read_tombstones_from_registry(tmp_path, AGENT)] == ["attempted", "failed"]


def test_same_id_different_scope_unchanged(tmp_path):
    other = ScopeBinding(AGENT, scope_type="workspace", workspace_identity="docs")
    sibling = dict(CARD, scopeKey=other.scope_key, ownerKey=other.owner_key, scopeType=other.scope_type)
    runtime, table = runtime_for(tmp_path, [CARD, sibling])
    assert runtime.forget(CARD["id"])
    assert sibling in table.to_arrow().to_pylist()
    assert dict(CARD, status="deleted") in table.to_arrow().to_pylist()


def test_registry_without_line_ending_separates_next_event(tmp_path):
    first, second = event(tmp_path), event(tmp_path, dict(CARD, id=str(uuid.uuid4())))
    path = ledger.append_tombstone_to_registry(tmp_path, AGENT, first)
    path.write_bytes(path.read_bytes().rstrip())
    ledger.append_tombstone_to_registry(tmp_path, AGENT, second)
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [first, second]


def test_quarantine_uses_byte_offsets_even_for_crlf(tmp_path):
    row = event(tmp_path)
    path = ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    original = path.read_bytes().rstrip() + b"\r\n"
    path.write_bytes(original + b'{"schemaVersion":')
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [row]
    assert path.read_bytes() == original


@pytest.mark.parametrize("malformed", [b"\xff", b"bad\n", b'{"scope":[]}\n'])
def test_registry_failure_blocks_reads_and_never_extends_corrupt_history(tmp_path, malformed):
    row = event(tmp_path)
    path = ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    path.write_bytes(malformed)
    result = ledger.read_tombstone_registry(tmp_path, AGENT)
    assert not result["ok"] or result["corruptLines"]
    with pytest.raises((ValueError, ledger.TombstoneRegistryReadError)):
        ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    assert path.read_bytes() == malformed


@pytest.mark.skipif(os.name == "nt", reason="host symlink privileges")
@pytest.mark.parametrize("component", ["root", "file", "quarantine"])
def test_registry_links_never_read_write_or_truncate_external_history(tmp_path, component):
    outside = tmp_path / "outside"
    outside.mkdir()
    victim = outside / "main.jsonl"
    victim.write_bytes(b"")
    directory = tmp_path / "_tombstones"
    path = directory / "main.jsonl"
    if component == "root":
        directory.symlink_to(outside, target_is_directory=True)
    else:
        directory.mkdir()
        if component == "file":
            path.symlink_to(victim)
        else:
            path.write_bytes(b'{"schemaVersion":')
            path.with_suffix(".corrupt.log").symlink_to(victim)
    assert not ledger.read_tombstone_registry(tmp_path, AGENT)["ok"]
    with pytest.raises((ValueError, OSError, ledger.TombstoneRegistryReadError)):
        ledger.append_tombstone_to_registry(tmp_path, AGENT, event(tmp_path))
    assert victim.read_bytes() == b""
    if component == "quarantine":
        assert path.read_bytes() == b'{"schemaVersion":'


def test_cache_cannot_conceal_replaced_history_with_same_size_and_time(tmp_path):
    first = event(tmp_path)
    path = ledger.append_tombstone_to_registry(tmp_path, AGENT, first)
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [first]
    before = path.stat()
    replacement = path.with_suffix(".next")
    replacement.write_bytes(path.read_bytes().replace(b"committed", b"attempted"))
    os.utime(replacement, ns=(before.st_atime_ns, before.st_mtime_ns))
    replacement.replace(path)
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT)[0]["status"] == "attempted"


def test_repair_refuses_duplicate_deleted_id(tmp_path):
    deleted = dict(CARD, status="deleted")
    runtime_for(tmp_path, [deleted, deleted])
    row = dict(event(tmp_path), status="attempted")
    ledger.archive_card_atomically(Path(row["archivePath"]), CARD)
    ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    result = ledger.repair_tombstones(tmp_path, AGENT, apply=True)
    assert not result["complete"] and result["conflicts"]
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [row]


def test_repair_uses_active_route_instead_of_retired_canonical(tmp_path):
    runtime_for(tmp_path, [dict(CARD, status="deleted")])
    active = tmp_path / "lancedb" / (".main.reembed-staged-" + "a" * 24)
    lancedb.connect(str(active)).create_table("memories", [CARD])
    row = dict(event(tmp_path), status="attempted")
    ledger.archive_card_atomically(Path(row["archivePath"]), CARD)
    ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    with patch("plur1bus_hermes.generation.read_generation", return_value={"targetRoute": str(active)}):
        result = ledger.repair_tombstones(tmp_path, AGENT, apply=True)
    assert not result["complete"] and result["conflicts"]
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [row]


def test_backfill_does_not_reuse_prior_origin_for_another_exact_id(tmp_path):
    other = dict(CARD, id=str(uuid.uuid4()), canonicalOriginId=CARD["id"], content="newer version")
    ledger.append_tombstone_to_registry(tmp_path, AGENT, event(tmp_path, other))
    result = ledger.backfill_committed_tombstone(tmp_path, CARD, agent_id=AGENT, scope_key=OWNER.scope_key)
    assert result["tombstone"]["memoryId"] == CARD["id"]
    assert not result["alreadyCommitted"]


def test_repeat_after_lost_commit_reuses_the_exact_interrupted_intent(tmp_path):
    from plur1bus_hermes.deletion_history import DeletionIndex

    runtime, _ = runtime_for(tmp_path, [CARD])
    append = ledger.append_tombstone_to_registry

    def stopped(*args):
        if args[-1]["status"] == "committed":
            raise OSError("cut after mutation")
        return append(*args)

    with patch.object(ledger, "append_tombstone_to_registry", side_effect=stopped):
        with pytest.raises(OSError, match="after mutation"):
            runtime.forget(CARD["id"])
    assert ledger.find_blocking_tombstone_for_capture(tmp_path, {
        "agentId": AGENT, "text": CARD["content"], "scope": "agent-private"})
    assert runtime.forget(CARD["id"])
    entries = ledger.read_tombstones_from_registry(tmp_path, AGENT)
    assert len({event["tombstoneId"] for event in entries}) == 1
    assert len(DeletionIndex.read(tmp_path, AGENT).committed) == 1


@pytest.mark.parametrize("action", ["forget", "correct"])
def test_stale_writer_cannot_change_a_retired_store(tmp_path, action):
    from plur1bus_hermes.namespaces import NamespaceRoute

    runtime, table = runtime_for(tmp_path, [CARD])
    runtime.config = {}
    runtime._writer_route = NamespaceRoute("default", tmp_path / "lancedb/retired", True)
    runtime._remember = Mock(return_value=None)
    if action == "forget":
        assert not runtime.forget(CARD["id"])
    else:
        assert not runtime._correct_locked(CARD["id"], "unapproved", "session")
        runtime._remember.assert_not_called()
    assert table.to_arrow().to_pylist() == [CARD]
    assert not (tmp_path / "archives").exists()


def test_direct_ledger_append_cannot_partially_mutate_a_corrupt_history(tmp_path):
    row = event(tmp_path)
    file = ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    before = file.read_bytes()
    bad = dict(row, scopeKey=["not a scope"], status=["committed"])
    with pytest.raises(ValueError):
        ledger.append_tombstone_to_registry(tmp_path, AGENT, bad)
    assert file.read_bytes() == before


def test_repair_requires_same_full_archived_identity(tmp_path):
    row = dict(event(tmp_path), status="attempted")
    ledger.archive_card_atomically(Path(row["archivePath"]), CARD)
    ledger.append_tombstone_to_registry(tmp_path, AGENT, row)
    current = dict(CARD, status="deleted", ownerKey="someone-else")
    result = ledger.repair_tombstones(tmp_path, AGENT, apply=True, card_lookup=lambda _: current)
    assert not result["complete"] and result["conflicts"]
    assert ledger.read_tombstones_from_registry(tmp_path, AGENT) == [row]
