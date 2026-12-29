"""Generate managed Obsidian control-room views without touching user notes."""

from __future__ import annotations

import json
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .obsidian_control_views import inspect_obsidian_control_room, publish_views
from .obsidian_files import VaultFiles
from .validation import safe_agent_id


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


def generate_obsidian_control_room(
    workspace_dir: Path,
    agent_id: str,
    *,
    data_dir: Path | None = None,
    metadata_rows: list[dict[str, Any]],
    episodes: list[dict[str, Any]],
    dreams: list[dict[str, Any]],
    contradictions: list[dict[str, Any]],
    open_threads: list[dict[str, Any]],
) -> dict[str, Any]:
    """Write replaceable managed views derived from authoritative stores."""
    agent_id = safe_agent_id(agent_id)
    vault = VaultFiles(workspace_dir, agent_id, data_dir)
    views = {}
    metadata = []
    for row in metadata_rows:
        try:
            value = json.loads(str(row.get("metadataJson") or "{}"))
        except (TypeError, ValueError):
            value = {}
        # One damaged row must not stop every job that follows in the daily run.
        metadata.append(value if isinstance(value, dict) else {})
    statuses = Counter(str(item.get("status") or "active") for item in metadata)
    categories = Counter(str(item.get("category") or "other") for item in metadata)
    active_threads = [
        item for item in open_threads if str(item.get("status") or "open") == "open"
    ]
    dashboard = [
        f"# PLUR1BUS Control Room: {agent_id}",
        "",
        f"Generated: {_utcnow()}",
        "",
        "## Counts",
        "",
        f"- Memories: {len(metadata)}",
        f"- Episodes: {len(episodes)}",
        f"- Dreams: {len(dreams)}",
        f"- Open threads: {len(active_threads)}",
        f"- Contradictions requiring review: {len(contradictions)}",
        "",
        "## Status",
        "",
    ]
    dashboard.extend(f"- {key}: {value}" for key, value in sorted(statuses.items()))
    dashboard.extend(["", "## Categories", ""])
    dashboard.extend(f"- {key}: {value}" for key, value in sorted(categories.items()))
    views["Dashboard.md"] = "\n".join(dashboard) + "\n"

    bases = (
        "filters:\n"
        "  and:\n"
        "    - 'file.hasTag(\"plur1bus/memory\")'\n"
        f"    - 'file.hasTag(\"plur1bus/agent/{agent_id}\")'\n"
        "views:\n"
        "  - type: table\n"
        "    name: Active memories\n"
        "    order:\n"
        "      - file.name\n"
        "      - category\n"
        "      - status\n"
    )
    views["Memories.base"] = bases

    tasks = [
        "# Open Threads",
        "",
    ]
    tasks.extend(
        f"- [ ] {str(item.get('text') or '').replace(chr(10), ' ')[:500]}"
        for item in active_threads
    )
    views["Open Threads.md"] = "\n".join(tasks) + "\n"

    conflicts = ["# Contradictions Requiring Review", ""]
    conflicts.extend(
        "- `{}` vs `{}` (score {})".format(
            item.get("newMemoryId", ""),
            item.get("existingMemoryId", ""),
            item.get("score", ""),
        )
        for item in contradictions[-100:]
    )
    views["Contradictions.md"] = "\n".join(conflicts) + "\n"

    weekly = ["# Weekly Memory Synthesis", "", f"Generated: {_utcnow()}", ""]
    weekly.append(f"- Recent episodes: {len(episodes[-50:])}")
    weekly.append(f"- Recent dreams: {len(dreams[-20:])}")
    for dream in dreams[-5:]:
        narrative = str(dream.get("narrative") or "").strip()
        if narrative:
            weekly.append(f"- Dream: {narrative[:500]}")
    views["Weekly Synthesis.md"] = "\n".join(weekly) + "\n"
    return {
        "generatedAt": _utcnow(), "agentId": agent_id, "managedOnly": True,
        **publish_views(vault, views),
    }
