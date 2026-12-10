/**
 * 7.27.0: crash windows of the switch and the switch back. A crash is simulated by dropping every in-memory object and
 * building new ones (state store, Neo sidecar, recovery) over the same temp directories.
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

import { createNeoStore } from "../lib/neo-arch.js";
import { readNeoVectorSpaceMarker, setNeoVectorSpace } from "../lib/neo-vector-space.js";
import { createMigrationConfirmation } from "../lib/reembedding/confirmation.js";
import { embeddingFingerprintId, normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createNeoSidecar } from "../lib/reembedding/neo-sidecar.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createReembeddingSwitchRecovery, createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const planDigest = `sha256:${"a".repeat(64)}`;
const sourceFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "source", dimensions: 3 }, []);
const targetFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "target", dimensions: 4 }, []);
const SOURCE_SPACE = embeddingFingerprintId(sourceFingerprint);
const TARGET_SPACE = embeddingFingerprintId(targetFingerprint);
const secretRef = { source: "env", provider: "default", id: "OPENAI_API_KEY" };
const NOW = Date.parse("2026-12-10T00:00:00Z");
const OK_PROBE = async () => ({ readiness: true, store: true, recall: true });
const gate = { enter: async () => {}, exit: async () => {} };

async function seedRecord(stateStore, { id = "mig-1", stopAt = "ready_to_switch" } = {}) {
  const confirmation = createMigrationConfirmation({ planDigest, expiresAt: NOW + 3_600_000, randomBytes: () => Buffer.alloc(32, 5) });
  let record = await stateStore.create({
    id,
    state: "planned",
    planDigest,
    confirmation: confirmation.persisted,
    source: { generation: "gen-source", selection: { mode: "legacy" }, fingerprint: sourceFingerprint, fingerprintId: SOURCE_SPACE, secretRef, tables: [], configRevision: "c" },
    target: { generation: "gen-target", fingerprint: targetFingerprint, fingerprintId: TARGET_SPACE },
    cursor: { tableIndex: 0, offset: 0, completedRows: 0, providerCalls: 0, bytes: 0 },
    receipts: { validation: { semanticRecall: true }, copy: { phase: "done" } },
  });
  const path = ["planned", "confirmed", "running", "validating", "ready_to_switch", "switching", "completed"];
  for (let i = 0; i < path.length - 1 && path[i] !== stopAt; i += 1) {
    record = await stateStore.transition(id, path[i], path[i + 1], { expectedRevision: record.revision });
  }
  return { record, token: confirmation.token };
}

describe("crash between rollback_planned and rolling_back (7.27.0)", () => {
  let stateRoot;
  beforeEach(() => { stateRoot = makeTempDir("plur1bus-crash-rb-"); });
  const freshStore = () => createMigrationStateStore({ stateRoot, now: () => NOW });

  const crashAtRollbackPlanned = async () => {
    const first = freshStore();
    await seedRecord(first, { stopAt: "completed" });
    const record = first.get("mig-1");
    await first.transition("mig-1", "completed", "rollback_planned", { expectedRevision: record.revision });
  };

  it("blocks a new plan until the startup recovery resolves it, then lets the target stay active", async () => {
    await crashAtRollbackPlanned();
    const store = freshStore(); // the new process
    assert.equal(store.get("mig-1").state, "rollback_planned");
    await assert.rejects(seedRecord(store, { id: "mig-2", stopAt: "planned" }), { code: "reembedding_active_conflict" });

    const audits = [];
    const mutations = [];
    const recovery = createReembeddingSwitchRecovery({
      stateStore: store,
      readActiveSelection: async () => ({ generation: "gen-target" }),
      mutateSelection: async (selection) => mutations.push(selection),
      probeRuntime: async () => assert.fail("no probe: the config was never touched"),
      appendAudit: (entry) => { audits.push(entry); return true; },
      now: () => NOW,
    });
    const done = await recovery.start();
    await recovery.shutdown();
    assert.equal(done.state, "completed");
    assert.deepEqual(done.error, { code: "rollback_interrupted", rollbackRestored: true });
    assert.deepEqual(mutations, [], "the recovery never writes the config");
    assert.deepEqual(audits, [{ event: "reembedding.rollback_planned_recovered", migrationId: "mig-1", outcome: "completed", at: NOW }]);

    await seedRecord(freshStore(), { id: "mig-2", stopAt: "planned" });
    assert.equal(freshStore().get("mig-2").state, "planned");
  });

  it("is idempotent: a second start finds nothing to do", async () => {
    await crashAtRollbackPlanned();
    const recoverOnce = async () => {
      const recovery = createReembeddingSwitchRecovery({
        stateStore: freshStore(),
        readActiveSelection: async () => ({ generation: "gen-target" }),
        mutateSelection: async () => assert.fail("no write"),
        probeRuntime: OK_PROBE,
      });
      const result = await recovery.start();
      await recovery.shutdown();
      return result;
    };
    assert.equal((await recoverOnce()).state, "completed");
    assert.equal(await recoverOnce(), null);
  });

  it("goes forward through rolling_back when the config already names the source", async () => {
    await crashAtRollbackPlanned();
    const probes = [];
    const recovery = createReembeddingSwitchRecovery({
      stateStore: freshStore(),
      readActiveSelection: async () => ({ generation: null }),
      mutateSelection: async () => assert.fail("no write"),
      probeRuntime: async (input) => { probes.push(input.expectedGeneration); return OK_PROBE(); },
    });
    const done = await recovery.start();
    await recovery.shutdown();
    assert.equal(done.state, "rolled_back");
    assert.deepEqual(probes, [null]);
  });

  it("a rollback that did not crash is unchanged", async () => {
    const store = freshStore();
    await seedRecord(store, { stopAt: "completed" });
    const runtime = createReembeddingSwitchRuntime({
      stateStore: store, maintenanceGate: gate, now: () => NOW,
      mutateSelection: async () => {}, readActiveSelection: async () => ({ generation: "gen-target" }),
    });
    assert.equal((await runtime.rollbackSwitch({ id: "mig-1", acknowledgeLostWrites: true })).state, "rolling_back");
  });
});

describe("crash between the Neo adoption and the config write (7.27.0)", () => {
  let root;
  let neoRoot;
  let generations;
  let stateRoot;
  const COPY = { phase: "done" };

  const candidate = (id, statement) => ({
    id, workspaceKey: "ws", agentId: "agent-a", statement, normalizedStatement: statement.toLowerCase(),
    sourceTurnIds: ["t"], status: "candidate", embeddingStatus: "pending", impact: "low",
    visibility: { scope: "agent_private" },
    origin: { kind: "user_claim", role: "user", trustLevel: "user_asserted", sourceTurnIds: ["t"], capturedBy: "test" },
    createdAt: new Date(NOW - 86_400_000).toISOString(),
  });

  beforeEach(async () => {
    root = makeTempDir("plur1bus-crash-neo-");
    neoRoot = join(root, "_neo");
    generations = join(root, "generations");
    stateRoot = join(root, "state");
    mkdirSync(join(generations, "gen-target"), { recursive: true });
    const store = createNeoStore(neoRoot, "ws");
    const items = [candidate("c-a", "Der Server steht im Keller."), candidate("c-b", "Eva trinkt Tee.")];
    store.appendCandidates(items);
    store.appendEmbeddingQueue(items);
    await store.drainEmbeddingQueue({ impact: "low", maxItems: 10, embedder: () => [1, 0, 0], dimensions: 3 });
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
  });
  afterEach(() => { setNeoVectorSpace(neoRoot, null); });

  const freshStore = () => createMigrationStateStore({ stateRoot, now: () => NOW });
  // A "process": new state store, new sidecar over the same directories.
  const processOf = () => {
    const stateStore = freshStore();
    const sidecar = createNeoSidecar({
      neoRoot,
      stateStore,
      generationPath: (generation) => (existsSync(join(generations, generation)) ? join(generations, generation) : null),
      getProvider: async () => ({ embedBatch: async (texts) => texts.map(() => [1, 1, 0, 0]) }),
      limits: { localBatchSize: 2, remoteBatchSize: 2 },
    });
    return { stateStore, sidecar };
  };
  const markerOf = () => readNeoVectorSpaceMarker(createNeoStore(neoRoot, "ws").paths.workspaceDir);
  const recoveryOf = ({ stateStore, sidecar }, { active = null } = {}) => createReembeddingSwitchRecovery({
    stateStore,
    readActiveSelection: async () => ({ generation: active }),
    mutateSelection: async () => assert.fail("config must not change"),
    probeRuntime: OK_PROBE,
    revertNeoSidecar: sidecar.revertSwitch,
  });

  const crashedAfterAdoption = async (stopAt) => {
    const first = processOf();
    const { record, token } = await seedRecord(first.stateStore, { stopAt: "ready_to_switch" });
    await first.sidecar.start({ id: record.id, token });
    await first.sidecar.whenIdle();
    await first.sidecar.prepareSwitch(first.stateStore.get(record.id));
    if (stopAt === "switching") {
      const ready = first.stateStore.get(record.id);
      await first.stateStore.transition(record.id, "ready_to_switch", "switching", { expectedRevision: ready.revision });
    }
    assert.equal(markerOf().space, TARGET_SPACE, "the adoption stamped the new space");
    setNeoVectorSpace(neoRoot, null); // the process dies; the in-memory registration goes with it
    return record.id;
  };

  it("restores the previous vectors when the process died before the switching transition", async () => {
    const id = await crashedAfterAdoption("ready_to_switch");
    const next = processOf();
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.equal(next.sidecar.holdsBackup(next.stateStore.get(id)), true);
    await recoveryOf(next).start();
    assert.equal(next.sidecar.holdsBackup(next.stateStore.get(id)), false);
    assert.equal(markerOf(), null);
    assert.ok(createNeoStore(neoRoot, "ws").readVector("c-a"), "the old vectors are served again");
  });

  it("restores them when the process died after the switching transition and before the config write", async () => {
    const id = await crashedAfterAdoption("switching");
    const next = processOf();
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    const done = await recoveryOf(next).start();
    assert.equal(done.state, "failed");
    assert.equal(done.error.code, "switch_target_not_activated");
    assert.equal(markerOf(), null);
    assert.equal(next.sidecar.holdsBackup(next.stateStore.get(id)), false);
  });

  it("retries an interrupted revert of a failed migration at the next start", async () => {
    const id = await crashedAfterAdoption("switching");
    // The previous run ended the migration but died before the revert finished.
    const crashed = processOf();
    const record = crashed.stateStore.get(id);
    await crashed.stateStore.transition(id, "switching", "failed", { expectedRevision: record.revision, patch: { error: { code: "switch_target_not_activated", rollbackRestored: true } } });
    assert.equal(markerOf().space, TARGET_SPACE, "the marker is still there");

    const next = processOf();
    setNeoVectorSpace(neoRoot, SOURCE_SPACE);
    assert.equal(await recoveryOf(next).start(), null);
    assert.equal(markerOf(), null);
    assert.equal(next.sidecar.holdsBackup(next.stateStore.get(id)), false);
  });

  it("leaves the sidecar of a failed migration alone while the config names its target", async () => {
    const id = await crashedAfterAdoption("switching");
    const crashed = processOf();
    const record = crashed.stateStore.get(id);
    await crashed.stateStore.transition(id, "switching", "failed", { expectedRevision: record.revision, patch: { error: { code: "rollback_restore_failed", rollbackRestored: false } } });
    const next = processOf();
    await recoveryOf(next, { active: "gen-target" }).start();
    assert.equal(markerOf().space, TARGET_SPACE);
    assert.equal(next.sidecar.holdsBackup(next.stateStore.get(id)), true);
  });
});
