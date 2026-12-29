"""Private vector discovery and optional verified graph mirrors use the same writer."""
import json
from uuid import UUID

import lancedb
import pytest

from plur1bus_hermes.domain import Plur1busDomain


def card(domain, n, vector=None, **extra):
    scope = domain._scope_selector()
    return {"id": str(UUID(int=n)), "agentId": domain.agent_id, "scopeKey": scope.scope_key,
            "aclBindings": scope.acl_bindings, "scopeType": scope.scope_type, "ownerUser": "",
            "type": "observation", "confirmed": False, "status": "active", "epistemicStatus": "observed",
            "memoryKind": "memory", "sourceRole": "user", "expiresAt": 0,
            "createdAt": "2026-12-17T00:00:00Z", "content": f"private text {n}",
            "vector": vector or [1.0, 0.01 * n], **extra}


def setup(tmp_path, level="alive", threshold=.9, **opts):
    workspace = tmp_path / "profiles/eva/workspace"
    workspace.mkdir(parents=True)
    config = {"semanticLens": {"enabled": True, **opts},
              "experience": {"level": level}, "obsidianBridge": {"enabled": True,
              "workspaces": [{"agentId": "eva", "path": str(workspace)}],
              "graphLinks": {"semanticThreshold": threshold}}}
    domain = Plur1busDomain(tmp_path, "eva", config, embedding_fingerprint="fixture")
    data = [card(domain, 1, [1.0, 0.0]), card(domain, 2, [.95, .31]), card(domain, 3, [.8, -.6])]
    others = [card(domain, n, **extra) for n, extra in enumerate((
        {"memoryKind": "reminder"}, {"memoryKind": "wiki"}, {"agentId": "foreign"},
        {"sourceRole": "wiki"}, {"type": "person"}, {"expiresAt": 1},
    ), start=4)]
    table = lancedb.connect(str(domain._metadata_path)).create_table("memories", data=data + others)
    for item in data:
        assert domain._write_obsidian_note(item) == "written"
    return domain, table, [item["id"] for item in data]


def target(domain, identifier):
    return domain.workspace_dir / "plur1bus/memories" / (identifier + ".md")


def published(domain):
    return domain.workspace_dir / ".plur1bus/link-index.json"


def checkpoint(domain):
    return next((domain.data_dir / "_semantic-lens").glob("*.links.json"))


def test_alive_exports_only_unique_owned_ids_and_respects_threshold_without_changing_lens(tmp_path):
    domain, table, ids = setup(tmp_path)
    first = domain.rebuild_indexes(table)
    assert first["complete"] and first["vaultLinks"]["written"]
    assert first["privateLens"]["memories"] == 3
    index = published(domain)
    raw = index.read_text()
    assert "private text" not in raw and "vector" not in raw
    assert str(domain.workspace_dir) not in raw
    assert json.loads(raw)["agentId"] == "eva"
    assert set(json.loads(raw)["entries"]) == set(ids)
    assert json.loads(raw)["entries"][ids[0]]["links"] == [ids[1]]
    assert ids[1] in target(domain, ids[0]).read_text()
    assert ids[2] not in target(domain, ids[0]).read_text()
    assert ids[0] in target(domain, ids[1]).read_text()
    assert ids[2] in domain._reactivation_ids({ids[0]})
    previous = (index.stat().st_mtime_ns, target(domain, ids[0]).stat().st_mtime_ns)
    second = domain.rebuild_indexes(table)
    assert second["complete"] and not second["vaultLinks"]["written"]
    assert previous == (index.stat().st_mtime_ns, target(domain, ids[0]).stat().st_mtime_ns)
    domain.config["obsidianBridge"]["graphLinks"]["semanticDiscovery"] = {"threshold": .99}
    changed = domain.rebuild_indexes(table)
    assert changed["complete"] and changed["vaultLinks"]["written"]
    assert not json.loads(index.read_text())["entries"][ids[0]]["links"]
    assert ids[1] not in target(domain, ids[0]).read_text()


@pytest.mark.parametrize("case", ["lower_level", "no_vault", "dry_run", "opt_out", "disabled_bridge"])
def test_private_lens_does_not_depend_on_vault_permission(tmp_path, case):
    domain, table, ids = setup(tmp_path, level="accurate" if case == "lower_level" else "alive")
    bridge = domain.config["obsidianBridge"]
    if case == "no_vault":
        bridge.pop("workspaces")
    elif case == "dry_run":
        bridge["dryRun"] = True
    elif case == "opt_out":
        bridge["graphLinks"]["semanticDiscovery"] = {"enabled": False}
    elif case == "disabled_bridge":
        bridge["enabled"] = False
    assert domain.rebuild_indexes(table)["complete"]
    assert domain._semantic_lens_ids({ids[0]})
    assert not published(domain).exists()
    assert ids[1] not in target(domain, ids[0]).read_text()


def test_configured_vault_links_can_run_with_private_lens_disabled(tmp_path):
    domain, table, ids = setup(tmp_path, enabled=False)
    result = domain.rebuild_indexes(table)
    assert result["vaultLinks"]["written"] and not result["privateLens"]["written"]
    assert published(domain).is_file()
    assert not domain._semantic_lens_ids({ids[0]})


@pytest.mark.parametrize("kind", ["vector", "search", "changed-writer"])
def test_incomplete_scan_never_discards_a_previous_link_or_publishes_partial_state(tmp_path, monkeypatch, kind):
    domain, table, ids = setup(tmp_path)
    assert domain.rebuild_indexes(table)["complete"]
    index = published(domain)
    previous = (index.read_bytes(), target(domain, ids[0]).read_bytes())
    prior = json.loads(checkpoint(domain).read_text())["entries"]
    original = table.search
    if kind == "vector":
        table.update(where=f"id = '{ids[0]}'", values={"vector": [0.0, 0.0]})
    else:
        table.update(where=f"id = '{ids[0]}'", values={"vector": [.85, .1]})
        changed = False

        def fail(*args, **kwargs):
            nonlocal changed
            if args and not changed:
                changed = True
                if kind == "search":
                    raise RuntimeError("provider detail")
                table.add([card(domain, 12)])
            return original(*args, **kwargs)

        monkeypatch.setattr(table, "search", fail)
    report = domain.rebuild_indexes(table)
    assert not report["complete"] and report["privateLens"]["errors"] >= 1
    assert previous == (index.read_bytes(), target(domain, ids[0]).read_bytes())
    assert json.loads(checkpoint(domain).read_text())["entries"][ids[0]]["similar"] == prior[ids[0]]["similar"]
    assert "provider detail" not in json.dumps(report)


def test_incomplete_next_page_cannot_drop_previous_links(tmp_path):
    domain, table, ids = setup(tmp_path, maxPerRun=2)
    assert not domain.rebuild_indexes(table)["complete"]
    assert not published(domain).exists()
    assert domain.rebuild_indexes(table)["complete"]
    before = published(domain).read_bytes()
    table.add([card(domain, n) for n in (11, 12, 13)])
    report = domain.rebuild_indexes(table)
    assert not report["complete"] and report["privateLens"]["deferred"] == 1
    assert published(domain).read_bytes() == before
    assert domain.rebuild_indexes(table)["complete"]
    # Cards with no authoritative Hermes mirror cannot become link targets.
    assert set(json.loads(published(domain).read_text())["entries"]) == set(ids)


@pytest.mark.parametrize("kind", ["edited", "foreign", "unowned-index", "changed-source"])
def test_foreign_or_edited_graph_content_is_never_replaced(tmp_path, kind):
    domain, table, ids = setup(tmp_path)
    index = published(domain)
    mirror = target(domain, ids[1])
    if kind == "unowned-index":
        index.parent.mkdir(exist_ok=True)
        index.write_bytes(b'{"agentId":"other","unowned":"hands off"}')
    elif kind == "foreign":
        mirror.write_text(mirror.read_text().replace("agent: eva", "agent: other"))
    elif kind == "edited":
        mirror.write_bytes(mirror.read_bytes() + b"MY NOTES")
    else:
        table.update(where=f"id = '{ids[1]}'", values={"content": "externally changed"})
    before = {path: path.read_bytes() for path in domain.workspace_dir.rglob("*") if path.is_file()}
    result = domain.rebuild_indexes(table)
    assert result["privateLens"]["complete"]
    assert not result["complete"] and result["vaultLinks"]["errors"] >= 1
    assert before == {path: path.read_bytes() for path in domain.workspace_dir.rglob("*") if path.is_file()}


def test_direct_capture_excludes_foreign_kinds_and_honors_disabled_links(tmp_path):
    domain, table, ids = setup(tmp_path)
    domain.config["obsidianBridge"]["graphLinks"]["enabled"] = False
    for kind in ("wiki", "reminder"):
        domain._build_graph_edges(card(domain, 21, memoryKind=kind), table)
    assert not (domain.neo_dir / "memory-graph.jsonl").exists()
    domain._build_graph_edges(card(domain, 1, [1.0, 0.0]), table)
    edges = domain._read_jsonl(domain.neo_dir / "memory-graph.jsonl")
    assert edges and {e["target"] for e in edges} <= set(ids[1:])
    assert ids[1] not in target(domain, ids[0]).read_text()


def test_lens_timeout_keeps_already_collected_candidates(tmp_path, monkeypatch):
    from plur1bus_hermes import domain as implementation
    domain, _, _ = setup(tmp_path)
    fake = {"memoryToCommunity": {"root": "c"}, "communities": {"c": {"members": ["first", "second"]}}}
    monkeypatch.setattr(type(domain._agent_lens), "index", lambda *_: fake)
    monkeypatch.setattr(type(domain.experience), "enabled", lambda *_a, **_kw: True)
    values = iter([1.0, 1.001, 1.09])
    monkeypatch.setattr(implementation.time, "monotonic", lambda: next(values, 1.1))
    assert domain._semantic_lens_ids({"root"}) == {"first"}


def test_legacy_scoped_graph_writer_cannot_overwrite_unowned_index_or_ignore_dry_run(tmp_path):
    from types import SimpleNamespace
    table = SimpleNamespace(create_index=lambda **_: None)
    domain = Plur1busDomain(tmp_path, "eva")
    index = published(domain)
    index.parent.mkdir(parents=True)
    index.write_bytes(b'{"unverified":"keep this"}')
    report = domain.rebuild_indexes(table)
    assert index.read_bytes() == b'{"unverified":"keep this"}'
    assert report["vaultLinks"]["errors"] == 1
    assert not (index.parent / "semantic-lens-index.json").exists()
    index.unlink()
    domain.config["obsidianBridge"] = {"enabled": True, "dryRun": True}
    assert not domain.rebuild_indexes(table)["vaultLinks"]["written"]
    assert not index.exists()


def test_no_authoritative_mirror_leaves_last_index_intact(tmp_path):
    domain, table, ids = setup(tmp_path)
    assert domain.rebuild_indexes(table)["complete"]
    before = published(domain).read_bytes()
    for key in ids:
        target(domain, key).unlink()
    assert not domain.rebuild_indexes(table)["vaultLinks"]["written"]
    assert published(domain).read_bytes() == before


def test_repeated_search_failures_do_not_starve_other_changed_rows(tmp_path, monkeypatch):
    domain, table, ids = setup(tmp_path, maxPerRun=1)
    original = table.search

    def broken(*args, **kwargs):
        if args and args[0][1] == 0.0:
            raise RuntimeError("first row temporarily unavailable")
        return original(*args, **kwargs)

    monkeypatch.setattr(table, "search", broken)
    for _ in range(3):
        assert not domain.rebuild_indexes(table)["complete"]
        assert not published(domain).exists()
    entries = json.loads(checkpoint(domain).read_text())["entries"]
    assert all(entries[key].get("hash") and not entries[key].get("retry") for key in ids[1:])
    monkeypatch.setattr(table, "search", original)
    assert domain.rebuild_indexes(table)["complete"]


def test_graph_configuration_cannot_expand_explicit_discovery_budget(tmp_path):
    domain, table, _ = setup(tmp_path, maxPerRun=150)
    domain.config["obsidianBridge"]["graphLinks"]["semanticDiscovery"] = {"maxPerRun": 1}
    first = domain.rebuild_indexes(table)
    assert not first["complete"] and first["privateLens"]["processed"] == 1


def test_discovery_preserves_existing_direct_links_and_manual_disable(tmp_path):
    domain, table, ids = setup(tmp_path)
    domain._update_graph_links(ids[0], ids[1], selector=domain._scope_selector())
    assert domain.rebuild_indexes(table)["complete"]
    domain.config["obsidianBridge"]["graphLinks"]["semanticThreshold"] = .99
    assert domain.rebuild_indexes(table)["complete"]
    assert ids[1] in target(domain, ids[0]).read_text()
    assert ids[0] in target(domain, ids[1]).read_text()
    assert not json.loads(published(domain).read_text())["entries"][ids[0]]["links"]


@pytest.mark.parametrize("threshold", [None, False, "0.5", -0.1, 1.2])
def test_bad_export_threshold_is_reported_without_disabling_the_private_lens(tmp_path, threshold):
    domain, table, ids = setup(tmp_path, threshold=threshold)
    report = domain.rebuild_indexes(table)
    assert not report["complete"] and report["vaultLinks"]["errors"] == 1
    assert report["privateLens"]["complete"] and domain._semantic_lens_ids({ids[0]})
    assert not published(domain).exists()
    assert ids[1] not in target(domain, ids[0]).read_text()


def test_alive_promotes_a_missing_graph_section_using_the_default_threshold(tmp_path):
    domain, table, ids = setup(tmp_path)
    domain.config["obsidianBridge"].pop("graphLinks")
    report = domain.rebuild_indexes(table)
    assert report["complete"] and report["vaultLinks"]["written"]
    entries = json.loads(published(domain).read_text())["entries"]
    assert entries[ids[0]]["links"] == ids[1:]
