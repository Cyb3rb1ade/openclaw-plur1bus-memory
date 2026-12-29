"""Regression probes for native Hermes control-room and mirror writes."""

import hashlib
import json
import os
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from uuid import uuid4

import pytest

from plur1bus_hermes import obsidian_maintenance as maintenance
from plur1bus_hermes import obsidian_files as files
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.namespaces import binding_from_scope


def generate(base, agent="a", text="Next action"):
    return maintenance.generate_obsidian_control_room(
        base / "vault", agent, data_dir=base, metadata_rows=[], episodes=[], dreams=[],
        contradictions=[], open_threads=[{"text": text}],
    )


def control(base, name="Dashboard.md"):
    return base / "vault" / ".plur1bus" / "control-room" / name


def backups(base):
    return [path for path in (base / ".plur1bus-authority" / "legacy-exports").rglob("*") if path.is_file()]


def digest(data):
    return hashlib.sha256(data).hexdigest()


def old_control(base, *, agent="a"):
    dashboard = control(base)
    dashboard.parent.mkdir(parents=True)
    original = (f"---\ntags:\n  - plur1bus/control-room\nplur1bus_agent: {agent}\n---\n\n"
                f"# PLUR1BUS Control Room: {agent}\n\nGenerated: 2026-01-01T12:00:00Z\n"
                "\n## Counts\n\n- Memories: 12\n\n## Status\n\n## Categories\n").encode()
    dashboard.write_bytes(original)
    control(base, ".managed.json").write_text(json.dumps({"Dashboard.md": digest(original)}))
    return original


def block_note(base, *, agent="a", body="Old report\nSecond line", hash_body=None):
    control(base).parent.mkdir(parents=True, exist_ok=True)
    sha = digest((hash_body if hash_body is not None else body).encode())
    text = (f"\ufeff---\nplur1bus_agent: {agent}\nplur1bus_type: dashboard\nmy_field: 007 # keep\n---\n"
            "My own introduction\n"
            f'<!-- plur1bus:managed:start id="dashboard-control-room" version="4.2.18" hash="sha256:{sha}" -->\n'
            f"{body}\n<!-- plur1bus:managed:end -->\nMy own ending\n")
    data = text.replace("\n", "\r\n").encode()
    control(base).write_bytes(data)
    return data


def test_take_over_original_hermes_receipt_once_and_keep_private_copy(tmp_path):
    original = old_control(tmp_path)
    report = generate(tmp_path)
    assert report["legacyAdopted"] == 1 and report["unreadable"] == 0 and not report["conflicts"]
    assert original != control(tmp_path).read_bytes()
    copy, = backups(tmp_path)
    assert copy.read_bytes() == original and not copy.is_relative_to(tmp_path / "vault")
    if os.name != "nt":
        assert copy.stat().st_mode & 0o077 == 0
    assert generate(tmp_path)["legacyAdopted"] == 0
    assert backups(tmp_path) == [copy] and copy.read_bytes() == original


@pytest.mark.parametrize("hash_body", ["Old report\nSecond line", "Old report\nSecond line\n", "Old report\r\nSecond line"])
def test_verified_legacy_block_retains_bom_comments_crlf_and_user_text(tmp_path, hash_body):
    original = block_note(tmp_path, hash_body=hash_body)
    result = generate(tmp_path)
    assert result["legacyAdopted"] == 1
    path = control(tmp_path)
    updated = path.read_bytes()
    assert updated.startswith(original.split(b"<!--")[0]) and updated.endswith(b"My own ending\r\n")
    assert b"Old report" not in updated and b"\n" not in updated.replace(b"\r\n", b"")
    assert backups(tmp_path)[0].read_bytes() == original
    path.write_bytes(updated + b"Still mine\r\n")
    assert not generate(tmp_path)["conflicts"]
    assert path.read_bytes().endswith(b"My own ending\r\nStill mine\r\n")


@pytest.mark.parametrize("old,new", [
    (b"Old report", b"Added my own entry"),
    (b"hash=", b'hash="sha256:bad" hash='),
    (b"id=", b'id="other" id='),
    (b"plur1bus_agent: a", b"plur1bus_agent: a\r\nplur1bus_agent: b"),
    (b"plur1bus_type: dashboard", b"plur1bus_type: dashboard # keep this"),
    (b"managed:end", b"managed:other"),
    (b"My own ending", b"<!-- plur1bus:managed:end -->"),
])
def test_never_adopt_edited_or_ambiguous_legacy_blocks(tmp_path, old, new):
    altered = block_note(tmp_path).replace(old, new)
    control(tmp_path).write_bytes(altered)
    report = generate(tmp_path)
    assert str(control(tmp_path)) in report["conflicts"]
    assert control(tmp_path).read_bytes() == altered and not backups(tmp_path)


def test_tampering_with_managed_body_and_rehashing_cannot_bypass_external_receipt(tmp_path):
    generate(tmp_path)
    edited = block_note(tmp_path, body="My own entry with new hash")
    control(tmp_path, ".managed.json").write_text(json.dumps({"Dashboard.md": digest(edited)}))
    assert str(control(tmp_path)) in generate(tmp_path)["conflicts"]
    assert control(tmp_path).read_bytes() == edited and not backups(tmp_path)


def test_backup_blocked_never_replace_and_interrupted_takeover_is_retryable(tmp_path, monkeypatch):
    original = old_control(tmp_path)
    block = tmp_path / ".plur1bus-authority" / "legacy-exports"
    block.parent.mkdir(parents=True)
    block.write_text("occupied")
    result = generate(tmp_path)
    assert control(tmp_path).read_bytes() == original and result["errors"]
    assert control(tmp_path, "Open Threads.md").exists()
    block.unlink()
    real_write = files._atomic_json

    def fail_after_publication(path, value):
        if path.name == "Dashboard.md.json" and control(tmp_path).read_bytes() != original:
            raise OSError("interrupted after publication")
        return real_write(path, value)

    with monkeypatch.context() as m:
        m.setattr(files, "_atomic_json", fail_after_publication)
        assert generate(tmp_path)["errors"]
    assert control(tmp_path).read_bytes() != original
    result = generate(tmp_path)
    assert not result["conflicts"] and not result["errors"]
    assert [file.read_bytes() for file in backups(tmp_path)] == [original]


def test_edit_during_backup_is_not_replaced_and_never_adopted_on_retry(tmp_path, monkeypatch):
    original = old_control(tmp_path)
    real_copy = files.keep_legacy_copy

    def edit(*args, **kwargs):
        real_copy(*args, **kwargs)
        control(tmp_path).write_bytes(original + b"Mine")

    with monkeypatch.context() as m:
        m.setattr(files, "keep_legacy_copy", edit)
        assert str(control(tmp_path)) in generate(tmp_path)["conflicts"]
    assert str(control(tmp_path)) in generate(tmp_path)["conflicts"]
    assert control(tmp_path).read_bytes() == original + b"Mine"


def test_unreadable_file_preserves_old_state_and_other_views_refresh(tmp_path, monkeypatch):
    generate(tmp_path)
    original = control(tmp_path).read_bytes()
    real_read = files.read_existing

    def deny(path, **kwargs):
        if path == control(tmp_path):
            raise PermissionError("private file")
        return real_read(path, **kwargs)

    with monkeypatch.context() as m:
        m.setattr(files, "read_existing", deny)
        result = generate(tmp_path, text="Updated other view")
    assert result["unreadable"] == 1 and not result["conflicts"]
    assert control(tmp_path).read_bytes() == original
    assert "Updated other view" in control(tmp_path, "Open Threads.md").read_text()
    assert not generate(tmp_path)["conflicts"]


def test_another_agent_never_adopts_a_shared_vault_or_replaces_its_views(tmp_path):
    original = old_control(tmp_path, agent="a")
    other = generate(tmp_path, "b", "Private B")
    assert control(tmp_path).read_bytes() == original and not backups(tmp_path)
    assert all("agents" in Path(name).parts for name in other["files"])
    with ThreadPoolExecutor(2) as pool:
        jobs = [pool.submit(generate, tmp_path, name, f"Private {name}") for name in ("a", "b")]
        a, b = [work.result(timeout=10) for work in jobs]
    assert a["legacyAdopted"] == 1 and not b["legacyAdopted"]
    assert set(a["files"]).isdisjoint(b["files"])
    for report, own, foreign in ((a, "a", "b"), (b, "b", "a")):
        text = "\n".join(Path(name).read_text() for name in report["files"])
        assert f"Private {own}" in text and f"Private {foreign}" not in text


def card(agent="a", text="Original memory"):
    binding = binding_from_scope(agent)
    return {"id": str(uuid4()), "agentId": agent, "scopeKey": binding.scope_key,
            "scopeType": binding.scope_type, "aclBindings": binding.as_dict(),
            "content": text, "status": "active", "type": "fact", "createdAt": "2026-12-10T00:00:00Z"}


def mirror(domain, row):
    return domain.workspace_dir / "plur1bus" / "memories" / f"{row['id']}.md"


def test_mirror_replays_keep_verified_graph_links_and_protect_edits_in_either_endpoint(tmp_path):
    domain = Plur1busDomain(tmp_path, "a")
    a, b, c = card(), card(), card()
    for row in (a, b, c):
        domain._write_obsidian_note(row)
    link = lambda x, y: domain._update_graph_links(x["id"], y["id"], selector=domain._scope_selector())
    link(a, b)
    for src, target in ((a, b), (b, a)):
        domain._write_obsidian_note(src)
        assert target["id"] in mirror(domain, src).read_text()
    edited = mirror(domain, a).read_text().replace("Original memory", "My own edit")
    mirror(domain, a).write_text(edited)
    domain._write_obsidian_note(a)
    link(a, c)
    assert mirror(domain, a).read_text() == edited and a["id"] not in mirror(domain, c).read_text()
    manual_block = mirror(domain, b).read_text().replace("</section>", "My own task\n</section>")
    mirror(domain, b).write_text(manual_block)
    link(b, c)
    assert mirror(domain, b).read_text() == manual_block


def test_mirror_rejects_blocked_or_foreign_records_before_creating_any_file(tmp_path):
    domain = Plur1busDomain(tmp_path, "a")
    for row in (card("b"), {**card(), "status": "deleted"}, {**card(), "epistemicStatus": "disputed"},
                {**card(), "type": "critical", "confirmed": False}, {**card(), "expiresAt": 1},
                {**card(), "id": "../escape"}, card(text="Password: Aexperimental1234!")):
        domain._write_obsidian_note(row)
        assert not mirror(domain, row).exists()
    assert not domain.workspace_dir.exists()


def test_mirror_does_not_write_through_a_symlink_or_replace_an_unknown_file(tmp_path):
    domain = Plur1busDomain(tmp_path, "a")
    row = card()
    note = mirror(domain, row)
    note.parent.mkdir(parents=True)
    note.write_text("User-owned file")
    domain._write_obsidian_note(row)
    assert note.read_text() == "User-owned file"
    other = card()
    foreign = tmp_path / "foreign.md"
    foreign.write_text("Another user")
    try:
        mirror(domain, other).symlink_to(foreign)
    except OSError as error:
        pytest.skip(f"cannot create a symlink on this system: {error}")
    domain._write_obsidian_note(other)
    assert foreign.read_text() == "Another user"


def test_disabled_mirrors_stay_off_during_materialization_repair_but_other_repairs_continue(tmp_path):
    from unittest.mock import Mock
    from plur1bus_hermes.materialization_repair import repair_materialization
    domain = Plur1busDomain(tmp_path, "a", {"obsidianBridge": {"enabled": False}})
    row = {**card(), "vector": [0.2, 0.8]}
    domain._write_obsidian_note(row)
    assert not mirror(domain, row).exists()
    assert domain.maintain_obsidian()["skipped"] and not control(tmp_path).exists()
    table = Mock()
    table.search.return_value.where.return_value.limit.return_value.to_list.return_value = []
    domain._classify_materialized_memory = Mock()
    domain._metadata_rows_for_scope = Mock(return_value=[])
    domain._store_metadata = Mock()
    report = repair_materialization(domain, row, table)
    assert report["complete"] and "mirror" not in report["repaired"]
    assert not mirror(domain, row).exists()
    domain._store_metadata.assert_called_once()
    domain._classify_materialized_memory.assert_called_once()
    assert (domain.neo_dir / "memory-cognition.jsonl").exists()


def test_pending_legacy_publication_retries_when_the_old_file_is_still_present(tmp_path, monkeypatch):
    original = old_control(tmp_path)
    real_replace = files.replace_file

    def stop_before_replace(source, path):
        if path == control(tmp_path):
            raise OSError("interruption before replace")
        return real_replace(source, path)

    with monkeypatch.context() as m:
        m.setattr(files, "replace_file", stop_before_replace)
        assert generate(tmp_path)["errors"]
    assert control(tmp_path).read_bytes() == original
    assert generate(tmp_path)["legacyAdopted"] == 1
    assert control(tmp_path).read_bytes() != original
    assert [file.read_bytes() for file in backups(tmp_path)] == [original]


def test_doctor_predicts_pending_legacy_and_manual_conflicts_without_writes(tmp_path):
    def doctor():
        return maintenance.inspect_obsidian_control_room(tmp_path / "vault", "a", data_dir=tmp_path)

    assert doctor()["missing"] == 5
    assert list(tmp_path.iterdir()) == []
    original = old_control(tmp_path)
    path = control(tmp_path, "Open Threads.md")
    path.write_text("Private manual task")
    result = doctor()
    assert result["legacyReady"] == 1 and result["conflicts"] == 1 and result["missing"] == 3
    assert result["conflictFiles"] == ["Open Threads.md"]
    assert "Private" not in json.dumps(result) and str(tmp_path) not in json.dumps(result)
    assert not (tmp_path / ".plur1bus-authority").exists()
    assert control(tmp_path).read_bytes() == original
    report = generate(tmp_path)
    assert [Path(f).name for f in report["conflicts"]] == result["conflictFiles"]
    assert doctor()["ready"] == 4 and doctor()["conflicts"] == 1


def test_no_republication_or_receipt_write_when_views_are_unchanged(tmp_path, monkeypatch):
    stamps = iter(f"2026-12-19T10:{minute:02d}:00Z" for minute in range(20))
    monkeypatch.setattr(maintenance, "_utcnow", lambda: next(stamps))

    def inventory():
        return {p: (p.stat().st_ino, p.read_bytes()) for p in tmp_path.rglob("*") if p.is_file()}

    assert generate(tmp_path)["written"] == 5
    first = inventory()
    assert generate(tmp_path)["written"] == 0
    assert inventory() == first
    assert generate(tmp_path, text="Something changed")["written"] == 1
    changed = {p.name for p, before in first.items() if inventory()[p] != before}
    assert changed == {"Open Threads.md", "Open Threads.md.json"}


def test_legacy_manifest_cannot_authorize_a_user_document_with_an_unrelated_shape(tmp_path):
    old_control(tmp_path)
    task = control(tmp_path, "Open Threads.md")
    task.write_text("Do not wipe my own checklist")
    manifest = control(tmp_path, ".managed.json")
    manifest.write_text(json.dumps({**json.loads(manifest.read_text()), task.name: digest(task.read_bytes())}))
    assert str(task) in generate(tmp_path)["conflicts"]
    assert task.read_text() == "Do not wipe my own checklist"


def test_user_and_chat_scopes_do_not_publish_to_a_profile_vault(tmp_path):
    domain = Plur1busDomain(tmp_path, "a")
    for scope in ({"scopeType": "user", "platform": "telegram", "user": "u"},
                  {"scopeType": "chat", "platform": "telegram", "chat": "group"}):
        binding = binding_from_scope("a", scope)
        row = {**card(), "scopeKey": binding.scope_key, "scopeType": binding.scope_type,
               "aclBindings": binding.as_dict(), "ownerUser": binding.user, "chatScope": binding.chat,
               "ownerPlatform": binding.platform}
        domain._write_obsidian_note(row)
    assert not list(domain.workspace_dir.rglob("*.md"))
