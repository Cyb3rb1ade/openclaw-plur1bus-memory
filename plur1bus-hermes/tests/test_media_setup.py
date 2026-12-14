"""Profile-bound media setup, local measurement and explicit operator intent."""

from contextlib import contextmanager
import json
from types import SimpleNamespace

import pytest

from plur1bus_hermes import media_space, settings_admin as admin
from plur1bus_hermes.namespaces import binding_from_scope


@pytest.fixture
def view(tmp_path):
    return SimpleNamespace(hermes_home=tmp_path, profile="alpha", agent_id="writer", data_dir=tmp_path/"data",
        config={"mediaSpace": {"enabled": True, "modalities": {"image": True, "audio": True}}},
        scope_binding=binding_from_scope("writer"), _writer_route=SimpleNamespace(path=tmp_path/"db"))


def load(view):
    return json.loads(admin.config_path(view).read_text())["profileSettings"][view.profile]["mediaSpace"]


def fields(view):
    return {s["id"]: s for s in admin.public_settings(view, language="de")["settings"]}


@pytest.mark.parametrize("arm,required", [
    ("capture", {"capture.maxFileBytes", "capture.maxImagePixels", "capture.maxAudioSeconds",
                 "blob.maxBlobBytes", "blob.maxStoreBytes"}),
    ("recall", {"recall.armTimeoutMs", "recall.maxSlots", "recall.relativeGatePercent",
                "recall.imageMinScorePercent", "recall.audioMinScorePercent"}),
])
def test_suggestions_need_one_explicit_confirmation(view, arm, required):
    identifier = f"mediaSpace.{arm}.mode"
    revision = admin.context_revision(view)
    rows = fields(view)
    missing = rows[identifier]["setup"]["missing"]
    assert set(missing) == {"mediaSpace." + key for key in required}
    assert rows[identifier]["setup"]["blocked"] == []
    assert all(rows[key]["suggestion"] for key in missing)
    with pytest.raises(ValueError):
        admin.save_setting(view, identifier, "on", revision)
    assert not admin.config_path(view).exists()
    admin.save_setting(view, identifier, "on-with-defaults", revision)
    saved = load(view)
    assert saved[arm]["mode"] == "on"
    assert "modalities" not in saved and "enabled" not in saved and "storage" not in saved
    assert all(admin._get(saved, key) == rows["mediaSpace." + key]["value"] for key in required)
    with pytest.raises(ValueError, match="changed"):
        admin.save_setting(view, identifier, "on-with-defaults", revision)


def test_single_modality_preserves_inherited_and_local_limits(view, monkeypatch):
    view.config["mediaSpace"].update(modalities={"image": True}, capture={"maxFileBytes": 2048})
    path = admin.config_path(view)
    path.parent.mkdir(parents=True)
    original = {"profileSettings": {"beta": {"other": 27}, "alpha": {"existing": True}}}
    path.write_text(json.dumps(original))
    monkeypatch.setattr(admin, "rpc_profile_view", lambda _: view)
    request = dict(expectedProfile="alpha", identifier="mediaSpace.capture.mode",
                   value="on-with-defaults", revision=admin.context_revision(view))
    assert admin.settings_rpc(request)["saved"]
    data = json.loads(path.read_text())
    assert data["profileSettings"]["beta"] == original["profileSettings"]["beta"]
    assert data["profileSettings"]["alpha"]["existing"]
    assert json.loads(next(path.parent.glob("config.before-settings-*.json")).read_text()) == original
    assert load(view)["capture"] == {"maxImagePixels": 20_000_000, "mode": "on"}
    assert "embedding" not in data


def test_blockers_and_disabled_service_are_explicit(view):
    view.config.clear()
    identifier = "mediaSpace.capture.mode"
    assert fields(view)[identifier]["setup"] == {"missing": [
        "mediaSpace.capture.maxFileBytes", "mediaSpace.blob.maxBlobBytes", "mediaSpace.blob.maxStoreBytes"],
        "blocked": ["library", "format"], "service": "disabled"}
    for key in (identifier, "mediaSpace.recall.mode", "mediaSpace.enabled", "capture.mode"):
        with pytest.raises(ValueError):
            admin.save_setting(view, key, "on-with-defaults", admin.context_revision(view))
    assert not admin.config_path(view).exists()


def test_calibration_uses_selected_match_only_and_confirms_bound_profile(view, monkeypatch):
    target = "00000000-0000-4000-9000-000000000012"
    query = {"id": target, "query": "red apple"}
    scores = [{"id": target[:-1] + "1", "score": 0.8, "modality": "audio"},
              {"id": target, "score": 0.51, "modality": "image"}]
    @contextmanager
    def local(_view, verb):
        yield SimpleNamespace(search=lambda text: scores, config=view.config["mediaSpace"])
    monkeypatch.setattr(media_space, "profile_media_space", local)
    def call(**payload):
        return media_space.media_action(view, {"verb": "calibrate", "payload": {**query, **payload}})
    first = call()
    assert first["minimum"] == 51 and first["relative"] == 63 and first["modality"] == "image"
    assert not admin.config_path(view).exists()
    for bad in (dict(confirm=True), dict(path="/"), dict(query=""), dict(id="invalid"), dict(confirm=1)):
        with pytest.raises(ValueError):
            call(**bad)
    confirm = dict(confirm=True, revision=first["revision"])
    with pytest.raises(ValueError):
        call(**confirm, query="other")
    scores[1]["score"] = .3
    with pytest.raises(ValueError):
        call(**confirm)
    scores[1]["score"] = .51
    assert call(**confirm)["saved"]
    assert load(view) == {"recall": {"imageMinScorePercent": 51, "relativeGatePercent": 63}}
    with pytest.raises(ValueError):
        call(**confirm)
    scores[1]["score"] = -.2
    assert call() == {"unavailable": True}


def test_service_requests_require_enabled_media_and_explicit_action(view, monkeypatch):
    from plur1bus_hermes import litert_service
    calls = []
    monkeypatch.setattr(litert_service, "ensure_service", lambda v: calls.append(v.profile) or "starting")
    def call(verb, **payload):
        return media_space.media_action(view, {"verb": verb, "payload": payload})
    call("status")
    for verb in ("start", "prepare"):
        for invalid in ({}, {"confirm": 1}, {"confirm": True, "url": "fake"}):
            with pytest.raises(ValueError):
                call(verb, **invalid)
    assert calls == []
    assert call("start", confirm=True) == {"service": "starting"}
    assert calls == ["alpha"]
    view.config.clear()
    with pytest.raises(ValueError):
        call("start", confirm=True)
    assert not view.data_dir.exists()


def test_a_recovered_service_supersedes_stale_download_error(view, monkeypatch):
    from plur1bus_hermes import litert_prepare, litert_service
    monkeypatch.setitem(litert_prepare._JOBS, view.hermes_home, "prepare_failed")
    monkeypatch.setattr(litert_service, "service_status", lambda _: "ready")
    assert media_space.media_service_status(view) == "ready"
    assert not litert_prepare.preparation_state(view)
