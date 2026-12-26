// Reminder findings N58-H beside the sentences in reminder-sentences.test.js: accepted offers, the model for unclear times,
// the question and its answer, and the switch.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";

import { buildReminderQuestionPayload, registerReminderQuestions } from "../adapter/openclaw/register-reminder-questions.js";
import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { captureTurnReminders } from "../engine/capture/reminder-capture.js";
import { createReminderDecider } from "../lib/reminder-decider.js";
import { offeredReminderText, planReminderExtraction } from "../lib/reminder-extraction.js";
import { readReminderAnswers } from "../lib/reminder-learning.js";
import { resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const timeZone = "Europe/Berlin";
const now = Date.parse("2026-12-23T20:00:00+01:00");
const at = (text) => Date.parse(`${text}:00+01:00`);
const cfg = { timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } };

/** A model that hears a request and answers the time questions with `time`. */
function model(time) {
  const stages = [];
  const fetchImpl = async (_url, init) => {
    const { questions } = JSON.parse(init.body);
    stages.push(questions.asks ? "screen" : "time");
    return Response.json({ answers: Object.fromEntries(Object.keys(questions).map((id) => {
      if (["asks", "plan", "time"].includes(id)) return [id, { type: "noul", noul: id === "plan" ? 0.1 : 0.9 }];
      const choice = time[id] ?? "none";
      return [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }];
    })) });
  };
  return { stages, fetchImpl };
}

async function capture(text, offer, time) {
  const saved = [];
  const asked = [];
  const sender = { timestamp: now, __openclaw: { senderIdentity: { senderKind: "human", id: "10" } } };
  const messages = [{ role: "assistant", content: [{ type: "text", text: offer }] }, { role: "user", content: text, ...sender }];
  await captureTurnReminders({
    messages, inboundIndex: 1, items: messages.flatMap((message) => captureMessageItems(message)), fetchImpl: model(time).fetchImpl,
    baseDbPath: makeTempDir("p1b-r58h-"), agentId: "fixture", sessionKey: "agent:fixture:chat:direct:10", cfg,
    save: async ({ text: stored, remindAt }) => { saved.push([stored, remindAt]); },
    ask: async ({ text: stored, remindAt, question }) => { asked.push([stored, remindAt, question.text]); },
    waitForTimeoutSettlement: async () => ({ status: "none" }), logger: { info() {}, warn() {} },
  });
  return { saved, asked };
}

test("N58-H-8: an accepted offer is stored with the sentence of the offer", async () => {
  const pizza = "Soll ich dich in 1 Stunde an die Pizza erinnern?";
  const bins = "Soll ich dich morgen um 9 Uhr an den Müll erinnern?";
  const tomorrow = { source: "offer", day: "tomorrow", hour: "09", minute: "00" };
  assert.deepEqual((await capture("Ja, gern.", pizza, { source: "offer_delay" })).saved, [[pizza, at("2026-12-23T21:00")]]);
  assert.deepEqual((await capture("Ja bitte", `Notiert. ${bins}`, tomorrow)).saved, [[`Notiert. ${bins}`, at("2026-12-24T09:00")]]);
  assert.deepEqual((await capture("Ja, erinnere mich daran", bins, tomorrow)).saved, [[bins, at("2026-12-24T09:00")]]);
  const oven = "Der Kuchen ist im Ofen. Soll ich dich in 10 Minuten daran erinnern?";
  assert.deepEqual((await capture("Ja, gern.", oven, { source: "offer_delay" })).saved, [[oven, at("2026-12-23T20:10")]]);
  // The user sets the time, the topic is still in the offer.
  assert.deepEqual((await capture("Ja, aber in 2 Stunden", pizza, { source: "message_delay" })).saved,
    [[`${pizza} Ja, aber in 2 Stunden`, at("2026-12-23T22:00")]]);
  // The offered time wins over a duration in the reply that is about something else.
  assert.deepEqual((await capture("Ja gern, bin in 10 Minuten da", bins, tomorrow)).saved, [[`${bins} Ja gern, bin in 10 Minuten da`, at("2026-12-24T09:00")]]);
  // Without a time the question quotes what it is about.
  const unclear = "Soll ich dich an die Pizza erinnern?";
  assert.deepEqual(await capture("Ja, gern.", unclear, {}), { saved: [], asked: [[`${unclear} Ja, gern.`, 0, `${unclear} Ja, gern.`]] });
});

test("N58-H-8: a request of its own keeps its own text", () => {
  const offer = "Soll ich dich in 1 Stunde an die Pizza erinnern?";
  assert.equal(offeredReminderText("Erinnere mich in 10 Minuten an den Tee", offer, false), null);
  assert.equal(offeredReminderText("Den Schlauch morgen prüfen.", "Ich habe eine Erinnerung an den Müll gesetzt.", false), null);
  assert.equal(offeredReminderText("Ja, gern.", "", false), null);
});

test("N58-H-3: the model settles an unclear time, and a bare clock never means today when the message counts in days", async () => {
  const decide = async (text, time) => {
    const { stages, fetchImpl } = model(time);
    const { verdict, dueAt } = await createReminderDecider(cfg, { fetchImpl })({ text, timestamp: at("2026-12-23T06:00") });
    return [verdict, dueAt, stages.length];
  };
  const evening = { source: "message", hour: "19", minute: "30" };
  assert.deepEqual(await decide("Erinnere mich in 2 Tagen um halb acht abends an den Zug", { ...evening, day: "day_after" }), ["reminder", at("2026-12-25T19:30"), 2]);
  assert.deepEqual(await decide("Erinnere mich in 3 Tagen um halb acht abends an den Zug", evening), ["unsure", null, 2]);
  assert.deepEqual(await decide("Ich bin in 10 Minuten da. Erinnere mich um halb acht abends an den Zug", evening), ["reminder", at("2026-12-23T19:30"), 2]);
  for (const text of ["Der Termin ist in 2 Tagen. Erinnere mich eine halbe Stunde vorher.", "Bitte erinnere mich nicht in 10 Minuten an den Kuchen"]) {
    assert.deepEqual(await decide(text, { source: "message_delay" }), ["unsure", null, 2], text);
  }
});

test("a question without a time asks for one, and No to it is not learned as a declined reminder", async () => {
  const row = (remindAt) => ({ id: randomUUID(), storedBy: "main", text: "Die Pizza", remindAt, sessionKey: "agent:main:telegram:fixture-bot:direct:42",
    memoryKind: "reminder", reminderStatus: "pending_confirmation", status: "active", createdAt: now, ownerUserId: "owner", origin: "dm",
    workspaceKey: "fixture", reminderKey: `ask:request:${randomUUID().replaceAll("-", "").repeat(2)}` });
  assert.match(buildReminderQuestionPayload(row(0), { lang: "de", timeZone }).text, /\nMir fehlt eine eindeutige Zeit\./);
  assert.match(buildReminderQuestionPayload(row(0), { lang: "en", timeZone }).text, /\nI need a clear time\./);
  assert.match(buildReminderQuestionPayload(row(now), { lang: "de", timeZone }).text, /20:00$/);

  const baseDbPath = makeTempDir("p1b-r58h-ask-");
  let current;
  let handler;
  const db = { init: async () => true, table: {
    query: () => ({ where: () => ({ toArray: async () => [current] }) }),
    update: async () => ({ rowsUpdated: 1 }),
  } };
  registerReminderQuestions({
    api: { config: { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "fixture-bot" } }] },
      registerInteractiveHandler: (registration) => { handler = registration.handler; } },
    host: { logger: { warn: assert.fail } }, cfg: { timezone: timeZone }, pool: { withWriteDb: (_agent, run) => run(db) }, baseDbPath,
    reminderDelivery: { questionTarget: () => ({ to: "42", accountId: "fixture-bot" }), onSaved() {} }, clock: () => now,
  });
  const answers = async (remindAt) => {
    current = row(remindAt);
    const { callback_data: data } = buildReminderQuestionPayload(current, { lang: "de", timeZone }).channelData.telegram.buttons[0].at(-1);
    await handler({ isGroup: false, senderId: "42", accountId: "fixture-bot", conversationId: "42", auth: { isAuthorizedSender: true },
      callback: { payload: data.slice("plurq:".length), chatId: "42" }, respond: { editMessage: async () => {} } });
    return (await readReminderAnswers(baseDbPath, "main", "owner", now)).map(({ answer }) => answer);
  };
  assert.deepEqual(await answers(0), []);
  assert.deepEqual(await answers(now + 60_000), ["no"]);
});

test("N58-H-9: the configuration accepts reminders.autoExtract and leaves it on by default", () => {
  assert.equal(resolveEffectiveConfig({ reminders: { autoExtract: false } }).reminders.autoExtract, false);
  assert.equal(resolveEffectiveConfig({ reminders: {} }).reminders.autoExtract, true);
});

test("the envelope of the host is no second time, in the parser and with a model", async () => {
  const request = "Erinnere mich in 10 Minuten an den Kuchen";
  for (const text of [
    `[Wed 2026-12-23 20:00 GMT+1] ${request}`,
    `[Audio transcript (machine-generated, untrusted)]: "Ada Lovelace: ${request}"`,
  ]) {
    const { skip, parsed, reminderText } = planReminderExtraction({ role: "user", text }, { now, timeZone });
    assert.deepEqual([skip, parsed?.remindAt, reminderText], [false, at("2026-12-23T20:10"), request], text);
    assert.deepEqual((await capture(text, "Hallo!", { source: "none" })).saved, [[request, at("2026-12-23T20:10")]], text);
  }
  const link = `${request}: https://example.test/rezept/2026`;
  assert.equal(planReminderExtraction({ role: "user", text: link }, { now, timeZone }).parsed.remindAt, at("2026-12-23T20:10"));
});
