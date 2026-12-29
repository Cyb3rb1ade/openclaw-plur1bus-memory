"""Short-lived, one-time confirmations bound to action and complete conversation."""
from __future__ import annotations

import hashlib
import json
import secrets
import threading
import time
from dataclasses import dataclass
from typing import Any


def _digest(fields):
    return hashlib.sha256(json.dumps(fields, ensure_ascii=True, separators=(",", ":")).encode()).hexdigest()


def _route(identity):
    if identity is None:
        return _digest(["local-operator"])
    return _digest([str(getattr(identity, field, "")) for field in (
        "platform", "profile", "account", "workspace_id", "scope_type",
        "user_id", "chat_id", "chat_type", "thread_id", "role_authorized",
    )])


@dataclass(frozen=True)
class Confirmation:
    fingerprint: str
    route: str
    expires_at: float
    command: str
    # Only a reviewed edit needs the bound replacement for the short confirm form.
    replay: tuple[str, ...] = ()


class ConfirmationStore:
    """Keep pending state in bounded process memory, never in a chat or on disk."""

    def __init__(self, ttl_seconds: int = 300) -> None:
        self.ttl_seconds = max(30, min(int(ttl_seconds), 900))
        self._items: dict[str, Confirmation] = {}
        self._lock = threading.Lock()

    @staticmethod
    def fingerprint(command: str, arguments: list[str]) -> str:
        return _digest([command, *arguments])

    def issue(self, command: str, arguments: list[str], identity: Any, *, now: float | None = None,
              replay: tuple[str, ...] = ()) -> str:
        nonce = secrets.token_urlsafe(18)
        current = float(now if now is not None else time.monotonic())
        with self._lock:
            self._items = {key: item for key, item in self._items.items() if item.expires_at > current}
            while len(self._items) >= 256:
                self._items.pop(next(iter(self._items)))
            self._items[nonce] = Confirmation(self.fingerprint(command, arguments), _route(identity),
                                             current + self.ttl_seconds, command, replay)
        return nonce

    def pending(self, nonce: str, command: str, identity: Any) -> tuple[str, ...]:
        """Read the same sender's arguments. The write still requires consume()."""
        with self._lock:
            item = self._items.get(nonce)
            if item and item.expires_at <= time.monotonic():
                self._items.pop(nonce)
                return ()
            if not item or item.command != command or item.route != _route(identity):
                return ()
            return item.replay

    def consume(self, nonce: str, command: str, arguments: list[str], identity: Any, *,
                now: float | None = None) -> bool:
        current = float(now if now is not None else time.monotonic())
        with self._lock:
            item = self._items.pop(str(nonce), None)
            return bool(item and item.expires_at > current and item.route == _route(identity)
                        and item.fingerprint == self.fingerprint(command, arguments))
