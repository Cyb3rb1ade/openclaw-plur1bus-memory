"""Daily compaction is opt-in, bounded to the writer's own tables and keeps every row."""

import json
from pathlib import Path
from types import SimpleNamespace
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes import table_maintenance
from plur1bus_hermes.namespaces import resolve_namespace_routes
from plur1bus_hermes.table_maintenance import TABLES, compact_table, compaction_options


def settings(**values):
    return {"maintenance": {"compaction": {"enabled": True, "minFragments": 5, **values}}}


def store(root, config):
    data = Path(root).resolve() / "data"
    data.mkdir()
    route, _ = resolve_namespace_routes(data, "main", config)
    route.path.mkdir(parents=True)
    runtime = SimpleNamespace(agent_id="main", data_dir=data, config=config, _writer_route=route)
    database = lancedb.connect(str(route.path))
    for name in TABLES:
        rows = [{"id": str(UUID(int=n + 1)), "agentId": "main", "value": f"{name}-{n}"} for n in range(12)]
        table = database.create_table(name, data=rows[:1])
        for row in rows[1:]:
            table.add([row])
    return runtime, database


def content(database, name):
    return sorted(database.open_table(name).to_arrow().to_pylist(), key=lambda row: row["id"])


def fragments(database, name):
    return database.open_table(name).stats()["fragment_stats"]["num_fragments"]


@pytest.mark.parametrize("name", TABLES)
def test_a_table_is_merged_without_changing_a_row(tmp_path, name):
    runtime, database = store(tmp_path, settings())
    before = content(database, name)
    result = compact_table(runtime, name)
    assert result["complete"] is True and result["ms"] >= 0
    assert (result["before"]["fragments"], result["after"]["fragments"]) == (12, 1)
    assert content(database, name) == before
    assert compact_table(runtime, name)["reason"] == "below-threshold"
    assert f"{name}-" not in json.dumps(result) and str(tmp_path) not in json.dumps(result)


def test_a_failed_count_afterwards_does_not_undo_the_success(tmp_path, monkeypatch):
    runtime, database = store(tmp_path, settings())
    original, calls = table_maintenance._shape, []

    def shape(table):
        calls.append(1)
        if len(calls) > 1:
            raise OSError("listing failed")
        return original(table)

    monkeypatch.setattr(table_maintenance, "_shape", shape)
    result = compact_table(runtime, "memories")
    assert result["complete"] is True and result["after"] is None
    assert fragments(database, "memories") == 1


@pytest.mark.parametrize("config", [{}, {"maintenance": {}}, {"maintenance": {"compaction": True}},
                                    {"maintenance": {"compaction": {"enabled": "true"}}}])
def test_disabled_by_default(tmp_path, config):
    runtime, database = store(tmp_path, config)
    assert compact_table(runtime, "memories") == {"skipped": True, "reason": "disabled"}
    assert fragments(database, "memories") == 12


def test_recent_versions_are_kept(tmp_path):
    runtime, database = store(tmp_path, settings())
    compact_table(runtime, "memories")
    old = database.open_table("memories")
    old.checkout(3)
    assert old.count_rows() == 3
    assert compaction_options(settings(keepDays=365))["keepDays"] == 365


@pytest.mark.parametrize("values", [{"keepDays": 0}, {"keepDays": 100_000}, {"keepDays": "30"}, {"keepDays": True},
                                    {"minFragments": 1}, {"minVersions": None}])
def test_an_invalid_setting_prunes_nothing(tmp_path, values):
    runtime, database = store(tmp_path, settings(**values))
    assert compact_table(runtime, "memories") == {"complete": False, "code": "ValueError"}
    assert fragments(database, "memories") == 12


def test_a_linked_table_or_route_is_refused(tmp_path):
    runtime, _database = store(tmp_path, settings())
    path = runtime._writer_route.path
    table = path / "metadata.lance"
    foreign = tmp_path / "foreign.lance"
    table.rename(foreign)
    table.symlink_to(foreign, target_is_directory=True)
    versions = sorted(item.name for item in (foreign / "_versions").iterdir())
    assert compact_table(runtime, "metadata") == {"complete": False, "code": "ValueError"}
    assert sorted(item.name for item in (foreign / "_versions").iterdir()) == versions
    path.rename(path.with_name("elsewhere"))
    path.symlink_to(path.with_name("elsewhere"), target_is_directory=True)
    assert compact_table(runtime, "memories")["complete"] is False


def test_open_file_limit_is_raised_only_for_the_step():
    resource = pytest.importorskip("resource")
    before = resource.getrlimit(resource.RLIMIT_NOFILE)
    if before[1] != resource.RLIM_INFINITY and before[1] <= 256:
        pytest.skip("the hard limit leaves no room")
    resource.setrlimit(resource.RLIMIT_NOFILE, (256, before[1]))
    try:
        with table_maintenance._more_open_files():
            assert resource.getrlimit(resource.RLIMIT_NOFILE)[0] > 256
        assert resource.getrlimit(resource.RLIMIT_NOFILE)[0] == 256
    finally:
        resource.setrlimit(resource.RLIMIT_NOFILE, before)


def scheduled(tmp_path, monkeypatch, outcome):
    from test_scheduled_partitions_7290 import Job, dm
    calls = []
    monkeypatch.setattr(table_maintenance, "compact_table",
                        lambda runtime, name: calls.append(name) or dict(outcome.get(name, {"complete": True})))
    job = Job(tmp_path, **settings())
    job.add(dm())
    return job, calls


def test_only_the_scheduled_daily_run_compacts(tmp_path, monkeypatch):
    from test_scheduled_partitions_7290 import dm
    job, calls = scheduled(tmp_path, monkeypatch, {})
    assert "tableCompaction" not in job.run(mode="hourly")
    assert "tableCompaction" not in job.run(mode="daily", acl_bindings=dm().as_dict())
    assert not calls
    job.run(mode="daily")
    assert calls == list(TABLES)
    assert {item["reason"] for item in job.run(mode="daily")["tableCompaction"].values()} == {"rate-limited"}
    del job.config["maintenance"]
    assert "tableCompaction" not in job.run(mode="daily")


def test_a_failing_table_is_retried_without_repeating_the_other(tmp_path, monkeypatch):
    job, calls = scheduled(tmp_path, monkeypatch, {"memories": {"complete": False, "code": "OSError"}})
    assert job.run(mode="daily")["tableCompaction"]["complete"] is False
    job.run(mode="daily")
    assert calls == ["memories", "metadata", "memories"]
