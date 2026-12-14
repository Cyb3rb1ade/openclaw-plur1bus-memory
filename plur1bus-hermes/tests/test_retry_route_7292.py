"""Retry provenance within a shared agent-private queue."""

from contextlib import ExitStack
from unittest.mock import Mock, patch

import pytest

from plur1bus_hermes.runtime import MAX_CAPTURE_RETRIES, Plur1busRuntime
from plur1bus_hermes.runtime_scheduler import AdmissionRejected
from plur1bus_hermes.validation import ValidationError


@pytest.fixture
def runtime(tmp_path):
    with ExitStack() as stack:
        def build(*, routed=True, **changes):
            config = {
                "embedding": {"provider": "omlx", "model": "embed", "dimensions": 4},
                "reranker": {"provider": "disabled"},
            }
            scope = {}
            if routed:
                config.update(_hermesRoutedSession=True, _hermesProfile="alpha",
                              _hermesGatewayKey="agent:alpha:telegram:dm:peer-1",
                              _hermesThreadId="thread-1", _hermesChatType="dm")
                scope.update(platform="telegram", workspace="workspace-1",
                             user="user-1", chat="peer-1", account="bot-1")
            for field, value in changes.items():
                (config if field.startswith("_") else scope)[field] = value
            instance = Plur1busRuntime(tmp_path, config, "main", scope)
            stack.callback(instance.shutdown)
            instance._submit_capture = Mock()
            return instance
        yield build


def _payload():
    return {"user": "fact", "assistant": "reply", "sessionId": "original-session"}


@pytest.mark.parametrize("field", [
    "platform", "workspace", "user", "chat", "account", "_hermesGatewayKey",
    "_hermesThreadId", "_hermesChatType", "_hermesProfile",
])
def test_only_the_original_route_can_retry_inside_one_agent_partition(runtime, field):
    owner = runtime()
    owner._record_capture_retry(_payload(), 1)
    foreign = runtime(**{field: "changed"})
    path = owner._capture_retry_path()
    assert foreign._capture_retry_path() == path
    original = path.read_bytes()
    foreign._resubmit_capture_retries()
    foreign._submit_capture.assert_not_called()
    assert path.read_bytes() == original
    assert b"peer-1" not in original and b"bot-1" not in original

    restarted = runtime()
    restarted._resubmit_capture_retries()
    restarted._submit_capture.assert_called_once()
    entry = restarted._submit_capture.call_args.args[0]
    assert entry["sessionId"] == "original-session"
    restarted._remove_capture_retry(entry)
    assert owner._read_capture_retries() == []


@pytest.mark.parametrize("route", [{"platform": "telegram"}, {"platform": "cli"}, {"user": "peer"},
                                   {"chat": "channel"}, {"account": "bot"},
                                   {"_hermesRoutedSession": True}, {"_hermesGatewayKey": "bound"},
                                   {"_hermesChatType": "dm"}, {"_hermesThreadId": "topic"}])
def test_legacy_retry_in_a_routed_context_keeps_its_original_evidence(runtime, route):
    consumer = runtime(routed=False, **route)
    legacy = dict(_payload(), agentId="main", scopeKey=consumer.scope_key,
                  aclBinding=consumer.scope_binding.acl_binding, attempts=1)
    consumer._write_capture_retries([legacy])
    consumer._resubmit_capture_retries()
    consumer._submit_capture.assert_not_called()
    assert consumer._read_capture_retries() == [legacy]


def test_exhausting_one_origin_cannot_delete_another_routes_identical_retry(runtime):
    first = runtime()
    other = runtime(chat="different")
    first._record_capture_retry(_payload(), 1)
    original = first._read_capture_retries()
    other._record_capture_retry(_payload(), MAX_CAPTURE_RETRIES)
    assert first._read_capture_retries() == original
    first._resubmit_capture_retries()
    first._submit_capture.assert_called_once()


def test_session_drift_invalidates_retry_and_does_not_rewrite_it(runtime):
    owner = runtime()
    owner._record_capture_retry(_payload(), 1)
    changed = dict(owner._read_capture_retries()[0], sessionId="different-session")
    owner._write_capture_retries([changed])
    owner._resubmit_capture_retries()
    owner._submit_capture.assert_not_called()
    assert owner._read_capture_retries() == [changed]


def test_rejected_capture_cannot_be_reassigned_or_removed_by_another_bot(runtime):
    owner = runtime()
    del owner._submit_capture  # Exercise real queue admission and failure handling.
    with patch.object(owner._executor, "submit", side_effect=AdmissionRejected("busy")):
        owner.capture_async("fact", "reply", "original-session")
    original, = owner._read_capture_retries()
    assert original["attempts"] == 0
    foreign = runtime(account="another-bot")
    with pytest.raises(ValidationError):
        foreign._record_capture_retry(original, 1)
    with pytest.raises(ValidationError):
        foreign._remove_capture_retry(original)
    assert owner._read_capture_retries() == [original]


def test_malformed_stamp_never_qualifies_for_headless_legacy_fallback(runtime):
    consumer = runtime(routed=False)
    consumer._record_capture_retry(_payload(), 1)
    invalid = dict(consumer._read_capture_retries()[0], retryOrigin=None)
    consumer._write_capture_retries([invalid])
    consumer._resubmit_capture_retries()
    consumer._submit_capture.assert_not_called()
    assert consumer._read_capture_retries() == [invalid]


def test_new_cli_retries_survive_restart_and_leave_ambiguous_legacy_evidence_in_place(runtime):
    settings = dict(routed=False, platform="cli", workspace="hermes", _hermesProfile="alpha")
    cli = runtime(**settings)
    legacy = dict(_payload(), agentId="main", scopeKey=cli.scope_key,
                  aclBinding=cli.scope_binding.acl_binding, attempts=1)
    cli._write_capture_retries([legacy])
    cli._record_capture_retry(_payload(), 1)
    restored = runtime(**settings)
    restored._resubmit_capture_retries()
    restored._submit_capture.assert_called_once()
    item = restored._submit_capture.call_args.args[0]
    assert item["retryOrigin"] and item["sessionId"] == "original-session"
    restored._remove_capture_retry(item)
    assert restored._read_capture_retries() == [legacy]
