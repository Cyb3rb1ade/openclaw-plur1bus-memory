from pathlib import Path
from types import SimpleNamespace
from dataclasses import replace

import pytest

from plur1bus_hermes.fts_index_maintenance import (
    has_lexical_fts_index,
    lexical_fts_enabled,
    maintain_lexical_fts_index,
    maintain_shared_lexical_fts_indexes,
)
from plur1bus_hermes.namespaces import binding_from_scope, resolve_namespace_routes
from plur1bus_hermes.runtime_lease import exclusive_generation_lease
from plur1bus_hermes.shared_pools import SharedPoolStore, SharedPrincipal
from plur1bus_hermes.writer_lock import writer_lock


def _runtime(root, mode="shadow", *, namespaces=None):
    config = {"recall": {"lexicalArm": {"mode": mode}}}
    if namespaces is not None:
        config["namespaces"] = namespaces
    writer, _ = resolve_namespace_routes(root, "owner", config)
    return SimpleNamespace(data_dir=root, agent_id="owner", config=config,
                           _writer_route=writer, scope_binding=binding_from_scope("owner"))


def _table(path, name="memories"):
    lancedb = pytest.importorskip("lancedb")
    database = lancedb.connect(str(path))
    return database.create_table(name, data=[{"id": "first", "content": "Bücher in der Bibliothek"}])


@pytest.mark.parametrize("mode", ["off", None, "ON", ["on"], "invalid"])
def test_disabled_or_invalid_mode_never_touches_lance(tmp_path, mode):
    runtime = _runtime(tmp_path, mode)
    assert not lexical_fts_enabled(runtime.config)
    assert maintain_lexical_fts_index(runtime, connect=pytest.fail) == {"status": "skipped", "reason": "disabled"}
    assert not (tmp_path / "state").exists()


@pytest.mark.parametrize("mode", ["shadow", "on"])
def test_native_index_is_explicit_idempotent_and_finds_unindexed_appends(tmp_path, mode):
    runtime = _runtime(tmp_path, mode)
    table = _table(runtime._writer_route.path)
    assert maintain_lexical_fts_index(runtime, apply=False) == {"status": "missing"}
    assert not (tmp_path / "state").exists()
    assert not has_lexical_fts_index(table)
    assert maintain_lexical_fts_index(runtime) == {"status": "built"}
    table.checkout_latest()
    index, = table.list_indices()
    assert index.columns == ["content"]
    assert index.index_type == "FTS"
    assert index.index_details["ascii_folding"] is True
    assert index.index_details["stem"] is False
    assert index.index_details["remove_stop_words"] is False
    assert index.index_details["with_position"] is False
    assert maintain_lexical_fts_index(runtime) == {"status": "present"}
    table.checkout_latest()
    assert [current.index_uuid for current in table.list_indices()] == [index.index_uuid]
    table.add([{"id": "new", "content": "Neue Bücher im Magazin"}])
    hits = table.search("bucher", query_type="fts", fts_columns="content").limit(5).to_list()
    assert sorted(row["id"] for row in hits) == ["first", "new"]


def test_only_active_writer_indexed_and_no_missing_table_created(tmp_path):
    runtime = _runtime(tmp_path, namespaces={"activeWriteNamespace": "write",
        "activeRecallNamespaces": ["write"], "legacyReadOnlyNamespaces": ["archive"],
        "crossNamespaceRecall": True})
    path = runtime._writer_route.path
    archive = _table(path.parent.parent / "archive" / "owner")
    neighbor = _table(path.parent / "neighbor")
    path.mkdir()
    assert maintain_lexical_fts_index(runtime, connect=pytest.fail)["reason"] == "memory-table-unavailable"
    assert not (path / "memories.lance").exists()
    writer = _table(path)
    assert maintain_lexical_fts_index(runtime) == {"status": "built"}
    writer.checkout_latest()
    assert has_lexical_fts_index(writer)
    for untouched in (archive, neighbor):
        untouched.checkout_latest()
        assert not has_lexical_fts_index(untouched)


def test_fts_index_preserves_a_different_native_index_on_the_same_column(tmp_path):
    runtime = _runtime(tmp_path)
    table = _table(runtime._writer_route.path)
    from lancedb.index import BTree

    table.create_index("content", config=BTree(), replace=False)
    old_index, = table.list_indices()
    assert maintain_lexical_fts_index(runtime) == {"status": "built"}
    table.checkout_latest()
    indices = {index.index_type: index.index_uuid for index in table.list_indices()}
    assert set(indices) == {"BTree", "FTS"}
    assert indices["BTree"] == old_index.index_uuid


def test_storage_locks_refuse_other_owner_maintenance(tmp_path):
    from concurrent.futures import ThreadPoolExecutor

    runtime = _runtime(tmp_path)
    table = _table(runtime._writer_route.path)
    with exclusive_generation_lease(tmp_path):
        assert maintain_lexical_fts_index(runtime, connect=pytest.fail)["status"] == "failed"
    with writer_lock(tmp_path), ThreadPoolExecutor(max_workers=1) as executor:
        attempt = executor.submit(maintain_lexical_fts_index, runtime, connect=pytest.fail, writer_wait_seconds=0)
        assert attempt.result(timeout=5) == {"status": "skipped", "reason": "writer-busy"}
    runtime.scope_binding = binding_from_scope("owner", {"scopeType": "user", "platform": "test", "user": "one"})
    assert maintain_lexical_fts_index(runtime, connect=pytest.fail)["reason"] == "agent-private-only"
    table.checkout_latest()
    assert not has_lexical_fts_index(table)


def test_metadata_failure_never_rebuilds_or_logs_record_text(tmp_path, caplog):
    runtime = _runtime(tmp_path)
    (runtime._writer_route.path / "memories.lance").mkdir(parents=True)

    class Table:
        def list_indices(self):
            raise RuntimeError("secret-row-text")

        def create_index(self, *_args, **_kwargs):
            pytest.fail("cannot build an index when existing metadata is unreadable")

    def connect(_path):
        return SimpleNamespace(open_table=lambda _name: Table())

    result = maintain_lexical_fts_index(runtime, connect=connect)
    assert result == {"status": "failed", "reason": "fts-index-unavailable"}
    assert not has_lexical_fts_index(Table())
    assert "secret-row-text" not in caplog.text


def test_redirected_table_is_never_opened(tmp_path):
    runtime = _runtime(tmp_path / "profile")
    runtime._writer_route.path.mkdir(parents=True)
    outside = tmp_path / "elsewhere"
    outside.mkdir()
    try:
        (runtime._writer_route.path / "memories.lance").symlink_to(outside, target_is_directory=True)
    except OSError as error:
        pytest.skip(f"directory symlinks unavailable on this host ({type(error).__name__})")
    assert maintain_lexical_fts_index(runtime, connect=pytest.fail)["status"] == "failed"
    assert not list(outside.iterdir())


def _shared_runtime(home):
    fingerprint = "a" * 64
    runtime = _runtime(home / "plur1bus")
    runtime.config["hermesHome"] = str(home)
    runtime._writer_route = replace(runtime._writer_route, embedding_fingerprint=fingerprint, embedding_dimensions=3)
    runtime._shared_pools = SharedPoolStore(runtime.data_dir, SharedPrincipal("owned"),
                                            embedding_fingerprint=fingerprint, embedding_dimensions=3)
    _table(runtime._writer_route.path)
    return runtime


def _shared_table(root, kind, principal, fingerprint="a" * 64, width=3):
    lancedb = pytest.importorskip("lancedb")
    pa = pytest.importorskip("pyarrow")
    name = "memories" if fingerprint is None else f"memories_{fingerprint}"
    path = root / ".plur1bus-shared" / kind / f"{kind[0]}-{principal * 62}"
    db = lancedb.connect(str(path))
    data = pa.table({"id": ["id"], "content": ["Bücher"], "embeddingFingerprint": [fingerprint or ""],
                     "vector": pa.array([[0.1] * width], type=pa.list_(pa.float32(), width))})
    return db.create_table(name, data=data)


def test_shared_index_maintenance_touches_only_certified_tables_in_this_profile(tmp_path):
    runtime = _shared_runtime(tmp_path / "profiles" / "selected")
    root = runtime.data_dir
    workspace = _shared_table(root, "workspaces", "b")
    user = _shared_table(root, "users", "c")
    wrong_width = _shared_table(root, "users", "d", width=4)
    inactive_fingerprint = _shared_table(root, "workspaces", "e", fingerprint="b" * 64)
    legacy = _shared_table(root, "users", "f", fingerprint=None)
    foreign = _shared_table(tmp_path / "profiles" / "foreign" / "plur1bus", "users", "a")

    summary = maintain_shared_lexical_fts_indexes(runtime)
    assert summary == {"checked": 5, "built": 2, "present": 0, "skipped": 3, "failed": 0, "deferred": 0}
    assert maintain_shared_lexical_fts_indexes(runtime)["present"] == 2
    for table in (workspace, user):
        table.checkout_latest()
        assert has_lexical_fts_index(table)
        assert table.search("bucher", query_type="fts", fts_columns="content").limit(1).to_list()[0]["id"] == "id"
    for table in (wrong_width, inactive_fingerprint, legacy, foreign):
        table.checkout_latest()
        assert not has_lexical_fts_index(table)


def test_shared_skip_root_owned_by_another_profile_or_external_path(tmp_path):
    profile = tmp_path / "profiles" / "selected"
    runtime = _shared_runtime(profile)
    for wrong_home in (tmp_path, tmp_path / "profiles" / "other"):
        runtime.config["hermesHome"] = str(wrong_home)
        runtime.config["dataDir"] = str(runtime.data_dir)
        assert maintain_shared_lexical_fts_indexes(runtime, connect=pytest.fail)["reason"] == "shared-root-not-profile-local"


def test_shared_pool_path_cannot_be_redirected_to_another_profiles_table(tmp_path):
    runtime = _shared_runtime(tmp_path / "profiles" / "selected")
    foreign_root = tmp_path / "profiles" / "foreign" / "plur1bus"
    foreign = _shared_table(foreign_root, "users", "a")
    pool_name = "u-" + "a" * 62
    local_parent = runtime.data_dir / ".plur1bus-shared" / "users"
    local_parent.mkdir(parents=True)
    try:
        (local_parent / pool_name).symlink_to(foreign_root / ".plur1bus-shared" / "users" / pool_name,
                                             target_is_directory=True)
    except OSError as error:
        pytest.skip(f"directory symlinks unavailable on this host ({type(error).__name__})")
    summary = maintain_shared_lexical_fts_indexes(runtime, connect=pytest.fail)
    assert summary == {"checked": 1, "built": 0, "present": 0, "skipped": 0, "failed": 1, "deferred": 0}
    foreign.checkout_latest()
    assert not has_lexical_fts_index(foreign)


def test_shared_daily_window_rotates_across_large_pool_sets(tmp_path, monkeypatch):
    from plur1bus_hermes import fts_index_maintenance as maintenance

    runtime = _shared_runtime(tmp_path)
    left = _shared_table(runtime.data_dir, "users", "a")
    right = _shared_table(runtime.data_dir, "users", "b")
    monkeypatch.setattr(maintenance, "_SHARED_CHECK_LIMIT", 1)
    for day in (0, 86_400):
        with monkeypatch.context() as selected:
            selected.setattr(maintenance.time, "time", lambda: day)
            result = maintain_shared_lexical_fts_indexes(runtime)
        assert result["checked"] == result["built"] == result["deferred"] == 1
    for table in (left, right):
        table.checkout_latest()
        assert has_lexical_fts_index(table)
