"""Source-only review filters. No configuration value can change a Hermes workspace route."""

from __future__ import annotations

from fnmatch import fnmatchcase
from functools import lru_cache
from pathlib import Path
import re
from unicodedata import normalize

DEFAULT_NOTE_IMPORT_EXCLUDES = (
    "SOUL.md", "USER.md", "IDENTITY.md", "AGENTS.md", "HEARTBEAT.md", "TOOLS.md",
    "MEMORY.md", "BOOTSTRAP.md", "persona-voice.md", "memory/episodes/**",
    "memory/dream-diary/**", "DREAMS.md", "memory/consolidation/**", "memory/graph/**",
    "reports/routines/**", "**/logbuch.md", "**/gesehen.md",
)
NEVER_IMPORT = (
    "plur1bus/**", "memory/cards/**", "memory/KNOWLEDGE.md", "KNOWLEDGE.md",
    "memory/archive/expired/**", "decisions/**", "cron/**", "_neo/**", "defaults/**", "list/**",
    "**/_archive/**", "**/node_modules/**", "**/__pycache__/**",
    "**/evening-deep-review-*.md", "**/morning-review-*.md",
)
_REVIEW_OUTPUT_DIRS = (
    "dashboards", "review-bundles", "proposals", "doctor", "conflicts", "memory-explanations",
    "stale-knowledge", "project-hubs", "tasks", "records", "semantic-conflicts",
    "duplicate-candidates", "provenance", "impact-analysis", "weekly", "memories",
)
_SHARED_ROOTS = {".", "memory", "memory/cards", "memory/daily", "memory/dream-diary",
                 "memory/archive", "memory/archive/expired", "decisions", "people", "projects"}


def _matches(parts: tuple[str, ...], pattern: tuple[str, ...]) -> bool:
    @lru_cache(None)
    def match(i: int, j: int) -> bool:
        if j == len(pattern):
            return i == len(parts)
        if pattern[j] == "**":
            return match(i, j + 1) or (i < len(parts) and match(i + 1, j))
        return i < len(parts) and fnmatchcase(parts[i], pattern[j]) and match(i + 1, j + 1)

    return match(0, 0)


def _patterns(values: list, name: str) -> list[tuple[str, ...]]:
    if not isinstance(values, list) or len(values) > 100:
        raise ValueError(f"invalid {name}: expected at most 100 workspace-relative globs")
    result = []
    for raw in values:
        if (not isinstance(raw, str) or len(raw) > 256 or re.search(r"[\\:\x00-\x1f]", raw)
                or any(part in {"", ".", ".."} for part in raw.strip().split("/"))):
            raise ValueError(f"invalid {name}: expected bounded workspace-relative globs")
        # In the upstream glob dialect only * and ? are wildcards.
        result.append(tuple(raw.strip().casefold().replace("[", "[[]").split("/")))
    return result


def _owner_token(value: str) -> str:
    slug = normalize("NFKD", value.casefold().removeprefix("workspace:v1:")).replace("_", "-")
    return re.sub(r"\s+", "-", re.sub(r"[^a-z0-9 .-]", "", slug).strip()).strip("-")[:100]


def _workspace_settings(config: dict, agent_id: str | None):
    own, foreign = [], set()
    entries = config.get("workspaces", [])
    if not isinstance(entries, list) or len(entries) > 1024:
        raise ValueError("invalid Obsidian workspaces")
    for entry in entries:
        if not isinstance(entry, dict):
            raise ValueError("invalid Obsidian workspace")
        owner = str(entry.get("agentId") or entry.get("agent_id") or entry.get("agent") or "").casefold()
        if agent_id and owner == agent_id.casefold():
            own.append(entry)
        else:
            aliases = entry.get("aliases", [])
            if not isinstance(aliases, list) or len(aliases) > 100:
                raise ValueError("invalid Obsidian workspace aliases")
            labels = [entry.get(key) for key in ("workspaceId", "workspace_id", "id", "name", "label", "alias")]
            foreign.update(token for value in (owner, *labels, *aliases)
                           if isinstance(value, str) and (token := _owner_token(value)))
    if len(own) > 1:
        raise ValueError("ambiguous Obsidian workspace for this agent")
    return (own[0] if own else {}), foreign


class SourceFilters:
    """Apply protected paths before the defaults, local workspace overrides and user exclusions."""

    def __init__(self, config: dict, agent_id: str | None = None):
        if not isinstance(config, dict) or type(config.get("noteImportExcludeReplaceDefaults", False)) is not bool:
            raise ValueError("invalid noteImportExcludeReplaceDefaults")
        local, self.foreign = _workspace_settings(config, agent_id)
        self.excludes = _patterns(list(NEVER_IMPORT), "protected paths")
        if not config.get("noteImportExcludeReplaceDefaults"):
            self.excludes += _patterns(list(DEFAULT_NOTE_IMPORT_EXCLUDES), "default paths")
        self.excludes += _patterns(config.get("noteImportExclude", []), "noteImportExclude")
        self.excludes += _patterns(local.get("ignoreGlobs") or config.get("ignoreGlobs", []), "ignoreGlobs")
        self.includes = _patterns(local.get("includeGlobs") or config.get("includeGlobs", []), "includeGlobs")
        root = local.get("reviewRoot", config.get("reviewRoot", "plur1bus"))
        if not isinstance(root, str) or re.search(r"[*?]", root):
            raise ValueError("invalid reviewRoot")
        root = root.strip().casefold()
        if root in _SHARED_ROOTS:
            prefix = "" if root == "." else root + "/"
            self.excludes += _patterns([prefix + folder + "/**" for folder in _REVIEW_OUTPUT_DIRS], "reviewRoot")
        else:
            self.excludes += _patterns([root + "/**"], "reviewRoot")

    def excluded(self, parts: tuple[str, ...]) -> bool:
        if self.foreign:
            token = _owner_token(parts[0])
            if token in self.foreign or any(token[:i] in self.foreign for i, c in enumerate(token) if c == "-"):
                return True
        return any(_matches(parts, pattern) for pattern in self.excludes)

    def included(self, parts: tuple[str, ...]) -> bool:
        return not self.includes or any(_matches(parts, pattern) for pattern in self.includes)


def writes_enabled(config: dict) -> bool:
    """Respect explicit read-only settings while preserving the native defaults on upgrade."""
    bridge = config.get("obsidianBridge", {})
    return (isinstance(bridge, dict) and bridge.get("enabled", True) is True
            and bridge.get("dryRun", False) is False and bridge.get("allowWrite", True) is True
            and bridge.get("mode", "apply") in ("apply", "augment"))


def configured_vault(config: dict, agent_id: str, workspace: Path) -> bool:
    """Recognize an existing native workspace without deriving a write path from settings."""
    from .obsidian_files import checked_path

    bridge = config.get("obsidianBridge")
    if not isinstance(bridge, dict) or not workspace:
        return False
    try:
        own, _ = _workspace_settings(bridge, agent_id)
        if own.get("enabled", True) is not True:
            return False
        native = checked_path(workspace)
        if not native.is_dir():
            return False

        def matches(value):
            if not isinstance(value, str) or not value.strip():
                return False
            path = Path(value.strip()).expanduser()
            return path.is_absolute() and checked_path(path) == native

        if matches(bridge.get("vaultPath")):
            return True
        # Unassigned entries qualify only by an exact, unambiguous match to
        # the profile's managed workspace. A foreign entry never selects it.
        entries = [own] if own else [
            item for item in bridge.get("workspaces", [])
            if not any(item.get(key) for key in ("agentId", "agent_id", "agent"))
            and item.get("enabled", True) is True
        ]
        aliases = ("path", "workspace", "workspaceDir", "workspacePath", "dir")
        return sum(matches(next((item[key] for key in aliases if item.get(key)), None))
                   for item in entries) == 1
    except (OSError, TypeError, ValueError, RuntimeError):
        return False


def vault_options(config: dict, agent_id: str, workspace: Path, name: str, *, level=None) -> dict:
    """Resolve review and link-export choices independently of the bridge service."""
    from .experience import selection

    bridge = config.get("obsidianBridge")
    if not isinstance(bridge, dict) or bridge.get("enabled") is not True:
        return {}
    if level is None:
        level, _ = selection(config, agent_id)
    if level and level != "alive":
        return {}
    if name == "semanticDiscovery":
        parent = bridge.get("graphLinks", {})
        if (not isinstance(parent, dict) or parent.get("enabled", True) is not True
                or not writes_enabled(config) or not configured_vault(config, agent_id, workspace)):
            return {}
    elif name in {"morningReview", "eveningReview"}:
        parent = bridge
    else:
        return {}
    section = parent.get(name, {})
    if not isinstance(section, dict):
        return {}
    if "enabled" in section:
        return dict(section) if section["enabled"] is True else {}
    if level != "alive" or not configured_vault(config, agent_id, workspace):
        return {}
    result = {**section, "enabled": True}
    if name != "semanticDiscovery":
        # Enabling private preparation does not authorize a new delivery.
        result.setdefault("delivery", "silent")
    return result


def review_schedule(config, current, morning) -> tuple[str, str]:
    """Resolve the clock and delivery used by the hourly job and both settings surfaces."""
    zone = current.get("timezone") or morning.get("timezone") or config.get("timezone") or "Europe/Berlin"
    channel = current.get("delivery", morning.get("delivery", "announce"))
    return zone, "announce" if channel == "announce" else "silent"


def validate_import_config(config: dict) -> None:
    """Validate bridge-wide import options without scanning files or selecting a host path."""
    SourceFilters(config)


_GENERATED_TYPE = re.compile(
    r"""(?im)^[ \t]*["']?plur1bus_type["']?[ \t]*:[ \t]*["']?(?:memory|memory_card|decision|tombstone|command_reference|dashboard|task)\b"""
    r"""|^[ \t]*["']?type["']?[ \t]*:[ \t]*["']?plur1bus-review-bundle\b"""
    r"|\bplur1bus/(?:memory|control-room)\b"
)
_GENERATED_BODY = re.compile(
    r"^# PLUR1BUS (?:Weekly Synthesis - |Weekly Index\n|Conflict Report\n|Control Room: "
    r"|Obsidian Bridge\n\nThis directory is generated by PLUR1BUS\."
    r"|Task Suggestions\n\nTask checkboxes are UI only\.|Link Suggestions\n\nSuggestions only\.)"
    r"|^# Weekly Memory Synthesis\n\nGenerated: "
    r'|<!--\s*plur1bus-generated:|<!--\s*plur1bus:managed:|<section id="graph-links">|<!-- PLUR1BUS managed graph links -->',
    re.IGNORECASE,
)


def is_source_note(content: str) -> bool:
    """Recognize relocated outputs by their type, provenance, generated heading or marker."""
    text = content.removeprefix("\ufeff").replace("\r\n", "\n").replace("\r", "\n")
    header, body = "", text
    if text.startswith("---\n"):
        end = re.search(r"(?m)^---[ \t]*$", text[4:])
        if end:
            header = text[4:4 + end.start()]
            body = text[4 + end.end():]
    if _GENERATED_TYPE.search(header) or _GENERATED_BODY.search(body.lstrip()):
        return False
    if (re.search(r"""(?im)^[ \t]*["']?memory_id["']?[ \t]*:""", header)
            and re.search(r"""(?im)^[ \t]*["']?(?:scope|content_hash)["']?[ \t]*:""", header)):
        return False
    return bool(body.strip())
