"""Safe native memory mirror creation, replay and graph-section refresh."""

from __future__ import annotations

import json
from pathlib import Path
import re

from .obsidian_files import OwnershipConflict, VaultFiles, digest
from .validation import safe_agent_id, safe_memory_id, safe_type

_START = '<section id="graph-links">\n'
_END = "\n</section>\n"
_EMPTY = "<!-- PLUR1BUS managed graph links -->"
_LINK = re.compile(r"- \[\[plur1bus/memories/([a-f0-9-]{36})\|\1\]\]")


def _links(text: str, agent: str, identifier: str) -> tuple[str, set[str]]:
    """Only the single, terminal, machine-generated graph section may be changed."""
    if (not text.startswith(f"---\nid: {identifier}\nagent: {agent}\n")
            or text.count('<section id="graph-links">') != 1 or text.count("</section>") != 1
            or _START not in text or not text.endswith(_END)):
        raise OwnershipConflict("ambiguous Obsidian graph block")
    prefix, block = text[:-len(_END)].split(_START)
    links = set()
    if block != _EMPTY:
        for line in block.split("\n"):
            link = _LINK.fullmatch(line)
            if not link or safe_memory_id(link[1]) in links:
                raise OwnershipConflict("edited Obsidian graph block")
            links.add(link[1])
    return prefix, links


def _render(prefix: str, links: set[str]) -> bytes:
    body = "\n".join(f"- [[plur1bus/memories/{value}|{value}]]" for value in sorted(links)) or _EMPTY
    return (prefix + _START + body + _END).encode("utf-8")


def _target(vault, identifier):
    return vault.inspect(vault.workspace / "plur1bus" / "memories" / f"{identifier}.md")


def _prefix(agent, identifier, record):
    category = safe_type(record.get("type", "observation"))
    created = str(record.get("createdAt") or "")
    if len(created) > 80 or "\n" in created or "\r" in created:
        raise ValueError("invalid Obsidian mirror creation timestamp")
    return (
        f"---\nid: {identifier}\nagent: {agent}\nstatus: active\n"
        f"type: {category}\ncreated: {created}\ntags:\n  - plur1bus/memory\n"
        f"  - plur1bus/agent/{agent}\n---\n\n{record.get('content') or ''}\n\n"
    )


def mirror_digest(agent, identifier, record):
    """Hash a reproducible mirror header and body without retaining either in an index."""
    from .critical import classify_critical

    if (not record.get("content") or record.get("type") == "zugang_passwort"
            or classify_critical(str(record["content"]), {})["suppressContent"]):
        return None
    return digest(_prefix(agent, identifier, record).encode("utf-8"))


def write_memory_mirror(workspace: Path, agent_id: str, record: dict, *, data_dir: Path,
                        repair: bool = False) -> str:
    """Refresh only verified mirrors, preserving a valid graph section. Repair never replaces."""
    agent = safe_agent_id(agent_id)
    identifier = safe_memory_id(record["id"])
    prefix = _prefix(agent, identifier, record)
    vault = VaultFiles(workspace, agent, data_dir)
    with vault.locked():
        target = _target(vault, identifier)
        links = set()
        if target.raw is not None:
            if target.legacy:
                # No digest existed on pre-upgrade mirrors. Only a byte-exact reproduction
                # from the authoritative record plus its empty generated block proves ownership.
                if target.raw != _render(prefix, set()):
                    raise OwnershipConflict("unverified legacy memory mirror")
            else:
                _old_prefix, links = _links(target.raw.decode("utf-8"), agent, identifier)
        output = _render(prefix, links)
        if repair and target.raw is not None and target.raw != output:
            raise OwnershipConflict("repair cannot replace an existing Obsidian mirror")
        return "written" if target.publish(output) else "unchanged"


def update_memory_links(workspace: Path, agent_id: str, source: str, target: str, *, data_dir: Path) -> None:
    """Verify both endpoints before publishing either half of an idempotent graph link."""
    agent = safe_agent_id(agent_id)
    source, target = safe_memory_id(source), safe_memory_id(target)
    if source == target:
        return
    vault = VaultFiles(workspace, agent, data_dir)
    with vault.locked():
        changes = []
        for identifier, linked in ((source, target), (target, source)):
            note = _target(vault, identifier)
            if note.raw is None or note.legacy:
                return
            prefix, links = _links(note.raw.decode("utf-8"), agent, identifier)
            if linked not in links:
                changes.append((note, _render(prefix, links | {linked})))
        for note, data in changes:
            note.publish(data)


def publish_graph_links(domain, selector, entries, mirror_hashes):
    """Export only current, verified private mirrors, leaving unrelated links untouched."""
    vault = VaultFiles(domain.workspace_dir, selector.agent_id, domain.data_dir)
    stamp = {"version": "1", "agentId": selector.agent_id, "scopeKey": selector.scope_key,
             "source": "semantic-discovery"}
    with vault.locked():
        index = vault.inspect(vault.workspace / ".plur1bus/link-index.json")
        if index.legacy:
            raise OwnershipConflict("unknown link index owner")
        previous = {}
        if index.raw is not None:
            old = json.loads(index.raw)
            if (not isinstance(old, dict) or not isinstance(old.get("entries"), dict)
                    or any(old.get(key) != value for key, value in stamp.items())):
                raise OwnershipConflict("foreign link index")
            previous = old["entries"]
        # Check all endpoints before the first write. Absent mirrors are never created here.
        mirrors = {}
        for key, expected in mirror_hashes.items():
            note = _target(vault, key)
            if note.raw is None or note.legacy:
                continue
            prefix, links = _links(note.raw.decode("utf-8"), selector.agent_id, key)
            if digest(prefix.encode("utf-8")) != expected:
                raise OwnershipConflict("stale source mirror")
            mirrors[key] = links
        if not mirrors:
            return {"written": False, "mirrors": 0, "updated": 0, "errors": 0, "reason": "no-mirrors"}
        output, changes = {}, []
        for key, links in mirrors.items():
            similar = {peer for peer in entries[key]["vault"] if peer in mirrors and peer != key}
            direct = links.difference(previous.get(key, {}).get("managed", ()))
            output[key] = {"links": sorted(similar), "managed": sorted(similar - direct)}
            if links != direct | similar:
                changes.append((key, direct | similar))
        payload = json.dumps({**stamp, "entries": output}, sort_keys=True, separators=(",", ":")).encode()
        if len(payload) > 1_000_000:
            raise ValueError("link index exceeds size limit")
        for key, next_links in changes:
            note = _target(vault, key)
            if note.raw is None or note.legacy:
                raise OwnershipConflict("missing source mirror")
            prefix, current = _links(note.raw.decode("utf-8"), selector.agent_id, key)
            if current != mirrors[key] or digest(prefix.encode("utf-8")) != mirror_hashes[key]:
                raise OwnershipConflict("changed source mirror")
            note.publish(_render(prefix, next_links))
        changed = index.publish(payload)
        return {"written": changed or bool(changes), "mirrors": len(mirrors), "updated": len(changes), "errors": 0}


def publish_scoped_graph(data_dir, workspace, selector, adjacency, membership, communities, generated):
    """Keep the legacy graph-only API scoped and subject to the same file receipts."""
    vault = VaultFiles(workspace, selector.agent_id, data_dir)
    stamp = {"agentId": selector.agent_id, "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
             "generatedAt": generated, "source": "graph-journal"}
    documents = {
        "semantic-lens-index.json": {"version": 1, "workspaceId": selector.agent_id,
                                     "memoryToCommunity": membership, "communities": communities},
        "link-index.json": {"version": "1", "entries": {
            key: {"links": sorted(peers)} for key, peers in adjacency.items()
        }},
    }
    with vault.locked():
        changes = []
        for name, data in documents.items():
            target = vault.inspect(vault.workspace / ".plur1bus" / name)
            if target.legacy:
                raise OwnershipConflict("unverified graph index")
            if target.raw is not None:
                previous = json.loads(target.raw)
                if (not isinstance(previous, dict) or previous.get("source") != stamp["source"]
                        or previous.get("scopeKey") != selector.scope_key):
                    raise OwnershipConflict("foreign graph index")
                if all(previous.get(k) == v for k, v in data.items()):
                    continue
            output = json.dumps({**stamp, **data}, sort_keys=True, separators=(",", ":")).encode()
            if len(output) > 1_000_000:
                raise ValueError("scoped graph index exceeds size limit")
            changes.append((target, output))
        for target, output in changes:
            target.publish(output)
        return {"written": bool(changes), "errors": 0}
