import json
from types import SimpleNamespace

import pytest

from plur1bus_hermes.chunking import _bundle_short, capture_options
from plur1bus_hermes.encoding import refine_patch
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.settings_admin import public_settings, save_setting, validate_change


def test_flashbulb_threshold_and_refine_remain_live():
    below = refine_patch({}, {"importance": .79, "intensity": .79}, 123, flashbulb=True)
    assert below["importanceStatus"] == "final"
    assert "lastDynamicsAt" not in below
    exact = refine_patch({}, {"importance": .8, "intensity": .8}, 123, flashbulb=True)
    assert exact["memoryClass"] == "flashbulb" and exact["lastDynamicsAt"] == 123
    assert exact["halfLifeDays"] == 3650
    assert "memoryClass" not in refine_patch({"importance": .97}, {"importance": .9, "intensity": 1}, 123, flashbulb=True)


@pytest.mark.parametrize('identifier,value', [
    ('emotion.t3.enabled', True), ('recall.queryRefinement.enabled', False),
    ('metaCognition.enabled', True), ('contradictionDisclosure.enabled', False),
    ('dailyConsolidation.decayMode', 'rows'),
])
def test_config_cards_save_supported_native_controls(tmp_path, identifier, value):
    view = SimpleNamespace(hermes_home=tmp_path, profile='Coder', agent_id='main',
        data_dir=tmp_path / 'data', config={}, scope_binding=binding_from_scope('main'),
        _writer_route=SimpleNamespace(path=tmp_path / 'db'))
    public = public_settings(view)
    item = next(item for item in public['settings'] if item['id'] == identifier)
    assert item['label'] and item['group'] and value in item['choices']
    assert len(item['description']) > 30
    assert all(entry['description'] and entry['label'] for entry in public['settings'])
    save_setting(view, identifier, value, public['revision'])
    saved = json.loads((tmp_path / 'plugins/plur1bus/config.json').read_text())
    assert set(saved) == {'profileSettings'}
    node = saved['profileSettings']['Coder']
    for key in identifier.split('.'):
        node = node[key]
    assert node == value
    with pytest.raises(ValueError):
        validate_change(view, identifier, 'invalid')


def test_short_answers_follow_previous_sentence_but_old_retries_do_not_drift():
    parts = ["An adequately long question?", "Nein.", "A different long question?"]
    assert _bundle_short(parts, 2) == [parts[0] + "\nNein.", parts[2]]
    assert _bundle_short(parts, 1) == [parts[0], "Nein.\n" + parts[2]]
    assert capture_options({})["version"] == 2


def test_reviewed_settings_are_scoped_backed_up_and_not_reported_active(tmp_path):
    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    original = {"llm": {"model": "local", "apiKey": "not-for-browser"}, "unrelated": 42}
    path.write_text(json.dumps(original))
    view = SimpleNamespace(hermes_home=tmp_path, profile="default", agent_id="default",
        data_dir=tmp_path / "data", config=original, scope_binding=binding_from_scope("default"),
        _writer_route=SimpleNamespace(path=tmp_path / "data/lancedb/default"))
    public = public_settings(view)
    assert "not-for-browser" not in json.dumps(public)
    assert public["activation"] == "unknown"
    for identifier, value in [("security.allowedUsers", []), ("autoCapture", "true"),
                              ("model.*", "unknown/model"), ("capture.mode", "arbitrary")]:
        with pytest.raises(ValueError):
            validate_change(view, identifier, value)
    result = save_setting(view, "capture.mode", "geteilt", public["revision"])
    assert result["saved"] and result["restartRequired"]
    saved = json.loads(path.read_text())
    scoped = saved["profileSettings"]["default"]
    assert scoped["captureChunking"] is True and scoped["captureChunkingMode"] == "geteilt"
    assert "captureChunking" not in saved
    assert saved["unrelated"] == 42
    assert json.loads(next(path.parent.glob("config.before-settings-*.json")).read_text()) == original
    with pytest.raises(ValueError):
        save_setting(view, "autoCapture", False, public["revision"])


def test_temperament_options_use_saved_preset_only_for_the_selected_profile(tmp_path):
    from plur1bus_hermes.domain import Plur1busDomain
    from plur1bus_hermes.provider import Plur1busMemoryProvider
    from plur1bus_hermes.retrieval_admin import config_path

    root = tmp_path / "plugins/plur1bus/config.json"
    root.parent.mkdir(parents=True)
    (tmp_path / "profiles/beta").mkdir(parents=True)
    original = {"emotion": {"t3": {"enabled": True}}}
    root.write_text(json.dumps(original))
    provider = Plur1busMemoryProvider.__new__(Plur1busMemoryProvider)
    provider._hermes_home = tmp_path
    provider._supplied_config = {}
    view = SimpleNamespace(hermes_home=tmp_path, profile="beta", agent_id="beta",
        data_dir=tmp_path / "data", config=provider._runtime_config("beta"), scope_binding=binding_from_scope("beta"),
        _writer_route=SimpleNamespace(path=tmp_path / "data/lancedb/beta"))

    def setting():
        return next(option for option in public_settings(view, language="de")["settings"]
                    if option["id"] == "emotion.temperament")

    control = setting()
    assert control["value"] == "" and control["choiceLabels"]["cool"] == "Kühl"
    with pytest.raises(ValueError):
        validate_change(view, "emotion.temperament", "__proto__")
    save_setting(view, "emotion.temperament", "cool", public_settings(view)["revision"])
    view.config = provider._runtime_config("beta")
    assert setting()["value"] == "cool"
    assert view.config["emotion"] == {"t3": {"enabled": True}, "temperament": "cool"}
    assert Plur1busDomain(view.data_dir, "beta", view.config).mood_state()["preset"] == "cool"
    assert provider._runtime_config("default")["emotion"] == original["emotion"]
    assert json.loads(root.read_text()) == original
    save_setting(view, "emotion.temperament", "", public_settings(view)["revision"])
    view.config = provider._runtime_config("beta")
    assert setting()["value"] == ""
    assert Plur1busDomain(view.data_dir, "beta", view.config).mood_state()["preset"] == "balanced"
    assert json.loads(config_path(view).read_text())["profileSettings"]["beta"]["emotion"]["temperament"] == ""


def test_default_parity_uses_effective_profile_config_without_writing(tmp_path):
    from plur1bus_hermes.provider import Plur1busMemoryProvider

    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    original = json.dumps({"gc": {"batchSize": 17}, "profileSettings": {
        "coder": {"gc": {"enabled": False}, "semanticLens": False, "captureChunking": False},
        "quiet": {"setupProfile": "safe", "personaVoice": {"enabled": True}},
    }})
    path.write_text(original)
    provider = Plur1busMemoryProvider.__new__(Plur1busMemoryProvider)
    provider._hermes_home = tmp_path
    provider._supplied_config = {}

    def settings(profile):
        view = SimpleNamespace(hermes_home=tmp_path, profile=profile, agent_id=profile,
            data_dir=tmp_path / "data", config=provider._runtime_config(profile),
            scope_binding=binding_from_scope(profile),
            _writer_route=SimpleNamespace(path=tmp_path / "db" / profile))
        return {entry["id"]: entry["value"] for entry in public_settings(view)["settings"]}

    default = settings("default")
    aligned = {"merging.enabled", "gc.enabled", "schicht15.enabled", "skillWorkshop.enabled",
               "semanticLens.enabled", "personaVoice.enabled", "conversationReactivationRecall.enabled",
               "dreamEcho.enabled"}
    assert all(default[key] is True for key in aligned)
    assert default["capture.mode"] == "beides"
    assert default["obsidianBridge.autoApplyLowRisk"] is False
    coder = settings("coder")
    assert coder["gc.enabled"] is False and coder["semanticLens.enabled"] is False
    assert coder["capture.mode"] == "ganz"
    quiet = settings("quiet")
    assert quiet["personaVoice.enabled"] is True
    assert all(quiet[key] is False for key in aligned - {"personaVoice.enabled"})
    assert path.read_text() == original


@pytest.mark.parametrize("profile", ["default", "coder"])
def test_reviewed_settings_do_not_leak_across_profiles(tmp_path, profile):
    from plur1bus_hermes.provider import Plur1busMemoryProvider
    from plur1bus_hermes.retrieval_admin import config_path

    root = tmp_path / "plugins/plur1bus/config.json"
    root.parent.mkdir(parents=True)
    if profile != "default":
        (tmp_path / "profiles" / profile).mkdir(parents=True)
    original = {"autoCapture": True, "gc": {"enabled": False, "batchSize": 17},
                "llmRouter": {"modelRoutes": {"private": {"model": "x", "baseUrl": "https://example.invalid/v1", "apiKey": "secret"}}}}
    root.write_text(json.dumps(original))
    provider = Plur1busMemoryProvider.__new__(Plur1busMemoryProvider)
    provider._hermes_home = tmp_path
    provider._supplied_config = {}
    view = SimpleNamespace(hermes_home=tmp_path, profile=profile, agent_id=profile,
        data_dir=tmp_path / "data", config=provider._runtime_config(profile),
        scope_binding=binding_from_scope(profile),
        _writer_route=SimpleNamespace(path=tmp_path / "data/lancedb" / profile))
    for identifier in ("autoCapture", "gc.enabled"):
        save_setting(view, identifier, identifier == "gc.enabled", public_settings(view)["revision"])
        view.config = provider._runtime_config(profile)
    assert view.config["autoCapture"] is False
    assert view.config["gc"] == {"enabled": True, "batchSize": 17}
    assert view.config["llmRouter"] == original["llmRouter"]
    for other in {"default", "coder", "another"} - {profile}:
        config = provider._runtime_config(other)
        assert config["autoCapture"] is True
        assert config["gc"] == original["gc"]
    assert json.loads(root.read_text())["autoCapture"] is True
    assert profile in json.loads(config_path(view).read_text())["profileSettings"]
    save_setting(view, "model.*", "private", public_settings(view)["revision"])
    root_config = json.loads(root.read_text())
    root_config["gc"]["batchSize"] = 23
    root_config["llmRouter"]["modelRoutes"]["private"]["apiKey"] = "rotated"
    root.write_text(json.dumps(root_config))
    refreshed = provider._runtime_config(profile)
    assert refreshed["gc"] == {"enabled": True, "batchSize": 23}
    assert refreshed["llmRouter"]["modelRoutes"]["private"]["apiKey"] == "rotated"
    assert refreshed["llmRouter"]["agentModels"][profile]["*"] == "private"
    from plur1bus_hermes.jobs import _bind_profile_home
    scheduled = _bind_profile_home(json.loads(config_path(view).read_text()), config_path(view))
    assert scheduled["autoCapture"] is False
    assert scheduled["gc"] == refreshed["gc"]
    assert scheduled["llmRouter"] == refreshed["llmRouter"]
    provider._supplied_config = {"autoCapture": True}
    assert provider._runtime_config(profile)["autoCapture"] is True
