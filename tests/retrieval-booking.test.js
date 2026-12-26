import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { connect } from "@lancedb/lancedb";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { recordFeedback } from "../lib/feedback-log.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { createUserLedgerMaintenance } from "../engine/recall/namespace-recall.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { processRetrievalLedger, updateFeedbackDynamics } from "../lib/jobs/memory-dynamics-maintenance.js";

const id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const field = "retrievalOperationId";

function fixture(scope, marker) {
  const root = makeTempDir("booking-");
  const workspaceKey = scope === "workspace" ? "workspace:v1:test" : scope === "user" ? "alice" : null;
  const store = agent => createNeoStore(root, scope === "workspace" ? workspaceKey : agent);
  const receipts = scope === "user" ? { ...createNeoStore(join(root, "receipts"), "alice") } : undefined;
  const opts = agentId => ({ agentId, workspaceKey, receipts, logger });
  const row = { id, retrievalCount: 4, memoryStrength: 0.4, ...(marker === undefined ? {} : { [field]: marker }) };
  const writes = [];
  const db = {
    init() {}, writeKey: key => root + key,
    getById: async () => ({ ...row }),
    async update(key, patch) { writes.push(patch); Object.assign(row, patch); },
  };
  const add = (agentId, timestamp) => store(agentId).appendRetrievalLedger([{ agentId, workspaceKey, timestamp, selectedIds: [id] }]);
  const run = (agent, api = db, journal = store(agent)) => processRetrievalLedger(api, journal, opts(agent));
  const pending = () => Object.values(store("a").readRunStateStrict().memoryDynamics)[0].pendingReinforcements?.[0];
  const interrupt = async committed => {
    const journal = store("a");
    let saves = 0;
    const interrupted = { ...journal, updateRunState(fn) {
      if (++saves === 2) throw new Error("interrupted");
      return journal.updateRunState(fn);
    } };
    if (committed) await assert.rejects(run("a", db, interrupted), /interrupted/);
    else assert.equal((await run("a", { ...db, async update() { throw new Error("before"); } }, interrupted)).failed, 1);
  };
  const next = async () => {
    if (scope === "private") return recordFeedback(root, "question", id, "positive", {}, {
      agentId: "a", dbPool: { getDb: () => db }, applyDynamics: true, privateRetrievalStore: () => store("a"),
    });
    add("b", 100);
    if (scope === "workspace") return runConsolidation(db, "b", {
      logger, neoStore: store("b"), workspaceKey, workspaceDir: root,
      aclPartition: { agentId: "b", scope, workspaceIdentity: workspaceKey },
    });
    const schedule = createUserLedgerMaintenance({
      runtimeScheduler: { enqueueCapture: (_, meta, fn) => fn(new AbortController().signal) },
      detachPostTurnWork: fn => fn, workspacePolicyGuard: { automatic: () => ({ allowed: true }) },
      createPartitionScopedDb: raw => raw, userReceipts: () => receipts,
      sharedMemoryPool: { withUserDb: (_, fn) => fn(db) }, logger,
    });
    return schedule({ agentId: "b", userPrincipal: workspaceKey },
      { agentId: "b", scope, ownerUserId: workspaceKey }, store("b"));
  };
  return { db, row, writes, add, run, next, interrupt, pending, store, receipts };
}

for (const scope of ["private", "workspace", "user"]) {
  for (const marker of [undefined, null, "", randomUUID()]) for (const committed of [false, true]) {
    const label = marker === undefined ? "legacy" : marker === null ? "null" : marker ? "existing" : "empty";
    test("A8 N31/35/36/37/38 " + scope + " " + label + " committed=" + committed, async () => {
      const f = fixture(scope, marker);
      f.add("a", 100);
      f.add("a", 200);
      await f.interrupt(committed);
      const intent = f.pending();
      assert.equal(f.row.retrievalCount, committed ? 6 : 4);
      assert.equal(intent.selections.length, 2);
      if (marker !== undefined) {
        assert.match(intent.operation, /^[a-f0-9-]{36}$/);
        assert.equal(f.row[field], committed ? intent.operation : marker);
      }
      await f.next();
      await f.run("a");
      await f.run("a");
      assert.equal(f.row.retrievalCount, 7);
      assert.equal(f.writes.length, 2);
      if (marker === undefined) assert.ok(f.writes.every(p => !(field in p)));
      else {
        for (const patch of f.writes) assert.ok(patch[field] && patch.retrievalCount);
        assert.notEqual(f.writes[0][field], f.writes[1][field]);
      }
    });
  }

  test("A8 N34/38 concurrent " + scope, async () => {
    const f = fixture(scope, null);
    f.add("a", 100);
    await Promise.all([f.run("a"), f.next(), f.run("a")]);
    assert.equal(f.row.retrievalCount, 6);
    assert.equal(new Set(f.writes.map(p => p[field])).size, 2);
  });

  test("A8 identical count and timestamp cannot prove an unrelated write " + scope, async () => {
    const f = fixture(scope, "");
    f.add("a", 100);
    await f.interrupt(true);
    const operation = f.row[field];
    f.row[field] = randomUUID();
    assert.equal((await f.run("a")).failed, 1);
    assert.equal(f.pending().operation, operation);
    assert.equal(f.writes.length, 1);
    f.row[field] = operation;
    await f.run("a");
    assert.equal(f.row.retrievalCount, 5);
  });

  test("A8 N29-2-3/9 N30-2-4 lost reply and unreadable progress " + scope, async () => {
    const f = fixture(scope, null);
    f.add("a", 100);
    await assert.rejects(f.run("a", f.db, { ...f.store("a"), readRunStateStrict() { throw new Error("unreadable"); } }), /unreadable/);
    assert.equal(f.writes.length, 0);
    await f.run("a", { ...f.db, async update(...args) { await f.db.update(...args); throw new Error("lost reply"); } });
    f.add("a", 200);
    await f.run("a");
    assert.equal(f.row.retrievalCount, 6);
    assert.equal(f.writes.length, 2);
  });
}

test("A8 the card can prove a write even if the secondary receipt disappeared", async () => {
  const f = fixture("user", null);
  f.add("a", 100);
  await f.interrupt(true);
  await f.receipts.updateRunState(() => ({}));
  await f.run("a");
  assert.equal(f.row.retrievalCount, 5);
  assert.equal(f.writes.length, 1);
});

for (const committed of [false, true]) test("A8 interrupted old journal before adding the column, committed=" + committed, async () => {
  const f = fixture("private", undefined);
  f.add("a", 100);
  await f.interrupt(committed);
  await f.store("a").updateRunState(state => {
    const intent = Object.values(state.memoryDynamics)[0].pendingReinforcements[0];
    delete intent.operation;
    return state;
  });
  f.row[field] = null;
  await f.run("a");
  assert.equal(f.row.retrievalCount, 5);
  assert.equal(f.writes.length, 1);
});

test("A8 negative feedback never replaces a pending operation", async () => {
  const f = fixture("private", "");
  f.add("a", 100);
  await f.interrupt(true);
  await updateFeedbackDynamics(f.db, id, "negative", f.store("a"));
  assert.ok(f.row[field]);
  assert.equal(f.pending().operation, f.row[field]);
  assert.ok(!(field in f.writes[1]));
  await f.run("a");
  assert.equal(f.row.retrievalCount, 5);
});

const sample = { id, text: "sample", vector: [1, 0, 0], category: "other", importance: 0.5,
  agentId: "main", createdAt: 1, retrievalCount: 4 };

async function checkLegacyAppend(table) {
  const column = (await table.schema()).fields.find(f => f.name === field);
  assert.equal(column?.nullable, true);
  const [first] = await table.query().where("id = '" + id + "'").toArray();
  const copy = { ...first, vector: Array.from(first.vector), id: randomUUID() };
  delete copy[field];
  await table.add([copy]);
  assert.equal((await table.query().where("id = '" + copy.id + "'").toArray())[0][field], null);
}

for (const mode of ["fresh", "existing", "adapter"]) test("A8 nullable text field, rollback and generation switch " + mode, async () => {
  const root = makeTempDir("switch-");
  const activeRoot = join(root, "active"), path = join(activeRoot, "main");
  if (mode !== "fresh") {
    const db = await connect(path);
    const table = await db.createTable("memories", [sample]);
    try {
      if (mode === "adapter") {
        const adapter = createDbAdapter({ basePath: activeRoot, getTable: async () => table, logger });
        await adapter._ensureDynamicsColumns("main", table);
        await checkLegacyAppend(table);
      }
    } finally { await table.close(); await db.close(); }
  }
  const store = new MemoryDB(path, 3, logger);
  let operation;
  try {
    await store.init();
    if (mode === "fresh") await store.store({ ...sample });
    await checkLegacyAppend(store.table);
    assert.equal((await store.getById(id))[field] ?? "", "");
    await updateFeedbackDynamics(store, id, "positive");
    operation = (await store.getById(id))[field];
    assert.match(operation, /^[a-f0-9-]{36}$/);
  } finally { await store.shutdown(); }
  const stateRoot = join(root, "state"), generation = "generation-target";
  const backend = createLanceGenerationBackend({ stateRoot, activeRoot, activeGeneration: "generation-active",
    activeFingerprint: { dimensions: 3, fingerprintId: "embedding:v1:sha256:source" } });
  try {
    const [{ tables }] = await backend.inventoryActiveGeneration();
    await backend.createQuarantinedGeneration({ generation, fingerprintId: "embedding:v1:sha256:target", dimensions: 4, tables });
    const rows = await backend.readSourceBatch("main/memories", { offset: 0, limit: 10 });
    await backend.writeTargetBatch(generation, "main/memories", rows.map(r => ({ ...r, vector: [0, 0, 0, 1] })));
  } finally { await backend.close(); }
  const target = join(stateRoot, "generations", generation, "main");
  for (const active of [target, path]) {
    const db = new MemoryDB(active, active === target ? 4 : 3, logger);
    try {
      await db.init();
      const row = await db.getById(id);
      assert.equal(row[field], operation);
      assert.equal(Number(row.retrievalCount), 5);
      await checkLegacyAppend(db.table);
    } finally { await db.shutdown(); }
  }
});

test("A8-1 reserve before binding, including a crash at either file", async () => {
  for (const stage of ["reserve", "bind"]) {
    const f = fixture("user", "");
    f.add("a", 100);
    const target = stage === "reserve" ? f.receipts : { ...f.store("a") };
    const save = target.updateRunState;
    target.updateRunState = () => { throw new Error(stage); };
    await assert.rejects(f.run("a", f.db, stage === "reserve" ? f.store("a") : target), new RegExp(stage));
    target.updateRunState = save;
    await f.next();
    await f.run("a");
    await f.run("a");
    assert.equal(f.row.retrievalCount, 6);
    assert.deepEqual(f.receipts.readRunStateStrict(), {});
  }
});

for (const upgraded of [false, true]) test("A8-2 missing legacy shared proof, upgraded=" + upgraded, async () => {
  const f = fixture("user");
  f.add("a", 100);
  await f.interrupt(true);
  await f.receipts.updateRunState(() => ({}));
  if (upgraded) f.row[field] = null;
  await f.run("a");
  assert.equal(f.row.retrievalCount, 5);
  assert.ok(f.pending());
});

for (const unreadable of [false, true]) test("A8-3 second legacy write loses its reply, unreadable=" + unreadable, async () => {
  const other = randomUUID();
  const f = fixture("private");
  f.add("a", 100);
  f.store("a").appendRetrievalLedger([{ agentId: "a", timestamp: 200, selectedIds: [other] }]);
  const second = { id: other, retrievalCount: 4, memoryStrength: 0.4 };
  let wrote = false;
  const db = { ...f.db, getById: async key => {
    if (wrote && unreadable && key === other) throw new Error("failed read");
    return key === id ? f.row : second;
  }, update: async (key, patch) => {
    Object.assign(key === id ? f.row : second, patch);
    if (key === other) { wrote = true; throw new Error("lost reply"); }
  } };
  if (unreadable) await assert.rejects(f.run("a", db), /failed read/);
  else await f.run("a", db);
  wrote = false;
  await f.run("a", db);
  assert.deepEqual([f.row.retrievalCount, second.retrievalCount], [5, 5]);
});

for (const together of [false, true]) test("A8-4 recover an isolated gap after journal rotation, together=" + together, async () => {
  const f = fixture("private", null);
  const other = randomUUID();
  const store = f.store("a");
  const second = { id: other, retrievalCount: 4, memoryStrength: 0.4, [field]: "" };
  store.appendRetrievalLedger([{ agentId: "a", timestamp: 100, selectedIds: together ? [id, other] : [id] }]);
  const single = f.db.getById;
  f.db.getById = key => key === id ? single(key) : null;
  await f.interrupt(true);
  const operation = f.row[field];
  f.row[field] = "older-generation";
  const db = { ...f.db, getById: async key => key === id ? f.row : second,
    update: async (key, patch) => Object.assign(key === id ? f.row : second, patch) };
  store.appendRetrievalLedger([{ agentId: "a", timestamp: 200, selectedIds: [id, other] }]);
  for (let i = 0; i < 2; i++) assert.equal((await f.run("a", db)).failed, 1);
  assert.equal(f.row.retrievalCount, 5);
  assert.equal(second.retrievalCount, together ? 6 : 5);
  f.row[field] = operation;
  const rotated = { ...store, readRetrievalLedger: () => [] };
  await f.run("a", db, rotated);
  await f.run("a", db, rotated);
  assert.equal(f.row.retrievalCount, 6);
  assert.equal(second.retrievalCount, together ? 6 : 5);
  assert.ok(!f.pending());
});

test("A8-7 a failed durability barrier stops the table update", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = fixture("private", null);
  f.add("a", 100);
  const hook = t.mock.method(fs, "fsyncSync", () => { throw new Error("sync failed"); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(f.run("a"), /sync failed/);
    assert.equal(f.writes.length, 0);
  } finally { hook.mock.restore(); syncBuiltinESMExports(); }
  await f.run("a");
  assert.equal(f.row.retrievalCount, 5);
});

for (const stage of ["queue", "before", "after"]) test("A8-5 positive feedback survives interruption at " + stage, async () => {
  const { recordFeedbackBatch } = await import("../lib/feedback-log.js");
  const f = fixture("private", null);
  const dir = makeTempDir("deferred-");
  const store = f.store("a");
  const jobs = [];
  let stop = true;
  const db = { ...f.db, async update(key, patch) {
    if (stop && stage === "before") throw new Error("unavailable");
    await f.db.update(key, patch);
    if (stop && stage === "after") throw new Error("reply lost");
  } };
  const submit = () => recordFeedbackBatch(dir, [{ query: "question", memoryId: id, feedback: "positive" }], {
    agentId: "a", applyDynamics: true, dbPool: { getDb: () => db }, privateRetrievalStore: () => store,
    dynamicsScheduler: run => jobs.push(run), feedbackEventId: "the-same-outcome",
  });
  submit();
  assert.equal(f.writes.length, 0);
  if (stage !== "queue") await jobs.shift()();
  stop = false;
  await processRetrievalLedger(db, f.store("a"), { agentId: "a", workspaceKey: "a" });
  assert.equal(f.row.retrievalCount, 5);
  submit();
  for (const run of jobs) await run();
  assert.equal(f.writes.length, 1);
});

test("A8-5 correction reinforcement survives a failed write", async () => {
  const f = fixture("private", null);
  const store = { ...f.store("a"), aclBindings: { agentId: "a" } };
  const db = { ...f.db, async update() { throw new Error("failed"); } };
  await assert.rejects(updateFeedbackDynamics(db, id, "positive", store, "correction"), /failed/);
  await processRetrievalLedger(f.db, store, { agentId: "a", workspaceKey: "a" });
  assert.equal(f.row.retrievalCount, 5);
});
