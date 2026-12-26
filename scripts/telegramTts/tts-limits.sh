#!/bin/bash
# Shared by the three Edge/Piper generators. Keep in step with the JS/Python cap.
readonly SPEECH_MAX_CHARS=60000
# Linux MAX_ARG_STRLEN is 131072 bytes including the terminating NUL.
readonly SHERPA_MAX_ARG_BYTES=131071

# Remove private blocks like removePrivateBlocks() in lib/speechText.js, which
# prepares the text for ElevenLabs. An unclosed block hides everything after it.
filter_speech_text() {
  python3 -c '
import re, sys

text = sys.stdin.buffer.read().decode("utf-8")
tags = r"<(/?)(think|thinking|extended-thinking|analysis|reasoning)\b[^>]*>"
stack, visible, cursor = [], [], 0
for match in re.finditer(tags, text, re.IGNORECASE | re.ASCII):
    closing, name = match[1], match[2].lower()
    if not stack:
        visible.append(text[cursor:match.start()])
        cursor = match.end()
    if not closing:
        stack.append(name)
    elif stack and stack[-1] == name:
        stack.pop()
        cursor = match.end()
if not stack:
    visible.append(text[cursor:])
sys.stdout.buffer.write("".join(visible).strip().encode("utf-8"))
' | sed -E '/^##? (Thinking|Reasoning|Extended Thinking)/,/^$/d; s/^[[:space:]]+//; s/[[:space:]]+$//'
}

limit_speech_text() {
  local byte_limit=0
  case "$1" in
    edge-*|*Neural) ;;
    *) byte_limit=$SHERPA_MAX_ARG_BYTES ;;
  esac
  python3 -c '
import sys

char_limit, byte_limit = map(int, sys.argv[1:])
# The line-oriented shell filter emits a final newline.
text = sys.stdin.buffer.read().decode("utf-8").rstrip("\n")
if len(text) > char_limit:
    text = text[:char_limit - 1].rstrip() + "…"
    print("speech_truncated:characters", file=sys.stderr)
if text and len(text) < char_limit and not text.endswith((".", "!", "?", "…")):
    text += "."
data = text.encode("utf-8")
if byte_limit and len(data) > byte_limit:
    ellipsis = "…".encode("utf-8")
    prefix = data[:byte_limit - len(ellipsis)].decode("utf-8", errors="ignore")
    data = prefix.rstrip().encode("utf-8") + ellipsis
    print("speech_truncated:argument_bytes", file=sys.stderr)
sys.stdout.buffer.write(data)
' "$SPEECH_MAX_CHARS" "$byte_limit"
}
