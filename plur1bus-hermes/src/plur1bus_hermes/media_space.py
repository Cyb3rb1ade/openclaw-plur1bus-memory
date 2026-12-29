"""Explicit operator uploads and independent media search for a bound Hermes profile.

The caller authenticates the operator and resolves the profile. No user-supplied
identity, path, URL or MIME type is accepted. The text recall pipeline, chat
messages and automatic capture are deliberately outside this API.
"""

from __future__ import annotations

import base64
from contextlib import contextmanager
import binascii
import hashlib
import hmac
import heapq
import json
import math
import re
from pathlib import Path
import sqlite3
import struct
import time

from .litert_embedding import ServiceOffline
from .media_formats import inspect_media, MAX_FILE_BYTES, MAX_PIXELS, MAX_SECONDS
from .media_store import MediaStore
from .validation import resolve_inside, safe_agent_id, safe_memory_id, ValidationError


_DAY = 86_400_000
_FIELDS = {
    "status": set(), "list": {"limit"}, "search": {"query", "limit"}, "upload": {"data", "label"},
    "delete": {"id", "confirm"}, "purge": {"confirm"}, "reembed": {"confirm", "step", "resume"},
    "rollback": {"confirm"}, "discard": {"confirm"}, "cancel-rebuild": {"confirm", "resume"},
}


def _now_ms():
    return time.time_ns() // 1_000_000


def _section(value, name, keys):
    if not isinstance(value, dict) or set(value) - set(keys):
        raise ValidationError(f"Invalid mediaSpace {name} fields")
    return dict(value)


def _integer(value, name, maximum):
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValidationError(f"mediaSpace {name} must be an integer between 1 and {maximum}")
    return value


def _text(value, name, length, required=False):
    if (not isinstance(value, str) or len(value) > length or (required and not value.strip())
            or any(ord(c) < 32 or 0xD800 <= ord(c) <= 0xDFFF for c in value)):
        raise ValidationError(f"Invalid media {name}")
    return value.strip()


def validate_media_config(settings: dict) -> dict:
    """Normalize the opt-in operator block. Allow limits to be configured before activation."""
    block = _section(settings, "root", {"enabled", "modalities", "capture", "blob", "storage", "embedding", "recall"})
    modalities = _section(block.get("modalities", {}), "modalities", {"image", "audio"})
    modalities = {"image": False, "audio": False, **modalities}
    enabled = block.get("enabled", False)
    if any(type(flag) is not bool for flag in (enabled, *modalities.values())):
        raise ValidationError("mediaSpace flags must be booleans")
    capture = _section(block.get("capture", {}), "capture",
                       {"mode", "maxFileBytes", "maxAudioSeconds", "maxImagePixels"})
    mode = capture.setdefault("mode", "off")
    if mode not in ("off", "shadow", "on"):
        raise ValidationError("Invalid mediaSpace capture mode")
    if mode == "on" and not any(modalities.values()):
        raise ValidationError("Enable at least one media modality before capture")
    blob = _section(block.get("blob", {}), "blob", {"maxBlobBytes", "maxStoreBytes"})
    storage = _section(block.get("storage", {}), "storage", {"retentionDays", "archiveRetentionDays"})
    storage.setdefault("archiveRetentionDays", 30)
    for section, key, maximum, required in (
        (capture, "maxFileBytes", MAX_FILE_BYTES, True),
        (capture, "maxImagePixels", MAX_PIXELS, modalities["image"]),
        (capture, "maxAudioSeconds", MAX_SECONDS, modalities["audio"]),
        (blob, "maxBlobBytes", MAX_FILE_BYTES, True),
        (blob, "maxStoreBytes", 1024 ** 4, True),
        (storage, "retentionDays", 36_500, False),
        (storage, "archiveRetentionDays", 3650, True),
    ):
        if section.get(key) is not None or (required and mode == "on") or key == "archiveRetentionDays":
            _integer(section.get(key), key, maximum)
    recall = _section(block.get("recall", {}), "recall", {
        "mode", "maxSlots", "armTimeoutMs", "relativeGatePercent", "imageMinScorePercent", "audioMinScorePercent",
        "startOnDemand",
    })
    if type(recall.get("startOnDemand", False)) is not bool:
        raise ValidationError("Invalid media service preference")
    if recall.setdefault("mode", "off") not in ("off", "on"):
        raise ValidationError("Invalid media recall mode")
    on = recall["mode"] == "on"
    if on and not any(modalities.values()):
        raise ValidationError("Enable at least one modality before media recall")
    for key, maximum, required in (
        ("maxSlots", 4, True), ("armTimeoutMs", 2000, True), ("relativeGatePercent", 100, True),
        ("imageMinScorePercent", 100, modalities["image"]), ("audioMinScorePercent", 100, modalities["audio"]),
    ):
        if recall.get(key) is not None or on and required:
            value = _integer(recall.get(key), key, maximum)
            if key == "armTimeoutMs" and value < 50:
                raise ValidationError("Media recall armTimeoutMs must be at least 50")
    embedding = block.get("embedding", {})
    if not isinstance(embedding, dict) or "fallback" in embedding:
        raise ValidationError("Invalid media embedding configuration")
    _integer(embedding.get("dimensions", 768), "dimensions", 8192)
    return {"enabled": enabled, "modalities": modalities, "capture": capture, "blob": blob,
            "storage": storage, "embedding": dict(embedding), "recall": recall}


def _normalized(vector, dimensions):
    if (not isinstance(vector, (tuple, list)) or len(vector) != dimensions
            or any(type(v) not in (float, int) for v in vector)):
        raise ValidationError("Invalid media embedding")
    try:
        length = math.hypot(*vector)
    except OverflowError:
        raise ValidationError("Invalid media embedding range") from None
    if not math.isfinite(length) or not length:
        raise ValidationError("Invalid media embedding norm")
    return tuple(v / length for v in vector)


class MediaSpace:
    """Operator-only facade. A dedicated injected backend owns inference, never the database."""

    def __init__(self, data_dir, agent_id, settings, backend=None, *, profile="default"):
        self.config = validate_media_config(settings)
        self.backend = backend
        embedding = self.config["embedding"]
        self.dimensions = embedding.get("dimensions", 768)
        # The pinned model revision includes the backend. Moving a local socket
        # or changing cache options alone does not change its vector space.
        identity = {k: embedding.get(k) for k in ("provider", "model", "revision", "backend", "fingerprint")}
        identity["dimensions"] = self.dimensions
        digest = hashlib.sha256(json.dumps(identity, sort_keys=True).encode()).hexdigest()
        self.store = MediaStore(data_dir, agent_id, profile, digest)

    def status(self):
        """Expose only aggregate data. Reading status never creates files or calls the model."""
        enabled = self.config["enabled"]
        return {"enabled": enabled, "mode": self.config["capture"]["mode"] if enabled else "off",
                "images": 0, "audio": 0, "rows": 0, "expired": 0, "bytes": 0, "archived": 0,
                "archiveBytes": 0, "needsReembed": False, "hasPrevious": False, "canRollback": False,
                **(self.store.status(_now_ms()) if enabled else {})}

    def _require_enabled(self):
        if not self.config["enabled"]:
            raise ValidationError("Media space is disabled")

    def _model(self):
        if self.backend is None:
            raise ValidationError("Shared LiteRT-LM media embedding is unavailable")
        return self.backend

    def _embed(self, kind, data):
        vector = _normalized(self._model().embed_media(kind, data), self.dimensions)
        return struct.pack(f"<{self.dimensions}f", *vector)

    def ingest(self, data: bytes, label=""):
        """Validate and store one explicit upload. Shadow mode only reports admissibility."""
        self._require_enabled()
        mode = self.config["capture"]["mode"]
        if mode == "off":
            raise ValidationError("Media upload is disabled")
        label = _text(label, "label", 200)
        kind = inspect_media(data, self.config)
        blob = self.config["blob"]
        if len(data) > (blob.get("maxBlobBytes") or MAX_FILE_BYTES):
            raise ValidationError("Media exceeds blob size limit")
        if mode == "shadow":
            return {"shadow": True, "modality": kind, "bytes": len(data)}
        quota = blob["maxStoreBytes"]
        duplicate = self.store.admit(data, _now_ms(), quota)
        if duplicate:
            return duplicate
        vector = self._embed(kind, data)
        now = _now_ms()
        days = self.config["storage"].get("retentionDays")
        return self.store.admit(data, now, quota, record=(kind, label, now + days * _DAY if days else 0, vector))

    def search(self, query, limit=10):
        """Exact cosine search in the media space. Keep only the best requested matches."""
        return self._search(query, limit)

    def references(self, query, deadline):
        """Return only thresholded id/modality pairs. The automatic path never loads labels."""
        gate = self.config["recall"]
        if gate["mode"] != "on":
            return []
        hits = self._search(query, gate["maxSlots"], deadline=deadline)
        if not hits:
            return []
        cutoff = hits[0]["score"] * (gate["relativeGatePercent"] / 100)
        return [(safe_memory_id(row["id"]), row["modality"]) for row in hits if row["score"] >= cutoff]

    def _search(self, query, limit, *, deadline=None):
        self._require_enabled()
        query = _text(query, "query", 4096, required=True)
        limit = _integer(limit, "limit", 100)
        status = self.status()
        if status["needsReembed"]:
            raise ValidationError("Media identity changed, reembed required")
        if not status["rows"] or deadline is not None and time.monotonic() >= deadline:
            return []
        needle = _normalized(self._model().embed(query, purpose="query"), self.dimensions)

        def scores():
            for row in self.store.candidates(_now_ms(), references_only=deadline is not None):
                if deadline is not None:
                    if time.monotonic() >= deadline:
                        raise TimeoutError("Media recall budget expired")
                    if not self.config["modalities"].get(row["modality"]):
                        continue
                blob = row.pop("vector")
                if len(blob) != self.dimensions * 4:
                    raise ValidationError("Invalid stored media vector width")
                vector = _normalized(struct.unpack(f"<{self.dimensions}f", blob), self.dimensions)
                score = math.fsum(a * b for a, b in zip(needle, vector))
                if deadline is not None and score < self.config["recall"][row["modality"] + "MinScorePercent"] / 100:
                    continue
                yield {**row, "score": max(-1.0, min(1.0, score))}

        return heapq.nlargest(limit, scores(), key=lambda row: (row["score"], row["createdAt"], row["id"]))

    def _rebuild(self, kind, data):
        if inspect_media(data, self.config) != kind:
            raise ValidationError("Invalid stored media type")
        return self._embed(kind, data)

    def action(self, verb, payload):
        """Dispatch closed operator actions with strict input and explicit destructive confirmation."""
        if not isinstance(verb, str) or verb not in _FIELDS:
            raise ValidationError("Unsupported media action")
        params = _section(payload, "action", _FIELDS[verb])
        if verb == "status":
            return self.status()
        self._require_enabled()
        if verb == "upload":
            encoded = params.get("data")
            maximum = self.config["capture"].get("maxFileBytes") or MAX_FILE_BYTES
            if not isinstance(encoded, str) or not 0 < len(encoded) <= 4 * ((maximum + 2) // 3):
                raise ValidationError("Invalid base64 upload size")
            try:
                data = base64.b64decode(encoded, validate=True)
            except (binascii.Error, ValueError):
                raise ValidationError("Invalid base64 media upload") from None
            return self.ingest(data, params.get("label", ""))
        if verb == "search":
            return {"rows": self.search(params.get("query"), params.get("limit", 10))}
        now = _now_ms()
        if verb == "list":
            return {"rows": self.store.recent(now, _integer(params.get("limit", 10), "limit", 100))}
        if params.get("confirm") is not True:
            raise ValidationError("Media action requires confirmation")
        if verb in ("delete", "purge"):
            row_id = safe_memory_id(params.get("id")) if verb == "delete" else None
            return self.store.remove(now, now + _DAY * self.config["storage"]["archiveRetentionDays"], row_id=row_id)
        if verb == "cancel-rebuild":
            token = params.get("resume")
            if not isinstance(token, str) or not re.fullmatch("[0-9a-f]{32}", token):
                raise ValidationError("Invalid media rebuild identifier")
            return self.store.cancel_rebuild(now, token)
        if verb == "reembed":
            step = params.get("step", False)
            resume = params.get("resume")
            if (type(step) is not bool or ("resume" in params and
                    (not step or not isinstance(resume, str) or not re.fullmatch("[0-9a-f]{32}", resume)))):
                raise ValidationError("Invalid media rebuild step")
            return self.store.reembed(now, self._rebuild, step=step, resume=resume)
        return self.store.retire_generation(now, rollback=verb == "rollback")


def media_service_status(view):
    """Never activate, download or inspect an opted-out profile's service."""
    block = view.config.get("mediaSpace")
    if not isinstance(block, dict) or block.get("enabled") is not True:
        return "disabled"
    from .litert_service import service_status
    from .litert_prepare import preparation_state
    return preparation_state(view) or service_status(view)


def _calibrate(view, space, payload):
    """Preview a user-selected match, then recompute before committing the two cutoffs."""
    from .settings_admin import context_revision, save_calibration
    if (not isinstance(payload, dict)
            or set(payload) not in ({"query", "id"}, {"query", "id", "confirm", "revision"})
            or "confirm" in payload and payload["confirm"] is not True):
        raise ValidationError("Invalid media calibration")
    query = _text(payload["query"], "query", 500, required=True)
    row_id = safe_memory_id(payload["id"])
    revision = context_revision(view)
    rows = space.search(query)
    enabled = [row for row in rows if space.config["modalities"].get(row["modality"])]
    match = next((row for row in enabled if row["id"] == row_id), None)
    if not match or not 0.01 <= match["score"] <= 1:
        return {"unavailable": True}
    # Round down so this positive example passes both gates. Do not train on
    # labels or infer that other candidates are negative examples.
    best = max(row["score"] for row in enabled)
    minimum = math.floor(100 * match["score"])
    relative = math.floor(100 * (match["score"] / best))
    kind = match["modality"]
    digest = hashlib.sha256(json.dumps(
        [revision, query, row_id, kind, minimum, relative], separators=(",", ":")).encode()).hexdigest()
    if "confirm" not in payload:
        return {"revision": digest, "minimum": minimum, "relative": relative, "modality": kind}
    token = payload["revision"]
    if not isinstance(token, str) or not token.isascii() or not hmac.compare_digest(token, digest):
        raise ValidationError("Media calibration changed")
    return save_calibration(view, revision, kind, minimum, relative)


def media_action(view, params):
    """Use the server-resolved profile and pinned shared model after operator authorization."""
    if not isinstance(params, dict):
        raise ValidationError("Invalid media request")
    verb = params.get("verb")
    payload = params.get("payload", {})
    if verb in ("start", "prepare"):
        if (not isinstance(payload, dict) or set(payload) != {"confirm"} or payload["confirm"] is not True
                or not validate_media_config(view.config.get("mediaSpace", {}))["enabled"]):
            raise ValidationError("Enable media and confirm service setup")
        if verb == "prepare":
            from .litert_prepare import prepare_service
            return {"service": prepare_service(view)}
        from .litert_service import ensure_service
        return {"service": ensure_service(view)}
    try:
        with profile_media_space(view, "search" if verb == "calibrate" else verb) as space:
            if verb == "calibrate":
                return _calibrate(view, space, payload)
            result = space.action(verb, payload)
            if verb == "status":
                result["service"] = media_service_status(view)
            return result
    except ServiceOffline:
        # Only a validated operator operation that actually needed inference
        # can start a prepared service. A retry never replays a write here.
        from .litert_service import ensure_service
        state = media_service_status(view)
        return {"service": ensure_service(view) if state == "available" else state}
    except sqlite3.Error:
        raise ValidationError("Media database unavailable") from None


def _profile_data_dir(view):
    """Use the same media root under multiplexed and standalone profile homes."""
    from .generation import _reject_symlink_components

    profile = safe_agent_id(view.profile)
    home = Path(view.hermes_home).absolute()
    if home.parent.name == "profiles" and home.name != profile:
        raise ValidationError("Media profile mismatch")
    root = Path(view.data_dir).absolute()
    configured = Path(str(view.config.get("dataDir") or "plur1bus")).expanduser()
    if configured.is_absolute() or root != home / configured:
        # An absolute dataDir and an explicitly resolved external root both
        # remain authoritative. The database also checks profile + agent.
        return root
    if profile != "default" and home.parent.name != "profiles":
        nested = home / "profiles" / profile
        _reject_symlink_components(home, nested, message="Unsafe media profile home")
        if nested.is_dir():
            home = nested
    _reject_symlink_components(home, home / configured, message="Unsafe media data directory")
    return resolve_inside(str(home), str(configured))


@contextmanager
def profile_media_space(view, verb):
    """Bind media operations to the resolved server-side LiteRT route and close any local client."""
    from .retrieval_admin import shared_litert_target

    settings = validate_media_config(view.config.get("mediaSpace", {}))
    backend = None
    if settings["enabled"]:
        text = view.config.get("embedding")
        if isinstance(text, dict) and text.get("provider") == "litert-lm":
            from .litert_embedding import validate_config
            validate_config(text)
            target = {k: text[k] for k in ("provider", "model", "revision", "socketPath")}
        else:
            target = shared_litert_target(view)
        settings["embedding"] = {**target, "dimensions": 768} if target else {}
        if target and (verb in ("search", "reembed") or
                       verb == "upload" and settings["capture"]["mode"] == "on"):
            from .runtime import EmbeddingBackend
            backend = EmbeddingBackend(settings["embedding"], view.hermes_home)
    try:
        yield MediaSpace(_profile_data_dir(view), view.agent_id, settings, backend, profile=view.profile)
    finally:
        if backend is not None:
            backend.close()
