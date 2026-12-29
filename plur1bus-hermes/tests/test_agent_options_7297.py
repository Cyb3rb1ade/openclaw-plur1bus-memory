"""Only agent preference maps fold case. Homes, secrets, author IDs and ACLs remain exact."""
import json
from dataclasses import replace

import pytest

from plur1bus_hermes import experience, settings_admin, feature_models, knowledge_budget
from plur1bus_hermes.provider import Plur1busMemoryProvider
from plur1bus_hermes.review_sources import reviewer
from test_morning_review_7297 import Workspace, DISCORD
from test_operator_7297 import profile, fields


def inherited():
    return {"experience": {"agents": {"Writer": "accurate"}},
            "schicht15": {"agents": {"WrItEr": {"knowledgeMaxTokens": 7800,
                            "knowledgeFallbackModels": ["beta"]}}},
            "llmRouter": {"agentModels": {"WRITER": {"schicht15": "alpha"}},
                          "modelRoutes": {key: {"model": key, "provider": "omlx"}
                                          for key in ("alpha", "beta")}}}


def test_folded_readers_agree_with_the_settings_projection(tmp_path):
    cfg = inherited()
    state = fields(profile(tmp_path, cfg))
    assert state["experience.level"]["value"] == "accurate"
    assert experience.selection(cfg, "wRiter") == ("accurate", "agent")
    assert experience.selection({"experience": {"agents": {"Default": "aware"}}}, "main") == ("aware", "default")
    assert state["schicht15.knowledgeMaxTokens"]["value"] == 7800
    assert knowledge_budget.resolve_knowledge_fallbacks(cfg["schicht15"], "writer") == ["beta"]
    assert feature_models.knowledge_primary_model(cfg, "writer") == "alpha"
    assert feature_models.resolve_feature_route(cfg, {}, "writer", "knowledge-update")["model"] == "alpha"
    assert state["model.schicht15"]["value"] == "alpha"


def test_edits_reuse_the_existing_policy_keys_only_in_the_owning_hermes_profile(tmp_path):
    root = tmp_path / "plugins/plur1bus/config.json"
    root.parent.mkdir(parents=True)
    config = {**inherited(), "profileSettings": {"Alpha": {"experience": {"level": "alive"}}}}
    root.write_text(json.dumps(config))
    pv = object.__new__(Plur1busMemoryProvider)
    pv._hermes_home = tmp_path
    pv._supplied_config = {}
    v = profile(tmp_path, pv._runtime_config("alpha"))
    for key, new_value in (("experience.level", "active"), ("schicht15.knowledgeMaxTokens", 8000),
                           ("model.schicht15", "beta")):
        settings_admin.save_setting(v, key, new_value, settings_admin.context_revision(v))
        v.config = pv._runtime_config("alpha")
        assert fields(v)[key]["value"] == new_value
    payload = json.loads(root.read_text())
    assert payload["profileSettings"]["Alpha"] == config["profileSettings"]["Alpha"]
    rows = payload["profileSettings"]["alpha"]
    assert rows["experience"]["agents"] == {"Writer": "active"}
    assert rows["schicht15"]["agents"] == {"WrItEr": {"knowledgeMaxTokens": 8000}}
    assert rows["llmRouter"]["agentModels"] == {"WRITER": {"schicht15": "beta"}}
    assert payload["llmRouter"] == config["llmRouter"]


def test_ambiguous_agent_preferences_do_not_accept_a_new_write(tmp_path):
    config = inherited()
    config["llmRouter"]["agentModels"]["writer"] = {"schicht15": "beta"}
    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps(config))
    v = profile(tmp_path, config)
    with pytest.raises(ValueError):
        settings_admin.save_setting(v, "model.schicht15", "alpha", settings_admin.context_revision(v))
    assert json.loads(path.read_text()) == config


def test_unique_owner_spelling_works_but_duplicate_or_other_profile_cannot_authorize(tmp_path):
    ws = Workspace(tmp_path)
    try:
        ws.restart(DISCORD)
        mapping = ws.runtime.config["recall"]["contextWeighting"]["owners"]
        mapping["Writer"] = mapping.pop("writer")
        assert reviewer(ws.runtime, DISCORD, verified_inbound=True)
        with pytest.raises(ValueError):
            reviewer(ws.runtime, replace(DISCORD, profile="Pilot"), verified_inbound=True)
        mapping["writer"] = ["discord:123"]
        with pytest.raises(ValueError):
            reviewer(ws.runtime, DISCORD, verified_inbound=True)
    finally:
        ws.runtime.shutdown()
