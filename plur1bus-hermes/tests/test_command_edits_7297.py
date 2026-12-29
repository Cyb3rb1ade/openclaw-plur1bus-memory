"""Each reviewed edit binds a routing identity, exact table, card and version."""
from dataclasses import replace
import json
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

import pytest

from plur1bus_controls.command_parse import parse_correction
from plur1bus_controls.confirmations import ConfirmationStore
from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity
from plur1bus_hermes.runtime import Plur1busRuntime

ACTOR = RequestIdentity("telegram", "42", "42", "private", "coder", True, account="bot-a", thread_id="thread-1")


@pytest.fixture
def live(tmp_path):
    cfg = {"embedding": {"provider": "omlx", "dimensions": 2}, "reranker": {"provider": "disabled"},
           "hermesHome": str(tmp_path), "_hermesProfile": "coder", "_hermesThreadId": "thread-1"}
    rt = Plur1busRuntime(tmp_path / "data", cfg, "coder", ACTOR.as_scope())
    rt._embedding.embed = lambda *a, **kw: [0.25, 0.8]
    card = rt._remember("We meet next Wednesday in Berlin.", "session-1", "user")
    assert card
    table, _ = rt._table(create=False)
    plugin = Plur1busControlsPlugin({"agentId": "coder", "hermesHome": str(tmp_path)})
    with patch.object(plugin, "_runtime", return_value=rt) as create, \
            patch.object(plugin, "_shutdown_runtime"), \
            patch("plur1bus_controls.plugin.current_identity", return_value=ACTOR) as actor:
        def run(args):
            result = plugin.handle_command(args)
            assert result.startswith("{"), result
            return json.loads(result)
        def rows():
            # The pre-review Lance handle is pinned to its original snapshot.
            # Reopen to verify the actually published row, as the next reader would.
            fresh, _ = rt._table(create=False)
            return fresh.search().where(f"id = '{card}'").limit(2).to_list()
        try:
            yield SimpleNamespace(rt=rt, plugin=plugin, actor=actor, create=create, run=run, rows=rows, table=table, card=card)
        finally:
            rt.shutdown()


def test_uuid_correction_keeps_arrow_newlines_and_zu():
    card = str(uuid4())
    expected = "Kaffee zu Hause -> statt Büro\nnoch eine Zeile"
    assert parse_correction([card, expected]) == (card, expected)
    assert parse_correction(["ID:" + card, "zu", expected]) == (card, expected)
    assert parse_correction(["old", "zu", "new", "zu", "maybe"]) is None
    assert parse_correction(["old", "→", "new", "->", "maybe"]) is None
    assert parse_correction(["two", "words"]) is None
    assert parse_correction([card, "->"]) is None


@pytest.mark.parametrize("field", ["thread_id", "profile", "platform", "account", "workspace_id", "chat_type", "scope_type"])
def test_nonce_is_not_portable_between_threads_or_profiles(field):
    book = ConfirmationStore()
    nonce = book.issue("forget", ["row"], ACTOR, now=100)
    assert not book.consume(nonce, "forget", ["row"], replace(ACTOR, **{field: "other"}), now=101)


def test_disable_agent_override_before_opening_store(live):
    for verb in ("memory query", "forget " + live.card, "correct " + live.card + " neu"):
        result = live.run(verb + " --agent fremd")
        assert result["status"] == "denied"
    live.create.assert_not_called()


def test_trust_review_nonce_only_and_reentry_floor(live):
    review = live.run(f"CoRReCt TrUsT InVaLiDaTeD {live.card}")
    assert review["status"] == "confirmation_required"
    assert review["id"] == live.card
    assert review["trustStatus"] == "invalidated"
    assert live.rows()[0]["epistemicStatus"] == "observed"
    result = live.run("correct confirm " + review["nonce"])
    assert result["updated"] and live.rows()[0]["epistemicStatus"] == "invalidated"
    assert live.run("correct confirm " + review["nonce"])["status"] == "denied"
    assert live.run(f"correct trust trusted {live.card}")["status"] == "denied"
    assert live.run(f"correct trust typo {live.card}")["status"] == "denied"
    next_review = live.run(f"correct trust untrusted {live.card}")
    assert live.run(f"correct trust untrusted {live.card} --confirm " + next_review["nonce"])["updated"]
    assert live.rows()[0]["epistemicStatus"] == "untrusted"
    log = "\n".join(p.read_text() for p in live.rt.data_dir.rglob("destructive-operations.jsonl"))
    assert "memory.trust" in log and "invalidated" in log
    assert "next Wednesday" not in log
    assert live.rows()[0]["content"] == "We meet next Wednesday in Berlin."


@pytest.mark.parametrize("template", ["forget {}", "correct {} new words", "correct trust trusted {}"])
def test_changed_source_cannot_be_approved_with_old_nonce(live, template):
    command = template.format(live.card)
    review = live.run(command)
    assert review["status"] == "confirmation_required"
    live.table.update(where=f"id = '{live.card}'", values={"content": "A different commitment"})
    answer = live.run(command + " --confirm " + review["nonce"])
    assert answer.get("status") == "denied"
    row, = live.rows()
    assert row["status"] == "active" and row["epistemicStatus"] == "observed"
    assert row["content"] == "A different commitment"
    assert live.table.count_rows() == 1


def test_confirmation_cannot_cross_action_and_uuid_with_suffix_is_never_a_query(live):
    with patch.object(live.rt._embedding, "embed", side_effect=AssertionError("no fuzzy retry")):
        assert live.run(f"forget {live.card} extra")["status"] == "invalid"
        review = live.run(f"forget id:{live.card}")
        assert review["id"] == live.card
        assert live.run("correct confirm " + review["nonce"])["status"] == "denied"
        assert live.rows()[0]["status"] == "active"


def test_aliases_keep_hermes_memory_command_and_support_reviewed_forget(live):
    commands = {}
    host = SimpleNamespace(register_command=lambda name, **kw: commands.update({name: kw["handler"]}))
    live.plugin.bootstrap(host)
    assert "memory" not in commands and {"forget", "correct", "plur1bus"} <= set(commands)
    request = json.loads(commands["forget"](live.card))
    assert request["status"] == "confirmation_required"
    result = json.loads(commands["plur1bus"]("forget confirm " + request["nonce"]))
    assert result["archived"] and live.rows()[0]["status"] == "deleted"


def test_trust_status_refuses_a_changed_identity(live):
    review = live.run(f"correct trust trusted {live.card}")
    live.actor.return_value = replace(ACTOR, thread_id="other")
    assert live.run("correct confirm " + review["nonce"])["status"] == "denied"
    assert live.rows()[0]["epistemicStatus"] == "observed"


def test_deletion_only_matches_explicit_memory_and_no_ambiguous_text(live):
    second = live.rt._remember("We meet next Wednesday in Dresden.", "session-2", "user")
    assert second != live.card
    result = live.run("forget We meet next Wednesday")
    assert result["status"] == "denied"
    assert live.rows()[0]["status"] == "active"


def test_multiline_edit_keeps_paragraphs_through_review_and_storage(live):
    body = "Meeting in Dresden\n\nMit dem Zug zu Lisa -> Weiterfahrt."
    review = live.run(f"correct {live.card} {body}")
    assert review["replacement"] == body
    assert live.run("correct confirm " + review["nonce"])["corrected"]
    fresh, _ = live.rt._table(create=False)
    row, = fresh.search().where("status = 'active'").limit(2).to_list()
    assert row["content"] == body
    assert live.run(f"correct {row['id']} first line\n--agent fremd")["status"] in {"denied", "invalid"}


def test_registered_alias_accepts_only_arguments(live):
    import inspect
    commands = {}
    live.plugin.bootstrap(SimpleNamespace(register_command=lambda name, **kw: commands.update({name: kw["handler"]})))
    for name in ("correct", "forget", "wiki"):
        assert list(inspect.signature(commands[name]).parameters) == ["raw_args"]


@pytest.mark.parametrize("operation", ["correct", "trust"])
def test_expired_memory_is_not_revised_or_upgraded(live, operation):
    live.table.update(where=f"id = '{live.card}'", values={"expiresAt": 1})
    command = f"correct {live.card} updated" if operation == "correct" else f"correct trust trusted {live.card}"
    response = live.run(command)
    assert response.get("status") == "denied"
    assert live.rows()[0]["content"] == "We meet next Wednesday in Berlin."
    assert not live.rt.correct_async(live.card, "forbidden", "sample")
    # The owner can still remove the record and its retained copy by explicit ID.
    approval = live.run(f"forget {live.card}")
    assert live.run("forget confirm " + approval["nonce"])["archived"]


def test_clock_expiry_during_correction_does_not_retire_source(live, monkeypatch):
    from datetime import datetime, timezone
    from plur1bus_hermes import valid_time
    before = datetime(2042, 1, 1, tzinfo=timezone.utc)
    after = datetime(2042, 1, 2, tzinfo=timezone.utc)
    current = [before]
    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return current[0].astimezone(tz)
    monkeypatch.setattr(valid_time, "datetime", Clock)
    expiry = int(after.timestamp() * 1000)
    live.table.update(where=f"id = '{live.card}'", values={"expiresAt": expiry})
    remember = live.rt._remember
    def expires_between_writes(*args, **kwargs):
        replacement = remember(*args, **kwargs)
        assert replacement
        current[0] = after
        return replacement
    with patch.object(live.rt, "_remember", side_effect=expires_between_writes):
        assert not live.rt.correct_async(live.card, "Replacement content.", "sample")
    assert live.rows()[0]["status"] == "active"
    fresh, _ = live.rt._table(create=False)
    orphan, = fresh.search().where(f"id != '{live.card}'").limit(2).to_list()
    assert orphan["status"] == "archived"
