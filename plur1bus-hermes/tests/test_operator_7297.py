"""Native UI edits must reach exactly the reviewed Hermes profile."""
from types import SimpleNamespace
import json
import pytest

from plur1bus_hermes import settings_admin as admin
from plur1bus_hermes.decision import _options
from plur1bus_hermes.namespaces import binding_from_scope
from plur1bus_hermes.provider import Plur1busMemoryProvider


def profile(root, cfg=None):
    return SimpleNamespace(hermes_home=root, profile="alpha", agent_id="writer", data_dir=root / "data",
                           config=cfg or {}, scope_binding=binding_from_scope("writer"),
                           _writer_route=SimpleNamespace(path=root / "db"))


def fields(view, lang="en"):
    return {s["id"]: s for s in admin.public_settings(view, language=lang)["settings"]}


@pytest.mark.parametrize("language", ["de", "en"])
def test_operator_settings_default_and_translations(tmp_path, language):
    v = profile(tmp_path)
    items = fields(v, language)
    expected = {
        "merging.policy": "exact", "review.morningButtons": True, "reminders.autoExtract": True,
        "obsidianBridge.noteImportExclude": "", "obsidianBridge.noteImportExcludeReplaceDefaults": False,
        "obsidianBridge.staleBundleMaxAgeDays": 7, "obsidianBridge.morningReview.enabled": False,
        "obsidianBridge.eveningReview.enabled": False, "obsidianBridge.morningReview.hour": 9,
        "obsidianBridge.eveningReview.hour": 18, "obsidianBridge.morningReview.timezone": "Europe/Berlin",
        "maintenance.compaction.enabled": False, "maintenance.compaction.keepDays": 7,
        "maintenance.compaction.minVersions": 500, "maintenance.compaction.minFragments": 100,
    }
    for key, value in expected.items():
        row = items[key]
        assert row["value"] == value and type(row["value"]) is type(value)
        assert row["label"] != key and row["description"] and row["group"]
    assert items["merging.policy"]["choices"] == ["exact", "semantic"]
    assert "semantic" in items["merging.policy"]["choiceLabels"]
    assert "manuell" in items["review.morningButtons"]["description"].lower() if language == "de" else (
        "manually" in items["review.morningButtons"]["description"].lower())
    assert items["obsidianBridge.noteImportExclude"]["editor"] == "lines"
    assert items["obsidianBridge.autoApplyLowRisk"]["value"] is False
    assert "merging.autoApply" not in items
    assert "custom" not in items["decisionModel.provider"]["choices"]
    assert fields(profile(tmp_path, {"setupProfile": "safe"}))["reminders.autoExtract"]["value"] is False


def test_profile_roundtrip_excludes_foreign_config_and_replays(tmp_path):
    root = tmp_path / "plugins/plur1bus/config.json"
    root.parent.mkdir(parents=True)
    original = {"merging": {"autoApply": False, "enabled": True}, "review": {"morningButtons": False},
                "obsidianBridge": {"morningReview": {"cron": "0 7 * * *"}, "watch": False},
                "profileSettings": {"other": {"merging": {"policy": "semantic"}}}}
    root.write_text(json.dumps(original))
    (tmp_path / "profiles/alpha").mkdir(parents=True)
    provider = object.__new__(Plur1busMemoryProvider)
    provider._hermes_home = tmp_path
    provider._supplied_config = {}
    v = profile(tmp_path, provider._runtime_config("alpha"))
    assert fields(v)["obsidianBridge.morningReview.hour"]["value"] == 7
    assert not fields(v)["review.morningButtons"]["value"]
    for key, value in [("merging.policy", "semantic"), ("review.morningButtons", True),
                       ("obsidianBridge.noteImportExclude", "Records/**\nPrivat/*.md"),
                       ("obsidianBridge.morningReview.hour", 8), ("obsidianBridge.morningReview.timezone", "UTC"),
                       ("obsidianBridge.eveningReview.enabled", True), ("maintenance.compaction.keepDays", 15)]:
        revision = admin.context_revision(v)
        admin.save_setting(v, key, value, revision)
        with pytest.raises(ValueError, match="configuration changed"):
            admin.save_setting(v, key, value, revision)
        v.config = provider._runtime_config("alpha")
        assert fields(v)[key]["value"] == value
    assert v.config["obsidianBridge"]["noteImportExclude"] == ["Records/**", "Privat/*.md"]
    assert v.config["merging"]["autoApply"] is False
    assert json.loads(root.read_text()) == original
    assert not fields(profile(tmp_path, provider._runtime_config("default")))["review.morningButtons"]["value"]


@pytest.mark.parametrize("key, value", [
    ("merging.policy", "unknown"), ("review.morningButtons", 1), ("reminders.autoExtract", "true"),
    ("obsidianBridge.noteImportExclude", "../private"), ("obsidianBridge.noteImportExclude", "/Users/name"),
    ("obsidianBridge.noteImportExclude", "a\x00b"), ("obsidianBridge.noteImportExclude", "a\n" * 101),
    ("obsidianBridge.noteImportExclude", ["a"]), ("obsidianBridge.noteImportExclude", "a" * 257),
    ("obsidianBridge.noteImportExcludeReplaceDefaults", None), ("obsidianBridge.staleBundleMaxAgeDays", False),
    ("obsidianBridge.morningReview.hour", 24), ("obsidianBridge.morningReview.timezone", "Not/Real"),
    ("maintenance.compaction.minFragments", 1), ("maintenance.compaction.keepDays", 0),
    ("decisionModel.provider", "custom")
])
def test_no_write_on_invalid_values(tmp_path, key, value):
    v = profile(tmp_path)
    with pytest.raises(ValueError):
        admin.save_setting(v, key, value, admin.context_revision(v))
    assert not admin.config_path(v).exists()


def test_custom_decision_selection_honors_legacy_route_without_disclosing_it(tmp_path):
    legacy = {"baseUrl": "http://127.0.0.1:8181", "apiKeyEnv": "LEGACY_PRIVATE", "model": "choice"}
    v = profile(tmp_path, {"reminders": {"jev": legacy}})
    options = fields(v)
    assert "custom" in options["decisionModel.provider"]["choices"]
    assert "LEGACY_PRIVATE" not in str(options) and "8181" not in str(options)
    with pytest.raises(ValueError, match="custom"):
        admin.validate_change(v, "decisionModel.provider", "auto")
    admin.save_setting(v, "decisionModel.provider", "custom", admin.context_revision(v))
    saved = json.loads(admin.config_path(v).read_text())["profileSettings"]["alpha"]
    assert saved == {"decisionModel": {"provider": "custom"}}
    assert _options({**v.config, **saved}, "reminder")[:2] == ("custom", legacy)
    v.config["decisionModel"] = {"custom": {"baseUrl": "http://127.0.0.1:9999"}}
    admin.validate_change(v, "decisionModel.provider", "auto")
    assert _options({**v.config, "decisionModel": {**v.config["decisionModel"], "provider": "custom"}},
                    "reminder")[1]["baseUrl"].endswith("9999")


def test_invalid_or_complex_schedule_is_not_represented_as_standard(tmp_path):
    v = profile(tmp_path, {"obsidianBridge": {"morningReview": {"cron": "30 9 * * 1-5"}}})
    assert "obsidianBridge.morningReview.hour" not in fields(v)
    with pytest.raises(ValueError):
        admin.validate_change(v, "obsidianBridge.morningReview.hour", 10)


def test_vault_diagnostics_report_five_fixed_views_without_paths_or_writes(tmp_path, capsys):
    from plur1bus_hermes.operator_cli import main
    from plur1bus_hermes.operator_status import read_operator_status
    v = profile(tmp_path)
    counts = read_operator_status(v)["obsidian"]
    assert counts == {"ready": 0, "legacyReady": 0, "missing": 5, "conflicts": 0, "unreadable": 0}
    assert not list(tmp_path.iterdir())
    assert main(["--hermes-home", str(tmp_path), "--agent", "writer", "obsidian", "doctor"]) == 0
    response = json.loads(capsys.readouterr().out)
    assert response["dryRun"] and response["views"] == counts
    assert not list(tmp_path.iterdir())


def test_doctor_blocks_nonprivate_and_foreign_scopes_before_inspection(tmp_path, monkeypatch):
    from plur1bus_hermes.operator_status import read_operator_status
    from plur1bus_hermes import obsidian_maintenance
    monkeypatch.setattr(obsidian_maintenance, "inspect_obsidian_control_room", lambda *a, **kw: pytest.fail("must not inspect"))
    v = profile(tmp_path)
    for scope in (binding_from_scope("writer", {"scopeType": "chat", "platform": "telegram", "chat": "one"}),
                  binding_from_scope("other")):
        v.scope_binding = scope
        assert "obsidian" not in read_operator_status(v)
    assert not list(tmp_path.iterdir())


def test_inherited_alive_vault_switches_are_truthful_for_an_existing_agent_vault(tmp_path):
    view = profile(tmp_path, {"experience": {"level": "alive"}, "obsidianBridge": {"enabled": True}})
    workspace = view.data_dir / "profiles" / view.agent_id / "workspace"
    workspace.mkdir(parents=True)
    bridge = view.config["obsidianBridge"]
    bridge["workspaces"] = [{"agentId": view.agent_id, "path": str(workspace)}]
    def options():
        return {row["id"]: row for row in admin.public_settings(view)["settings"]}
    settings = options()
    for feature in ("morningReview", "eveningReview", "graphLinks.semanticDiscovery"):
        key = "obsidianBridge." + feature + ".enabled"
        row = settings[key]
        assert row["value"] is True and row["effectiveValue"] is True
        assert row["inherited"] is True
        assert str(tmp_path) not in json.dumps(row)
        admin.validate_change(view, key, False)
    bridge["morningReview"] = {"enabled": False}
    assert options()["obsidianBridge.morningReview.enabled"]["value"] is False
    bridge["eveningReview"] = {"enabled": True}
    view.config["experience"]["level"] = "aware"
    paused = options()["obsidianBridge.eveningReview.enabled"]
    assert paused["value"] is True and paused["effectiveValue"] is False
    assert "graphLinks" not in bridge


def test_review_clock_and_delivery_match_private_scheduler(tmp_path, monkeypatch):
    from datetime import datetime
    from plur1bus_hermes import morning_review as jobs
    bridge = {"enabled": True, "morningReview": {"enabled": True}, "eveningReview": {"enabled": True}}
    v = profile(tmp_path, {"timezone": "America/New_York", "obsidianBridge": bridge})
    monkeypatch.setattr(jobs.review_store, "now_ms", lambda: int(datetime.fromisoformat(
        "2026-12-01T14:00+00:00").timestamp() * 1000))
    items = fields(v, "de")
    assert jobs._due(v, "morningReview") == "2026-12-01"
    for name in ("morningReview", "eveningReview"):
        prefix = "obsidianBridge." + name
        assert items[prefix + ".timezone"]["value"] == "America/New_York"
        row = items[prefix + ".delivery"]
        assert jobs._announce(v, name) and row["value"] == "announce"
        assert set(row["choiceLabels"]) == {"announce", "silent"}
    assert "Morgenprüfung" in items["obsidianBridge.autoApplyLowRisk"]["description"]
    bridge["morningReview"].update(delivery="silent", timezone="Europe/Paris")
    assert jobs._due(v, "morningReview") is None
    assert fields(v)["obsidianBridge.eveningReview.timezone"]["value"] == "Europe/Paris"
    assert fields(v)["obsidianBridge.eveningReview.delivery"]["value"] == "silent"
    assert not jobs._announce(v, "eveningReview")
    bridge["eveningReview"].update(delivery="announce", timezone="UTC")
    assert jobs._announce(v, "eveningReview")
    assert fields(v)["obsidianBridge.eveningReview.timezone"]["value"] == "UTC"
    assert fields(v)["obsidianBridge.eveningReview.delivery"]["value"] == "announce"
    for key, bad in [("delivery", "all"), ("timezone", "../etc")]:
        with pytest.raises(ValueError):
            admin.validate_change(v, "obsidianBridge.eveningReview." + key, bad)


def test_inherited_review_preparation_does_not_advertise_delivery(tmp_path):
    v = profile(tmp_path, {"experience": {"level": "alive"}, "obsidianBridge": {"enabled": True}})
    workspace = v.data_dir / "profiles" / v.agent_id / "workspace"
    workspace.mkdir(parents=True)
    v.config["obsidianBridge"]["workspaces"] = [{"agentId": v.agent_id, "path": str(workspace)}]
    items = fields(v)
    for period in ("morning", "evening"):
        assert items[f"obsidianBridge.{period}Review.delivery"]["value"] == "silent"
