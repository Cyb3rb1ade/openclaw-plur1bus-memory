"""Critical recovery uses native scoped rows, a bounded window and local calendar days."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
import uuid
from unittest.mock import Mock

import lancedb
import pytest

from plur1bus_hermes.critical import local_day_key
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.jobs import run_jobs
from plur1bus_hermes.namespaces import binding_from_scope


def _record(index, at, binding=None, **extra):
    owner = binding or binding_from_scope("main")
    return {"id": str(uuid.UUID(int=index)), "status": "active", "sourceRole": "user",
            "content": "Never forget this fact", "createdAt": at.isoformat(), "agentId": "main",
            "scopeKey": owner.scope_key, "scopeType": owner.scope_type, "aclBindings": owner.as_dict(),
            "type": "observation", "memoryClass": "standard", "epistemicStatus": "observed",
            "expiresAt": 0, "confirmed": False, "sourceTurnId": "", "chunkGroupId": "", **extra}


def test_local_day_and_invalid_zone():
    timestamp = datetime(2026, 12, 9, 23, 30, tzinfo=timezone.utc)
    assert local_day_key(timestamp, "Europe/Berlin") == "2026-12-10"
    assert local_day_key(timestamp, "America/Los_Angeles") == "2026-12-09"
    assert local_day_key(timestamp, "invalid/zone") == timestamp.astimezone().date().isoformat()


def test_daily_count_uses_calendar_and_distinct_proposals(tmp_path, monkeypatch):
    domain = Plur1busDomain(tmp_path, "main", {"timezone": "Europe/Berlin", "criticalPush": {"maxPerDay": 2}})
    selector = domain._scope_selector()
    ledger = domain.state_dir / "critical-push.jsonl"
    stamp = datetime(2026, 12, 9, 22, 35, tzinfo=timezone.utc)
    clock = [stamp]
    monkeypatch.setattr("plur1bus_hermes.domain._utcnow", lambda: clock[0].isoformat())
    for i in range(1, 5):
        if i == 2:
            clock[0] += timedelta(hours=1)
        if i == 3:
            clock[0] += timedelta(hours=1)
            domain._append_jsonl(ledger, {**domain._read_jsonl(ledger)[-1], "notifiedAt": clock[0].isoformat()})
        domain._classify_materialized_memory(_record(i, clock[0]), {}, selector)
    entries = [e for e in domain._read_jsonl(ledger) if "notifiedAt" not in e]
    assert [e["status"] for e in entries] == ["pending_review"] * 3 + ["budget_suppressed"]


@pytest.mark.parametrize("config", [{"criticalPush": {"enabled": False}}, {"criticalPush": False},
                                     {"experience": {"level": "accurate"}}])
def test_explicit_disabled_and_experience_ceiling(tmp_path, config):
    domain = Plur1busDomain(tmp_path, "main", config)
    selector = domain._scope_selector()
    domain._classify_materialized_memory(_record(1, datetime.now(timezone.utc)), {}, selector)
    assert domain.classify_recent_criticals(object())["skipped"]
    assert not (domain.state_dir / "critical-classification.jsonl").exists()


def test_recent_repair_orders_and_bounds_before_budget(tmp_path):
    now = datetime.now(timezone.utc)
    domain = Plur1busDomain(tmp_path, "main", {"criticalPush": {"maxPerDay": 1, "maxCardsPerRun": 2}})
    foreign = binding_from_scope("main", {"scopeType": "workspace", "workspace": "other"})
    records = [
        _record(1, now - timedelta(hours=24, minutes=1)),
        _record(2, now - timedelta(hours=23)),
        _record(3, now - timedelta(hours=5)),
        _record(4, now - timedelta(hours=2)),
        _record(5, now - timedelta(minutes=1), status="deleted"),
        _record(6, now, foreign),
        _record(7, now, memoryClass="dream"),
        _record(8, now, confirmed=True),
        _record(9, now, epistemicStatus="invalidated"),
        _record(10, now, expiresAt=1),
        _record(11, now, aclBindings=foreign.as_dict()),
        _record(12, now, type="person"),
        _record(13, now + timedelta(minutes=5)),
    ]
    table = lancedb.connect(str(tmp_path / "fixture")).create_table("memories", data=records)
    ledger = domain.state_dir / "critical-classification.jsonl"
    initial = domain.classify_recent_criticals(table)
    assert initial["processed"] == 2 and initial["skippedCap"] == 1
    assert [row["id"] for row in domain._read_jsonl(ledger)] == [records[3]["id"], records[2]["id"]]
    assert domain.classify_recent_criticals(table)["processed"] == 1
    assert domain.classify_recent_criticals(table)["processed"] == 0
    assert len(domain._read_jsonl(ledger)) == 3
    pushes = domain._read_jsonl(domain.state_dir / "critical-push.jsonl")
    assert [row["status"] for row in pushes] == ["pending_review", "budget_suppressed", "budget_suppressed"]
    assert "Never forget" not in ledger.read_text()


def test_chunk_protection_uses_classified_whole_and_does_not_spend_cap(tmp_path):
    now = datetime.now(timezone.utc)
    domain = Plur1busDomain(tmp_path, "main", {"criticalPush": {"lookbackHours": 2, "maxCardsPerRun": 1}})
    records = [_record(1, now - timedelta(hours=3)), _record(2, now - timedelta(minutes=30)),
               _record(3, now, sourceTurnId="turn-3"), _record(4, now, sourceTurnId="turn-3", chunkGroupId="c")]
    table = lancedb.connect(str(tmp_path / "sample")).create_table("memories", data=records)
    domain._classify_materialized_memory(records[2], {}, domain._scope_selector())
    report = domain.classify_recent_criticals(table)
    assert report["processed"] == 1 and report["skippedChunks"] == 1
    rows = domain._read_jsonl(domain.state_dir / "critical-classification.jsonl")
    assert [row["id"] for row in rows] == [records[2]["id"], records[3]["id"], records[1]["id"]]
    assert rows[1]["reason"] == "covered_chunk"


def test_hourly_job_uses_bound_scope_and_rate_limit(tmp_path, monkeypatch):
    monkeypatch.setattr("plur1bus_hermes.encoding_job.run_encoding", lambda *a, **kw: {})
    owner = binding_from_scope("main", {"scopeType": "workspace", "workspace": "owner"})
    repair = Mock(return_value={"processed": 1})
    domain = SimpleNamespace(run_dynamics=lambda **kw: {}, due_reminders=lambda **kw: [],
                             classify_recent_criticals=repair)
    table = object()
    runtime = SimpleNamespace(_table=lambda **kw: (table, None), _domain=domain, shutdown=lambda **kw: None)
    for _ in range(2):
        report = run_jobs(tmp_path, {}, "main", "hourly", runtime_factory=lambda *a: runtime,
                          acl_bindings=owner.as_dict())
        assert "criticalClassification" in report["results"]
    repair.assert_called_once_with(table, acl_bindings=owner.as_dict(), scope_key=owner.scope_key)


def test_notifications_use_distinct_successful_deliveries_only(tmp_path):
    domain = Plur1busDomain(tmp_path, "main", {"criticalPush": {"maxPerDay": 2}})
    now = datetime.now(timezone.utc)
    rows = [_record(i, now - timedelta(seconds=i), type="person") for i in range(1, 6)]
    notified = {**rows[0], "status": "pending_review", "notifiedAt": now.isoformat()}
    for entry in (notified, {**notified, "deliveryMessageId": "success"},
                  {**rows[1], "status": "budget_suppressed"}):
        domain._append_jsonl(domain.state_dir / "critical-push.jsonl", entry)
    domain._critical_cards = lambda selector: rows
    pending = domain.critical_items()
    assert len(pending) == 4  # Existing pending ledger excludes suppressed cards.
    assert [r["id"] for r in domain.limit_critical_notifications(pending)] == [rows[2]["id"]]
    assert len(domain.critical_review_page()["items"]) == 5
    domain.config["criticalPush"]["enabled"] = False
    assert domain.limit_critical_notifications(pending) == []


def test_controls_limit_only_on_private_notification_route():
    import asyncio
    from test_proactive_delivery import _Domain, _Adapter, ProactiveDeliveryTests
    from plur1bus_controls.plugin import Plur1busControlsPlugin
    domain = _Domain()
    domain.limit_critical_notifications = Mock(return_value=[])
    adapter = _Adapter()
    runtime = ProactiveDeliveryTests._runtime(domain)
    gateway = SimpleNamespace(_adapter_for_source=lambda _source: adapter)
    event = SimpleNamespace(source=SimpleNamespace(platform="telegram", chat_id="chat"))
    asyncio.run(Plur1busControlsPlugin()._deliver_proactive(event, gateway, runtime, ProactiveDeliveryTests._identity()))
    domain.limit_critical_notifications.assert_called_once()
    assert domain.notified == []
    assert len(adapter.sent) == 1 and "Call Bernd" in adapter.sent[0][1]
    assert "9a018" not in adapter.sent[0][1]
