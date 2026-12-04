import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import { registerGatewayShutdownServices } from "../adapter/openclaw/register-gateway.js";
import { registerReminderDelivery, reminderTelegramTarget } from "../adapter/openclaw/register-reminder-delivery.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { claimTelegramDispatch } from "../lib/reminder-store.js";

const start = Date.parse("2026-03-03T08:00:00Z");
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
  let reads = 0;
  let now = start;
  const db = {
    init: async () => true,
    table: {
      query: () => ({
        where(sql) {
          assert.match(sql, /memoryKind = 'reminder' AND storedBy = 'main'/);
          return this;
        },
        async toArray() {
          reads++;
          return rows.map(row => ({ ...row }));
        },
      }),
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
        if (!row || row.reminderStatus !== expectedStatus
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
  const baseDbPath = `fixture-${randomUUID()}`;
  function attach({ cfg = {}, hostConfig = config, automaticWorkspacePolicyDecision, interactive = false } = {}) {
    const hooks = new Map();
    let service;
    const api = {
      config: hostConfig,
      ...(interactive ? { registerInteractiveHandler() {} } : {}),
      on: (hook, fn) => hooks.set(hook, [...(hooks.get(hook) ?? []), fn]),
      registerService: (value) => { service = value; },
      runtime: { channel: { outbound: { async loadAdapter(channel) {
        assert.equal(channel, "telegram");
        return { sendPayload: async (args) => { calls.push(args); await send(args); } };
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
  return { attach, advance, db, calls, timers, nextAt, warnings, reads: () => reads };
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
  const f = fixture([row], async () => { throw new Error("fictional rejected reminder text"); });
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

test("a persisted claim cannot be repeated by another runner or after restart", async () => {
  const row = reminder();
  const stale = { ...row };
  const f = fixture([row]);
  const claims = await Promise.all([claimTelegramDispatch(f.db, stale, start), claimTelegramDispatch(f.db, stale, start)]);
  assert.equal(claims.filter(Boolean).length, 1);
  assert.equal(row.reminderStatus, "dispatching");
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
