"""A read can select the newest authorized revision. A write still needs a unique ID."""
from uuid import uuid4

import lancedb
import pytest

from plur1bus_hermes import operator_status
from plur1bus_hermes.runtime import Plur1busRuntime


def test_row_version_order_uses_dynamics_before_time_and_keeps_first_tie():
    from plur1bus_hermes.read_versions import newest_rows

    row = {"id": "one", "scopeKey": "owner", "lastDynamicsAt": 40, "createdAt": "2026-02-20T18:00:00Z"}
    loser = {**row, "lastDynamicsAt": 30, "lastStrengthenedAt": 200, "createdAt": "2026-03-01T18:00:00Z"}
    twin = {**row, "content": "other"}
    foreign = {**row, "scopeKey": "other"}
    row2 = {**row, "id": "two"}
    assert newest_rows([loser, row2, row, twin, foreign]) == [row2, row, foreign]
    invisible = {**row, "lastDynamicsAt": 50, "status": "deleted"}
    assert newest_rows([row, invisible], lambda r: r.get("status", "active") == "active") == [row]


@pytest.fixture
def twin_store(tmp_path):
    runtime = Plur1busRuntime(tmp_path, {"embedding": {"dimensions": 2}, "recall": {
        "candidateTopK": 2, "queryRefinement": False, "neighborExpansion": {"enabled": False}
    }}, "main")
    runtime._embedding.embed = lambda *_a, **_k: [1., 0.]
    runtime._domain.on_memory = lambda *_a, **_k: None
    try:
        runtime._remember("An obsolete version only.", "thread", "user")
        table, _ = runtime._table(create=False)
        source = table.search().limit(1).to_list()[0]
        newer = {**source, "content": "The newest version here.", "createdAt": "2028-03-03T22:00:00+00:00"}
        separate = {**source, "id": str(uuid4()), "content": "A distinct eligible memory.",
                    "sourceTurnId": str(uuid4()), "vector": [0., 1.]}
        table.add([newer, separate,
                   dict(newer, status="deleted", createdAt="2030-03-01T18:00:00+00:00", content="Hidden deletion"),
                   dict(newer, scopeKey="different", content="Foreign body", createdAt="2029-03-03T18:00:00+00:00")])
        yield runtime, table, source, newer, separate
    finally:
        runtime.shutdown()


def test_stale_duplicate_does_not_fill_ann_limit_or_override_expansion(twin_store):
    runtime, _table, old, current, distinct = twin_store
    recalled = runtime.recall("question about the two versions", limit=2)
    assert current["content"] in recalled and distinct["content"] in recalled
    assert all(item not in recalled for item in (old["content"], "Hidden deletion", "Foreign body"))
    assert runtime.expand_memory(old["id"], session_id="thread")["text"] == current["content"]
    assert runtime.expand_memory(old["id"], session_id="another") is None


def test_lens_hydration_keeps_later_live_winner_and_other_eligible_ids(twin_store):
    runtime, table, old, current, distinct = twin_store
    selected = runtime._domain._hydrate_ids(table, {old["id"], distinct["id"]}, 2,
                                            acl_bindings=runtime.scope_binding.as_dict())
    assert {card["content"] for card in selected} == {current["content"], distinct["content"]}


def test_literal_dashboard_uses_unique_offsets_and_never_presents_stale_versions(twin_store):
    runtime, table, _old, current, distinct = twin_store
    version = table.version
    first = operator_status.browse_runtime_memories(runtime, limit=1)
    second = operator_status.browse_runtime_memories(runtime, limit=1, offset=1)
    assert first["hasMore"] and not second["hasMore"]
    assert {page["items"][0]["content"] for page in (first, second)} == {current["content"], distinct["content"]}
    assert operator_status.browse_runtime_memories(runtime, query="obsolete")["items"] == []
    assert table.version == version and table.count_rows() == 5


def test_ambiguous_updates_still_fail_closed(twin_store):
    runtime, table, old, _current, _distinct = twin_store
    version = table.version
    assert not runtime._correct_locked(old["id"], "Must not be written", "thread")
    assert table.version == version


def test_operator_scope_above_max_page_offset_does_not_resurrect_old_hit(tmp_path):
    import pyarrow as pa
    from plur1bus_hermes.read_versions import authorized_page
    count = 100_055
    # The current revision is beyond the last offset an operator can request.
    table = lancedb.connect(str(tmp_path)).create_table("memories", data=pa.table({
        "id": [str(i) for i in range(count)] + ["0"],
        "content": ["retired"] + ["ok"] * (count - 1) + ["replacement"],
        "status": ["active"] * (count + 1),
        "updatedAt": [0] * count + [12],
    }))
    assert authorized_page(table, "status = 'active'", "content='retired'", ["id", "content"], 0, 2) == []
    chosen = authorized_page(table, "status = 'active'", "content='replacement'", ["id", "content"], 0, 2)
    assert [record["content"] for record in chosen] == ["replacement"]
