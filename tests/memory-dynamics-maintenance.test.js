import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyDailyDecayToAll, processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { isCoreMemory } from "../lib/memory-dynamics.js";
import { archiveMemories } from "../lib/garbage-collector.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makePagedDb(rows) {
  const updates = [];
  return {
    updates,
    table: {
      query() {
        const state = { offset: 0, limit: rows.length };
        return {
          limit(n) {
            state.limit = n;
            return this;
          },
          offset(n) {
            state.offset = n;
            return this;
          },
          async toArray() {
            return rows.slice(state.offset, state.offset + state.limit);
          },
        };
      },
    },
    async update(id, patch) {
      updates.push({ id, patch });
    },
  };
}

function makeNeoStore(ledger) {
  let state = {};
  return {
    readRetrievalLedger: () => ledger,
    readRunState: () => state,
    writeRunState: (next) => {
      state = next;
    },
    get state() {
      return state;
    },
  };
}

describe("memory dynamics maintenance", () => {
  it("applies daily decay across all active batches", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      id: `11111111-1111-4111-8111-11111111111${index}`,
      status: "active",
      memoryStrength: 1,
      halfLifeDays: 30,
      createdAt: Date.now() - 86400000,
    }));
    const db = makePagedDb(rows);

    const result = await applyDailyDecayToAll(db, { batchSize: 2 });

    assert.strictEqual(result.decayed, 5);
    assert.deepStrictEqual(db.updates.map((update) => update.id), [
      "11111111-1111-4111-8111-111111111110",
      "11111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111112",
      "11111111-1111-4111-8111-111111111113",
      "11111111-1111-4111-8111-111111111114",
    ]);
  });

  it("skips legacy non-UUID rows during daily decay", async () => {
    const rows = [
      {
        id: "05b05923adac2dd234b3dbf20ee6d2b3e12c72a4426a11d4756231d93779bef3",
        status: "active",
        memoryStrength: 1,
        halfLifeDays: 30,
        createdAt: Date.now() - 86400000,
      },
      {
        id: "11111111-1111-4111-8111-111111111111",
        status: "active",
        memoryStrength: 1,
        halfLifeDays: 30,
        createdAt: Date.now() - 86400000,
      },
    ];
    const db = makePagedDb(rows);

    const result = await applyDailyDecayToAll(db, { batchSize: 2 });

    assert.strictEqual(result.decayed, 1);
    assert.strictEqual(result.skippedInvalidIds, 1);
    assert.deepStrictEqual(db.updates.map((update) => update.id), ["11111111-1111-4111-8111-111111111111"]);
  });

  it("stops daily decay after maxRows valid updates", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      id: `11111111-1111-4111-8111-11111111111${index}`,
      status: "active",
      memoryStrength: 1,
      halfLifeDays: 30,
      createdAt: Date.now() - 86400000,
    }));
    const db = makePagedDb(rows);

    const result = await applyDailyDecayToAll(db, { batchSize: 2, maxRows: 3 });

    assert.strictEqual(result.decayed, 3);
    assert.strictEqual(result.truncated, true);
    assert.deepStrictEqual(db.updates.map((update) => update.id), [
      "11111111-1111-4111-8111-111111111110",
      "11111111-1111-4111-8111-111111111111",
      "11111111-1111-4111-8111-111111111112",
    ]);
  });

  it("continues capped daily decay after the previous cursor", async () => {
    const rows = Array.from({ length: 5 }, (_, index) => ({
      id: `11111111-1111-4111-8111-11111111111${index}`,
      status: "active",
      memoryStrength: 1,
      halfLifeDays: 30,
      createdAt: Date.now() - 86400000,
    }));
    const db = makePagedDb(rows);

    const result = await applyDailyDecayToAll(db, {
      batchSize: 2,
      maxRows: 2,
      cursorId: "11111111-1111-4111-8111-111111111111",
    });

    assert.strictEqual(result.decayed, 2);
    assert.strictEqual(result.truncated, true);
    assert.strictEqual(result.nextCursorId, "11111111-1111-4111-8111-111111111113");
    assert.deepStrictEqual(db.updates.map((update) => update.id), [
      "11111111-1111-4111-8111-111111111112",
      "11111111-1111-4111-8111-111111111113",
    ]);
  });

  it("keeps capped daily decay ordered when scanned rows arrive unsorted", async () => {
    const rows = [4, 0, 3, 2, 1].map((index) => ({
      id: `11111111-1111-4111-8111-11111111111${index}`,
      status: "active",
      memoryStrength: 1,
      halfLifeDays: 30,
      createdAt: Date.now() - 86400000,
    }));
    const db = makePagedDb(rows);

    const result = await applyDailyDecayToAll(db, {
      batchSize: 1,
      maxRows: 2,
      cursorId: "11111111-1111-4111-8111-111111111111",
    });

    assert.strictEqual(result.decayed, 2);
    assert.strictEqual(result.truncated, true);
    assert.deepStrictEqual(db.updates.map((update) => update.id), [
      "11111111-1111-4111-8111-111111111112",
      "11111111-1111-4111-8111-111111111113",
    ]);
  });

  it("advances ledger watermark through successful entries before a later failure", async () => {
    const okId = "11111111-1111-4111-8111-111111111111";
    const badId = "22222222-2222-4222-8222-222222222222";
    const ledger = [
      { id: "e-1", agentId: "agent", workspaceKey: "ws", selectedIds: [okId], timestamp: 100 },
      { id: "e-2", agentId: "agent", workspaceKey: "ws", selectedIds: [badId], timestamp: 200 },
    ];
    const neoStore = makeNeoStore(ledger);
    const updated = [];
    const db = {
      async getById(id) {
        return { id, status: "active", memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1 };
      },
      async update(id, patch) {
        if (id === badId) throw new Error("write failed");
        updated.push({ id, patch });
      },
    };

    const result = await processRetrievalLedger(db, neoStore, {
      agentId: "agent",
      workspaceKey: "ws",
      logger: { warn() {}, info() {}, error() {} },
    });

    assert.strictEqual(result.processed, 1);
    assert.strictEqual(result.failed, 1);
    assert.strictEqual(result.watermark, 100);
    assert.strictEqual(
      neoStore.state.memoryDynamics["agent:ws"].lastRetrievalLedgerProcessedAt,
      100,
    );
    assert.deepStrictEqual(updated.map((entry) => entry.id), [okId]);
  });

  it("skips invalid retrieval ledger IDs without failing the entry", async () => {
    const validId = "11111111-1111-4111-8111-111111111111";
    const ledger = [
      {
        id: "e-1",
        agentId: "agent",
        workspaceKey: "ws",
        selectedIds: ["f08acbcecc4c02b5d671105f61c83786", validId],
        timestamp: 100,
      },
    ];
    const neoStore = makeNeoStore(ledger);
    const seen = [];
    const db = {
      async getById(id) {
        seen.push(id);
        return { id, status: "active", memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1 };
      },
      async update() {},
    };

    const result = await processRetrievalLedger(db, neoStore, {
      agentId: "agent",
      workspaceKey: "ws",
      logger: { warn() {}, info() {}, error() {} },
    });

    assert.strictEqual(result.processed, 1);
    assert.strictEqual(result.failed, 0);
    assert.strictEqual(result.skippedInvalidIds, 1);
    assert.deepStrictEqual(seen, [validId]);
  });

  it("resumes a partially capped retrieval ledger entry without advancing the watermark", async () => {
    const ids = [
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ];
    const ledger = [
      { id: "e-1", agentId: "agent", workspaceKey: "ws", selectedIds: ids, timestamp: 100 },
    ];
    const neoStore = makeNeoStore(ledger);
    const updated = [];
    const db = {
      async getById(id) {
        return { id, status: "active", memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1 };
      },
      async update(id, patch) {
        updated.push({ id, patch });
      },
    };

    const first = await processRetrievalLedger(db, neoStore, {
      agentId: "agent",
      workspaceKey: "ws",
      logger: { warn() {}, info() {}, error() {} },
      maxUpdates: 2,
    });

    assert.strictEqual(first.processed, 0);
    assert.strictEqual(first.failed, 0);
    assert.strictEqual(first.updated, 2);
    assert.strictEqual(first.truncated, true);
    assert.strictEqual(first.watermark, 0);
    assert.deepStrictEqual(updated.map((entry) => entry.id), ids.slice(0, 2));
    assert.deepStrictEqual(neoStore.state.memoryDynamics["agent:ws"].pendingRetrievalLedgerEntry, {
      entryKey: "e-1",
      timestamp: 100,
      nextSelectedIndex: 2,
    });

    const second = await processRetrievalLedger(db, neoStore, {
      agentId: "agent",
      workspaceKey: "ws",
      logger: { warn() {}, info() {}, error() {} },
      maxUpdates: 2,
    });

    assert.strictEqual(second.processed, 1);
    assert.strictEqual(second.failed, 0);
    assert.strictEqual(second.updated, 1);
    assert.strictEqual(second.truncated, false);
    assert.strictEqual(second.watermark, 100);
    assert.deepStrictEqual(updated.map((entry) => entry.id), ids);
    assert.strictEqual(neoStore.state.memoryDynamics["agent:ws"].lastRetrievalLedgerProcessedAt, 100);
    assert.strictEqual(neoStore.state.memoryDynamics["agent:ws"].pendingRetrievalLedgerEntry, undefined);
  });

  it("N19-2-5 recognizes BigInt neverForget=1n in isCoreMemory and skips decay", async () => {
    assert.strictEqual(isCoreMemory({ memoryClass: "standard", neverForget: 1n }), true);
    assert.strictEqual(isCoreMemory({ memoryClass: "standard", neverForget: 0n }), false);
    const protectedId = "11111111-1111-4111-8111-111111111111";
    const normalId = "22222222-2222-4222-8222-222222222222";
    const db = makePagedDb([
      { id: protectedId, status: "active", memoryClass: "standard", neverForget: 1n, memoryStrength: 1.0, halfLifeDays: 30, createdAt: 1n },
      { id: normalId, status: "active", memoryClass: "standard", neverForget: 0n, memoryStrength: 1.0, halfLifeDays: 30, createdAt: 1n },
    ]);
    const res = await applyDailyDecayToAll(db, { now: Date.now(), logger: { info() {}, warn() {}, error() {} } });
    assert.strictEqual(res.decayed, 1);
    assert.deepStrictEqual(db.updates.map((u) => u.id), [normalId]);
  });

  it("N19-2-6 waits for TimeoutError.settlement in archiveMemories, processRetrievalLedger, and applyDailyDecayToAll", async () => {
    const id = "33333333-3333-4333-8333-333333333333";

    // 1) archiveMemories
    let gcSettled = false;
    const gcGate = Promise.withResolvers();
    const gcDb = {
      async getById() { return { id, text: "hello", status: "active" }; },
      async update() {
        setImmediate(() => gcGate.resolve());
        throw new TimeoutError(`MemoryDB.update.inPlace:${id}`, 25_000, gcGate.promise.then(() => { gcSettled = true; }));
      },
    };
    const gcRes = await archiveMemories(gcDb, [id], makeTempDir("n19-2-6-gc-"));
    // A fulfilled in-place write counts as committed even after the timeout.
    assert.deepStrictEqual(gcRes, { archived: 1, skipped: 0 });
    assert.strictEqual(gcSettled, true);

    // 2) processRetrievalLedger write loop
    let reinfSettled = false;
    const reinfGate = Promise.withResolvers();
    const neoStore = makeNeoStore([{ id: "e-t", agentId: "agent", workspaceKey: "ws", selectedIds: [id], timestamp: 100 }]);
    const reinfDb = {
      async getById() { return { id, status: "active", memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1 }; },
      async update() {
        setImmediate(() => reinfGate.resolve());
        throw new TimeoutError(`MemoryDB.update.inPlace:${id}`, 25_000, reinfGate.promise.then(() => { reinfSettled = true; }));
      },
    };
    const reinfRes = await processRetrievalLedger(reinfDb, neoStore, {
      agentId: "agent", workspaceKey: "ws", logger: { warn() {}, info() {}, error() {} },
    });
    assert.strictEqual(reinfRes.failed, 0);
    assert.strictEqual(reinfRes.processed, 1);
    assert.strictEqual(reinfSettled, true);

    // 3) applyDailyDecayToAll
    let decaySettled = false;
    const decayGate = Promise.withResolvers();
    const decayDb = {
      table: makePagedDb([{ id, status: "active", memoryStrength: 1.0, halfLifeDays: 30, createdAt: 1 }]).table,
      async update() {
        setImmediate(() => decayGate.resolve());
        throw new TimeoutError(`MemoryDB.update.inPlace:${id}`, 25_000, decayGate.promise.then(() => { decaySettled = true; return { rowsUpdated: 1 }; }));
      },
    };
    const decayRes = await applyDailyDecayToAll(decayDb, { now: Date.now(), logger: { info() {}, warn() {}, error() {} } });
    assert.strictEqual(decayRes.errors, 0);
    assert.strictEqual(decayRes.decayed, 1);
    assert.strictEqual(decaySettled, true);
    for (const [key, count] of [[id, 0], ["other", 1]]) {
      decayDb.update = async () => {
        throw new TimeoutError(`MemoryDB.update.inPlace:${key}`, 1, Promise.resolve({ rowsUpdated: count }));
      };
      const failed = await applyDailyDecayToAll(decayDb, { logger: { warn() {} } });
      assert.strictEqual(failed.errors, 1);
      assert.strictEqual(failed.decayed, 0);
    }
  });
});

it("N29-2-3/9/10 replays only uncommitted selections across partial failures and tied timestamps", async () => {
  const a = "11111111-1111-4111-8111-111111111111";
  const b = "22222222-2222-4222-8222-222222222222";
  const ledger = [[a, b], [a], [b]].map((selectedIds, index) => ({
    id: "e" + index, timestamp: 100, selectedIds, agentId: "agent", workspaceKey: "ws",
  }));
  const neo = makeNeoStore(ledger);
  const rows = new Map([a, b].map(id => [id, { id, status: "active", memoryStrength: 0.3, createdAt: 1 }]));
  let fail = true;
  const db = {
    async getById(id) { return rows.get(id); },
    async update(id, patch) {
      if (fail && id === b) throw new Error("write interrupted");
      Object.assign(rows.get(id), patch);
      if (id === a) throw new TimeoutError("MemoryDB.update.inPlace:" + id, 1, Promise.resolve({ rowsUpdated: 1 }));
    },
  };
  const run = () => processRetrievalLedger(db, neo, { agentId: "agent", workspaceKey: "ws", batchSize: 2 });
  assert.equal((await run()).failed, 1);
  assert.equal(rows.get(a).retrievalCount, 2);
  fail = false;
  assert.equal((await run()).processed, 2);
  assert.equal((await run()).processed, 1);
  assert.equal((await run()).processed, 0);
  assert.deepEqual([rows.get(a).retrievalCount, rows.get(b).retrievalCount], [2, 2]);
});

it("N41-2-5 aborting a shared ledger update stops the native write and drains the job", async t => {
  const { userRetrievalDb } = await import("../engine/recall/namespace-recall.js");
  const id = "11111111-1111-4111-8111-111111111111";
  const neo = makeNeoStore([{ id: "e-1", agentId: "main", workspaceKey: "ws", selectedIds: [id], timestamp: 100 }]);
  const row = { id, status: "active", memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1, agentId: "other" };
  let writes = 0, attempts = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const raw = { getById: async () => row, async update(id, patch, options) {
    attempts++;
    t.mock.timers.tick(1000);
    await new Promise(resolve => setImmediate(resolve));
    options?.signal?.throwIfAborted();
    writes++;
  } };
  const db = userRetrievalDb(raw, { agentId: "main" }, {}, () => raw);
  const result = await processRetrievalLedger(db, neo, { agentId: "main", workspaceKey: "ws", timeoutMs: 1000 });
  assert.equal(result.reason, "timeout");
  assert.equal(attempts, 1);
  assert.equal(writes, 0);
});
