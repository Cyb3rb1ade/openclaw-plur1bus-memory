import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { MemoryDB } from "../engine/store/memory-db.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import * as store from "../lib/reminder-store.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { deliverReminderNudge } from "../lib/reminder-delivery.js";
import { addPendingReminder, readPendingReminders, recordPendingReceipt } from "../lib/reminder-pending.js";

const agentId = "main", workspaceKey = "lab", sessionKey = "agent:main:telegram:default:direct:42";
const id = "11111111-1111-4111-8111-111111111111";
const base = { id, agentId, storedBy: agentId, workspaceKey, sessionKey, origin: "dm", text: "Test", memoryKind: "reminder",
  remindAt: 1, status: "active", category: "fact", vector: [1, 0] };
const telegram = { reminderDeliveryChannel: "telegram", dispatchCount: 1, lastDispatchAttemptAt: 100 };
const now = 200000;
for (const [label, reminderStatus, extra, local, external, telegramAt, inFlight = false] of [
  ["N31-2-4 due", "scheduled", {}, "present", "reserve", 1],
  ["N30-2-6 legacy local", "pending", { dispatchedAt: 110 }, "present", "hold", 0, true],
  ["new local", "pending", { dispatchedAt: -4 }, "present", "hold", 0],
  ["N32-2-3 N33-2-4 reserved", "pending", { dispatchedAt: -1n }, "hold", "resume", 0],
  ["N31-2-3 external started", "pending", { dispatchedAt: -2 }, "queue", "hold", 0, true],
  ["N34-2-4 due retry", "failed", { dispatchedAt: -3, nextDispatchAttemptAt: 100 }, "queue", "reserve", 0],
  ["N37-2-4 future retry", "failed", { dispatchedAt: -3, nextDispatchAttemptAt: now + 1 }, "queue", "hold", 0],
  ["N36-2-6 presented", "presented", {}, "clean", "hold", 0],
  ["N40-2-2 cancelled", "cancelled", {}, "clean", "hold", 0],
  ["N41-2-2 reserved Telegram", "dispatching", { ...telegram, dispatchedAt: -1 }, "hold", "hold", 120100],
  ["N39-2-1 unknown Telegram", "dispatching", { ...telegram, dispatchedAt: 0 }, "hold", "hold", 0, true],
  ["Telegram rejection", "failed", { ...telegram, dispatchedAt: -3, nextDispatchAttemptAt: 111 }, "present", "hold", 111],
  ["Telegram limit", "failed", { ...telegram, dispatchedAt: -3, dispatchCount: 3, nextDispatchAttemptAt: 111 }, "present", "hold", 0],
  ["Telegram success", "dispatched", telegram, "delivered", "hold", 0],
  ["question", "pending_confirmation", {}, "hold", "hold", 0],
]) test("A7 " + label, () => {
  const row = { ...base, reminderStatus, ...extra };
  const state = store.reminderState(row, { now, queued: true });
  assert.deepEqual([state.local, state.external, state.telegramAt, state.inFlight], [local, external, telegramAt, inFlight]);
  assert.equal(store.nextTelegramAttemptAt(row), telegramAt);
  if (telegramAt) assert.equal(store.reminderState(row, { now, canTelegram: true }).local, "hold");
  if (local === "queue") assert.equal(store.reminderState(row, { now }).local, "hold");
  const release = store.trackReminderSend(id);
  try {
    if (local !== "clean") assert.equal(store.reminderState(row, { now, queued: true }).local, "hold");
  } finally { release(); }
});

for (const mode of ["webhook", "host_callback"]) for (const outcome of ["rejected", "unknown", "sent"]) {
  test("A7 N29-2-5 N35-2-2 N38-2-5 " + mode + " " + outcome, async t => {
    const workspaceDir = makeTempDir("transport-");
    const db = new MemoryDB(join(workspaceDir, "db"), 2);
    t.after(() => db.shutdown());
    await db.store({ ...base, reminderStatus: "scheduled" });
    const args = { agentId, workspaceDir, workspaceKey, hasInbound: true, memoryCtx: { agentId, sessionKey }, hookCtx: { sessionKey } };
    const prompt = () => deliverReminderNudge(db, args);
    let sends = 0, during;
    const send = async () => {
      sends++;
      during = await prompt();
      if (outcome === "unknown") {
        if (mode === "webhook") return { ok: false, status: 503 };
        throw new Error("transport lost");
      }
      return { ok: outcome === "sent", status: outcome === "sent" ? 200 : 400 };
    };
    t.mock.method(globalThis, "fetch", send);
    const opts = { workspaceDir, workspaceKey, deliveryMode: mode, webhookUrl: "https://example.invalid", callApi: send };
    assert.equal((await runReminderDispatch(db, agentId, { ...opts, dryRun: true })).planned, 1);
    assert.equal(sends, 0);
    const result = await runReminderDispatch(db, agentId, opts);
    assert.equal(sends, 1);
    assert.equal(during, "");
    assert.equal(result.failed, outcome === "sent" ? 0 : 1);
    const row = await db.getById(id);
    assert.equal(row.reminderStatus, { rejected: "failed", sent: "dispatched", unknown: "pending" }[outcome]);
    if (outcome === "unknown") {
      assert.equal(Number(row.dispatchedAt), -2);
      assert.equal(await store.beginExternalReminder(db, id, 1), false);
    }
    assert.match(await prompt(), /Test/);
    assert.equal(await prompt(), "");
    if (outcome === "rejected") assert.equal((await db.getById(id)).reminderStatus, "failed");
  });
}

test("N53-2-1 a late external claim starts the transport once, only for the winning write", async t => {
  const workspaceDir = makeTempDir("late-send-");
  const db = new MemoryDB(join(workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  await db.store({ ...base, reminderStatus: "scheduled" });
  let claims = 0, sends = 0;
  const write = db._write.bind(db);
  t.mock.method(db, "_write", (op, label) => {
    if (label !== "MemoryDB.reminder.beginExternal") return write(op, label);
    claims++;
    throw new TimeoutError(label, 1, op);
  });
  const result = await runReminderDispatch(db, agentId, { workspaceDir, workspaceKey, deliveryMode: "host_callback",
    callApi: async () => { sends++; return { ok: true }; } });
  assert.equal(result.dispatched, 1);
  assert.equal(sends, 1);
  assert.equal(claims, 1);
  assert.equal(await store.beginExternalReminder(db, id, 1), false);
  assert.equal((await db.getById(id)).reminderStatus, "dispatched");
});

test("A7 late local and queue receipts cannot change a different occurrence", async t => {
  const dir = makeTempDir("occurrence-");
  const db = new MemoryDB(join(dir, "db"), 2);
  t.after(() => db.shutdown());
  await db.store({ ...base, reminderStatus: "scheduled", remindAt: 2 });
  assert.equal(await store.presentReminder(db, id, "scheduled", now, 1), false);
  assert.equal(await store.reservePendingReminder(db, { ...base, reminderStatus: "scheduled" }), null);
  await addPendingReminder(dir, workspaceKey, agentId, { ...base, remindAt: 2 });
  await recordPendingReceipt(dir, workspaceKey, agentId, id, now, 1);
  assert.equal((await readPendingReminders(dir, workspaceKey, agentId)).pending[id].dispatchedAt, undefined);
});

test("A7 late external results cannot settle a new attempt or a cancelled occurrence", async t => {
  const db = new MemoryDB(join(makeTempDir("late-attempt-"), "db"), 2);
  t.after(() => db.shutdown());
  const row = { ...base, reminderStatus: "scheduled" };
  await db.store(row);
  const claim = await store.reservePendingReminder(db, row, { external: true });
  assert.equal(await store.beginExternalReminder(db, id, 1, { count: claim.dispatchCount }), true);
  await store.recordDispatchFailure(db, claim);
  const failed = await db.getById(id);
  const retry = await store.reservePendingReminder(db, failed, { external: true, now: Number(failed.nextDispatchAttemptAt) });
  assert.equal(await store.beginExternalReminder(db, id, 1, { count: claim.dispatchCount }), false);
  assert.equal(await store.beginExternalReminder(db, id, 1, { count: retry.dispatchCount }), true);
  await assert.rejects(store.commitDispatch(db, claim, Date.now()));
  assert.equal(await store.cancelReminder(db, id, { requireActive: true, observed: failed }), false);
  const started = await db.getById(id);
  assert.equal(store.reminderState(started).inFlight, true);
  assert.equal(await store.cancelReminder(db, id, { requireActive: true, observed: started }), true);
  await assert.rejects(store.recordDispatchFailure(db, retry));
  assert.equal((await db.getById(id)).reminderStatus, "cancelled");
});

test("A7 partial delivery and timeout cannot be interpreted as explicit refusals", async () => {
  const { transportOutcome } = await import("../lib/reminder-lifecycle.js");
  for (const mode of ["telegram", "host_callback", "webhook"]) {
    for (const extra of [{ outcome: "unknown" }, { partial: true }, { outcome: "partial" }])
      assert.equal(transportOutcome({ ok: false, ...extra }, mode), "unknown");
    assert.equal(transportOutcome({ sent: false }, mode), "rejected");
  }
  assert.equal(transportOutcome({ redirected: true, ok: false, status: 404 }, "webhook"), "unknown");
  assert.equal(transportOutcome({ ok: false, status: 408 }, "webhook"), "unknown");
});

test("A7 pre-upgrade failures cannot establish an external refusal", async t => {
  const workspaceDir = makeTempDir("old-attempt-");
  const db = new MemoryDB(join(workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  for (const [prefix, dispatchedAt, channel] of [["1", 0, "telegram"], ["2", 150, ""], ["3", 0, ""]]) {
    const row = { ...base, id: prefix + id.slice(1), reminderStatus: "failed", dispatchedAt, dispatchCount: 1,
      reminderDeliveryChannel: channel, nextDispatchAttemptAt: 200 };
    await db.store(row);
    assert.equal(store.nextTelegramAttemptAt(row), 0);
    assert.equal(store.reminderState(row, { now }).external, "hold");
    assert.equal(await store.claimTelegramDispatch(db, row, now), null);
  }
  let sends = 0;
  const result = await runReminderDispatch(db, agentId, { workspaceDir, workspaceKey, deliveryMode: "host_callback",
    callApi: async () => ++sends });
  assert.equal(result.dispatched, 0);
  assert.equal(sends, 0);
});

test("A7 a webhook redirect cannot repeat a POST", async t => {
  const workspaceDir = makeTempDir("redirect-");
  const db = new MemoryDB(join(workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  await db.store({ ...base, reminderStatus: "scheduled" });
  let redirect;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    redirect = init.redirect;
    return { status: 307, ok: false };
  });
  const result = await runReminderDispatch(db, agentId, { workspaceDir, workspaceKey, deliveryMode: "webhook",
    webhookUrl: "https://example.invalid" });
  assert.equal(redirect, "manual");
  assert.equal(result.failed, 1);
  assert.equal(Number((await db.getById(id)).dispatchedAt), -2);
});
