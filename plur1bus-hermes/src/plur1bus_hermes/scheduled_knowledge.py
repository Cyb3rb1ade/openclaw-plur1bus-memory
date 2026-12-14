"""Hermes-verified maintenance of earlier private KNOWLEDGE.md proposals.

The memory provider is not passed a tool-call ID. The trusted post-authorization
on_tool_start hook and MemoryManager do pass the *same object* for unmodified
arguments. Pin that identity briefly, without reading, changing or serializing
the arguments. A copied/redacted object, missing hook or ambiguous origin closes
this path. Never treat the name of a session, a prompt or an env var as proof.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timezone
import logging
import os
from pathlib import Path
import threading
from time import monotonic
from weakref import WeakSet, WeakValueDictionary

from .generation import _reject_symlink_components
from .knowledge import knowledge_path, prepare_knowledge_edit, read_knowledge
from .knowledge_budget import resolve_knowledge_budget, resolve_knowledge_fallbacks
from .review_sources import _sources
from .review_store import Unavailable, digest
from .validation import safe_agent_id, safe_memory_id
from .writer_lock import writer_lock


_LOG = logging.getLogger(__name__)
_TOOL = "knowledge_update"
_LOCK = threading.RLock()
_ROUTES = WeakValueDictionary()
_LISTENERS = WeakSet()
_INTERACTIVE = ("parent_session_id", "user_id", "user_id_alt", "user_name", "chat_id", "chat_name",
                "chat_type", "thread_id", "gateway_session_key", "caller_gsk", "actor_id", "message_id",
                "request_context", "request_identity", "identity", "context", "sender_id")
_SESSION_FIELDS = ("PLATFORM", "SOURCE", "CHAT_ID", "CHAT_TYPE", "CHAT_NAME", "THREAD_ID", "USER_ID",
                   "USER_ID_ALT", "USER_NAME", "SCOPE_ID", "MESSAGE_ID", "PARENT_CHAT_ID", "ACTOR_ID")


def _require(value):
    if not value:
        raise Unavailable()


def _instant(value):
    parsed = datetime.fromisoformat(value)
    _require(parsed.tzinfo is not None)
    return parsed


def _live(session):
    from agent.delegation_context import is_delegated_child_context
    from cron.execution_identity import current_cron_execution
    from gateway.session_context import bound_session_env, bound_session_key, bound_turn_origin
    from hermes_cli.profiles import get_active_profile_name
    from hermes_constants import get_hermes_home

    run = current_cron_execution()
    _require(run is not None and not is_delegated_child_context())
    _require(run.source == "builtin" and run.job_id and run.execution_id and run.started_at)
    _instant(run.scheduled_instant)
    _instant(run.started_at)
    _require(run.profile == get_active_profile_name() and run.profile and run.profile != "custom")
    _require(session and bound_session_env("HERMES_SESSION_ID") == session)
    _require(bound_session_env("HERMES_CRON_SESSION") == "1")
    _require(not bound_session_key() and not bound_turn_origin() and not bound_session_env("HERMES_UI_SESSION_ID"))
    _require(not any(bound_session_env("HERMES_SESSION_" + name) for name in _SESSION_FIELDS))
    return run, Path(get_hermes_home()).resolve()


def _running(run):
    from cron.executions import _PROCESS_ID, get_execution
    record = get_execution(run.execution_id)
    _require(record and record.get("status") == "running" and not record.get("finished_at"))
    _require(record.get("pid") == os.getpid() and record.get("process_id") == _PROCESS_ID
             and not record.get("handoff_pending"))
    _require(record.get("id") == run.execution_id and record.get("job_id") == run.job_id
             and record.get("started_at") == run.started_at and record.get("source") == "builtin"
             and record.get("scheduled_instant") == run.scheduled_instant)


@dataclass(repr=False)
class _Call:
    args: object
    listener: object
    deadline: float
    claimed: bool = False
    ended: bool = False


@dataclass(repr=False)
class _Binding:
    runtime: object
    run: object
    home: Path
    session: str
    policy_revision: tuple
    calls: dict = field(default_factory=dict)


def _revision(home):
    path = home / "plugins" / "plur1bus" / "config.json"
    _reject_symlink_components(home, path, message="unsafe provider configuration")
    try:
        info = path.stat()
    except FileNotFoundError:
        return ()
    return info.st_dev, info.st_ino, info.st_mtime_ns, info.st_size


def _verify(runtime, binding):
    _require(binding and runtime is binding.runtime)
    run, home = _live(binding.session)
    _require(run is binding.run and home == binding.home and _revision(home) == binding.policy_revision)
    config = runtime.config
    _require(config.get("_hermesAgentContext") == "cron" and config.get("_hermesProfile") == run.profile)
    _require(config.get("hermesHome") and Path(config["hermesHome"]).resolve() == home)
    agent = safe_agent_id(config.get("agentAliases", {}).get(run.profile, run.profile))
    scope = runtime.scope_binding
    _require(scope.agent_id == runtime.agent_id == runtime._domain.agent_id == agent)
    _require(scope.scope_type == "agent-private" and scope.platform == "cron"
             and not (scope.user_id or scope.chat_id or scope.account) and scope.workspace_identity in ("", "hermes"))
    _require(config.get("security", {}).get("allowModelDestructiveMemoryOps", True) is True)
    layer = config.get("schicht15", {})
    _require(layer.get("enabled", True) is True and layer.get("maxPromotionsPerRun", 3) != 0)
    _require(runtime._domain.experience.enabled("schicht15", promote=False))
    with _LOCK:
        _require(_LISTENERS and _ROUTES.get((id(run), binding.session)) is binding)


def bind_scheduled_knowledge(runtime, session_id, kwargs):
    """Pin the provider to its own trusted, sender-free builtin cron occurrence."""
    if kwargs.get("platform") != "cron" or kwargs.get("agent_context") != "cron":
        return None
    try:
        _require(not any(kwargs.get(k) for k in _INTERACTIVE))
        run, home = _live(session_id)
        _require(kwargs.get("agent_identity") == run.profile and kwargs.get("hermes_home")
                 and Path(kwargs["hermes_home"]).resolve() == home)
        binding = _Binding(runtime, run, home, session_id, _revision(home))
        with _LOCK:
            _ROUTES[id(run), session_id] = binding
        _verify(runtime, binding)
        _running(run)
        return binding
    except Exception as error:
        _LOG.debug("No verified scheduled knowledge execution (%s)", type(error).__name__)
        return None


def supports_scheduled_knowledge(runtime, binding):
    try:
        _verify(runtime, binding)
        return True
    except Exception as error:
        _LOG.debug("Scheduled knowledge disabled (%s)", type(error).__name__)
        return False


class _Hooks:
    def start(self, *, tool_name, args=None, session_id="", task_id="", tool_call_id="", turn_id="", **context):
        """Observe the host's actual authorized dispatch, never a tool request from model text."""
        if tool_name != _TOOL:
            return
        try:
            _require(type(args) is dict and all(isinstance(v, str) and 0 < len(v) <= 512
                                               for v in (turn_id, tool_call_id)))
            _require(not any(context.get(k) for k in _INTERACTIVE))
            run, _ = _live(session_id)
            _require(task_id == f"cron:{run.job_id}:{run.execution_id}")
            with _LOCK:
                binding = _ROUTES.get((id(run), session_id))
                _require(self in _LISTENERS and binding and binding.run is run)
                key = (turn_id, tool_call_id)
                if len(binding.calls) < 32 and all(prior != tool_call_id for _, prior in binding.calls):
                    binding.calls[key] = _Call(args, self, monotonic() + 15)
        except Exception as error:
            _LOG.debug("Scheduled knowledge invocation unavailable (%s)", type(error).__name__)

    def end(self, *, tool_name, session_id="", task_id="", tool_call_id="", turn_id="", **kwargs):
        if tool_name != _TOOL:
            return
        with _LOCK:
            for binding in list(_ROUTES.values()):
                if (binding.session == session_id
                        and task_id == f"cron:{binding.run.job_id}:{binding.run.execution_id}"):
                    call = binding.calls.get((turn_id, tool_call_id))
                    if call and call.listener is self:
                        call.ended, call.args = True, None

    def close(self):
        with _LOCK:
            _LISTENERS.discard(self)


def register_scheduled_knowledge(ctx):
    hook = getattr(ctx, "register_hook", None)
    if not callable(hook):
        return
    listener = _Hooks()
    hook("on_tool_start", listener.start)
    hook("post_tool_call", listener.end)
    if callable(getattr(ctx, "on_unload", None)):
        ctx.on_unload(listener.close)
    with _LOCK:
        _LISTENERS.add(listener)


def _claim(binding, args):
    _require(type(args) is dict)
    with _LOCK:
        matches = [(key, call) for key, call in binding.calls.items() if call.args is args]
        _require(len(matches) == 1)
        key, call = matches[0]
        _require(not call.claimed and not call.ended and call.listener in _LISTENERS and monotonic() < call.deadline)
        call.claimed, call.args = True, None
        return call, digest([binding.run.execution_id, binding.session, key])


def _authorized(runtime, binding, call):
    _verify(runtime, binding)
    _running(binding.run)
    with _LOCK:
        _require(call.listener in _LISTENERS and not call.ended)


def _pending(domain, selector, started):
    """A scheduled run cannot create candidates or take over a private human decision."""
    ledger = knowledge_path(domain.data_dir, "state", domain.agent_id, "knowledge-promotions.jsonl")
    audit = domain._scope_state_dir(selector) / "destructive-operations.jsonl"
    _reject_symlink_components(domain.data_dir, audit, message="unsafe knowledge audit")
    reserved = {key for row in domain._read_jsonl(audit)
                if row.get("tool") == _TOOL and row.get("event") == "model.review"
                for key in row.get("sourceIds", [])}
    for item in domain._latest_knowledge_events(domain._read_jsonl(ledger), selector).values():
        if (item.get("status") != "pending" or item.get("memoryId") in reserved
                or item.get("scopeKey") != selector.scope_key or item.get("agentId") != domain.agent_id):
            continue
        if _instant(item["createdAt"]) > started:
            continue
        key = safe_memory_id(item["proposalId"])
        plan = domain._knowledge_confirmation_plan(key, selector)
        if "confirmed" in plan:
            continue
        ids = [entry["id"] for entry in plan["entries"]]
        _require(ids and ids[-1] == item["memoryId"])
        sources = _sources(domain, selector, ids)
        for entry in plan["entries"]:
            source = sources.get(entry["id"])
            _require(source and source.sensitivity != "confidential" and not any(source.address[1:4]))
            _require(" ".join(source.row["content"].split()) == entry["text"])
        previous, _, revision = read_knowledge(plan["path"])
        return plan, revision, digest([previous, [sources[k].revision for k in ids]])
    return None


def _update(runtime, binding, call, fingerprint):
    domain = runtime._domain
    selector = domain._scope_selector(acl_bindings=runtime.scope_binding)
    started = _instant(binding.run.started_at)
    with writer_lock(domain.data_dir):
        _authorized(runtime, binding, call)
        snapshot = _pending(domain, selector, started)
        if not snapshot:
            return {"ok": True, "status": "no_pending"}
        plan, revision, _ = snapshot
        settings = domain.experience.knowledge_settings()
        audit = {"event": "knowledge.scheduled", "tool": _TOOL, "agentId": domain.agent_id,
                 "scopeKey": selector.scope_key, "aclBindings": selector.acl_bindings,
                 "invocationDigest": fingerprint, "proposalId": plan["proposal"]["proposalId"]}
        domain.audit_mutation({**audit, "result": "attempted"})

    committing = False
    try:
        # No writer lock, no model-selected targets or notes and no cron prompt during model work.
        edit = None
        if plan["model"]:
            edit = prepare_knowledge_edit(
                plan["path"], plan["entries"], previous_digest=plan["previousDigest"], backend=domain._llm_backend,
                cap=resolve_knowledge_budget(settings, domain.agent_id)["cap"],
                fallback_models=resolve_knowledge_fallbacks(settings, domain.agent_id),
            )
            _require(edit.get("ok") and edit.get("revision") == revision)
        with writer_lock(domain.data_dir):
            _require(snapshot == _pending(domain, selector, started))
            _authorized(runtime, binding, call)
            _require(read_knowledge(plan["path"])[2] == revision)
            committing = True
            result = domain._commit_knowledge_confirmation(plan, datetime.now(timezone.utc).isoformat(), edit)
            _require(result.get("confirmed") is True)
            domain.audit_mutation({**audit, "result": "applied"})
            return {"ok": True, "status": "integrated", "count": 1}
    except Exception:
        with writer_lock(domain.data_dir):
            audit_path = domain._scope_state_dir(selector) / "destructive-operations.jsonl"
            _reject_symlink_components(domain.data_dir, audit_path, message="unsafe knowledge audit")
            domain.audit_mutation({**audit, "result": "unverified" if committing else "aborted"})
        raise


def scheduled_knowledge_update(runtime, binding, args, kwargs):
    """Consume one real call, maintaining at most one already queued eligible private fact."""
    try:
        call, fingerprint = _claim(binding, args)
        _require(kwargs.get("caller_gsk") == "" and not any(kwargs.get(k) for k in _INTERACTIVE))
        _require(kwargs.get("agent_identity") == binding.run.profile and kwargs.get("agent_context", "cron") == "cron")
        _require(kwargs.get("hermes_home") and Path(kwargs["hermes_home"]).resolve() == binding.home)
        return _update(runtime, binding, call, fingerprint)
    except Exception as error:
        _LOG.warning("Scheduled knowledge unavailable (%s)", type(error).__name__)
        return {"ok": False, "error": "Verified scheduled knowledge update unavailable"}
