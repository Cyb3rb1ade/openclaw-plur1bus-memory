"""Media vectors resume after interruption, without reusing unverified work."""
import sqlite3
import pytest

from test_media_space import Backend, backend, png, settings, space, wav
from plur1bus_hermes import media_space as media
from plur1bus_hermes.validation import ValidationError


def target(root, source, config, model="next"):
    source.ingest(png())
    source.ingest(wav())
    config["embedding"]["model"] = model
    return media.MediaSpace(root, "abc", config, Backend())


def step(room, token=None):
    return room.action("reembed", {"confirm": True, "step": True, **({"resume": token} if token else {})})


def test_step_pause_and_resume_after_reopening(tmp_path, settings, space):
    room = target(tmp_path, space, settings)
    first = step(room)
    assert first["progress"] == {"done": 1, "total": 2}
    assert room.status()["rebuild"] == first
    assert space.status().get("rebuild") is None
    assert not space.status()["hasPrevious"] and space.search("red")
    fresh = media.MediaSpace(tmp_path, "abc", settings, Backend())
    assert fresh.status()["rebuild"] == first
    assert step(fresh, first["resume"]) == {"reembedded": 2}
    assert len(fresh.backend.calls) == 1 and fresh.backend.calls[0][0] == "audio"
    assert fresh.status()["hasPrevious"] and fresh.status().get("rebuild") is None
    assert fresh.action("rollback", {"confirm": True}) == {"rolledBack": 2}
    assert space.search("red")


def test_model_error_can_be_retried_without_skipping_data_or_repeating_first_file(tmp_path, settings, space):
    room = target(tmp_path, space, settings)
    def broken(kind, data):
        if kind == "audio":
            raise OSError("temporary read error")
        return [1.0, 0.0]
    room.backend.embed_media = broken
    with pytest.raises(OSError, match="temporary"):
        room.action("reembed", {"confirm": True})
    assert space.status()["rows"] == 2
    assert room.status()["rebuild"]["progress"] == {"done": 1, "total": 2}
    room.backend = Backend()
    assert room.action("reembed", {"confirm": True})["reembedded"] == 2
    assert [kind for kind, _ in room.backend.calls] == ["audio"]


def test_delete_during_pause_removes_staging_vector_and_deletion_survives_switch(tmp_path, settings, space):
    image = space.ingest(png())
    room = target(tmp_path, space, settings)
    first = step(room)
    space.action("delete", {"id": image["id"], "confirm": True})
    with sqlite3.connect(next(tmp_path.rglob("media.sqlite3"))) as db:
        assert db.execute("SELECT 1 FROM rebuild_vectors WHERE id=?", (image["id"],)).fetchone() is None
    assert step(room, first["resume"]) == {"reembedded": 1}
    assert room.status()["rows"] == 1 and room.status()["archived"] == 1
    assert room.action("rollback", {"confirm": True}) == {"rolledBack": 1}
    assert space.status()["images"] == 0


def test_work_cannot_move_to_another_identity_or_replay_after_completion(tmp_path, settings, space):
    room = target(tmp_path, space, settings)
    token = step(room)["resume"]
    settings["embedding"]["model"] = "elsewhere"
    other = media.MediaSpace(tmp_path, "abc", settings, Backend())
    assert not other.status().get("rebuild")
    for candidate, proof in ((other, token), (room, "0" * 32)):
        with pytest.raises(ValidationError):
            step(candidate, proof)
    assert step(room, token) == {"reembedded": 2}
    room.action("discard", {"confirm": True})
    with pytest.raises(ValidationError):
        step(room, token)
    assert other.backend.calls == []


def test_rebuild_never_switches_unreviewed_inventory_or_broken_checkpoint(tmp_path, settings, space):
    room = target(tmp_path, space, settings)
    token = step(room)["resume"]
    added = space.ingest(png(2))
    with pytest.raises(ValidationError, match="changed"):
        step(room, token)
    assert not space.status()["hasPrevious"]
    space.action("delete", {"confirm": True, "id": added["id"]})
    with sqlite3.connect(next(tmp_path.rglob("media.sqlite3"))) as db:
        db.execute("UPDATE rebuild_vectors SET vector=zeroblob(8) WHERE vector IS NOT NULL")
    with pytest.raises(ValidationError, match="checkpoint"):
        step(room, token)
    assert space.status()["rows"] == 2 and not space.status()["hasPrevious"]
    assert room.action("reembed", {"confirm": True})["reembedded"] == 2
    assert room.status()["hasPrevious"]


@pytest.mark.parametrize("payload", [{"step": 1}, {"step": False, "resume": "f" * 32}, {"resume": 7},
                                     {"step": True, "resume": "oops"}, {"step": True, "confirm": False}])
def test_closed_api_before_work(tmp_path, settings, space, payload):
    room = target(tmp_path, space, settings)
    with pytest.raises(ValidationError):
        room.action("reembed", {"confirm": True, **payload})
    assert not room.status().get("rebuild") and not room.backend.calls


def test_discard_requires_exact_unfinished_plan_and_preserves_all_sources(tmp_path, settings, space):
    room = target(tmp_path, space, settings)
    progress = step(room)
    token = progress["resume"]
    with pytest.raises(ValidationError):
        room.action("cancel-rebuild", {"confirm": True, "resume": "0" * 32})
    with pytest.raises(ValidationError):
        room.action("cancel-rebuild", {"resume": token})
    assert room.status()["rebuild"] == progress
    assert room.action("cancel-rebuild", {"confirm": True, "resume": token}) == {"cancelled": 1}
    assert space.status()["rows"] == 2 and space.search("red") and not room.status().get("rebuild")
    with sqlite3.connect(next(tmp_path.rglob("media.sqlite3"))) as db:
        assert db.execute("SELECT COUNT(*) FROM rebuild_vectors").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM audit WHERE operation='rebuild.cancel'").fetchone() == (1,)
    next_run = step(room)
    with pytest.raises(ValidationError):
        room.action("cancel-rebuild", {"confirm": True, "resume": token})
    assert next_run == room.status()["rebuild"] and next_run != progress


def test_no_concurrent_resume_or_discard_during_inference(tmp_path, settings, space):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Event
    room = target(tmp_path, space, settings)
    progress = step(room)
    token = progress["resume"]
    other = media.MediaSpace(tmp_path, "abc", settings, Backend())
    entered, release = Event(), Event()
    def held(kind, data):
        entered.set()
        assert release.wait(timeout=8)
        return [0.0, 1.0]
    room.backend.embed_media = held
    with ThreadPoolExecutor(max_workers=1) as pool:
        active = pool.submit(step, room, token)
        try:
            assert entered.wait(timeout=4)
            assert other.status()["rebuild"] == progress
            assert space.search("red")
            with pytest.raises(ValidationError, match="in progress"):
                step(other, token)
            with pytest.raises(ValidationError, match="in progress"):
                other.action("cancel-rebuild", {"resume": token, "confirm": True})
            assert not other.backend.calls
        finally:
            release.set()
        assert active.result(timeout=4) == {"reembedded": 2}
    assert room.status()["canRollback"]
