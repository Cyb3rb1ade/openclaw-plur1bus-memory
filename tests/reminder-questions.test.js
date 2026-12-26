import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import * as decider from "../lib/reminder-decider.js";
import { refusedSends, unclearSends } from "./helpers/telegram-send-errors.js";

test("unsure decisions distinguish missing time, an ambiguous request and an own plan", async () => {
  for (const [asks, plan, day, expected, hasTime] of [
    [0.8, 0.1, "past", "request", false],
    [0.5, 0.1, "tomorrow", "request", true],
    [0.5, 0.1, "past", "request", false],
    [0.1, 0.8, "tomorrow", "plan", true],
  ]) {
    const decide = decider.createReminderDecider({ timezone: "Europe/Berlin", reminders: { jev: { apiKey: "fixture" } } }, {
      fetchImpl: async (_url, init) => {
        const { questions } = JSON.parse(init.body);
        const choices = { source: "message", day, week: "none", hour: "12", minute: "00", period: "none" };
        const answers = questions.asks
          ? Object.fromEntries(Object.entries({ asks, plan, time: 0.9 }).map(([id, noul]) => [id, { type: "noul", noul }]))
          : Object.fromEntries(Object.entries(choices).map(([id, choice]) => [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }]));
        return Response.json({ answers });
      },
    });
    const result = await decide({ text: "Morgen den Fahrradreifen prüfen.", timestamp: Date.parse("2026-03-28T15:00:00Z") });
    assert.equal(result.verdict, "unsure");
    assert.equal(result.questionKind, expected);
    assert.deepEqual(result.screen, { asks, plan, time: 0.9 });
    assert.equal(result.dueAt !== null, hasTime);
  }
});

test("tomorrow at nine follows the plugin time zone across both DST changes", () => {
  for (const [zone, click, expected] of [
    ["Europe/Berlin", "2026-03-28T22:30:00Z", "2026-03-29T07:00:00Z"],
    ["Europe/Berlin", "2026-10-24T21:30:00Z", "2026-10-25T08:00:00Z"],
    ["America/New_York", "2026-03-29T01:00:00Z", "2026-03-29T13:00:00Z"],
  ]) assert.equal(decider.tomorrowReminderAt(Date.parse(click), zone), Date.parse(expected));
});

test("callback round trip retains a UUID and fits Telegram for every agent ID length", async () => {
  const { buildReminderQuestionPayload, parseReminderButtonPayload } = await import("../adapter/openclaw/register-reminder-questions.js");
  const id = randomUUID();
  for (const agentId of ["a", "a".repeat(32), "a".repeat(64)]) {
    const row = { id, storedBy: agentId, text: "Check the tire", reminderQuestionText: "a".repeat(300), remindAt: 0 };
    const payload = buildReminderQuestionPayload(row, { lang: "de", timeZone: "Europe/Berlin" });
    assert.equal(payload.text.split("\n")[1], `„${"a".repeat(199)}…“`);
    const buttons = payload.channelData.telegram.buttons[0];
    assert.deepEqual(buttons.map(b => b.text), ["In 1 Std.", "Morgen 9:00", "Nein"]);
    for (const [index, action] of ["hour", "tomorrow", "no"].entries()) {
      const data = buttons[index].callback_data;
      assert.ok(Buffer.byteLength(data) <= 64);
      assert.ok(data.startsWith("plurq:"));
      assert.deepEqual(parseReminderButtonPayload(data.slice(6), [agentId]), { action, agentId, id });
    }
  }
});

test("the private answer book ranks same-owner examples and mutes only consecutive plan rejections", async (t) => {
  const { pruneReminderAnswers, readReminderAnswers, recordReminderAnswer, selectReminderExamples, suppressReminderPlans } = await import("../lib/reminder-learning.js");
  const dir = await mkdtemp(join(import.meta.dirname, ".r4-answer-book-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.parse("2026-03-28T15:00:00Z");
  const day = 86_400_000;
  const entry = (key, ownerUserId, text, at, kind = "plan", answer = "no") => ({
    key: key.toString(16).padStart(64, "0"), ownerUserId, text, at, kind, answer,
  });
  const put = (value, clock = now) => recordReminderAnswer(dir, "main", value, clock);
  await put(entry(1, "one", "Oldest bicycle tire", now - 181 * day), now - 181 * day);
  await put(entry(2, "one", "Bicycle tire", now - 40));
  await put(entry(3, "one", "Bicycle lamp", now - 30));
  await put(entry(4, "one", "Bicycle tire pressure", now - 20));
  await put(entry(5, "one", "Paint wall", now - 10, "request", "yes"));
  await put(entry(6, "two", "Bicycle tire", now - 1, "plan", "yes"));
  const file = join(dir, "_reminder-decisions", "main.answers.json");
  if (process.platform !== "win32") assert.equal((await stat(file)).mode & 0o777, 0o600);
  const own = await readReminderAnswers(dir, "main", "one", now);
  assert.equal(own.length, 4);
  assert.equal((await readReminderAnswers(dir, "main", "two", now)).length, 1);
  assert.deepEqual(selectReminderExamples(own, "BICYCLE tire", 3), [
    { text: "Bicycle tire pressure", decision: "no reminder" },
    { text: "Bicycle tire", decision: "no reminder" },
    { text: "Bicycle lamp", decision: "no reminder" },
  ]);
  assert.equal(suppressReminderPlans(own, 3), true);
  assert.equal(suppressReminderPlans(own, 0), false);
  await put(entry(7, "one", "Blue bicycle " + "x".repeat(400), now, "plan", "yes"));
  const next = await readReminderAnswers(dir, "main", "one", now);
  assert.equal(next[0].text.length, 300);
  assert.equal(suppressReminderPlans(next, 3), false);
  await Promise.all(Array.from({ length: 205 }, (_, i) => put(entry(i + 100, "one", "Spare tire", now + i))));
  assert.equal((await readReminderAnswers(dir, "main", "one", now + 205)).length, 200);
  assert.equal((await readReminderAnswers(dir, "main", "one", now + 181 * day)).length, 0);
  await pruneReminderAnswers(dir, "main", now + 181 * day);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { entries: [] });
});

const start = Date.parse("2026-03-28T22:30:00Z");
const session = "agent:main:telegram:fixture-bot:direct:42";

async function telegramFixture(t, settings = {}, extraConfig = {}) {
  const { buildReminderQuestionPayload, registerReminderQuestions } = await import("../adapter/openclaw/register-reminder-questions.js");
  const { reminderTelegramTarget } = await import("../adapter/openclaw/register-reminder-delivery.js");
  const { channelIdentityUserPrincipal } = await import("../lib/memory-request-context.js");
  const { readReminderAnswers } = await import("../lib/reminder-learning.js");
  const dir = await mkdtemp(join(import.meta.dirname, ".r4-telegram-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ownerUserId = channelIdentityUserPrincipal("telegram", "42", "fixture-bot");
  const rows = new Map();
  const sent = [];
  const updates = [];
  const notified = [];
  const warnings = [];
  const config = { bindings: [{ agentId: "main", match: { channel: "telegram", accountId: "fixture-bot" } }], ...extraConfig };
  let now = start;
  let handler, legacyHandler;
  let failure = null;
  let adapterFails = false;
  let sendReceipt;
  let reads = 0;
  let workspacesAllowed = true;
  const db = {
    init: async () => true,
    table: {
      countRows: async (where) => {
        assert.match(where, /storedBy = 'main'.*starts_with\(reminderKey, 'ask:'\)/);
        const key = /sessionKey = '([^']+)'/.exec(where)[1];
        const cutoff = Number(/createdAt > (\d+)/.exec(where)[1]);
        const upper = Number(/createdAt <= (\d+)/.exec(where)[1]);
        return [...rows.values()].filter(row => row.sessionKey === key && row.createdAt > cutoff
          && row.createdAt <= upper && row.reminderKey.startsWith("ask:")).length;
      },
      query: () => ({ where: (where) => ({
        toArray: async () => {
          reads++;
          const row = rows.get(/id IN \('([^']+)'\)/.exec(where)[1]);
          return row ? [{ ...row }] : [];
        },
      }) }),
      update: async ({ where, values }) => {
        assert.match(where, /reminderStatus = 'pending_confirmation'/);
        const id = /id = '([^']+)'/.exec(where)[1];
        const cutoff = /createdAt > (\d+)/.exec(where)?.[1];
        const row = rows.get(id);
        if (!row || row.reminderStatus !== "pending_confirmation" || (cutoff && row.createdAt <= Number(cutoff))) return { rowsUpdated: 0 };
        updates.push({ id, values });
        Object.assign(row, values);
        return { rowsUpdated: 1 };
      },
    },
  };
  const ctx = {
    api: {
      config,
      registerInteractiveHandler: registration => {
        assert.equal(registration.channel, "telegram");
        assert.equal(registration.namespace, "plurq");
        handler = registration.handler;
      },
      runtime: { channel: { outbound: { loadAdapter: async channel => {
        assert.equal(channel, "telegram");
        if (adapterFails) throw new Error("fictional adapter error");
        return { sendPayload: async args => {
          assert.ok([...rows.values()].some(row => row.reminderStatus === "pending_confirmation"));
          sent.push(args);
          if (failure) throw failure;
          return sendReceipt;
        } };
      } } } },
    },
    host: { logger: { warn: line => warnings.push(line) } },
    cfg: { timezone: "Europe/Berlin", language: "de", reminders: settings },
    pool: { withWriteDb: (agentId, fn) => { assert.equal(agentId, "main"); return fn(db); } },
    baseDbPath: dir,
    reminderDelivery: {
      questionTarget: (agentId, row) => workspacesAllowed ? reminderTelegramTarget(row, agentId, config) : null,
      onSaved: (agentId, row) => notified.push({ agentId, row }),
    },
    clock: () => now,
  };
  const ask = registerReminderQuestions({ ...ctx, onLegacyHandler(fn) { legacyHandler = fn; } });
  function seed(fields = {}) {
    const id = randomUUID();
    return {
      id, text: "Fahrradreifen prüfen", reminderQuestionText: "Morgen den Fahrradreifen prüfen.",
      storedBy: "main", ownerUserId, sessionKey: session, origin: "dm", workspaceKey: "fixture-workspace",
      createdAt: now, remindAt: now + 60_000, reminderStatus: "pending_confirmation", status: "active", memoryKind: "reminder",
      reminderKey: `ask:plan:${id.replaceAll("-", "").repeat(2)}`, ...fields,
    };
  }
  async function capture(row) {
    const send = await ask?.({ row, db, save: async () => { rows.set(row.id, row); return row; } });
    await send?.();
    return row;
  }
  async function tap(row, action, changes = {}, dispatch = handler) {
    const code = { yes: "y", no: "n", hour: "h", tomorrow: "t" }[action];
    const payload = buildReminderQuestionPayload(row, { lang: "de", timeZone: ctx.cfg.timezone });
    const data = payload.channelData.telegram.buttons[0].find(button => button.callback_data.startsWith(`plurq:${code}:`)).callback_data;
    const edits = [];
    const result = await dispatch({
      isGroup: false, senderId: "42", accountId: "fixture-bot", conversationId: "42",
      auth: { isAuthorizedSender: true },
      callback: { payload: data.slice(6), chatId: "42" },
      respond: { editMessage: async message => edits.push(message) },
      ...changes,
    });
    return { result, edits };
  }
  return {
    seed, capture, tap, sent, rows, updates, notified, warnings,
    tapLegacy: (row, action, changes) => tap(row, action, changes, legacyHandler),
    reads: () => reads,
    clockTo: at => { now = at; },
    rejectSends: (error = new Error("fictional send error")) => { failure = error; },
    failAdapter: () => { adapterFails = true; },
    setSendReceipt: receipt => { sendReceipt = receipt; },
    denyWorkspace: () => { workspacesAllowed = false; },
    answers: (owner = ownerUserId) => readReminderAnswers(dir, "main", owner, now),
  };
}

test("question authorization matches sender, private conversation, bound bot, workspace and row", async t => {
  const f = await telegramFixture(t);
  const own = await f.capture(f.seed());
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].payload.channelData.telegram.buttons[0].map(b => b.text), ["Ja", "Nein"]);
  assert.match(f.sent[0].text, /^⏰ Soll ich dich daran erinnern\?\n„Morgen den Fahrradreifen prüfen\.“\nSamstag/);
  assert.deepEqual([f.sent[0].accountId, f.sent[0].to], ["fixture-bot", "42"]);

  for (const changes of [
    { isGroup: true }, { senderId: "43" }, { conversationId: "43" },
    { accountId: "fixture-elsewhere" }, { accountId: undefined }, { auth: { isAuthorizedSender: false } },
  ]) assert.deepEqual(await f.tap(own, "yes", changes), { result: { handled: true }, edits: [] });
  assert.equal(f.reads(), 0);

  const other = f.seed({ sessionKey: session.replace(/42$/, "43"), ownerUserId: "" });
  const otherOwner = f.seed({ ownerUserId: "fixture-other-owner" });
  for (const row of [other, otherOwner]) {
    f.rows.set(row.id, row);
    assert.deepEqual((await f.tap(row, "yes")).edits, []);
  }
  assert.equal(f.updates.length, 0);
  assert.equal((await f.answers()).length, 0);

  f.denyWorkspace();
  assert.deepEqual((await f.tap(own, "yes")).edits, []);
  await f.capture(f.seed());
  assert.equal(f.sent.length, 1);
});

test("pre-upgrade reminder buttons keep the same authorization and single-use check", async t => {
  const f = await telegramFixture(t);
  const row = await f.capture(f.seed());
  assert.deepEqual((await f.tapLegacy(row, "yes", { senderId: "43" })).edits, []);
  assert.equal(f.reads(), 0);
  assert.equal((await f.tapLegacy(row, "yes")).result.handled, true);
  assert.equal(row.reminderStatus, "scheduled");
  await f.tap(row, "no");
  assert.equal(row.reminderStatus, "scheduled");
  assert.equal(f.updates.length, 1);
  assert.equal(f.notified.length, 1);
});

test("one conditional click schedules, edits and records exactly one genuine answer", async t => {
  const f = await telegramFixture(t);
  const row = await f.capture(f.seed({ remindAt: BigInt(start + 60_000) }));
  const taps = await Promise.all([f.tap(row, "yes"), f.tap(row, "yes")]);
  assert.equal(f.updates.length, 1);
  assert.equal(row.reminderStatus, "scheduled");
  assert.equal(row.reminderQuestionText, "");
  assert.equal(row.remindAt, start + 60_000);
  assert.equal(f.notified.length, 1);
  const edits = taps.flatMap(tap => tap.edits);
  assert.equal(edits.length, 2);
  assert.ok(edits.every(edit => edit.buttons.length === 0));
  assert.ok(edits.some(edit => /^✅ Erinnerung gesetzt: Samstag/.test(edit.text)));
  assert.ok(edits.some(edit => edit.text === "⚠️ Nicht mehr offen"));
  assert.deepEqual((await f.answers()).map(({ key, kind, answer, at, text }) => [key, kind, answer, at, text]),
    [[row.reminderKey.slice("ask:plan:".length), "plan", "yes", start, "Morgen den Fahrradreifen prüfen."]]);
});

test("expired clicks leave the row alone, past dates cancel and no schedules nothing", async t => {
  const f = await telegramFixture(t, { ask: { expireHours: 1 } });
  const expired = await f.capture(f.seed({ createdAt: start - 3_600_000 }));
  assert.equal((await f.tap(expired, "yes")).edits[0].text, "⚠️ Nicht mehr offen");
  assert.equal(expired.reminderStatus, "pending_confirmation");
  assert.equal(f.updates.length, 0);
  assert.equal((await f.answers()).length, 0);

  const past = await f.capture(f.seed());
  f.clockTo(start + 61_000);
  assert.equal((await f.tap(past, "yes")).edits[0].text, "⚠️ Termin schon vorbei");
  assert.equal(past.reminderStatus, "cancelled");
  const declined = await f.capture(f.seed());
  assert.equal((await f.tap(declined, "no")).edits[0].text, "❌ Keine Erinnerung");
  assert.equal(declined.reminderStatus, "cancelled");
  assert.equal(f.notified.length, 0);
  assert.deepEqual((await f.answers()).map(answer => answer.answer).sort(), ["no", "yes"]);
});

test("time suggestions use the click, not the creation time, including in Telegram topics", async t => {
  const f = await telegramFixture(t);
  const hour = await f.capture(f.seed({ remindAt: 0 }));
  const tomorrow = await f.capture(f.seed({ remindAt: 0 }));
  f.clockTo(start + 300_000);
  const hourEdit = (await f.tap(hour, "hour", { conversationId: "42:direct-topic:7", parentConversationId: "42" })).edits[0];
  assert.match(hourEdit.text, /^✅ Erinnerung gesetzt/);
  assert.equal(hour.remindAt, start + 300_000 + 3_600_000);
  await f.tap(tomorrow, "tomorrow");
  assert.equal(tomorrow.remindAt, Date.parse("2026-03-29T07:00:00Z"));
  assert.equal(f.notified.length, 2);
});

test("the rolling quota survives concurrent captures and failed sends close immediately", async t => {
  const f = await telegramFixture(t);
  f.rows.set("older", f.seed({ createdAt: start - 86_400_000, reminderStatus: "cancelled" }));
  f.rows.set("future", f.seed({ createdAt: start + 1, reminderStatus: "cancelled" }));
  f.rows.set("other", f.seed({ sessionKey: session.replace(/42$/, "43"), reminderStatus: "cancelled" }));
  f.setSendReceipt({ ok: false });
  await Promise.all(Array.from({ length: 8 }, () => f.capture(f.seed())));
  assert.equal(f.sent.length, 5);
  assert.equal(f.updates.length, 5);
  assert.ok([...f.rows.values()].every(row => row.reminderStatus === "cancelled"));
  assert.equal(f.warnings.length, 5);
  assert.equal((await f.answers()).length, 0);
});

test("ask and learning can be disabled independently", async t => {
  const noQuestions = await telegramFixture(t, { ask: { enabled: false } });
  await noQuestions.capture(noQuestions.seed());
  assert.equal(noQuestions.sent.length, 0);
  const noLearning = await telegramFixture(t, { learn: { enabled: false } });
  const row = await noLearning.capture(noLearning.seed());
  await noLearning.tap(row, "no");
  assert.equal(row.reminderStatus, "cancelled");
  assert.equal((await noLearning.answers()).length, 0);
});

test("N15-1-4 reminder questions skip saving and sending when Telegram private inline buttons are disabled", async t => {
  for (const telegram of [
    { capabilities: { inlineButtons: "off" } },
    { capabilities: { inlineButtons: "group" } },
    { capabilities: { inlineButtons: "off" }, accounts: { "fixture-bot": { capabilities: [] } } },
  ]) {
    const f = await telegramFixture(t, {}, { channels: { telegram } });
    await f.capture(f.seed());
    assert.equal(f.rows.size, 0);
    assert.equal(f.sent.length, 0);
  }
});

test("N23-1-2 and N23-1-4: reminder questions support :direct-topic: sessionKeys, normalize ctx.accountId, and require isGroup===false", async t => {
  const f = await telegramFixture(t);
  const topicRow = await f.capture(f.seed({ sessionKey: `${session}:direct-topic:7` }));
  assert.equal(f.sent.length, 1);
  assert.deepEqual([f.sent[0].accountId, f.sent[0].to], ["fixture-bot", "42"]);

  // isGroup !== false (undefined) must be refused
  const refused = await f.tap(topicRow, "yes", { isGroup: undefined });
  assert.deepEqual(refused, { result: { handled: true }, edits: [] });
  assert.equal(topicRow.reminderStatus, "pending_confirmation");

  // Unnormalized accountId ("Fixture Bot") normalizes to "fixture-bot" and succeeds
  const accepted = await f.tap(topicRow, "yes", { accountId: "  Fixture Bot  " });
  assert.equal(accepted.edits.length, 1);
  assert.match(accepted.edits[0].text, /^✅ Erinnerung gesetzt/);
  assert.equal(topicRow.reminderStatus, "scheduled");
});

test("N26-1-1 reminder question closes pending row when Telegram sendPayload returns not_sent or ok:false", async t => {
  for (const receipt of [{ outcome: "not_sent" }, { ok: false }, false]) {
    const f = await telegramFixture(t);
    f.setSendReceipt(receipt);
    const row = await f.capture(f.seed());
    assert.equal(f.sent.length, 1, JSON.stringify(receipt));
    assert.equal(row.reminderStatus, "cancelled", JSON.stringify(receipt));
    assert.ok(f.warnings.includes("plur1bus-reminder: code=question_send_failed"), JSON.stringify(receipt));
  }
});

test("N65-F-11 a question whose delivery is not known stays open, is sent and counted once, and can be answered", async t => {
  for (const [name, fail] of [["exception", f => f.rejectSends()], ["receipt", f => f.setSendReceipt({ outcome: "unknown", messageId: "5" })]]) {
    const f = await telegramFixture(t, { ask: { maxPerDay: 2 } });
    fail(f);
    const [yes, late, over] = [await f.capture(f.seed()), await f.capture(f.seed()), await f.capture(f.seed())];
    assert.deepEqual([yes, late].map(row => row.reminderStatus), ["pending_confirmation", "pending_confirmation"], name);
    assert.deepEqual([f.sent.length, f.rows.size, f.rows.has(over.id)], [2, 2, false], "each question takes one place of the day");
    assert.deepEqual(f.warnings, Array(2).fill("plur1bus-reminder: code=question_outcome_unknown"));
    assert.match((await f.tap(yes, "yes")).edits[0].text, /^✅ Erinnerung gesetzt/);
    assert.deepEqual([yes.reminderStatus, f.notified.length], ["scheduled", 1]);
    f.clockTo(start + 13 * 3_600_000);
    assert.equal((await f.tap(late, "yes")).edits[0].text, "⚠️ Nicht mehr offen");
    assert.equal(f.sent.length, 2);
  }
});

test("N65-F-11 a question that never reached the transport is closed", async t => {
  const f = await telegramFixture(t);
  f.failAdapter();
  const row = await f.capture(f.seed());
  assert.deepEqual([f.sent.length, row.reminderStatus], [0, "cancelled"]);
  assert.deepEqual(f.warnings, ["plur1bus-reminder: code=question_send_failed"]);
});

test("R-13-0 a question Telegram refused is closed, one that may have arrived stays open", async t => {
  for (const [errors, status, code] of [
    [refusedSends, "cancelled", "question_send_failed"], [unclearSends, "pending_confirmation", "question_outcome_unknown"],
  ]) for (const [name, error] of Object.entries(errors)) {
    const f = await telegramFixture(t);
    f.rejectSends(error);
    const row = await f.capture(f.seed());
    assert.deepEqual([f.sent.length, row.reminderStatus], [1, status], name);
    assert.deepEqual(f.warnings, [`plur1bus-reminder: code=${code}`], name);
  }
});
