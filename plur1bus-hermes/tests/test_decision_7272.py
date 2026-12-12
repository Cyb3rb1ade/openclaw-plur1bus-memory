"""Offline decisions, including refusal and cross-profile regressions."""
from datetime import datetime, timedelta, timezone
import json
import threading
import time
from unittest.mock import Mock

import pytest

from plur1bus_hermes.cognition import analyze_text_tiered
from plur1bus_hermes.decision import DecisionClient
from plur1bus_hermes.decision_endpoint import endpoint_for, decision_host_hash
from plur1bus_hermes.experience import ExperienceGate
from plur1bus_hermes.jev_chunk_decider import decide_storage


def memories(count=8):
    return [{"id": f"secret-id-{i}", "content": f"text-{i}", "agentId": "secret-agent"} for i in range(count)]


def choice(name="irrelevant", confidence=.7, **probabilities):
    return {"type": "choice", "choice": name, "confidence": confidence,
            "probabilities": probabilities or {name: confidence}}


def verdicts(*drop):
    def reply(**kwargs):
        return {"answers": {key: choice() if key in drop else choice("uncertain")
                            for key in kwargs["body"]["questions"]}}
    return Mock(side_effect=reply)


def local_config(wire="systemone"):
    return {"decisionModel": {"provider": "local"}, "localInference": {
        "uses": {"decision": "local"}, "decision": {"wire": wire},
        "endpoints": [{"id": "cpu", "baseUrl": "http://127.0.0.1:8020/v1", "model": "tiny"}]}}


def test_no_ambient_egress_and_profile_isolation(monkeypatch, tmp_path):
    monkeypatch.setenv("TYPESAFE_API_KEY", "ambient-key")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    transport = verdicts("d5")
    rows = memories()
    for config in ({}, {"captureChunkingJev": {"apiKeyEnv": "TYPESAFE_API_KEY"}},
                   {"decisionModel": {"provider": "off"}}, {"decisionModel": {"provider": "invalid"}},
                   {"decisionModel": {"provider": "jev"}, "hermesHome": str(tmp_path / "other")}):
        client = DecisionClient(config, transport=transport)
        assert client.filter_recall("query", rows, automatic=True) is rows
    transport.assert_not_called()


def test_default_filter_protects_core_top_and_floor(monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "fixture")
    config = {"decisionModel": {"provider": "jev"}}
    transport = verdicts("d3", "d4", "d5", "d6", "d7")
    client = DecisionClient(config, transport=transport)
    rows = memories()
    rows[4]["memoryClass"] = "core"
    rows[6]["neverForget"] = 1
    kept = client.filter_recall("query", rows, automatic=True)
    assert kept == [rows[i] for i in (0, 1, 2, 4, 6)]
    call = transport.call_args.kwargs
    assert call["timeout"] == .6
    assert call["endpoint"].url == "https://api.typesafe.ai/v1/systemone"
    assert call["credential"] == "fixture"
    assert sorted(call["body"]["questions"]) == ["d3", "d5", "d7"]
    assert "secret-" not in call["body"]["state"]
    assert "fixture" not in json.dumps([client.stats(), client.describe()])
    assert client.filter_recall("query", rows, automatic=False) is rows
    assert client.filter_recall("query", rows, automatic=True, fallback=True) is rows
    assert client.filter_recall("query", rows[:5], automatic=True) == rows[:5]
    assert client.filter_recall("query", rows, automatic=True, deadline=time.monotonic() + 1) is rows
    assert client.filter_recall("query", rows, automatic=True, deadline=time.monotonic() + 1.85) is rows
    assert transport.call_count == 1
    config["decisionModel"]["typesafeEgressRevoked"] = True
    assert client.filter_recall("query", rows, automatic=True) is rows
    assert decide_storage("example", config, client) == "both"
    assert transport.call_count == 1


@pytest.mark.parametrize("level,mode,called,removed", [
    ("aware", "on", False, False), ("accurate", "shadow", True, False),
    ("active", "on", True, True), ("alive", "on", True, True), ("alive", "off", False, False),
    ("alive", False, False, False), ("active", "unknown", False, False),
])
def test_filter_levels_and_opt_out(monkeypatch, level, mode, called, removed):
    monkeypatch.setenv("TYPESAFE_API_KEY", "fixture")
    config = {"decisionModel": {"provider": "jev"}, "experience": {"level": level},
              "recall": {"decisionFilter": {"mode": mode, "tool": True}}}
    gate = ExperienceGate(config, "main")
    transport = verdicts("d4", "d5", "d6")
    rows = memories(6)
    client = DecisionClient(config, transport=transport, experience=gate)
    result = client.filter_recall("query", rows, automatic=False, experience=gate)
    assert transport.called == called
    assert result == (rows[:5] if removed else rows)
    if mode == "shadow":
        assert client.stats()["filter"]["wouldRemove"] == 1
        assert client.stats()["filter"]["removed"] == 0


def test_mass_deletion_guard_and_strict_local_probabilities():
    config = local_config()
    rows = memories(10)
    transport = verdicts(*(f"d{i}" for i in range(3, 10)))
    client = DecisionClient(config, transport=transport)
    assert client.filter_recall("query", rows, automatic=True) is rows
    transport.assert_not_called()  # Local prior is 25 s, above the 2 s budget.
    config["recall"] = {"decisionFilter": {"localEstimateMs": 20}}
    assert client.filter_recall("query", rows, automatic=True) is rows
    assert transport.called
    transport.side_effect = None
    transport.return_value = {"answers": {f"d{i}": choice(confidence=.95, relevant=.7, irrelevant=.3)
                                          for i in range(3, 10)}}
    assert client.filter_recall("query", rows, automatic=True) is rows
    transport.return_value["answers"]["d6"] = choice()
    assert len(client.filter_recall("query", rows, automatic=True)) == 9


def test_malformed_answer_or_failure_keeps_everything_and_breaks_only_recall(monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "fixture")
    transport = Mock(return_value={"answers": {"d3": choice()}})
    config = {"decisionModel": {"provider": "jev"}}
    clock = [123.0]
    client = DecisionClient(config, transport=transport, clock=lambda: clock[0])
    rows = memories()
    for _ in range(5):
        assert client.filter_recall("query", rows, automatic=True) is rows
    assert transport.call_count == 3
    assert client.peek("recallFilter")["reason"] == "breaker-open"
    assert client.peek("chunking")["available"]
    clock[0] += 31
    transport.side_effect = verdicts("d4")
    assert len(client.filter_recall("query", rows, automatic=True)) == 7
    assert client.peek("recallFilter")["available"]


@pytest.mark.parametrize("url", [
    "https://metadata.google.internal", "http://169.254.169.254", "http://100.100.100.200",
    "https://[::ffff:169.254.169.254]", "https://user:pw@example.org",
    "https://example.org/?token=secret", "https://example.org/#frag", "http://outside.example.org",
    "https://168.63.129.16", "https://[fd00:ec2::254]", "ftp://localhost",
])
def test_endpoint_refusals(url):
    with pytest.raises(ValueError):
        endpoint_for(url)


def test_custom_host_ack_and_credential_are_bound(monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "do-not-forward")
    monkeypatch.setenv("CUSTOM_KEY", "do-not-forward")
    custom = {"baseUrl": "https://decision.example:9443/v1", "apiKeyEnv": "CUSTOM_KEY"}
    config = {"decisionModel": {"provider": "custom", "custom": custom}}
    transport = verdicts("d4")
    client = DecisionClient(config, transport=transport)
    rows = memories()
    assert client.filter_recall("query", rows, automatic=True) is rows
    assert client.peek("recallFilter")["reason"] == "egress-blocked"
    custom.update(acknowledgeDataEgress=True, acknowledgedHostHash=decision_host_hash("decision.example:9443"))
    assert client.filter_recall("query", rows, automatic=True) is rows
    transport.assert_not_called()
    monkeypatch.setenv("CUSTOM_KEY", "custom-fixture")
    assert len(client.filter_recall("query", rows, automatic=True)) == 7
    assert transport.call_args.kwargs["endpoint"].url == "https://decision.example:9443/v1/systemone"
    assert transport.call_args.kwargs["credential"] == "custom-fixture"
    custom["baseUrl"] = "https://second.example:9443"
    assert client.filter_recall("query", rows, automatic=True) is rows
    assert transport.call_count == 1


def test_local_wire_and_unsupported_emotion_no_provider_fallback(monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "not-used")
    config = {**local_config("chat"), "emotion": {"tier": "t3"}}
    transport = Mock(return_value={"choices": [{"message": {"content": json.dumps(
        {"answers": {"structure": choice("independent", .95)}})}}]})
    client = DecisionClient(config, transport=transport)
    assert decide_storage("two topics", config, client) == "parts"
    body = transport.call_args.kwargs["body"]
    assert transport.call_args.kwargs["endpoint"].url == "http://127.0.0.1:8020/v1/chat/completions"
    assert body["messages"][1] == {"role": "user", "content": "two topics"}
    assert not transport.call_args.kwargs["credential"]
    legacy = Mock()
    result = analyze_text_tiered("sample", config, decision=client, complete_json=legacy)
    assert result["emotion"]["tierUsed"] == "t1"
    legacy.assert_not_called()
    assert transport.call_count == 1
    config["localInference"]["endpoints"][0]["baseUrl"] = "https://outside.example"
    assert decide_storage("two topics", config, client) == "both"
    assert transport.call_count == 1


def test_live_profile_revoke_and_cap_clear(tmp_path, monkeypatch):
    home = tmp_path / "profiles" / "beta"
    path = home / "plugins" / "plur1bus" / "config.json"
    path.parent.mkdir(parents=True)
    clock = [2]
    monkeypatch.setattr("plur1bus_hermes.experience.time.monotonic", lambda: clock[0])
    monkeypatch.setenv("HERMES_HOME", str(home))
    monkeypatch.setenv("TYPESAFE_API_KEY", "beta")
    config = {"hermesHome": str(home), "_hermesProfile": "beta", "schicht15": {"enabled": False}}
    gate = ExperienceGate(config, "main")
    decision = DecisionClient(config, experience=gate)
    beta = {"decisionModel": {"provider": "jev"}, "schicht15": {"knowledgeMaxTokens": 900}}
    path.write_text(json.dumps({"profileSettings": {"beta": beta, "other": {"decisionModel": {"provider": "off"}}}}))
    assert decision.peek("recallFilter")["available"]
    assert gate.knowledge_settings()["knowledgeMaxTokens"] == 900
    assert not gate.knowledge_settings()["enabled"]
    clock[0] += 1
    path.write_text(json.dumps({"profileSettings": {"beta": {"decisionModel": {
        "provider": "jev", "typesafeEgressRevoked": True}}}}))
    assert not decision.peek("recallFilter")["available"]
    assert "knowledgeMaxTokens" not in gate.knowledge_settings()
    clock[0] += 1
    path.write_text("{}")
    assert not decision.peek("recallFilter")["available"]


def test_reminder_proposals_only_use_user_time_and_no_other_backend():
    due = (datetime.now(timezone.utc) + timedelta(days=1)).isoformat()
    config = {**local_config(), "reminders": {"autoExtract": True}}
    transport = Mock(return_value={"answers": {"asks": {"noul": .9}, "time": {"noul": .9}}})
    client = DecisionClient(config, transport=transport)
    legacy = Mock()
    backend = client.reminder_backend(legacy, user=f"Please remind me at {due} to call")
    answer = backend.complete_json("reminder-extraction", "", "assistant secret")
    assert answer["reminders"][0]["dueAt"] == due
    assert "assistant secret" not in transport.call_args.kwargs["body"]["state"]
    legacy.assert_not_called()


def test_timeout_returns_intact_rows_and_bounds_inflight_work():
    release = threading.Event()
    config = {**local_config(), "recall": {"decisionFilter": {"timeoutMs": 30, "localEstimateMs": 1}}}
    transport = Mock(side_effect=lambda **_: release.wait(5))
    rows = memories()
    client = DecisionClient(config, transport=transport)
    try:
        assert client.filter_recall("query", rows, automatic=True) is rows
        assert client.filter_recall("query", rows, automatic=True) is rows
        assert transport.call_count == 1
    finally:
        release.set()


def test_emotion_requires_own_attribution_and_confident_scores(monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "credential")
    config = {"decisionModel": {"provider": "jev"}, "emotion": {"tier": "t3"}}
    answers = {key: {"score": 3 if key == "trust" else 0, "confidence": .9}
               for key in ("joy", "sadness", "anger", "fear", "disgust", "surprise", "trust", "anticipation")}
    answers["source"] = choice("own", .8)
    transport = Mock(return_value={"answers": answers})
    client = DecisionClient(config, transport=transport)
    emotion = analyze_text_tiered("a feeling", config, decision=client)["emotion"]
    assert (emotion["tierUsed"], emotion["dominant"], emotion["intensity"]) == ("t3", "trust", .75)
    assert transport.call_args.kwargs["timeout"] == 1
    answers["source"] = choice("quoted", .99)
    assert analyze_text_tiered("a feeling", config, decision=client)["emotion"]["tierUsed"] == "t1"
    answers["source"] = choice("own", .1)
    assert analyze_text_tiered("a feeling", config, decision=client)["emotion"]["tierUsed"] == "t1"
    config["emotion"]["t3"] = {"enabled": False}
    assert analyze_text_tiered("a feeling", config, decision=client)["emotion"]["tierUsed"] == "t1"
    assert transport.call_count == 3


def test_local_decision_remains_a_private_pending_proposal(tmp_path):
    from plur1bus_hermes.domain import Plur1busDomain
    from plur1bus_hermes.namespaces import binding_from_scope

    due = (datetime.now(timezone.utc) + timedelta(hours=4)).isoformat()
    domain = Plur1busDomain(tmp_path, "main", {**local_config(), "reminders": {"autoExtract": True}})
    transport = Mock(return_value={"answers": {"asks": {"noul": .96}, "time": {"noul": .97}}})
    domain.decision.transport = transport
    user = f"Erinnere mich am {due} an die Sitzung"
    foreign = binding_from_scope("main", {"scopeType": "workspace", "workspace": "shared"})
    denied = domain.extract_reminder_proposals(user, "ignored", "session", acl_bindings=foreign.as_dict())
    assert denied["reason"] == "private-scope-required"
    transport.assert_not_called()
    first = domain.extract_reminder_proposals(user, "ignored", "session")
    assert first["proposed"][0]["status"] == "pending-confirmation"
    assert domain.extract_reminder_proposals(user, "ignored", "session")["reason"] == "duplicate-turn"
    assert transport.call_count == 1


def test_re_resolved_private_host_is_refused_before_connect(monkeypatch):
    from plur1bus_hermes.decision_endpoint import post
    from socket import AF_INET, SOCK_STREAM
    monkeypatch.setattr("socket.getaddrinfo", lambda *a, **kw: [
        (AF_INET, SOCK_STREAM, 0, "", (ip, 8000)) for ip in ("127.0.0.1", "203.0.113.1")])
    connect = Mock()
    monkeypatch.setattr("socket.create_connection", connect)
    with pytest.raises(ValueError, match="resolved-address"):
        post(endpoint=endpoint_for("http://localhost:8000"), body={}, credential="fake",
             timeout=1, deadline=time.monotonic() + 1)
    connect.assert_not_called()


def test_http_uses_verified_address_and_refuses_redirects(monkeypatch):
    from io import BytesIO
    from socket import AF_INET, SOCK_STREAM
    from plur1bus_hermes.decision_endpoint import post

    sock = Mock()
    sock.makefile.return_value = BytesIO(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: https://other.test\r\n\r\n")
    monkeypatch.setattr("socket.getaddrinfo", lambda *a, **kw: [
        (AF_INET, SOCK_STREAM, 0, "", ("127.0.0.1", 8000))])
    connect = Mock(return_value=sock)
    monkeypatch.setattr("socket.create_connection", connect)
    with pytest.raises(OSError, match="http-error"):
        post(endpoint=endpoint_for("http://localhost:8000"), body={}, credential="fake",
             timeout=1, deadline=time.monotonic() + 1)
    assert connect.call_count == 1 and connect.call_args.args[0] == ("127.0.0.1", 8000)
    assert b"Host: localhost:8000" in sock.sendall.call_args_list[0].args[0]


def test_slow_profile_lookup_cannot_consume_recall_or_send_late(monkeypatch):
    stopped = threading.Event()
    entered = threading.Event()
    finished = threading.Event()

    def slow(*_):
        entered.set()
        stopped.wait(3)
        finished.set()
        return "key"

    monkeypatch.setattr("plur1bus_hermes.decision.profile_secret", slow)
    transport = verdicts("d3")
    config = {"decisionModel": {"provider": "jev"}, "recall": {"decisionFilter": {"timeoutMs": 25}}}
    client = DecisionClient(config, transport=transport)
    rows = memories()
    try:
        assert client.filter_recall("query", rows, automatic=True) is rows
        assert entered.is_set() and not finished.is_set()
    finally:
        stopped.set()
    assert finished.wait(1)
    transport.assert_not_called()


def test_nested_profile_owns_credential_even_under_multiplexed_home(tmp_path, monkeypatch):
    nested = tmp_path / "profiles" / "worker"
    nested.mkdir(parents=True)
    secret = Mock(return_value="profile-value")
    monkeypatch.setattr("plur1bus_hermes.decision.profile_secret", secret)
    config = {"_hermesProfile": "worker", "hermesHome": str(tmp_path),
              "decisionModel": {"provider": "jev"}}
    client = DecisionClient(config)
    assert client.peek("recallFilter")["available"]
    assert str(secret.call_args.args[1]) == str(nested)


def test_file_opt_out_is_effective_before_ttl(tmp_path, monkeypatch):
    monkeypatch.setenv("TYPESAFE_API_KEY", "key")
    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    path = tmp_path / "plugins" / "plur1bus" / "config.json"
    path.parent.mkdir(parents=True)
    cfg = {"decisionModel": {"provider": "jev"}, "hermesHome": str(tmp_path),
           "_hermesProfile": "default", "captureChunkingMode": "automatisch"}
    path.write_text(json.dumps(cfg))
    transport = verdicts("d4")
    client = DecisionClient(cfg, experience=ExperienceGate(cfg, "alias"), transport=transport)
    rows = memories()
    assert len(client.filter_recall("q", rows, automatic=True)) == 7
    path.write_text(json.dumps({**cfg, "recall": {"decisionFilter": {"mode": "off"}},
                                "captureChunking": False}))
    assert client.filter_recall("q", rows, automatic=True) is rows
    assert decide_storage("text", cfg, client) == "both"
    path.write_text("{")
    assert client.filter_recall("q", rows, automatic=True) is rows
    assert transport.call_count == 1
