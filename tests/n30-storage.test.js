import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { appendConflictLog } from "../engine/commands/command-helpers.js";
import { runConflictResolver } from "../lib/jobs/conflict-resolver.js";
import { findResolvableConflict, resolutionApplyText } from "../lib/jobs/apply-conflict-resolution.js";
import { logReconsolidationEvent } from "../lib/safe-update.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { logSelectedRetrievals } from "../engine/recall/namespace-recall.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { readPendingReminders } from "../lib/reminder-pending.js";
import { TimeoutError } from "../lib/with-timeout.js";

const id = "11111111-1111-4111-8111-111111111111";
const agentId = "main";
const workspaceKey = "workspace:v1:lab";

test("N30-2-1: the final retrieval goes to each selected nightly partition", () => {
  const events = new Map();
  const memoryCtx = {
    agentId, workspaceIdentity: workspaceKey, userPrincipal: "user:v1:" + "a".repeat(64),
    workspaceAliases: { paths: [], aliases: [{ alias: "lab", workspaceKey: "lab" }] },
  };
  const createOwnerBoundNeoStore = p => ({ appendRetrievalLedger([row]) { events.set(p.scope, row); } });
  logSelectedRetrievals({ agentId, memoryCtx, createOwnerBoundNeoStore, query: "private" }, [
    { entry: { id }, namespace: "private" },
    { entry: { id: "shared" }, namespace: "shared-workspace" },
    { entry: { id: "user" }, namespace: null },
  ], new Map([["user", "shared-user"]]));
  for (const [scope, key, selected] of [
    ["agent-private", agentId, id], ["workspace", workspaceKey, "shared"], ["user", memoryCtx.userPrincipal, "user"],
  ]) {
    const event = events.get(scope);
    assert.deepEqual(event.selectedIds, [selected]);
    assert.equal(event.resultsCount, 1);
    assert.equal(event.workspaceKey, key);
    assert.equal(event.query, undefined);
  }
});

test("N30-2-2/7/8: conflicts use full evidence, skip unreadable entries and deduplicate by input", async () => {
  const dir = makeTempDir("conflicts-");
  const original = { timestamp: new Date(1).toISOString(), newMemoryId: null, existingMemoryId: id,
    existingText: "a".repeat(220), newText: "b".repeat(220), schemaVersion: 2 };
  const run = () => runConflictResolver({ workspaceDir: dir, maxConflicts: 1, llmCfg: { model: "test" },
    callLlm: async () => JSON.stringify({ resolution: "keep_b", confidence: .98 }) });
  mkdirSync(join(dir, ".adaptive-learning"));
  const file = join(dir, ".adaptive-learning", "conflict-log.jsonl");
  writeFileSync(file, JSON.stringify({ timestamp: original.timestamp, evidenceId: id }) + "\n");
  appendConflictLog(dir, original);
  const first = await run();
  assert.equal(first.missingEvidence, 1);
  assert.equal(first.resolved, 1);
  assert.equal((await run()).resolved, 0);
  appendConflictLog(dir, { ...original, newText: "c".repeat(220) });
  assert.equal((await run()).resolved, 1);
  assert.equal(resolutionApplyText(findResolvableConflict(dir, id)), "c".repeat(220));
  assert.equal(resolutionApplyText({ original, resolution: "keep_a" }), "");
  assert.equal(resolutionApplyText({ original: { newText: "x".repeat(200) }, resolution: "keep_b" }), "");
  assert.doesNotMatch(readFileSync(file, "utf8"), /cccccccc/);
});

test("N30-2-3: event metadata keeps the idempotency key and omits correction text", async () => {
  const events = [];
  await logReconsolidationEvent({ appendReconsolidationEvents: rows => events.push(...rows) },
    { id, idempotencyKey: "same", updateEvidence: "private correction" });
  assert.equal(events[0].idempotencyKey, "same");
  assert.doesNotMatch(JSON.stringify(events), /private correction/);
});

test("N30-2-4: unreadable progress stops reinforcement before writing", async () => {
  const store = createNeoStore(makeTempDir("state-"), "lab");
  store.appendRetrievalLedger([{ id, agentId, selectedIds: [id], timestamp: 100 }]);
  writeFileSync(store.paths.runs, "{");
  let writes = 0;
  const db = { getById: async () => ({ id }), update: async () => { writes++; } };
  await assert.rejects(processRetrievalLedger(db, store, { agentId }));
  assert.equal(writes, 0);
});

test("N30-2-5: delayed retrieval cannot rewind decay or later reinforcement", async () => {
  const store = createNeoStore(makeTempDir("state-"), "lab");
  store.appendRetrievalLedger([{ id, agentId, selectedIds: [id], timestamp: 100 }]);
  const row = { id, memoryStrength: .5, lastDynamicsAt: 300, lastRetrievedAt: 200, lastStrengthenedAt: 200 };
  const db = { getById: async () => row, update: async (_, patch) => Object.assign(row, patch) };
  await processRetrievalLedger(db, store, { agentId });
  assert.equal(row.retrievalCount, 1);
  assert.equal(row.lastDynamicsAt, 300);
  assert.equal(row.lastRetrievedAt, 200);
  assert.equal(row.lastStrengthenedAt, 200);
});

test("N30-2-6: restore a pending claim without a second dispatch", async () => {
  const workspaceDir = makeTempDir("pending-");
  let writes = 0;
  const table = {
    query() { return this; }, where(where) { this.filter = where; return this; }, limit() { return this; },
    async toArray() { return this.filter.includes("reminderStatus = 'pending'")
      ? [{ id, text: "pending", remindAt: 1, reminderStatus: "pending" }] : []; },
    async update() { writes++; },
  };
  const result = await runReminderDispatch({ table }, agentId, { workspaceDir, workspaceKey });
  assert.equal(result.dispatched, 0);
  assert.equal(writes, 0);
  assert.equal((await readPendingReminders(workspaceDir, workspaceKey, agentId)).pending[id].id, id);
});

test("N30-2-9: late dispatch receipt counts once and does not trigger a retry", async () => {
  const workspaceDir = makeTempDir("late-");
  const statuses = [];
  const table = {
    query() { return this; }, where() { return this; }, limit() { return this; },
    async toArray() { return [{ id, text: "late", remindAt: 1 }]; },
    async update({ values }) {
      if (values.reminderStatus) statuses.push(values.reminderStatus);
      if (statuses.length === 2) throw new TimeoutError("MemoryDB.reminder.dispatched", 1, Promise.resolve({ rowsUpdated: 1 }));
      return { rowsUpdated: 1 };
    },
  };
  const result = await runReminderDispatch({ table }, agentId, { workspaceDir, workspaceKey,
    deliveryMode: "host_callback", callApi: async () => true });
  assert.equal(result.dispatched, 1);
  assert.equal(result.failed, 0);
  assert.deepEqual(statuses, ["pending", "dispatched"]);
});
