"""Offline operator media tests. No model, host, network or personal data."""
import base64
import io
import os
import shutil
import sqlite3
import struct
import wave
import zlib

import pytest

from plur1bus_hermes import media_space as media
from plur1bus_hermes.runtime_lease import exclusive_generation_lease
from plur1bus_hermes.validation import ValidationError


def png(width=1, height=1):
    def chunk(name, body):
        return struct.pack(">I", len(body)) + name + body + struct.pack(">I", zlib.crc32(name + body))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress((b"\x00" + width * b"\xff\x00\x00") * height)) + chunk(b"IEND", b""))


def wav(seconds=1):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as stream:
        stream.setparams((1, 2, 16_000, 0, "NONE", "not compressed"))
        stream.writeframes(b"\x00\x00" * 16_000 * seconds)
    return buf.getvalue()


class Backend:
    def __init__(self):
        self.calls = []

    def embed_media(self, kind, data):
        self.calls.append((kind, data))
        return [3, 0] if kind == "image" else [0, 1]

    def embed(self, query, *, purpose):
        self.calls.append((purpose, query))
        return [1, 0] if query == "red" else [0, 4]


@pytest.fixture
def settings():
    return {"enabled": True, "capture": {"mode": "on", "maxFileBytes": 200_000, "maxAudioSeconds": 2,
                                          "maxImagePixels": 100},
            "modalities": {"image": True, "audio": True}, "storage": {"retentionDays": 2},
            "blob": {"maxBlobBytes": 130_000, "maxStoreBytes": 600_000},
            "embedding": {"provider": "local", "model": "test,cpu", "dimensions": 2}}


@pytest.fixture
def backend():
    return Backend()


@pytest.fixture
def space(tmp_path, settings, backend):
    return media.MediaSpace(tmp_path, "abc", settings, backend)


def test_disabled_shadow_and_empty_are_read_only(tmp_path, settings, backend, space):
    disabled = media.MediaSpace(tmp_path, "abc", {}, backend)
    assert disabled.action("status", {})["enabled"] is False
    with pytest.raises(ValidationError):
        disabled.ingest(png())
    assert space.status()["rows"] == 0
    assert space.search("red") == []
    assert space.action("list", {}) == {"rows": []}
    shadow = media.MediaSpace(tmp_path, "abc", {**settings, "capture": {"mode": "shadow"}}, backend)
    assert shadow.ingest(png()) == {"shadow": True, "modality": "image", "bytes": len(png())}
    assert not backend.calls
    assert not list(tmp_path.iterdir())


@pytest.mark.parametrize("patch", [
    {"enabled": 1}, {"other": True}, {"capture": {"mode": "on"}},
    {"capture": {"mode": "yes"}}, {"modalities": {"video": True}},
    {"storage": {"retentionDays": 0}}, {"storage": {"archiveRetentionDays": "30"}},
    {"blob": {"maxStoreBytes": 2, "maxBlobBytes": 12 * 1024 * 1024 + 1}},
    {"capture": {"maxImagePixels": True}}, {"embedding": {"dimensions": 0}},
])
def test_config_rejects_invalid_values(settings, patch):
    with pytest.raises(ValidationError):
        media.validate_media_config({**settings, **patch})


def test_upload_search_and_duplicate(space, backend, tmp_path):
    image = space.action("upload", {"data": base64.b64encode(png()).decode(), "label": " red "})
    audio = space.ingest(wav(), "sound")
    assert image["modality"] == "image" and audio["modality"] == "audio"
    assert not image["duplicate"] and space.ingest(png(), "other") == {**image, "duplicate": True}
    assert backend.calls == [("image", png()), ("audio", wav())]
    status = space.status()
    assert status["images"] == status["audio"] == 1 and status["rows"] == 2
    assert status["bytes"] == len(wav()) + len(png()) and "red" not in status.values()
    rows = space.action("search", {"query": "red", "limit": 1})["rows"]
    assert len(rows) == 1 and rows[0]["label"] == "red" and rows[0]["score"] == pytest.approx(1)
    assert set(rows[0]) == {"id", "label", "modality", "bytes", "createdAt", "expiresAt", "score"}
    assert [row["id"] for row in space.search("silence")] == [audio["id"], image["id"]]
    assert backend.calls[-1] == ("query", "silence")
    assert not (tmp_path / "lancedb").exists()
    if os.name != "nt":
        db = next(tmp_path.rglob("media.sqlite3"))
        assert db.stat().st_mode & 0o777 == 0o600
        assert db.parent.stat().st_mode & 0o777 == 0o700


def test_operator_cannot_choose_profile_or_files_in_payload(space, backend):
    for verb, payload in [("list", {"profile": "another"}), ("search", {"query": "x", "agentId": "another"}),
                          ("upload", {"data": "data:image/png;base64,AQ=="}), ("upload", {"data": "/tmp/image"}),
                          ("upload", {"path": "/tmp/image"}), ("upload", {"data": 5}),
                          ("upload", {"data": "x" * 500_000}), ("list", {"limit": True}),
                          ("search", {"query": "  "}), ("search", {"query": "z" * 4097}),
                          ("delete", {"id": "../x", "confirm": True}), ("purge", {"confirm": 1})]:
        with pytest.raises(ValidationError):
            space.action(verb, payload)
    assert not backend.calls


def test_profile_and_alias_separation_and_copied_db_rejected(tmp_path, space, settings, backend):
    row = space.ingest(png())
    db = next(tmp_path.rglob("media.sqlite3"))
    for name, profile in [("abc", "other"), ("xyz", "default")]:
        other = media.MediaSpace(tmp_path, name, settings, backend, profile=profile)
        assert other.search("red") == []
        assert other.action("delete", {"id": row["id"], "confirm": True})["deleted"] == 0
        other.ingest(wav())
        assert other.search("red")[0]["modality"] == "audio"
    assert space.status()["rows"] == 1
    copied = next(file for file in tmp_path.rglob("media.sqlite3") if file != db)
    shutil.copyfile(copied, db)
    with pytest.raises(ValidationError, match="scope"):
        space.status()


@pytest.mark.skipif(os.name == "nt", reason="symlink permission varies on Windows")
def test_linked_media_path_rejected(tmp_path, settings, space):
    with pytest.raises(ValidationError):
        media.MediaSpace(tmp_path, "../other", settings)
    (tmp_path / "another").mkdir()
    (tmp_path / "_media").symlink_to(tmp_path / "another", target_is_directory=True)
    with pytest.raises(ValidationError):
        space.ingest(png())
    assert not list((tmp_path / "another").iterdir())


def test_snapshot_lease_blocks_writes(tmp_path, space):
    with exclusive_generation_lease(tmp_path), pytest.raises(RuntimeError, match="exclusive"):
        space.ingest(wav())
    assert space.status()["rows"] == 0


def test_malformed_unsupported_or_oversized_rejected_before_embed(space, tmp_path, backend, settings):
    for data in [b"", b"https://invalid", b"GIF89a", b"OggS", b"\xff\xd8\xff", wav()[:-1], wav(3),
                 png(11, 10), png()[:-1], png() + b"junk", b"x" * 300_000]:
        with pytest.raises(ValidationError):
            space.ingest(data)
    image_only = media.MediaSpace(tmp_path, "abc", {**settings, "modalities": {"image": True}}, backend)
    with pytest.raises(ValidationError):
        image_only.ingest(wav())
    assert not backend.calls


def test_quota_accounts_for_archive_without_calling_backend(tmp_path, settings, backend):
    settings["blob"]["maxStoreBytes"] = len(png())
    space = media.MediaSpace(tmp_path, "abc", settings, backend)
    item = space.ingest(png())
    assert space.action("delete", {"confirm": True, "id": item["id"]})["deleted"] == 1
    with pytest.raises(ValidationError, match="quota"):
        space.ingest(png())
    assert len(backend.calls) == 1


@pytest.mark.parametrize("bad", [[1], [0, 0], [float("nan"), 0], [0, float("inf")], ["0", 1], [True, 0]])
def test_invalid_vectors_do_not_commit(space, backend, bad):
    backend.embed_media = lambda *_: bad
    with pytest.raises(ValidationError):
        space.ingest(png())
    assert space.status()["rows"] == 0


def test_archive_retention_and_audit(space, tmp_path, backend, monkeypatch):
    now = 1234000000000
    monkeypatch.setattr(media, "_now_ms", lambda: now)
    a = space.ingest(png(), "test-label")
    space.ingest(wav())
    with pytest.raises(ValidationError):
        space.action("delete", {"id": a["id"]})
    assert space.action("delete", {"id": a["id"], "confirm": True})["deleted"] == 1
    assert space.action("delete", {"id": a["id"], "confirm": True})["deleted"] == 0
    assert space.status()["archived"] == 1 and space.status()["archiveBytes"] == len(png())
    now += 2 * 86_400_000
    assert space.status()["expired"] == 1 and space.status()["rows"] == 0
    assert space.action("list", {})["rows"] == [] and space.search("test") == []
    assert len(backend.calls) == 2
    assert space.action("purge", {"confirm": True}) == {"deleted": 1, "expiredArchives": 0}
    now += 30 * 86_400_000
    assert space.action("purge", {"confirm": True}) == {"deleted": 0, "expiredArchives": 2}
    assert space.status()["archived"] == space.status()["bytes"] == 0
    with sqlite3.connect(next(tmp_path.rglob("media.sqlite3"))) as db:
        assert db.execute("SELECT COUNT(*) FROM audit").fetchone()[0] >= 3
        assert "test-label" not in str(db.execute("SELECT * FROM audit").fetchall())


def test_atomic_reembed_rollback_and_hard_delete(tmp_path, settings, space, backend):
    row = space.ingest(png())
    space.ingest(wav())
    settings["embedding"]["model"] = "test,gpu"
    target = media.MediaSpace(tmp_path, "abc", settings, backend)
    assert target.status()["needsReembed"]
    with pytest.raises(ValidationError, match="reembed"):
        target.search("red")
    with pytest.raises(ValidationError, match="reembed"):
        target.ingest(png())
    old_embed = backend.embed_media
    backend.embed_media = lambda kind, data: [1, 2] if kind == "image" else [0, 0]
    with pytest.raises(ValidationError):
        target.action("reembed", {"confirm": True})
    assert not space.status()["needsReembed"] and not space.status()["hasPrevious"]
    backend.embed_media = old_embed
    assert target.action("reembed", {"confirm": True})["reembedded"] == 2
    assert target.status()["canRollback"] and space.status()["needsReembed"]
    target.action("delete", {"id": row["id"], "confirm": True})
    target.action("rollback", {"confirm": True})
    assert space.status()["rows"] == 1 and space.search("red")[0]["modality"] == "audio"
    assert target.status()["needsReembed"] and not space.status()["hasPrevious"]
    target.action("reembed", {"confirm": True})
    target.ingest(png())
    assert target.status()["hasPrevious"] and not target.status()["canRollback"]
    with pytest.raises(ValidationError):
        target.action("rollback", {"confirm": True})
    target.action("discard", {"confirm": True})
    assert not target.status()["hasPrevious"] and target.status()["rows"] == 2


def test_reembed_allows_concurrent_delete_and_cleanup(tmp_path, settings, space):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event

    victim, survivor, pending = [space.ingest(data)["id"] for data in (png(), wav(), png(2))]
    settings["embedding"]["model"] = "new"
    backend = Backend()
    target = media.MediaSpace(tmp_path, "abc", settings, backend)
    started, resume = Event(), Event()
    original = backend.embed_media

    def paused(kind, data):
        started.set()
        assert resume.wait(10)
        return original(kind, data)

    backend.embed_media = paused
    with ThreadPoolExecutor(4) as pool:
        migration = pool.submit(target.action, "reembed", {"confirm": True})
        try:
            assert started.wait(5)
            with pytest.raises(RuntimeError, match="active"), exclusive_generation_lease(tmp_path):
                pytest.fail("snapshot must remain blocked throughout inference")
            first = pool.submit(space.action, "purge", {"confirm": True})
            deletion = pool.submit(space.action, "delete", {"confirm": True, "id": victim})
            second = pool.submit(space.action, "purge", {"confirm": True})
            assert deletion.result(timeout=3)["deleted"] == 1
            assert first.result(timeout=3)["deleted"] == second.result(timeout=3)["deleted"] == 0
            assert space.action("delete", {"confirm": True, "id": pending})["deleted"] == 1
        finally:
            resume.set()
        assert migration.result(timeout=5) == {"reembedded": 1}
    assert len(backend.calls) == 2
    assert [row["id"] for row in target.search("red")] == [survivor]
    assert target.action("rollback", {"confirm": True}) == {"rolledBack": 1}
    assert [row["id"] for row in space.search("red")] == [survivor]
    assert space.status()["archived"] == 2


@pytest.mark.parametrize("change", ["replacement", "generation", "digest", "bytes"])
def test_reembed_refuses_stale_copy(tmp_path, settings, space, change):
    item = space.ingest(png())
    settings["embedding"]["model"] = "next"
    target = media.MediaSpace(tmp_path, "abc", settings, Backend())

    def mutate(kind, data):
        if change == "replacement":
            space.action("delete", {"confirm": True, "id": item["id"]})
            space.ingest(png())  # Same count and digest, new UUID.
        elif change == "generation":
            # A second current client is stopped before inference. A pre-upgrade
            # writer can still commit a newer generation with the same model.
            with pytest.raises(ValidationError, match="in progress"):
                space.action("reembed", {"confirm": True})
            with sqlite3.connect(next(tmp_path.rglob("media.sqlite3")), timeout=0) as db:
                db.execute("INSERT INTO audit(at,operation,count) VALUES(1,'reembed',1),(2,'discard',1)")
        else:
            with sqlite3.connect(next(tmp_path.rglob("media.sqlite3")), timeout=0) as db:
                if change == "digest":
                    db.execute("UPDATE live SET digest='unexpected'")
                else:
                    db.execute("UPDATE live SET data=?", (png(2),))
        return [1, 0]

    target.backend.embed_media = mutate
    with pytest.raises(ValidationError, match="changed|Damaged"):
        target.action("reembed", {"confirm": True})
    assert not space.status()["needsReembed"] and not space.status()["hasPrevious"]
    assert space.status()["rows"] == 1


def test_snapshot_skips_operator_media_unless_included_and_reviewed(tmp_path, space):
    from plur1bus_hermes import snapshot
    space.ingest(png())
    destination = tmp_path.with_name(tmp_path.name + ".bundle")
    data = tmp_path.resolve()
    safe = snapshot.plan_export([data], [], destination)
    assert "_media" not in str(safe["roots"][0]["inventory"])
    full = snapshot.plan_export([data], [], destination, include_media=True)
    assert any(name.startswith("_media/") for name in full["roots"][0]["inventory"]["files"])
    assert safe["confirmation"] != full["confirmation"]
    with pytest.raises(ValidationError, match="approve"):
        snapshot.export_snapshot([data], [], destination, confirmation=safe["confirmation"], stopped=True,
                                 include_media=True)
    snapshot.export_snapshot([data], [], destination, confirmation=safe["confirmation"], stopped=True)
    assert snapshot.verify_snapshot(destination)["complete"]
    assert not (destination / "0" / "_media").exists()
    full_destination = destination.with_name(destination.name + ".all")
    full = snapshot.plan_export([data], [], full_destination, include_media=True)
    snapshot.export_snapshot([data], [], full_destination, confirmation=full["confirmation"], stopped=True,
                             include_media=True)
    assert snapshot.verify_snapshot(full_destination)["complete"]
    assert next((full_destination / "0").rglob("media.sqlite3")).exists()


def test_jpeg_dimensions_checked_before_inference(space, backend):
    # Minimal SOF0 and SOS headers with dummy entropy for the injected backend.
    header = b"\xff\xd8\xff\xc0\x00\x0b\x08\x00\x02\x00\x02\x01\x01\x11\x00"
    tail = b"\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00\x55\xff\xd9"
    assert space.ingest(header + tail)["modality"] == "image"
    with pytest.raises(ValidationError, match="pixel"):
        space.ingest(header.replace(b"\x00\x02", b"\x01\x00") + tail)
    assert len(backend.calls) == 1


def test_concurrent_uploads_commit_only_one_row(space, backend):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier
    ready = Barrier(2)
    def embed(kind, data):
        ready.wait(timeout=5)
        return [1.0, 0.0]
    backend.embed_media = embed
    with ThreadPoolExecutor(2) as pool:
        a, b = pool.map(space.ingest, (png(), png()))
    assert a["id"] == b["id"] and a["duplicate"] != b["duplicate"]
    assert space.status()["rows"] == 1


@pytest.mark.skipif(os.name == "nt", reason="Unix-only service")
def test_profile_action_reuses_selected_text_socket_and_pins_media_dimensions(tmp_path, settings, monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import litert_embedding, retrieval_admin

    calls = []
    def fake_request(self, kind, value, purpose):
        calls.append((str(self.path), kind, purpose, self.dimensions))
        return [1] * self.dimensions
    monkeypatch.setattr(litert_embedding.LiteRTEmbedding, "_request", fake_request)
    monkeypatch.setattr(retrieval_admin, "shared_litert_target",
                        lambda view: litert_embedding.target_config("/tmp/default.sock"))
    text = litert_embedding.target_config("/tmp/selected.sock", 256)
    view = SimpleNamespace(config={"embedding": text, "mediaSpace": settings}, profile="p1",
                           hermes_home=tmp_path, data_dir=tmp_path, agent_id="same")
    upload = {"verb": "upload", "payload": {"data": base64.b64encode(wav()).decode()}}
    assert media.media_action(view, {"verb": "status"})["rows"] == 0
    item = media.media_action(view, upload)
    assert media.media_action(view, {"verb": "search", "payload": {"query": "audio"}})["rows"][0]["id"] == item["id"]
    view.profile = "p2"
    assert not media.media_action(view, {"verb": "list"})["rows"]
    view.config["embedding"] = {"provider": "openai-compatible"}
    media.media_action(view, upload)
    assert calls == [("/tmp/selected.sock", "audio", "passage", 768),
                     ("/tmp/selected.sock", "text", "query", 768),
                     ("/tmp/default.sock", "audio", "passage", 768)]
    assert text["dimensions"] == 256


def test_default_restore_keeps_media_added_after_export(tmp_path, space):
    from plur1bus_hermes import snapshot
    data = tmp_path.resolve()
    destination = data.with_name(data.name + ".backup")
    plan = snapshot.plan_export([data], [], destination)
    snapshot.export_snapshot([data], [], destination, confirmation=plan["confirmation"], stopped=True)
    assert snapshot.verify_snapshot(destination)["includeMedia"] is False
    added = space.ingest(png())["id"]
    plan = snapshot.plan_restore(destination, [data], [])
    result = snapshot.restore_snapshot(destination, [data], [], confirmation=plan["confirmation"], stopped=True)
    assert result["complete"]
    assert space.search("red")[0]["id"] == added


def test_multiplex_and_nested_home_resolve_the_same_store(tmp_path, settings, monkeypatch):
    from types import SimpleNamespace
    from plur1bus_hermes import retrieval_admin, runtime
    nested = tmp_path / "profiles" / "tester"
    nested.mkdir(parents=True)
    def view(home):
        return SimpleNamespace(hermes_home=home, profile="tester", data_dir=home / "plur1bus",
                               agent_id="alias", config={"mediaSpace": settings, "dataDir": "plur1bus"})
    monkeypatch.setattr(retrieval_admin, "shared_litert_target", lambda _: {"model": "local"})
    monkeypatch.setattr(runtime.EmbeddingBackend, "embed_media", lambda *args: [1] * 768)
    payload = {"verb": "upload", "payload": {"data": base64.b64encode(png()).decode()}}
    first = media.media_action(view(tmp_path), payload)
    assert media.media_action(view(nested), payload) == {**first, "duplicate": True}
    assert next((nested / "plur1bus").rglob("media.sqlite3"))
    assert not (tmp_path / "plur1bus" / "_media").exists()
    other = view(nested)
    other.profile = "other"
    with pytest.raises(ValidationError):
        media.media_action(other, payload)


def test_invalid_database_never_exposes_storage_path_to_operator(tmp_path, settings):
    from types import SimpleNamespace
    view = SimpleNamespace(hermes_home=tmp_path, profile="default", data_dir=tmp_path, agent_id="abc",
                           config={"mediaSpace": settings})
    space = media.MediaSpace(tmp_path, "abc", settings, Backend())
    space.ingest(png())
    next(tmp_path.rglob("media.sqlite3")).write_bytes(b"broken media database")
    with pytest.raises(ValidationError) as error:
        media.media_action(view, {"verb": "list"})
    assert str(tmp_path) not in str(error.value)


def test_stale_restore_refuses_and_resumed_restore_carries_profile_media(tmp_path, space, monkeypatch):
    from plur1bus_hermes import snapshot
    data = tmp_path.resolve()
    destination = data.with_name(data.name + ".backup")
    plan = snapshot.plan_export([data], [], destination)
    snapshot.export_snapshot([data], [], destination, confirmation=plan["confirmation"], stopped=True)
    plan = snapshot.plan_restore(destination, [data], [])
    added = space.ingest(png())["id"]
    with pytest.raises(ValidationError, match="stale"):
        snapshot.restore_snapshot(destination, [data], [], confirmation=plan["confirmation"], stopped=True)
    plan = snapshot.plan_restore(destination, [data], [])
    move = snapshot._move_root
    def stop_after_rename(source, target):
        move(source, target)
        raise OSError("interrupted offline restore")
    with monkeypatch.context() as patch:
        patch.setattr(snapshot, "_move_root", stop_after_rename)
        with pytest.raises(OSError, match="interrupted"):
            snapshot.restore_snapshot(destination, [data], [], confirmation=plan["confirmation"], stopped=True)
    snapshot.restore_snapshot(destination, [data], [], confirmation=plan["confirmation"], stopped=True, resume=True)
    assert space.search("red")[0]["id"] == added


def test_explicit_media_snapshot_restores_only_surviving_prior_media(tmp_path, space):
    from plur1bus_hermes import snapshot
    data = tmp_path.resolve()
    destination = data.with_name(data.name + ".backup")
    original = space.ingest(png())
    survivor = space.ingest(png(2))
    plan = snapshot.plan_export([data], [], destination, include_media=True)
    snapshot.export_snapshot([data], [], destination, confirmation=plan["confirmation"], stopped=True, include_media=True)
    space.action("delete", {"id": original["id"], "confirm": True})
    space.ingest(wav())
    plan = snapshot.plan_restore(destination, [data], [])
    snapshot.restore_snapshot(destination, [data], [], confirmation=plan["confirmation"], stopped=True)
    assert [row["id"] for row in space.search("red")] == [survivor["id"]]
    assert space.status()["archived"] == 1
