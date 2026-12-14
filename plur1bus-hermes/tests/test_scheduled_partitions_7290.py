"""Scheduled jobs use the profile's verified owner without admitting a message or sending a card."""

from datetime import datetime, timedelta, timezone
import json
from types import SimpleNamespace
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.jobs import run_jobs
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.review_store import open_reviews


def dm(user="123", *, account="", workspace="hermes", chat=None):
    return binding_from_scope("writer", {"platform": "telegram", "userId": user, "chatId": chat or user,
                                        "workspaceIdentity": workspace, "account": account})


class Job:
    def __init__(self, root, **overrides):
        self.root = root
        self.config = {
            "_hermesProfile": "alpha", "agentAliases": {"alpha": "writer"},
            "agentId": "writer", "controls": {"allowedUserIds": ["123"]},
            "criticalPush": {"enabled": False}, "merging": {"enabled": False},
            "skillWorkshop": {"enabled": False}, "gc": {"enabled": False},
            "semanticLens": {"enabled": False}, "personaVoice": {"enabled": False},
            **overrides,
        }
        self.domain = Plur1busDomain(root, "writer", self.config)
        self.cards, self.metadata, self.runtimes = [], [], []
        self.db = lancedb.connect(str(self.domain._metadata_path))

    def add(self, owner, text="The mountain guide works every Tuesday.", *, critical=False, **extra):
        key = str(UUID(int=len(self.cards) + 1))
        card = {
            "id": key, "scopeType": owner.scope_type, "scopeKey": owner.key, "ownerKey": owner.owner_key,
            "agentId": owner.agent_id, "workspaceIdentity": owner.workspace, "ownerUser": owner.user,
            "ownerPlatform": owner.platform, "chatScope": owner.chat, "aclBindings": owner.as_dict(),
            "content": text, "vector": [1.0, 0.0], "sessionId": "conversation", "status": "active",
            "type": "person" if critical else "fact", "sourceRole": "user", "epistemicStatus": "observed",
            "confirmed": False, "createdAt": (datetime.now(timezone.utc) - timedelta(hours=25)).isoformat(),
            **extra,
        }
        self.cards.append(card)
        self.metadata.append({"id": key, "agentId": card["agentId"], "scopeKey": card["scopeKey"],
                              "metadataJson": json.dumps({"scopeKey": card["scopeKey"], "type": card["type"],
                                  "aclBindings": card["aclBindings"], "text": text, "sensitivity": "banal"})})
        return key

    def run(self, *, agent="writer", mode="all", **kwargs):
        if "memories" not in self.db.table_names():
            self.db.create_table("memories", data=self.cards)
            self.db.create_table("metadata", data=self.metadata)

        def factory(data, config, agent_id, scope):
            self.runtimes.append(agent_id)
            return SimpleNamespace(_domain=self.domain, _table=lambda **kw: (self.db.open_table("memories"), False),
                config=config, shutdown=lambda **kw: None, agent_id=agent_id,
                scope_binding=binding_from_scope(agent_id, scope))

        return run_jobs(self.root, self.config, agent, mode, runtime_factory=factory, **kwargs)["results"]

    def pending(self):
        with open_reviews(self.domain) as store:
            return [set(json.loads(row["draft"])["ids"])
                    for row in store.pending(dm().key, kind="merge")] if store else []

    def types(self):
        return {row["id"]: row["type"] for row in self.domain._memory_rows()}


@pytest.mark.parametrize("agent", ["alpha", "writer"])
def test_scheduled_expiry_and_reviews_are_scoped_once_even_without_push(tmp_path, agent):
    job = Job(tmp_path)
    a, b = job.add(dm()), job.add(dm())
    old = job.add(dm(), "The old private appointment.", critical=True)
    foreign = job.add(dm("999"), critical=True)
    group = job.add(dm(chat="-707"), critical=True)
    forged = job.add(dm(), critical=True, aclBindings=dm("999").as_dict())
    other_agent = job.add(binding_from_scope("second"), critical=True)
    job.add(dm("999"))
    job.add(dm("999"))
    job.add(dm(account="another-bot"))
    job.add(binding_from_scope("writer"), "This note belongs to the local agent, outside Telegram.")
    results = job.run(agent=agent)
    assert job.runtimes == ["writer"]
    assert job.types()[old] == "note"
    assert all(job.types()[key] == "person" for key in (foreign, group, forged, other_agent))
    assert job.pending() == [{a, b}]
    assert results["criticalAutoAccept"]["count"] == 1
    assert results["consolidation"]["pendingMergeReviews"] == 1
    assert results["consolidation"]["cardsScanned"] == 5
    assert "mountain guide" not in json.dumps(results)
    assert job.run(agent=agent)["consolidation"]["reason"] == "rate-limited"
    assert job.pending() == [{a, b}]


def test_profile_home_proof_handles_legacy_and_stamped_bot_origins_separately(tmp_path, monkeypatch):
    profile = tmp_path / "profiles/alpha"
    monkeypatch.setattr("plur1bus_hermes.credentials.profile_secret",
                        lambda key, home: "123" if key == "TELEGRAM_HOME_CHANNEL" and str(home) == str(profile) else "")
    job = Job(tmp_path, controls={}, hermesHome=str(profile))
    a, b = job.add(dm()), job.add(dm())
    c, d = job.add(dm(account="bot-a")), job.add(dm(account="bot-a"))
    job.add(dm("321"))
    job.add(dm("321"))
    results = job.run(mode="daily")
    assert results["consolidation"]["pendingMergeReviews"] == 2
    assert {frozenset(ids) for ids in job.pending()} == {frozenset((a, b)), frozenset((c, d))}


@pytest.mark.parametrize("settings", [
    {"controls": {}}, {"controls": {"allowedUserIds": ["123", "456"]}},
    {"controls": {"allowedChatIds": ["123"]}}, {"controls": {"allowedUserIds": "123"}},
    {"security": {"allowedUserIds": ["456"]}}, {"security": {"allowedChatIds": ["123"]}},
    {"agentAliases": {"alpha": "another"}}, {"_hermesProfile": "beta"},
])
def test_no_owner_inference_from_saved_rows(tmp_path, settings):
    job = Job(tmp_path, **settings)
    a = job.add(dm(), critical=True)
    job.add(dm())
    job.add(dm())
    job.run()
    assert job.types()[a] == "person"
    assert not job.pending()


def test_explicit_scope_is_never_expanded_to_configured_dm(tmp_path):
    job = Job(tmp_path)
    old = job.add(dm(), critical=True)
    job.add(dm())
    job.add(dm())
    job.run(acl_bindings=binding_from_scope("writer").as_dict())
    assert job.types()[old] == "person"
    assert not job.pending()


def test_scheduled_legacy_bot_proposal_is_visible_only_to_its_verified_owner(tmp_path):
    from plur1bus_controls.request_context import RequestIdentity
    from plur1bus_hermes.owner_review import delivery_cards

    job = Job(tmp_path, scopeType="agent-private")
    job.add(dm())
    job.add(dm())
    job.run(mode="daily")

    def deliver(user):
        identity = RequestIdentity("telegram", user, user, "dm", "alpha", True, account="bot-one",
                                   workspace_id="hermes")
        runtime = SimpleNamespace(_domain=job.domain, agent_id="writer", config=job.config,
                                  scope_binding=dm(user, account="bot-one"))
        return delivery_cards(runtime, identity)

    assert not deliver("999")
    cards = deliver("123")
    assert len(cards) == 1 and "mountain guide" in cards[0]["text"]
    assert not deliver("123")


def test_nightly_staging_does_not_merge_across_workspace_or_bot_partitions(tmp_path):
    job = Job(tmp_path)
    for binding in (dm(), dm(account="bot-one"), dm(account="bot-two"), dm(workspace=""),
                    dm(workspace="other"), binding_from_scope("writer")):
        job.add(binding)
    results = job.run(mode="daily")
    assert results["consolidation"]["pendingMergeReviews"] == 0
    assert not job.pending()
