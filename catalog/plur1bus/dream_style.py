"""Reduce a profile's optional SOUL sketch to a local-only diary heading."""
from __future__ import annotations

import logging
from pathlib import Path
import re

from .generation import _reject_symlink_components
from .persona_voice import _read_bounded_regular_file

_TONES = (
    (r"\b(?:calm|quiet|reflective|ruhig|besonnen|nachdenklich)\b", "A quiet reflection"),
    (r"\b(?:warm|gentle|kind|sanft|herzlich|freundlich)\b", "A gentle reflection"),
    (r"\b(?:precise|direct|factual|sachlich|präzise|direkt)\b", "An observation"),
)
_STYLE = re.compile(r"(?im)^\s*[*# -]*(?:tone|voice|style|ton|stimme|stil)[*: ]+([^\n]{1,160})$")


def _sketch(domain):
    profile = domain.config.get("_hermesProfile") or domain.agent_id
    aliases = domain.config.get("agentAliases", {})
    if not isinstance(aliases, dict) or aliases.get(profile, profile) != domain.agent_id:
        return ""
    # The configured home must actually be this profile. Never probe another
    # profile or a process-wide default on behalf of a named agent.
    if domain.config.get("hermesHome") and domain.config.get("_hermesProfile"):
        workspace = Path(domain.config["hermesHome"])
        if not workspace.is_absolute() or ".." in workspace.parts:
            return ""
        if profile == "default":
            if workspace.name != ".hermes":
                return ""
        elif workspace.name != profile or workspace.parent.name != "profiles":
            return ""
        root = workspace.parent
    elif profile == domain.agent_id:
        root, workspace = domain.data_dir, domain.workspace_dir
    else:
        return ""
    for name in ("SOUL.md", "SOUL.MD"):
        path = workspace / name
        _reject_symlink_components(root, path, message="unsafe profile sketch")
        if path.exists():
            text = _read_bounded_regular_file(path) or ""
            text = re.sub(r"<!--\s*plur1bus:soul:start.*?<!--\s*plur1bus:soul:end\s*-->", "", text, flags=re.S)
            if "plur1bus:soul:" in text:
                return ""
            return re.sub(r"<!--.*?-->", "", text, flags=re.S)[:2000]
    return ""


def style_diary(domain, selector, text):
    """Never interpolate a profile's prose or send any of it to a model."""
    if selector.scope_type == "agent-private":
        try:
            sketch = _sketch(domain)
            for style in _STYLE.findall(sketch):
                for pattern, heading in _TONES:
                    if re.search(pattern, style, re.I):
                        return f"*{heading}*\n\n{text}"
        except (OSError, TypeError, ValueError) as error:
            logging.getLogger(__name__).warning("Dream style unavailable (%s)", type(error).__name__)
    return text
