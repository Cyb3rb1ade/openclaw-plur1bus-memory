"""Alive enables preparation for a configured private Hermes workspace only."""
from types import SimpleNamespace

import pytest

from plur1bus_hermes import morning_store, obsidian_sources
from plur1bus_hermes.namespaces import binding_from_scope


@pytest.fixture
def runtime(tmp_path):
    workspace = tmp_path / "profiles/eva/workspace"
    workspace.mkdir(parents=True)
    return SimpleNamespace(agent_id="eva", _domain=SimpleNamespace(workspace_dir=workspace),
                           scope_binding=binding_from_scope("eva"),
                           config={"experience": {"level": "alive"}, "obsidianBridge": {
                               "enabled": True, "workspaces": [{"agentId": "eva", "path": str(workspace)}]}})


def links(runtime):
    return obsidian_sources.vault_options(runtime.config, runtime.agent_id, runtime._domain.workspace_dir,
                                         "semanticDiscovery")


@pytest.mark.parametrize("field", ["path", "workspace", "workspaceDir", "workspacePath", "dir", "vaultPath"])
def test_alive_configured_native_workspace_promotes_private_preparation_only(runtime, field):
    root = runtime._domain.workspace_dir
    bridge = runtime.config["obsidianBridge"]
    if field == "vaultPath":
        bridge.clear()
        bridge.update(enabled=True, vaultPath=str(root))
    else:
        bridge["workspaces"] = [{"agentId": "eva", field: str(root)}]
    for name in ("morningReview", "eveningReview"):
        settings = morning_store.options(runtime, name)
        assert settings["enabled"] and settings["delivery"] == "silent"
    assert links(runtime)["enabled"]
    assert list(root.iterdir()) == []
    assert not any(key in bridge for key in ("morningReview", "eveningReview", "graphLinks", "allowWrite"))


@pytest.mark.parametrize("level,agents,expected", [
    ("alive", {"eva": "accurate"}, False), ("accurate", {"eva": "alive"}, True),
    ("alive", {"default": "active"}, False), ("active", {}, False), ("alive", {}, True),
])
def test_agent_and_default_overrides_cover_reviews_and_graph_export(runtime, level, agents, expected):
    runtime.config["experience"] = {"level": level, "agents": agents}
    assert bool(morning_store.options(runtime)) == expected
    assert bool(links(runtime)) == expected


@pytest.mark.parametrize("bad", ["disabled", "absent", "foreign", "relative", "elsewhere", "ambiguous", "empty"])
def test_no_implicit_destination_and_no_fallback_to_a_different_workspace(runtime, tmp_path, bad):
    bridge = runtime.config["obsidianBridge"]
    entry = bridge["workspaces"][0]
    if bad == "disabled":
        bridge["enabled"] = False
    elif bad == "absent":
        bridge.pop("enabled")
    elif bad == "foreign":
        entry["agentId"] = "other"
    elif bad == "relative":
        entry["path"] = "workspace"
    elif bad == "elsewhere":
        entry["path"] = str(tmp_path)
    elif bad == "ambiguous":
        bridge["workspaces"].append(dict(entry))
    else:
        entry["path"] = "  "
    assert not morning_store.options(runtime)
    assert not links(runtime)


def test_legacy_choices_and_denials_have_precedence(runtime):
    bridge = runtime.config["obsidianBridge"]
    bridge.update(morningReview={"enabled": False}, eveningReview={"enabled": True, "delivery": "announce"},
                  graphLinks={"semanticDiscovery": {"enabled": False}})
    assert not morning_store.options(runtime) and not links(runtime)
    assert morning_store.options(runtime, "eveningReview")["delivery"] == "announce"
    runtime.config.pop("experience")
    bridge.pop("workspaces")
    assert morning_store.options(runtime, "eveningReview") == bridge["eveningReview"]
    assert not links(runtime)
    runtime.config["experience"] = {"level": "active"}
    assert not morning_store.options(runtime, "eveningReview")


def test_alive_never_promotes_automatic_application_or_read_only_writes(runtime):
    bridge = runtime.config["obsidianBridge"]
    bridge["allowWrite"] = False
    assert not morning_store.can_write(runtime) and not links(runtime)
    bridge["allowWrite"] = True
    bridge["dryRun"] = True
    assert not morning_store.can_write(runtime) and not links(runtime)
    bridge["dryRun"] = False
    bridge["graphLinks"] = {"enabled": False}
    assert not links(runtime)
    runtime.scope_binding = SimpleNamespace(scope_type="workspace")
    assert not morning_store.options(runtime)
