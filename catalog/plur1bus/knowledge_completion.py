"""Profile-owned knowledge routes and completion metadata with no provider prose."""

from __future__ import annotations

import json
import logging
import re
from urllib.error import HTTPError

from .feature_models import display_model
from .llm_cache import normalize_stop_reason


class DuplicateKnowledgeRoute(RuntimeError):
    """This edit has already tried the model under a different alias."""


def output_token_count(usage: dict) -> int | float | None:
    """Do not let a zero-valued compatibility field mask a near-limit completion."""
    values = (usage.get(key) for key in ("completion_tokens", "output_tokens", "outputTokens", "completionTokens"))
    return max((v for v in values if type(v) in (int, float) and 0 <= v < float("inf")), default=None)


class UnknownKnowledgeModel(RuntimeError):
    """No implementation for a named model. Never used for authorization failures."""


def _code(value):
    return value if display_model(value) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_-]{0,63}", value) else None


def completion_metadata(*parts):
    """Do not let a normal finish marker override a refusal or a truncated response."""
    stops = []
    category = None
    for part in parts:
        if not isinstance(part, dict):
            continue
        for field in ("stopReason", "stop_reason", "finish_reason"):
            stop = normalize_stop_reason(part.get(field))
            if stop:
                stops.append(stop)
        details = part.get("stopDetails") or part.get("stop_details")
        category = category or _code(part.get("stopCategory"))
        if isinstance(details, dict):
            category = category or _code(details.get("category"))
    unexpected = next((s for s in stops if s not in {"length", "refusal", "stop"}), None)
    reason = ("length" if "length" in stops else unexpected or
              ("refusal" if "refusal" in stops else "stop" if stops else None))
    meta = {}
    if reason:
        meta["stopReason"] = _code(reason) or "unknown"
    if reason == "refusal" and category:
        meta["stopCategory"] = category
    return meta


def classify_error(error):
    """Only a positive refusal signal permits another configured provider."""
    if isinstance(error, (PermissionError, TimeoutError)) or type(error).__name__ in {"TimeoutError", "AbortError"}:
        return None
    if isinstance(error, HTTPError):
        if error.code not in (400, 404, 422):
            return None
        try:
            payload = json.loads(error.read(16384))
        except (OSError, ValueError, AttributeError, TypeError, RecursionError):
            return None
        error = payload.get("error", payload) if isinstance(payload, dict) else None
    detail = vars(error) if isinstance(error, BaseException) else error
    if not isinstance(detail, dict):
        return None
    if detail.get("status") in (401, 403, 408) or detail.get("name") in ("TimeoutError", "AbortError"):
        return None
    message = detail.get("message")
    if isinstance(error, BaseException) and error.args:
        message = error.args[0]
    message = message[:160] if isinstance(message, str) else ""
    code = str(detail.get("code") or "").upper()
    if code in {"UNKNOWN_MODEL", "MODEL_NOT_FOUND"}:
        raise UnknownKnowledgeModel("unknown configured model") from None
    if code not in {"", "LLM_COMPLETION_FAILED", "LLM_COMPLETION_REFUSAL", "REFUSAL"}:
        return None
    stop = completion_metadata(detail)
    if stop.get("stopReason") not in (None, "refusal"):
        return None
    if re.match(r"^(?:Plugin LLM completion failed:\s*)?(?:Unknown model|Model not found)\b", message, re.I):
        raise UnknownKnowledgeModel("unknown knowledge model")
    explicit = re.match(r"^(?:Plugin LLM completion failed:\s*)?(?:(?:Isolated completion failed with )?"
                        r"stop[ _]?reason[:=\s]+)?refusal(?:[.:]|$)", message, re.I)
    if (explicit or code in {"LLM_COMPLETION_REFUSAL", "REFUSAL"} or stop.get("stopReason") == "refusal"
            or detail.get("reason") == "refusal" or detail.get("errorKind") == "refusal"):
        return "", {**stop, "stopReason": "refusal"}
    return None


def _clarify(messages, text):
    if not text:
        first, *rest = messages
        return [{**first, "content": first["content"] + " Start the edited file with its first heading."}, *rest]
    return [*messages, {"role": "assistant", "content": text[:500]},
            {"role": "user", "content": (
                "The previous message contains the complete Markdown file. "
                "Please edit that file and reply with its rewritten body only."
            )}]


def complete_edit(backend, messages, *, limit, compact, fallback_models, rejection):
    """Clarify a refused compaction once. Each fallback gets the original task once."""
    log = logging.getLogger(__name__)
    primary = display_model(getattr(backend, "knowledge_primary", None))
    fallbacks = list(dict.fromkeys(name for name in fallback_models if display_model(name) and name != primary))
    attempts = [None] * (2 if compact else 1) + fallbacks
    attempted_routes = set()
    request = messages
    for index, model in enumerate(attempts):
        name = model or primary or "default"
        route = {"fallback_model": model} if model else {}
        if fallbacks:
            route["attempted_routes"] = attempted_routes
        try:
            text, usage = backend.complete_knowledge(
                request, max_tokens=limit, validate=lambda t, u: rejection(t, u) is None, **route,
            )
            reason = rejection(text, usage)
        except DuplicateKnowledgeRoute:
            continue
        except UnknownKnowledgeModel:
            log.warning("Knowledge model not registered model=%s", name)
            if model and index + 1 < len(attempts):
                continue
            return {"ok": False, "reason": "llm-unavailable"}
        except Exception as error:
            log.warning("Knowledge model unavailable model=%s (%s)", name, type(error).__name__)
            return {"ok": False, "reason": "llm-unavailable"}
        if reason is None:
            return {"ok": True, "body": text}
        if reason != "refusal":
            return {"ok": False, "reason": reason}
        category = _code(usage.get("stopCategory"))
        log.warning("knowledge_update phase=%s model=%s reason=refusal stopReason=%s%s",
                    "compaction" if compact else "integration", name,
                    _code(usage.get("stopReason")) or "unknown", f" category={category}" if category else "")
        request = _clarify(messages, text) if compact and index == 0 else messages
    return {"ok": False, "reason": "refusal"}
