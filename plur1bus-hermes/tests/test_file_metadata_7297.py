"""Replay Windows metadata differences on every host without weakening file ownership checks."""

from contextlib import contextmanager
import os
from pathlib import Path
from types import SimpleNamespace

import pytest

from plur1bus_hermes import obsidian_sync, tombstone


def test_scan_uses_the_file_link_count_even_if_directory_entries_report_zero(tmp_path, monkeypatch):
    workspace = tmp_path.resolve()
    note = workspace / "note.md"
    note.write_bytes(b"An ordinary note")
    linked = workspace / "other.md"
    linked.write_bytes(b"A hard link must stay excluded")
    os.link(linked, workspace / "linked.md")
    scan = os.scandir

    @contextmanager
    def windows_entries(directory):
        with scan(directory) as entries:
            if Path(directory) != workspace:
                yield entries
                return
            yield (SimpleNamespace(name=item.name, path=item.path, is_file=item.is_file,
                                   is_symlink=item.is_symlink, is_dir=item.is_dir,
                                   stat=lambda **options: SimpleNamespace(st_dev=0, st_ino=0, st_nlink=0))
                   for item in entries)

    with monkeypatch.context() as m:
        m.setattr(os, "scandir", windows_entries)
        result = obsidian_sync.changed_notes(workspace, {})
    assert [row["path"] for row in result] == ["note.md"]
    assert result.unreadable == 2


def _metadata(info, **changes):
    attrs = {k: getattr(info, k) for k in (
        "st_mode", "st_nlink", "st_dev", "st_ino", "st_mtime_ns", "st_ctime_ns", "st_size")}
    return SimpleNamespace(**{**attrs, **changes})


def test_registry_accepts_distinct_creation_and_change_times(tmp_path, monkeypatch):
    target = tmp_path / "registry.jsonl"
    target.write_bytes(b"{}\r\n")
    fstat = os.fstat

    # CPython on Windows can report a different ctime on the handle than on the path.
    def file_info(fd):
        info = fstat(fd)
        return _metadata(info, st_ctime_ns=info.st_ctime_ns + 1_000_000)

    with monkeypatch.context() as m:
        m.setattr(os, "fstat", file_info)
        assert tombstone._registry_text(target) == "{}\r\n"


def test_registry_rejects_change_to_open_file_even_when_size_and_path_are_unchanged(tmp_path, monkeypatch):
    target = tmp_path / "registry.jsonl"
    target.write_bytes(b"{}\r\n")
    fstat = os.fstat
    calls = 0

    def file_info(fd):
        nonlocal calls
        calls += 1
        info = fstat(fd)
        return _metadata(info, st_ctime_ns=info.st_ctime_ns + (1000 if calls > 1 else 0))

    with monkeypatch.context() as m:
        m.setattr(os, "fstat", file_info)
        with pytest.raises(ValueError, match="registry changed"):
            tombstone._registry_text(target)


def test_registry_refuses_a_different_file_even_if_both_stat_sources_are_stable(tmp_path, monkeypatch):
    target = tmp_path / "registry.jsonl"
    target.write_bytes(b"{}\r\n")
    fstat = os.fstat

    def other_file(fd):
        info = fstat(fd)
        return _metadata(info, st_ino=info.st_ino + 1)

    with monkeypatch.context() as m:
        m.setattr(os, "fstat", other_file)
        with pytest.raises(ValueError, match="registry changed"):
            tombstone._registry_text(target)


def test_cache_does_not_publish_a_revision_changed_during_lookup(tmp_path, monkeypatch):
    target = tmp_path / "registry.jsonl"
    target.write_bytes(b"{}\r\n")
    original = tombstone.fcntl.open_existing

    def changed(path):
        path.write_bytes(b"{}\r\n{}\r\n")
        return original(path)

    monkeypatch.setattr(tombstone.fcntl, "open_existing", changed)
    with pytest.raises(ValueError, match="registry changed"):
        tombstone._classify_registry_cached(target, "main")
    assert str(target) not in tombstone._registry_cache


def test_registry_rejects_reparse_point_metadata(tmp_path):
    target = tmp_path / "registry.jsonl"
    target.write_bytes(b"{}\r\n")
    with pytest.raises(ValueError, match="unsafe"):
        tombstone._regular_file(_metadata(target.lstat(), st_file_attributes=0x400))
