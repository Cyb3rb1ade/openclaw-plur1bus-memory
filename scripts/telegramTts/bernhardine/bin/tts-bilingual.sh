#!/bin/bash
# Bilingual TTS - generates German + Polish audio
# Usage: tts-bilingual.sh <agent-id> "<german-text>" "<polish-text>"
# Or: tts-bilingual.sh <agent-id> --stdin (JSON array with de/pl versions)
# Output (one or both lines, only if TTS enabled):
#   OK_DE:/path/to/de.ogg
#   OK_PL:/path/to/pl.ogg

AGENT_ID="$1"
DE_TEXT="$2"
PL_TEXT="$3"
set -o pipefail
[ "$AGENT_ID" = bernhardine ] || { echo "ERR:invalid agent" >&2; exit 1; }

WORKSPACE="/root/.openclaw/workspace-bernhardine"
MANAGER="${WORKSPACE}/skills/telegram-tts-toggle/bin/tts-manager.sh"
GENERATOR="${WORKSPACE}/skills/telegram-tts-toggle/bin/tts-generate.sh"

if ! "$MANAGER" is-enabled "$AGENT_ID" >/dev/null 2>&1; then
    exit 0
fi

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
        if [ "$#" -eq 2 ] && [ "$DE_TEXT" = "--stdin" ]; then
            "${bridge[@]}"
        else
            printf '%s\0%s' "$DE_TEXT" "$PL_TEXT" |
              python3 -c 'import json,sys
de, pl = sys.stdin.buffer.read().decode("utf-8").split("\0")
sys.stdout.buffer.write(json.dumps([{"id":"de","text":de},{"id":"pl","text":pl}],ensure_ascii=False).encode("utf-8"))' |
              "${bridge[@]}"
        fi
        exit $?
        ;;
esac

if [ "$#" -eq 2 ] && [ "$DE_TEXT" = "--stdin" ]; then
    mapfile -d '' -t versions < <(python3 -c '
import json, sys
try:
    versions = json.load(sys.stdin)
    if not isinstance(versions, list) or len(versions) != 2:
        sys.exit(1)
    texts = {item["id"]: item["text"] for item in versions}
    if set(texts) != {"de", "pl"} or any(not isinstance(text, str) or "\0" in text for text in texts.values()):
        sys.exit(1)
    sys.stdout.buffer.write(("".join(texts[id] + "\0" for id in ("de", "pl"))).encode("utf-8"))
except (ValueError, KeyError, TypeError):
    sys.exit(1)
')
    if [ "${#versions[@]}" -ne 2 ]; then
        echo "ERR:invalid bilingual speech input" >&2
        exit 1
    fi
    DE_TEXT="${versions[0]}"
    PL_TEXT="${versions[1]}"
fi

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
