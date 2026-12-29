"""Native critical review and repair must use the same current card throughout."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
from unittest.mock import Mock
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes.critical import find_covered_chunk_ids
from plur1bus_hermes.domain import Plur1busDomain
from test_critical_window_7272 import _record


def _fixture(tmp_path, *overrides, age=timedelta(minutes=5), config=None):
    domain = Plur1busDomain(tmp_path, "main", config or {})
    date = datetime.now(timezone.utc) - age
    rows = [_record(index, date, **{"type": "person", "memoryKind": "memory", "hardDeleted": False,
                                     "validUntil": 0, **extra}) for index, extra in enumerate(overrides, 1)]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=rows)
    return domain, table, rows


def _append(domain, item, filename="critical-push.jsonl", **fields):
    domain._append_jsonl(domain.state_dir / filename, {
        **{key: item[key] for key in ("id", "agentId", "scopeKey", "aclBindings")}, **fields,
    })


@pytest.mark.parametrize("extra", [
    {"expiresAt": 1}, {"memoryKind": "reminder"}, {"memoryKind": "tombstone"},
    {"hardDeleted": True}, {"epistemicStatus": "invalidated"}, {"memoryClass": "dream"},
    {"confirmed": True}, {"status": "archived"},
])
def test_ineligible_cards_neither_consume_page_nor_change_by_id(tmp_path, extra):
    domain, table, (invalid, good) = _fixture(tmp_path, extra, {"validUntil": 1})
    assert [item["id"] for item in domain.critical_review_page(limit=1)["items"]] == [good["id"]]
    assert [item["id"] for item in domain.critical_items(limit=1)] == [good["id"]]
    assert not domain.review_critical(invalid["id"], "accept")["updated"]
    assert domain.review_critical(good["id"], "accept")["updated"]
    assert table.search().where(f"id = '{invalid['id']}'").limit(1).to_list()[0]["confirmed"] == invalid["confirmed"]


def test_id_validation_case_collisions_and_stable_short_refs_across_pages(tmp_path):
    first = "a4563cc9-7611-4528-992a-075f8889a018"
    second = "B4563CC9-7611-4528-992A-075F8899A018"
    domain, _, _ = _fixture(tmp_path, {"id": "invalid"}, {"id": first}, {"id": second})
    one = domain.critical_review_page(limit=1)
    two = domain.critical_review_page(limit=1, cursor=one["nextCursor"])
    assert not two["hasMore"]
    assert {item["shortRef"] for item in one["items"] + two["items"]} == {"89a018", "99a018"}
    assert domain.review_critical_by_reference("99A018", "accept")["updated"]
    assert [item["id"] for item in domain.critical_items()] == [first]


def test_two_case_spellings_of_same_id_fail_closed(tmp_path):
    key = "a4563cc9-7611-4528-992a-075f8889a018"
    domain, _, _ = _fixture(tmp_path, {"id": key}, {"id": key.upper()})
    assert domain.critical_review_page()["items"] == []
    assert not domain.review_critical(key, "reject")["updated"]


@pytest.mark.parametrize("change", [
    {"expiresAt": 1}, {"memoryKind": "reminder"}, {"epistemicStatus": "invalidated"},
    {"hardDeleted": True}, {"content": "new and unrelated"}, {"confirmed": True},
])
def test_late_changes_block_decision_cas(tmp_path, monkeypatch, change):
    domain, table, (row,) = _fixture(tmp_path, {})
    update = table.update

    def concurrent_update(**kwargs):
        update(where="type = 'person'", values=change)
        return update(**kwargs)

    monkeypatch.setattr(table, "update", concurrent_update)
    monkeypatch.setattr(domain, "_memory_table", lambda: table)
    assert not domain.review_critical(row["id"], "reject")["updated"]
    assert table.to_arrow().to_pylist()[0]["type"] == "person"
    assert not (domain.state_dir / "critical-push.jsonl").exists()


def test_late_classification_starts_its_own_review_window_and_rechecks_under_lock(tmp_path, monkeypatch):
    age = timedelta(hours=26)
    domain, _, (late, older, race) = _fixture(tmp_path, {}, {}, {}, age=age)
    now = datetime.now(timezone.utc).isoformat()
    _append(domain, late, "critical-classification.jsonl", classifiedAt=now, eligible=True)
    _append(domain, older, "critical-classification.jsonl", classifiedAt=older["createdAt"], eligible=True)
    original = domain.critical_review_page

    def reclassify_after_scan(**kwargs):
        result = original(**kwargs)
        _append(domain, race, "critical-classification.jsonl", classifiedAt=now, eligible=True)
        return result

    monkeypatch.setattr(domain, "critical_review_page", reclassify_after_scan)
    assert domain.auto_accept_stale_criticals()["expired"] == [older["id"]]


def test_budget_suppression_is_reviewable_but_does_not_starve_delivery(tmp_path):
    domain, _, (blocked, live) = _fixture(tmp_path, {}, {})
    _append(domain, blocked, status="budget_suppressed")
    assert [row["id"] for row in domain.critical_items(limit=1)] == [live["id"]]
    assert len(domain.critical_review_page()["items"]) == 2


def test_legacy_suppression_does_not_override_current_source_role(tmp_path):
    domain, _, (card,) = _fixture(tmp_path, {"sourceRole": "assistant"})
    _append(domain, card, status="pending_review", sourceRole="user", contentSuppressed=True)
    item = domain.critical_items()[0]
    assert item["sourceRole"] == "assistant" and item["contentSuppressed"]


def test_no_automatic_decision_or_push_for_disputed_card(tmp_path, monkeypatch):
    domain, _, (epistemic, linked) = _fixture(tmp_path, {"epistemicStatus": "disputed"}, {}, age=timedelta(hours=26))
    monkeypatch.setattr(domain, "_conflicted_ids", lambda selector: {linked["id"]})
    pending = domain.critical_items()
    assert len(pending) == 2
    assert domain.limit_critical_notifications(pending) == []
    assert domain.auto_accept_stale_criticals()["count"] == 0
    assert domain.review_critical(epistemic["id"], "reject")["updated"]


def test_repair_excludes_non_memory_and_stale_or_duplicate_rows_before_cap(tmp_path):
    duplicate = str(UUID(int=10))
    options = {"criticalPush": {"maxCardsPerRun": 1}}
    domain, table, rows = _fixture(tmp_path, *({"type": "observation", **extra} for extra in (
        {"memoryKind": "reminder"}, {"id": duplicate}, {"id": duplicate},
        {"expiresAt": 1}, {"confirmed": True}, {"status": "archived"}, {},
    )), config=options)
    result = domain.classify_recent_criticals(table)
    assert result["processed"] == 1
    assert [row["id"] for row in domain._read_jsonl(domain.state_dir / "critical-push.jsonl")] == [rows[-1]["id"]]


@pytest.mark.parametrize("extra", [{"memoryKind": "reminder"}, {"expiresAt": 1}, {"confirmed": True}])
def test_delayed_materialization_never_reopens_closed_or_expired_card(tmp_path, extra):
    domain, _, (row,) = _fixture(tmp_path, {"type": "observation", **extra})
    assert domain.capture_review_type(row) == "observation"
    domain._classify_materialized_memory(row, {}, domain._scope_selector())
    assert not (domain.state_dir / "critical-push.jsonl").exists()


@pytest.mark.parametrize("field", ["sessionId", "account", "aclBindings"])
def test_chunks_cannot_borrow_whole_from_other_session_or_owner(field):
    chunk = {"id": "part", "content": "Never forget", "chunkGroupId": "slice", "sourceTurnId": "turn",
             "sessionId": "here", "account": "one", "aclBindings": {"userId": "owner"}}
    whole = {**chunk, "id": "parent", "chunkGroupId": "", field: {"userId": "other"} if field == "aclBindings" else "other"}
    assert not find_covered_chunk_ids([whole, chunk])


def test_repair_replays_only_missing_push_after_classification_commit(tmp_path, monkeypatch):
    domain, table, (row,) = _fixture(tmp_path, {"type": "observation"})
    original = domain._append_jsonl

    def fail_between_writes(path, value):
        if path.name == "critical-push.jsonl":
            raise OSError("interrupted")
        return original(path, value)

    monkeypatch.setattr(domain, "_append_jsonl", fail_between_writes)
    with pytest.raises(OSError):
        domain.classify_recent_criticals(table)
    monkeypatch.setattr(domain, "_append_jsonl", original)
    for _ in range(2):
        domain.classify_recent_criticals(table)
    for name in ("critical-classification", "critical-push"):
        assert [entry["id"] for entry in domain._read_jsonl(domain.state_dir / f"{name}.jsonl")] == [row["id"]]


def test_malformed_ledger_blocks_automatic_write_but_not_inspection(tmp_path):
    domain, table, rows = _fixture(tmp_path, {"type": "observation"}, {})
    ledger = domain.state_dir / "critical-push.jsonl"
    ledger.parent.mkdir(exist_ok=True, parents=True)
    ledger.write_text('{"id":', encoding="utf-8")
    assert [item["id"] for item in domain.critical_review_page()["items"]] == [rows[1]["id"]]
    assert domain.classify_recent_criticals(table)["complete"] is False
    assert domain.limit_critical_notifications(rows) == []
    assert not domain.review_critical(rows[1]["id"], "accept")["updated"]
    assert ledger.read_text() == '{"id":'


def test_metadata_read_failure_is_not_permission_to_classify(tmp_path, monkeypatch):
    domain, table, _ = _fixture(tmp_path, {"type": "observation"})
    metadata = Mock()
    metadata.search.side_effect = OSError("read failed")
    monkeypatch.setattr(domain, "_metadata_table", lambda: metadata)
    assert domain.classify_recent_criticals(table)["complete"] is False
    assert not (domain.state_dir / "critical-classification.jsonl").exists()


def test_expired_pending_row_does_not_consume_a_daily_slot(tmp_path):
    domain, table, (closed, current) = _fixture(tmp_path, {"expiresAt": 1}, {"type": "observation"},
                                               config={"criticalPush": {"maxPerDay": 1}})
    _append(domain, closed, status="pending_review", createdAt=datetime.now(timezone.utc).isoformat())
    domain.classify_recent_criticals(table)
    last = domain._read_jsonl(domain.state_dir / "critical-push.jsonl")[-1]
    assert last["id"] == current["id"] and last["status"] == "pending_review"


def test_missing_classification_column_is_reported_without_creating_a_push(tmp_path):
    domain = Plur1busDomain(tmp_path, "main")
    row = _record(1, datetime.now(timezone.utc))
    row.pop("type")
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=[row])
    assert domain.classify_recent_criticals(table)["complete"] is False
    assert not (domain.state_dir / "critical-push.jsonl").exists()


def test_unreadable_canonical_storage_never_appears_empty(tmp_path, monkeypatch):
    domain, _, _ = _fixture(tmp_path, {})
    monkeypatch.setattr(domain, "_memory_table", lambda: None)
    with pytest.raises(RuntimeError, match="critical"):
        domain.critical_review_page()


def test_semantically_damaged_journal_blocks_append(tmp_path):
    domain, table, (row,) = _fixture(tmp_path, {"type": "observation"})
    _append(domain, row, status="unexpected-state")
    original = (domain.state_dir / "critical-push.jsonl").read_bytes()
    assert domain.classify_recent_criticals(table)["complete"] is False
    assert (domain.state_dir / "critical-push.jsonl").read_bytes() == original


def test_ttl_can_expire_while_preparing_confirmation(tmp_path, monkeypatch):
    stamp = int(datetime.now(timezone.utc).timestamp() * 1000)
    domain, table, (row,) = _fixture(tmp_path, {"expiresAt": stamp + 50})
    clock = [stamp]
    monkeypatch.setattr("plur1bus_hermes.domain._now_ms", lambda: clock[0])
    monkeypatch.setattr(domain, "_ensure_confirmed_column", lambda table: clock.__setitem__(0, stamp + 50))
    assert not domain.review_critical(row["id"], "accept")["updated"]
    assert table.to_arrow().to_pylist()[0]["confirmed"] is False


@pytest.mark.parametrize("tail", [b"", b"\r"], ids=["missing-lf", "interrupted-crlf"])
def test_interrupted_journal_line_is_not_joined_to_next_transition(tmp_path, tail):
    domain, _, (row,) = _fixture(tmp_path, {})
    _append(domain, row, status="pending_review")
    ledger = domain.state_dir / "critical-push.jsonl"
    data = ledger.read_bytes().rstrip(b"\r\n") + tail
    ledger.write_bytes(data)
    assert not domain.review_critical(row["id"], "accept")["updated"]
    assert ledger.read_bytes() == data


def test_daily_limit_does_not_force_a_card_scan_on_unrelated_capture(tmp_path, monkeypatch):
    domain, _, (row,) = _fixture(tmp_path, {}, config={"criticalPush": {"maxPerDay": 1}})
    _append(domain, row, status="pending_review", createdAt=datetime.now(timezone.utc).isoformat())
    monkeypatch.setattr(domain, "_critical_table", lambda: pytest.fail("unneeded full pending scan"))
    unrelated = {**row, "id": str(UUID(int=1234)), "type": "observation", "content": "Ordinary text."}
    domain._classify_materialized_memory(unrelated, {}, domain._scope_selector())
