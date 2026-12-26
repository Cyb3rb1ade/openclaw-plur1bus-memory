import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { hasMeaningfulDifference, isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { beginExternalReminder, reservePendingReminder } from "../lib/reminder-store.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createUserLedgerMaintenance, logSelectedRetrievals } from "../engine/recall/namespace-recall.js";
import { runReflectionJob } from "../lib/jobs/reflection-job.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { executeCompactionMergeAction } from "../lib/jobs/memory-compaction.js";
import { summarizeJobResultForLog } from "../lib/log-redact.js";

const agentId = "main", workspaceKey = "lab", id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {} };

test("N32-2-1 preserves technical signs and direction across dedupe and synthesis", () => {
  for (const [a, b] of [["Projekt C++", "Projekt C#"], ["Flow A → B", "Flow A ← B"], ["A -> B", "A <- B"]]) {
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(hasMeaningfulDifference(a, b), true);
    assert.equal(validateMergedTextPreservesFacts(a, b, a), false);
    assert.equal(isSafeDuplicate(a, a + "."), true);
  }
});

test("N32-2-3 only resumes external reservations before send start", async t => {
  const workspaceDir = makeTempDir("delivery-");
  const db = new MemoryDB(join(workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  const row = { id, text: "Test", vector: [1, 0], category: "fact", agentId, storedBy: agentId, workspaceKey,
    status: "active", memoryKind: "reminder", remindAt: 1, reminderStatus: "scheduled" };
  const started = id.replace(/^1/, "2"), legacy = id.replace(/^1/, "3");
  for (const key of [id, started, legacy]) {
    await db.store({ ...row, id: key, reminderStatus: key === legacy ? "pending" : "scheduled" });
    if (key !== legacy) assert.ok(await reservePendingReminder(db, { ...row, id: key }, { external: true }));
  }
  assert.equal(await beginExternalReminder(db, started, 1), true);
  const sent = [];
  const result = await runReminderDispatch(db, agentId, { workspaceDir, workspaceKey, logger,
    deliveryMode: "host_callback", callApi: async payload => { sent.push(payload.reminder.id); return true; } });
  assert.equal(result.dispatched, 1, JSON.stringify(result));
  assert.deepEqual(sent, [id]);
  assert.equal((await db.getById(id)).reminderStatus, "dispatched");
  assert.equal(await beginExternalReminder(db, started, 1), false);
});

test("N32-2-5 relates partition hits to the session without storing the raw identifier", async () => {
  const root = makeTempDir("reflection-"), sessionId = "session-sample";
  const memoryCtx = resolveMemoryRequestContext({ agentId, workspaceKey, sessionId });
  const store = createNeoStore(root, "turns");
  const createOwnerBoundNeoStore = p => createNeoStore(root, p.key);
  const retrievalStores = buildRemPartitions(memoryCtx).map(createOwnerBoundNeoStore);
  const reflect = () => runReflectionJob({ agentId, capturedSessionId: sessionId, store, logger, retrievalStores, workspaceDir: root });
  store.appendRetrievalLedger([{ agentId, selectedIds: [id] }]);
  const missing = await reflect();
  assert.equal(missing.reason, "no_retrieval_measurement");
  assert.equal(missing.ok, true);
  assert.equal(missing.classification, undefined);
  assert.ok(existsSync(join(root, ".adaptive-learning", "meta-cognition-metrics.json")));
  assert.deepEqual(store.readBehaviorCards(20, { requesterAgentId: agentId }), []);
  const hits = Array.from({ length: 4 }, (_, n) => ({ entry: { id: String(n) }, namespace: "shared-workspace" }));
  logSelectedRetrievals({ agentId, memoryCtx, createOwnerBoundNeoStore }, hits);
  logSelectedRetrievals({ agentId, memoryCtx: { ...memoryCtx, sessionId: "other" }, createOwnerBoundNeoStore }, [...hits, ...hits]);
  const entries = retrievalStores.flatMap(s => s.readRetrievalLedger());
  assert.equal(entries.length, 2);
  assert.equal(JSON.stringify(entries).includes(sessionId), false);
  assert.equal((await reflect()).classification, "balanced");
  assert.equal((await reflect()).reason, "already_reflected");
});

test("N32-2-6 the next proved user context drains its own journal exactly once", async () => {
  const workspaceDir = makeTempDir("recall-");
  const base = { workspaceDir, agentId, channel: "telegram", accountId: "a" };
  const memoryCtx = resolveMemoryRequestContext({ ...base, userId: "alice", chatKind: "private" });
  const cron = resolveMemoryRequestContext(base);
  const user = buildRemPartitions(memoryCtx).find(p => p.scope === "user");
  assert.ok(user);
  assert.equal(buildRemPartitions(cron).some(p => p.scope === "user"), false);
  const row = { id, memoryStrength: .5 };
  const db = { init: async () => {}, getById: async () => row, update: async (_, patch) => Object.assign(row, patch) };
  const createOwnerBoundNeoStore = p => createNeoStore(workspaceDir, p.key);
  const tasks = [];
  const scheduleUserLedger = createUserLedgerMaintenance({
    runtimeScheduler: { enqueueCapture: (_, meta, fn) => { assert.equal(meta.background, true); tasks.push(fn); } },
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) }, detachPostTurnWork: fn => fn,
    sharedMemoryPool: { withUserDb: (ctx, fn) => { assert.equal(ctx, memoryCtx); return fn(db); } },
    createPartitionScopedDb: (raw, p) => { assert.equal(p.ownerUserId, memoryCtx.userPrincipal); return raw; }, logger,
  });
  const params = { agentId, memoryCtx, createOwnerBoundNeoStore };
  logSelectedRetrievals(params, [{ entry: { id }, namespace: "shared-user" }]);
  for (const ctx of [cron, resolveMemoryRequestContext({ ...base, userId: "bob" })]) {
    scheduleUserLedger(ctx, user, createOwnerBoundNeoStore(user));
  }
  assert.equal(tasks.length, 0);
  for (let i = 0; i < 2; i++) logSelectedRetrievals({ ...params, scheduleUserLedger }, []);
  assert.equal(tasks.length, 2);
  const runs = await Promise.all(tasks.map(fn => fn(new AbortController().signal)));
  assert.equal(runs.reduce((sum, r) => sum + r.processed, 0), 1);
  assert.equal(row.retrievalCount, 1);
});

test("N32-2-7 checkpoint failure survives the reduced cron report", async () => {
  let state = {}, updates = 0;
  const db = { init: async () => {}, isAvailable: async () => false,
    getById: async () => ({ id, memoryStrength: .5 }), update: async () => { updates++; } };
  const neoStore = { readRunState: () => state,
    readRetrievalLedger: () => [{ id, agentId, workspaceKey, timestamp: 100, selectedIds: [id] }],
    updateRunState(fn) {
      if (updates) throw new Error("checkpoint failed");
      state = fn(state);
    },
  };
  const result = await runConsolidation(db, agentId, { workspaceDir: makeTempDir("daily-"), workspaceKey, neoStore, logger });
  assert.equal(updates, 1);
  assert.deepEqual(summarizeJobResultForLog(result).dynamicsLedger,
    { processed: null, failed: 1, watermark: null, reason: "ledger_processing_failed" });
});

test("N32-2-2 a historical merge missing a date cannot archive either source", async () => {
  const short = { id, text: "Projekt Alpha", sourceMessageRole: "user", status: "active", agentId, scope: "agent-private" };
  const long = { ...short, id: id.replace(/^1/, "2"), text: short.text + " Detail".repeat(300) + ". Abgabe am 15." };
  const result = await executeCompactionMergeAction({}, { id, targetId: long.id, mergedText: "Projekt Alpha Detail" },
    new Map([[id, short], [long.id, long]]), logger, makeTempDir("lossy-"));
  assert.equal(result.error, "merge_sources_blocked");
  assert.equal(result.added, false);
  assert.deepEqual(result.archived, []);
});
