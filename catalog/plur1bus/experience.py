"""Profile-owned experience levels and bounded live reload of their selection."""
from __future__ import annotations

from .agent_options import option_row

import json
import logging
import re
import time
from collections.abc import Mapping
from pathlib import Path
from threading import Lock

from .generation import _reject_symlink_components

LEVELS = ("aware", "accurate", "active", "alive")
UNSET = ""
_RANK = {level: index for index, level in enumerate(LEVELS)}
_PROFILE = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
LOG = logging.getLogger(__name__)

# Only gates consumed by native Hermes belong in this table. It cannot grant
# write authority, change provider credentials, or enable automatic application.
FEATURES = {
    "autoCapture": ("aware", "autoCapture"),
    "autoRecall": ("aware", "autoRecall"),
    "temporalContext": ("aware", "temporalContext.enabled"),
    "scopeArm": ("aware", "recall.scopeArm.enabled"),
    "neighborExpansion": ("aware", "recall.neighborExpansion.enabled"),
    "chronologicalGrouping": ("aware", "recall.chronologicalGrouping"),
    "reranker": ("accurate", "reranker.enabled"),
    "decisionFilter": ("accurate", "recall.decisionFilter.mode"),
    "queryRefinement": ("accurate", "recall.queryRefinement.enabled"),
    "semanticLens": ("accurate", "semanticLens.enabled"),
    "merging": ("active", "merging.enabled"),
    "emotionT3": ("active", "emotion.t3.enabled"),
    "schicht15": ("active", "schicht15.enabled"),
    "criticalPush": ("active", "criticalPush.enabled"),
    "dreamEcho": ("active", "dreamEcho.enabled"),
    "continuityEngine": ("active", "continuityEngine.enabled"),
    "conversationReactivationRecall": ("active", "conversationReactivationRecall.enabled"),
    "contradictionDisclosure": ("active", "contradictionDisclosure.enabled"),
    "skillWorkshop": ("alive", "skillWorkshop.enabled"),
    "personaVoice": ("alive", "personaVoice.enabled"),
    "afterthought": ("alive", "afterthought.enabled"),
    "metaCognition": ("alive", "metaCognition.enabled"),
}
MODEL_LEVELS = {
    "reminder-extraction": "aware",
    "query-refinement": "accurate",
    "merge-decision": "active",
    "knowledge-update": "active",
    "episode-extraction": "active",
    "memory-encoding": "active",
    "emotion-classification": "active",
    "light-dream": "active",
    "persona-voice": "alive",
    "meta-reflection": "alive",
    "skill-workshop-mining": "alive",
    "skill-workshop-benefit-backfill": "alive",
}


def _mapping(value):
    return value if isinstance(value, Mapping) else {}


def _nested(config, path):
    key, *remaining = path.split(".")
    node = config.get(key)
    for part in remaining:
        if node is False:
            return False
        node = _mapping(node).get(part)
    return node


def selection(config, agent_id):
    """Resolve agent, default row, global level, then the previous individual settings."""
    experience = _mapping(config.get("experience"))
    agents = _mapping(experience.get("agents"))
    agent_level = option_row(agents, agent_id) if agent_id.lower() not in ("global", "default") else None
    for level, source in ((agent_level, "agent"), (option_row(agents, "default"), "default"),
                          (experience.get("level"), "global")):
        if level in LEVELS:
            return level, source
    return UNSET, "unset"


def experience_row(agent_id):
    """Use the default row for the Hermes default profile."""
    return "default" if agent_id.lower() in ("default", "global") else agent_id


def permitted(config, agent_id, feature, current, *, promote=True):
    """Apply a selected scope while preserving the original behavior if unchosen."""
    level, _ = selection(config, agent_id)
    if not level or feature not in FEATURES:
        return current
    minimum, path = FEATURES[feature]
    explicit = _nested(config, path)
    if feature == "decisionFilter":
        return (current is not False and current != "off" and explicit is not False
                and explicit != "off" and _RANK[level] >= _RANK[minimum])
    return (current or promote) and explicit is not False and _RANK[level] >= _RANK[minimum]


_LIVE_FIELDS = {
    "schicht15": ("knowledgeMaxTokens", "knowledgeFallbackModels", "agents"),
    "recall": ("decisionFilter",),
    "reminders": ("decider", "jev", "autoExtract"),
    "emotion": ("tier", "t3"),
}
_LIVE_BLOCKS = ("decisionModel", "captureChunkingJev", "localInference", "captureChunkingMode", "captureChunking")


def _overlay(base, own):
    """Mirror the recursive profile overlay without accepting a profile from a tool."""
    value = dict(_mapping(base))
    for key, item in _mapping(own).items():
        value[key] = _overlay(value.get(key), item) if isinstance(item, Mapping) else item
    return value


class ExperienceGate:
    """Read the experience block again after profile writes, without rebuilding providers."""

    def __init__(self, config, agent_id):
        self.config = config
        self.agent_id = agent_id
        self.profile = config.get("_hermesProfile") or agent_id
        home = config.get("hermesHome")
        self.home = Path(home).absolute() if home else None
        self._lock = Lock()
        self._expires = 0.0
        self._current = config
        self._stamps = None
        self._observed = set()

    def _read(self, *, fresh=False):
        if self.home is None:
            return self.config
        with self._lock:
            now = time.monotonic()
            if not fresh and now < self._expires:
                return self._current
            self._expires = now + 0.75
            relative = Path("plugins", "plur1bus", "config.json")
            home = self.home
            # The profile is host-bound. Never accept a path from tool arguments.
            if not isinstance(self.profile, str) or not _PROFILE.fullmatch(self.profile):
                return self._current
            nested = home / "profiles" / self.profile
            try:
                locations = [home]
                if home.parent.name == "profiles":
                    locations.insert(0, home.parent.parent)
                elif nested.is_dir() and self.profile != "default":
                    locations.append(nested)
                stamps = []
                paths = []
                for directory in locations:
                    path = directory / relative
                    _reject_symlink_components(locations[0], path, message="unsafe experience selection path")
                    if path.is_file():
                        info = path.stat()
                        stamps.append((path, info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size))
                        paths.append(path)
                if stamps == self._stamps:
                    return self._current
                merged = {}
                for path in paths:
                    with path.open("rb") as stream:
                        contents = stream.read(4 * 1024 * 1024 + 1)
                    if len(contents) > 4 * 1024 * 1024:
                        raise ValueError("experience configuration exceeds read limit")
                    raw = json.loads(contents)
                    if not isinstance(raw, dict):
                        raise ValueError("invalid experience configuration")
                    merged.update(raw)
                own = _mapping(merged.get("profileSettings")).get(self.profile)
                live = _overlay({key: merged[key] for key in (*_LIVE_BLOCKS, *_LIVE_FIELDS, "experience")
                                 if key in merged}, own)
                current = dict(self.config)
                if paths or self._stamps:
                    current["experience"] = _mapping(live.get("experience"))
                # Do not erase explicit runtime-only settings on the first read.
                # Once a field was file-owned, deleting it must clear stale startup values.
                for name in _LIVE_BLOCKS:
                    if name in live:
                        self._observed.add(name)
                        current[name] = live[name]
                    elif name in self._observed:
                        current.pop(name, None)
                for name, fields in _LIVE_FIELDS.items():
                    block = dict(_mapping(self.config.get(name)))
                    for key in fields:
                        if key in _mapping(live.get(name)):
                            self._observed.add((name, key))
                            block[key] = live[name][key]
                        elif (name, key) in self._observed:
                            block.pop(key, None)
                    if block or name in self.config:
                        current[name] = block
                self._current = current
                self._stamps = stamps
            except (OSError, ValueError, UnicodeError, RecursionError) as error:
                # A broken file must never leave a previously approved route active.
                self._stamps = None
                self._current = {**self._current, "decisionModel": {"provider": "off"},
                                 "schicht15": {"knowledgeFallbackModels": []}}
                LOG.debug("Experience selection reload failed (%s)", type(error).__name__)
            return self._current

    def decision_settings(self):
        """Check profile writes again before sending any content, including revocations."""
        return self._read(fresh=True)

    def knowledge_settings(self):
        """Read the budget and fallback permission from one fresh profile snapshot."""
        return _mapping(self._read(fresh=True).get("schicht15"))

    def level(self):
        """Return the effective level for the owning agent."""
        return selection(self._read(), self.agent_id)[0]

    def enabled(self, feature, current=True, *, promote=True):
        return permitted(self._read(), self.agent_id, feature, current, promote=promote)

    def at_least(self, minimum):
        level = self.level()
        return not level or _RANK[level] >= _RANK[minimum]

    def allows_model(self, purpose):
        # Unclassified optional model work is kept at the highest level.
        return self.at_least(MODEL_LEVELS.get(purpose, "alive"))
