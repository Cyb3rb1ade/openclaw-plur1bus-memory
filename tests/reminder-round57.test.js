// Reminder findings N57-H-1 to N57-H-6: what the model settles, when to ask, and what the question offers. The sentences are in reminder-sentences.test.js.
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import { registerReminderDelivery } from "../adapter/openclaw/register-reminder-delivery.js";
import { registerReminderQuestions } from "../adapter/openclaw/register-reminder-questions.js";
import { captureMessageItems } from "../engine/capture/capture-turn.js";
import { captureTurnReminders } from "../engine/capture/reminder-capture.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { createReminderDecider } from "../lib/reminder-decider.js";
import { listDueReminders, saveReminder } from "../lib/reminder-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const timeZone = "Europe/Berlin";
const now = Date.parse("2026-12-23T20:00:00+01:00");
const at = (text) => Date.parse(`${text}:00+01:00`);
/** A model that hears a request; `time` answers the time questions. */
function model(time = {}) {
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
const withModel = { timezone: timeZone, reminders: { jev: { apiKey: "fixture-key" } } };

test("with a model: it settles a foreign time, never by the foreign duration, and open times go to the user", async () => {
  const decide = async (text, time, extra = {}) => {
    const { stages, fetchImpl } = model(time);
    return { ...await createReminderDecider(withModel, { fetchImpl })({ text, timestamp: now, ...extra }), stages: stages.length };
  };
  const foreign = "Die Bahn fährt in 2 Tagen. Erinnere mich morgen um 9 Uhr an die Fahrkarte.";
  assert.deepEqual(await decide(foreign, { source: "message", day: "tomorrow", hour: "09", minute: "00" }),
    { verdict: "reminder", dueAt: at("2026-12-24T09:00"), stages: 2 });
  const delay = await decide(foreign, { source: "message_delay" });
  assert.deepEqual([delay.verdict, delay.dueAt, delay.questionKind], ["unsure", null, "request"]);
  for (const text of ["Erinnere mich in 1 Stunde an die Pizza und in 2 Stunden an den Kuchen", "Erinnere mich in 2 Tagen um acht an den Arzt"]) {
    const { verdict, dueAt, stages } = await decide(text, { source: "message_delay" });
    assert.deepEqual([verdict, dueAt, stages], ["unsure", null, 2], text);
  }
  assert.deepEqual(await decide("Erinnere mich in 2 Tagen um 10 Uhr nachts an den Zug", { source: "message", day: "day_after", hour: "22", minute: "00" }),
    { verdict: "reminder", dueAt: at("2026-12-25T22:00"), stages: 2 });
  // An offer that names two delays is not settled by a plain yes either.
  const offer = await decide("Ja, gern.", { source: "offer_delay" }, { previousAssistant: "Soll ich dich in 1 Stunde an die Pizza und in 2 Stunden an den Kuchen erinnern?" });
  assert.deepEqual([offer.verdict, offer.dueAt], ["unsure", null]);
});

async function capture(text, { ask, cfg = { timezone: timeZone, reminders: { decider: "parser" } }, fetchImpl, save } = {}) {
  const saved = [];
  const messages = [{ role: "user", content: text, timestamp: now, __openclaw: { senderIdentity: { senderKind: "human", id: "10" } } }];
  await captureTurnReminders({
    messages, inboundIndex: 0, items: messages.flatMap((message) => captureMessageItems(message)),
    baseDbPath: makeTempDir("p1b-r57h-"), agentId: "fixture", sessionKey: "agent:fixture:chat:direct:10", cfg, fetchImpl,
    save: save ?? (async (reminder) => { saved.push(reminder); }), ask,
    waitForTimeoutSettlement: async () => ({ status: "none" }), logger: { info() {}, warn() {} },
  });
  return saved.map(({ text: stored, remindAt }) => [stored, remindAt]);
}

test("N57-H-6: a time that is not understood is neither offered nor planned", async () => {
  const open = "Erinnere mich in 1 Stunde an die Pizza und in 2 Stunden an den Kuchen";
  const foreign = "Ich bin in 10 Minuten zu Hause. Erinnere mich bitte um 22 Uhr an die Wäsche.";
  for (const [name, options] of [["parser", () => ({})], ["model", () => ({ cfg: withModel, fetchImpl: model({ source: "message_delay" }).fetchImpl })]]) {
    const asked = [];
    const ask = async ({ text, remindAt, question }) => { asked.push([text, remindAt, question.kind]); };
    assert.deepEqual(await capture(open, { ...options(), ask }), [], name);
    assert.deepEqual(await capture(foreign, { ...options(), ask }), [], name);
    assert.deepEqual(asked, [[open, 0, "request"], [foreign, 0, "request"]], name);
    assert.deepEqual(await capture(open, { ...options(), ask: async () => false }), [], name);
    assert.deepEqual(await capture(open, options()), [], name);
    assert.deepEqual(await capture(foreign, options()), [], name);
  }
});

test("N57-H-6: a question with a time is delivered only after Yes, also over a restart and past its time", async (t) => {
  const dir = makeTempDir("p1b-r57h-db-");
  const db = new MemoryDB(join(dir, "db"), 2);
  t.after(() => db.shutdown());
  const sessionKey = "agent:main:telegram:fixture-bot:direct:42";
  const scope = { agentId: "main", workspaceKey: join(dir, "workspace"), sessionKey, origin: "dm",
    ownerUserId: channelIdentityUserPrincipal("telegram", "42", "fixture-bot") };
  const cfg = { timezone: timeZone, language: "de", reminders: { decider: "parser", deliveryMaxLateMinutes: 0 } };
  let clock = Date.now();
  let timers = [];
  const sent = [];
  const pool = { withWriteDb: (_agent, run) => run(db), withAuthoritativeReadDb: (_agent, run) => run(db) };

  /** One run of the gateway; a second call is the restart. */
  function gateway() {
    let handler;
    timers = [];
    const hooks = {};
    const api = {
      config: { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "fixture-bot" } }] },
      on: (name, run) => { hooks[name] = run; },
      registerInteractiveHandler: (registration) => { handler = registration.handler; },
      runtime: { channel: { outbound: { loadAdapter: async () => ({ sendPayload: async (message) => { sent.push(message); } }) } } },
    };
    const common = { api, host: { logger: { warn: assert.fail } }, cfg, pool, baseDbPath: dir, clock: () => clock };
    const reminderDelivery = registerReminderDelivery({ ...common, clear() {},
      schedule: (run) => { timers.push(run); return { unref() {} }; } });
    const ask = registerReminderQuestions({ ...common, reminderDelivery });
    hooks.gateway_start();
    return { ask, stop: reminderDelivery.stop, tap: (data) => handler({
      isGroup: false, senderId: "42", accountId: "fixture-bot", conversationId: "42", auth: { isAuthorizedSender: true },
      callback: { payload: data.slice("plurq:".length), chatId: "42" }, respond: { editMessage: async () => {} },
    }) };
  }
  const settle = async () => { for (const run of timers.splice(0)) await run(); };
  // As the capture asks when the model has a time but is not sure about the request.
  const question = async (ask, text, key) => {
    const row = { ...scope, text, remindAt: clock + 3_600_000, initialStatus: "pending_confirmation", storedBy: "main",
      question: { key: key.repeat(64), kind: "request", text } };
    const send = await ask({ row, db, save: () => saveReminder(db, { ...row, embeddings: { embedQuery: async () => [1, 0] } }) });
    await send();
  };
  await db.init();

  let run = gateway();
  await question(run.ask, "Die Pizza rausholen", "a");
  await question(run.ask, "Den Kuchen rausholen", "b");
  assert.equal(sent.length, 2);
  const buttons = sent.map(({ payload }) => payload.channelData.telegram.buttons[0]);
  assert.deepEqual(buttons.map((row) => row.map(({ text }) => text)), [["Ja", "Nein"], ["Ja", "Nein"]]);
  assert.match(sent[0].payload.text, /\n.*\d\d:\d\d$/, "the question names the time");
  await settle();
  await run.stop();

  run = gateway();
  // The query of the cron job and of the prompt.
  const due = async () => (await listDueReminders(db, "main", scope.workspaceKey, clock + 3 * 3_600_000)).length;
  assert.equal(await due(), 0, "no answer yet");
  await run.tap(buttons[0][0].callback_data);
  assert.equal(await due(), 1);
  clock += 2 * 3_600_000;
  await settle();
  assert.deepEqual(sent.slice(2).map(({ text }) => text),
    ["⏰ Erinnerung: Die Pizza rausholen"], "the unanswered one stays silent");
  // Its time has passed: Yes closes it instead of delivering late.
  await run.tap(buttons[1][0].callback_data);
  await settle();
  assert.equal(sent.length, 3);
  const rows = await db.table.query().toArray();
  assert.deepEqual(rows.map(({ reminderStatus }) => reminderStatus).sort(), ["cancelled", "dispatched"]);
  await run.stop();
});
