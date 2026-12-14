"""Budgeted media references for a bound, private primary Hermes session."""

from __future__ import annotations

from concurrent.futures import TimeoutError as FutureTimeout
import logging
import math
from pathlib import Path
import time
from types import SimpleNamespace

from .media_space import profile_media_space, validate_media_config
from .litert_embedding import ServiceOffline
from .namespaces import ScopeBinding

_LOG = logging.getLogger(__name__)


def _private_view(runtime, session_id):
    config = runtime.config
    profile = config.get("_hermesProfile")
    if (not isinstance(session_id, str) or not session_id.strip()
            or not isinstance(profile, str) or not profile.strip()
            or config.get("_hermesAgentContext") != "primary" or not config.get("hermesHome")):
        return None
    aliases = config.get("agentAliases") or {}
    if config.get("_hermesRoutedSession") or aliases.get(profile, profile) != runtime.agent_id:
        return None
    scope = runtime.scope_binding
    # The agent-private key on its own intentionally ignores all chat fields.
    # Check the complete binding as well, before any disk or inference work.
    if (not isinstance(scope, ScopeBinding) or scope.agent_id != runtime.agent_id
            or scope.scope_type != "agent-private" or scope.scope_key != runtime.scope_key
            or scope.platform not in {"", "cli", "local"}
            or scope.workspace_identity and not (scope.platform == "cli" and scope.workspace_identity == "hermes"
                                                 and config.get("_hermesCliWorkspace") is True)
            or scope.user_id or scope.chat_id or scope.account):
        return None
    return SimpleNamespace(profile=profile, data_dir=runtime.data_dir, agent_id=runtime.agent_id,
                           config=config, hermes_home=Path(config["hermesHome"]))


def _references(view, query, deadline):
    if time.monotonic() >= deadline:
        return ""
    try:
        with profile_media_space(view, "search") as space:
            refs = space.references(query, deadline)
    except ServiceOffline:
        # This is the private, bounded worker. Never download or replay a query.
        # Only a new opt-in may warm an already prepared server for the next turn.
        if (time.monotonic() < deadline
                and view.config["mediaSpace"]["recall"].get("startOnDemand") is True):
            from .litert_service import service_status, ensure_service
            if service_status(view) == "available":
                ensure_service(view)
        return ""
    if not refs or time.monotonic() >= deadline:
        return ""
    # Strict UUID and modality allowlist are the entire projection. A label
    # or a model-generated description must never become an instruction.
    lines = [f"- {kind} [media-id={row_id}]" for row_id, kind in refs if kind in ("image", "audio")]
    return "\n".join(["<memory-media>", *lines, "</memory-media>"]) if lines else ""


def media_recall_block(runtime, query, *, session_id, deadline):
    """Return a droppable block or nothing. Late I/O retains one slot until it actually terminates."""
    try:
        if not math.isfinite(deadline) or time.monotonic() >= deadline:
            return ""
        view = _private_view(runtime, session_id)
        if view is None:
            return ""
        settings = validate_media_config(view.config.get("mediaSpace", {}))
        gate = settings["recall"]
        if not settings["enabled"] or gate["mode"] != "on":
            return ""
        # Keep a little of the host's prefetch budget for the primary text return.
        stop = min(deadline - 0.025, time.monotonic() + gate["armTimeoutMs"] / 1000)
        if stop <= time.monotonic():
            return ""
        future = runtime._media_executor.submit(_references, view, query, stop)
        try:
            block = future.result(timeout=max(0, stop - time.monotonic()))
        except FutureTimeout:
            future.cancel()
            return ""
        return block if time.monotonic() <= stop else ""
    except Exception as error:
        _LOG.debug("Optional media recall skipped (%s)", type(error).__name__)
        return ""
