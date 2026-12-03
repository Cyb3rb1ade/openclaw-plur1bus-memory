#!/bin/bash
# Bilingual TTS - generates German + Polish audio
# Usage: tts-bilingual.sh <agent-id> "<german-text>" "<polish-text>"
# Or: tts-bilingual.sh <agent-id> --stdin (JSON array with de/pl versions)
# Output (one or both lines, only if TTS enabled):
#   OK_DE:/path/to/de.ogg
#   OK_PL:/path/to/pl.ogg

AGENT_ID="$1"
set -o pipefail
[ "$AGENT_ID" = bernhardine ] || { echo "ERR:invalid agent" >&2; exit 1; }

WORKSPACE="/root/.openclaw/workspace-bernhardine"
MANAGER="${WORKSPACE}/skills/telegram-tts-toggle/bin/tts-manager.sh"
GENERATOR="${WORKSPACE}/skills/telegram-tts-toggle/bin/tts-generate.sh"

if ! "$MANAGER" is-enabled "$AGENT_ID" >/dev/null 2>&1; then
    exit 0
fi

validate_bilingual_input() {
    python3 -c '
import json, sys
try:
    raw = sys.stdin.buffer.read(500001)
    if len(raw) > 500000:
        raise ValueError()
    if sys.argv[2] == "json":
        versions = json.loads(raw)
        if not isinstance(versions, list) or len(versions) != 2:
            raise ValueError()
        texts = {item["id"]: item["text"] for item in versions}
    else:
        de, pl = raw.decode("utf-8").split("\0")
        texts = {"de": de, "pl": pl}
    if set(texts) != {"de", "pl"} or any(
        not isinstance(text, str) or not text.strip() or "\0" in text for text in texts.values()
    ):
        raise ValueError()
    if sys.argv[1] == "json":
        ordered = [{"id": lang, "text": texts[lang]} for lang in ("de", "pl")]
        output = json.dumps(ordered, ensure_ascii=False, separators=(",", ":"))
    else:
        output = "".join(texts[lang] + "\0" for lang in ("de", "pl"))
    sys.stdout.buffer.write(output.encode("utf-8"))
except (ValueError, KeyError, TypeError):
    sys.exit("ERR:DE+PL requires both nonempty German and Polish versions")
' "$1" "$2"
}

read_bilingual_input() {
    local format="$1"
    shift 2
    if [ "$#" -eq 1 ] && [ "$1" = "--stdin" ]; then
        validate_bilingual_input "$format" json
    else
        printf '%s\0%s' "$1" "$2" | validate_bilingual_input "$format" positional
    fi
}

mkdir -p /tmp/openclaw

RUN_ID="$(date +%Y%m%d-%H%M%S-%N)-$$"
DE_OUT="/tmp/openclaw/tts-response-${AGENT_ID}-${RUN_ID}-de"
PL_OUT="/tmp/openclaw/tts-response-${AGENT_ID}-${RUN_ID}-pl"

DE_VOICE=$("$MANAGER" get-voice "$AGENT_ID" 2>/dev/null || echo "de-DE-SeraphinaMultilingualNeural")
PL_VOICE="pl-PL-ZofiaNeural"
DE_FALLBACK_VOICE="dii"
case "$DE_VOICE" in
    el-*|el:*)
        # One ElevenLabs speaker for every language, including mixed text.
        PL_VOICE="$DE_VOICE"
        DE_FALLBACK_VOICE=""
        ;;
esac

case "$DE_VOICE" in
    el-*|el:*)
        bridge=(python3 /root/.openclaw/tools/plur1bus-speech-bridge.py bilingual "$AGENT_ID" "$DE_VOICE" "/tmp/openclaw/tts-response-${AGENT_ID}-${RUN_ID}")
        payload=$(read_bilingual_input json "$@") || exit 1
        printf '%s' "$payload" | "${bridge[@]}"
        exit $?
        ;;
esac

mapfile -d '' -t versions < <(read_bilingual_input nul "$@")
[ "${#versions[@]}" -eq 2 ] || exit 1
DE_TEXT="${versions[0]}"
PL_TEXT="${versions[1]}"

requested=0
generated=0

if [ -n "$(printf '%s' "$DE_TEXT" | tr -d '[:space:]')" ]; then
    requested=$((requested + 1))
    if printf '%s' "$DE_TEXT" | "$GENERATOR" --stdin "$DE_VOICE" "${DE_OUT}.wav" >/dev/null \
        || { [ -n "$DE_FALLBACK_VOICE" ] && printf '%s' "$DE_TEXT" | "$GENERATOR" --stdin "$DE_FALLBACK_VOICE" "${DE_OUT}.wav" >/dev/null; }; then
        if [ -s "${DE_OUT}.wav" ] && ffmpeg -y -v error -i "${DE_OUT}.wav" -c:a libopus -b:a 64k "${DE_OUT}.ogg" && [ -s "${DE_OUT}.ogg" ]; then
            echo "OK_DE:${DE_OUT}.ogg"
            generated=$((generated + 1))
        else
            echo "ERR_DE:conversion_failed" >&2
            rm -f "${DE_OUT}.ogg"
        fi
    else
        echo "ERR_DE:generation_failed" >&2
    fi
    rm -f "${DE_OUT}.wav"
fi

if [ -n "$(printf '%s' "$PL_TEXT" | tr -d '[:space:]')" ]; then
    requested=$((requested + 1))
    if printf '%s' "$PL_TEXT" | "$GENERATOR" --stdin "$PL_VOICE" "${PL_OUT}.wav" >/dev/null; then
        if [ -s "${PL_OUT}.wav" ] && ffmpeg -y -v error -i "${PL_OUT}.wav" -c:a libopus -b:a 64k "${PL_OUT}.ogg" && [ -s "${PL_OUT}.ogg" ]; then
            echo "OK_PL:${PL_OUT}.ogg"
            generated=$((generated + 1))
        else
            echo "ERR_PL:conversion_failed" >&2
            rm -f "${PL_OUT}.ogg"
        fi
    else
        echo "ERR_PL:generation_failed" >&2
    fi
    rm -f "${PL_OUT}.wav"
fi

if [ "$generated" -lt "$requested" ]; then
    exit 1
fi
