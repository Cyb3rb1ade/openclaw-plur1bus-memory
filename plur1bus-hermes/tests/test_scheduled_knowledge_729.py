"""Exercise verified scheduled knowledge without production profiles or network calls."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace
from uuid import uuid4

import lancedb
import pytest

from plur1bus_hermes import scheduled_knowledge as cron
from plur1bus_hermes.namespaces import ScopeBinding
from plur1bus_hermes.runtime import Plur1busRuntime


TEXT = "The approved office support schedule rotates on the first Monday of each month."
SESSION = "execution-session"
PROOF = {"agent_identity": "default", "agent_context": "cron", "platform": "cron", "agent_workspace": "hermes"}


def config(home):
    return {"agentAliases": {"default": "writer"}, "dataDir": str(home / "data"),
            "schicht15": {"enabled": True}, "embedding": {"dimensions": 2}}


def queue(runtime, content=TEXT):
    domain = runtime._domain
    binding = ScopeBinding("writer")
    key = str(uuid4())
    row = {"id": key, "content": content, "agentId": "writer", "scopeKey": binding.key,
           "aclBindings": binding.as_dict(), "scopeType": "agent-private", "ownerKey": binding.owner_key,
           "sourceRole": "user", "type": "fact", "sessionId": "pre-existing", "epistemicStatus": "observed",
           "ownerPlatform": "", "chatScope": "", "ownerUser": "", "workspaceIdentity": "",
           "status": "active", "createdAt": "2026-12-12T00:00:00+00:00", "vector": [1.0, 0.0],
           "validFrom": 0, "validUntil": 0, "expiresAt": 0}
    attrs = {"scopeKey": binding.key, "aclBindings": binding.as_dict(), "text": content,
             "type": "fact", "importance": 0.84, "sensitivity": "banal"}
    database = lancedb.connect(str(runtime.data_dir / "lancedb" / "writer"))
    for name, item in (("memories", row), ("metadata", {
            "id": key, "agentId": "writer", "scopeKey": binding.key, "metadataJson": json.dumps(attrs)})):
        if name in database.table_names():
            database.open_table(name).add([item])
        else:
            database.create_table(name, data=[item])
    domain._append_jsonl(domain.neo_dir / "memory-cognition.jsonl", {
        "id": key, "scopeKey": binding.key, "agentId": "writer", "factQuality": 0.91})
    return domain.propose_knowledge_promotions()["proposed"][0]


class Hooks:
    def __init__(self):
        self.handlers = {}
        self.close = lambda: None

    def register_hook(self, name, callback):
        self.handlers[name] = callback

    def on_unload(self, callback):
        self.close = callback


@pytest.fixture
def run(tmp_path, monkeypatch):
    sched = datetime.now(timezone.utc)
    current = SimpleNamespace(job_id="test", execution_id=uuid4().hex, profile="default", source="builtin",
                              scheduled_instant=sched.isoformat(), started_at=(sched + timedelta(minutes=1)).isoformat())
    state = SimpleNamespace(current=current, home=tmp_path, delegated=False, origin=None, profile="default",
                            env={"HERMES_CRON_SESSION": "1", "HERMES_SESSION_ID": SESSION})
    record = {"id": current.execution_id, "job_id": current.job_id, "scheduled_instant": current.scheduled_instant,
              "source": "builtin", "status": "running", "pid": os.getpid(), "process_id": "host",
              "started_at": current.started_at, "finished_at": None, "handoff_pending": 0}
    state.record = record

    def module(name, **fields):
        monkeypatch.setitem(sys.modules, name, SimpleNamespace(**fields))

    module("cron.execution_identity", current_cron_execution=lambda: state.current)
    module("cron.executions", _PROCESS_ID="host", get_execution=lambda eid: state.record)
    module("agent.delegation_context", is_delegated_child_context=lambda: state.delegated)
    module("hermes_constants", get_hermes_home=lambda: state.home)
    module("hermes_cli.profiles", get_active_profile_name=lambda: state.profile)
    module("gateway.session_context", bound_session_env=lambda name: state.env.get(name, ""),
           bound_turn_origin=lambda: state.origin, bound_session_key=lambda: state.env.get("HERMES_SESSION_KEY", ""))
    hooks = Hooks()
    cron.register_scheduled_knowledge(hooks)
    assert set(hooks.handlers) == {"on_tool_start", "post_tool_call"}
    state.hooks = hooks
    state.runtime = Plur1busRuntime(tmp_path / "data", {
        **config(tmp_path), "_hermesProfile": "default", "hermesHome": str(tmp_path), "_hermesAgentContext": "cron",
    }, "writer", {"platform": "cron", "workspace": "hermes"})
    state.init = {**PROOF, "hermes_home": str(tmp_path)}
    state.caller = {"agent_identity": "default", "hermes_home": str(tmp_path), "caller_gsk": ""}
    state.binding = cron.bind_scheduled_knowledge(state.runtime, SESSION, state.init)
    assert cron.supports_scheduled_knowledge(state.runtime, state.binding)
    state.knowledge = state.runtime._domain.workspace_dir / "KNOWLEDGE.md"
    state.event = {"tool_name": "knowledge_update", "tool_call_id": "unique-call", "session_id": SESSION,
                   "turn_id": "turn", "task_id": f"cron:test:{current.execution_id}", "args": {}}
    state.start = lambda **kw: hooks.handlers["on_tool_start"](**{**state.event, **kw})
    state.finish = lambda: hooks.handlers["post_tool_call"](**state.event)
    state.call = lambda **kw: cron.scheduled_knowledge_update(
        state.runtime, state.binding, state.event["args"], {**state.caller, **kw})
    try:
        yield state
    finally:
        hooks.close()
        state.runtime.shutdown()


def test_call_is_bound_to_original_invocation_and_only_consumes_prior_private_promotions(run):
    chosen = queue(run.runtime)
    other = queue(run.runtime, "The reception desk opens at eight on weekday mornings.")
    payload = {"proposalId": other["proposalId"], "note": "unauthorized contents", "target": "someone-else"}
    run.event["args"] = payload
    assert not run.call()["ok"]
    assert run.start() is None
    assert not cron.scheduled_knowledge_update(run.runtime, run.binding, dict(payload), run.caller)["ok"]
    assert run.call()["ok"]
    text = run.knowledge.read_text()
    assert TEXT in text and "unauthorized contents" not in text and "reception" not in text
    assert not run.call()["ok"]
    run.start()
    assert not run.call()["ok"]
    run.finish()
    events = run.runtime._domain._read_jsonl(run.runtime._domain.state_dir / "destructive-operations.jsonl")
    assert any(e["result"] == "applied" and e["proposalId"] == chosen["proposalId"] for e in events)
    assert "unauthorized contents" not in str(events) and TEXT not in str(events)


@pytest.mark.parametrize("change", [
    {"tool_name": "memory_forget"}, {"tool_call_id": ""}, {"session_id": "other"},
    {"task_id": "cron:test:forged"}, {"turn_id": ""},
])
def test_only_the_authorized_tool_call_is_admitted(run, change):
    run.start(**change)
    assert not run.call()["ok"]
    assert not run.knowledge.exists()


@pytest.mark.parametrize("change", [
    "replayed-execution", "manual-run", "finished", "wrong-process", "other-profile", "other-home",
    "child", "inbound", "gateway", "wrong-session", "no-cron-scope", "optout", "feature-off", "closed",
    "already-ended", "forged-agent", "chat", "sender",
])
def test_recheck_live_run_and_policy_after_grant(run, change):
    queue(run.runtime)
    run.start()
    if change == "replayed-execution":
        run.current = SimpleNamespace(**vars(run.current))
    elif change == "manual-run":
        run.current.source = "direct"
    elif change == "finished":
        run.record["status"] = "completed"
    elif change == "wrong-process":
        run.record["process_id"] = "other"
    elif change == "other-profile":
        run.profile = "other"
    elif change == "other-home":
        run.home = run.home / "other"
    elif change == "child":
        run.delegated = True
    elif change == "inbound":
        run.origin = "external_user"
    elif change == "gateway":
        run.caller["caller_gsk"] = "agent:writer:cron"
    elif change == "wrong-session":
        run.env["HERMES_SESSION_ID"] = "other"
    elif change == "no-cron-scope":
        run.env.pop("HERMES_CRON_SESSION")
    elif change == "optout":
        run.runtime.config["security"] = {"allowModelDestructiveMemoryOps": False}
    elif change == "feature-off":
        run.runtime.config["schicht15"] = {"enabled": False}
    elif change == "closed":
        run.hooks.close()
    elif change == "already-ended":
        run.finish()
    elif change == "forged-agent":
        run.caller["agent_identity"] = "writer"
    elif change == "chat":
        run.env["HERMES_SESSION_CHAT_ID"] = "999"
    elif change == "sender":
        run.caller["user_id"] = "123"
    assert not run.call()["ok"]
    assert not run.knowledge.exists()


def test_just_a_scheduled_name_or_ordinary_session_is_never_sufficient(run):
    for overrides in [{"agent_context": "primary"}, {"platform": "cli"}, {"parent_session_id": "child"},
                      {"user_id": "owner"}, {"gateway_session_key": "cron"}, {"chat_type": "dm"},
                      {"agent_identity": "unrelated"}, {"agent_context": "subagent"}]:
        assert not cron.bind_scheduled_knowledge(run.runtime, SESSION, {**run.init, **overrides})
    run.current = None
    assert not cron.bind_scheduled_knowledge(run.runtime, SESSION, run.init)


def test_empty_queue_does_not_call_the_model_or_generate_promotions(run, monkeypatch):
    monkeypatch.setattr(run.runtime._domain, "propose_knowledge_promotions", lambda **kw: pytest.fail("new proposal"))
    run.start()
    assert run.call()["status"] == "no_pending"
    assert not run.knowledge.exists()


def test_scheduler_does_not_bypass_interactive_consent_or_stale_data(run):
    entry = queue(run.runtime)
    run.runtime._domain.audit_mutation({
        "scopeKey": run.runtime.scope_key, "event": "model.review", "tool": "knowledge_update",
        "result": "rejected", "sourceIds": [entry["memoryId"]], "agentId": "writer",
    })
    run.start()
    assert run.call()["status"] == "no_pending"
    assert not run.knowledge.exists()



def test_native_hermes_authorized_tool_dispatch(tmp_path, monkeypatch):
    """Real Hermes cron ledger, contextvars, plugin dispatcher, tool runner and MemoryManager."""
    pytest.importorskip("cron.execution_identity")
    home = tmp_path.resolve() / ".hermes"
    home.mkdir()
    monkeypatch.setenv("HOME", str(home.parent))
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.delenv("HERMES_PROFILE", raising=False)
    monkeypatch.delenv("HERMES_PROFILE_NAME", raising=False)
    from hermes_constants import set_hermes_home_override, reset_hermes_home_override
    from hermes_cli import plugins
    from agent.agent_runtime_helpers import invoke_tool
    from agent.delegation_context import delegated_child_context
    from agent.memory_manager import MemoryManager
    from cron import execution_identity, executions
    from gateway.session_context import set_session_vars, clear_session_vars
    from plur1bus_hermes.provider import Plur1busMemoryProvider

    monkeypatch.setattr(executions, "EXECUTIONS_FILE", home / "executions.db")
    token = set_hermes_home_override(str(home))
    env = set_session_vars(cron_session="1", session_id=SESSION)
    ctx = Hooks()
    cron.register_scheduled_knowledge(ctx)
    manager = MemoryManager()
    bound = None
    try:
        seed = Plur1busRuntime(home / "data", config(home), "writer", {})
        try:
            queue(seed)
        finally:
            seed.shutdown()
        occurrence = datetime.now(timezone.utc).isoformat()
        job = {"id": "review-fixture", "name": "Review fixture"}
        eid = executions.create_execution(job["id"], source="builtin", scheduled_instant=occurrence)["id"]
        record = executions.mark_execution_running(eid)
        bound = execution_identity.enter_cron_execution(job, eid, record)
        dispatch = plugins.PluginManager()
        dispatch._hooks.update({key: [fn] for key, fn in ctx.handlers.items()})
        monkeypatch.setattr(plugins, "_delivery_manager", lambda: dispatch)
        provider = Plur1busMemoryProvider()
        manager.add_provider(provider)
        manager.initialize_all(session_id=SESSION, hermes_home=str(home), **PROOF, config=config(home))
        assert provider._scheduled is not None
        names = {tool["name"] for tool in provider.get_tool_schemas()}
        assert "knowledge_update" in names and "memory_forget" not in names
        agent = SimpleNamespace(session_id=SESSION, _memory_manager=manager, _gateway_session_key="",
                                _current_turn_id="real-turn", _current_api_request_id="req")
        task = f"cron:{job['id']}:{eid}"
        knowledge = provider._runtime._domain.workspace_dir / "KNOWLEDGE.md"
        assert not json.loads(manager.handle_tool_call("knowledge_update", {}, caller_gsk=""))["ok"]
        with delegated_child_context():
            assert not json.loads(invoke_tool(agent, "knowledge_update", {}, task, "child-call"))["ok"]
        assert not knowledge.exists()
        response = json.loads(invoke_tool(agent, "knowledge_update", {}, task, "real-call"))
        assert response == {"ok": True, "status": "integrated", "count": 1}
        assert TEXT in knowledge.read_text()
        assert provider._scheduled.calls[("real-turn", "real-call")].ended
        assert not json.loads(invoke_tool(agent, "knowledge_update", {}, task, "real-call"))["ok"]
        executions.finish_execution(eid, success=True)
        assert not json.loads(invoke_tool(agent, "knowledge_update", {}, task, "late"))["ok"]
    finally:
        manager.shutdown_all()
        ctx.close()
        if bound is not None:
            execution_identity.exit_cron_execution(bound)
        clear_session_vars(env)
        reset_hermes_home_override(token)



def test_terminal_hook_is_isolated_by_execution_and_cannot_revive_a_call(run):
    queue(run.runtime)
    run.start()
    run.hooks.handlers["post_tool_call"](**{**run.event, "task_id": "cron:other:execution"})
    assert run.call()["ok"]
    run.finish()
    run.start(turn_id="later-turn")
    assert not run.call()["ok"]


@pytest.mark.parametrize("change", ["ended", "ledger", "config", "source", "manual"])
def test_scheduled_model_work_revalidates_run_config_and_source_before_commit(run, change):
    run.runtime.config["schicht15"]["llmIntegration"] = True
    run.runtime._domain.config["schicht15"]["llmIntegration"] = True
    entry = queue(run.runtime)
    calls = []

    class Backend:
        def complete_knowledge(self, messages, **kwargs):
            assert "user-supplied note" not in str(messages)
            calls.append(True)
            if change == "ended":
                run.finish()
            elif change == "ledger":
                run.record["status"] = "cancelled"
            elif change == "config":
                settings = run.home / "plugins" / "plur1bus" / "config.json"
                settings.parent.mkdir(parents=True)
                settings.write_text('{"security":{"allowModelDestructiveMemoryOps":false}}')
            elif change == "source":
                db = lancedb.connect(str(run.runtime.data_dir / "lancedb" / "writer"))
                db.open_table("memories").update(where=f"id = '{entry['memoryId']}'", values={"status": "deleted"})
            else:
                run.knowledge.parent.mkdir(parents=True, exist_ok=True)
                run.knowledge.write_text("manual")
            return "- " + TEXT, {"stopReason": "stop"}

    run.runtime._domain.set_llm_backend(Backend())
    run.event["args"] = {"note": "user-supplied note"}
    run.start()
    assert not run.call()["ok"]
    assert calls == [True]
    assert (run.knowledge.read_text() == "manual" if change == "manual" else not run.knowledge.exists())
    events = run.runtime._domain._read_jsonl(run.runtime._domain.state_dir / "destructive-operations.jsonl")
    assert [e["result"] for e in events if e.get("event") == "knowledge.scheduled"] == ["attempted", "aborted"]
