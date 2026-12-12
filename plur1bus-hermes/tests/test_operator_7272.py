"""Hermes 7.27.2 operator regressions against real profile persistence."""
import json
from types import SimpleNamespace

import pytest

from plur1bus_hermes import settings_admin as admin
from plur1bus_hermes.namespaces import binding_from_scope


def profile(root):
    return SimpleNamespace(hermes_home=root, profile="alpha", agent_id="writer", data_dir=root / "data",
                           config={}, scope_binding=binding_from_scope("writer"),
                           _writer_route=SimpleNamespace(path=root / "db"))


def test_budget_is_per_agent_and_not_an_unbounded_option_list(tmp_path):
    view = profile(tmp_path)
    view.config = {"schicht15": {"knowledgeMaxTokens": 8000, "agents": {"writer": {"knowledgeMaxTokens": 4123}}}}
    key = "schicht15.knowledgeMaxTokens"
    for language in ("en", "de"):
        result = admin.public_settings(view, language=language)
        fields = {s["id"]: s for s in result["settings"]}
        assert fields[key]["value"] == 4123 and not fields[key]["choices"]
        assert fields["mediaSpace.enabled"]["value"] is False
        assert fields["recall.decisionFilter.mode"]["value"] == "on"
        assert len(json.dumps(result)) < 64000
        for field in (key, "decisionModel.provider", "mediaSpace.capture.mode"):
            assert fields[field]["label"] != field and len(fields[field]["description"]) > 25
    for bad in (3999, 128001, True, "12000", 5000.5):
        with pytest.raises(ValueError):
            admin.save_setting(view, key, bad, result["revision"])
    admin.save_setting(view, key, 12000, result["revision"])
    assert json.loads(admin.config_path(view).read_text()) == {
        "profileSettings": {"alpha": {"schicht15": {"agents": {"writer": {"knowledgeMaxTokens": 12000}}}}}}
    with pytest.raises(ValueError, match="configuration changed"):
        admin.save_setting(view, key, 13000, result["revision"])


@pytest.mark.parametrize("language,title,empty,cost,body", [
    ("en", "Fallback models", "No fallback models", "cost", "full text"),
    ("de", "Ausweichmodelle", "Keine Ausweichmodelle", "kosten", "vollständigen Text"),
])
def test_knowledge_fallbacks_are_read_only_scoped_and_ordered(tmp_path, language, title, empty, cost, body):
    view = profile(tmp_path)
    options = {"knowledgeFallbackModels": ["p/primary", "p/one", "p/two", "p/one",
                                            "https://user:fixture-key@operator.invalid", {"token": "fixture-key"}],
               "agents": {"other": {"knowledgeFallbackModels": ["p/foreign"]}}}
    view.config = {"schicht15": options, "llmRouter": {"agentModels": {"writer": {"schicht15": "p/primary"}},
        "modelRoutes": {"p/primary": {"model": "raw-id", "baseUrl": "http://operator.invalid", "apiKey": "fixture-key"}}}}

    def budget_help():
        result = admin.public_settings(view, language=language)
        assert all(value not in json.dumps(result) for value in ("p/foreign", "operator.invalid", "fixture-key"))
        fields = {s["id"]: s for s in result["settings"]}
        assert "schicht15.knowledgeFallbackModels" not in fields
        return fields["schicht15.knowledgeMaxTokens"]["description"]

    text = budget_help()
    assert f"{title} · p/one → p/two" in text and text.count("p/one") == 1
    assert "p/primary" not in text and cost in text.lower() and body in text
    options["agents"]["writer"] = {"knowledgeFallbackModels": ["p/agent"]}
    assert "p/agent" in budget_help() and "p/one" not in budget_help()
    options["agents"]["writer"] = {"knowledgeFallbackModels": []}
    assert empty in budget_help() and "p/agent" not in budget_help()
    with pytest.raises(ValueError, match="unsupported setting"):
        admin.validate_change(view, "schicht15.knowledgeFallbackModels", ["p/new"])


def test_media_rpc_refuses_chat_and_foreign_paths(tmp_path, monkeypatch):
    view = profile(tmp_path)
    monkeypatch.setattr(admin, "rpc_profile_view", lambda _: view)
    request = {"expectedProfile": "alpha", "verb": "status", "payload": {}}
    with pytest.raises(ValueError):
        admin.media_rpc(request, session_id="chat")
    with pytest.raises(ValueError):
        admin.media_rpc({**request, "path": "/tmp"})
    assert admin.media_rpc(request)["enabled"] is False
    assert not view.data_dir.exists()


def test_media_write_requires_limits(tmp_path):
    view = profile(tmp_path)
    view.config = {"mediaSpace": {"enabled": True, "modalities": {"image": True}}}
    with pytest.raises(ValueError):
        admin.save_setting(view, "mediaSpace.capture.mode", "on", admin.context_revision(view))
    assert not admin.config_path(view).exists()


def test_local_server_only_accepts_owned_loopback_routes(tmp_path):
    view = profile(tmp_path)
    key = "localInference.endpointUrl"
    for address in ("https://remote.invalid", "http://user@localhost:8080", "http://[::1]:0",
                    "http://127.0.0.1/?key=x", "http://localhost/a", "http://127.0.0.1:70000"):
        with pytest.raises(ValueError):
            admin.validate_change(view, key, address)
    address = "http://127.0.0.1:8080/v1"
    admin.save_setting(view, key, address, admin.context_revision(view))
    view.config = json.loads(admin.config_path(view).read_text())["profileSettings"]["alpha"]
    assert view.config["localInference"]["endpoints"] == [{"id": "hermes-decision", "baseUrl": address}]
    admin.save_setting(view, "localInference.model", "local-agent", admin.context_revision(view))
    assert address in admin.config_path(view).read_text()
    view.config["localInference"]["endpoints"][0]["apiKeyEnv"] = "PROTECTED"
    with pytest.raises(ValueError):
        admin.validate_change(view, key, address)
    result = admin.public_settings(view)
    assert not any(f["id"] == key for f in result["settings"])
    assert "PROTECTED" not in json.dumps(result)


def test_media_presets_and_opt_in_persist_in_profile(tmp_path):
    view = profile(tmp_path)
    for key, value in (("enabled", True), ("modalities.image", True), ("capture.maxFileBytes", 1024),
                       ("blob.maxStoreBytes", 100000), ("blob.maxBlobBytes", 1024),
                       ("capture.maxImagePixels", 20000), ("capture.mode", "on")):
        admin.save_setting(view, "mediaSpace." + key, value, admin.context_revision(view))
        view.config = json.loads(admin.config_path(view).read_text())["profileSettings"]["alpha"]
    assert view.config["mediaSpace"]["capture"]["mode"] == "on"
    assert "embedding" not in view.config
    with pytest.raises(ValueError):
        admin.validate_change(view, "recall.decisionFilter.minConfidence", 49)
    admin.save_setting(view, "recall.decisionFilter.minConfidence", 88, admin.context_revision(view))
    assert json.loads(admin.config_path(view).read_text())["profileSettings"]["alpha"]["recall"]["decisionFilter"]["minConfidence"] == .88
