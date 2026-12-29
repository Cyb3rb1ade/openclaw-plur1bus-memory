"""Publish only the five native Hermes control-room views, respecting user-owned content."""

from __future__ import annotations

import logging
from pathlib import Path
import re

from . import obsidian_files as files
from .generation import _atomic_json
from .obsidian_files import OwnershipConflict, VaultFiles, checked_path, digest, read_object
from .validation import safe_agent_id

LOGGER = logging.getLogger(__name__)
_VIEWS = {
    "Dashboard.md": ("dashboard-control-room", "dashboard"),
    "Open Threads.md": ("task-overview", "task"),
    "Contradictions.md": ("conflict-report", "conflict_report"),
    "Weekly Synthesis.md": ("weekly-synthesis", "weekly_synthesis"),
}
_MARKER = re.compile(r"<!--\s*plur1bus:managed:", re.I)
_BLOCK = re.compile(
    r'^<!-- plur1bus:managed:start id="([^"]+)" version="[0-9.]+" hash="sha256:([0-9a-f]{64})" -->\r?\n'
    r'(.*?)\r?\n<!-- plur1bus:managed:end -->(?=\r?$)', re.M | re.S,
)
_HEADER = re.compile(r"^\ufeff?---\r?\n(.*?)^---\r?\n", re.M | re.S)


def _block(raw: bytes, agent: str, name: str):
    """Return an unambiguous, verified section. The surrounding text remains the user's."""
    text = raw.decode("utf-8")
    header = _HEADER.match(text)
    section = _BLOCK.search(text)
    block_id, kind = _VIEWS[name]
    if (not header or not section or section.start() < header.end() or section[1] != block_id
            or len(_MARKER.findall(text)) != 2):
        raise OwnershipConflict("unverified managed section")
    # Never silently reinterpret comments, aliases, duplicates or continued owner fields.
    keys = re.findall(r"""(?im)^[ \t]*["']?(plur1bus_agent|agentId|agent|plur1bus_type)["']?[ \t]*:(.*)$""",
                      header[1].replace("\r\n", "\n"))
    if (len(keys) != 2 or ("plur1bus_type", " " + kind) not in keys
            or not any(key in {"agentId", "plur1bus_agent"} and value == " " + agent for key, value in keys)):
        raise OwnershipConflict("unverified Obsidian view owner")
    body = section[3].replace("\r\n", "\n").strip("\n")
    if not any(digest((candidate + tail).encode()) == section[2]
               for candidate in (body, body.replace("\n", "\r\n")) for tail in ("", "\n")):
        raise OwnershipConflict("managed checksum changed")
    return text, section


def _block_proof(raw: bytes, agent: str, name: str) -> str:
    _, section = _block(raw, agent, name)
    return digest(section[0].replace("\r\n", "\n").encode())


def _render(agent: str, name: str, content: str, original: bytes | None) -> bytes:
    block_id, kind = _VIEWS[name]
    body = _MARKER.sub(lambda m: "&lt;" + m[0][1:], content.replace("\r\n", "\n")).strip("\n")
    marker = (f'<!-- plur1bus:managed:start id="{block_id}" version="7.29.7" hash="sha256:{digest(body.encode())}" -->\n'
              f"{body}\n<!-- plur1bus:managed:end -->")
    if original is None:
        return (f"---\ntags:\n  - plur1bus/control-room\nplur1bus_agent: {agent}\n"
                f"plur1bus_type: {kind}\n---\n\n{marker}\n").encode()
    text, section = _block(original, agent, name)
    eol = "\r\n" if "\r\n" in section[0] else "\n"
    if name in {"Dashboard.md", "Weekly Synthesis.md"} and 'version="7.29.7"' in section[0].splitlines()[0]:
        # Rebuilding a view should not churn the vault just to renew its display timestamp.
        stamp = re.compile(r"(?m)^Generated: [0-9T:.+Z-]+$")
        if stamp.sub("", section[3].replace("\r\n", "\n"), count=1) == stamp.sub("", body, count=1):
            return original
    return (text[:section.start()] + marker.replace("\n", eol) + text[section.end():]).encode()


def _legacy_owner(directory: Path, manifest: dict) -> str | None:
    """Pre-upgrade Hermes bound the agent only in Dashboard.md and Memories.base."""
    owners = set()
    for name, pattern in (("Dashboard.md", r"^plur1bus_agent: ([a-zA-Z0-9_-]+)$"),
                          ("Memories.base", r'file.hasTag\("plur1bus/agent/([a-zA-Z0-9_-]+)"\)')):
        if name not in manifest:
            continue
        try:
            raw = files.read_existing(checked_path(directory, name))
            if raw and digest(raw) == manifest[name]:
                owners.update(re.findall(pattern, raw.decode("utf-8").replace("\r\n", "\n"), re.M))
        except (OSError, ValueError) as error:
            LOGGER.debug("Unreadable legacy owner hint (%s)", type(error).__name__)
    if len(owners) > 1:
        raise OwnershipConflict("ambiguous legacy control-room ownership")
    return safe_agent_id(owners.pop()) if owners else None


def _control_room(vault: VaultFiles, *, preview: bool = False) -> tuple[Path, dict]:
    directory = checked_path(vault.workspace, ".plur1bus", "control-room")
    owner_path = checked_path(vault.receipts, "control-room-owner.json")
    owner = read_object(owner_path)
    if not owner and not owner_path.exists():
        manifest = read_object(checked_path(directory, ".managed.json"))
        agent = _legacy_owner(directory, manifest)
        if manifest and not agent:
            # No remaining authenticated dashboard or base can vouch for the other old files.
            raise OwnershipConflict("unproven legacy control-room owner")
        owner = {"agentId": agent or vault.owner, "workspace": vault.key, "legacy": manifest}
        if not preview:
            _atomic_json(owner_path, owner)
    if (owner.get("workspace") != vault.key or not isinstance(owner.get("legacy"), dict)
            or not owner.get("agentId")):
        raise OwnershipConflict("invalid control-room ownership")
    if owner["agentId"] != vault.owner:
        # Preserve the original exported links. Other agents get a disjoint view directory.
        return checked_path(directory, "agents", vault.owner + "-" + digest(vault.owner.encode())[:10]), {}
    return directory, owner["legacy"]


def _original_hermes_view(name: str, agent: str, raw: bytes) -> bool:
    """A matching legacy digest is usable only for one of the old native layouts."""
    text = raw.decode("utf-8").replace("\r\n", "\n")
    starts = {
        "Dashboard.md": (f"---\ntags:\n  - plur1bus/control-room\nplur1bus_agent: {agent}\n---\n\n"
                         f"# PLUR1BUS Control Room: {agent}\n\nGenerated: "),
        "Memories.base": ("filters:\n  and:\n    - 'file.hasTag(\"plur1bus/memory\")'\n"
                          f"    - 'file.hasTag(\"plur1bus/agent/{agent}\")'\nviews:\n"),
        "Open Threads.md": "---\ntags:\n  - plur1bus/control-room\n---\n\n# Open Threads\n",
        "Contradictions.md": "# Contradictions Requiring Review\n",
        "Weekly Synthesis.md": "# Weekly Memory Synthesis\n\nGenerated: ",
    }
    return text.startswith(starts[name]) and not _MARKER.search(text)


def _inspect_view(vault: VaultFiles, directory: Path, name: str, legacy: dict):
    if name not in _VIEWS and name != "Memories.base":
        raise ValueError("unknown Obsidian control-room target")

    def proof(data):
        return _block_proof(data, vault.owner, name) if name in _VIEWS else digest(data)

    target = vault.inspect(directory / name, block_proof=proof)
    original = target.raw
    if target.legacy:
        if name in legacy:
            if legacy[name] != digest(original) or not _original_hermes_view(name, vault.owner, original):
                raise OwnershipConflict("edited legacy Hermes view")
            original = None
        elif name == "Memories.base":
            raise OwnershipConflict("unverified legacy Base")
        else:
            _block(original, vault.owner, name)
    return target, original


def _refresh(vault: VaultFiles, directory: Path, name: str, content: str, legacy: dict):
    target, original = _inspect_view(vault, directory, name, legacy)
    if name == "Memories.base":
        output = content.encode("utf-8")
        return target, output, digest(output)
    output = _render(vault.owner, name, content, original)
    return target, output, _block_proof(output, vault.owner, name)


def inspect_obsidian_control_room(workspace_dir: Path, agent_id: str, *, data_dir: Path | None = None) -> dict:
    """Predict the next writer's decisions without creating a lock, directory, receipt or copy."""
    names = (*_VIEWS, "Memories.base")
    result = {"ready": 0, "missing": 0, "legacyReady": 0, "conflicts": 0, "unreadable": 0,
              "conflictFiles": [], "unreadableFiles": []}
    try:
        vault = VaultFiles(workspace_dir, safe_agent_id(agent_id), data_dir)
        directory, legacy = _control_room(vault, preview=True)
    except OwnershipConflict:
        return {**result, "conflicts": len(names), "conflictFiles": list(names)}
    except (OSError, ValueError) as error:
        LOGGER.debug("Obsidian control-room inspection unavailable (%s)", type(error).__name__)
        return {**result, "unreadable": len(names), "unreadableFiles": list(names)}
    for name in names:
        try:
            target, _ = _inspect_view(vault, directory, name, legacy)
            result["missing" if target.raw is None else "legacyReady" if target.legacy else "ready"] += 1
        except OwnershipConflict:
            result["conflicts"] += 1
            result["conflictFiles"].append(name)
        except (OSError, ValueError) as error:
            LOGGER.debug("Obsidian view inspection unavailable (%s)", type(error).__name__)
            result["unreadable"] += 1
            result["unreadableFiles"].append(name)
    return result


def publish_views(vault: VaultFiles, views: dict[str, str]) -> dict:
    """Separate expected conflicts, unreadable files and actual publication failures."""
    result = {"files": [], "written": 0, "conflicts": [], "errors": [], "legacyAdopted": 0, "unreadable": 0}
    with vault.locked():
        try:
            directory, legacy = _control_room(vault)
        except OwnershipConflict:
            result["conflicts"].append(str(vault.workspace / ".plur1bus" / "control-room"))
            return result
        except (OSError, ValueError) as error:
            LOGGER.warning("Obsidian control-room identity unavailable (%s)", type(error).__name__)
            result["unreadable"] = 1
            return result
        for name, content in views.items():
            path = str(directory / name)
            try:
                target, output, proof = _refresh(vault, directory, name, content, legacy)
            except OwnershipConflict:
                result["conflicts"].append(path)
                continue
            except (OSError, ValueError) as error:
                LOGGER.warning("Obsidian view unreadable (%s)", type(error).__name__)
                result["unreadable"] += 1
                continue
            try:
                result["written"] += int(target.publish(output, proof=proof))
                result["legacyAdopted"] += int(target.legacy)
                result["files"].append(path)
            except OwnershipConflict:
                result["conflicts"].append(path)
            except (OSError, ValueError) as error:
                LOGGER.warning("Obsidian view publication failed (%s)", type(error).__name__)
                result["errors"].append({"file": name, "reason": type(error).__name__})
    return result
