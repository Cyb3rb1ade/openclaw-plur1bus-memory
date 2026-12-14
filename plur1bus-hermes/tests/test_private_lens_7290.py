"""The scheduled agent-private Lens works with no vault, models, or external calls."""
import json
import stat
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes.domain import Plur1busDomain


def card(domain, n, **extra):
    scope = domain._scope_selector()
    return {"id": str(UUID(int=n)), "agentId": domain.agent_id, "scopeKey": scope.scope_key,
            "aclBindings": scope.acl_bindings, "scopeType": scope.scope_type, "ownerUser": "",
            "type": "observation", "confirmed": False, "status": "active", "epistemicStatus": "observed",
            "memoryKind": "memory", "expiresAt": 0, "content": "private text never exported",
            "vector": [1.0, 0.01 * n], **extra}


def initialise(tmp_path, **lens):
    domain = Plur1busDomain(tmp_path, "main", {
        "obsidian": {"enabled": False}, "semanticLens": {"enabled": True, **lens},
    }, embedding_fingerprint="model-one")
    entries = [card(domain, n) for n in range(1, 4)]
    forbidden = [card(domain, n, **changes) for n, changes in enumerate((
        {"type": "person"}, {"ownerUser": "someone"}, {"epistemicStatus": "disputed"}, {"expiresAt": 1},
        {"status": "archived"}, {"memoryKind": "shadow"}, {"agentId": "other"}, {"scopeKey": "other"},
    ), 4)]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=entries + forbidden)
    return domain, table, [row["id"] for row in entries]


def private_file(tmp_path):
    return next(p for p in (tmp_path / "_semantic-lens").glob("*.json") if not p.name.endswith(".links.json"))


def test_incremental_private_scan_skips_ineligible_rows_and_never_writes_the_vault(tmp_path):
    domain, table, ids = initialise(tmp_path, maxPerRun=2)
    first = domain.rebuild_indexes(table)
    assert not first["complete"] and first["privateLens"]["processed"] == 2
    assert not domain._semantic_lens_ids({ids[0]})
    second = domain.rebuild_indexes(table)
    assert second["complete"] and second["privateLens"]["unchanged"] == 2
    assert second["privateLens"]["processed"] == 1 and second["privateLens"]["memories"] == 3
    assert not domain.workspace_dir.exists()
    assert domain._semantic_lens_ids({ids[0]}) == set(ids[1:])
    assert domain._reactivation_ids({ids[0]}) == set(ids[1:])
    path = private_file(tmp_path)
    assert json.loads(path.read_text())["stats"]["communities"] == 1
    for file in path.parent.iterdir():
        assert "private text" not in file.read_text()
        assert "vector" not in file.read_text()
        if stat.S_IMODE(file.stat().st_mode) & 0o077:
            import os
            assert os.name == "nt"
    assert domain.rebuild_indexes(table)["privateLens"]["processed"] == 0
    table.update(where=f"id = '{ids[2]}'", values={"type": "gesundheit"})
    domain.rebuild_indexes(table)
    assert domain._semantic_lens_ids({ids[0]}) == {ids[1]}


def test_failed_search_checkpoints_and_retries_without_replacing_complete_index(tmp_path, monkeypatch):
    domain, table, ids = initialise(tmp_path)
    assert domain.rebuild_indexes(table)["complete"]
    path = private_file(tmp_path)
    before = path.read_bytes()
    table.add([card(domain, 42)])
    original = table.search

    def broken(*args, **kwargs):
        if args:
            raise RuntimeError("offline test search")
        return original(*args, **kwargs)

    monkeypatch.setattr(table, "search", broken)
    report = domain.rebuild_indexes(table)
    assert not report["complete"] and report["privateLens"]["errors"] == 1
    assert path.read_bytes() == before
    monkeypatch.setattr(table, "search", original)
    assert domain.rebuild_indexes(table)["privateLens"]["processed"] == 1
    assert path.read_bytes() != before


def test_changed_vectors_remove_stale_incoming_edges_and_retry_sources(tmp_path):
    domain, table, ids = initialise(tmp_path)
    domain.rebuild_indexes(table)
    table.update(where=f"id = '{ids[2]}'", values={"vector": [-1.0, 0.0]})
    updated = domain.rebuild_indexes(table)
    assert updated["privateLens"]["processed"] == 1
    assert domain._reactivation_ids({ids[0]}) == {ids[1]}
    assert not domain._semantic_lens_ids({ids[2]})
    assert domain.rebuild_indexes(table)["privateLens"]["processed"] == 2


def test_legacy_fallback_only_for_absent_index_and_only_for_its_owner(tmp_path):
    domain, table, ids = initialise(tmp_path)
    legacy = domain.workspace_dir / ".plur1bus" / "semantic-lens-index.json"
    document = {"version": 1, "workspaceId": "other", "memoryToCommunity": {ids[0]: "a"},
                "communities": {"a": {"representativeMemoryIds": ["legacy"]}}}
    domain._write_json(legacy, document)
    assert not domain._semantic_lens_ids({ids[0]})
    domain._write_json(legacy, {**document, "workspaceId": "main"})
    assert domain._semantic_lens_ids({ids[0]}) == {"legacy"}
    backup = legacy.read_bytes()
    domain.rebuild_indexes(table)
    assert legacy.read_bytes() == backup
    path = private_file(tmp_path)
    assert domain._semantic_lens_ids({ids[0]}) == set(ids[1:])
    assert not Plur1busDomain(tmp_path, "main", embedding_fingerprint="model-two")._semantic_lens_ids({ids[0]})
    before = json.loads(path.read_bytes())
    path.write_text(json.dumps({**before, "binding": "other"}))
    assert not domain._semantic_lens_ids({ids[0]})
    assert not domain._reactivation_ids({ids[0]})
    path.write_text("{")
    assert not domain._semantic_lens_ids({ids[0]})


def test_private_lens_symlink_cannot_write_elsewhere(tmp_path):
    domain, table, ids = initialise(tmp_path)
    external = tmp_path / "elsewhere"
    external.mkdir()
    try:
        (tmp_path / "_semantic-lens").symlink_to(external, target_is_directory=True)
    except OSError:
        pytest.skip("symlinks are not permitted on this machine")
    assert not domain.rebuild_indexes(table)["complete"]
    assert not domain._semantic_lens_ids({ids[0]})
    assert not list(external.iterdir())
