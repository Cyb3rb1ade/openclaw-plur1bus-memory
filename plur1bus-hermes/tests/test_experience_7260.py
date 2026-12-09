"""Experience choices are scoped, reversible, and never override explicit opt-outs."""
import json

from plur1bus_hermes.experience import ExperienceGate, permitted, selection


def test_precedence_and_false_ceiling():
    config = {"experience": {"level": "aware", "agents": {"default": "accurate", "beta": "alive"}},
              "personaVoice": {"enabled": False}}
    assert selection(config, "beta") == ("alive", "agent")
    assert selection(config, "zeta") == ("accurate", "default")
    assert selection({"experience": {"level": "active"}}, "beta") == ("active", "global")
    assert not permitted(config, "beta", "personaVoice", True)
    assert not permitted(config, "zeta", "criticalPush", True)
    assert not permitted({}, "zeta", "criticalPush", False)
    assert not permitted(config, "beta", "reranker", False, promote=False)


def test_live_reload_follows_own_profile_and_can_clear_a_choice(tmp_path, monkeypatch):
    clock = [3]
    monkeypatch.setattr("plur1bus_hermes.experience.time.monotonic", lambda: clock[0])
    home = tmp_path / "profiles" / "beta"
    path = home / "plugins" / "plur1bus" / "config.json"
    path.parent.mkdir(parents=True)
    gate = ExperienceGate({"hermesHome": str(home), "_hermesProfile": "beta"}, "beta")
    assert gate.level() == ""
    path.write_text(json.dumps({"profileSettings": {"beta": {"experience": {"agents": {"beta": "aware"}}},
                                                   "alpha": {"experience": {"level": "alive"}}}}))
    clock[0] += 1
    assert gate.level() == "aware"
    assert not gate.allows_model("memory-encoding")
    assert gate.allows_model("reminder-extraction")
    path.write_text('{ "profileSettings": {} }')
    clock[0] += 1
    assert gate.level() == ""
    assert gate.allows_model("memory-encoding")


def test_settings_save_only_writes_the_owning_agent_experience_row(tmp_path):
    from types import SimpleNamespace
    from plur1bus_hermes.namespaces import binding_from_scope
    from plur1bus_hermes.retrieval_admin import context_revision
    from plur1bus_hermes.settings_admin import save_setting

    config_path = tmp_path / "plugins" / "plur1bus" / "config.json"
    config_path.parent.mkdir(parents=True)
    original = {"captureChunkingMode": "beides",
                "profileSettings": {"coder": {"captureChunkingMode": "geteilt"}}}
    config_path.write_text(json.dumps(original))
    view = SimpleNamespace(hermes_home=tmp_path, profile="mtplx", agent_id="mtplx",
                           data_dir=tmp_path / "data", scope_binding=binding_from_scope("mtplx"),
                           config=original, _writer_route=SimpleNamespace(path=tmp_path / "data" / "mtplx"))
    result = save_setting(view, "experience.level", "active", context_revision(view))
    assert result["restartRequired"] is False
    saved = json.loads(config_path.read_text())
    assert saved["profileSettings"]["mtplx"] == {"experience": {"agents": {"mtplx": "active"}}}
    assert saved["profileSettings"]["coder"] == original["profileSettings"]["coder"]
    assert saved["captureChunkingMode"] == "beides"
