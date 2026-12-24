"""The unbound hourly run refines the agent's own gateway cards and nobody else's."""

import json
import sys
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes import encoding_job, jobs
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.namespaces import binding_from_scope

OWNER, STRANGER, GROUP = "123", "999", "-707"


def gateway(user=OWNER, chat=None, *, agent="writer", account="", workspace="hermes", platform="telegram"):
    return binding_from_scope(agent, {"platform": platform, "userId": user, "chatId": chat or user,
                                      "workspaceIdentity": workspace, "account": account})


class Backend:
    def __init__(self):
        self.prompts, self.hook = [], None

    def available(self):
        return True

    def complete_json(self, _purpose, _system, prompt):
        self.prompts.append(prompt)
        if self.hook:
            self.hook(prompt)
        return {"importance": 0.8, "dominant": "neutral"}


class Hourly:
    """One profile, one store and the real scheduled entry point."""

    def __init__(self, root, **overrides):
        self.root = root
        self.config = {
            "_hermesProfile": "alpha", "agentAliases": {"alpha": "writer"}, "agentId": "writer",
            "controls": {"allowedUserIds": [OWNER]}, "criticalPush": {"enabled": False}, **overrides,
        }
        self.domain = Plur1busDomain(root, "writer", self.config)
        self.backend = Backend()
        self.domain.set_llm_backend(self.backend)
        self.db = lancedb.connect(str(self.domain._metadata_path))
        self.cards, self.metadata = [], []

    def add(self, owner, text=None, *, number=None, embedded=None, **extra):
        key = str(UUID(int=number or len(self.cards) + 1))
        text = text or f"Card {len(self.cards) + 1} about the mountain guide."
        self.cards.append({
            "id": key, "scopeType": owner.scope_type, "scopeKey": owner.key, "ownerKey": owner.owner_key,
            "agentId": owner.agent_id, "workspaceIdentity": owner.workspace, "ownerUser": owner.user,
            "ownerPlatform": owner.platform, "chatScope": owner.chat, "aclBindings": owner.as_dict(),
            "content": text, "vector": [1.0, 0.0], "status": "active", "type": "fact", "sourceRole": "user",
            "epistemicStatus": "observed", "confirmed": False,
            "visibility": {"scope": "agent_private", "ownerUserId": owner.user},
            "createdAt": (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat(), **extra,
        })
        card = self.cards[-1]
        self.metadata.append({"id": key, "agentId": card["agentId"], "scopeKey": card["scopeKey"],
                              "metadataJson": json.dumps({
                                  "scopeKey": card["scopeKey"], "aclBindings": embedded or card["aclBindings"],
                                  "text": text, "importance": 0.5, "importanceStatus": "pending"})})
        return key

    def run(self, *, agent="writer", config=None, **kwargs):
        if "memories" not in self.db.table_names():
            self.db.create_table("memories", data=self.cards)
            self.db.create_table("metadata", data=self.metadata)
        # The hourly gate is not under test. Every call stands for the next hour.
        (self.domain.state_dir / "job-rate-limits.json").unlink(missing_ok=True)

        def factory(data, effective, agent_id, scope):
            return SimpleNamespace(_domain=self.domain, _table=lambda **kw: (self.db.open_table("memories"), False),
                                   config=effective, shutdown=lambda **kw: None, agent_id=agent_id)

        return jobs.run_jobs(self.root, config or self.config, agent, "hourly",
                             runtime_factory=factory, **kwargs)["results"]["encoding"]

    def refined(self):
        rows = self.db.open_table("metadata").to_arrow().to_pylist()
        return {row["id"] for row in rows if json.loads(row["metadataJson"])["importanceStatus"] == "final"}


@pytest.mark.parametrize("agent", ["alpha", "writer"])
def test_own_gateway_cards_from_group_and_direct_chat_are_refined(tmp_path, agent):
    job = Hourly(tmp_path)
    own = {job.add(gateway(chat=GROUP)), job.add(gateway()), job.add(gateway(chat="-808", account="bot-a")),
           job.add(gateway(workspace="")), job.add(binding_from_scope("writer"))}
    result = job.run(agent=agent)
    assert job.refined() == own
    assert (result["refined"], result["conflicts"], result["notOwned"]) == (5, 0, 0)
    assert result["ownerVerified"] is True and result["pendingInScope"] == 0


def test_foreign_cards_stay_untouched_and_never_reach_the_model(tmp_path):
    job = Hourly(tmp_path)
    own = job.add(gateway(chat=GROUP), "Own card.")
    job.add(gateway(agent="second"), "Secret of another agent.")
    job.add(gateway(workspace="other"), "Secret of another workspace.")
    job.add(gateway(STRANGER, GROUP), "Secret of another person in the group.")
    job.add(gateway(STRANGER), "Secret of another direct chat.")
    job.add(gateway("", GROUP), "Secret of an unknown speaker.")
    job.add(gateway(platform="signal"), "Secret of another platform.")
    job.add(gateway(account="*"), "Secret with a wildcard bot.")
    job.add(gateway(chat=STRANGER), "Secret filed under a foreign direct chat.")
    job.add(gateway(chat="*"), "Secret with a wildcard chat.")
    job.add(binding_from_scope("writer"), "Secret local card with foreign metadata.",
            embedded=gateway(STRANGER).as_dict())
    job.add(gateway(), "Secret with a forged binding.", aclBindings=gateway(STRANGER).as_dict())
    job.add(gateway(), "Secret with a forged column.", ownerUser=STRANGER)
    job.add(gateway(), "Secret with a foreign visibility stamp.",
            visibility={"scope": "agent_private", "ownerUserId": STRANGER})
    job.add(gateway(), "Secret with foreign metadata.", embedded=gateway(STRANGER).as_dict())
    result = job.run()
    assert job.refined() == {own}
    assert len(job.backend.prompts) == 1 and "Secret" not in "".join(job.backend.prompts)
    assert result["refined"] == 1 and result["notOwned"] + result["conflicts"] == 13
    assert result["pendingInScope"] == 13


@pytest.mark.parametrize("settings", [
    {"_hermesProfile": "beta"}, {"agentAliases": {"alpha": "another"}}, {"controls": {}},
    {"controls": {"allowedUserIds": [OWNER, STRANGER]}}, {"security": {"allowedUserIds": [STRANGER]}},
])
def test_another_profile_or_an_unproved_owner_unlocks_nothing(tmp_path, settings):
    job = Hourly(tmp_path, **settings)
    job.add(gateway(chat=GROUP))
    job.add(gateway())
    local = job.add(binding_from_scope("writer"))
    result = job.run()
    assert job.refined() == {local}
    assert result["ownerVerified"] is False and result["notOwned"] == 2


def at_home(root, **settings):
    """A job that can look at every profile of its Hermes home."""
    return {"hermesHome": str(root / "home/profiles/alpha"), "dataDir": str(root), **settings}


def desktop(uid, *, workspace="hermes", chat="window-1", platform="desktop"):
    return gateway(f"uid:{uid}", chat, workspace=workspace, platform=platform)


@pytest.mark.parametrize("settings", [{}, {"controls": {}}])
def test_desktop_cards_of_the_same_system_account_are_refined(tmp_path, monkeypatch, settings):
    """The host stamps ``uid:N`` only after the kernel confirmed the peer runs as its own account."""
    monkeypatch.setattr(jobs, "_local_account", lambda: "uid:501")
    job = Hourly(tmp_path, **at_home(tmp_path, **settings))
    own = {job.add(desktop(501)), job.add(desktop(501, chat="window-2"))}
    job.add(desktop(502), "Secret of another system account.")
    job.add(desktop(501, workspace="other"), "Secret of another workspace.")
    job.add(binding_from_scope("writer", {"platform": "desktop", "userId": "uid:501", "workspaceIdentity": "hermes"}),
            "Secret without a chat.")
    job.add(gateway("501", "window-1", platform="desktop"), "Secret with an unproved label.")
    job.add(desktop(501, platform="telegram"), "Secret on another platform.")
    job.add(gateway(STRANGER, GROUP), "Secret of another person.")
    result = job.run()
    assert job.refined() == own and "Secret" not in "".join(job.backend.prompts)
    assert result["ownerVerified"] is (not settings)


def test_desktop_cards_stay_closed_when_no_home_can_be_searched(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "_local_account", lambda: "uid:501")
    job = Hourly(tmp_path)
    job.add(desktop(501))
    job.run()
    assert not job.refined()


@pytest.mark.parametrize("settings", [{"_hermesProfile": "beta"}, {"agentAliases": {"alpha": "another"}}])
def test_desktop_cards_of_another_profile_stay_closed(tmp_path, monkeypatch, settings):
    monkeypatch.setattr(jobs, "_local_account", lambda: "uid:501")
    job = Hourly(tmp_path, **at_home(tmp_path, **settings))
    job.add(desktop(501))
    job.run()
    assert not job.refined()


def test_desktop_cards_stay_closed_without_system_accounts(tmp_path, monkeypatch):
    monkeypatch.setattr(jobs, "os", SimpleNamespace(**{key: getattr(jobs.os, key) for key in dir(jobs.os)
                                                      if key != "getuid"}))
    assert jobs._local_account() is None
    job = Hourly(tmp_path, **at_home(tmp_path))
    job.add(desktop(501))
    job.run()
    assert not job.refined()


def test_rejected_rows_cannot_block_a_valid_card_behind_them(tmp_path):
    job = Hourly(tmp_path)
    for number in range(1, 151):
        job.add(gateway(STRANGER, GROUP), number=number)
    own = job.add(gateway(chat=GROUP), number=999)
    for _ in range(3):
        job.run()
    assert job.refined() == {own}
    assert len(job.backend.prompts) == 1


def test_rejected_local_rows_cannot_block_an_explicit_scope_either(tmp_path):
    """The queue fix does not depend on the owner proof."""
    job = Hourly(tmp_path)
    for number in range(1, 151):
        job.add(binding_from_scope("writer"), number=number, epistemicStatus="disputed")
    own = job.add(binding_from_scope("writer"), number=999)
    for _ in range(3):
        job.run(acl_bindings=binding_from_scope("writer").as_dict())
    assert job.refined() == {own}


def test_bounded_scan_resumes_and_wraps_around(tmp_path, monkeypatch):
    monkeypatch.setattr(encoding_job, "SCAN_PAGE", 10)
    monkeypatch.setattr(encoding_job, "MAX_SCAN_PAGES", 2)
    job = Hourly(tmp_path)
    for number in range(1, 46):
        job.add(gateway(STRANGER, GROUP), number=number)
    own = job.add(gateway(), number=999)
    assert job.run()["scanned"] == 20 and not job.refined()
    assert job.run()["scanned"] == 20 and not job.refined()
    job.run()
    assert job.refined() == {own}
    # A card that arrives behind the finished position is found on the next lap.
    late = str(UUID(int=0))
    job.db.open_table("memories").add([{**job.cards[-1], "id": late}])
    job.db.open_table("metadata").add([{**job.metadata[-1], "id": late}])
    job.run()
    assert late in job.refined()


def test_a_slow_scan_still_reaches_one_card_per_run(tmp_path, monkeypatch):
    job = Hourly(tmp_path)
    keys = {job.add(gateway(chat=GROUP)) for _ in range(3)}
    clock = iter(range(0, 10_000_000, 60))
    monkeypatch.setattr(encoding_job, "time", SimpleNamespace(
        time=encoding_job.time.time, monotonic=lambda: next(clock)))
    assert job.run()["deadlineHit"] is True and len(job.refined()) == 1
    job.run()
    job.run()
    assert job.refined() == keys


def test_unattempted_cards_are_not_skipped_when_the_model_route_fails(tmp_path):
    job = Hourly(tmp_path)
    keys = [job.add(gateway(chat=GROUP)) for _ in range(6)]

    def fail(_prompt):
        raise RuntimeError("route down")

    job.backend.hook = fail
    result = job.run()
    assert result["reason"] == "route-failed" and len(job.backend.prompts) == 3
    job.backend.hook = None
    result = job.run()
    assert len(job.refined()) == 3 and result["deferred"] == 3
    assert job.refined() < set(keys)


def test_permanent_failures_beyond_the_retry_list_do_not_starve_the_rest(tmp_path, monkeypatch):
    monkeypatch.setattr(encoding_job, "MAX_FAILED_ROWS", 4)
    job = Hourly(tmp_path)
    for _ in range(10):
        job.add(gateway(chat=GROUP), "Always failing.")
    own = job.add(gateway(chat=GROUP), "Fine.")

    def fail(prompt):
        if "Always failing" in prompt:
            raise RuntimeError("route down")

    job.backend.hook = fail
    for _ in range(5):
        job.run()
    assert job.refined() == {own}


def test_a_card_that_loses_every_write_race_does_not_starve_the_rest(tmp_path, monkeypatch):
    job = Hourly(tmp_path)
    busy, own = job.add(gateway(), "Busy card."), job.add(gateway(), "Quiet card.")
    clock = iter(range(0, 10_000_000, 60))
    monkeypatch.setattr(encoding_job, "time", SimpleNamespace(
        time=encoding_job.time.time, monotonic=lambda: next(clock)))
    edits = iter(range(1_000))

    def race(prompt):
        if "Busy" in prompt:
            table = job.db.open_table("metadata")
            value = json.loads(table.search().where(f"id = '{busy}'").limit(1).to_list()[0]["metadataJson"])
            table.update(where=f"id = '{busy}'", values={"metadataJson": json.dumps({**value, "n": next(edits)})})

    job.backend.hook = race
    for _ in range(3):
        job.run()
    assert own in job.refined()


@pytest.mark.parametrize("broken", ["", "not-a-uuid", None])
def test_broken_identifiers_do_not_hold_the_position(tmp_path, monkeypatch, broken):
    monkeypatch.setattr(encoding_job, "SCAN_PAGE", 2)
    job = Hourly(tmp_path)
    own = job.add(gateway())
    job.metadata += [{**job.metadata[0], "id": broken} for _ in range(6)]
    for _ in range(2):
        job.run()
    assert job.refined() == {own}


def test_duplicate_canonical_cards_are_never_sent(tmp_path):
    job = Hourly(tmp_path)
    job.add(gateway(), "Doubled card.")
    own = job.add(gateway(), "Single card.")
    # Every copy lies in front of the valid card, so a short read would lose it.
    job.cards[1:1] = [dict(job.cards[0]) for _ in range(9)]
    job.run()
    assert job.refined() == {own} and len(job.backend.prompts) == 1


def test_a_redirected_conflict_journal_stops_the_run(tmp_path):
    job = Hourly(tmp_path)
    job.add(gateway())
    outside = tmp_path / "outside.jsonl"
    outside.write_text("")
    job.domain.neo_dir.mkdir(parents=True, exist_ok=True)
    (job.domain.neo_dir / "contradiction-disclosure.jsonl").symlink_to(outside)
    with pytest.raises(ValueError):
        job.run()
    assert not job.backend.prompts


def test_each_model_call_sees_one_card_and_only_its_metadata_changes(tmp_path):
    job = Hourly(tmp_path)
    texts = {job.add(gateway(chat=chat), f"Topic {i} stays here."): f"Topic {i} stays here."
             for i, chat in enumerate((GROUP, "-808", OWNER))}
    job.run()
    assert len(job.backend.prompts) == 3
    for prompt in job.backend.prompts:
        assert sum(text in prompt for text in texts.values()) == 1
    before = {card["id"]: card for card in job.cards}
    for card in job.db.open_table("memories").to_arrow().to_pylist():
        assert {key: card[key] for key in before[card["id"]]} == before[card["id"]]
    for row in job.db.open_table("metadata").to_arrow().to_pylist():
        value = json.loads(row["metadataJson"])
        assert value["aclBindings"] == before[row["id"]]["aclBindings"] and value["text"] == texts[row["id"]]


def test_a_dispute_recorded_in_another_chat_still_protects_the_card(tmp_path):
    job = Hourly(tmp_path)
    old, new, free = job.add(gateway()), job.add(gateway(chat=GROUP)), job.add(gateway(chat="-808"))
    stamp = gateway(chat=GROUP)
    job.domain._append_jsonl(job.domain.neo_dir / "contradiction-disclosure.jsonl", {
        "agentId": "writer", "scopeKey": stamp.key, "aclBindings": stamp.as_dict(),
        "newMemoryId": new, "existingMemoryId": old, "score": 0.9, "status": "requires_review"})
    result = job.run()
    assert job.refined() == {free}
    assert result["conflicts"] == 2


def test_a_card_that_changes_hands_while_waiting_is_never_sent(tmp_path):
    job = Hourly(tmp_path)
    first, second = job.add(gateway(), "First card."), job.add(gateway(), "Second card.")

    def move(prompt):
        waiting = second if "First" in prompt else first
        job.db.open_table("memories").update(where=f"id = '{waiting}'", values={"ownerUser": STRANGER})

    job.backend.hook = move
    result = job.run()
    assert len(job.backend.prompts) == 1 and len(job.refined()) == 1
    assert (result["refined"], result["conflicts"] + result["notOwned"]) == (1, 1)


def test_metadata_that_changes_hands_while_waiting_is_never_sent(tmp_path):
    job = Hourly(tmp_path)
    keys = [job.add(gateway(), "First card."), job.add(gateway(), "Second card.")]

    def move(prompt):
        waiting = keys[1] if "First" in prompt else keys[0]
        row = next(item for item in job.metadata if item["id"] == waiting)
        value = {**json.loads(row["metadataJson"]), "aclBindings": gateway(STRANGER).as_dict()}
        job.db.open_table("metadata").update(where=f"id = '{waiting}'", values={"metadataJson": json.dumps(value)})

    job.backend.hook = move
    job.run()
    assert len(job.backend.prompts) == 1 and len(job.refined()) == 1


def test_a_second_metadata_row_for_the_same_card_blocks_it(tmp_path):
    job = Hourly(tmp_path)
    job.add(gateway())
    value = {**json.loads(job.metadata[0]["metadataJson"]), "aclBindings": gateway(STRANGER).as_dict()}
    job.metadata.append({**job.metadata[0], "metadataJson": json.dumps(value)})
    assert job.run()["refined"] == 0
    assert not job.backend.prompts


def test_progress_survives_a_storage_error(tmp_path, monkeypatch):
    job = Hourly(tmp_path)
    for _ in range(2):
        job.add(gateway())
    original = encoding_job.update_cas
    monkeypatch.setattr(encoding_job, "update_cas", lambda *a: (_ for _ in ()).throw(OSError("disk")))
    with pytest.raises(OSError):
        job.run()
    monkeypatch.setattr(encoding_job, "update_cas", original)
    first = job.backend.prompts[0]
    job.run()
    assert len(job.refined()) == 1 and first not in job.backend.prompts[1:]


def test_a_lone_surrogate_from_the_model_is_stored_safely(tmp_path):
    job = Hourly(tmp_path)
    own = job.add(gateway())
    job.backend.complete_json = lambda *a: {"importance": 0.95, "dominant": "neutral", "reason": "bad \ud83c text"}
    job.run()
    assert job.refined() == {own}


def test_an_owner_change_during_inference_is_not_written(tmp_path):
    job = Hourly(tmp_path)
    job.add(gateway(chat=GROUP))

    def move(_prompt):
        job.db.open_table("memories").update(where="status = 'active'", values={"ownerUser": STRANGER})

    job.backend.hook = move
    result = job.run()
    assert not job.refined()
    assert (result["refined"], result["conflicts"]) == (0, 1)


def test_explicit_scopes_and_interactive_checks_keep_the_exact_rule(tmp_path):
    job = Hourly(tmp_path)
    job.add(gateway(chat=GROUP))
    job.add(gateway())
    result = job.run(acl_bindings=binding_from_scope("writer").as_dict())
    assert not job.refined() and not job.backend.prompts
    assert "ownerVerified" not in result
    rows = job.db.open_table("memories").to_arrow().to_pylist()
    domain = job.domain
    assert domain._automation_rows(rows, domain._scope_selector()) == []
    group = domain._scope_selector(acl_bindings=gateway(chat=GROUP))
    assert [row["chatScope"] for row in domain._automation_rows(rows, group)] == [GROUP]


def test_lazy_host_modules_next_to_an_editable_agent_package_are_importable(tmp_path, monkeypatch):
    (tmp_path / "agent").mkdir()
    (tmp_path / "agent/__init__.py").write_text("")
    (tmp_path / "hermes_constants.py").write_text("")
    monkeypatch.setattr(sys, "path", list(sys.path))
    monkeypatch.setitem(sys.modules, "agent", SimpleNamespace(__path__=[str(tmp_path / "agent")]))
    first = sys.path[0]
    jobs._expose_host_modules()
    jobs._expose_host_modules()
    assert sys.path.count(str(tmp_path)) == 1 and sys.path[0] == first and sys.path[-1] == str(tmp_path)


@pytest.mark.parametrize("missing", ["current_secret_scope_home", "build_profile_secret_scope", "get_secret"])
def test_an_incomplete_host_service_does_not_count_as_profile_scoped(monkeypatch, missing):
    from plur1bus_hermes import credentials
    names = {name: (lambda *a: None) for name in (
        "UnscopedSecretError", "build_profile_secret_scope", "current_secret_scope_home",
        "get_secret", "reset_secret_scope", "set_secret_scope")}
    service = SimpleNamespace(**names)
    monkeypatch.setitem(sys.modules, "agent", SimpleNamespace(__path__=[], secret_scope=service))
    monkeypatch.setitem(sys.modules, "agent.secret_scope", service)
    monkeypatch.setitem(sys.modules, "hermes_constants", SimpleNamespace(get_routing_process_hermes_home=str))
    assert credentials.host_scopes_profiles() is True
    delattr(service, missing)
    assert credentials.host_scopes_profiles() is False


def root_install(tmp_path, *, profiles=("alpha",), aliases=None, data_dir=None, root_aliases=None,
                 root_store=None, **extra):
    """Match the cutover: one root config for all jobs, the alias only in the profile's own config."""
    aliases = aliases or {"alpha": "writer"}
    data = tmp_path / "store"
    for name in profiles:
        path = tmp_path / "profiles" / name / "plugins/plur1bus/config.json"
        path.parent.mkdir(parents=True)
        own = {name: aliases[name]} if name in aliases else {}
        path.write_text(json.dumps({"dataDir": str(data_dir or data), "agentAliases": own, **extra}))
    data.mkdir()
    return Hourly(data, _hermesProfile="default", hermesHome=str(tmp_path), controls={},
                  agentAliases=root_aliases or {}, dataDir=str(root_store or data))


def home_channel(monkeypatch, owners):
    monkeypatch.setattr("plur1bus_hermes.credentials.host_scopes_profiles", lambda: True)
    monkeypatch.setattr("plur1bus_hermes.credentials.profile_secret",
                        lambda key, home: owners.get(str(home), "") if key == "TELEGRAM_HOME_CHANNEL" else "")


@pytest.mark.parametrize("root_aliases", [{}, {"alpha": "writer"}])
def test_root_config_uses_the_home_channel_of_the_agents_own_profile(tmp_path, monkeypatch, root_aliases):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER, str(tmp_path): STRANGER})
    job = root_install(tmp_path, root_aliases=root_aliases)
    own = job.add(gateway(chat=GROUP))
    job.add(gateway(STRANGER, GROUP))
    assert job.run()["ownerVerified"] is True
    assert job.refined() == {own}


def test_the_workspace_comes_from_the_same_profile_as_the_owner(tmp_path, monkeypatch):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER})
    job = root_install(tmp_path, workspaceId="profile-space")
    job.domain.config["workspaceId"] = "root-space"
    own = job.add(gateway(workspace="profile-space"))
    job.add(gateway(workspace="root-space"))
    job.run()
    assert job.refined() == {own}


def test_a_shared_gateway_may_use_a_relative_store_and_ignores_backups(tmp_path, monkeypatch):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER})
    job = root_install(tmp_path, profiles=("alpha", "alpha.backup"), aliases={"alpha": "writer", "alpha.backup": "writer"},
                       data_dir="store")
    own = job.add(gateway(chat=GROUP))
    job.run()
    assert job.refined() == {own}


def test_the_profile_must_write_to_the_same_namespace(tmp_path, monkeypatch):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER})
    job = root_install(tmp_path, namespaces={"activeWriteNamespace": "new", "activeRecallNamespaces": ["new"]})
    job.add(gateway())
    assert job.run()["ownerVerified"] is False and not job.refined()


def test_the_profiles_own_experience_level_is_respected(tmp_path, monkeypatch):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER})
    job = root_install(tmp_path, experience={"level": "aware"})
    job.add(gateway())
    assert job.run() == {"skipped": True, "reason": "experience-level"}


def test_a_process_wide_home_channel_proves_no_profile(tmp_path, monkeypatch):
    home_channel(monkeypatch, {str(tmp_path / "profiles/alpha"): OWNER})
    monkeypatch.setattr("plur1bus_hermes.credentials.host_scopes_profiles", lambda: False)
    job = root_install(tmp_path)
    job.add(gateway())
    assert job.run()["ownerVerified"] is False and not job.refined()


@pytest.mark.parametrize("second,own", [({}, True), ({"beta": "writer"}, False)])
def test_a_store_shared_by_two_profiles_closes_the_desktop_proof(tmp_path, monkeypatch, second, own):
    """Both profiles run under one account, so the account cannot tell whose card it is."""
    monkeypatch.setattr(jobs, "_local_account", lambda: "uid:501")
    aliases = {"alpha": "writer", **second}
    root = root_install(tmp_path, profiles=("alpha", "beta"), aliases=aliases)
    home = tmp_path / "profiles/alpha"
    job = root
    job.config = {**root.config, "_hermesProfile": "alpha", "hermesHome": str(home), "agentAliases": {"alpha": "writer"},
                  "controls": {"allowedUserIds": [OWNER]}}
    laptop, chat = job.add(desktop(501)), job.add(gateway())
    job.run()
    assert job.refined() == ({laptop, chat} if own else {chat})


@pytest.mark.parametrize("layout", [
    {"root_aliases": {"default": "writer"}},
    {"profiles": ("alpha", "beta"), "aliases": {"alpha": "writer", "beta": "writer"}},
    {"aliases": {"alpha": "another"}}, {"profiles": ()}, {"data_dir": "/another/store"},
])
def test_root_config_never_guesses_between_profiles_or_stores(tmp_path, monkeypatch, layout):
    home_channel(monkeypatch, {str(tmp_path / f"profiles/{name}"): OWNER for name in ("alpha", "beta")})
    job = root_install(tmp_path, **layout)
    job.add(gateway(chat=GROUP))
    assert job.run()["ownerVerified"] is False
    assert not job.refined()
