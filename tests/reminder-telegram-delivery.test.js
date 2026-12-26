import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";

import { registerGatewayShutdownServices } from "../adapter/openclaw/register-gateway.js";
import { registerReminderDelivery, reminderTelegramTarget } from "../adapter/openclaw/register-reminder-delivery.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { claimTelegramDispatch } from "../lib/reminder-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { refusedSends, unclearSends } from "./helpers/telegram-send-errors.js";

const start = Date.parse("2026-03-03T08:00:00Z");
const minute = 60_000;
const agentId = "main";
const sessionKey = "agent:main:telegram:fixture-bot:direct:42";
const binding = { agentId, match: { channel: "telegram", accountId: "fixture-bot" } };
const config = { bindings: [binding] };

function reminder(fields = {}) {
  return {
    id: randomUUID(), sessionKey, origin: "dm", storedBy: agentId, status: "active",
    memoryKind: "reminder", workspaceKey: "fixture-workspace", remindAt: start, reminderStatus: "scheduled",
    ownerUserId: channelIdentityUserPrincipal("telegram", "42", "fixture-bot"),
    text: "Bitte die Lampe im Flur prüfen", ...fields,
  };
}

function fixture(rows, send = async () => {}) {
  const timers = new Map();
  const calls = [];
  const warnings = [];
  const scans = [];
  let reads = 0;
  let now = start;
  const db = {
    init: async () => true,
    table: {
      query: () => {
        let cutoff;
        return {
          where(sql) {
            assert.match(sql, /memoryKind = 'reminder' AND storedBy = 'main'/);
            cutoff = Number(/remindAt >= (\d+)/.exec(sql)?.[1] ?? 0);
            return this;
          },
          async toArray() {
            reads++;
            const candidates = rows.filter(row => row.reminderStatus !== "scheduled" || Number(row.remindAt) >= cutoff);
            scans.push(candidates.map(row => row.id));
            return candidates.map(row => ({ ...row }));
          },
        };
      },
      async update({ where, values }) {
        const id = /id = '([^']+)'/.exec(where)?.[1];
        if (!id) {
          assert.match(where, /memoryKind = 'reminder'.*pending_confirmation.*starts_with\(reminderKey, 'ask:'\)/);
          const cutoff = Number(/createdAt <= (\d+)/.exec(where)[1]);
          const expired = rows.filter(row => row.reminderStatus === "pending_confirmation"
            && row.reminderKey?.startsWith("ask:") && row.createdAt <= cutoff);
          for (const row of expired) Object.assign(row, values);
          return { rowsUpdated: expired.length };
        }
        const expectedStatus = /reminderStatus = '([^']+)'/.exec(where)?.[1];
        const expectedAttempt = /lastDispatchAttemptAt = (\d+)/.exec(where)?.[1];
        const expectedCount = /dispatchCount = (\d+)/.exec(where)?.[1];
        const row = rows.find(candidate => candidate.id === id);
        if (!row || (expectedStatus ? row.reminderStatus !== expectedStatus : values.reminderStatus !== "cancelled")
          || (expectedAttempt !== undefined && String(row.lastDispatchAttemptAt) !== expectedAttempt)
          || (expectedCount !== undefined && String(row.dispatchCount) !== expectedCount)) return { rowsUpdated: 0 };
        Object.assign(row, values);
        return { rowsUpdated: 1 };
      },
    },
  };
  const host = { logger: { warn: line => warnings.push(line) } };
  const pool = {
    withAuthoritativeReadDb: (_agent, run) => run(db),
    withWriteDb: (_agent, run) => run(db),
  };
  const baseDbPath = join(makeTempDir("reminder-telegram-"), "db");
  function attach({ cfg = {}, hostConfig = config, automaticWorkspacePolicyDecision, interactive = false, beforeLoad } = {}) {
    const hooks = new Map();
    let service;
    const api = {
      config: hostConfig,
      ...(interactive ? { registerInteractiveHandler() {} } : {}),
      on: (hook, fn) => hooks.set(hook, [...(hooks.get(hook) ?? []), fn]),
      registerService: (value) => { service = value; },
      runtime: { channel: { outbound: { async loadAdapter(channel) {
        assert.equal(channel, "telegram");
        if (beforeLoad) await beforeLoad();
        return { sendPayload: async (args) => { calls.push(args); return await send(args); } };
      } } } },
    };
    const delivery = registerReminderDelivery({
      api, host, cfg, pool, baseDbPath, automaticWorkspacePolicyDecision, clock: () => now,
      schedule(fn, delay) {
        assert.ok(delay >= 0 && delay <= 300_000);
        const handle = { unref() { this.unrefed = true; } };
        timers.set(handle, { at: now + delay, fn });
        return handle;
      },
      clear: handle => timers.delete(handle),
    });
    let closed = 0;
    registerGatewayShutdownServices({
      api, closeResources: async () => { closed++; }, reminderDelivery: delivery,
    });
    return {
      delivery, service,
      start: () => hooks.get("gateway_start").forEach(fn => fn()),
      stop: () => Promise.all(hooks.get("gateway_stop").map(fn => fn())),
      closed: () => closed,
    };
  }
  const nextAt = () => Math.min(...[...timers.values()].map(timer => timer.at));
  async function advance(at) {
    for (let next = nextAt(); next <= at; next = nextAt()) {
      now = next;
      for (const [handle, timer] of timers) {
        if (timer.at !== next) continue;
        assert.equal(handle.unrefed, true);
        timers.delete(handle);
        await timer.fn();
      }
    }
    now = at;
  }
  return { attach, advance, db, calls, timers, nextAt, warnings, scans, reads: () => reads };
}

test("Telegram targets use the original direct chat, proved sender and unique agent binding", () => {
  for (const suffix of ["", ":thread:7", ":thread:42:7", ":topic:7"]) {
    assert.deepEqual(reminderTelegramTarget(reminder({ sessionKey: sessionKey + suffix }), agentId, config),
      { to: "42", accountId: "fixture-bot" });
  }
  for (const invalid of [
    { sessionKey: "" }, { sessionKey: sessionKey + ":heartbeat" },
    { sessionKey: "agent:other:telegram:fixture-bot:direct:42" },
    { sessionKey: "agent:main:discord:fixture-bot:direct:42" },
    { sessionKey: "agent:main:telegram:direct:42" },
    { sessionKey: "agent:main:telegram:fixture-bot:other:direct:42" },
    { sessionKey: sessionKey.replace("direct:42", "group:-42") },
    { sessionKey: sessionKey.replace("direct:42", "direct:@odd") },
    { sessionKey: sessionKey.replace("fixture-bot", "other") },
    { ownerUserId: channelIdentityUserPrincipal("telegram", "43", "fixture-bot") },
    { origin: "group" }, { storedBy: "other" },
  ]) assert.equal(reminderTelegramTarget(reminder(invalid), agentId, config), null);
  const twoAccounts = { bindings: [binding, { ...binding, match: { ...binding.match, accountId: "other" } }] };
  assert.equal(reminderTelegramTarget(reminder(), agentId, twoAccounts), null);
  assert.equal(reminderTelegramTarget(reminder(), agentId, {}), null);
});

test("gateway schedules the earliest row, reacts to a saved row and sends only once", async () => {
  const future = reminder({ remindAt: BigInt(start + 180_000) });
  const legacy = reminder({ sessionKey: "" });
  const other = reminder({ sessionKey: sessionKey.replace("telegram", "discord") });
  const far = reminder({ remindAt: start + 2_500_000_000 });
  const rows = [future, legacy, other, far];
  const saved = reminder({ remindAt: start + 40_000, sessionKey: sessionKey + ":thread:7" });
  const f = fixture(rows, async () => {
    assert.ok(rows.some(row => row.reminderStatus === "dispatching"));
  });
  const plugin = f.attach();
  plugin.service.start();
  assert.equal(f.timers.size, 0);
  plugin.start();
  plugin.start();
  assert.equal(f.timers.size, 1);
  await f.advance(start);
  assert.equal(f.reads(), 1);
  assert.equal(f.nextAt(), start + 180_000);
  rows.push(saved);
  plugin.delivery.onSaved(agentId, saved);
  plugin.delivery.onSaved(agentId, saved);
  assert.equal(f.nextAt(), start + 40_000);
  assert.equal(f.reads(), 1);
  assert.equal(plugin.delivery.canDispatch(agentId, saved), true);
  await f.advance(start + 39_999);
  assert.equal(f.calls.length, 0);
  await f.advance(start + 40_000);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(f.calls[0], {
    cfg: config, to: "42", accountId: "fixture-bot", text: "⏰ Erinnerung: Bitte die Lampe im Flur prüfen",
    payload: { text: "⏰ Erinnerung: Bitte die Lampe im Flur prüfen" },
    formatting: { parseMode: "HTML" },
  });
  assert.equal(saved.reminderStatus, "dispatched");
  assert.equal(saved.dispatchedAt, start + 40_000);
  assert.equal(saved.dispatchCount, 1);
  assert.equal(f.nextAt(), start + 180_000);
  await f.advance(start + 480_000);
  assert.equal(f.calls.length, 2);
  assert.equal(f.nextAt(), start + 780_000);
  assert.equal(legacy.reminderStatus, "scheduled");
  assert.equal(other.reminderStatus, "scheduled");
  await plugin.stop();
  assert.equal(plugin.closed(), 1);
  assert.equal(f.timers.size, 0);
  assert.equal(plugin.delivery.canDispatch(agentId, far), false);
});

test("failed sends retry at two-minute intervals, at most three attempts in all", async () => {
  const row = reminder();
  const f = fixture([row], async () => ({ ok: false }));
  const plugin = f.attach({ cfg: { language: "en" } });
  plugin.start();
  for (const attempt of [1, 2, 3]) {
    const at = start + (attempt - 1) * 120_000;
    await f.advance(at);
    assert.equal(f.calls.length, attempt);
    assert.equal(row.dispatchCount, attempt);
    assert.equal(row.reminderStatus, "failed");
    assert.equal(row.nextDispatchAttemptAt, attempt < 3 ? at + 120_000 : 0);
  }
  await f.advance(start + 20 * 60_000);
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[0].text, /^⏰ Reminder:/);
  assert.deepEqual(f.warnings, Array(3).fill("plur1bus-reminder: code=telegram_send_failed"));
  await plugin.stop();
});

test("the first Telegram attempt includes exactly 120 minutes and leaves older pre-update rows to the prompt", async () => {
  const boundary = reminder({ remindAt: BigInt(start - 120 * minute) });
  const beforeUpdate = reminder({ remindAt: start - 120 * minute - 1 });
  const f = fixture([boundary, beforeUpdate]);
  const plugin = f.attach();
  plugin.start();
  assert.equal(plugin.delivery.canDispatch(agentId, boundary), true);
  assert.equal(plugin.delivery.canDispatch(agentId, beforeUpdate), false);
  await f.advance(start + 5 * minute);
  assert.equal(f.calls.length, 1);
  assert.equal(boundary.reminderStatus, "dispatched");
  assert.equal(beforeUpdate.reminderStatus, "scheduled");
  assert.equal(f.scans.length, 2);
  assert.ok(f.scans.every(ids => !ids.includes(beforeUpdate.id)));
  await plugin.stop();
});

test("after a long outage, restart skips first attempts and resumes a previously started retry", async () => {
  const unsent = reminder({ remindAt: start + minute });
  const started = reminder();
  const f = fixture([unsent, started], async () => ({ outcome: "not_sent" }));
  const original = f.attach();
  original.start();
  await f.advance(start);
  assert.equal(started.dispatchCount, 1);
  await original.stop();

  const restartAt = start + 24 * 60 * minute;
  await f.advance(restartAt);
  const restarted = f.attach();
  restarted.start();
  await f.advance(restartAt + 2 * minute);
  assert.equal(f.calls.length, 3);
  assert.equal(unsent.reminderStatus, "scheduled");
  assert.equal(started.dispatchCount, 3);
  assert.equal(restarted.delivery.canDispatch(agentId, unsent), false);
  await restarted.stop();
});

test("zero disables the first-attempt age limit", async () => {
  const old = reminder({ remindAt: start - 24 * 60 * minute });
  const f = fixture([old]);
  const plugin = f.attach({ cfg: { reminders: { deliveryMaxLateMinutes: 0 } } });
  plugin.start();
  await f.advance(start);
  assert.equal(old.reminderStatus, "dispatched");
  await plugin.stop();
});

test("a persisted transport start cannot be repeated by another runner or after restart", async () => {
  const row = reminder();
  const stale = { ...row };
  const f = fixture([row]);
  const claims = await Promise.all([claimTelegramDispatch(f.db, stale, start), claimTelegramDispatch(f.db, stale, start)]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(row.reminderStatus, "dispatching");
  const { beginTelegramTransport } = await import("../lib/reminder-store.js");
  assert.equal(await beginTelegramTransport(f.db, claims.find(Boolean)), true);
  const original = f.attach();
  original.start();
  await f.advance(start);
  await original.service.stop();
  assert.equal(f.timers.size, 0);
  const reloaded = f.attach();
  reloaded.service.start();
  assert.equal(f.timers.size, 1);
  await f.advance(start + 600_000);
  assert.equal(f.calls.length, 0);
  assert.equal(row.reminderStatus, "dispatching");
  assert.equal(f.timers.size, 1);
  await reloaded.stop();
  const afterShutdown = f.attach();
  afterShutdown.service.start();
  assert.equal(f.timers.size, 0);
});

test("an ambiguous transport outcome is left claimed and prompt mode arms no timer", async () => {
  const row = reminder();
  const f = fixture([row], async () => { throw Object.assign(new Error("network reset"), { code: "ECONNRESET" }); });
  const original = f.attach();
  original.start();
  await f.advance(start);
  assert.equal(row.reminderStatus, "dispatching");
  assert.deepEqual(f.warnings, ["plur1bus-reminder: code=telegram_outcome_unknown"]);
  const promptOnly = f.attach({ cfg: { reminders: { delivery: "prompt" } } });
  promptOnly.start();
  assert.equal(f.timers.size, 0);
  const saved = reminder({ remindAt: start + 1_000 });
  promptOnly.delivery.onSaved(agentId, saved);
  assert.equal(promptOnly.delivery.canDispatch(agentId, saved), false);
  await f.advance(start + 600_000);
  assert.equal(f.calls.length, 1);
  await promptOnly.stop();
});

test("gateway withholds delivery when automatic memory is disabled for the originating workspace", async () => {
  const row = reminder();
  const f = fixture([row]);
  const plugin = f.attach({
    automaticWorkspacePolicyDecision: (_event, ctx) => {
      assert.equal(ctx.workspaceDir, row.workspaceKey);
      assert.equal(ctx.sessionKey, row.sessionKey);
      return { allowed: false };
    },
  });
  plugin.start();
  await f.advance(start);
  assert.equal(plugin.delivery.canDispatch(agentId, row), false);
  assert.equal(f.calls.length, 0);
  assert.equal(row.reminderStatus, "scheduled");
  await plugin.stop();
});

test("five-minute reconciliation cancels expired R4 questions even in prompt mode", async () => {
  const old = reminder({
    remindAt: 0, reminderStatus: "pending_confirmation", createdAt: start - 60 * 60_000,
    reminderKey: "ask:request:" + "a".repeat(64), reminderQuestionText: "Bitte die Lampe im Flur prüfen.",
  });
  const fresh = reminder({ ...old, id: randomUUID(), remindAt: start, createdAt: old.createdAt + 1,
    reminderKey: "ask:request:" + "b".repeat(64) });
  const legacy = reminder({ ...old, id: randomUUID(), reminderKey: "legacy" });
  const f = fixture([old, fresh, legacy]);
  const plugin = f.attach({ cfg: { reminders: { delivery: "prompt", ask: { expireHours: 1 } } }, interactive: true });
  plugin.start();
  await f.advance(start);
  assert.equal(old.reminderStatus, "cancelled");
  assert.equal(old.reminderQuestionText, "");
  assert.equal(fresh.reminderStatus, "pending_confirmation");
  assert.equal(legacy.reminderStatus, "pending_confirmation");
  await f.advance(start + 300_000);
  assert.equal(fresh.reminderStatus, "cancelled");
  assert.equal(legacy.reminderStatus, "pending_confirmation");
  assert.equal(f.calls.length, 0);
  await plugin.stop();
});

test("V1-10 reminders match the normalized host bot and reject colliding accounts", () => {
  const cfg = { bindings: [{ agentId, match: { channel: "telegram", accountId: "Fixture-Bot" } }] };
  assert.deepEqual(reminderTelegramTarget(reminder(), agentId, cfg), { to: "42", accountId: "fixture-bot" });
  cfg.channels = { telegram: { accounts: { "Fixture-Bot": {}, "fixture-bot": {} } } };
  assert.equal(reminderTelegramTarget(reminder(), agentId, cfg), null);
});

test("N15-1-6 reminders resolve account named thread with :topic: suffix", () => {
  const cfg = { bindings: [{ agentId, match: { channel: "telegram", accountId: "thread" } }] };
  const row = reminder({
    sessionKey: `agent:${agentId}:telegram:thread:direct:42:topic:7`,
    ownerUserId: channelIdentityUserPrincipal("telegram", "42", "thread"),
  });
  assert.deepEqual(reminderTelegramTarget(row, agentId, cfg), { to: "42", accountId: "thread" });
});

test("N26-1-1 reminder Telegram delivery treats not_sent, ok:false, and false receipts as failed instead of delivered", async () => {
  for (const receipt of [{ outcome: "not_sent" }, { ok: false }, false]) {
    const row = reminder();
    const f = fixture([row], async () => receipt);
    const plugin = f.attach();
    plugin.start();
    await f.advance(start);
    assert.equal(f.calls.length, 1, JSON.stringify(receipt));
    assert.equal(row.reminderStatus, "failed", JSON.stringify(receipt));
    assert.equal(row.dispatchCount, 1, JSON.stringify(receipt));
    assert.ok(f.warnings.includes("plur1bus-reminder: code=telegram_send_failed"), JSON.stringify(receipt));
    await plugin.stop();
  }
});

for (const mode of ["success", "zero", "unbound"]) test("N38-2-3 late claim " + mode, async () => {
  const { TimeoutError } = await import("../lib/with-timeout.js");
  const row = reminder();
  const f = fixture([row]);
  const hostConfig = { bindings: [binding] };
  const service = f.attach({ hostConfig });
  const update = f.db.table.update;
  if (mode === "zero") f.db.table.update = async () => ({ rowsUpdated: 0 });
  f.db._write = async (op, label) => {
    if (label !== "MemoryDB.reminder.claimTelegram") return op;
    if (mode === "unbound") hostConfig.bindings = [];
    throw new TimeoutError(label, 1, op);
  };
  try {
    service.start();
    await f.advance(start);
    assert.equal(f.calls.length, mode === "success" ? 1 : 0);
    assert.equal(row.reminderStatus, mode === "success" ? "dispatched" : "scheduled");
    assert.equal(Number(row.dispatchCount || 0), mode === "success" ? 1 : 0);
    if (mode === "unbound") {
      hostConfig.bindings = [binding];
      f.db.table.update = update;
      f.db._write = op => op;
      await f.advance(start + 300000);
      assert.equal(f.calls.length, 1);
    }
  } finally { await service.stop(); }
});

for (const stage of ["loading", "sending"]) test("N39-2-1 stopping while " + stage + " only releases unstarted attempts", async () => {
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  const pause = async () => { entered.resolve(); await resume.promise; };
  const row = reminder();
  const f = fixture([row], async () => {
    if (stage === "sending") {
      await pause();
      throw new DOMException("unknown", "AbortError");
    }
  });
  const old = f.attach({ beforeLoad: stage === "loading" ? pause : undefined });
  old.start();
  const pending = f.advance(start);
  await entered.promise;
  const stopped = old.service.stop();
  resume.resolve();
  await Promise.all([pending, stopped]);
  assert.equal(row.reminderStatus, stage === "loading" ? "scheduled" : "dispatching");
  assert.equal(f.calls.length, stage === "loading" ? 0 : 1);
  const next = f.attach();
  try {
    next.service.start();
    await f.advance(start + 300000);
    assert.equal(f.calls.length, 1);
    assert.equal(row.reminderStatus, stage === "loading" ? "dispatched" : "dispatching");
  } finally { await next.stop(); }
});

test("N40-2-2 cancellation during adapter loading prevents transport", async () => {
  const { cancelReminder } = await import("../lib/reminder-store.js");
  const row = reminder();
  const f = fixture([row]);
  const plugin = f.attach({ beforeLoad: async () => {
    assert.equal(row.reminderStatus, "dispatching");
    assert.equal(await cancelReminder(f.db, row.id, { requireActive: true }), true);
  } });
  try {
    plugin.start();
    await f.advance(start);
    assert.equal(row.reminderStatus, "cancelled");
    assert.equal(f.calls.length, 0);
  } finally { await plugin.stop(); }
});

test("N40-2-2 only a current, uncancelled attempt can start transport once in LanceDB", async t => {
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const { beginTelegramTransport, cancelReminder } = await import("../lib/reminder-store.js");
  const db = new MemoryDB(join(makeTempDir("transport-"), "main"), 2);
  t.after(() => db.shutdown());
  for (const cancelled of [true, false]) {
    const row = reminder({ vector: [1, 0], category: "fact" });
    await db.store(row);
    const claim = await claimTelegramDispatch(db, row, start);
    assert.ok(claim);
    assert.equal(await beginTelegramTransport(db, { ...claim, timestamp: start - 1 }), false);
    assert.equal(await beginTelegramTransport(db, { ...claim, count: 2 }), false);
    if (cancelled) assert.equal(await cancelReminder(db, row.id, { requireActive: true }), true);
    assert.equal(await beginTelegramTransport(db, claim), !cancelled);
    assert.equal(await beginTelegramTransport(db, claim), false);
  }
});

test("N41-2-2 a restart resumes only a proven unstarted transport using the same attempt", async () => {
  const row = reminder();
  const f = fixture([row]);
  const claim = await claimTelegramDispatch(f.db, { ...row }, start);
  const service = f.attach();
  try {
    service.start();
    await f.advance(start + 600000);
    assert.equal(f.calls.length, 1);
    assert.equal(row.dispatchCount, claim.count);
    assert.equal(row.lastDispatchAttemptAt, claim.timestamp);
    assert.equal(row.reminderStatus, "dispatched");
    assert.ok(f.scans.length > 0);
  } finally { await service.stop(); }
});

test("N41-2-2 resume an abandoned claim once and only on its recorded route in LanceDB", async t => {
  const { MemoryDB } = await import("../engine/store/memory-db.js");
  const { beginTelegramTransport, listTelegramDispatchCandidates, nextTelegramAttemptAt, finishTelegramDispatch } = await import("../lib/reminder-store.js");
  const db = new MemoryDB(join(makeTempDir("transport-resume-"), "main"), 2);
  t.after(() => db.shutdown());
  const row = reminder({ vector: [1, 0], category: "fact" });
  await db.store(row);
  const original = await claimTelegramDispatch(db, row, start);
  const list = () => listTelegramDispatchCandidates(db, agentId, { firstAttemptNotBefore: start + 1 });
  const [reservation] = await list();
  assert.ok(reservation);
  const now = nextTelegramAttemptAt(reservation);
  assert.equal(now, start + 2 * minute);
  assert.equal(await claimTelegramDispatch(db, reservation, now - 1), null);
  const resume = await claimTelegramDispatch(db, reservation, now);
  const stale = await claimTelegramDispatch(db, { ...reservation, sessionKey: sessionKey + "0" }, now);
  assert.equal(await beginTelegramTransport(db, stale), false);
  assert.equal(await beginTelegramTransport(db, resume), true);
  assert.equal(await beginTelegramTransport(db, original), false);
  await finishTelegramDispatch(db, original, { sent: false, now });
  assert.equal((await db.getById(row.id)).reminderStatus, "dispatching");
  assert.deepEqual(await list(), []);
  await finishTelegramDispatch(db, resume, { sent: true, now });
  assert.equal((await db.getById(row.id)).reminderStatus, "dispatched");
});

test("A7 an untyped exception after handoff never schedules a second Telegram send", async () => {
  const row = reminder();
  const f = fixture([row], async () => { throw new Error("transport lost"); });
  const service = f.attach();
  service.start();
  try {
    await f.advance(start + 10 * minute);
    assert.equal(f.calls.length, 1);
    assert.equal(row.reminderStatus, "dispatching");
    assert.equal(row.dispatchedAt, 0);
  } finally { await service.stop(); }
});

for (const [name, error] of Object.entries(refusedSends)) test("R-13-0 a send Telegram refused is retried and then left to the prompt: " + name, async () => {
  const { reminderState } = await import("../lib/reminder-lifecycle.js");
  const row = reminder();
  const f = fixture([row], async () => { throw error; });
  const service = f.attach();
  service.start();
  try {
    await f.advance(start);
    assert.deepEqual([f.calls.length, row.reminderStatus, row.nextDispatchAttemptAt], [1, "failed", start + 2 * minute]);
    await f.advance(start + 30 * minute);
    assert.deepEqual([f.calls.length, row.reminderStatus, row.nextDispatchAttemptAt], [3, "failed", 0]);
    assert.equal(reminderState(row, { now: start + 30 * minute }).local, "present");
  } finally { await service.stop(); }
});

for (const [name, error] of Object.entries(unclearSends)) test("R-13-0 a send that may have arrived is never repeated: " + name, async () => {
  const row = reminder();
  const f = fixture([row], async () => { throw error; });
  const service = f.attach();
  service.start();
  try {
    await f.advance(start + 30 * minute);
    assert.deepEqual([f.calls.length, row.reminderStatus, row.dispatchedAt], [1, "dispatching", 0]);
    assert.deepEqual(f.warnings, ["plur1bus-reminder: code=telegram_outcome_unknown"]);
  } finally { await service.stop(); }
});
