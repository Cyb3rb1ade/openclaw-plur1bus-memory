"""Strict parsing helpers for canonical PLUR1BUS command grammars."""
from __future__ import annotations

import re
import shlex
from plur1bus_hermes.validation import safe_memory_id

_UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
_ID = re.compile(r"^(?:id\s*[:=]?\s*)?(" + _UUID + r")(?=$|\s|→|->)", re.I)
_SPLIT = re.compile(r"(?:→|->|(?<!\S)zu(?!\S))", re.I)


def command_tokens(raw: str) -> list[str]:
    """Preserve paragraphs in correction text without hiding routing or approval flags."""
    tokens = shlex.split(raw)
    if not tokens or tokens[0].casefold() != "correct" or "\n" not in raw:
        return tokens
    args = raw.split(None, 1)
    if len(args) != 2:
        return tokens
    lexer = shlex.shlex(args[1].replace("\r\n", "\n"), posix=True)
    lexer.whitespace_split, lexer.whitespace, lexer.commenters = True, " \t\r", ""
    multiline = [tokens[0], *lexer]
    for flag in ("--agent", "--confirm"):
        if tokens.count(flag) != multiline.count(flag):
            # A selector on its own line is still a selector, never replacement text.
            return tokens
    return multiline


def edit_reference(value: str) -> str:
    """An exact id must not silently become a fuzzy query when extra text follows."""
    value = value.strip()
    match = _ID.match(value)
    if match and match.end() == len(value):
        return safe_memory_id(match[1])
    if not value or match or re.match(r"^(?:id\s*[:=]|" + _UUID + ")", value, re.I):
        raise ValueError("invalid memory reference")
    return value


def parse_correction(arguments: list[str]) -> tuple[str, str] | None:
    """Keep all text after an ID. Require one unambiguous split for text queries."""
    value = " ".join(arguments).strip()
    match = _ID.match(value)
    if match:
        replacement = value[match.end():].lstrip()
        separator = _SPLIT.match(replacement)
        if separator:
            replacement = replacement[separator.end():].lstrip()
        return (safe_memory_id(match[1]), replacement) if replacement else None
    marks = list(_SPLIT.finditer(value))
    if len(marks) != 1:
        return None
    left, right = value[:marks[0].start()].strip(), value[marks[0].end():].strip()
    return (left, right) if left and right else None
