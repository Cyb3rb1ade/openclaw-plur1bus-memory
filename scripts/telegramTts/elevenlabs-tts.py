#!/usr/bin/env python3
"""Sprachausgabe ueber ElevenLabs (nur TTS; STT bleibt bei der Parakeet-Bridge).

    elevenlabs-tts.py say TEXT|--stdin [--voice el-otto|el:<voice_id>] [--model ID] [--out datei.mp3|.wav|.ogg]
    elevenlabs-tts.py voices                 Stimmenkatalog (Aliase fuer /sabbel)
    elevenlabs-tts.py voice-ok STIMME        Exit 0, wenn Alias oder el:<id> gueltig aussieht
    elevenlabs-tts.py models                 Modelle mit Deutsch, live von der API
    elevenlabs-tts.py set-model ID           Standardmodell dauerhaft setzen
    elevenlabs-tts.py search BEGRIFF [male|female]   deutsche Bibliotheksstimmen suchen
    elevenlabs-tts.py quota                  verbrauchte Zeichen im Abrechnungszeitraum

Schluessel: ELEVENLABS_API_KEY oder /root/.openclaw/secrets/elevenlabs-api-key
Bis zu 60.000 Zeichen pro Sprachausgabe. Lange Texte als UTF-8 ueber --stdin
uebergeben. Das aktuelle Kontingent zeigt der Befehl quota.

Fehler gehen nach stderr mit Exit 1; bei ElevenLabs bleibt die Textantwort erhalten.
Nur Standardbibliothek, laeuft mit dem System-python3.
"""
from bisect import bisect_right
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request

API = "https://api.elevenlabs.io"
KEY_FILE = "/root/.openclaw/secrets/elevenlabs-api-key"
SETTINGS = "/root/.openclaw/settings/elevenlabs.json"
# Mehrsprachiges Modell mit konsistenter Stimme bei Sprachwechseln.
DEFAULT_MODEL = "eleven_v4"
SPEECH_MAX_CHARS = 60_000
# Two fields, up to 12 bytes per escaped code point, plus tags and JSON metadata.
MAX_STDIN_BYTES = 2 * SPEECH_MAX_CHARS * 12 + 4096
HTTP_TIMEOUT_SECONDS = 900
MODEL_REQUEST_LIMITS = {
    "eleven_v4": 100_000,
    "eleven_v4_turbo": 100_000,
    "eleven_flash_v2_5": 40_000,
    "eleven_turbo_v2_5": 40_000,
    "eleven_multilingual_v2": 10_000,
    "eleven_v3": 5_000,
    "eleven_v3_conversational": 5_000,
}
UNKNOWN_MODEL_REQUEST_LIMIT = 5_000
REQUEST_MARGIN_CHARS = 100

# Die beliebtesten deutschen Library-Stimmen nach Nutzung im letzten Jahr
# (Stand 14.10.26, je drei maennlich/weiblich). Ausgelassen: "Niander Wallace"
# (Filmfigur) und "Carola" (Live-Moderation aktiv). Beschreibung = API-Label.
VOICES = {
    "el-otto": ("FTNCalFNG5bRnkkaP5Ug", "Otto", "maennlich", "Casual and Normal, Erzaehlstimme"),
    "el-ben": ("aTTiK3YzK3dXETpuDE2h", "Ben", "maennlich", "Effortless and Casual, jung, Gespraech"),
    "el-mark": ("fzqS9sNPYJhLlhsfDm0l", "Mark", "maennlich", "Interesting and Fun, Gespraech"),
    "el-susi": ("v3V1d2rk6528UrLKRuy8", "Susi", "weiblich", "Effortless and Confident, Gespraech"),
    "el-lea": ("7eVMgwCnXydb3CikjV7a", "Lea", "weiblich", "Clear and Feminine, Erzaehlstimme"),
    "el-ava": ("AnvlJBAqSLDzEevYr9Ap", "Ava", "weiblich", "Youthful, Authentic and Friendly, jung"),
}
def _key() -> str:
    key = os.getenv("ELEVENLABS_API_KEY", "").strip()
    if not key:
        try:
            with open(KEY_FILE, encoding="utf-8") as fh:
                key = fh.read().strip()
        except OSError as err:
            sys.exit(f"ElevenLabs-Schluessel fehlt ({KEY_FILE}): {err}")
    return key


def _request(path: str, body: dict | None = None) -> bytes:
    req = urllib.request.Request(
        API + path,
        data=json.dumps(body, ensure_ascii=False).encode("utf-8") if body is not None else None,
        headers={"xi-api-key": _key(), "Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
            return resp.read()
    except urllib.error.HTTPError as err:
        sys.exit(f"ElevenLabs HTTP {err.code}")
    except (urllib.error.URLError, TimeoutError) as err:
        sys.exit("ElevenLabs nicht erreichbar")


def _model() -> str:
    env = os.getenv("ELEVENLABS_MODEL", "").strip()
    if env:
        return env
    try:
        with open(SETTINGS, encoding="utf-8") as fh:
            return json.load(fh).get("model") or DEFAULT_MODEL
    except (OSError, ValueError):
        return DEFAULT_MODEL


def _voice_id(voice: str) -> str:
    voice = voice.strip()
    if voice.startswith("el:") and len(voice) > 10:
        return voice[3:]
    if voice in VOICES:
        return VOICES[voice][0]
    sys.exit(f"Unbekannte ElevenLabs-Stimme '{voice}'. Aliase: {', '.join(VOICES)}; "
             "beliebige Library-Stimme als el:<voice_id>.")


BRACKETS = re.compile(r"\[([^\[\]]+)\]")


def _speech_chunks(text: str, model: str) -> list[str]:
    limit = MODEL_REQUEST_LIMITS.get(model, UNKNOWN_MODEL_REQUEST_LIMIT) - REQUEST_MARGIN_CHARS
    if len(text) <= limit:
        return [text]

    tags = [match.span() for match in BRACKETS.finditer(text) if not match[1].isdigit()]
    tag_starts = [start for start, _ in tags]
    if any(end - start >= limit for start, end in tags):
        sys.exit("Speech tag too long for model")

    def outside_tag(position):
        index = bisect_right(tag_starts, position) - 1
        return tags[index][0] if index >= 0 and position < tags[index][1] else position

    sentence_end = re.compile(r"""(?<![.!?…。！？])[.!?…。！？]+["'”’»)]*(?=\s|\[|$)|\n+""")
    sentences = sorted({outside_tag(match.end()) for match in sentence_end.finditer(text)})
    spaces = sorted({outside_tag(match.start()) for match in re.finditer(r"\s+", text)})
    chunks = []
    start = 0
    while len(text) - start > limit:
        end = outside_tag(start + limit)
        for boundaries in (sentences, spaces):
            index = bisect_right(boundaries, end) - 1
            if index >= 0 and boundaries[index] > start and not text[start:boundaries[index]].isspace():
                end = boundaries[index]
                break
        chunks.append(text[start:end])
        start = end
    chunks.append(text[start:])
    return chunks


def _synthesize(text: str, voice: str, model: str, out: str) -> None:
    endpoint = f"/v1/text-to-speech/{_voice_id(voice)}?output_format=mp3_44100_128"
    target = Path(out)
    with tempfile.TemporaryDirectory(prefix=".elevenlabs-", dir=target.parent) as temp:
        directory = Path(temp)
        parts = []
        for index, chunk in enumerate(_speech_chunks(text, model)):
            audio = _request(endpoint, {"text": chunk, "model_id": model})
            if len(audio) < 512:
                sys.exit(f"ElevenLabs lieferte nur {len(audio)} Bytes.")
            part = directory / f"part-{index}.mp3"
            part.write_bytes(audio)
            parts.append(part)

        result = parts[0]
        if len(parts) > 1 or target.suffix != ".mp3":
            source = ["-i", str(result)]
            if len(parts) > 1:
                playlist = directory / "concat.txt"
                playlist.write_text("".join(f"file {part.name}\n" for part in parts), encoding="utf-8")
                source = ["-f", "concat", "-safe", "1", "-i", str(playlist)]
            codec = []
            if target.suffix == ".mp3":
                codec = ["-c:a", "copy"]
            elif target.suffix in (".ogg", ".opus"):
                codec = ["-c:a", "libopus", "-b:a", "64k"]
            result = directory / ("audio" + target.suffix)
            res = subprocess.run(["ffmpeg", "-nostdin", "-y", "-v", "error", *source, *codec, str(result)],
                                 capture_output=True)
            if res.returncode != 0:
                sys.exit("ffmpeg conversion failed")
        if not result.is_file() or not result.stat().st_size:
            sys.exit("Audio output missing or empty")
        result.replace(target)
    print(f"{out} ({len(text)} Zeichen, {voice}, {model})")


def say(text: str, voice: str, model: str, out: str) -> None:
    text = text.strip()
    if not text:
        sys.exit("Kein Text.")
    if len(text) > SPEECH_MAX_CHARS:
        prefix = text[:SPEECH_MAX_CHARS - 1]
        if not text[SPEECH_MAX_CHARS - 1].isspace():
            prefix = re.sub(r"\S+$", "", prefix)
        text = prefix.rstrip() + "…"
        print("speech_truncated:characters", file=sys.stderr)
    _synthesize(text, voice, model, out)


# Prepared text never passes through the legacy truncation path. Tags are closed
# metadata insertions: removing them must reproduce every canonical code point.
PREPARED_TAGS = {"neutral", "warm", "serious", "firm", "happy", "soft", "thoughtful",
                 "playful", "excited", "sad", "whispering", "shouting", "laughs",
                 "chuckles", "sighs", "gasps"}

def say_prepared(payload: dict, voice: str, model: str, out: str) -> None:
    if not isinstance(payload, dict) or payload.get("version") != 1:
        raise ValueError("invalid prepared version")
    text, speech = payload.get("text"), payload.get("speech")
    if not isinstance(text, str) or not isinstance(speech, str) or not text.strip() or len(text) > SPEECH_MAX_CHARS:
        raise ValueError("invalid canonical text")
    if re.search(r"[\[\]]", re.sub(r"\[\d+\]", "", text)):
        raise ValueError("raw directions")
    # Walk insertions, leaving numeric citations as spoken canonical text.
    cursor, remaining, tags = 0, [], 0
    for match in BRACKETS.finditer(speech):
        remaining.append(speech[cursor:match.start()])
        if match.group(1) in PREPARED_TAGS:
            tags += 1
        elif match.group(1).isdigit():
            remaining.append(match.group(0))
        else:
            raise ValueError("unknown speech tag")
        cursor = match.end()
    remaining.append(speech[cursor:])
    if tags > 64 or "".join(remaining) != text:
        raise ValueError("speech changes canonical words")
    _synthesize(speech, voice, model, out)


def voices() -> None:
    print("--- ElevenLabs (Cloud, Kontingent: elevenlabs-tts.py quota) ---")
    for alias, (_vid, name, gender, desc) in VOICES.items():
        print(f"  {alias:15s} - {gender:9s} {name}: {desc}")
    print("  el:<voice_id>   - jede andere Library-Stimme (Suche: elevenlabs-tts.py search <begriff>)")
    print(f"  Modell: {_model()} (aendern: elevenlabs-tts.py set-model <id>)")


def models() -> None:
    data = json.loads(_request("/v1/models"))
    current = _model()
    for m in data:
        langs = {lang.get("language_id") for lang in m.get("languages", [])}
        if m.get("can_do_text_to_speech") and "de" in langs:
            mark = "  <- aktuell" if m["model_id"] == current else ""
            print(f"  {m['model_id']:26s} {m.get('name')}, max {m.get('maximum_text_length_per_request')} Zeichen{mark}")


def set_model(model: str) -> None:
    if model not in MODEL_REQUEST_LIMITS:
        sys.exit(f"Unbekanntes Modell '{model}'. Erlaubt: {', '.join(sorted(MODEL_REQUEST_LIMITS))}")
    os.makedirs(os.path.dirname(SETTINGS), exist_ok=True)
    with open(SETTINGS, "w", encoding="utf-8") as fh:
        json.dump({"model": model}, fh)
    print(f"Standardmodell: {model}")


def search(term: str, gender: str | None) -> None:
    from urllib.parse import urlencode
    q = {"page_size": 15, "language": "de", "search": term, "sort": "usage_character_count_1y"}
    if gender:
        q["gender"] = gender
    data = json.loads(_request("/v1/shared-voices?" + urlencode(q)))
    for v in data.get("voices", []):
        print(f"  el:{v['voice_id']}  {v['name'][:45]:45s} {v.get('gender')}, {v.get('age')}, {v.get('use_case')}")


def quota() -> None:
    d = json.loads(_request("/v1/user/subscription"))
    print(f"{d.get('tier')}: {d.get('character_count')} von {d.get('character_limit')} Zeichen verbraucht")


def _read_stdin() -> str:
    raw = sys.stdin.buffer.read(MAX_STDIN_BYTES + 1)
    if len(raw) > MAX_STDIN_BYTES:
        raise ValueError("speech payload too large")
    return raw.decode("utf-8")


def main() -> None:
    args = sys.argv[1:]
    if not args:
        sys.exit(__doc__)
    cmd = args.pop(0)
    if cmd == "say-prepared":
        if len(args) != 4 or args[0] != "--voice" or args[2] != "--out":
            sys.exit("Invalid prepared options")
        try:
            say_prepared(json.loads(_read_stdin()), args[1], _model(), args[3])
        except (ValueError, TypeError):
            sys.exit("Invalid prepared speech")
        except OSError:
            sys.exit("Audio output failed")
    elif cmd == "say" and args:
        text, voice, model, out = args.pop(0), "el-otto", _model(), "/tmp/openclaw/elevenlabs.mp3"
        while args:
            flag = args.pop(0)
            if not args:
                sys.exit(f"Wert fehlt fuer {flag}")
            val = args.pop(0)
            if flag == "--voice":
                voice = val
            elif flag == "--model":
                model = val
            elif flag == "--out":
                out = val
            else:
                sys.exit(f"Unbekannte Option {flag}")
        try:
            say(_read_stdin() if text == "--stdin" else text, voice, model, out)
        except ValueError:
            sys.exit("Invalid speech input")
        except OSError:
            sys.exit("Audio output failed")
    elif cmd == "voices":
        voices()
    elif cmd == "voice-ok" and len(args) == 1:
        v = args[0]
        sys.exit(0 if v in VOICES or (v.startswith("el:") and len(v) > 10) else 1)
    elif cmd == "models":
        models()
    elif cmd == "set-model" and len(args) == 1:
        set_model(args[0])
    elif cmd == "search" and args:
        search(args[0], args[1] if len(args) > 1 else None)
    elif cmd == "quota":
        quota()
    else:
        sys.exit(__doc__)


if __name__ == "__main__":
    main()
