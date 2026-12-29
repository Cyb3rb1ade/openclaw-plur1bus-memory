"""Physical compaction and owner isolation, on disposable native Lance tables."""
from __future__ import annotations

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes import jobs, table_maintenance as maintenance
from plur1bus_hermes.namespaces import ScopeBinding, resolve_namespace_routes
from plur1bus_hermes.runtime import Plur1busRuntime
from test_table_compaction_7295 import content, fragments, settings, store


def native(root, **overrides):
    config = {**settings(minVersions=2, minFragments=10_000),
              "embedding": {"dimensions": 2}, "criticalPush": {"enabled": False},
              "merging": {"enabled": True, "policy": "semantic", "autoApply": False}, **overrides}
    runtime = Plur1busRuntime(root, config, "main")
    runtime._embedding.embed = lambda *_a, **_k: [1., 0.]
    runtime._internal_llm.available = Mock(return_value=True)
    runtime._internal_llm.complete_json = Mock(return_value={"merge": True, "sameTopic": True, "contradiction": False})
    return runtime


def test_real_correction_merge_forget_and_metadata_updates_survive_quiet_restart(tmp_path):
    runtime = native(tmp_path)
    try:
        target = runtime._remember("An original item.", "a", "user")
        first = runtime._table(False)[0].version
        assert runtime._correct_locked(target, "The edited item.", "a")
        corrected = runtime._table(False)[0].version
        assert corrected > first
        source = runtime._remember("The office has three desks.", "b", "user")
        draft = runtime.create_merge_proposal("Two more desks next week.", "b")
        assert draft["candidateId"] == source
        assert runtime.apply_merge_proposal(draft["proposalId"], approved_revision=draft["revision"])
        merged = runtime._table(False)[0].version
        assert merged > corrected
        assert runtime.forget(draft["replacementId"])
        assert runtime._table(False)[0].version > merged
        db = lancedb.connect(str(runtime._writer_route.path))
        metadata = db.open_table("metadata")
        metadata.update(where=f"id = '{target}'", values={"metadataJson": json.dumps({"status": "deleted"})})
        before = {name: (dict(maintenance._shape(db.open_table(name))), content(db, name))
                  for name in maintenance.TABLES}
    finally:
        runtime.shutdown()

    reopened = native(tmp_path)
    try:
        for name in maintenance.TABLES:
            result = maintenance.compact_table(reopened, name)
            assert result["complete"] and result["before"] == before[name][0]
            assert content(db, name) == before[name][1]
            assert "The office" not in json.dumps(result) and str(tmp_path) not in json.dumps(result)
    finally:
        reopened.shutdown()


def test_delete_only_versions_count_even_if_physical_fragments_decrease(tmp_path):
    runtime, db = store(tmp_path, settings(minFragments=100, minVersions=13))
    assert maintenance.compact_table(runtime, "memories")["reason"] == "below-threshold"
    table = db.open_table("memories")
    table.delete(f"id = '{UUID(int=2)}'")
    before = content(db, "memories")
    assert len(before) == 11
    result = maintenance.compact_table(runtime, "memories")
    assert result["complete"] and result["before"]["versions"] == 13
    assert content(db, "memories") == before


def schedule(root, runtime):
    """An empty primary store must not suppress an independent metadata table."""
    runtime.scope_binding = ScopeBinding(runtime.agent_id)
    runtime._domain = SimpleNamespace(agent_id=runtime.agent_id)
    runtime.shutdown = Mock()
    runtime._table = Mock(return_value=(None, False))
    result = jobs.run_jobs(root, runtime.config, runtime.agent_id, "daily", runtime_factory=lambda *_: runtime)
    runtime._table.assert_called_once_with(create=False)
    return result


def test_metadata_only_agent_is_checked_without_recent_capture_or_new_memory_table(tmp_path):
    runtime, db = store(tmp_path, settings())
    db.drop_table("memories")
    before = content(db, "metadata")
    report = schedule(runtime.data_dir, runtime)
    stats = report["results"]["tableCompaction"]
    assert stats["metadata"]["complete"] and stats["metadata"]["after"]["fragments"] == 1
    assert stats["memories"]["reason"] == "missing"
    assert content(db, "metadata") == before
    assert not (runtime._writer_route.path / "memories.lance").exists()
    assert schedule(runtime.data_dir, runtime)["results"]["tableCompaction"]["metadata"]["reason"] == "rate-limited"


def test_switching_writer_route_does_not_inherit_another_generations_gate(tmp_path):
    runtime, db = store(tmp_path, settings())
    db.drop_table("memories")
    schedule(runtime.data_dir, runtime)
    config = {**runtime.config, "namespaces": {"activeWriteNamespace": "next",
                                                "activeRecallNamespaces": ["next", "readOnly"]}}
    route, read_routes = resolve_namespace_routes(runtime.data_dir, "main", config)
    for target in read_routes:
        target.path.mkdir(parents=True, exist_ok=True)
        table = lancedb.connect(str(target.path)).create_table("metadata", data=[{"id": str(UUID(int=1))}])
        for index in range(2, 8):
            table.add([{"id": str(UUID(int=index))}])
    switched = SimpleNamespace(data_dir=runtime.data_dir, config=config, agent_id="main", _writer_route=route)
    result = schedule(runtime.data_dir, switched)
    assert result["results"]["tableCompaction"]["metadata"]["before"]["fragments"] == 7
    assert fragments(lancedb.connect(str(route.path)), "metadata") == 1
    assert fragments(lancedb.connect(str(read_routes[1].path)), "metadata") == 7


@pytest.mark.parametrize("binding", [
    ScopeBinding("other"), ScopeBinding("main", "workspace", workspace_identity="shared"),
    ScopeBinding("main", platform="telegram", user_id="42", chat_id="42"),
])
def test_bound_or_foreign_runtime_cannot_authorize_table_wide_maintenance(tmp_path, binding):
    runtime, db = store(tmp_path, settings())
    runtime.scope_binding = binding
    assert not maintenance.compact_table(runtime, "memories").get("complete")
    assert fragments(db, "memories") == 12


@pytest.mark.parametrize("bad", [True, -1, 0.8, "12", None])
def test_bad_fragment_measurement_is_unknown_and_retryable(tmp_path, bad):
    runtime, _ = store(tmp_path, settings(minVersions=2))
    table = Mock()
    table.stats.return_value = {"fragment_stats": {"num_fragments": bad}}
    table.list_versions.return_value = [{}, {}]
    with patch("plur1bus_hermes.operator_status._open_exact_table", return_value=table), \
         patch.object(maintenance, "_open_exact_table", return_value=table):
        assert maintenance.compact_table(runtime, "memories")["complete"] is False
    table.optimize.assert_not_called()


def test_threshold_is_evaluated_against_the_version_obtained_after_the_writer_lock(tmp_path):
    runtime, db = store(tmp_path, settings())
    original = maintenance.optimize_runtime_table

    def concurrent_compaction(*args, **kwargs):
        table = db.open_table("memories")
        table.optimize()
        assert fragments(db, "memories") == 1
        return original(*args, **kwargs)
    with patch.object(maintenance, "optimize_runtime_table", side_effect=concurrent_compaction):
        result = maintenance.compact_table(runtime, "memories")
    assert result["reason"] == "below-threshold" and result["fragments"] == 1



def test_failed_measurement_keeps_a_sibling_success_and_only_retries_the_failure(tmp_path):
    from plur1bus_hermes.rate_gate import JobRateGate
    runtime, db = store(tmp_path, settings())
    original = maintenance._shape

    def unreliable(table):
        if table.name == "metadata":
            raise OSError("unavailable")
        return original(table)

    gate = JobRateGate(tmp_path / "checks.json")
    with patch.object(maintenance, "_shape", side_effect=unreliable):
        first = maintenance.scheduled_compaction(runtime, gate)["tableCompaction"]
    assert not first["complete"] and not first["metadata"]["complete"] and first["memories"]["complete"]
    assert fragments(db, "memories") == 1 and fragments(db, "metadata") == 12
    second = maintenance.scheduled_compaction(runtime, gate)["tableCompaction"]
    assert second["memories"]["reason"] == "rate-limited" and second["metadata"]["complete"]
    assert fragments(db, "metadata") == 1


def test_restored_table_reuses_no_previous_gate_and_preserves_tombstoned_rows(tmp_path):
    from plur1bus_hermes.rate_gate import JobRateGate
    from test_snapshot_recovery_7297 import card, commit, export, restore

    runtime, _ = store(tmp_path, settings(minFragments=100, minVersions=12))
    root = runtime.data_dir
    db = lancedb.connect(str(runtime._writer_route.path))
    db.drop_table("memories")
    table = db.create_table("memories", data=[card()])
    for i in range(1, 11):
        table.add([card(id=str(UUID(int=i)), content=f"Ordinary {i}.")])
    gate = JobRateGate(root / "state/main/job-rate-limits.json")
    previous = maintenance.scheduled_compaction(runtime, gate)["tableCompaction"]
    assert previous["memories"]["reason"] == "below-threshold"
    assert maintenance.scheduled_compaction(runtime, gate)["tableCompaction"]["memories"]["reason"] == "rate-limited"
    del db, table
    bundle = export(root)
    commit(root)
    assert restore(root, bundle)["complete"]
    db = lancedb.connect(str(runtime._writer_route.path))
    before = content(db, "memories")
    assert len([row for row in before if row["status"] == "deleted"]) == 1
    result = maintenance.scheduled_compaction(runtime, gate)["tableCompaction"]
    # Applying the delete ledger can also reduce the fragment count.
    assert result["memories"]["complete"] and result["memories"]["before"]["versions"] == 12
    assert content(db, "memories") == before
