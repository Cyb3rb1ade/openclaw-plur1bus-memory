"""Deterministic cognition helpers used by the Hermes PLUR1BUS runtime."""

from __future__ import annotations

import re
import threading

from .torch_lock import TORCH_LOCK as _TORCH_LOCK
from datetime import datetime, timedelta, timezone
from typing import Any, Callable


from .emotion_evidence import local_emotion, neutral, normalized_assessment
from .experience import selection


_NEGATIONS = {"not", "never", "no", "nicht", "nie", "kein", "keine", "keinen"}
_STOP = {
    "aber", "auch", "das", "der", "die", "ein", "eine", "for", "ist", "mit",
    "the", "und", "von", "was", "with", "you",
}


_T2_CLASSIFIERS: dict[str, Callable[[str], dict[str, Any]]] = {}
_T2_CLASSIFIER_LOCK = threading.RLock()
_MAX_T2_CLASSIFIERS = 8

_DE_MONTHS = {
    "januar": 1,
    "februar": 2,
    "märz": 3,
    "maerz": 3,
    "april": 4,
    "mai": 5,
    "juni": 6,
    "juli": 7,
    "august": 8,
    "september": 9,
    "oktober": 10,
    "november": 11,
    "dezember": 12,
}
_EN_MONTHS = {
    "january": 1,
    "february": 2,
    "march": 3,
    "april": 4,
    "may": 5,
    "june": 6,
    "july": 7,
    "august": 8,
    "september": 9,
    "october": 10,
    "november": 11,
    "december": 12,
}
_WEEKDAYS = {
    "monday": 0,
    "tuesday": 1,
    "wednesday": 2,
    "thursday": 3,
    "friday": 4,
    "saturday": 5,
    "sunday": 6,
    "montag": 0,
    "dienstag": 1,
    "mittwoch": 2,
    "donnerstag": 3,
    "freitag": 4,
    "samstag": 5,
    "sonntag": 6,
}
_DURATION_PHRASES = re.compile(
    r"\b(?:bis\s+(?:heute|jetzt|dato)|until\s+(?:today|now)|"
    r"up\s+to\s+(?:today|now)|so\s+far|to\s+date)\b"
    r"(?!\s+(?:abend|mittag|nachmittag|vormittag|früh|frueh|morgen|nacht|"
    r"um\b|\d|evening|noon|afternoon|morning|night|at\b))",
    re.I,
)


def _local_t2_classifier(config: dict[str, Any]) -> tuple[Callable[[str], dict[str, Any]] | None, str]:
    """Lazily load an explicitly configured local-only emotion classifier."""
    model_name = str(config.get("model") or "").strip()
    backend = str(config.get("backend") or "transformers").lower()
    if not model_name:
        return None, "not-configured"
    cache_key = f"{backend}:{model_name}:{repr(config.get('labelMap'))}:{repr(config.get('labels'))}"
    with _T2_CLASSIFIER_LOCK:
        cached = _T2_CLASSIFIERS.get(cache_key)
        if cached is not None:
            return cached, "ready"
        try:
            if backend == "transformers":
                from transformers import AutoModelForSequenceClassification, AutoTokenizer  # type: ignore[import-not-found]
                import torch  # type: ignore[import-not-found]

                with _TORCH_LOCK:
                    tokenizer = AutoTokenizer.from_pretrained(model_name, local_files_only=True)
                    model = AutoModelForSequenceClassification.from_pretrained(model_name, local_files_only=True)
                    model.eval()
                label_map = config.get("labelMap") if isinstance(config.get("labelMap"), dict) else {}
                id_to_label = getattr(model.config, "id2label", {})

                def classify(text: str) -> dict[str, Any]:
                    inputs = tokenizer(text, truncation=True, max_length=512, return_tensors="pt")
                    with _TORCH_LOCK, torch.inference_mode():
                        logits = model(**inputs).logits[0]
                    scores = logits.softmax(dim=-1).tolist()
                    index = max(range(len(scores)), key=scores.__getitem__)
                    raw_label = str(id_to_label.get(index, index))
                    dominant = str(label_map.get(raw_label, raw_label)).lower()
                    valence = "positive" if dominant in {"joy", "love", "trust"} else "negative" if dominant in {"sadness", "anger", "fear"} else "neutral"
                    return {"dominant": dominant, "intensity": scores[index], "valence": valence}

            elif backend == "sentence-transformers":
                from sentence_transformers import SentenceTransformer  # type: ignore[import-not-found]

                labels = config.get("labels") if isinstance(config.get("labels"), dict) else {}
                prototypes = {str(name).lower(): str(example) for name, example in labels.items() if str(example).strip()}
                if not prototypes:
                    return None, "sentence-transformers-labels-required"
                names = list(prototypes)
                with _TORCH_LOCK:
                    model = SentenceTransformer(model_name, local_files_only=True)
                    vectors = model.encode([prototypes[name] for name in names], normalize_embeddings=True)

                def classify(text: str) -> dict[str, Any]:
                    with _TORCH_LOCK:
                        vector = model.encode([text], normalize_embeddings=True)[0]
                    scores = [sum(float(a) * float(b) for a, b in zip(vector, prototype)) for prototype in vectors]
                    index = max(range(len(scores)), key=scores.__getitem__)
                    dominant = names[index]
                    valence = "positive" if dominant in {"joy", "love", "trust"} else "negative" if dominant in {"sadness", "anger", "fear"} else "neutral"
                    return {"dominant": dominant, "intensity": max(0.0, min(1.0, (scores[index] + 1.0) / 2.0)), "valence": valence}

            else:
                return None, "unsupported-backend"
        except (ImportError, OSError, RuntimeError, TypeError, ValueError):
            return None, "local-model-unavailable"
        if len(_T2_CLASSIFIERS) >= _MAX_T2_CLASSIFIERS:
            # Model instances are process-local and potentially large.  Keep a
            # bounded cache instead of retaining arbitrary profile models.
            _T2_CLASSIFIERS.pop(next(iter(_T2_CLASSIFIERS)))
        _T2_CLASSIFIERS[cache_key] = classify
        return classify, "ready"


def _tokens(text: str) -> list[str]:
    return re.findall(r"[\wäöüß-]+", str(text or "").lower())


def analyze_text(text: str, *, now: datetime | None = None) -> dict[str, Any]:
    """Return emotion, quality, temporal, and intent signals without an LLM call."""
    words = _tokens(text)
    temporal = parse_temporal_hints(text, now=now)
    has_subject = bool(re.search(r"\b(ich|i|we|wir|er|sie|they|he|she|bernd)\b", text, re.I))
    has_predicate = bool(re.search(r"\b(ist|sind|war|hat|will|is|are|was|has|wants?)\b", text, re.I))
    specificity = min(1.0, (len(set(words)) / 18.0) + (0.2 if temporal else 0.0))
    fact_quality = round(min(1.0, specificity + (0.15 if has_subject and has_predicate else 0.0)), 4)
    return {
        "emotion": local_emotion(text),
        "factQuality": fact_quality,
        "temporal": temporal,
        "question": "?" in str(text),
        "continuationSignal": bool(
            re.search(r"\b(weiter|nochmal|again|continue|wie gesagt|as discussed)\b", text, re.I)
        ),
    }


def analyze_text_tiered(
    text: str,
    config: dict[str, Any],
    *,
    now: datetime | None = None,
    complete_json=None,
    decision=None,
    t2_classifier: Callable[[str], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Route emotion analysis through T1/T2/T3 with explicit fail-soft metadata."""
    result = analyze_text(text, now=now)
    emotion_config = config.get("emotion") if isinstance(config.get("emotion"), dict) else {}
    requested = str(emotion_config.get("tier") or "auto").lower()
    if requested not in {"auto", "t1", "t2", "t3"}:
        requested = "auto"
    result["emotion"]["requestedTier"] = requested
    result["emotion"]["tierUsed"] = "t1"
    t2_config = emotion_config.get("t2") if isinstance(emotion_config.get("t2"), dict) else {}
    use_t2 = requested in {"auto", "t2", "t3"} and t2_config.get("enabled") is not False
    t2_reason = "disabled"
    if use_t2:
        classifier = t2_classifier
        if classifier is None:
            classifier, t2_reason = _local_t2_classifier(t2_config)
        else:
            t2_reason = "injected"
        if classifier is not None:
            try:
                classified = normalized_assessment(classifier(text))
            except (RuntimeError, TypeError, ValueError):
                classified = None
                t2_reason = "classifier-error"
            if classified is not None:
                result["emotion"].update({**classified, "tierUsed": "t2"})
            else:
                t2_reason = "invalid-classifier-result"
        if result["emotion"]["tierUsed"] != "t2":
            result["emotion"]["fallback"] = f"t2-{t2_reason}-to-t1"
    t3 = emotion_config.get("t3", {})
    if not isinstance(t3, dict) or t3.get("enabled") is False or requested not in ("auto", "t3"):
        return result
    if requested == "auto":
        threshold = t3.get("escalationConfidence", .85)
        if (t3.get("enabled") is not True or type(threshold) not in (float, int)
                or not 0 <= threshold <= 1 or result["emotion"]["intensity"] >= threshold):
            return result
    level, _ = selection(config, str(config.get("agentId") or "default"))
    if level in ("aware", "accurate"):
        return result
    from .emotion_decision import classify_t3
    assessment, reason = classify_t3(text, t3, complete_json, decision)
    if assessment is None:
        if reason == "not-attributable":
            result["emotion"].update(neutral())
        result["emotion"]["fallback"] = f"t3-{reason}-to-{result['emotion']['tierUsed']}"
    else:
        result["emotion"].pop("fallback", None)
        result["emotion"].update({**assessment, "tierUsed": "t3"})
    return result


def parse_temporal_hints(
    text: str,
    *,
    now: datetime | None = None,
) -> list[dict[str, str]]:
    """Parse a small safe subset of relative German and English time hints."""
    reference = now or datetime.now(timezone.utc)
    hints = []
    patterns = (
        (r"\b(heute|today)\b", 0),
        (r"\b(morgen|tomorrow)\b", 1),
        (r"\b(gestern|yesterday)\b", -1),
        (r"\b(übermorgen|day after tomorrow)\b", 2),
    )
    for pattern, days in patterns:
        match = re.search(pattern, text, re.I)
        if match:
            hints.append({
                "source": match.group(0),
                "resolvedDate": (reference + timedelta(days=days)).date().isoformat(),
            })
    return hints


def parse_temporal_range(
    text: str,
    *,
    now: datetime | None = None,
    timezone_name="UTC",
) -> dict[str, str] | None:
    """Convert a local recall period to half-open UTC instants, independent of claim validity."""
    from .recall_calendar import calendar_range
    reference = now or datetime.now(timezone.utc)
    value = str(text or "")

    # Event-reference anchors need a second recall to resolve their event.
    # This range-only helper must not mistake date words inside the event name
    # for a calendar constraint or return an anchor-shaped compatibility value.
    if re.search(r"\b(?:nach\s+dem|after\s+the)\s+.+$", value, re.I):
        return None

    # Duration phrases describe elapsed time, not a request to narrow recall
    # to a day. Strip only the phrase so a separate remaining anchor can still
    # resolve. Explicit same-day deadlines intentionally remain untouched.
    value = _DURATION_PHRASES.sub(" ", value)

    return calendar_range(value, reference, timezone_name, {**_DE_MONTHS, **_EN_MONTHS}, _WEEKDAYS)


def extract_open_threads(text: str, *, limit: int = 5) -> list[str]:
    """Extract explicit questions, corrections, TODOs and future commitments."""
    threads = []
    for segment in re.split(r"(?<=[.!?])\s+|\n+", str(text or "")):
        candidate = segment.strip()
        if not candidate:
            continue
        if (
            candidate.endswith("?")
            or re.match(r"^(?:correction|korrektur)\s*:", candidate, re.I)
            or re.match(r"^(?:(?:bitte\s+)?korrigier(?:e|en)?|ich\s+korrigiere)\b", candidate, re.I)
            or re.search(r"\b(todo|offen|später|later|noch machen|muss noch|will do)\b", candidate, re.I)
        ):
            threads.append(candidate[:500])
        if len(threads) >= limit:
            break
    return threads


def contradiction_score(first: str, second: str) -> float:
    """Score likely lexical contradictions with shared claims and opposite negation."""
    first_words = set(_tokens(first)) - _STOP
    second_words = set(_tokens(second)) - _STOP
    if not first_words or not second_words:
        return 0.0
    shared = first_words & second_words
    overlap = len(shared) / max(1, min(len(first_words), len(second_words)))
    first_negated = bool(first_words & _NEGATIONS)
    second_negated = bool(second_words & _NEGATIONS)
    if first_negated == second_negated or overlap < 0.35:
        return 0.0
    return round(min(1.0, overlap + 0.25), 4)
