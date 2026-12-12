"""Offline coverage of ordered, profile-owned knowledge fallbacks."""
import json
import logging

import pytest

from plur1bus_hermes import feature_models, knowledge_budget
from plur1bus_hermes.experience import ExperienceGate
from plur1bus_hermes.knowledge import edit_knowledge
from plur1bus_hermes.llm_backend import InternalLlmBackend
from plur1bus_hermes.llm_cache import LlmResultCache

CARD = "Infrastructure planning for Tuesday in Bremen"
TEXT = "- " + CARD
OLD = "- Infrastructure planning " + "infrastructure planning " * 100
MODELS = ["main", "unregistered", "host/b", "host/b", "host/c"]
CONFIG = {
    "llm": {"model": "main", "baseUrl": "https://a.invalid", "apiKey": "private-main"},
    "llmRouter": {"modelRoutes": {
        "alias": {"model": "main", "baseUrl": "https://a.invalid/", "apiKey": "private-main"},
        "alias2": {"model": "beta", "baseUrl": "https://b.invalid", "apiKey": "private-backup"},
        "independent": {"model": "main", "baseUrl": "https://c.invalid", "apiKey": "private-main"},
        "host/b": {"model": "beta", "baseUrl": "https://b.invalid", "apiKey": "private-backup"},
        "host/c": {"model": "gamma", "baseUrl": "https://c.invalid"},
    }},
}


def test_live_lists_and_model_selection(tmp_path):
    resolve = knowledge_budget.resolve_knowledge_fallbacks
    config = {"knowledgeFallbackModels": ["a/b", "a/b", "@", "https://host", "sk-xyz", None],
              "agents": {"anna": {"knowledgeFallbackModels": []}}}
    assert resolve({}, "anna") == []
    assert resolve(config, "anna") == []
    assert resolve(config, "bob") == ["a/b"]
    assert feature_models.knowledge_primary_model(CONFIG, "anna") == "main"
    assert feature_models.knowledge_primary_model({**CONFIG, "llmRouter": {
        "agentModels": {"anna": {"schicht15": "host/b"}}}}, "anna") == "host/b"
    gate = ExperienceGate({"hermesHome": str(tmp_path), "_hermesProfile": "default"}, "bob")
    path = tmp_path / "plugins/plur1bus/config.json"
    path.parent.mkdir(parents=True)
    path.write_text(json.dumps({"schicht15": config}))
    assert resolve(gate.knowledge_settings(), "bob") == ["a/b"]
    path.write_text("{")
    assert resolve(gate.knowledge_settings(), "bob") == []
    path.write_text('{"schicht15": {"knowledgeFallbackModels": ["host/c"]}}')
    assert resolve(gate.knowledge_settings(), "bob") == ["host/c"]
    path.write_text("{}")
    assert resolve(gate.knowledge_settings(), "bob") == []


def response(text, **extra):
    return {"choices": [{"message": {"content": text}, **extra}]}


@pytest.fixture
def run(tmp_path):
    calls = []
    answers = []
    cache = LlmResultCache(tmp_path, "anna", persist=True)

    class Reply:
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def read(self):
            return json.dumps(self.value).encode()

    def opener(request, timeout):
        calls.append((request.full_url, request.get_header("Authorization"), json.loads(request.data), timeout))
        answer = answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        reply = Reply()
        reply.value = answer
        return reply

    backend = InternalLlmBackend(CONFIG, "anna", opener=opener, cache=cache)
    def invoke(*data, before="", models=MODELS):
        answers.extend(data)
        return edit_knowledge(backend, before, CARD, confirmed=[], cap=4000,
                              fallback_models=knowledge_budget.resolve_knowledge_fallbacks(
                                  {"knowledgeFallbackModels": models}, "anna"))
    yield invoke, calls, cache
    cache.close()


def test_route_isolation_and_rejection_logging(run, caplog):
    invoke, calls, cache = run
    with caplog.at_level(logging.WARNING):
        result = invoke(response("PRIVATE response", stop_reason="refusal",
                                 stop_details={"category": "explicit_filter", "explanation": "PRIVATE"}),
                        response("I cannot complete this request."), response(TEXT))
    assert result == {"ok": True, "body": TEXT}
    assert [c[2]["model"] for c in calls] == ["main", "beta", "gamma"]
    assert [c[1] for c in calls] == ["Bearer private-main", "Bearer private-backup", None]
    assert [c[0] for c in calls] == [f"https://{s}.invalid/chat/completions" for s in "abc"]
    assert all(c[2]["messages"] == calls[0][2]["messages"] for c in calls)
    assert len({(c[2]["max_tokens"], c[3]) for c in calls}) == 1
    assert cache.metrics["persistWrites"] == 1
    for fragment in ("category=explicit_filter", "stopReason=unknown", "model=host/b", "unregistered"):
        assert fragment in caplog.text
    for private in ("PRIVATE", CARD, "private-main", "private-backup", "I cannot"):
        assert private not in caplog.text
    assert not cache.put({"purpose": "knowledge-update", "maxTokens": 3000}, TEXT, {"stopReason": "refusal"})


def test_clarification_only_on_primary_compaction(run):
    invoke, calls, _ = run
    result = invoke(response(None, finish_reason="refusal"), response("Sorry."),
                    response(OLD), response(OLD + "\n" + TEXT), before=OLD * 2)
    assert result["ok"]
    assert [c[2]["model"] for c in calls] == ["main", "main", "beta", "main"]
    assert calls[0][2]["messages"] != calls[1][2]["messages"]
    assert all(m["content"] for m in calls[1][2]["messages"])
    assert calls[0][2]["messages"] == calls[2][2]["messages"]
    assert all(c[2]["max_tokens"] == 4000 for c in calls[:3])


@pytest.mark.parametrize("answer", [
    TimeoutError("refusal"), PermissionError("refusal"), response(""),
    response("Sorry.", finish_reason="max_tokens"), response(TEXT, finish_reason="tool_calls"),
    response(TEXT, finish_reason="content_filter"), response("Not the approved card"),
    {"error": {"code": "not_authorized", "message": "refusal"}},
])
def test_nonrefusal_never_contacts_another_provider(run, answer):
    invoke, calls, _ = run
    assert not invoke(answer, response(TEXT))["ok"]
    assert len(calls) == 1


def test_structured_refusal_and_missing_route(run, caplog):
    invoke, calls, _ = run
    result = invoke({"error": {"code": "LLM_COMPLETION_REFUSAL", "stopCategory": "SECRET value"}},
                    {"error": {"code": "model_not_found"}}, response(TEXT))
    assert result["ok"] and len(calls) == 3
    assert "SECRET" not in caplog.text


def test_no_route_on_collapse(run):
    invoke, calls, _ = run
    assert invoke(response("- A heading"), before=OLD * 2)["reason"] == "collapsed"
    assert len(calls) == 1


@pytest.mark.parametrize("choice,top,expected", [
    ("length", "stop", "stop-reason-length"), ("stop", "length", "stop-reason-length"),
    ("refusal", "max_tokens", "stop-reason-length"), ("stop", "refusal", "refusal"),
    ("refusal", "stop", "refusal"),
])
def test_contradictory_provider_markers_never_admit_bad_response(run, choice, top, expected):
    invoke, calls, cache = run
    bad = {**response(TEXT, finish_reason=choice), "stop_reason": top}
    assert invoke(bad, models=[])["reason"] == expected
    assert cache.metrics["persistWrites"] == 0
    assert invoke(response(TEXT))["ok"]
    assert len(calls) == 2


@pytest.mark.parametrize("field", ["completion_tokens", "output_tokens", "outputTokens", "completionTokens"])
def test_rejected_results_are_recomputed(run, field):
    invoke, calls, cache = run
    near_limit = {**response(TEXT), "usage": {"completion_tokens": 0, field: 2999}}
    for _ in range(2):
        assert invoke(near_limit)["reason"] == "output-at-limit"
    for _ in range(3):
        assert invoke(response("- Unrelated article about water."))["reason"] == "memories-not-in-result"
    assert len(calls) == 5 and cache.metrics["persistWrites"] == 0


def test_policy_failure_in_middle_of_chain_aborts(run):
    invoke, calls, _ = run
    denied = {"error": {"message": "Unknown model: host/b", "code": "LLM_COMPLETION_NOT_AUTHORIZED"}}
    assert invoke(response("", stopReason="refusal"), denied, response(TEXT))["reason"] == "llm-unavailable"
    assert len(calls) == 2


def test_specific_host_error_and_http_denial(run):
    from urllib.error import HTTPError
    from io import BytesIO
    invoke, calls, _ = run
    error = RuntimeError("Isolated completion failed with stop reason refusal.")
    denied = HTTPError("https://test.invalid", 403, "Unknown model: test", {},
                       BytesIO(b'{"error":{"code":"refusal"}}'))
    result = invoke(error, denied, response(TEXT))
    assert result["reason"] == "llm-unavailable"
    assert len(calls) == 2


def test_conflicting_policy_overrides_host_error_text(run):
    invoke, calls, _ = run
    denial = RuntimeError("Isolated completion failed with stop reason refusal.")
    denial.code = "LLM_COMPLETION_NOT_AUTHORIZED"
    assert not invoke(denial, response(TEXT))["ok"]
    assert len(calls) == 1


def test_refusal_code_without_message(run, caplog):
    invoke, calls, _ = run
    result = invoke({"stop_reason": "refusal", "stop_details": {"category": "sk-private-value"}},
                    response(TEXT))
    assert result["ok"] and len(calls) == 2
    assert "sk-private-value" not in caplog.text


def test_no_silent_upgrade_when_final_route_unknown(run):
    invoke, calls, _ = run
    assert invoke(response("Sorry."), models=["not-registered"])["reason"] == "llm-unavailable"
    assert len(calls) == 1


def test_useful_batch_and_inclusive_threshold():
    plan = knowledge_budget.plan_batch
    assert plan(45086, [5]) == (1, False)
    assert plan(45087, [5]) == (1, True)
    assert plan(215, [7000] * 10) == (7, True)
    assert plan(215, [7000] * 7) == (7, False)
    assert plan(215, [6500] * 10) == (8, False)
    assert plan(0, [60000]) == (0, False)
    assert plan(215, [6500] * 10, note_chars=1000) == (7, True)


def test_pre_compact_at_threshold_refit_once_and_no_postpass(run):
    invoke, calls, _ = run
    before = OLD.ljust(3695, "x")
    integrated = OLD + "\n" + TEXT + " " + ("z" * 1380)
    result = invoke(response(OLD), response(integrated), before=before)
    assert result == {"ok": True, "body": integrated}
    assert len(calls) == 2
    assert CARD not in calls[0][2]["messages"][1]["content"]
    assert f"Current body:\n{OLD.rstrip()}\n\nNew entry:" in calls[1][2]["messages"][1]["content"]
    assert CARD in calls[1][2]["messages"][1]["content"]


def test_no_integration_after_weak_pre_compaction_when_one_card_would_fit(run):
    invoke, calls, _ = run
    result = invoke(response(OLD.ljust(3560, "x")), before=OLD.ljust(3695, "x"))
    assert result["reason"] == "not-shorter"
    assert len(calls) == 1


def test_route_aliases_share_a_single_attempt_per_edit(run):
    invoke, calls, _ = run
    result = invoke(response("Sorry."), response("Sorry."), response(TEXT),
                    models=["alias", "host/b", "alias2", "independent"])
    assert result["ok"]
    assert [c[0] for c in calls] == [f"https://{s}.invalid/chat/completions" for s in "abc"]
    assert [c[2]["model"] for c in calls] == ["main", "beta", "main"]


def test_last_alias_preserves_the_original_refusal(run):
    invoke, calls, _ = run
    assert invoke(response("Sorry."), models=["alias"])["reason"] == "refusal"
    assert len(calls) == 1
