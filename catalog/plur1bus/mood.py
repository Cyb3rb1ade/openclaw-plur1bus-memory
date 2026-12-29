"""Persistent per-agent mood with configurable temperament presets."""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .emotion_evidence import DIMENSIONS, neutral, valence


PRESETS = {
    "balanced": {"sensitivity": 1.0, "decay": 0.75, "baseline": {"joy": 0.1, "trust": 0.15}},
    "warm": {"sensitivity": 1.35, "decay": 0.82, "baseline": {"joy": 0.25, "trust": 0.35}},
    "cool": {"sensitivity": 0.75, "decay": 0.65, "baseline": {"joy": 0.05, "trust": 0.1}},
    "fiery": {"sensitivity": 1.6, "decay": 0.88, "baseline": {"joy": 0.15, "trust": 0.1}},
    "stoic": {"sensitivity": 0.45, "decay": 0.55, "baseline": {"joy": 0.05, "trust": 0.15}},
}
ALIASES = {
    "ausgewogen": "balanced",
    "warm": "warm",
    "kühl": "cool",
    "kuehl": "cool",
    "feurig": "fiery",
    "stoisch": "stoic",
}


def _utcnow() -> str:
    return datetime.now(timezone.utc).isoformat()


class MoodEngine:
    """Update and persist a bounded mood vector without changing agent identity."""

    def __init__(self, workspace_dir: Path, *, preset: str | None = None,
                 agent_id: str = "", profile: str = "") -> None:
        self.workspace_dir = Path(workspace_dir)
        self.agent_id = agent_id
        self.profile = profile or agent_id
        suffix = ""
        if self.profile and self.profile != self.agent_id:
            # Distinct Hermes profiles may share a single agent directory.
            suffix = "-" + hashlib.sha256(self.profile.encode()).hexdigest()[:24]
        self.state_path = self.workspace_dir / f".emotional-state{suffix}.json"
        self.text_path = self.workspace_dir / f".current-mood{suffix}.txt"
        self._preset = preset if isinstance(preset, str) and preset in PRESETS else None

    def state(self) -> dict[str, Any]:
        state = self._stored_state()
        if self._preset is not None:
            state["preset"] = self._preset
        return state

    def _stored_state(self) -> dict[str, Any]:
        if self.state_path.is_file() and not self.state_path.is_symlink() and not self.workspace_dir.is_symlink():
            try:
                value = json.loads(self.state_path.read_text(encoding="utf-8"))
                if (isinstance(value, dict) and value.get("agentId", self.agent_id) == self.agent_id
                        and value.get("profile", self.profile) == self.profile
                        and value.get("preset", "balanced") in PRESETS):
                    scores = value.get("scores")
                    if (isinstance(scores, dict) and scores.keys() <= DIMENSIONS
                            and all(type(score) in (int, float) and 0 <= score <= 1 for score in scores.values())):
                        baseline = PRESETS[value.get("scorePreset", value.get("preset", "balanced"))]["baseline"]
                        evidence = {key: score - baseline.get(key, 0) for key, score in scores.items()}
                        dominant = max(evidence, key=evidence.get, default="neutral")
                        intensity = round(evidence.get(dominant, 0), 4)
                        if intensity > 0:
                            value.update(dominant=dominant, intensity=intensity, valence=valence(dominant))
                        else:
                            value.update(neutral())
                        return value
            except (OSError, TypeError, ValueError, KeyError) as error:
                logging.getLogger(__name__).warning("Mood state unavailable (%s)", type(error).__name__)
        return {
            "preset": "balanced",
            "scores": dict(PRESETS[self._preset or "balanced"]["baseline"]),
            "dominant": "neutral",
            "intensity": 0.0,
            "updatedAt": _utcnow(),
        }

    def set_preset(self, preset: str) -> dict[str, Any]:
        normalized = ALIASES.get(str(preset or "").strip().lower(), str(preset or "").strip().lower())
        if normalized not in PRESETS:
            raise ValueError(
                "temperament must be ausgewogen, warm, kühl, feurig, or stoisch"
            )
        state = self._stored_state()
        state["preset"] = normalized
        state.update(scores=dict(PRESETS[normalized]["baseline"]), scorePreset=normalized,
                     dominant="neutral", intensity=0.0, valence="neutral")
        state["updatedAt"] = _utcnow()
        self._persist(state)
        return state

    def update(self, emotion: dict[str, Any], *, capture_id: str = "") -> dict[str, Any]:
        state = self._stored_state()
        dominant = str(emotion.get("dominant") or "neutral")
        intensity = emotion.get("intensity")
        if (dominant not in DIMENSIONS
                or type(intensity) not in (float, int) or not 0 < intensity <= 1 or not math.isfinite(intensity)
                or capture_id and state.get("lastCaptureId") == capture_id):
            return {**state, "preset": self._preset or state.get("preset", "balanced")}
        preset_name = self._preset or str(state.get("preset") or "balanced")
        preset = PRESETS.get(preset_name, PRESETS["balanced"])
        scores = {
            key: float(value) * float(preset["decay"])
            for key, value in dict(state.get("scores") or {}).items()
        }
        scores[dominant] = min(1.0, max(scores.get(dominant, 0.0), preset["baseline"].get(dominant, 0))
                               + intensity * float(preset["sensitivity"]))
        for key, baseline in dict(preset["baseline"]).items():
            scores[key] = max(scores.get(key, 0.0), float(baseline))
        evidence = {key: score - preset["baseline"].get(key, 0) for key, score in scores.items()}
        mood_dominant = max(evidence, key=evidence.get)
        state.update({
            "scores": scores, "scorePreset": preset_name,
            "lastCaptureId": capture_id,
            "dominant": mood_dominant,
            "intensity": round(evidence[mood_dominant], 4),
            "valence": valence(mood_dominant),
            "updatedAt": _utcnow(),
        })
        self._persist(state)
        return {**state, "preset": preset_name}

    def _persist(self, state: dict[str, Any]) -> None:
        self.workspace_dir.mkdir(parents=True, exist_ok=True)
        if self.workspace_dir.is_symlink():
            raise ValueError("unsafe mood workspace")
        if self.agent_id:
            state.update(agentId=self.agent_id, profile=self.profile)
        self._replace(self.state_path, json.dumps(state, ensure_ascii=False, indent=2) + "\n")
        text = (
            f"{state.get('dominant', 'neutral')} "
            f"(intensity={state.get('intensity', 0)}, "
            f"temperament={self._preset or state.get('preset', 'balanced')})\n"
        )
        self._replace(self.text_path, text)

    def _replace(self, path, text):
        with tempfile.NamedTemporaryFile("w", dir=self.workspace_dir, encoding="utf-8", delete=False) as handle:
            handle.write(text)
        try:
            os.replace(handle.name, path)
        finally:
            Path(handle.name).unlink(missing_ok=True)
