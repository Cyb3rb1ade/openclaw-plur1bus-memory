"""Only a complete, independent copy of the current writer may satisfy setup."""
import json
import os
from pathlib import Path

import lancedb
import pytest

from plur1bus_hermes import setup_retrieval as setup
from plur1bus_hermes.generation import read_generation
from plur1bus_hermes.runtime import EmbeddingBackend

TARGET = {"provider": "local-transformers", "model": "fixture-new", "dimensions": 2}


@pytest.fixture
def profile(tmp_path, monkeypatch):
    home = tmp_path.resolve()
    (home / "config.yaml").write_text("memory: {provider: plur1bus}\n")
    plugin = home / "plugins/plur1bus/config.json"
    plugin.parent.mkdir(parents=True)
    plugin.write_text(json.dumps({"embedding": {"provider": "local-transformers", "model": "old",
                                               "dimensions": 1}, "reranker": {"provider": "disabled"}}))
    source = home / "plur1bus/lancedb/default"
    db = lancedb.connect(str(source))
    db.create_table("memories", [{"id": "a", "content": "first", "vector": [0.4]},
                                  {"id": "b", "content": "second", "vector": [0.2]}])
    db.create_table("metadata", [{"id": "a", "metadataJson": '{"note":"only local"}'}])
    (source / "private/empty").mkdir(parents=True)
    (source / "private/companion.bin").write_bytes(b"original bytes")
    calls = []

    def embed(_self, text, **_kwargs):
        calls.append(text)
        return [0.1, 0.2]

    monkeypatch.setattr(EmbeddingBackend, "embed", embed)
    reviewed = setup.review(home, "default", "embedding", TARGET)

    def execute(action="stage"):
        return setup.execute(home, "default", "embedding", TARGET, action, stopped=True,
                             confirmation=reviewed["confirmation"])

    return home, source, home / "plur1bus/state/default/retrieval-backups", calls, execute


def test_interrupted_stage_reuses_only_verified_full_backup(profile, monkeypatch):
    home, source, backups, calls, execute = profile

    def interruption(_self, text, **kwargs):
        if text == "second":
            raise TimeoutError("transient")
        calls.append(text)
        return [0.2, 0.3]

    with monkeypatch.context() as m:
        m.setattr(EmbeddingBackend, "embed", interruption)
        with pytest.raises(RuntimeError, match="paused"):
            execute()
    first, = backups.iterdir()
    snapshot = first / "snapshot.json"
    original = snapshot.stat().st_mtime_ns
    assert execute()["validated"]
    assert calls == ["first", "second"]
    assert list(backups.iterdir()) == [first]
    assert snapshot.stat().st_mtime_ns == original
    assert (first / "database/private/empty").is_dir()
    assert (first / "database/private/companion.bin").read_bytes() == b"original bytes"
    assert (source / "private/companion.bin").read_bytes() == b"original bytes"
    assert execute("activate")["activated"]
    assert read_generation(home / "plur1bus", "default")


@pytest.mark.parametrize("kind", ["bytes", "missing", "extra", "directory", "metadata", "receipt", "forged",
                                  "symlink", "hardlink", "source-change"])
def test_damaged_or_unrelated_backup_cannot_authorize_activation_or_block_fresh_copy(profile, kind):
    home, source, backups, calls, execute = profile
    execute()
    backup, = backups.iterdir()
    target = backup / "database/private/companion.bin"
    receipt = backup / "snapshot.json"
    if kind == "bytes":
        target.write_bytes(b"altered bytes!")
    elif kind == "missing":
        target.unlink()
    elif kind == "extra":
        (target.parent / "unexpected").write_bytes(b"extra")
    elif kind == "directory":
        (target.parent / "empty").rmdir()
    elif kind == "metadata":
        lancedb.connect(str(backup / "database")).open_table("metadata").update(
            where="id = 'a'", values={"metadataJson": "{}"})
    elif kind == "receipt":
        receipt.write_bytes(b"truncated")
    elif kind == "forged":
        body = json.loads(receipt.read_text())
        body["inventoryDigest"] = "f" * 64
        receipt.write_text(json.dumps(body))
    elif kind in {"symlink", "hardlink"}:
        target.unlink()
        try:
            if kind == "symlink":
                target.symlink_to(source / "private/companion.bin")
            else:
                os.link(source / "private/companion.bin", target)
        except OSError:
            pytest.skip("host volume does not support links")
    else:
        (source / "private/companion.bin").write_bytes(b"changed after review")
    with pytest.raises(ValueError, match="verified source backup"):
        execute("activate")
    assert read_generation(home / "plur1bus", "default") is None
    assert execute()["validated"]
    assert len(list(backups.iterdir())) == 2
    assert backup.is_dir()
    assert calls == ["first", "second"]
    assert execute("activate")["activated"]


def test_interrupted_backup_is_retained_without_receipt_or_provider(profile, monkeypatch):
    import shutil

    home, source, backups, calls, execute = profile
    original = shutil.copytree

    def interrupted(src, dst, *args, **kwargs):
        if Path(src) == source:
            Path(dst).mkdir()
            (Path(dst) / "incomplete").write_text("only some bytes")
            raise OSError("disk exhausted")
        return original(src, dst, *args, **kwargs)

    with monkeypatch.context() as m:
        m.setattr(shutil, "copytree", interrupted)
        with pytest.raises(OSError, match="exhausted"):
            execute()
    partial, = backups.iterdir()
    assert not (partial / "snapshot.json").exists() and not calls
    assert execute()["validated"]
    assert (partial / "database/incomplete").is_file()
    assert execute("activate")["activated"]


def test_publication_checks_backup_under_final_generation_lock(profile, monkeypatch):
    from plur1bus_hermes import generation

    home, _, backups, calls, execute = profile
    assert execute()["backupReused"] is False
    assert execute()["backupReused"] is True
    backup, = backups.iterdir()
    validate = generation._validate_complete

    def alter_after_validation(*args, **kwargs):
        result = validate(*args, **kwargs)
        (backup / "database/private/companion.bin").write_bytes(b"late corruption")
        return result

    monkeypatch.setattr(generation, "_validate_complete", alter_after_validation)
    with pytest.raises(ValueError, match="verified source backup"):
        execute("activate")
    assert read_generation(home / "plur1bus", "default") is None
    assert calls == ["first", "second"]


def test_idempotent_activation_still_honors_requested_backup_guard(profile):
    from plur1bus_hermes import generation

    home, _, backups, _, execute = profile
    execute()
    backup, = backups.iterdir()
    plan = json.loads((backup / "snapshot.json").read_text())["plan"]
    assert execute("activate")["activated"]

    def require_backup():
        raise ValueError("backup unavailable")

    with pytest.raises(ValueError, match="backup unavailable"):
        generation.activate_staged_generation(plan, home / "plur1bus", "default", {"embedding": TARGET},
                                              approved_plan_id=plan["planId"], verify_backup=require_backup)


def test_changes_during_copy_verification_prevent_provider_use(profile, monkeypatch):
    from plur1bus_hermes import retrieval_backup as backups_api

    _, _, _, calls, execute = profile
    original = backups_api._atomic_json

    def corrupt(path, data):
        original(path, data)
        (path.parent / "database/private/companion.bin").write_bytes(b"changed on disk")

    with monkeypatch.context() as m:
        m.setattr(backups_api, "_atomic_json", corrupt)
        with pytest.raises(ValueError, match="backup"):
            execute()
    assert calls == []
    assert not execute()["backupReused"]


def test_changes_to_source_during_backup_comparison_prevent_switch(profile, monkeypatch):
    from plur1bus_hermes import retrieval_backup as backups_api

    home, source, _, calls, execute = profile
    execute()
    original = backups_api._file_hash

    def change(path):
        result = original(path)
        if "retrieval-backups" in path.parts and path.name == "companion.bin":
            (source / "private/companion.bin").write_bytes(b"late change")
        return result

    monkeypatch.setattr(backups_api, "_file_hash", change)
    with pytest.raises(ValueError, match="backup"):
        execute("activate")
    assert read_generation(home / "plur1bus", "default") is None
    assert calls == ["first", "second"]
