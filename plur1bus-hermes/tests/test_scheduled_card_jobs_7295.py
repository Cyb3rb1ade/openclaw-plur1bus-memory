"""Scheduled jobs that treat every card on its own reach the owner's chats and nobody else's."""

import json
import time
from types import SimpleNamespace
from uuid import UUID

import pytest

from plur1bus_hermes import jobs, own_expiry
from plur1bus_hermes.dynamics import DAY_MS
from plur1bus_hermes.namespaces import binding_from_scope
from test_scheduled_encoding_7295 import (
    GROUP, OWNER, STRANGER, Hourly, at_home, desktop, gateway, home_channel, root_install)


class Jobs(Hourly):
    def __init__(self, root, **overrides):
        super().__init__(root, **{"gc": {"enabled": True}, "merging": {"enabled": False},
                                  "semanticLens": {"enabled": False}, "personaVoice": {"enabled": False},
                                  "skillWorkshop": {"enabled": False}, **overrides})
        self.backend.available = lambda: False

    def add(self, owner, text=None, *, details=None, **extra):
        key = super().add(owner, text, **{"expiresAt": 0, **extra})
        value = json.loads(self.metadata[-1]["metadataJson"])
        value.update({"memoryStrength": 1.0, "halfLifeDays": 30, "importanceStatus": "final", "status": "active",
                      "lastDynamicsAt": int(time.time() * 1000) - 20 * DAY_MS, **(details or {})})
        self.metadata[-1]["metadataJson"] = json.dumps(value)
        return key

    def daily(self, *, mode="daily", **kwargs):
        if "memories" not in self.db.table_names():
            self.db.create_table("memories", data=self.cards)
            self.db.create_table("metadata", data=self.metadata)
        for gate in self.domain.state_dir.rglob("job-rate-limits.json"):
            gate.unlink()  # Explicit runs keep their own gate below scopes/.

        def factory(data, effective, agent_id, scope):
            return SimpleNamespace(_domain=self.domain, _table=lambda **kw: (self.db.open_table("memories"), False),
                                   config=effective, shutdown=lambda **kw: None, agent_id=agent_id,
                                   scope_binding=binding_from_scope(agent_id, scope))

        results = jobs.run_jobs(self.root, self.config, "writer", mode, runtime_factory=factory, **kwargs)["results"]
        assert all(item.get("reason") != "rate-limited" for item in results.values() if isinstance(item, dict))
        return results

    def strength(self):
        return {row["id"]: json.loads(row["metadataJson"])["memoryStrength"]
                for row in self.db.open_table("metadata").to_arrow().to_pylist()}

    def status(self):
        return {row["id"]: row["status"] for row in self.db.open_table("memories").to_arrow().to_pylist()}


def cast(job, monkeypatch, **extra):
    """One card per own chat, then one per boundary that has to hold."""
    monkeypatch.setattr(jobs, "_local_account", lambda: "uid:501")
    own = {job.add(gateway(chat=GROUP), **extra), job.add(gateway(), **extra), job.add(desktop(501), **extra),
           job.add(binding_from_scope("writer"), **extra)}
    for owner in (gateway(STRANGER, GROUP), gateway(STRANGER), gateway(agent="second"), gateway(workspace="other"),
                  gateway(chat=STRANGER), desktop(502), gateway(platform="signal"), gateway(account="*")):
        job.add(owner, **extra)
    job.add(gateway(), aclBindings=gateway(STRANGER).as_dict(), **extra)
    return own


def test_decay_reaches_every_own_chat_and_nobody_elses(tmp_path, monkeypatch):
    job = Jobs(tmp_path, **at_home(tmp_path))
    own = cast(job, monkeypatch)
    result = job.daily(mode="hourly")["dynamics"]
    assert {key for key, value in job.strength().items() if value < 1.0} == own
    assert result["changed"] == len(own)


def test_expired_cards_are_archived_in_every_own_chat_and_nobody_elses(tmp_path, monkeypatch):
    job = Jobs(tmp_path, **at_home(tmp_path))
    own = cast(job, monkeypatch, expiresAt=int(time.time() * 1000) - DAY_MS)
    result = job.daily()["gc"]
    assert {key for key, value in job.status().items() if value == "archived"} == own
    assert result["count"] == len(own)
    log = job.domain._read_jsonl(job.domain.state_dir / "destructive-operations.jsonl")
    chats = {row["id"]: row["aclBindings"]["chatId"] for row in log if row["result"] == "committed"}
    assert chats == {card["id"]: card["aclBindings"]["chatId"] for card in job.cards if card["id"] in own}


def test_expiry_never_overrides_protection_or_a_missing_projection(tmp_path):
    job = Jobs(tmp_path)
    past = int(time.time() * 1000) - DAY_MS
    kept = [job.add(gateway(), expiresAt=past, details={"neverForget": True}),
            job.add(gateway(chat=GROUP), expiresAt=past, details={"memoryClass": "core"}),
            job.add(gateway(), expiresAt=past, details={"aclBindings": gateway(STRANGER).as_dict()}),
            job.add(gateway(), expiresAt=past)]
    job.metadata.pop()  # Its protection markers are unknown.
    old, new = job.add(gateway(), expiresAt=past), job.add(gateway(chat=GROUP), expiresAt=past)
    stamp = gateway(chat=GROUP)
    job.domain._append_jsonl(job.domain.neo_dir / "contradiction-disclosure.jsonl", {
        "agentId": "writer", "scopeKey": stamp.key, "aclBindings": stamp.as_dict(),
        "newMemoryId": new, "existingMemoryId": old, "score": 0.9, "status": "requires_review"})
    assert job.daily()["gc"]["count"] == 0
    assert all(job.status()[key] == "active" for key in (*kept, old, new))


PAST = 1_000


@pytest.mark.parametrize("details", ["{broken", "{}", "[]"])
def test_unreadable_projections_keep_the_card(tmp_path, details):
    job = Jobs(tmp_path)
    key = job.add(gateway(), expiresAt=PAST)
    job.metadata[-1]["metadataJson"] = details
    job.daily()
    assert job.status()[key] == "active"


def test_a_second_projection_or_a_second_card_with_the_same_id_keeps_both(tmp_path):
    job = Jobs(tmp_path)
    twice, shared = job.add(gateway(), expiresAt=PAST), job.add(gateway(), expiresAt=PAST)
    job.metadata.append({**job.metadata[0], "metadataJson": json.dumps({
        **json.loads(job.metadata[0]["metadataJson"]), "neverForget": True})})
    other = gateway(STRANGER, GROUP)
    job.cards.append({**job.cards[1], "ownerUser": STRANGER, "chatScope": GROUP, "aclBindings": other.as_dict()})
    job.daily()
    rows = job.db.open_table("memories").to_arrow().to_pylist()
    assert {row["status"] for row in rows if row["id"] in (twice, shared)} == {"active"}


def test_a_dispute_marked_in_the_projection_keeps_the_card(tmp_path):
    job = Jobs(tmp_path)
    key = job.add(gateway(), expiresAt=PAST, details={"epistemicStatus": "disputed"})
    job.daily()
    assert job.status()[key] == "active"


@pytest.mark.parametrize("name", ["status", "plur1bus_status"])
@pytest.mark.parametrize("status", ["conflict", "pending_review", "archived"])
def test_a_status_that_blocks_the_projection_keeps_the_card(tmp_path, name, status):
    job = Jobs(tmp_path)
    key, old = job.add(gateway(), expiresAt=PAST, details={name: status}), job.add(
        gateway(), expiresAt=PAST, status="superseded", details={"status": "superseded"})
    assert job.daily()["gc"]["archived"] == [old]
    assert job.status()[key] == "active"


def test_local_cards_get_the_strict_checks_without_a_proved_profile(tmp_path):
    job = Jobs(tmp_path, _hermesProfile="beta")
    local = binding_from_scope("writer")
    damaged, old, foreign = job.add(local, expiresAt=PAST), job.add(local, expiresAt=PAST), job.add(
        gateway(), expiresAt=PAST)
    job.metadata[0]["metadataJson"] = "{broken"
    assert job.daily()["gc"]["archived"] == [old]
    assert (job.status()[damaged], job.status()[foreign]) == ("active", "active")


def test_expiry_stops_at_its_time_limit_and_continues_behind_the_last_card(tmp_path, monkeypatch):
    monkeypatch.setattr(own_expiry, "MAX_SECONDS", 0)
    job = Jobs(tmp_path)
    keys = [job.add(gateway(), expiresAt=PAST) for _ in range(3)]
    for count in range(1, 4):
        assert job.daily()["gc"]["archived"] == [keys[count - 1]]


def test_a_writer_that_is_busy_from_the_start_leaves_the_run_incomplete(tmp_path, monkeypatch):
    job = Jobs(tmp_path)
    key = job.add(gateway(), expiresAt=PAST)
    monkeypatch.setattr(own_expiry, "writer_lock", lambda *a, **kw: (_ for _ in ()).throw(
        own_expiry.WriterLockTimeout("busy")))
    assert job.daily()["gc"]["complete"] is False
    monkeypatch.undo()
    assert job.daily()["gc"]["archived"] == [key]


def test_a_busy_writer_ends_expiry_without_losing_the_position(tmp_path, monkeypatch):
    job = Jobs(tmp_path)
    keys = [job.add(gateway(), expiresAt=PAST) for _ in range(2)]
    original, calls = own_expiry.writer_lock, []

    def busy(*args, **kwargs):
        calls.append(1)
        if len(calls) == 2:
            raise own_expiry.WriterLockTimeout("busy")
        return original(*args, **kwargs)

    monkeypatch.setattr(own_expiry, "writer_lock", busy)
    first = job.daily()["gc"]
    assert (first["archived"], first["complete"]) == ([keys[0]], False)
    assert job.daily()["gc"]["archived"] == [keys[1]]


def test_a_prepared_decay_page_with_a_blocked_card_is_planned_again(tmp_path, monkeypatch):
    job = Jobs(tmp_path)
    moved, own = job.add(gateway()), job.add(gateway())
    monkeypatch.setattr(job.domain, "_dynamics_execute_batch", lambda *a: (False, "batch-write-failed"))
    assert job.daily(mode="hourly")["dynamics"]["reason"] == "batch-write-failed"
    monkeypatch.undo()
    job.db.open_table("memories").update(where=f"id = '{moved}'", values={"ownerUser": STRANGER})
    assert job.daily(mode="hourly")["dynamics"]["reason"] == "prepared-source-not-eligible"
    job.daily(mode="hourly")
    assert job.strength()[own] < 1.0 and job.strength()[moved] == 1.0


@pytest.mark.parametrize("change", ["protect", "dispute", "move", "extend", "clear"])
def test_a_card_that_changes_during_the_run_is_checked_again(tmp_path, monkeypatch, change):
    job = Jobs(tmp_path)
    first, second = job.add(gateway(), expiresAt=PAST), job.add(gateway(chat=GROUP), expiresAt=PAST)
    original = job.domain._archive_expired_card

    def archive(table, selector, row):
        original(table, selector, row)
        if change == "protect":
            value = {**json.loads(job.metadata[1]["metadataJson"]), "neverForget": True}
            job.db.open_table("metadata").update(where=f"id = '{second}'", values={"metadataJson": json.dumps(value)})
        elif change == "dispute":
            stamp = gateway(chat=GROUP)
            job.domain._append_jsonl(job.domain.neo_dir / "contradiction-disclosure.jsonl", {
                "agentId": "writer", "scopeKey": stamp.key, "aclBindings": stamp.as_dict(),
                "newMemoryId": second, "existingMemoryId": first, "status": "requires_review"})
        else:
            values = {"move": {"ownerUser": STRANGER}, "clear": {"status": ""},
                      "extend": {"expiresAt": int(time.time() * 1000) + DAY_MS}}[change]
            job.db.open_table("memories").update(where=f"id = '{second}'", values=values)

    monkeypatch.setattr(job.domain, "_archive_expired_card", archive)
    assert job.daily()["gc"]["archived"] == [first]
    assert job.status()[second] == ("" if change == "clear" else "active")
    assert not list((tmp_path / "archives").rglob(f"{second}*"))


def test_expiry_walks_past_other_cards_broken_ids_and_foreign_changes(tmp_path, monkeypatch):
    monkeypatch.setattr(own_expiry, "PAGE", 4)
    monkeypatch.setattr(own_expiry, "MAX_SECONDS", 0)  # One page per run.
    job = Jobs(tmp_path)
    foreign = [job.add(gateway(STRANGER, GROUP)) for _ in range(3)]
    for _ in range(4):
        job.add(gateway(chat=GROUP))
    expired = {job.add(gateway(), expiresAt=PAST) for _ in range(3)}
    job.cards.append({**job.cards[-1], "id": "broken"})
    for number in range(5):
        job.daily()
        # Neither foreign changes nor a manual run in between may move the position.
        job.db.open_table("memories").update(where=f"id = '{foreign[number % 3]}'", values={"status": "archived"})
        job.daily(acl_bindings=binding_from_scope("writer").as_dict())
    status = job.status()
    assert {key for key in expired if status[key] == "archived"} == expired and status["broken"] == "active"


def test_foreign_projections_and_ratings_from_other_chats_do_not_change_a_card(tmp_path):
    job = Jobs(tmp_path)
    mixed = job.add(gateway(), details={"aclBindings": gateway(STRANGER).as_dict()})
    rated, plain = job.add(gateway(chat=GROUP)), job.add(gateway(chat=GROUP))
    for _ in range(5):
        job.domain.record_feedback(rated, "incorrect", acl_bindings=gateway())
    job.daily(mode="hourly")
    strength = job.strength()
    assert strength[mixed] == 1.0
    assert strength[rated] == pytest.approx(strength[plain], abs=1e-6)
    job.domain.record_feedback(plain, "incorrect", acl_bindings=gateway(chat=GROUP))
    job.daily(mode="hourly")
    assert job.strength()[plain] < job.strength()[rated]


def test_a_manual_private_run_does_not_move_the_scheduled_decay_position(tmp_path):
    job = Jobs(tmp_path, dailyConsolidation={"dynamicsDecayMaxRows": 1})
    own = {job.add(gateway(chat=GROUP)) for _ in range(4)}
    for _ in range(4):
        job.daily(mode="hourly")
        job.daily(mode="hourly", acl_bindings=binding_from_scope("writer").as_dict())
    assert {key for key, value in job.strength().items() if value < 1.0} == own


def test_the_daily_report_does_not_spend_a_decay_page_on_unmatched_cards(tmp_path):
    """Consolidation runs decay once more. It shares the cursor, so it needs the same view."""
    job = Jobs(tmp_path, dailyConsolidation={"dynamicsDecayMaxRows": 2})
    own = {job.add(gateway(chat=GROUP)) for _ in range(4)}
    job.daily()
    assert {key for key, value in job.strength().items() if value < 1.0} == own


def test_feedback_metrics_count_own_ratings_only(tmp_path):
    job = Jobs(tmp_path)
    key = job.add(gateway(chat=GROUP))
    for owner, rating in ((gateway(chat=GROUP), "useful"), (gateway(), "useful"), (gateway(STRANGER, GROUP), "incorrect")):
        job.domain.record_feedback(key, rating, acl_bindings=owner)
    path = job.domain.workspace_dir / ".adaptive-learning" / "feedback-log.jsonl"
    job.domain._append_jsonl(path, {"feedback": "incorrect"})  # It names no agent.
    result = job.daily()["metaReflection"]
    assert (result["feedbackCount"], result["precision"]) == (2, 1.0)


def borrowed(tmp_path, monkeypatch, **extra):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER, str(tmp_path): STRANGER})
    job = root_install(tmp_path, **extra)
    job.__class__ = Jobs
    job.backend.available = lambda: False
    job.config.update({"gc": {"enabled": True}, "merging": {"enabled": False}, "skillWorkshop": {"enabled": False},
                       "semanticLens": {"enabled": False}, "personaVoice": {"enabled": False}})
    job.domain.config.update(job.config)
    return job


@pytest.mark.parametrize("own_config", [True, False])
def test_direct_chat_reviews_need_the_owners_own_config(tmp_path, monkeypatch, own_config):
    """Staged under the root config, a review would name a profile the owner's gateway refuses."""
    job = borrowed(tmp_path, monkeypatch)
    if own_config:
        job.config.update({"_hermesProfile": "alpha", "hermesHome": str(tmp_path / "profiles/alpha"),
                           "agentAliases": {"alpha": "writer"}})
        job.domain.config.update(job.config)
    for _ in range(2):
        job.add(gateway(), "The mountain guide works every Tuesday.", details={"type": "fact"})
    held = job.add(gateway(), type="person", createdAt="2026-01-01T00:00:00+00:00", details={"type": "person"})
    for card in job.cards:
        del card["visibility"]  # Captured cards have no such column.
    results = job.daily()
    assert results["consolidation"]["pendingMergeReviews"] == int(own_config)
    assert results["criticalAutoAccept"]["count"] == int(own_config)
    types = {row["id"]: row["type"] for row in job.db.open_table("memories").to_arrow().to_pylist()}
    assert types[held] == ("note" if own_config else "person")


@pytest.mark.parametrize("enabled", [True, False])
def test_the_root_config_cannot_expire_cards_of_a_profile_that_switched_it_off(tmp_path, monkeypatch, enabled):
    job = borrowed(tmp_path, monkeypatch, gc={"enabled": enabled})
    key = job.add(gateway(chat=GROUP), expiresAt=PAST)
    local = job.add(binding_from_scope("writer"), expiresAt=PAST)
    result = job.daily()["gc"]
    assert {job.status()[key], job.status()[local]} == {"archived" if enabled else "active"}
    assert enabled or result["reason"] == "disabled-in-profile"


def test_jobs_that_combine_cards_never_mix_chats(tmp_path):
    job = Jobs(tmp_path)
    for chat in (GROUP, OWNER, "-808"):
        for _ in range(2):
            job.add(gateway(chat=chat), "The mountain guide works every Tuesday.")
    results = job.daily()
    assert results["dreaming"]["selected"] == 0
    assert results["consolidation"]["mergeProposals"] == 0


@pytest.mark.parametrize("settings", [{"_hermesProfile": "beta"}, {"controls": {}}, {"agentAliases": {"alpha": "x"}}])
def test_an_unproved_owner_unlocks_no_job(tmp_path, settings):
    job = Jobs(tmp_path, **settings)
    past = int(time.time() * 1000) - DAY_MS
    foreign = {job.add(gateway()), job.add(gateway(chat=GROUP), expiresAt=past)}
    local = job.add(binding_from_scope("writer"))
    job.daily()
    assert {key for key, value in job.strength().items() if value < 1.0} == {local}
    assert {job.status()[key] for key in foreign} == {"active"}


def test_explicit_scopes_and_interactive_calls_keep_the_exact_rule(tmp_path):
    job = Jobs(tmp_path)
    key = job.add(gateway(chat=GROUP), expiresAt=int(time.time() * 1000) - DAY_MS)
    job.daily(acl_bindings=binding_from_scope("writer").as_dict())
    assert job.strength()[key] == 1.0 and job.status()[key] == "active"
    assert job.domain.run_dynamics()["changed"] == 0
    assert job.domain.run_gc(job.db.open_table("memories"))["count"] == 0
    assert job.domain._scope_selector().own is None


def test_an_own_card_selector_belongs_to_one_agent(tmp_path):
    job = Jobs(tmp_path)
    other = Jobs(tmp_path / "other").domain
    other.agent_id = "second"
    with pytest.raises(ValueError):
        other._scope_selector(acl_bindings=job.domain.own_cards_selector(lambda row: None))
