"""Bounded TypeSafe Jev decisions for explicitly enabled automatic capture."""
from functools import partial
import math

from .decision import DecisionClient, numeric
from .decision_endpoint import fixed_opener as urlopen, post

from .credentials import profile_secret

DEFAULT_KEY = "TYPESAFE_API_KEY"
QUESTION = {
    "type": "choice",
    "instructions": "Is this message one coherent unit that should be kept together (e.g. a recipe, instructions, one explanation or argument), or a collection of independent statements or requests that each make sense on their own?",
    "criteria": {
        "coherent": "One topic or one connected piece: parts depend on each other and lose meaning when separated (recipe with ingredients and steps, how-to, single explanation).",
        "independent": "Several unrelated statements, facts or requests that each make sense alone.",
        "mixed": "Partly connected, partly independent.",
    },
}


def storage_for_answer(answer, minimum=0.85):
    """Uncertain, absent or invalid answers retain the whole and its parts."""
    if not isinstance(answer, dict) or isinstance(answer.get("confidence"), bool):
        return "both"
    try:
        confidence = float(answer.get("confidence"))
    except (TypeError, ValueError):
        return "both"
    if not math.isfinite(confidence) or not minimum <= confidence <= 1:
        return "both"
    return {"coherent": "whole", "independent": "parts"}.get(answer.get("choice"), "both")


def _credentials(config, home=None):
    options = config.get("captureChunkingJev")
    options = options if isinstance(options, dict) else {}
    explicit = options.get("apiKeyEnv")
    explicit = explicit.strip() if isinstance(explicit, str) else ""
    name = explicit or DEFAULT_KEY
    return options, profile_secret(name, home or config.get("hermesHome")).strip(), name


def credential_status(config, *, hermes_home=None):
    """Report the selected credential source without disclosing names or values."""
    _, key, name = _credentials(config, hermes_home)
    editable = name == DEFAULT_KEY
    return {"configured": bool(key), "source": "default_environment" if editable else "configured_environment",
            "editable": editable}


def decide_storage(text, config, client=None):
    """Ask the selected route once. Unavailable and uncertain decisions keep both."""
    if not text.strip():
        return "both"
    if client is None:
        client = DecisionClient(config, transport=partial(post, opener=urlopen))
    live = client.settings()
    if live.get("captureChunking") is False or live.get("captureChunkingMode", "automatisch") != "automatisch":
        return "both"
    options = live.get("captureChunkingJev")
    options = options if isinstance(options, dict) else {}
    minimum = numeric(options.get("minConfidence"), .85, 0, 1)
    result = client.ask("chunking", text[:60000], {"structure": QUESTION})
    if not result["ok"]:
        return "both"
    return storage_for_answer(result["answers"]["structure"], minimum)
