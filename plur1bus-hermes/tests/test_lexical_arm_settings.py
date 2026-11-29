import json
from types import SimpleNamespace

import pytest

from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.settings_admin import public_settings, save_setting


def test_lexical_mode_is_opt_in_and_saved_to_the_selected_profile(tmp_path):
    view = SimpleNamespace(
        hermes_home=tmp_path, profile="alpha", agent_id="alpha",
        data_dir=tmp_path / "data", config={}, scope_binding=binding_from_scope("alpha"),
        _writer_route=SimpleNamespace(path=tmp_path / "db"),
    )
    for language in ("en", "de"):
        settings = public_settings(view, language=language)
        mode = next(item for item in settings["settings"] if item["id"] == "recall.lexicalArm.mode")
        assert mode["value"] == "off"
        assert mode["choices"] == ["off", "shadow", "on"]
        assert set(mode["choiceLabels"]) == {"off", "shadow", "on"}
        assert len(mode["description"]) > 30

    with pytest.raises(ValueError, match="unsupported setting"):
        save_setting(view, "recall.lexicalArm.mode", "auto", settings["revision"])
    result = save_setting(view, "recall.lexicalArm.mode", "shadow", settings["revision"])
    assert result["saved"] and result["restartRequired"]
    path = tmp_path / "plugins/plur1bus/config.json"
    assert json.loads(path.read_text()) == {
        "profileSettings": {"alpha": {"recall": {"lexicalArm": {"mode": "shadow"}}}},
    }
