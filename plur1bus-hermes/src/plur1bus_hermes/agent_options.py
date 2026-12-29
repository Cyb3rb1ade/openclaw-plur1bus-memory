"""Read logical agent preferences only. Profile homes, secrets and row ACLs remain exact."""
from __future__ import annotations

from collections.abc import Mapping

from .validation import ValidationError


def option_key(mapping: object, agent_id: str, *, strict: bool = True) -> str | None:
    """Preserve existing spelling on sparse writes. Never break an ambiguous tie."""
    if not isinstance(mapping, Mapping):
        return agent_id
    matches = [key for key in mapping if isinstance(key, str) and key.isascii()
               and key.lower() == agent_id.lower()]
    if len(matches) > 1:
        if strict:
            raise ValidationError("ambiguous agent settings")
        return None
    return matches[0] if matches else agent_id


def option_row(mapping: object, agent_id: str, *, strict: bool = False):
    if not isinstance(mapping, Mapping):
        return None
    key = option_key(mapping, agent_id, strict=strict)
    return mapping.get(key) if key is not None else None
