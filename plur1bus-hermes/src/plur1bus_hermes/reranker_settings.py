"""Bind saved rerankers to the owning profile, provider and exact service address."""
from __future__ import annotations

import json

from .validation import ValidationError

_REMOTE = {"cohere", "omlx", "openai-compatible"}
_PROVIDERS = _REMOTE | {"local-onnx", "local-transformers"}


def _local_document(view):
    from .retrieval_admin import config_path
    path = config_path(view)
    data = json.loads(path.read_text(encoding="utf-8")) if path.exists() else {}
    if not isinstance(data, dict):
        raise ValidationError("invalid profile configuration")
    return data


def _binding(settings):
    from .runtime import OMLX_BASE_URL
    provider = settings.get("provider")
    default = {"cohere": "https://api.cohere.com/v2", "omlx": OMLX_BASE_URL}
    return provider, str(settings.get("baseUrl") or default.get(provider, "")).rstrip("/")


def _credential(settings):
    from .runtime import _omlx_config
    if settings.get("provider") == "cohere":
        return settings.get("apiKeyEnv") or "PLUR1BUS_RERANKER_API_KEY"
    if settings.get("provider") in {"omlx", "openai-compatible"}:
        return _omlx_config(settings)["apiKeyEnv"]
    return None


def _history(document):
    # Never consult inherited preset collections. The owning file is authoritative.
    presets = document.get("rerankerPresets", {})
    if not isinstance(presets, dict):
        raise ValidationError("invalid reranker presets")
    result = {name: item for name, item in presets.items()
              if name in _PROVIDERS and isinstance(item, dict) and item.get("provider") == name}
    current = document.get("reranker") or {}
    last = document.get("lastReranker")
    if isinstance(current, dict) and current.get("provider") in _PROVIDERS:
        last = current["provider"]
        result[last] = current
    return result, last if isinstance(last, str) and last in result else None


def public_presets(view):
    """Keep keys, protocols and any unreviewed fields on the server."""
    from .retrieval_admin import public_config
    history, last = _history(_local_document(view))
    return {"rerankerPresets": {name: public_config(record) for name, record in history.items()},
            "lastReranker": last}


def reviewed_target(view, target):
    """Return the server-only selection and a safe description for the confirmation."""
    return resolve_target(_local_document(view), target, effective=view.config.get("reranker"))


def resolve_target(document, target, *, effective=None):
    """Never infer a new credential from an unrelated provider's live configuration."""
    presets, previous = _history(document)
    provider = target["provider"]
    if provider == "disabled":
        return {"provider": "disabled"}, presets, previous, "retained" if previous else "none"
    known = presets.get(provider, {})
    if provider not in _REMOTE:
        return dict(target), presets, provider, "retained" if any(p in _REMOTE for p in presets) else "none"
    credential = _credential(target)
    for issued in [*presets.values(), effective or {}]:
        if not isinstance(issued, dict) or issued.get("provider") not in _REMOTE:
            continue
        if credential and credential == _credential(issued) and _binding(issued) != _binding(target):
            raise ValidationError("choose a separate credential for a different provider or address")
    if _binding(known) == _binding(target):
        # Retain server-side protocol and model options excluded from the editable projection.
        resolved = {**known, **target}
        if _credential(known) != credential:
            resolved.pop("apiKey", None)
            if not target.get("apiKeyEnv"):
                resolved.pop("apiKeyEnv", None)
            return resolved, presets, provider, "replace-target"
        return resolved, presets, provider, "same-target"
    return dict(target), presets, provider, "replace-target" if known else "new-target"


def native_selection(document, values, default_model):
    """Keep unrelated native setup edits from moving/removing an existing credential."""
    current = document.get("reranker", {})
    if current and not any(k.startswith("reranker") for k in values):
        return {"reranker": current}
    presets, _ = _history(document)
    provider = str(values.get("rerankerProvider", current.get("provider", "local-transformers")))
    if provider not in _PROVIDERS | {"disabled"}:
        raise ValidationError("unsupported reranker")
    stored = presets.get(provider, {})
    target = {"provider": provider, "model": str(values.get("rerankerModel", stored.get("model", default_model)))}
    if provider in {"openai-compatible", "omlx"}:
        address = str(values.get("rerankerBaseUrl", stored.get("baseUrl") or "")).strip()
        if address:
            from .runtime import _retrieval_endpoint
            _retrieval_endpoint(address)
            target["baseUrl"] = address
        elif provider == "openai-compatible":
            raise ValidationError("reranker requires an explicit endpoint")
    if provider in _REMOTE and _binding(stored) == _binding(target):
        if stored.get("apiKeyEnv"):
            target["apiKeyEnv"] = stored["apiKeyEnv"]
    elif provider == "cohere":
        target["apiKeyEnv"] = "PLUR1BUS_RERANKER_API_KEY"
    elif stored.get("apiKeyEnv") or stored.get("apiKey"):
        raise ValidationError("review a new endpoint and credential together in provider settings")
    elif provider == "openai-compatible":
        target["apiKeyEnv"] = "PLUR1BUS_RERANKER_API_KEY"
    if provider not in _REMOTE and provider != "disabled":
        target = {**stored, **target}
        for name in ("baseUrl", "apiKeyEnv", "apiKey", "protocol"):
            target.pop(name, None)
    target.update({
        "fallbackProvider": str(values.get("rerankerFallback", stored.get("fallbackProvider", "local-transformers"))),
        "fallbackModel": str(values.get("rerankerFallbackModel", stored.get("fallbackModel", default_model))),
    })
    selected, history, last, _ = resolve_target(document, target)
    history.pop(provider, None)
    return {"reranker": selected, "rerankerPresets": history, "lastReranker": last}
