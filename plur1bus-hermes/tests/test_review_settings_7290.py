"""Profile, delivery and approval boundaries of the 7.29.0 Hermes settings."""
import json
from types import SimpleNamespace

import pytest

from plur1bus_hermes import settings_admin as admin
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.provider import Plur1busMemoryProvider


@pytest.fixture
def profile(tmp_path):
    def build(config=None, name="alpha"):
        return SimpleNamespace(hermes_home=tmp_path, profile=name, agent_id="writer",
            data_dir=tmp_path / "data", config=config or {}, scope_binding=binding_from_scope("writer"),
            _writer_route=SimpleNamespace(path=tmp_path / "db"))
    return build


def fields(view, language="en"):
    settings = admin.public_settings(view, language=language)
    return {item["id"]: item for item in settings["settings"]}


@pytest.mark.parametrize("language,group,expiry,owner", [
    ("en", "Private approvals", "24 hours", "owner"),
    ("de", "Private Freigaben", "24 Stunden", "Besitzer"),
])
def test_review_delivery_is_separate_from_critical_and_security(profile, language, group, expiry, owner):
    config = {"criticalPush": {"enabled": False}, "experience": {"level": "aware"},
              "security": {"requireModelDestructiveConfirmation": True,
                           "allowedUserIds": ["do-not-disclose-ids"]},
              "telegram": {"token": "do-not-disclose-bot-token"}}
    view = profile(config)
    items = fields(view, language)
    data = admin.public_settings(view, language=language)
    assert "do-not-disclose" not in json.dumps(data)
    assert not any(name.startswith("security.") for name in items)
    assert not items["criticalPush.enabled"]["value"]
    assert expiry in items["criticalPush.enabled"]["description"]
    for identifier in ("review.mergePush", "review.modelButtons"):
        field = items[identifier]
        assert field["value"] is True and field["choices"] == [True, False]
        assert field["group"] == group and field["label"] != identifier
        assert field["editor"] == "switch"
        assert field.get("effectiveValue", True) is True
    readiness = data["groupHelp"][group]
    for word in ("Telegram", "Discord", "Slack", expiry, "PLUR1BUS Controls", owner):
        assert word in readiness
    assert "/plur1bus curation merges list" in items["review.mergePush"]["description"]
    for word in ("memory_forget", "knowledge_update", "/plur1bus review-op"):
        assert word in items["review.modelButtons"]["description"]


@pytest.mark.parametrize("key,other", [("modelButtons", "mergePush"), ("mergePush", "modelButtons")])
@pytest.mark.parametrize("name", ["default", "alpha"])
def test_delivery_choice_roundtrips_in_one_profile_only(profile, tmp_path, key, other, name):
    root = tmp_path / "plugins" / "plur1bus" / "config.json"
    root.parent.mkdir(parents=True)
    (tmp_path / "profiles" / "alpha").mkdir(parents=True)
    security = {"requireModelDestructiveConfirmation": True, "allowModelDestructiveMemoryOps": False}
    original = {"security": security, "criticalPush": {"enabled": False}, "review": {other: False}}
    root.write_text(json.dumps(original))
    provider = object.__new__(Plur1busMemoryProvider)
    provider._hermes_home = tmp_path
    provider._supplied_config = {}
    view = profile(provider._runtime_config(name), name)
    other_name = "default" if name == "alpha" else "alpha"
    identifier = f"review.{key}"
    for requested in (False, True):
        revision = admin.context_revision(view)
        saved = admin.save_setting(view, identifier, requested, revision)
        assert saved["saved"] and saved["restartRequired"]
        with pytest.raises(ValueError, match="configuration changed"):
            admin.save_setting(view, identifier, not requested, revision)
        view.config = provider._runtime_config(name)
        own = fields(view)
        assert own[identifier]["value"] is requested
        assert own[f"review.{other}"]["value"] is False
        assert view.config["security"] == security
        assert view.config["criticalPush"] == original["criticalPush"]
        foreign = provider._runtime_config(other_name)
        assert foreign["review"] == original["review"]
        backup = json.loads(admin.config_path(view).read_text())
        assert backup["profileSettings"][name] == {"review": {key: requested}}
        assert "security" not in backup["profileSettings"][name]
        assert json.loads(root.read_text())["security"] == security


@pytest.mark.parametrize("setting", ["security.allowModelDestructiveMemoryOps",
    "security.requireModelDestructiveConfirmation", "review", "review.autoAccept",
    "review.modelButtons.enabled", "review.mergePush.other", "review.__proto__", "review.owner"])
def test_only_delivery_controls_are_writable(profile, setting):
    view = profile()
    with pytest.raises(ValueError, match="unsupported setting"):
        admin.save_setting(view, setting, True, admin.context_revision(view))
    assert not admin.config_path(view).exists()


@pytest.mark.parametrize("value", [0, 1, None, [], {}, "true", "false"])
def test_delivery_switches_require_boolean_input(profile, value):
    for field in ("review.mergePush", "review.modelButtons"):
        with pytest.raises(ValueError, match="unsupported setting"):
            admin.validate_change(profile(), field, value)


@pytest.mark.parametrize("malformed", [None, 1, [], "true", "false"])
def test_malformed_review_preferences_never_imply_delivery(profile, malformed):
    for field, other in (("mergePush", "modelButtons"), ("modelButtons", "mergePush")):
        configured = fields(profile({"review": {field: malformed}}))
        assert configured[f"review.{field}"]["value"] is False
        assert configured[f"review.{other}"]["value"] is True
        assert fields(profile({"review": malformed}))[f"review.{field}"]["value"] is False


@pytest.mark.parametrize("language,blocked", [("en", "blocked"), ("de", "gesperrt")])
def test_blocked_model_requests_do_not_appear_ready(profile, language, blocked):
    view = profile({"security": {"allowModelDestructiveMemoryOps": False}})
    items = fields(view, language)
    assert blocked in items["review.modelButtons"]["description"].lower()
    assert items["review.modelButtons"]["value"] is True
    assert blocked not in items["review.mergePush"]["description"].lower()


def test_private_lens_uses_accurate_without_obsidian(profile):
    for level in ("aware", "accurate", "active", "alive"):
        view = profile({"experience": {"level": level}, "obsidianBridge": {"enabled": False}})
        lens = fields(view)["semanticLens.enabled"]
        assert "Obsidian" in lens["description"]
        assert lens["effectiveValue"] is (level != "aware")
    assert not fields(profile({"recall": {"semanticLens": {"enabled": False}}}))["semanticLens.enabled"]["value"]
    assert fields(profile({"semanticLens": {"enabled": True},
                           "recall": {"semanticLens": {"enabled": False}}}))["semanticLens.enabled"]["value"]
