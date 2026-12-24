"""Scheduled jobs that treat every card on its own reach the owner's chats and nobody else's."""

import json
import time
from types import SimpleNamespace
from uuid import UUID

import pytest

from plur1bus_hermes import jobs
from plur1bus_hermes.dynamics import DAY_MS
from plur1bus_hermes.namespaces import binding_from_scope
from test_scheduled_encoding_7295 import GROUP, OWNER, STRANGER, Hourly, desktop, gateway, home_channel, root_install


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
        (self.domain.state_dir / "job-rate-limits.json").unlink(missing_ok=True)

        def factory(data, effective, agent_id, scope):
            return SimpleNamespace(_domain=self.domain, _table=lambda **kw: (self.db.open_table("memories"), False),
                                   config=effective, shutdown=lambda **kw: None, agent_id=agent_id,
                                   scope_binding=binding_from_scope(agent_id, scope))

        return jobs.run_jobs(self.root, self.config, "writer", mode, runtime_factory=factory, **kwargs)["results"]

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
    job = Jobs(tmp_path)
    own = cast(job, monkeypatch)
    result = job.daily(mode="hourly")["dynamics"]
    assert {key for key, value in job.strength().items() if value < 1.0} == own
    assert result["changed"] == len(own)


def test_expired_cards_are_archived_in_every_own_chat_and_nobody_elses(tmp_path, monkeypatch):
    job = Jobs(tmp_path)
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


def test_cards_that_do_not_expire_cannot_hide_an_expired_one(tmp_path):
    job = Jobs(tmp_path, maintenance={"gcPageSize": 5})
    for _ in range(12):
        job.add(gateway(chat=GROUP))
    expired = [job.add(gateway(), expiresAt=int(time.time() * 1000) - DAY_MS) for _ in range(7)]
    for _ in range(5):
        job.daily()
    assert {key for key, value in job.status().items() if value == "archived"} == set(expired)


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


def test_the_root_config_stages_no_review_that_the_owners_gateway_would_refuse(tmp_path, monkeypatch):
    job = borrowed(tmp_path, monkeypatch)
    for _ in range(2):
        job.add(gateway(), "The mountain guide works every Tuesday.")
    held = job.add(gateway(), type="person", createdAt="2026-01-01T00:00:00+00:00")
    results = job.daily()
    assert results["consolidation"]["pendingMergeReviews"] == 0
    assert results["criticalAutoAccept"]["count"] == 0
    types = {row["id"]: row["type"] for row in job.db.open_table("memories").to_arrow().to_pylist()}
    assert types[held] == "person"


@pytest.mark.parametrize("enabled", [True, False])
def test_the_root_config_cannot_expire_cards_of_a_profile_that_switched_it_off(tmp_path, monkeypatch, enabled):
    job = borrowed(tmp_path, monkeypatch, gc={"enabled": enabled})
    key = job.add(gateway(chat=GROUP), expiresAt=int(time.time() * 1000) - DAY_MS)
    job.daily()
    assert (job.status()[key] == "archived") is enabled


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
