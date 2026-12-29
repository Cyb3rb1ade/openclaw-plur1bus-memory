/**
 * tests/db-adapter-timeouts.test.js
 *
 * Regressionstests für Operation-Level-Timeouts im db-adapter.
 * Alle LanceDB-Operationen werden mit withTimeout() eingewickelt; diese Tests
 * mocken die Table-Methoden so, dass sie hängen oder sofort auflösen.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { createDbAdapter } from "../lib/db-adapter.js";
import { TimeoutError } from "../lib/with-timeout.js";

const never = () => new Promise(() => {});
let counter = 0;

function makeFakeTable(overrides = {}) {
  const queryFn = overrides.query || (() => Promise.resolve([]));
  const vectorSearchFn = overrides.vectorSearch || (() => Promise.resolve([]));
  return {
    query: () => ({
      where: () => ({ limit: () => ({ toArray: queryFn }) }),
      limit: () => ({ toArray: queryFn }),
    }),
    vectorSearch: () => ({
      where: () => ({ limit: () => ({ toArray: vectorSearchFn }) }),
      limit: () => ({ toArray: vectorSearchFn }),
    }),
    delete: overrides.delete || (() => Promise.resolve()),
    update: overrides.update || (() => Promise.resolve()),
    add: overrides.add || (() => Promise.resolve()),
    close: overrides.close || (() => Promise.resolve()),
  };
}

function makeAdapter(fakeTable, opts = {}) {
  return createDbAdapter({
    basePath: `/tmp/db-adapter-timeout-test-${counter++}`,
    getTable: async () => fakeTable,
    readTimeoutMs: 50,
    writeTimeoutMs: 50,
    ...opts,
  });
}

describe("db-adapter LanceDB timeouts", () => {
  it("times out a hanging getCard and includes the label", async () => {
    const db = makeAdapter(makeFakeTable({ query: never }));
    await assert.rejects(
      () => db.getCard("agent", "11111111-1111-1111-1111-111111111111"),
      (err) => {
        assert.ok(err instanceof TimeoutError);
        assert.ok(err.message.includes("db-adapter.getCard"));
        return true;
      },
    );
  });

  it("does not change successful getCard results", async () => {
    const row = {
      id: "11111111-1111-1111-1111-111111111111",
      text: "hello",
      summary: "hi",
      createdAt: Date.now(),
      status: "active",
    };
    const db = makeAdapter(makeFakeTable({ query: () => Promise.resolve([row]) }));
    const card = await db.getCard("agent", row.id);
    assert.ok(card);
    assert.strictEqual(card.id, row.id);
    assert.strictEqual(card.text, row.text);
  });

  it("times out a hanging deleteCard and includes the label", async () => {
    const db = makeAdapter(makeFakeTable({ delete: never }));
    await assert.rejects(
      () => db.deleteCard("agent", "11111111-1111-1111-1111-111111111111"),
      (err) => {
        assert.ok(err instanceof TimeoutError);
        assert.ok(err.message.includes("db-adapter.deleteCard"));
        return true;
      },
    );
  });

  it("times out a hanging updateCardType and includes the label", async () => {
    const db = makeAdapter(makeFakeTable({ query: async () => [{ id: "11111111-1111-1111-1111-111111111111" }], update: never }));
    await assert.rejects(
      () => db.updateCardType("agent", "11111111-1111-1111-1111-111111111111", "person"),
      /db-adapter.updateCardType/,
    );
  });

  it("times out a hanging markConfirmed and includes the label", async () => {
    const db = makeAdapter(makeFakeTable({ query: async () => [{ id: "11111111-1111-1111-1111-111111111111" }], update: never }));
    await assert.rejects(
      () => db.markConfirmed("agent", "11111111-1111-1111-1111-111111111111"),
      /db-adapter.markConfirmed/,
    );
  });

  it("keeps successful writes unchanged", async () => {
    let updated = false;
    const db = makeAdapter(makeFakeTable({ query: async () => [{ id: "11111111-1111-1111-1111-111111111111" }], update: async () => { updated = true; } }));
    const result = await db.markConfirmed("agent", "11111111-1111-1111-1111-111111111111");
    assert.strictEqual(result.ok, true);
    assert.strictEqual(updated, true);
  });

  it("propagates non-timeout write errors", async () => {
    const db = makeAdapter(makeFakeTable({ query: async () => [{ id: "11111111-1111-1111-1111-111111111111" }], update: () => Promise.reject(new Error("table gone")) }));
    await assert.rejects(
      () => db.markConfirmed("agent", "11111111-1111-1111-1111-111111111111"),
      /table gone/,
    );
  });

  it("times out updateCard write when query succeeds", async () => {
    const row = {
      id: "11111111-1111-1111-1111-111111111111",
      text: "old text",
      summary: "old",
      createdAt: Date.now(),
      status: "active",
    };
    const db = makeAdapter(
      makeFakeTable({
        query: () => Promise.resolve([row]),
        update: never,
      }),
      { embedder: { embed: async () => [0.1, 0.2, 0.3] } },
    );
    await assert.rejects(
      () => db.updateCard("agent", row.id, "new text"),
      (err) => err instanceof TimeoutError && /db-adapter.updateCard/.test(err.message),
    );
  });

  it("N15-2-6/N15-2-7 enforces uniqueness in getCard, markConfirmed and resolveCriticalReview, and hardens updateCard", async () => {
    const id = "11111111-1111-1111-1111-111111111111";
    const dup = [{ id, text: "a", status: "active" }, { id, text: "b", status: "active" }];
    let updateCalls = 0;
    const dupTable = {
      ...makeFakeTable({ query: async () => dup, update: async () => { updateCalls += 1; return { rowsUpdated: 2 }; } }),
      schema: async () => ({ fields: [{ name: "status" }, { name: "epistemicStatus" }] }),
    };
    const dupDb = makeAdapter(dupTable);
    await assert.rejects(() => dupDb.getCard("agent", id), /Ambiguous memory ID/);
    await assert.rejects(() => dupDb.markConfirmed("agent", id), /Ambiguous memory ID/);
    await assert.rejects(() => dupDb.markCriticalAccepted("agent", id), /Ambiguous memory ID/);
    assert.strictEqual(updateCalls, 0);

    const multiTable = {
      ...makeFakeTable({ query: async () => [{ ...dup[0], type: "person" }], update: async () => ({ rowsUpdated: 2 }) }),
      schema: async () => ({ fields: [{ name: "status" }, { name: "epistemicStatus" }] }),
    };
    const multiDb = makeAdapter(multiTable);
    await assert.rejects(() => multiDb.markConfirmed("agent", id), /Unexpected confirmation count/);
    await assert.rejects(() => multiDb.markCriticalRejected("agent", id), /Unexpected critical review update count/);

    for (const memoryKind of ["wiki", "reminder"]) {
      const kindDb = makeAdapter(
        makeFakeTable({ query: async () => [{ id, text: "x", status: "active", memoryKind }] }),
        { embedder: { embed: async () => [0.1, 0.2] } },
      );
      await assert.rejects(() => kindDb.updateCard("agent", id, "updated"), /Ambiguous or inactive correction target/);
    }

    const added = [];
    const existing = { id, text: "harmless note", summary: "harmless", createdAt: Date.now(), status: "active", sensitivity: "banal", sensitivitySource: "llm" };
    let reads = 0;
    const sensDb = makeAdapter(
      makeFakeTable({
        query: async () => (++reads === 1 ? [existing] : []),
        add: async (rows) => { added.push(...rows); },
        update: async () => ({ rowsUpdated: 1 }),
      }),
      {
        embedder: { embed: async () => [0.1, 0.2] },
        sensitivityStore: { lookup: (key) => (key === id ? { sensitivity: "confidential", source: "llm" } : null) },
      },
    );
    const res = await sensDb.updateCard("agent", id, "new corrected content");
    assert.strictEqual(res.ok, true);
    assert.strictEqual(added.length, 1);
    assert.strictEqual(added[0].sensitivity, "confidential");
  });

  it("times out a hanging searchByTopic vector search and includes the label", async () => {
    const db = makeAdapter(makeFakeTable({ vectorSearch: never }), {
      getEmbedding: async () => [1, 0, 0],
    });
    await assert.rejects(
      () => db.searchByTopic("agent", "hello"),
      /db-adapter.searchByTopic.vectorSearch/,
    );
  });

  it("7.12.45/7.12.59: optimizeTable wiederholt bei 'Retryable commit conflict' bis maxAttempts und meldet die Versuche", async () => {
    let calls = 0;
    const table = makeFakeTable();
    table.optimize = async () => {
      calls += 1;
      if (calls < 3) throw new Error("lance error: Retryable commit conflict for version 28982: This Rewrite transaction was preempted by concurrent transaction Update at version 28982. Please retry.");
      return { compaction: { fragmentsRemoved: 5 } };
    };
    const warnings = [];
    const adapter = makeAdapter(table, { readTimeoutMs: 5000, writeTimeoutMs: 5000, logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} } });
    const result = await adapter.optimizeTable("main", { timeoutMs: 20_000, retryDelayMs: 0, maxAttempts: 3 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.attempts, 3);
    assert.strictEqual(calls, 3);
    assert.ok(warnings.some((m) => /kollidierte .*Versuch 1\/3/.test(m)), warnings.join(" | "));
  });

  it("7.12.59: ohne maxAttempts sind zwoelf Versuche mit wachsendem Abstand der Standard", async () => {
    // Drei Versuche im Abstand von drei Sekunden verloren jede Nacht gegen
    // Emotions-, Dynamik- und Zaehler-Updates (13.09.2026: 1522 Fragmente).
    let calls = 0;
    const table = makeFakeTable();
    table.optimize = async () => {
      calls += 1;
      if (calls < 8) throw new Error("Retryable commit conflict: preempted by concurrent transaction Update. Please retry.");
      return { compaction: { fragmentsRemoved: 100 } };
    };
    const warnings = [];
    const adapter = makeAdapter(table, { readTimeoutMs: 5000, writeTimeoutMs: 5000, logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} } });
    const result = await adapter.optimizeTable("main", { timeoutMs: 120_000, retryDelayMs: 1 });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.attempts, 8);
    assert.strictEqual(calls, 8);
    assert.ok(warnings.some((m) => /Versuch 1\/12.*neuer Anlauf in 1 ms/.test(m)), warnings.join(" | "));
    assert.ok(warnings.some((m) => /Versuch 7\/12.*neuer Anlauf in 64 ms/.test(m)), "Abstand muss wachsen: " + warnings.join(" | "));
  });

  it("7.12.45/7.12.59: optimizeTable gibt nach maxAttempts Konflikten oder bei anderen Fehlern ohne Wiederholung auf", async () => {
    let calls = 0;
    const conflict = makeFakeTable();
    conflict.optimize = async () => { calls += 1; throw new Error("Retryable commit conflict: please retry"); };
    const a = makeAdapter(conflict, { readTimeoutMs: 5000, writeTimeoutMs: 5000, logger: { warn() {}, info() {}, debug() {}, error() {} } });
    const r1 = await a.optimizeTable("main", { timeoutMs: 20_000, retryDelayMs: 0, maxAttempts: 3 });
    assert.strictEqual(r1.ok, false);
    assert.strictEqual(calls, 3);
    let other = 0;
    const plain = makeFakeTable();
    plain.optimize = async () => { other += 1; throw new Error("disk full"); };
    const b = makeAdapter(plain, { readTimeoutMs: 5000, writeTimeoutMs: 5000, logger: { warn() {}, info() {}, debug() {}, error() {} } });
    const r2 = await b.optimizeTable("main", { timeoutMs: 20_000, retryDelayMs: 0, maxAttempts: 3 });
    assert.strictEqual(r2.ok, false);
    assert.match(r2.reason, /^Error textLen=9 sha=[0-9a-f]{12}$/);
    assert.strictEqual(r2.reason.includes("disk full"), false);
    assert.strictEqual(other, 1);
  });
});


it("V2-19: classification waits for a covered card and rechecks the whole group", async () => {
  const { withMemoryWriteLock } = await import("../lib/memory-write-lock.js");
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const rows = ids.map(id => ({ id, status: "active" }));
  let reads = 0, writes = 0, pending;
  const db = makeAdapter(makeFakeTable({ query: async () => { reads++; return rows; }, update: async () => { writes++; } }), { basePath: "/tmp/group-test" });
  const gate = Promise.withResolvers();
  const holder = withMemoryWriteLock(["/tmp/group-test:" + ids[1]], () => gate.promise);
  pending = db.updateCardType("a", ids[0], "person", [ids[1]]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reads, 0);
  rows[1].status = "superseded";
  gate.resolve();
  await holder;
  await assert.rejects(pending, /Stale classification/);
  assert.equal(writes, 0);
});

it("N17-2-3: writeGate blocks all db-adapter mutations and skips addColumns while allowing reads", async () => {
  const { createMemoryMaintenanceGate } = await import("../lib/memory-maintenance-gate.js");
  const gate = createMemoryMaintenanceGate();
  await gate.enter({ reason: "reembedding_switch", migrationId: "mig-1" });
  const id = "33333333-3333-4333-8333-333333333333";
  let nativeWrites = 0;
  let addColumnsCalls = 0;
  const table = makeFakeTable({
    query: async () => [{ id, text: "hello", status: "active", type: "person", confirmed: 0, vector: [1, 0] }],
    update: async () => { nativeWrites += 1; return { rowsUpdated: 1 }; },
    delete: async () => { nativeWrites += 1; },
  });
  table.add = async () => { nativeWrites += 1; };
  table.optimize = async () => { nativeWrites += 1; return {}; };
  table.addColumns = async () => { addColumnsCalls += 1; };
  table.schema = async () => ({ fields: [{ name: "id" }, { name: "text" }] });

  const db = makeAdapter(table, {
    basePath: "/tmp/n17-2-3-adapter",
    writeGate: (op) => gate.assertWritable(op),
    embedder: { embed: async () => [1, 0] },
    logger: { warn() {}, info() {}, debug() {}, error() {} },
  });

  // Reads still work while schema addColumns is blocked behind the gate
  await db._ensureClassificationColumns("main", table);
  assert.equal(addColumnsCalls, 0);
  const card = await db.getCardRaw("main", id);
  assert.equal(card.id, id);

  const isSwitching = (err) => err?.code === "migration_switching" && err?.retryable === true;
  await assert.rejects(() => db.deleteCard("main", id), isSwitching);
  await assert.rejects(() => db.tombstoneCard("main", id), isSwitching);
  await assert.rejects(() => db.updateCard("main", id, "updated text"), isSwitching);
  await assert.rejects(() => db.updateCardType("main", id, "fakt"), isSwitching);
  await assert.rejects(() => db.markConfirmed("main", id), isSwitching);
  await assert.rejects(() => db.markCriticalAccepted("main", id), isSwitching);
  await assert.rejects(() => db.markCriticalRejected("main", id), isSwitching);
  await assert.rejects(() => db.optimizeTable("main"), isSwitching);
  assert.equal(nativeWrites, 0);

  await gate.exit({ reason: "reembedding_switch", migrationId: "mig-1" });
});

it("N17-2-3: engine wires memoryMaintenanceGate to both memoryDbAdapter and createPartitionScopedDb.table", async (t) => {
  const { createEngine } = await import("../engine/create-engine.js");
  const { internalsOf } = await import("../engine/internals.js");
  const { createStubHost } = await import("../lib/host-services.js");
  const { makeTempDir } = await import("./helpers/temp-dir.js");
  const { rmSync, mkdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const tmpRoot = makeTempDir("n17-2-3-eng-");
  const workspaceDir = join(tmpRoot, "ws");
  mkdirSync(workspaceDir, { recursive: true });
  const host = createStubHost({
    stateDir: join(tmpRoot, "state"),
    logger: { warn() {}, info() {}, debug() {}, error() {} },
    workspaceDir: async () => workspaceDir,
  });
  const vec = Array(384).fill(0.125);
  const engine = createEngine(host, {
    baseDbPath: join(tmpRoot, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false },
    obsidianBridge: { enabled: false }, merging: { enabled: false }, dreaming: { enabled: false },
    skillMiner: { enabled: false }, temporalContext: { enabled: false },
    conversationReactivationRecall: { enabled: false },
  }, { internals: { embeddings: { embed: async () => vec, embedQuery: async () => vec, embedPassage: async () => vec, embedBatch: async () => [vec], shutdown: async () => {} } } });
  t.after(async () => {
    await engine.close({ budgetMs: 5_000 });
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  const internals = internalsOf(engine);
  const id = "44444444-4444-4444-8444-444444444444";
  await t.test("N52-2-1 scoped table mutations participate in the final inventory lock", async () => {
    const { MemoryDB } = await import("../engine/store/memory-db.js");
    const { withInventoryWrite } = await import("../lib/memory-write-lock.js");
    const root = join(tmpRoot, "db");
    const writes = [];
    const db = Object.assign(Object.create(MemoryDB.prototype), {
      dbPath: join(root, "main"), _assertWritable() {},
      table: {
        schema: async () => null,
        query: () => ({ where() { return this; }, toArray: async () => [] }),
        async update() { writes.push("update"); },
        async delete() { writes.push("delete"); },
      },
    });
    const scoped = internals.createPartitionScopedDb(db, { agentId: "main" }, {});
    const gate = Promise.withResolvers();
    const held = withInventoryWrite(root, "main", () => gate.promise);
    const pending = [scoped.table.update({ where: "false" }), scoped.table.delete("false")];
    await new Promise(resolve => setImmediate(resolve));
    const before = [...writes];
    gate.resolve();
    await Promise.all([held, ...pending]);
    assert.deepEqual(before, []);
    assert.deepEqual(writes.sort(), ["delete", "update"]);
  });
  await t.test("N40-2-5 row decay aborts after ownership and uniqueness reads", async () => {
    const { applyDailyDecayToAll } = await import("../lib/jobs/memory-dynamics-maintenance.js");
    const { MemoryDB } = await import("../engine/store/memory-db.js");
    const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
    const { buildRemPartitions } = await import("../lib/dreaming/rem-dream.js");
    const ctx = resolveMemoryRequestContext({ workspaceDir, agentId: "main", channel: "telegram",
      accountId: "a", userId: "alice", chatKind: "private" });
    const [partition] = buildRemPartitions(ctx);
    const row = { id, agentId: "main", scope: "agent-private", status: "active", memoryStrength: 1 };
    for (const stop of ["owner", "unique", "none"]) {
      const controller = new AbortController();
      let reads = 0, writes = 0;
      const db = Object.assign(Object.create(MemoryDB.prototype), {
        dbPath: join(tmpRoot, "db", "main"), init: async () => {}, _assertWritable() {},
        getById: async () => {
          if (++reads === 2 && stop === "owner") controller.abort();
          return row;
        },
        _uniqueRow: async () => {
          if (stop === "unique") controller.abort();
          return row;
        },
        _write: op => op,
        table: {
          query: () => ({ limit() { return this; }, where() { return this; }, async toArray() { return [row]; } }),
          async update() { writes++; return { rowsUpdated: 1 }; },
        },
      });
      const scoped = internals.createPartitionScopedDb(db, partition, ctx);
      const result = await applyDailyDecayToAll(scoped, { signal: controller.signal, partition });
      assert.equal(reads, 2);
      assert.equal(writes, stop === "none" ? 1 : 0, stop);
      assert.equal(result.decayed, writes);
    }
  });
  await t.test("N39-2-4 batch cancellation during the second read precedes the native mutation", async () => {
    const { applyDailyDecayBatch } = await import("../lib/jobs/memory-dynamics-maintenance.js");
    const { resolveMemoryRequestContext } = await import("../lib/memory-request-context.js");
    const { buildRemPartitions } = await import("../lib/dreaming/rem-dream.js");
    const ctx = resolveMemoryRequestContext({ workspaceDir, agentId: "main", channel: "telegram",
      accountId: "a", userId: "alice", chatKind: "private" });
    const [partition] = buildRemPartitions(ctx);
    const row = { id, agentId: "main", scope: "agent-private", status: "active", memoryStrength: 1 };
    for (const cancel of [true, false]) {
      const controller = new AbortController();
      let reads = 0, writes = 0;
      const table = {
        schema: async () => null,
        query: () => ({ where() { return this; }, async toArray() {
          if (++reads === 2 && cancel) controller.abort();
          return [row];
        } }),
        async update(...args) {
          writes++;
          assert.equal(args.length, 1);
          assert.deepEqual(Object.keys(args[0]).sort(), ["valuesSql", "where"]);
          return { rowsUpdated: 1 };
        },
      };
      const scoped = internals.createPartitionScopedDb({ table }, partition, ctx);
      const result = await applyDailyDecayBatch(scoped, { signal: controller.signal });
      assert.equal(reads, 2);
      assert.equal(writes, cancel ? 0 : 1);
      assert.equal(result.decayed, writes);
      assert.equal(result.errors, cancel ? 1 : 0);
    }
  });
  const isSwitching = (err) => err?.code === "migration_switching" && err?.retryable === true;
  // Initialize "main" before freeze so the table exists when testing mutating writes during freeze.
  await internals.pool.withDb("main", async (db) => { await db.init(); });
  await internals.memoryMaintenanceGate.enter({ reason: "reembedding_switch", migrationId: "mig-2" });
  try {
    await assert.rejects(() => internals.memoryDbAdapter.tombstoneCard("main", id), isSwitching);
    await assert.rejects(() => internals.memoryDbAdapter.optimizeTable("main"), isSwitching);
    // N18-2-3: Cold init on a missing table must NOT create a table during freeze.
    await assert.rejects(() => internals.pool.withDb("cold-agent", async (db) => { await db.init(); }), isSwitching);
    await internals.pool.withDb("main", async (db) => {
      await db.init();
      const partition = { scope: "agent-private", agentId: "main", workspaceIdentity: "workspace:v1:ws", ownerUserId: "user:v1:u" };
      const scoped = internals.createPartitionScopedDb(db, partition);
      await assert.rejects(() => scoped.table.add([{ id, scope: "agent-private", agentId: "main", workspaceId: partition.workspaceIdentity, ownerUserId: partition.ownerUserId }]), isSwitching);
      await assert.rejects(() => scoped.table.update({ where: `id = "${id}"`, values: { importance: 0.5 } }), isSwitching);
      await assert.rejects(() => scoped.table.delete(`id = "${id}"`), isSwitching);
      // N18-2-3: Reminder table updates & shared-memory column migrations respect writeGate.
      const { presentReminder, cancelReminder, updateReminderTable } = await import("../lib/reminder-store.js");
      await assert.rejects(() => presentReminder(db, id), isSwitching);
      await assert.rejects(() => cancelReminder(db, id), isSwitching);
      await assert.rejects(() => updateReminderTable(db, { where: `id = "${id}"`, values: { reminderStatus: "failed" } }), isSwitching);
      const { ensureSharedMemoryColumns } = await import("../lib/shared-memory.js");
      await assert.rejects(() => ensureSharedMemoryColumns(db), isSwitching);
    });

    // N18-2-3: ensureSharedPoolFtsIndexes obeys writeGate.
    const { ensureSharedPoolFtsIndexes } = await import("../lib/fts-index-maintenance.js");
    const { mkdirSync: mk } = await import("node:fs");
    const sharedBase = join(tmpRoot, "shared-fts");
    mk(join(sharedBase, ".plur1bus-shared", "workspaces", "ws1", "memories.lance"), { recursive: true });
    let ftsIndexCalls = 0;
    const ftsRes = await ensureSharedPoolFtsIndexes({
      baseDbPath: sharedBase,
      writeGate: (op) => internals.memoryMaintenanceGate.assertWritable(op),
      lancedb: {
        Index: { fts: () => ({}), btree: () => ({}) },
        connect: async () => ({
          openTable: async () => ({
            listIndices: async () => [],
            createIndex: async () => { ftsIndexCalls += 1; },
            close() {},
          }),
          close() {},
        }),
      },
    });
    assert.equal(ftsRes.checked, 1);
    assert.equal(ftsRes.built, 0);
    assert.equal(ftsRes.failed, 1);
    assert.equal(ftsIndexCalls, 0);

    // N18-2-3: db-adapter post-optimize FTS/scalar index builds re-check writeGate after table.optimize().
    let blocked = false;
    let adapterIndexCalls = 0;
    const fakeTbl = {
      ...makeFakeTable(),
      optimize: async () => { blocked = true; return {}; },
      stats: async () => ({}),
      listIndices: async () => [],
      createIndex: async () => { adapterIndexCalls += 1; },
      checkoutLatest: async () => {},
    };
    const adapter = createDbAdapter({
      basePath: join(tmpRoot, "db"),
      getTable: async () => fakeTbl,
      writeGate: () => { if (blocked) throw Object.assign(new Error("switching"), { code: "migration_switching", retryable: true }); },
      logger: { warn() {}, info() {}, debug() {}, error() {} },
    });
    const optRes = await adapter.optimizeTable("main", { ensureFtsIndex: true, ensureScalarIndexes: true });
    assert.equal(optRes.ok, true);
    assert.equal(adapterIndexCalls, 0, "post-optimize FTS/scalar index builds must respect writeGate");
    assert.equal(optRes.ftsIndex?.failed, true);
    assert.equal(optRes.scalarIndexes?.failed?.length, 2);
  } finally {
    await internals.memoryMaintenanceGate.exit({ reason: "reembedding_switch", migrationId: "mig-2" });
  }
});

it("N26-2-2: withTable pins tableCache across in-flight ops and TimeoutError settlements against LRU eviction", async () => {
  const { mkdirSync: mk, rmSync: rm } = await import("node:fs");
  const { basename, join } = await import("node:path");
  const { makeTempDir } = await import("./helpers/temp-dir.js");
  const cardId = "44444444-4444-4444-8444-444444444444";
  const basePath = makeTempDir("db-adapter-n26-2-2-");
  try {
    mk(join(basePath, "agent-a"), { recursive: true });
    mk(join(basePath, "agent-b"), { recursive: true });
    const handles = new Map();
    let releaseQueryA;
    let queryModeA = "block";
    const fullSchema = [
      "id", "text", "summary", "type", "confirmed", "memoryStrength", "accessCount", "lastAccessed",
      "retrievalCount", "emotionalValence", "emotionalIntensity", "emotionalDominant", "remindAt",
      "reminderStatus", "reminderKey", "reminderQuestionText", "dispatchedAt", "lastDispatchAttemptAt",
      "dispatchCount", "epistemicStatus", "validFrom", "validUntil", "chunkGroupId",
    ].map((name) => ({ name }));

    const lancedbModule = {
      async connect(dbDir) {
        const agent = basename(dbDir);
        const state = { agent, dbClosed: false, tableClosed: false };
        const db = {
          tableNames: async () => ["memories"],
          openTable: async () => ({
            schema: async () => ({ fields: fullSchema }),
            query: () => ({
              where: () => ({
                limit: () => ({
                  toArray: () => {
                    if (agent === "agent-a" && queryModeA === "block") {
                      return new Promise((resolve) => { releaseQueryA = () => resolve([]); });
                    }
                    return Promise.resolve([]);
                  },
                }),
              }),
            }),
            close: async () => { state.tableClosed = true; },
          }),
          close: () => { state.dbClosed = true; },
        };
        handles.set(agent, state);
        return db;
      },
    };

    const adapter = createDbAdapter({
      basePath,
      lancedbModule,
      maxTableCacheSize: 1,
      readTimeoutMs: 40,
      logger: { warn() {}, info() {}, debug() {}, error() {} },
    });

    // 1. In-flight getCard on agent-a must stay pinned while agent-b triggers LRU overflow.
    const inFlightA = adapter.getCard("agent-a", cardId);
    await new Promise((r) => setTimeout(r, 10));
    await adapter.getCard("agent-b", cardId);
    const stateA = handles.get("agent-a");
    assert.ok(stateA, "agent-a handle opened");
    assert.equal(stateA.tableClosed, false, "LRU eviction must not close pinned in-flight table");
    assert.equal(stateA.dbClosed, false, "LRU eviction must not close pinned in-flight db");
    releaseQueryA();
    await inFlightA;
    // Once agent-a releases its pin, a subsequent agent-b open evicts and closes agent-a cleanly.
    await adapter.getCard("agent-b", cardId);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stateA.tableClosed, true, "released overflow table closes cleanly");
    assert.equal(stateA.dbClosed, true, "released overflow db closes cleanly");

    // 2. Timed-out getCard on agent-a must keep pin until its native settlement finishes.
    const timedOutA = adapter.getCard("agent-a", cardId);
    await assert.rejects(() => timedOutA, TimeoutError);
    const stateA2 = handles.get("agent-a");
    // Trigger LRU eviction while agent-a's timed-out native query is still pending.
    await adapter.getCard("agent-b", cardId);
    assert.equal(stateA2.tableClosed, false, "LRU eviction must wait for TimeoutError.settlement");
    assert.equal(stateA2.dbClosed, false, "LRU eviction must wait for TimeoutError.settlement");
    releaseQueryA();
    await new Promise((r) => setTimeout(r, 15));
    await adapter.getCard("agent-b", cardId);
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(stateA2.tableClosed, true, "table closes after timed-out settlement finishes");
    assert.equal(stateA2.dbClosed, true, "db closes after timed-out settlement finishes");
    await adapter.shutdown();
  } finally {
    rm(basePath, { recursive: true, force: true });
  }
});

it("N43-2-3 a changed covered row cancels the entire automatic classification", async t => {
  const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"];
  const rows = ids.map(id => ({ id, type: "memory", status: "active" }));
  const db = makeAdapter(makeFakeTable({ query: async () => rows, update: assert.fail }));
  t.after(() => db.shutdown());
  for (const change of [{ type: "person", confirmed: true }, { type: "memory", epistemicStatus: "disputed" }]) {
    Object.assign(rows[1], change);
    const result = await db.updateCardType("a", ids[0], "person", [ids[1]], { onlyUnclassified: true });
    assert.equal(result.error, "stale_classification");
  }
});

it("N51-2-1 final classification waits for the current inventory decision", async t => {
  const { withInventoryWrite } = await import("../lib/memory-write-lock.js");
  const id = "11111111-1111-4111-8111-111111111111";
  const basePath = "classification-order";
  let wrote = false;
  const db = makeAdapter(makeFakeTable({
    query: async () => [{ id, status: "active", type: "memory" }],
    update: async () => { wrote = true; return { rowsUpdated: 1 }; },
  }), { basePath });
  t.after(() => db.shutdown());
  const release = Promise.withResolvers();
  const lock = withInventoryWrite(basePath, "a", () => release.promise);
  const classification = db.updateCardType("a", id, "person");
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(wrote, false);
  } finally {
    release.resolve();
    await Promise.all([lock, classification]);
  }
  assert.equal(wrote, true);
});

it("N51-2-3 literal edit search pages beyond the first 200 unrelated rows", async t => {
  const rows = Array.from({ length: 201 }, (_, i) => ({ id: String(i), text: i === 200 ? "needle" : "other" }));
  const db = makeAdapter({ query: () => ({
    where() { return this; }, offset(n) { this.start = n; return this; }, limit(n) { this.n = n; return this; },
    async toArray() { const start = this.start || 0; return rows.slice(start, start + this.n); },
  }) });
  t.after(() => db.shutdown());
  const found = await db.searchByTopic("a", "needle", { limit: 1, forHumanEdit: true });
  assert.deepEqual(found.map(r => r.id), ["200"]);
});

it("N52-2-12 match literal edits across line breaks", async t => {
  const db = makeAdapter({ query: () => ({
    where() { return this; }, limit() { return this; },
    async toArray() { return [{ id: "a", text: "Atlas\nProjektplanung", summary: "Plan" }]; },
  }) });
  t.after(() => db.shutdown());
  const found = await db.searchByTopic("a", "Atlas Projektplanung", { forHumanEdit: true });
  assert.deepEqual(found.map(r => r.id), ["a"]);
});
