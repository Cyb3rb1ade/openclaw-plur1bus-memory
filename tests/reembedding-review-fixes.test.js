// 7.27.0 review fixes: writer gate, capture deferral, default-engine space registration, dashboard timestamp.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import { MemoryDB } from "../engine/store/memory-db.js";
import { createEngine } from "../engine/create-engine.js";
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

  it("keeps the turn and runs it again once the gate is released", async () => {
    let calls = 0;
    const seen = [];
    const guard = { automatic: () => {
      calls += 1;
      return calls <= 2 ? { allowed: false, reason: "migration_switching", retryable: true } : { allowed: true };
    } };
    const captureTurn = createTurnCapture({ host: { logger: quiet }, workspacePolicyGuard: guard, maintenanceDeferPollMs: 5, classifyHostIncognitoSession: async () => { seen.push("classified"); return false; } });
    assert.equal(await captureTurn(event, hookCtx, opts()), undefined);
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.ok(calls >= 4, `guard consulted again after the first denial (${calls})`);
  });

  it("does not defer a disabled workspace", async () => {
    let calls = 0;
    const captureTurn = createTurnCapture({ host: { logger: quiet }, workspacePolicyGuard: { automatic: () => { calls += 1; return { allowed: false, reason: "workspace_disabled" }; } }, maintenanceDeferPollMs: 5 });
    await captureTurn(event, hookCtx, opts());
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(calls, 1, "checked once in the turn, never polled again");
  });

  it("reads the gate once per turn: a gate that opens in between neither runs the turn twice nor loses it", async () => {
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

  it("logs a deferred capture that finds the gate closed for another reason", async () => {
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
    await new Promise((resolve) => setTimeout(resolve, 150));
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
