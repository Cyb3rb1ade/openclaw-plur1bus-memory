"""Local, word-boundary based mood evidence shared by capture and card metadata."""
from __future__ import annotations

from collections import Counter
import math
import re
from unicodedata import normalize


_WORDS = {
    "joy": "glad great happy love freue freuen freust freut froh glücklich fröhlich super danke wunderbar toll gut gelungen 👍 😊 😀 😄 🎉",
    "sadness": "sad sorry traurig trauer schade verlust leider 😢 😭",
    "anger": "angry hate furious wut wütend sauer nervt ärger ärgere ärgert ärgern ärgerlich frust frustriert 😠 😡",
    "fear": "afraid fear anxious panic angst sorge sorgen unsicher warnung warne warnt warnen 😨 😱",
    "disgust": "disgust disgusted gross disgusting ekel ekelig eklig ekelhaft übel 🤢 🤮",
    "surprise": "surprised unexpected überrascht unerwartet wow 😮",
    "trust": "trust vertraue vertraust vertraut vertrauen verlässlich",
    "anticipation": "anticipation erwartung vorfreude gespannt",
}
DIMENSIONS = frozenset(_WORDS)
_DIMENSION = {word: dim for dim, words in _WORDS.items() for word in words.split()}
_QUOTED = re.compile(r'"[^"\n]*"|„[^“\n]*“|“[^”\n]*”|«[^»\n]*»|»[^«\n]*«|^\s*>.*$', re.M)
_REPORTED = re.compile(
    r"\b(?:(?:he|she|they)\s+(?:said|says?|wrote|writes?|reported)|"
    r"(?:er|sie)\s+(?:sagt|sagte|sagten|schrieb|schreibt|berichtet))\b[^,.!?\n]*", re.I,
)
_TOKEN = re.compile(r"\w+|[👍😊😀😄🎉😢😭😠😡😨😱🤢🤮😮]|[,.!?;]")
_DENIAL = {"nicht", "nie", "kein", "keine", "keinen", "never", "no", "not"}


def valence(label):
    if label in ("joy", "trust"):
        return "positive"
    if label in ("sadness", "anger", "fear", "disgust"):
        return "negative"
    return "neutral"


def neutral():
    return {"dominant": "neutral", "intensity": 0.0, "valence": "neutral"}


def local_emotion(text):
    """Count at most one hit per token, avoiding stems inside unrelated words."""
    counts = Counter()
    negated = 0
    own = _REPORTED.sub(" ", _QUOTED.sub(", ", normalize("NFC", text or "")))
    for item in _TOKEN.finditer(own.lower()):
        word = item.group()
        if word in _DENIAL:
            negated = 2
        elif word in (".", ",", "!", "?", ";", "aber", "but"):
            negated = 0
        elif negated:
            negated -= 1
        elif word in _DIMENSION:
            counts[_DIMENSION[word]] += 1
    if not counts:
        return neutral()
    dominant, hits = counts.most_common(1)[0]
    return {"dominant": dominant, "intensity": min(.8, .25 * hits), "valence": valence(dominant)}


def normalized_assessment(value):
    """An untrusted score cannot invent a label or give neutral text an intensity."""
    if not isinstance(value, dict) or value.get("source") not in (None, "own"):
        return None
    label = str(value.get("dominant") or "").lower()
    if label == "love":
        label = "joy"
    if label not in _WORDS and label != "neutral":
        return None
    intensity = value.get("intensity")
    if type(intensity) not in (int, float) or not 0 <= intensity <= 1 or not math.isfinite(intensity):
        return None
    if value.get("valence") not in ("positive", "negative", "neutral"):
        return None
    if label == "neutral" or not round(intensity, 4):
        return neutral()
    return {"dominant": label, "intensity": round(intensity, 4), "valence": valence(label)}
