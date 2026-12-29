"""Offline regression coverage for native 7.29.7 reminder requests and owner actions."""
import asyncio
from datetime import datetime
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch
import uuid

import lancedb

from plur1bus_controls.plugin import Plur1busControlsPlugin
from plur1bus_controls.request_context import RequestIdentity
from plur1bus_hermes.domain import Plur1busDomain
from plur1bus_hermes.namespaces import ScopeBinding


def ms(iso):
    return int(datetime.fromisoformat(iso).timestamp() * 1000)


START = "2027-03-27T20:00:12.345+01:00"
NOW = ms(START)
MINUTE = 60_000
CARD = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"
PRIVATE = ScopeBinding("main", platform="telegram", user_id="42", chat_id="42", account="bot")
ACTOR = RequestIdentity("telegram", "42", "42", "private", "main", True, account="bot")


class ReminderTests(unittest.TestCase):
    def setUp(self):
        temporary = TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.clock = patch("plur1bus_hermes.domain._now_ms", return_value=NOW)
        self.now = self.clock.start()
        self.addCleanup(self.clock.stop)
        self.domain = Plur1busDomain(self.root, "main", {"timezone": "Europe/Berlin"})
        self.backend = Mock()
        self.domain.set_llm_backend(self.backend)

    def propose(self, text, *, binding=None, assistant="ignored", session=None):
        return self.domain.extract_reminder_proposals(
            text, assistant, session or str(uuid.uuid4()), acl_bindings=binding
        )["proposed"]

    def test_spoken_requests_keep_topic_and_never_probe_a_backend(self):
        for text, minutes in (
            ("Erinnere mich in einer Stunde an den Kuchen", 60),
            ("Bitte erinnere mich in 10min an die Wäsche.", 10),
            ("Erinnere mich in 10 Min. an den Kuchen.", 10),
            ("Erinnere mich in 1 Stunde 30 Minuten an das Brot", 90),
            ("Erinnere mich in 1 Std. 30 Min. an den Ofen.", 90),
            ("Kannst du mich in 2 Stunden an den Anruf bei Dr. Weber erinnern?", 120),
            ("In 10 Minuten bitte an die Pizza erinnern", 10),
            ("In 10 Min. erinnern", 10),
            ("Erinnere mich in 10 Minuten noch einmal an die Wäsche", 10),
            ("Kannst du mich in 10 Minuten daran erinnern, dass der Kuchen raus muss?", 10),
            ("Erinnere mich in einer halben Stunde an den Ofen", 30),
            ("Weck mich in einer Dreiviertelstunde", 45),
            ("Erinnere mich in ca. anderthalb Stunden an die Wäsche", 90),
            ("Erinnere mich in fünfundvierzig Minuten an den Kuchen", 45),
            ("Erinnere mich in 1,5 Stunden an den Kuchen", 90),
            ("Erinnere mich in einer Stunde und einer Viertelstunde an den Ofen", 75),
            ("Ich brauche in 2 Stunden eine Erinnerung an den Anruf", 120),
            ("Sag mir in 5 Minuten, dass ich den Herd ausmachen soll", 5),
            ("Remind me in 1h 30m to call", 90),
            ("Please remind me in half an hour to call", 30),
            ("Remind me in twenty-five minutes to call Anna", 25),
            ("Could you remind me in about 2 hours to pay?", 120),
            ("In 10 minutes, remind me to call Anna", 10),
            ("Wake me up in 20 minutes", 20),
            ("Remind me in 10 minutes to cancel Netflix", 10),
            ("Der Kuchen ist im Ofen. Erinnere mich in 10 Minuten daran.", 10),
            ("Call mom and dad. Remind me in 2 hours about them.", 120),
            ("Remind me in 10 minutes to check the oven. Thank you!", 10),
        ):
            with self.subTest(text=text):
                rows = self.propose(text)
                self.assertEqual(len(rows), 1)
                self.assertEqual(rows[0]["text"], text)
                self.assertEqual(rows[0]["dueAt"], NOW + minutes * MINUTE)
                self.assertEqual(rows[0]["status"], "pending-confirmation")
        self.backend.available.assert_not_called()
        self.backend.complete_json.assert_not_called()
        self.assertFalse((self.domain.neo_dir / "reminder-dispatch-ledger.jsonl").exists())

    def test_calendar_days_and_elapsed_hours_across_dst(self):
        for text, expected in (
            ("Erinnere mich in 1 Tag an Anna", "2027-03-28T20:00:12.345+02:00"),
            ("Erinnere mich in 24 Stunden an Anna", "2027-03-28T21:00:12.345+02:00"),
            ("Erinnere mich in 1 Tag und 2 Stunden an Anna", "2027-03-28T22:00:12.345+02:00"),
            ("Erinnere mich in 2 Tagen um 15 Uhr an den Arzt", "2027-03-29T15:00:00+02:00"),
            ("Erinnere mich in einer Woche um 9:30 an die Steuer", "2027-04-03T09:30:00+02:00"),
            ("Remind me in 2 days at 3 pm to call", "2027-03-29T15:00:00+02:00"),
            ("Remind me in 2 days at 12 am to call", "2027-03-29T00:00:00+02:00"),
            ("Remind me in 3 days at 9 a.m. to pay", "2027-03-30T09:00:00+02:00"),
        ):
            with self.subTest(text=text):
                self.assertEqual(self.propose(text)[0]["dueAt"], ms(expected))
        self.now.return_value = ms("2027-03-27T02:30:00+01:00")
        self.assertEqual(self.propose("Weck mich in einem Tag")[0]["dueAt"], ms("2027-03-28T03:30:00+02:00"))
        self.assertEqual(self.propose("Weck mich in einem Tag um 02:30"), [])
        self.now.return_value = ms("2027-10-30T20:00:00+02:00")
        self.assertEqual(self.propose("Wake me in one day at 02:30")[0]["dueAt"], ms("2027-10-31T02:30:00+02:00"))
        self.domain.config["timezone"] = "America/New_York"
        self.assertEqual(self.propose("Wake me in one day at 02:30")[0]["dueAt"], ms("2027-10-31T02:30:00-04:00"))
        self.domain.config["timezone"] = "Bad/Timezone"
        self.assertEqual(self.propose("Wake me in one day at 02:30"), [])

    def test_iso_future_user_only_and_nudge_or_envelope_not_in_topic(self):
        due = "2027-04-01T16:01:00+03:00"
        reminder = f"Erinnere mich am {due} an den Termin"
        source = "[Wed 2026-12-23 20:00 GMT+1] " + reminder + "\n<reminder-nudge>secret</reminder-nudge>"
        row = self.propose(source, assistant="Remind me at 2027-04-02T00:00:00Z")[0]
        self.assertEqual((row["dueAt"], row["text"]), (ms(due), reminder))
        self.assertEqual(self.propose("Alles klar", assistant=reminder), [])
        self.assertEqual(self.propose(f"<reminder-nudge>{reminder}</reminder-nudge>"), [])
        self.backend.available.assert_not_called()

    def test_disabled_safe_and_other_scopes_do_not_probe_model(self):
        text = "Remind me in 10 minutes to pay"
        for config in ({"setupProfile": "safe"}, {"reminders": {"autoExtract": False}}):
            self.domain = Plur1busDomain(self.root, "main", config)
            self.domain.set_llm_backend(self.backend)
            self.assertEqual(self.propose(text), [])
        self.domain = Plur1busDomain(self.root, "main", {"reminders": {"autoExtract": True}})
        self.domain.set_llm_backend(self.backend)
        for binding in (
            ScopeBinding("main", "workspace", "test"),
            ScopeBinding("main", "chat", platform="telegram", chat_id="42"),
            ScopeBinding("main", platform="telegram", user_id="42", chat_id="-123"),
        ):
            self.assertEqual(self.propose("Remind me at 2027-04-02T00:00:00Z", binding=binding), [])
        self.backend.available.assert_not_called()
        self.assertFalse((self.domain.neo_dir / "pending-reminder-proposals.jsonl").exists())

    def test_cancellation_reports_advice_conditions_and_competing_times_are_not_proposals(self):
        self.domain.config["reminders"] = {"autoExtract": True}
        self.backend.complete_json.return_value = {"reminders": [{"dueAt": NOW + MINUTE, "text": "made up"}]}
        for text in (
            "Wenn es regnet, erinnere mich in 10 Minuten an den Müll",
            "Kommt Tom heim, erinnere mich in 10 Minuten an den Müll",
            "Erinnere mich in 10 Minuten an den Müll, nur falls ich noch da bin",
            "Erinnere mich in 10 Minuten an den Müll es sei denn Tom bringt ihn raus",
            "Erinnere mich in 10 Minuten an den Müll, aber nicht heute",
            "Erinnere mich in 10 Minuten an den Müll, danke passt schon",
            "Erinnere mich in 10 Minuten an den Müll. Abbrechen",
            "Erinnere mich in 10 Minuten an den Müll. Hab ich schon gemacht",
            "Erinnere mich in 10 Minuten an den Müll. Sag Anna auch Bescheid",
            "Erinnere mich in 10 Minuten an den Müll fünfmal",
            "Erinnere mich in 10 Minuten an den Müll bis Tom anruft",
            "Erinnere mich in 10 Minuten an den Müll im Moment wo es regnet",
            "Erinnere mich nicht in 10 Minuten", "Den Reminder in 10 Minuten löschen",
            "Ich erinnere mich in 10 Minuten an den Kuchen", "In 2 Tagen wird es regnen",
            "Erklär mir das in 5 Minuten", "Übersetze: Erinnere mich in 5 Minuten an den Kuchen",
            "„Erinnere mich in 10 Minuten an den Kuchen“", "Erinnere mich in 30 Minuten ab Filmstart",
            "Remind me in 2 hours or in 3 hours", "Remind me every day in 5 minutes",
            "In 2 Stunden an Gate B sein und an die Pässe erinnern",
            "Kannst du mich in 10 Minuten an Gate B absetzen, Anna holen und Eva wecken?",
            "Erinnere mich in 2 Tagen an den Bericht kurz ehe ich losfahre",
            "Meeting. In 2 hours, remind me to print the slides",
            "Don't remind me in 10 minutes to pay", "Remind me in 2 hours to pay. Scratch that.",
            "Remind me in 2 hours to pay if I am late", "You should remind me in 5 minutes",
            "Would it make sense to remind me in 5 minutes?", "I just set an alarm in 30 minutes",
            "She said: remind me in 10 min", "I would say 'Remind me in 2 hours'",
            "Should I remind you in 10 minutes?", "Remind me tomorrow", "Weck mich morgen um 7",
            "Remind me in 1.000 minutes", "Remind me in 0 minutes", "Remind me in -10 minutes",
            "Remind me in 1 minute 30 minutes", "Remind me in 2 days at 9", "Weck mich in 1 Tag um 25 Uhr",
            "Remind me in 1 hour at 9:30", "Remind me in 2 hours 30 minutes yoga",
            "Remind me in 3 days at 9 pm UTC", "Remind me in 10 minutes at 2027-04-01T10:00:00Z",
            "Remind me at 2027-04-01T10:00:00Z or 2027-04-01T11:00:00Z",
            "Remind me at 2027-04-01T10:00:00", "Remind me at 2027-02-30T10:00:00Z",
            "Remind me at 2020-04-01T10:00:00Z", "Remind me at 2040-04-01T10:00:00Z",
            "Cancel my reminder for 2027-04-01T10:00:00Z", "Remind me in 5 minutes " + "a" * 1001,
        ):
            with self.subTest(text=text):
                self.assertEqual(self.propose(text), [])
        self.backend.complete_json.assert_not_called()

    def test_turn_capture_anchor_replay_and_new_turn_same_words(self):
        text = "Erinnere mich in 10 Minuten an den Kuchen"
        capture = str(uuid.uuid4())
        self.now.return_value = NOW + 5 * MINUTE
        for _ in range(2):
            self.domain.on_turn(text, "OK", "s", capture_id=capture, captured_at="2027-03-27T19:00:12.345+00:00")
        self.domain.on_turn(text, "OK", "s", capture_id=str(uuid.uuid4()), captured_at="2027-03-27T19:04:00+00:00")
        self.domain.on_turn(text, "OK", "s", capture_id=str(uuid.uuid4()), captured_at="2027-03-27T18:04:00+00:00")
        rows = self.domain.pending_reminder_proposals()
        self.assertEqual([r["dueAt"] for r in rows], [NOW + 10 * MINUTE, ms("2027-03-27T20:14:00+01:00")])

    def test_explicit_model_cannot_override_literal_and_never_receives_assistant(self):
        self.domain.config["reminders"] = {"autoExtract": True}
        self.backend.complete_json.return_value = {"reminders": [{"dueAt": NOW + MINUTE, "text": "invented"}]}
        text = "Remind me at 2027-04-01T10:00:00Z to pay"
        rows = self.propose(text, assistant="hidden")
        self.backend.complete_json.assert_called_once()
        self.assertNotIn("hidden", str(self.backend.complete_json.call_args))
        self.assertFalse(any(r["dueAt"] != ms("2027-04-01T10:00:00Z") or r["text"] != text for r in rows))
        self.backend.reset_mock()
        self.assertEqual(self.propose("Remind me in 5 minutes to pay")[0]["dueAt"], NOW + 5 * MINUTE)
        self.backend.complete_json.assert_not_called()

    def cards(self, binding=PRIVATE):
        database = lancedb.connect(str(self.root / "lancedb" / "main"))
        database.create_table("metadata", data=[{
            "id": key, "agentId": "main", "scopeKey": binding.scope_key,
            "metadataJson": json.dumps({"scopeKey": binding.scope_key, "aclBindings": binding.as_dict(),
                                        "text": "Anna's call", "unrelated": key}),
        } for key in (CARD, OTHER)])
        self.kw = {"acl_bindings": binding.as_dict()}
        self.runtime = SimpleNamespace(
            config={"controls": {"allowedUserIds": ["42"]}}, _domain=self.domain, scope_binding=binding,
            agent_id="main", scope_key=binding.scope_key, _table=lambda create=False: (None, None),
        )

    def metadata(self, key=CARD):
        return self.domain._metadata_json(next(row for row in self.domain._metadata_rows() if row["id"] == key))

    def insert_pending(self):
        # Seed the pre-upgrade ledger as well as testing the new extraction path.
        proposal = {
            "proposalId": str(uuid.uuid4()), "agentId": "main", "scopeKey": PRIVATE.scope_key,
            "aclBindings": PRIVATE.as_dict(), "sessionIdHash": "abc", "digest": "123",
            "status": "pending-confirmation", "text": "Call Anna", "dueAt": NOW + MINUTE,
        }
        self.domain._append_jsonl(self.domain.neo_dir / "pending-reminder-proposals.jsonl", proposal)
        return proposal["proposalId"]

    def test_old_pending_proposal_is_bound_single_use_and_cannot_reschedule(self):
        self.cards()
        proposal = self.insert_pending()
        other = ScopeBinding("main", platform="telegram", user_id="43", chat_id="43", account="bot")
        self.assertFalse(self.domain.confirm_reminder_proposal(proposal, CARD, acl_bindings=other)["created"])
        self.assertFalse(self.domain.confirm_reminder_proposal(proposal, str(uuid.uuid4()), **self.kw)["created"])
        self.assertTrue(self.domain.confirm_reminder_proposal(proposal, CARD, **self.kw)["created"])
        self.assertFalse(self.domain.confirm_reminder_proposal(proposal, OTHER, **self.kw)["created"])
        self.assertNotIn("remindAt", self.metadata(OTHER))
        self.assertEqual(self.domain.pending_reminder_proposals(**self.kw), [])

    def test_prewrite_claim_and_broken_terminal_ledger_prevent_replays(self):
        self.cards()
        proposal = self.insert_pending()
        append = self.domain._append_jsonl

        def crash(path, event):
            if event.get("status") == "confirmed":
                raise OSError("simulated lost final acknowledgement")
            append(path, event)

        with patch.object(self.domain, "_append_jsonl", side_effect=crash), self.assertRaises(OSError):
            self.domain.confirm_reminder_proposal(proposal, CARD, **self.kw)
        self.assertFalse(self.domain.confirm_reminder_proposal(proposal, OTHER, **self.kw)["created"])
        unrelated = self.insert_pending()
        with (self.domain.neo_dir / "pending-reminder-proposals.jsonl").open("a") as handle:
            handle.write('{"status":"confir')
        with self.assertRaises(ValueError):
            self.domain.confirm_reminder_proposal(unrelated, OTHER, **self.kw)
        self.assertNotIn("remindAt", self.metadata(OTHER))

    def test_private_pending_list_cancel_and_expiry(self):
        self.cards()
        proposal = self.insert_pending()
        self.assertEqual(self.domain.pending_reminder_proposals(), [])
        self.assertEqual(self.domain.pending_reminder_proposals(**self.kw)[0]["proposalId"], proposal)
        self.assertTrue(self.domain.cancel_reminder_proposal(proposal, **self.kw)["cancelled"])
        self.assertFalse(self.domain.confirm_reminder_proposal(proposal, CARD, **self.kw)["created"])
        stale = self.insert_pending()
        self.now.return_value = NOW + MINUTE
        self.assertEqual(self.domain.pending_reminder_proposals(**self.kw), [])
        self.assertFalse(self.domain.confirm_reminder_proposal(stale, CARD, **self.kw)["created"])
        self.assertNotIn("remindAt", self.metadata())

    def test_controls_lists_only_matching_owner_and_requires_an_explicit_nonce(self):
        self.cards()
        proposal = self.insert_pending()
        plugin = Plur1busControlsPlugin({"agentId": "main"})

        def command(args, actor=ACTOR):
            with patch.object(plugin, "_runtime", return_value=self.runtime), patch(
                "plur1bus_controls.plugin.current_identity", return_value=actor
            ):
                return json.loads(plugin.handle_command("reminders" + args))

        self.assertEqual(command("")["pending"][0]["proposalId"], proposal)
        for actor in (
            RequestIdentity("telegram", "43", "43", "private", "main", True, account="bot"),
            RequestIdentity("telegram", "42", "-100", "group", "main", True, account="bot"),
            RequestIdentity("telegram", "42", "42", "private", "main", True, account="other"),
        ):
            self.assertNotIn(proposal, str(command("", actor)))
            self.assertEqual(command(f" confirm {proposal} {CARD}", actor)["status"], "denied")
        action = f" confirm {proposal} {CARD}"
        first = command(action)
        self.assertEqual(first["status"], "confirmation_required")
        self.assertNotIn("remindAt", self.metadata())
        self.assertTrue(command(action + " --confirm " + first["nonce"])["created"])
        self.assertEqual(command("")["pending"], [])
        another = self.insert_pending()
        cancel = f" cancel-proposal {another}"
        self.assertTrue(command(cancel + " --confirm " + command(cancel)["nonce"])["cancelled"])
        self.assertEqual(command("")["pending"], [])

    def test_reservation_is_schedule_and_attempt_specific_preserves_cancellation_warning(self):
        self.cards()
        old = self.domain.create_reminder(CARD, NOW + MINUTE, **self.kw)
        self.now.return_value = NOW + MINUTE
        ticket = self.domain.reserve_reminder_delivery(CARD, old["reminderKey"], **self.kw)
        self.assertTrue(ticket["reserved"])
        self.assertEqual(self.domain.due_reminders(**self.kw), [])
        self.assertFalse(self.domain.reserve_reminder_delivery(CARD, old["reminderKey"], **self.kw)["reserved"])
        self.assertFalse(self.domain.update_reminder(
            CARD, "present", expected_key=old["reminderKey"], attempt_id=str(uuid.uuid4()), **self.kw
        )["updated"])
        cancel = self.domain.update_reminder(CARD, "cancel", **self.kw)
        self.assertTrue(cancel["mayStillArrive"])
        self.assertTrue(self.domain.update_reminder(CARD, "cancel", **self.kw)["mayStillArrive"])
        late = {"expected_key": old["reminderKey"], "attempt_id": ticket["attemptId"]}
        self.assertFalse(self.domain.update_reminder(CARD, "present", **late, **self.kw)["updated"])
        self.assertEqual(self.metadata()["reminderStatus"], "cancelled")
        self.domain.create_reminder(CARD, NOW + 2 * MINUTE, **self.kw)
        self.assertFalse(self.domain.update_reminder(CARD, "present", **late, **self.kw)["updated"])
        self.assertEqual(self.metadata()["reminderStatus"], "scheduled")
        self.assertNotIn("reminderAttemptId", self.metadata())
        self.assertNotIn("reminderStatus", self.metadata(OTHER))

    def test_interrupted_ambiguous_and_confirmed_delivery_use_real_scoped_metadata(self):
        self.cards()
        plugin = Plur1busControlsPlugin({"agentId": "main"})
        event = SimpleNamespace(source=SimpleNamespace(platform="telegram", chat_id="42", thread_id=None,
                                                       account="bot", user_id="42", chat_type="private"))
        adapter = SimpleNamespace(send=AsyncMock())
        gateway = SimpleNamespace(_adapter_for_source=lambda _source: adapter)
        self.domain.critical_items = Mock(return_value=[])
        self.domain.mark_criticals_notified = Mock()
        self.domain.proactive_messages = Mock(return_value=[])
        self.domain.mark_proactive_sent = Mock()

        async def send():
            await plugin._deliver_proactive(event, gateway, self.runtime, ACTOR)

        for index, result in enumerate((asyncio.CancelledError(), {}, {"success": True, "receipt": False},
                                        {"success": True, "message_id": "123"})):
            with self.subTest(index=index):
                self.now.return_value = NOW
                self.domain.create_reminder(CARD, NOW + (index + 1) * MINUTE, **self.kw)
                self.now.return_value = NOW + (index + 1) * MINUTE
                adapter.send.reset_mock()
                adapter.send.side_effect = [result]
                if not index:
                    with self.assertRaises(asyncio.CancelledError):
                        asyncio.run(send())
                else:
                    asyncio.run(send())
                asyncio.run(send())
                self.assertEqual(adapter.send.await_count, 1)
                self.assertEqual(self.metadata()["reminderStatus"], "presented" if index == 3 else "delivery-unknown")

    def test_named_metadata_path_updates_only_current_card_and_refuses_inactive(self):
        self.cards()
        target = self.root / "lancedb" / "other"
        named = Plur1busDomain(self.root, "main", metadata_path=target)
        database = lancedb.connect(str(target))
        rows = self.domain._metadata_rows()
        for row in rows:
            if row["id"] == OTHER:
                row["metadataJson"] = json.dumps({**self.metadata(OTHER), "status": "archived"})
        database.create_table("metadata", data=rows)
        self.assertTrue(named.create_reminder(CARD, NOW + MINUTE, **self.kw)["created"])
        self.assertTrue(named.update_reminder(CARD, "cancel", **self.kw)["updated"])
        self.assertFalse(named.create_reminder(OTHER, NOW + MINUTE, **self.kw)["created"])
        self.assertNotIn("reminderStatus", self.metadata())
        self.assertEqual(named.due_reminders(now_ms=NOW + MINUTE, **self.kw), [])
        self.assertEqual(named._metadata_json(next(r for r in named._metadata_rows() if r["id"] == CARD))["reminderStatus"],
                         "cancelled")

    def test_retention_keeps_pending_and_terminal_rows_together_only_for_valid_ids(self):
        from plur1bus_hermes.neo_retention import _key, _selection

        identifier = str(uuid.uuid4())
        first = {"proposalId": identifier, "status": "pending-confirmation"}
        last = {**first, "status": "confirmed"}
        self.assertEqual(_key(first, 0), _key(last, 1))
        self.assertEqual(len(_selection([first, last], soft=1, hard=1, cutoff=0)), 2)
        for bad in ("", "invalid", None, False, [], {}):
            with self.subTest(value=bad):
                self.assertNotEqual(_key({"proposalId": bad}, 0), _key({"proposalId": bad}, 1))

    def test_explicit_iso_topic_before_time_and_incomplete_offsets(self):
        for text in (
            "Remind me to call Anna at 2027-04-01T10:00:00Z",
            "Erinnere mich an Anna am 2027-04-01T10:00:00Z",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.propose(text)[0]["dueAt"], ms("2027-04-01T10:00:00Z"))
        for text in (
            "Remind me at 2027-04-01T10:00:00+01:75 to eat",
            "Remind me in 10 min to take out bread; actually cancel",
            "Remind me in 10 minutes to check dessert, undo that",
            "Erinnere mich in 1 Stunde an den Ofen, doch wieder rückgängig machen",
            "Erinnere mich in 1 Stunde an den Ofen, streich das",
            "Erinnere mich in 1 Stunde an den Ofen und dann jede Stunde",
        ):
            with self.subTest(text=text):
                self.assertEqual(self.propose(text), [])

    def test_group_and_routed_unknown_actor_rejected_before_any_provider(self):
        self.domain.config["reminders"] = {"autoExtract": True}
        text = "Remind me at 2027-04-01T10:00:00Z to pay"
        self.domain.config["_hermesChatType"] = "group"
        discord = ScopeBinding("main", platform="discord", chat_id="98", user_id="42")
        self.assertEqual(self.propose(text, binding=discord), [])
        self.assertEqual(self.propose(text, binding=PRIVATE), [])
        self.domain.config.update(_hermesRoutedSession=True, _hermesChatType="")
        self.assertEqual(self.propose(text, binding=discord), [])
        self.assertEqual(self.propose(text), [])
        self.backend.available.assert_not_called()

    def test_profile_and_topic_isolate_proposals_and_delivery(self):
        self.cards()
        self.domain.config.update(_hermesProfile="alpha", _hermesThreadId="8", _hermesChatType="dm")
        proposal = self.propose("Remind me in 1 minute to pay", binding=PRIVATE)[0]
        identifier = proposal["proposalId"]
        self.domain.config["_hermesProfile"] = "bravo"
        self.assertFalse(self.domain.confirm_reminder_proposal(identifier, CARD, **self.kw)["created"])
        self.domain.config.update(_hermesProfile="alpha", _hermesThreadId="9")
        self.assertEqual(self.domain.pending_reminder_proposals(**self.kw), [])
        self.domain.config["_hermesThreadId"] = "8"
        self.assertTrue(self.domain.confirm_reminder_proposal(identifier, CARD, **self.kw)["created"])
        self.now.return_value = NOW + MINUTE
        self.domain.config["_hermesThreadId"] = "9"
        self.assertEqual(self.domain.due_reminders(**self.kw), [])
        self.assertFalse(self.domain.update_reminder(CARD, "cancel", **self.kw)["updated"])
        self.domain.config["_hermesThreadId"] = "8"
        self.assertEqual(len(self.domain.due_reminders(**self.kw)), 1)

    def test_controls_passes_actual_reminder_route_and_nonce_cannot_cross_topics(self):
        self.cards()
        plugin = Plur1busControlsPlugin({"agentId": "main", "hermesHome": str(self.root)})
        topic = RequestIdentity("telegram", "42", "42", "private", "main", True, account="bot", thread_id="7")
        with patch("plur1bus_controls.plugin.Plur1busRuntime") as build:
            plugin._runtime("main", topic)
            options = build.call_args.args[1]
            self.assertEqual(options["_hermesThreadId"], "7")
            self.assertEqual(options["_hermesChatType"], "private")
        proposal = self.insert_pending()
        action = f"reminders confirm {proposal} {CARD}"
        with patch.object(plugin, "_runtime", return_value=self.runtime), patch(
            "plur1bus_controls.plugin.current_identity", return_value=ACTOR
        ) as identity:
            first = json.loads(plugin.handle_command(action))
            identity.return_value = topic
            reply = json.loads(plugin.handle_command(action + " --confirm " + first["nonce"]))
            self.assertEqual(reply["status"], "confirmation_required")
        self.assertNotIn("remindAt", self.metadata())

    def test_release_only_matching_negative_before_retry_and_no_replay_of_the_old_attempt(self):
        self.cards()
        schedule = self.domain.create_reminder(CARD, NOW + MINUTE, **self.kw)
        self.now.return_value = NOW + MINUTE
        key = schedule["reminderKey"]
        first = self.domain.reserve_reminder_delivery(CARD, key, **self.kw)["attemptId"]
        self.assertEqual(self.domain.uncertain_reminders(**self.kw)[0]["id"], CARD)
        self.assertFalse(self.domain.release_reminder_delivery(CARD, key, "foreign", **self.kw)["updated"])
        plugin = Plur1busControlsPlugin()
        sent = [{"id": CARD, "attemptId": first, "reminderKey": key}]
        plugin._mark_undelivered(self.runtime, sent, [], "unknown")
        self.assertFalse(self.domain.due_reminders(**self.kw))
        plugin._mark_undelivered(self.runtime, sent, [], "not_sent")
        self.assertEqual(len(self.domain.due_reminders(**self.kw)), 1)
        second = self.domain.reserve_reminder_delivery(CARD, key, **self.kw)["attemptId"]
        self.assertNotEqual(second, first)
        self.assertFalse(self.domain.update_reminder(
            CARD, "present", expected_key=key, attempt_id=first, **self.kw
        )["updated"])
        self.assertTrue(self.domain.update_reminder(CARD, "present", expected_key=key, attempt_id=second, **self.kw)["updated"])

    def test_authoritative_inactive_card_or_changed_metadata_cannot_be_scheduled(self):
        self.cards()
        database = lancedb.connect(str(self.root / "lancedb" / "main"))
        database.create_table("memories", data=[{
            "id": CARD, "agentId": "main", "scopeKey": PRIVATE.scope_key, "status": "archived",
        }, {
            "id": OTHER, "agentId": "main", "scopeKey": PRIVATE.scope_key, "status": "active",
        }])
        self.assertFalse(self.domain.create_reminder(CARD, NOW + MINUTE, **self.kw)["created"])
        from plur1bus_hermes import reminder_store
        write = reminder_store.update_card

        def race(table, row, metadata):
            table.update(where=f"id = '{OTHER}'", values={"metadataJson": json.dumps({"status": "deleted"})})
            return write(table, row, metadata)

        with patch.object(reminder_store, "update_card", side_effect=race):
            self.assertFalse(self.domain.create_reminder(OTHER, NOW + MINUTE, **self.kw)["created"])
        self.assertEqual(self.metadata(OTHER)["status"], "deleted")

    def test_nonce_is_bound_to_the_exact_text_and_time_the_owner_reviewed(self):
        self.cards()
        proposal = self.insert_pending()
        action = f"reminders confirm {proposal} {CARD}"
        plugin = Plur1busControlsPlugin({"agentId": "main"})
        with patch.object(plugin, "_runtime", return_value=self.runtime), patch(
            "plur1bus_controls.plugin.current_identity", return_value=ACTOR
        ):
            first = json.loads(plugin.handle_command(action))
            self.assertEqual(first["proposal"]["text"], "Call Anna")
            ledger = self.domain.neo_dir / "pending-reminder-proposals.jsonl"
            original = json.loads(ledger.read_text())
            ledger.write_text(json.dumps({**original, "text": "Changed", "dueAt": NOW + 2 * MINUTE}) + "\n")
            stale = json.loads(plugin.handle_command(action + " --confirm " + first["nonce"]))
            self.assertEqual(stale["status"], "confirmation_required")
            self.assertEqual(stale["proposal"]["text"], "Changed")
            self.assertNotIn("remindAt", self.metadata())

    def test_unreadable_authoritative_table_and_expiring_card_fail_closed(self):
        self.cards()
        database = lancedb.connect(str(self.root / "lancedb" / "main"))
        database.create_table("memories", data=[{
            "id": CARD, "agentId": "main", "scopeKey": PRIVATE.scope_key,
            "status": "active", "expiresAt": NOW + 1000,
        }])
        owner = type(database)
        open_table = owner.open_table

        def denied(db, name, *args, **kwargs):
            if name == "memories":
                raise OSError("simulated permission failure")
            return open_table(db, name, *args, **kwargs)

        with patch.object(owner, "open_table", denied):
            with self.assertRaises(OSError):
                self.domain.create_reminder(CARD, NOW + MINUTE, **self.kw)
        self.assertNotIn("remindAt", self.metadata())
        self.now.return_value += 1000
        self.assertFalse(self.domain.create_reminder(CARD, NOW + MINUTE, **self.kw)["created"])
        self.assertNotIn("remindAt", self.metadata())

    def test_legacy_terminal_rows_cannot_be_split_from_pending_by_retention(self):
        self.cards()
        self.domain._neo_retention.hard = 2
        identifier = self.insert_pending()
        self.assertTrue(self.domain.confirm_reminder_proposal(identifier, CARD, **self.kw)["created"])
        self.assertFalse(self.domain.confirm_reminder_proposal(identifier, OTHER, **self.kw)["created"])
        self.assertEqual(self.domain.pending_reminder_proposals(**self.kw), [])

    def test_changes_after_nonce_validation_are_rechecked_under_writer_lock(self):
        self.cards()
        identifier = self.insert_pending()
        reviewed = self.domain.pending_reminder_proposals(**self.kw)[0]
        ledger = self.domain.neo_dir / "pending-reminder-proposals.jsonl"
        original = json.loads(ledger.read_text())
        ledger.write_text(json.dumps({**original, "text": "Late change"}) + "\n")
        self.assertFalse(self.domain.confirm_reminder_proposal(
            identifier, CARD, expected=reviewed, **self.kw
        )["created"])
        self.assertFalse(self.domain.cancel_reminder_proposal(identifier, expected=reviewed, **self.kw)["cancelled"])
        self.assertNotIn("remindAt", self.metadata())
