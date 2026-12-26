// 7.27.0 review fixes: writer gate, capture deferral, default-engine space registration, dashboard timestamp.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { MemoryDB } from "../engine/store/memory-db.js";
import { createEngine } from "../engine/create-engine.js";
import { strengthenMemory } from "../lib/dreaming/light-dream.js";
import { createTurnCapture } from "../engine/capture/capture-turn.js";
import { getActiveEmbeddingSpace } from "../lib/embedding-space.js";
import { createStubHost } from "../lib/host-services.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { getNeoVectorSpace } from "../lib/neo-vector-space.js";
import { describeReembeddingForDashboard } from "../lib/setup/reembedding-dashboard.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const quiet = { info() {}, warn() {}, error() {}, debug() {} };

describe("maintenance gate as a writer guard (7.27.0)", () => {
  it("assertWritable passes without a lease and throws a retryable error while the gate is held", async () => {
    const gate = createMemoryMaintenanceGate();
    assert.doesNotThrow(() => gate.assertWritable("store"));
    await gate.enter({ reason: "reembedding_copy", migrationId: "m1" });
    assert.throws(() => gate.assertWritable("store"), (error) => error.code === "migration_switching" && error.retryable === true);
    await gate.exit({ reason: "reembedding_copy", migrationId: "m1" });
    assert.doesNotThrow(() => gate.assertWritable("store"));
  });

  it("drains native writes and rechecks the writer after asynchronous initialization", async () => {
    const gate = createMemoryMaintenanceGate();
    const input = { reason: "reembedding_switch", migrationId: "drain" };
    const db = new MemoryDB(makeTempDir("drain-db-"), 3, null, { writeGate: gate.assertWritable });
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const initializing = Promise.withResolvers();
    db.init = async () => {};
    db._prepareEntryForStore = row => row;
    let calls = 0;
    db.table = { add: () => { calls++; started.resolve(); return pending.promise; } };
    const first = db.store({ id: "first" });
    await started.promise;
    db.init = () => initializing.promise;
    const second = db.storeBatch([{ id: "second" }]);
    let entered = false;
    const freeze = gate.enter(input).then(() => { entered = true; });
    initializing.resolve();
    await assert.rejects(second, { code: "migration_switching" });
    assert.equal(entered, false);
    assert.equal(calls, 1);
    pending.resolve();
    await Promise.all([first, freeze]);
    assert.equal(entered, true);
    gate.retireWriter();
    await gate.exit(input);
    await assert.rejects(db.store({}), { code: "migration_switching" });
  });

  it("releases the lease after a bounded drain without forgetting pending scoped writes", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const gate = createMemoryMaintenanceGate();
    const db = new MemoryDB(makeTempDir("batch-gate-"), 3, null, { writeGate: gate.assertWritable });
    const pending = Promise.withResolvers();
    const work = db._inventoryWrite(() => pending.promise);
    const input = { reason: "reembedding_switch", migrationId: "drain", timeoutMs: 20 };
    for (let i = 0; i < 2; i++) {
      const freeze = gate.enter(input);
      t.mock.timers.tick(20);
      await assert.rejects(freeze, { code: "reembedding_writes_pending" });
      assert.equal(gate.status().active, false);
    }
    pending.resolve();
    await work;
    await gate.enter(input);
    await gate.exit(input);
  });

  it("blocks a late light-dream update behind the switch gate", async (t) => {
    const gate = createMemoryMaintenanceGate();
    const input = { reason: "reembedding_switch", migrationId: "late-dream" };
    const id = "11111111-1111-4111-8111-111111111111";
    const db = new MemoryDB(makeTempDir("dream-gate-"), 2, null, { writeGate: gate.assertWritable });
    t.after(() => db.shutdown());
    await db.store({ id, text: "test", vector: [0.1, 0.2], category: "fact", replayCount: 0 });
    const read = db.getById.bind(db);
    db.getById = async (key) => {
      const row = await read(key);
      await gate.enter(input);
      return row;
    };
    assert.equal(await strengthenMemory(db, id), false);
    assert.equal(Number((await read(id)).replayCount), 0);
    assert.equal(gate.status().active, true);
    await gate.exit(input);
  });

  it("MemoryDB write paths consult the gate; a database without one behaves as in 7.26.1", async () => {
    const gate = createMemoryMaintenanceGate();
    const gated = new MemoryDB(makeTempDir("gate-db-"), 3, null, { writeGate: (operation) => gate.assertWritable(operation) });
    const plain = new MemoryDB(makeTempDir("plain-db-"), 3, null);
    await gate.enter({ reason: "reembedding_switch", migrationId: "m2" });
    for (const operation of ["store", "storeBatch", "delete", "update", "purgeExpired"]) {
      assert.throws(() => gated._assertWritable(operation), (error) => error.code === "migration_switching", operation);
    }
    assert.doesNotThrow(() => plain._assertWritable("store"));
    await gate.exit({ reason: "reembedding_switch", migrationId: "m2" });
    assert.doesNotThrow(() => gated._assertWritable("store"));
    assert.throws(() => new MemoryDB(makeTempDir("bad-db-"), 3, null, { writeGate: "no" }), TypeError);
    await gate.enter({ reason: "reembedding_switch", migrationId: "m3" });
    await assert.doesNotReject(gated.purgeExpiredThrottled(null), "the throttled purge skips quietly while the gate is closed");
    await gate.exit({ reason: "reembedding_switch", migrationId: "m3" });
  });
});

describe("capture during a re-embedding freeze (7.27.0)", () => {
  const event = { sessionKey: "agent:a:main", messages: [] };
  const hookCtx = { agentId: "a" };
  const opts = () => ({ memoryCtx: { agentId: "a" }, agentContext: { origin: "user", background: false }, incognitoClassified: true });

  it("keeps the turn and runs it again once the gate is released", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const seen = [];
    const guard = { automatic: () => {
      calls += 1;
      return calls <= 2 ? { allowed: false, reason: "migration_switching", retryable: true } : { allowed: true };
    } };
    const captureTurn = createTurnCapture({ host: { logger: quiet }, workspacePolicyGuard: guard, maintenanceDeferPollMs: 5, runtimeScheduler: { enqueueCapture: id => seen.push(id) } });
    assert.equal(await captureTurn(event, hookCtx, opts()), undefined);
    assert.equal(calls, 1);
    t.mock.timers.tick(5);
    assert.equal(calls, 2);
    assert.deepEqual(seen, []);
    t.mock.timers.tick(5);
    await Promise.resolve();
    assert.equal(calls, 4, "the release poll and the retried turn both check the gate");
    t.mock.timers.tick(5);
    assert.deepEqual(seen, ["a"], "the deferred turn reaches the scheduler exactly once");
  });

  it("does not defer a disabled workspace", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let calls = 0;
    const captureTurn = createTurnCapture({ host: { logger: quiet }, workspacePolicyGuard: { automatic: () => { calls += 1; return { allowed: false, reason: "workspace_disabled" }; } }, maintenanceDeferPollMs: 5 });
    await captureTurn(event, hookCtx, opts());
    t.mock.timers.tick(60);
    assert.equal(calls, 1, "checked once in the turn, never polled again");
  });

  it("reads the gate once per turn: a gate that opens in between neither runs the turn twice nor loses it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const logs = [];
    let calls = 0;
    const guard = { automatic: () => {
      calls += 1;
      return calls === 1 ? { allowed: false, reason: "migration_switching", retryable: true } : { allowed: true };
    } };
    const logger = { ...quiet, warn: (...args) => logs.push(args.map(String).join(" ")) };
    const captureTurn = createTurnCapture({ host: { logger }, workspacePolicyGuard: guard, maintenanceDeferPollMs: 1_000 });
    assert.equal(await captureTurn(event, hookCtx, opts()), undefined);
    assert.equal(calls, 1, "the first read decides; the turn waits in the queue only");
  });

  it("logs a deferred capture that finds the gate closed for another reason", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const logs = [];
    let calls = 0;
    const guard = { automatic: () => {
      calls += 1;
      if (calls === 1) return { allowed: false, reason: "migration_switching", retryable: true };
      if (calls === 2) return { allowed: true };
      return { allowed: false, reason: "workspace_disabled" };
    } };
    const logger = { ...quiet, warn: (...args) => logs.push(args.map(String).join(" ")) };
    const captureTurn = createTurnCapture({ host: { logger }, workspacePolicyGuard: guard, maintenanceDeferPollMs: 5 });
    await captureTurn(event, hookCtx, opts());
    t.mock.timers.tick(5);
    await Promise.resolve();
    assert.ok(logs.some((line) => line.includes("deferred-dropped")), logs.join("\n"));
  });
});

describe("engine without a re-embedding (7.27.0)", () => {
  const routing = async () => ({
    parseAgentSessionKey() { return null; }, parseThreadSessionSuffix(value) { return { baseSessionKey: value, threadId: "" }; },
    normalizeOptionalAccountId(value) { return value || undefined; }, normalizeMessageChannel(value) { return value || undefined; },
    isIncognitoSessionKey() { return false; },
  });
  afterEach(() => {});

  it("registers no embedding space and no Neo marker lookup: the 7.26.1 behavior", async () => {
    const stateDir = makeTempDir("space-engine-state-");
    const baseDbPath = join(makeTempDir("space-engine-root-"), "lancedb-namespaced");
    const host = createStubHost({
      stateDir, routing, logger: quiet,
      workspaceDir: async (agentId) => { const dir = join(stateDir, "workspaces", agentId); mkdirSync(dir, { recursive: true }); return dir; },
    });
    const vector = () => Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
    const one = async () => vector();
    const engine = createEngine(host, {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: true,
      neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
      merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
      temporalContext: { enabled: false }, conversationReactivationRecall: { enabled: false },
      runtime: { recallTimeoutMs: 10_000 },
    }, { internals: { embeddings: { embed: one, embedQuery: one, embedPassage: one, embedBatch: async (texts) => texts.map(vector), shutdown: async () => {} } } });
    assert.equal(getActiveEmbeddingSpace(), null, "no stamps and no stale checks on derived indexes");
    assert.equal(getNeoVectorSpace(join(baseDbPath, "_neo")), null, "no Neo marker lookups");
    await engine.close({ budgetMs: 5_000 });
  });
});

describe("dashboard summary (7.27.0)", () => {
  it("shows the migration's updatedAt as epoch milliseconds", () => {
    const view = describeReembeddingForDashboard({
      estimate: () => null,
      stateStore: { list: () => [{ id: "m1", state: "completed", updatedAt: "2026-12-10T10:00:00.000Z", source: {}, target: {} }] },
    });
    assert.equal(view.migrations[0].updatedAt, Date.parse("2026-12-10T10:00:00.000Z"));
  });
});
