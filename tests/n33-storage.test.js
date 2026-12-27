import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createUserLedgerMaintenance, logSelectedRetrievals } from "../engine/recall/namespace-recall.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { isSafeDuplicate, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { presentReminder, reservePendingReminder } from "../lib/reminder-store.js";
import { addPendingReminder, readPendingReminders } from "../lib/reminder-pending.js";
import { deliverReminderNudge } from "../lib/reminder-delivery.js";
import { liveGraphMemoryIds, pruneGraphEdges } from "../lib/memory-graph.js";
import { runReflectionJob } from "../lib/jobs/reflection-job.js";
import { recordFeedback } from "../lib/feedback-log.js";
import { appendConflictLog } from "../engine/commands/command-helpers.js";
import { runConflictResolver } from "../lib/jobs/conflict-resolver.js";
import { summarizeJobResultForLog } from "../lib/log-redact.js";

const agentId = "main", workspaceKey = "lab", id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {} };

test("N33-2-1/2 physical and logical partitions both govern retrieval maintenance", async () => {
  const workspaceDir = makeTempDir("ledger-");
  const memoryCtx = resolveMemoryRequestContext({ workspaceDir, agentId, channel: "telegram",
    accountId: "a", userId: "alice", chatKind: "private" });
  const createOwnerBoundNeoStore = p => createNeoStore(workspaceDir, p.key);
  const partitions = buildRemPartitions(memoryCtx);
  const row = (n, scope, source = agentId, ownerUserId = memoryCtx.userPrincipal) => ({
    id: n + id.slice(1), agentId: source, scope, ownerUserId, memoryStrength: .5,
  });
  const local = [row(1, "workspace"), row(2, "agent-private"), row(3, "user")];
  const shared = [row(4, "user", "peer"), row(5, "user", "peer", "other"), row(6, "user")];
  const database = rows => ({ init() {}, getById: async key => rows.find(r => r.id === key) });
  function createPartitionScopedDb(db, p, ctx) {
    assert.equal(ctx, memoryCtx);
    return {
      async getById(key) {
        const r = await db.getById(key);
        if (!r) return null;
        if (p.scope !== r.scope || p.agentId !== r.agentId || (p.scope === "user" && p.ownerUserId !== r.ownerUserId)) {
          throw Object.assign(new Error("mismatch"), { code: "PLUR1BUS_ACL_DENIED" });
        }
        return r;
      },
      async update(key, patch) { Object.assign(await this.getById(key), patch); },
    };
  }
  const tasks = [];
  const scheduleUserLedger = createUserLedgerMaintenance({
    runtimeScheduler: { enqueueCapture: (_, meta, fn) => tasks.push(fn) },
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) }, detachPostTurnWork: fn => fn,
    pool: { withWriteDb: (agent, fn) => fn(database(local)) },
    sharedMemoryPool: { withUserDb: (ctx, fn) => fn(database(shared)) }, createPartitionScopedDb, logger,
  });
  const store = createOwnerBoundNeoStore(partitions[0]);
  store.appendRetrievalLedger([{ timestamp: 100, agentId, workspaceKey: agentId, selectedIds: [id] }]);
  logSelectedRetrievals({ agentId, memoryCtx, createOwnerBoundNeoStore, scheduleUserLedger }, [
    ...local.map(entry => ({ entry, namespace: "private" })),
    ...shared.map(entry => ({ entry, namespace: "shared-user" })),
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(tasks.length, 3);
  for (const fn of tasks) assert.equal((await fn(new AbortController().signal)).failed, 0);
  const scoped = createPartitionScopedDb(database(local), partitions[0], memoryCtx);
  const daily = await processRetrievalLedger(scoped, store, { agentId, workspaceKey: agentId, logger });
  assert.equal(daily.failed, 0);
  assert.equal(daily.skippedInvalidIds, 1);
  assert.deepEqual(local.map(r => r.retrievalCount), [1, 1, 1]);
  assert.deepEqual(shared.map(r => r.retrievalCount), [1, undefined, 1]);
});

test("N33-2-3 string comparisons preserve inequality", () => {
  for (const op of ["=", "=="]) {
    const a = "Filter Status " + op + " offen", b = "Filter Status !" + op + " offen";
    assert.equal(isSafeDuplicate(a, b), false);
    assert.equal(validateMergedTextPreservesFacts(a, b, a), false);
  }
});

for (const local of [false, true]) test("N33-2-4/6 resume after queueing, local=" + local, async t => {
  const workspaceDir = makeTempDir("reservation-");
  const db = new MemoryDB(join(workspaceDir, "db"), 2);
  t.after(() => db.shutdown());
  const sessionKey = "agent:main:telegram:direct:12";
  const row = { id, text: "Test", vector: [1, 0], category: "fact", agentId, storedBy: agentId, workspaceKey,
    status: "active", memoryKind: "reminder", remindAt: 1, reminderStatus: "scheduled", sessionKey };
  await db.store(row);
  await reservePendingReminder(db, row, { external: true });
  await addPendingReminder(workspaceDir, workspaceKey, agentId, row);
  const prompt = () => deliverReminderNudge(db, { agentId, workspaceDir, workspaceKey, logger, hasInbound: true,
    hookCtx: { sessionKey }, memoryCtx: { sessionKey, agentId } });
  assert.equal(await prompt(), "");
  assert.equal(await presentReminder(db, id, "pending"), false);
  assert.ok((await readPendingReminders(workspaceDir, workspaceKey, agentId)).pending[id]);
  let sent = 0;
  const opts = { workspaceDir, workspaceKey, logger, deliveryMode: "host_callback", callApi: async () => ++sent };
  assert.equal((await runReminderDispatch(db, agentId, { ...opts, dryRun: true })).planned, 1);
  assert.equal(sent, 0);
  assert.equal(Number((await db.getById(id)).dispatchedAt), -1);
  if (local) opts.deliveryMode = "pending_only";
  await runReminderDispatch(db, agentId, opts);
  assert.equal(sent, local ? 0 : 1);
  if (local) assert.match(await prompt(), /Test/);
  assert.equal((await db.getById(id)).reminderStatus, local ? "presented" : "dispatched");
});

test("N33-2-5 late graph endpoints survive and incomplete reads never yield a partial set", async () => {
  const edges = [{ source: id, target: "legacy", strength: .8 }, { source: "gone", target: id, strength: 1 }];
  const table = { query() { return this; }, select() { return this; },
    async *execute() {
      yield [{ id, status: "active" }, { id: "gone", status: "deleted" }];
      if (this.fail) throw new Error("interrupted");
      yield [{ id: "legacy" }];
    } };
  const liveMemoryIds = await liveGraphMemoryIds(table, edges);
  assert.deepEqual(pruneGraphEdges(edges, { liveMemoryIds }).kept, [edges[0]]);
  table.fail = true;
  await assert.rejects(liveGraphMemoryIds(table, edges), /interrupted/);
});

test("N33-2-7 later feedback refreshes metrics without repeating reflection", async () => {
  const workspaceDir = makeTempDir("reflection-"), store = createNeoStore(workspaceDir, "turns");
  store.appendRetrievalLedger([{ agentId, sessionId: "sample", selectedIds: [id] }]);
  const run = () => runReflectionJob({ agentId, capturedSessionId: "sample", store, logger, workspaceDir });
  assert.ok((await run()).classification);
  recordFeedback(workspaceDir, "query", id, "positive", {}, { agentId });
  const next = await run();
  assert.equal(next.reason, "already_reflected");
  assert.equal(next.classification, undefined);
  const file = join(workspaceDir, ".adaptive-learning", "meta-cognition-metrics.json");
  assert.equal(JSON.parse(readFileSync(file, "utf8")).metrics.positive, 1);
});

for (const recover of [false, true]) test("N33-2-8 bounded retries distinguish model failure, recover=" + recover, async () => {
  const workspaceDir = makeTempDir("conflicts-");
  appendConflictLog(workspaceDir, { timestamp: new Date(1).toISOString(), existingMemoryId: id,
    existingText: "A", newText: "B", schemaVersion: 2 });
  let calls = 0;
  const run = () => runConflictResolver({ workspaceDir, agentId, llmCfg: { model: "test" }, logger,
    callLlm: async () => {
      if (++calls === 1) throw new Error("unavailable");
      return recover ? JSON.stringify({ resolution: "uncertain", technicalFailure: true }) : "{}";
    } });
  const first = summarizeJobResultForLog(await run());
  assert.equal(first.errors, 1);
  assert.equal(first.uncertain, 0);
  const second = await run();
  assert.equal(second.uncertain, recover ? 1 : 0);
  assert.equal(second.errors, recover ? 0 : 1);
  await run();
  await run();
  assert.equal(calls, recover ? 2 : 3);
});
