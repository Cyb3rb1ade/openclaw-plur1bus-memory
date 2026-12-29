"""Turn-local time hints, independent of speculative recall or capture jobs."""
from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping
from datetime import datetime, timezone
from typing import Any

from .recall_calendar import time_zone

_HINTS = {
    "new_session": ("No earlier activity observed in this session.", "Keine frühere Aktivität in dieser Sitzung bekannt."),
    "immediate": ("Continue the conversation.", "Das Gespräch läuft weiter."),
    "recent": ("Continue after a short pause.", "Nach kurzer Pause fortfahren."),
    "same_day": ("A full recap may be unnecessary.", "Eine vollständige Zusammenfassung ist eventuell unnötig."),
    "overnight": ("Briefly recall the task if useful.", "Bei Bedarf kurz an die Aufgabe anknüpfen."),
    "multi_day": ("A short recap may help.", "Eine kurze Zusammenfassung kann helfen."),
    "stale": ("Verify older assumptions before proceeding.", "Frühere Annahmen vor dem Fortfahren prüfen."),
}


def utc_now() -> datetime:
    return datetime.now(timezone.utc)


def gap_bucket(seconds: float | None) -> str:
    """Match the five gap boundaries used by the shared temporal contract."""
    if seconds is None:
        return "new_session"
    for limit, name in ((300, "immediate"), (3600, "recent"), (43200, "same_day"),
                        (129600, "overnight"), (604800, "multi_day")):
        if seconds < limit:
            return name
    return "stale"


def _enabled(config, key):
    item = config.get(key, True)
    return item is True or (isinstance(item, Mapping) and item.get("enabled", True) is True)


class TurnClock:
    """Hold only opaque session keys and UTC instants. The caller holds the prefetch lock."""

    def __init__(self):
        self._last: dict[bytes, datetime] = {}

    def describe(self, runtime, config: Mapping[str, Any], session: str, available: int) -> str:
        if not any(_enabled(config, name) for name in ("autoRecall", "neo", "schicht15", "gc")):
            return ""
        now, before = utc_now(), None
        if session and 0 < len(session) <= 512:
            identity = [str(runtime.hermes_home) if hasattr(runtime, "hermes_home") else runtime.config.get("hermesHome"),
                        runtime.config.get("_hermesProfile"), runtime.agent_id, runtime.scope_key,
                        runtime.config.get("_hermesGatewayKey"), runtime.config.get("_hermesThreadId"), session]
            digest = hashlib.sha256(json.dumps(identity, ensure_ascii=True).encode()).digest()
            before = self._last.pop(digest, None)
            self._last[digest] = now
            if len(self._last) > 256:
                self._last.pop(next(iter(self._last)))
        zone = time_zone(config.get("timezone"))
        local = now.astimezone(zone)
        name = zone.key if zone else "UTC" + local.strftime("%z")
        german = str(config.get("language", "en")).lower().split("-")[0] == "de"
        current = f"{local:%Y-%m-%d %H:%M} {name} (UTC {now:%Y-%m-%d %H:%M})"
        elapsed = None if before is None else max(0.0, (now - before).total_seconds())
        prefix = ""
        if elapsed is not None:
            hours, minutes = divmod(int(elapsed // 60), 60)
            duration = (f"{hours}h " if hours else "") + f"{minutes}m"
            prefix = f"Letzte Aktivität vor {duration}. " if german else f"Last activity {duration} ago. "
        label = "Aktuelle Zeit" if german else "Current time"
        basic = f"<time-context>\n{prefix}{label}: {current}.\n</time-context>"
        if len(basic) > available:
            return ""
        if not runtime.experience.enabled("temporalContext", _enabled(config, "temporalContext"), promote=False):
            return basic
        bucket = gap_bucket(elapsed)
        previous = before.astimezone(zone).strftime("%Y-%m-%d %H:%M %z") if before else "—"
        gap = ("Vorherige Aktivität" if german else "Previous activity") + f": {previous}"
        extra = f"\n<temporal-context>\n{gap}\n{bucket} · {_HINTS[bucket][int(german)]}\n</temporal-context>"
        return basic + extra if len(basic) + len(extra) <= available else basic
