// Reminder findings N56-H-4 and N56-H-5: abbreviations, topics, added durations, clock times and contradicting times.
import assert from "node:assert/strict";
import test from "node:test";

import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { captureTurnReminders } from "../engine/capture/reminder-capture.js";
import { createReminderDecider } from "../lib/reminder-decider.js";
import { planReminderExtraction, reminderTextWithTopic } from "../lib/reminder-extraction.js";
import { parseReminderIntent } from "../lib/reminder-parser.js";
import { sentencesOf } from "../lib/reminder-relative.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const timeZone = "Europe/Berlin";
const now = Date.parse("2026-12-23T10:00:00+01:00");
const at = (text) => Date.parse(text);
const parse = (text) => parseReminderIntent(text, { now, timeZone });
const plan = (text) => planReminderExtraction({ role: "user", text }, { now, timeZone });

test("N56-H-4: a full stop behind an abbreviation does not cut the topic off", () => {
  for (const [text, evidence] of [
    ["Erinnere mich in 10 Min. an den Kuchen.", "in 10 min"],
    ["Erinnere mich in 2 Std. an den Anruf bei Dr. Weber.", "in 2 std"],
    ["Remind me in 10 min. to call the garage.", "in 10 min"],
    ["Erinnere mich in 1 Std. 30 Min. an den Ofen.", "in 1 std. 30 min"],
  ]) {
    assert.equal(parse(text).evidence, evidence);
    assert.equal(sentencesOf(text).length, 1, text);
    assert.equal(reminderTextWithTopic(`${"Heute war viel los. ".repeat(20)}\n${text}`, evidence).text, `Heute war viel los. ${text}`);
    assert.equal(plan(text).reminderText, text);
  }
});

test("N56-H-4: real sentence ends still separate", () => {
  for (const [text, expected] of [
    ["Den Kuchen in 10 Min. rausholen. Danach gehe ich einkaufen.", "Den Kuchen in 10 Min. rausholen."],
    ["Den Kuchen in 10 Min. Danach gehe ich einkaufen.", "Den Kuchen in 10 Min."],
    ["Ich gehe los. Erinnere mich in 5 Minuten an den Müll! Bis später.", "Erinnere mich in 5 Minuten an den Müll!"],
  ]) assert.ok(sentencesOf(text).map(({ from, to }) => text.slice(from, to).trim()).includes(expected), text);
});

test("N56-H-4: the request alone is enough, a duration alone is not, and the topic of the next sentence is kept", () => {
  for (const text of ["Erinnere mich in 10 Minuten.", "Kannst du mich in 10 Minuten bitte erinnern?", "Please remind me in 10 minutes"]) {
    assert.equal(plan(text).skip, false, `${text}: still an explicit request`);
  }
  assert.equal(plan("in 10 Minuten").skip, true);
  assert.equal(plan("Erinnere mich in 10 Minuten. Der Kuchen muss raus.").reminderText, "Erinnere mich in 10 Minuten. Der Kuchen muss raus.");
  assert.equal(plan("Erinnere mich in 10 Min. Danach gehe ich einkaufen.").reminderText, "Erinnere mich in 10 Min. Danach gehe ich einkaufen.");
});

const answersTo = (questions, time) => Object.fromEntries(Object.keys(questions).map((id) => {
  if (["asks", "plan", "time"].includes(id)) return [id, { type: "noul", noul: id === "plan" ? 0.1 : 0.9 }];
  const choice = { source: "message", day: "tomorrow", hour: "09", minute: "00", ...time }[id] ?? "none";
  return [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }];
}));

test("N56-H-5: the decider asks its time questions when two times contradict, and only then", async () => {
  const decide = async (text, time = {}) => {
    const stages = [];
    const decider = createReminderDecider({ timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } }, {
      fetchImpl: async (_url, init) => {
        const { questions } = JSON.parse(init.body);
        stages.push(questions.asks ? "screen" : "time");
        return Response.json({ answers: answersTo(questions, time) });
      },
    });
    const { verdict, dueAt } = await decider({ text, timestamp: now });
    return { verdict, dueAt, stages };
  };
  assert.deepEqual(await decide("Erinnere mich morgen um 9 Uhr, die Bahn fährt in 2 Tagen"),
    { verdict: "reminder", dueAt: at("2026-12-24T09:00:00+01:00"), stages: ["screen", "time"] });
  // A duration the parser cannot vouch for does not become a time because the model points at it.
  assert.deepEqual(await decide("Erinnere mich in 2 Tagen an das Treffen um 15 Uhr", { source: "message_delay" }),
    { verdict: "unsure", dueAt: null, stages: ["screen", "time"] });
  assert.deepEqual(await decide("Erinnere mich in 2 Tagen um 15 Uhr an den Arzt"),
    { verdict: "reminder", dueAt: at("2026-12-25T15:00:00+01:00"), stages: ["screen"] });
  assert.deepEqual(await decide("Erinnere mich in 1 Stunde 30 Minuten an den Ofen"),
    { verdict: "reminder", dueAt: now + 90 * 60_000, stages: ["screen"] });
});

async function capture(text, { ask, enabled = true } = {}) {
  const saved = [];
  const messages = [{ role: "user", content: text, timestamp: now, __openclaw: { senderIdentity: { senderKind: "human", id: "10" } } }];
  await captureTurnReminders({
    messages, inboundIndex: 0, items: messages.flatMap((message) => captureMessageItems(message)),
    baseDbPath: makeTempDir("p1b-r56h-"), agentId: "fixture", sessionKey: "agent:fixture:chat:direct:10",
    cfg: { timezone: timeZone, reminders: { decider: "parser", ask: { enabled } } },
    save: async (reminder) => { saved.push(reminder); }, ask,
    waitForTimeoutSettlement: async () => ({ status: "none" }), logger: { info() {}, warn() {} },
  });
  return saved;
}

test("N56-H-5: without a model the capture asks, and plans nothing where it cannot ask", async () => {
  const text = "Erinnere mich in 2 Tagen an das Treffen um 15 Uhr";
  const asked = [];
  assert.deepEqual(await capture(text, { ask: async (question) => { asked.push(question); } }), [], "no reminder beside the question");
  assert.equal(asked.length, 1);
  assert.deepEqual({ text: asked[0].text, remindAt: asked[0].remindAt, status: asked[0].initialStatus, kind: asked[0].question.kind },
    { text, remindAt: 0, status: "pending_confirmation", kind: "request" }, "no doubtful time is on offer");
  assert.deepEqual(await capture(text, { ask: async () => false }), [], "the channel cannot ask");
  assert.deepEqual(await capture(text), [], "no way to ask");
  assert.deepEqual(await capture(text, { enabled: false, ask: async () => assert.fail("questions are switched off") }), []);
  assert.deepEqual(await capture(text, { ask: async () => { throw new Error("x"); } }), [], "the question may be saved already");
  assert.deepEqual(await capture("Erinnere mich in 2 Tagen um 15 Uhr an den Arzt", { ask: async () => assert.fail("nothing to ask") }),
    [{ text: "Erinnere mich in 2 Tagen um 15 Uhr an den Arzt", remindAt: at("2026-12-25T15:00:00+01:00"), initialStatus: "scheduled" }]);
});
