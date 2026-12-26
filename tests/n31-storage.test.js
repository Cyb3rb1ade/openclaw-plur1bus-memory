import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { appendConflictLog } from "../engine/commands/command-helpers.js";
import { runConflictResolver } from "../lib/jobs/conflict-resolver.js";
import { resolutionApplyText } from "../lib/jobs/apply-conflict-resolution.js";
import { buildUpdateEntry } from "../lib/safe-update.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { readPendingReminders } from "../lib/reminder-pending.js";
import { listDueReminders } from "../lib/reminder-store.js";

const id = "11111111-1111-4111-8111-111111111111";
const agentId = "main";
const workspaceKey = "lab";
const conflict = {
  timestamp: new Date(1).toISOString(), existingMemoryId: id, schemaVersion: 2,
  existingText: "Text ".repeat(110) + "Termin am 12. April.",
  newText: "Text ".repeat(110) + "Termin am 13. April.",
};

test("N31-2-1: use both complete inputs and reject a lossy merge", async () => {
  const workspaceDir = makeTempDir("conflicts-");
  appendConflictLog(workspaceDir, conflict);
  const decision = { resolution: "merge", confidence: .98, mergedText: "Text" };
  let prompt;
  const result = await runConflictResolver({ workspaceDir, llmCfg: { model: "test" },
    callLlm: async ([input]) => { prompt = input.content; return JSON.stringify(decision); } });
  assert.ok(prompt.includes(conflict.existingText) && prompt.includes(conflict.newText));
  assert.equal(result.resolved, 0);
  assert.equal(result.proposed, 1);
  assert.equal(resolutionApplyText({ ...decision, original: conflict, fullInput: true }), "");
  assert.equal(resolutionApplyText({ resolution: "keep_b", original: conflict }), "");
});

test("N31-2-2: a changed fact never inherits the old summary", () => {
  const row = { id, text: "Tuesday", summary: "Tue", agentId, storedBy: agentId, scope: "agent-private" };
  const make = patch => buildUpdateEntry(row, patch, { updateSource: "test" }).summary;
  assert.equal(make({ text: "Wednesday" }), "");
  assert.equal(make({ text: "Wednesday", summary: "Wed" }), "Wed");
  assert.equal(make({ importance: .7 }), "Tue");
});

for (const persistent of [false, true]) test("N31-2-3: retry only local receipt storage, persistent=" + persistent, async t => {
  const workspaceDir = makeTempDir("receipt-");
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const row = { id, remindAt: 1, reminderStatus: "scheduled" };
  let sends = 0, attempts = 0;
  const table = {
    query() { return this; }, where(where) { this.filter = where; return this; }, limit() { return this; },
    async toArray() { return this.filter.includes("reminderStatus = 'pending'") === (row.reminderStatus === "pending")
      && row.reminderStatus !== "dispatched" ? [{ ...row }] : []; },
    async update({ values }) {
      if (values.reminderStatus === "dispatched" && ++attempts <= (persistent ? 2 : 1)) throw new Error("write failed");
      Object.assign(row, values);
      return { rowsUpdated: 1 };
    },
  };
  const run = () => runReminderDispatch({ table }, agentId, { workspaceDir, workspaceKey,
    deliveryMode: "host_callback", callApi: async () => { sends++; return true; } });
  await run();
  assert.equal(row.reminderStatus, persistent ? "pending" : "dispatched");
  if (persistent) assert.ok((await readPendingReminders(workspaceDir, workspaceKey, agentId)).pending[id].dispatchedAt);
  t.mock.timers.tick(360000);
  await run();
  assert.equal(row.reminderStatus, "dispatched");
  assert.equal(sends, 1);
});

test("N31-2-4/5: filter inactive and Telegram-owned rows before the dispatch limit", async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({
    id: String(i), status: i < 50 ? "archived" : "active", sessionKey: "dm", remindAt: 1, reminderStatus: "scheduled",
  }));
  const table = {
    query() { return this; }, where(where) { this.filter = where; return this; }, limit(n) { this.max = n; return this; },
    async toArray() {
      const selected = this.filter.includes("status NOT IN") ? rows.slice(50) : rows;
      return selected.slice(0, this.max);
    },
  };
  const active = await listDueReminders({ table }, agentId, workspaceKey);
  assert.equal(active.length, 50);
  assert.equal(active[0].id, "50");
  table.max = undefined;
  const result = await runReminderDispatch({ table }, agentId, { workspaceDir: makeTempDir("due-"), workspaceKey,
    canDispatchReminder: (agent, row) => agent === agentId && row.id !== "100", dryRun: true });
  assert.equal(result.planned, 1);
});

test("N31-2-6: recover coalesced positions after the final checkpoint fails", async () => {
  let state = {}, updates = 0;
  const row = { id, memoryStrength: .5 };
  const db = { getById: async () => row, update: async (_, patch) => { updates++; Object.assign(row, patch); } };
  const store = {
    readRunState: () => state,
    readRetrievalLedger: () => [100, 200].map(timestamp => ({ id: String(timestamp), agentId, timestamp, selectedIds: [id] })),
    updateRunState(fn) {
      if (updates && !this.restarted) throw new Error("checkpoint failed");
      state = fn(state);
    },
  };
  await assert.rejects(processRetrievalLedger(db, store, { agentId }), /checkpoint failed/);
  assert.equal(row.retrievalCount, 2);
  store.restarted = true;
  const result = await processRetrievalLedger(db, store, { agentId });
  assert.equal(result.watermark, 200);
  assert.equal(updates, 1);
  assert.equal(row.retrievalCount, 2);
  assert.ok(!JSON.stringify(state).includes("pendingReinforcements"));
});

test("N31-2-7: cancellation waits for the current model call and records no decision", async () => {
  const workspaceDir = makeTempDir("cancel-");
  for (const n of [1, 2]) appendConflictLog(workspaceDir, { ...conflict, newText: String(n) });
  const controller = new AbortController();
  let calls = 0, settled = false;
  const run = runConflictResolver({ workspaceDir, signal: controller.signal, llmCfg: { model: "test" },
    callLlm: async (_, cfg) => {
      calls++;
      controller.abort();
      assert.equal(cfg.callContext.signal.aborted, true);
      await new Promise(resolve => setImmediate(resolve));
      settled = true;
      return JSON.stringify({ resolution: "keep_a", confidence: .99 });
    } });
  await assert.rejects(run, { name: "AbortError" });
  assert.equal(calls, 1);
  assert.ok(settled);
  assert.ok(!existsSync(join(workspaceDir, ".adaptive-learning", "conflict-resolved.jsonl")));
});
