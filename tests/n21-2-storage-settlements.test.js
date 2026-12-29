/**
 * Regression tests for Fix-Runde 10 Area 2 (N20-2-8, N21-2-1 .. N21-2-8).
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { makeTempDir } from "./helpers/temp-dir.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { executeCompactionMergeAction } from "../lib/jobs/memory-compaction.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { detectConflicts, ensureSharedMemoryColumns, resolveConflict, storeSharedMemory } from "../lib/shared-memory.js";
import { applyDailyDecayToAll, buildBatchDecaySql } from "../lib/jobs/memory-dynamics-maintenance.js";
import { collectActiveMemories } from "../lib/jobs/gc-job.js";
import { buildEdgesForSession } from "../lib/memory-graph.js";
import { forgetCard } from "../lib/telegram-commands/memory-edit.js";
import { queryMemoryDbCandidates } from "../lib/telegram-commands/memory-query.js";
import { createRebindLedger, rebindLockPath } from "../engine/memory-ops/rebind-ledger.js";
import { runReminderDispatch } from "../lib/jobs/reminder-dispatch.js";
import { saveReminder } from "../lib/reminder-store.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { embeddingIdentity } from "../lib/providers/embedding-identity.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTimeout(label, settlement, extra = {}) {
  const err = new TimeoutError(label, 100);
  err.settlement = settlement;
  Object.assign(err, extra);
  return err;
}

describe("N21-2-1 / N20-2-8: executeCompactionMergeAction timeout settlement and restrict handling", () => {
  const idA = randomUUID();
  const idB = randomUUID();
  const baseRow = (id, text) => ({
    id,
    text,
    summary: text,
    category: "fact",
    type: "fact",
    importance: 0.7,
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    origin: "dm",
    sourceMessageRole: "user",
    status: "active",
    createdAt: Date.now() - 10_000,
    vector: [0.1, 0.2, 0.3],
    sensitivity: "banal",
    sensitivitySource: "rules",
  });

  it("reports merge_add_failed (added: false) when timed-out MemoryDB.store rejects late", async () => {
    const d = deferred();
    const rowA = baseRow(idA, "Alpha fact");
    const rowB = baseRow(idB, "Alpha fact updated");
    const memoryMap = new Map([[idA, rowA], [idB, rowB]]);
    let verifyCalled = false;

    const p = executeCompactionMergeAction(
      { update: async () => ({ rowsUpdated: 2 }) },
      { type: "merge", id: idA, targetId: idB, mergedText: "Alpha fact updated completely" },
      memoryMap,
      { warn() {}, info() {}, debug() {} },
      null,
      null,
      {
        preparedVector: [0.1, 0.2, 0.3],
        store: async () => { throw makeTimeout("MemoryDB.store", d.promise); },
        verifyReplacement: async () => { verifyCalled = true; return false; },
      },
    );

    d.reject(new Error("late native write failure"));
    const res = await p;
    assert.equal(res.ok, false);
    assert.equal(res.added, false);
    assert.equal(res.error, "merge_add_failed");
    assert.equal(verifyCalled, false);
  });

  it("waits for restrict timeout settlement and still reports added: true / merge_sources_changed", async () => {
    const d = deferred();
    let settled = false;
    d.promise.finally(() => { settled = true; });
    const rowA = baseRow(idA, "Alpha fact");
    const rowB = baseRow(idB, "Alpha fact updated");
    const memoryMap = new Map([[idA, rowA], [idB, rowB]]);

    let afterStore = false;
    const sensitivityStore = {
      lookup() {
        return afterStore
          ? { sensitivity: "confidential", source: "llm" }
          : { sensitivity: "banal", source: "rules" };
      },
    };

    const runPromise = executeCompactionMergeAction(
      { update: async () => ({ rowsUpdated: 2 }) },
      { type: "merge", id: idA, targetId: idB, mergedText: "Alpha fact updated completely" },
      memoryMap,
      { warn() {}, info() {}, debug() {} },
      null,
      null,
      {
        preparedVector: [0.1, 0.2, 0.3],
        sensitivityStore,
        store: async () => { afterStore = true; return { ok: true }; },
        verifyReplacement: async () => true,
        restrict: async () => { throw makeTimeout("MemoryDB.update", d.promise); },
      },
    );

    let finished = false;
    runPromise.then(() => { finished = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(finished, false, "must wait for restrict timeout settlement");
    d.resolve();
    const res = await runPromise;
    assert.equal(settled, true);
    assert.equal(res.ok, false);
    assert.equal(res.added, true);
    assert.equal(res.error, "merge_sources_changed");
  });

  it("waits for lookup and revalidate timeout settlements before returning", async () => {
    const dLookup = deferred();
    const rowA = baseRow(idA, "Alpha fact");
    const rowB = baseRow(idB, "Alpha fact updated");
    const memoryMap = new Map([[idA, rowA], [idB, rowB]]);

    let lookupDone = false;
    const p1 = executeCompactionMergeAction(
      { update: async () => ({ rowsUpdated: 2 }) },
      { type: "merge", id: idA, targetId: idB, mergedText: "Alpha fact updated completely" },
      memoryMap,
      { warn() {}, info() {}, debug() {} },
      null,
      null,
      {
        preparedVector: [0.1, 0.2, 0.3],
        lookup: async () => { throw makeTimeout("MemoryDB.getById", dLookup.promise); },
        store: async () => ({ ok: true }),
        verifyReplacement: async () => true,
      },
    );
    p1.then(() => { lookupDone = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(lookupDone, false);
    dLookup.resolve(null);
    const r1 = await p1;
    assert.equal(r1.ok, false);
    assert.equal(r1.added, false);

    const dReval = deferred();
    let revalDone = false;
    const p2 = executeCompactionMergeAction(
      { update: async () => ({ rowsUpdated: 2 }) },
      { type: "merge", id: idA, targetId: idB, mergedText: "Alpha fact updated completely" },
      memoryMap,
      { warn() {}, info() {}, debug() {} },
      null,
      null,
      {
        preparedVector: [0.1, 0.2, 0.3],
        store: async () => ({ ok: true }),
        verifyReplacement: async () => true,
        revalidate: async () => { throw makeTimeout("MemoryDB.revalidate", dReval.promise); },
      },
    );
    p2.then(() => { revalDone = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(revalDone, false);
    dReval.resolve(false);
    const r2 = await p2;
    assert.equal(r2.ok, false);
    assert.equal(r2.added, true);
    assert.equal(r2.error, "merge_archive_failed");
  });
});

describe("N21-2-2: BigInt createdAt sorting in memory-query and shared-memory", () => {
  it("sorts BigInt createdAt rows of a /memory time range without TypeError", async () => {
    const now = Date.now();
    const rows = [
      { id: randomUUID(), text: "older fact", summary: "older", createdAt: BigInt(now - 5_000), status: "active", scope: "agent-private", agentId: "main" },
      { id: randomUUID(), text: "newer fact", summary: "newer", createdAt: BigInt(now - 1_000), status: "active", scope: "agent-private", agentId: "main" },
    ];
    const table = {
      query: () => ({
        where() { return this; },
        select() { return this; },
        async toArray() { return rows; },
      }),
    };
    const cards = await queryMemoryDbCandidates({ init: async () => true, table }, { mode: "time", range: { from: now - 10_000, to: now } }, null, { agentId: "main" }, { now });
    assert.deepEqual(cards.map((card) => card.text), ["newer fact", "older fact"]);
    assert.equal(typeof cards[0].createdAt, "number");
  });

  it("handles BigInt createdAt in detectConflicts and resolveConflict", () => {
    const m1 = { id: "1", text: "deploy port is 8080 on host alpha", summary: "a", category: "fact", createdAt: 1700000001000n };
    const m2 = { id: "2", text: "deploy port is 8081 on host alpha", summary: "b", category: "fact", createdAt: 1700000005000n };
    const m3 = { id: "3", text: "deploy port is 8082 on host alpha", summary: "c", category: "fact", createdAt: 1700000003000n };
    const conflicts = detectConflicts([m1, m2, m3], { maxCandidates: 2 });
    assert.ok(Array.isArray(conflicts));
    const resolved = resolveConflict({ entries: [m1, m2] }, "latest-wins");
    assert.equal(resolved.winner.id, "2");
    assert.equal(resolved.loser.id, "1");
  });
});

describe("N21-2-3: emotion-refine preserves sensitivity on non-schema update errors and awaits settlement", () => {
  it("does not strip sensitivity on TimeoutError or transient update errors", async () => {
    const d = deferred();
    let settled = false;
    d.promise.finally(() => { settled = true; });
    const updatePatches = [];
    const row = {
      id: randomUUID(),
      text: "Private medical record",
      category: "fact",
      importance: 0.5,
      emotionStatus: "pending",
      importanceStatus: "pending",
      status: "active",
      createdAt: Date.now() - 1000,
    };
    const fakeAgentDb = {
      schemaFieldNames: new Set(["id", "emotionStatus", "importanceStatus", "sensitivity", "sensitivitySource"]),
      async init() { return true; },
      table: {
        query: () => ({
          where() { return this; },
          limit() { return this; },
          async toArray() { return [row]; },
        }),
      },
      async update(_id, patch) {
        updatePatches.push(patch);
        throw makeTimeout("MemoryDB.update", d.promise);
      },
    };
    const runInternalJob = createInternalJobBodies({
      host: {
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        config: () => ({}),
      },
      pool: {
        async withDb(_agent, fn) { return await fn(fakeAgentDb); },
      },
      cfg: { emotionRefine: { enabled: true } },
      EMOTION_REFINE_DEADLINE_MS: 30_000,
      EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES: 3,
      EMOTION_REFINE_MAX_ROWS: 10,
      EMOTION_REFINE_ROW_RETRY_MS: 60_000,
      emotionRefineRowFailures: new Map(),
      flashbulbEncodingEnabled: false,
      formatJsonCommandResult: (x) => ({ text: JSON.stringify(x) }),
      encodingCallLlm: async () => JSON.stringify({
        valence: "neutral",
        intensity: 0.4,
        dominant: "neutral",
        importance: 0.8,
        sensitivity: "confidential",
      }),
    });
    const runPromise = runInternalJob("emotion-refine", {
      input: { commandCtx: { agentId: "main", workspaceDir: makeTempDir("n21-2-3-ws-") }, memoryCtx: {} },
      skip: (_r, reply) => reply,
    });
    let rejected = false;
    const settledPromise = runPromise.catch((err) => { rejected = true; return err; });
    await new Promise((r) => setImmediate(r));
    assert.equal(rejected, false, "must await timeout settlement before failing");
    d.resolve();
    const err = await settledPromise;
    assert.equal(settled, true);
    assert.ok(err instanceof TimeoutError);
    assert.equal(updatePatches.length, 1, "must never retry without sensitivity on TimeoutError");
    assert.equal(updatePatches[0].sensitivity, "confidential");
  });
});

describe("N21-2-4: decay signal abort, Map fields in decayPartitionWhere, and gc scan signal abort", () => {
  it("respects Map fields in buildBatchDecaySql (omits missing workspaceKey column)", () => {
    const fields = new Map([["scope", "utf8"], ["workspaceId", "utf8"]]);
    const sql = buildBatchDecaySql({
      partition: { scope: "workspace", workspaceIdentity: "ws-1" },
      fields,
      now: 1700000000000,
    });
    assert.match(sql.where, /workspaceId = 'ws-1'/);
    assert.doesNotMatch(sql.where, /workspaceKey/);
  });

  it("stops applyDailyDecayToAll and collectActiveMemories when signal aborts", async () => {
    const controller = new AbortController();
    let updated = 0;
    const rows = [
      { id: randomUUID(), status: "active", scope: "agent-private", agentId: "main", memoryStrength: 0.8, halfLifeDays: 14, lastAccessedAt: Date.now() - 86400000 * 2 },
      { id: randomUUID(), status: "active", scope: "agent-private", agentId: "main", memoryStrength: 0.8, halfLifeDays: 14, lastAccessedAt: Date.now() - 86400000 * 2 },
    ];
    const db = {
      table: {
        schema: async () => ({ fields: [{ name: "scope" }, { name: "agentId" }] }),
        query: () => ({
          limit() { return this; },
          where() { return this; },
          offset() { return this; },
          async toArray() { return rows; },
        }),
      },
      async update() {
        updated += 1;
        controller.abort();
      },
    };
    const res = await applyDailyDecayToAll(db, { signal: controller.signal, logger: { info() {}, warn() {}, debug() {}, error() {} } });
    assert.equal(updated, 1);
    assert.equal(res.truncated, true);

    const gcController = new AbortController();
    let batchesRead = 0;
    const gcDb = {
      async *scanCollectableBatches() {
        batchesRead += 1;
        gcController.abort();
        yield [{ id: "1" }];
        batchesRead += 1;
        yield [{ id: "2" }];
      },
    };
    const collected = await collectActiveMemories(gcDb, { signal: gcController.signal });
    assert.equal(collected.length, 0);
    assert.equal(batchesRead, 1);
  });
});

describe("N21-2-5: buildEdgesForSession exposes vectorSearch timeout settlement without blocking", () => {
  it("reports TimeoutError.settlement via onTimeoutSettlement while returning promptly", async () => {
    const d = deferred();
    const settlements = [];
    const fakeTable = {
      vectorSearch: () => ({
        limit() { return this; },
        toArray() { return Promise.reject(makeTimeout("memory-graph.vectorSearch", d.promise)); },
      }),
    };
    const edges = await buildEdgesForSession(
      [{ id: randomUUID(), text: "hello world", vector: [0.1, 0.2], scope: "agent-private", agentId: "main", storedBy: "main", status: "active", createdAt: Date.now() }],
      [],
      fakeTable,
      null,
      {
        requestContext: resolveMemoryRequestContext({ agentId: "main" }),
        onTimeoutSettlement: (s) => settlements.push(s),
      },
    );
    assert.deepEqual(edges, []);
    assert.equal(settlements.length, 1);
    assert.equal(settlements[0], d.promise);
    d.resolve([]);
  });
});

describe("N21-2-6: locks, queues and leases wait for TimeoutError.settlement", () => {
  it("storeSharedMemory runKeyed holds idempotency queue until timed-out store settles", async () => {
    const d = deferred();
    let firstSettled = false;
    let secondStarted = false;
    d.promise.finally(() => { firstSettled = true; });
    const source = { id: randomUUID(), text: "shared fact", summary: "shared fact", category: "fact", agentId: "main" };
    let storeAttempt = 0;
    const makeDb = () => ({
      vectorDim: 3,
      async init() { return true; },
      table: {
        schema: async () => ({
          fields: [
            { name: "text", type: "utf8" },
            { name: "agentId", type: "utf8" },
            { name: "workspaceId", type: "utf8" },
            { name: "sourceMemoryId", type: "utf8" },
            { name: "sourceAgentId", type: "utf8" },
            { name: "shareIdempotencyKey", type: "utf8" },
            { name: "shareProvenance", type: "utf8" },
            { name: "vector", type: { listSize: 3 } },
          ],
        }),
        query: () => ({
          where() { return this; },
          limit() { return this; },
          async toArray() {
            if (storeAttempt === 1) {
              secondStarted = true;
              assert.equal(firstSettled, true, "second call must wait until first timeout settles");
              return [{ id: "existing-id", shareIdempotencyKey: "k" }];
            }
            return [];
          },
        }),
      },
      async store() {
        storeAttempt += 1;
        throw makeTimeout("MemoryDB.store", d.promise);
      },
    });
    const db = makeDb();
    const p1 = storeSharedMemory(
      db, source, { workspaceIdentity: "ws-1" },
      { targetScope: "workspace", vector: [0.1, 0.2, 0.3], sourceAgentId: "main" },
    ).catch((err) => err);
    const p2 = storeSharedMemory(
      db, source, { workspaceIdentity: "ws-1" },
      { targetScope: "workspace", vector: [0.1, 0.2, 0.3], sourceAgentId: "main" },
    );
    const err1 = await p1;
    assert.ok(err1 instanceof TimeoutError);
    await new Promise((r) => setImmediate(r));
    assert.equal(secondStarted, false, "second keyed call must not start before first settlement");
    d.resolve();
    const res2 = await p2;
    assert.equal(secondStarted, true);
    assert.equal(res2.ok, true);
  });

  it("ensureSharedMemoryColumns awaits timeout settlement", async () => {
    const d1 = deferred();
    let s1 = false;
    d1.promise.finally(() => { s1 = true; });
    let raceReadAfterSettle = false;
    const db1 = {
      async init() { return true; },
      table: {
        schema: async () => {
          if (s1) raceReadAfterSettle = true;
          return {
            fields: [
              { name: "text", type: "utf8" },
              { name: "agentId", type: "utf8" },
              { name: "workspaceId", type: "utf8" },
              ...(s1 ? [
                { name: "sourceMemoryId", type: "utf8" },
                { name: "sourceAgentId", type: "utf8" },
                { name: "shareIdempotencyKey", type: "utf8" },
                { name: "shareProvenance", type: "utf8" },
              ] : []),
            ],
          };
        },
        addColumns: async () => { throw makeTimeout("addColumns", d1.promise); },
      },
    };
    const colPromise = ensureSharedMemoryColumns(db1);
    await new Promise((r) => setImmediate(r));
    assert.equal(raceReadAfterSettle, false);
    d1.resolve();
    assert.equal(await colPromise, true);
    assert.equal(raceReadAfterSettle, true);
  });

  it("forgetCard awaits getCard TimeoutError settlement before returning", async () => {
    const d = deferred();
    let settled = false;
    d.promise.finally(() => { settled = true; });
    const fakeDb = {
      async getCard() { throw makeTimeout("db-adapter.getCard", d.promise); },
    };
    const p = forgetCard(fakeDb, "main", randomUUID(), {
      baseDbPath: makeTempDir("n21-2-6-forget-"),
      logger: { warn() {}, info() {}, debug() {}, error() {} },
    });
    let done = false;
    p.then(() => { done = true; });
    await new Promise((r) => setImmediate(r));
    assert.equal(done, false);
    d.resolve();
    const res = await p;
    assert.equal(settled, true);
    assert.equal(res.ok, false);
    assert.equal(res.code, "storage");
  });

  it("rebind ledger withLock retains lock until TimeoutError.settlement completes", async () => {
    const baseDbPath = makeTempDir("n21-2-6-rebind-");
    const ledger = createRebindLedger({ baseDbPath });
    const d = deferred();
    const p = ledger.withLock({ exclusive: true }, async () => {
      throw makeTimeout("MemoryDB.update", d.promise);
    }).catch((err) => err);
    await new Promise((r) => setImmediate(r));
    assert.equal(existsSync(rebindLockPath(baseDbPath)), true, "exclusive lock must remain held until settlement");
    d.resolve();
    const err = await p;
    assert.ok(err instanceof TimeoutError);
    assert.equal(existsSync(rebindLockPath(baseDbPath)), false);
  });

  it("runReminderDispatch retains job lock until db.init TimeoutError.settlement completes", async () => {
    const ws = makeTempDir("n21-2-6-rem-");
    mkdirSync(join(ws, "locks"), { recursive: true });
    const d = deferred();
    const lockFile = join(ws, "locks", "reminder-dispatch-main.lock");
    const p = runReminderDispatch(
      { init: async () => { throw makeTimeout("MemoryDB.init", d.promise); } },
      "main",
      {
        workspaceKey: "ws",
        workspaceDir: ws,
        logger: { warn() {}, info() {}, debug() {}, error() {} },
      },
    ).catch((err) => err);
    await new Promise((r) => setImmediate(r));
    assert.equal(existsSync(lockFile), true, "job lock must stay held while db.init settles");
    d.resolve();
    const err = await p;
    assert.ok(err instanceof TimeoutError);
    assert.equal(existsSync(lockFile), false);
  });

  it("db-adapter optimizeTable keeps lock until timed-out table.stats() settles", async () => {
    const d = deferred();
    let statsSettled = false;
    d.promise.finally(() => { statsSettled = true; });
    let optimizeCalls = 0;
    const fakeTable = {
      stats() {
        return Promise.reject(makeTimeout("db-adapter.stats:main", d.promise));
      },
      async optimize() {
        optimizeCalls += 1;
        return { compaction: { filesRemoved: 0 } };
      },
    };
    const adapter = createDbAdapter({
      basePath: makeTempDir("n21-2-6-opt-"),
      getTable: async () => fakeTable,
      logger: { warn() {}, info() {}, debug() {}, error() {} },
    });
    const res1 = await adapter.optimizeTable("main", { crossProcessLock: false });
    assert.equal(res1.ok, true);
    assert.equal(optimizeCalls, 1);
    let secondRanBeforeSettle = false;
    const res2Promise = adapter.optimizeTable("main", { crossProcessLock: false, ifBusy: "skip" }).then((r) => {
      if (!statsSettled) secondRanBeforeSettle = true;
      return r;
    });
    const r2 = await res2Promise;
    assert.equal(r2.busy, true, "lock must stay busy while stats settlement is pending");
    assert.equal(secondRanBeforeSettle, true);
    d.resolve();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    const r3 = await adapter.optimizeTable("main", { crossProcessLock: false, ifBusy: "skip" });
    assert.equal(r3.ok, true);
  });
});

describe("N21-2-7: saveReminder rejects fulfilled pre-insert TimeoutError", () => {
  it("rethrows pre-insert TimeoutError even when its settlement fulfills", async () => {
    const db = {
      table: {
        query: () => ({
          where() { return this; },
          limit() { return this; },
          async toArray() { return []; },
        }),
      },
      async store() {
        throw makeTimeout("MemoryDB.checkSchemaRow", Promise.resolve([]), { preInsert: true });
      },
    };
    await assert.rejects(
      () => saveReminder(db, {
        text: "Call Bob",
        remindAt: Date.now() + 60_000,
        agentId: "main",
        workspaceKey: "ws",
        vector: [0.1, 0.2],
        waitForQuestionWrite: async () => ({ waited: true, status: "fulfilled" }),
      }),
      (err) => err instanceof TimeoutError && err.preInsert === true,
    );
  });
});

describe("N21-2-8: MemoryDB.init tracks _embedding_identity handle and defers metadata close on read timeout", () => {
  it("defers metadata.close() until MemoryDB.identity.read settlement completes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const dbDir = makeTempDir("n21-2-8-mdb-");
    const dRead = deferred();
    let closedBeforeSettle = false;
    let closedCount = 0;
    let readSettled = false;
    const identity = embeddingIdentity({ provider: "local", model: "m", dimension: 3 });

    const fakeMetadata = {
      query: () => ({
        limit() { return this; },
        toArray() {
          setImmediate(() => t.mock.timers.tick(60_000));
          return dRead.promise;
        },
      }),
      async close() {
        if (!readSettled) closedBeforeSettle = true;
        closedCount += 1;
      },
    };
    const fakeConn = {
      async tableNames() { return ["memories", "_embedding_identity"]; },
      async openTable(name) {
        if (name === "_embedding_identity") return fakeMetadata;
        throw new Error("unexpected openTable");
      },
      async close() {},
    };
    const db = new MemoryDB(dbDir, 3, null, {
      identity,
      lancedbProvider: async () => ({ connect: async () => fakeConn }),
    });
    const initErr = await db.init().catch((e) => e);
    assert.ok(initErr instanceof TimeoutError, `unexpected: ${initErr?.stack || initErr}`);
    assert.equal(initErr.label, "MemoryDB.identity.read");
    assert.equal(closedBeforeSettle, false, "metadata.close must not run before read settlement");
    assert.equal(closedCount, 0);
    readSettled = true;
    dRead.resolve([{ identity: JSON.stringify(identity) }]);
    await initErr.settlement.catch(() => {});
    assert.equal(closedBeforeSettle, false);
    assert.equal(closedCount, 1);
  });

  it("closes late-opened _embedding_identity handle when MemoryDB.identity.open times out", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const dbDir = makeTempDir("n21-2-8-open-");
    const dOpen = deferred();
    let closedLate = 0;
    const identity = embeddingIdentity({ provider: "local", model: "m", dimension: 3 });
    const fakeConn = {
      async tableNames() { return ["memories", "_embedding_identity"]; },
      openTable(name) {
        if (name === "_embedding_identity") {
          setImmediate(() => t.mock.timers.tick(60_000));
          return dOpen.promise;
        }
        throw new Error("unexpected openTable");
      },
      async close() {},
    };
    const db = new MemoryDB(dbDir, 3, null, {
      identity,
      lancedbProvider: async () => ({ connect: async () => fakeConn }),
    });
    const initErr = await db.init().catch((e) => e);
    assert.ok(initErr instanceof TimeoutError, `unexpected: ${initErr?.stack || initErr}`);
    assert.equal(initErr.label, "MemoryDB.identity.open");
    dOpen.resolve({ async close() { closedLate += 1; } });
    await initErr.settlement.catch(() => {});
    assert.equal(closedLate, 1);
  });
});
