import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { verifyMigrationConfirmationBinding } from "../lib/reembedding/confirmation.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createReembeddingLifecycle } from "../lib/reembedding/lifecycle.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sourceFingerprint = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "source-model", revision: "source-revision", dimensions: 3 }, []);
const targetFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "target-model", dimensions: 4 }, []);
const DAY = 24 * 60 * 60 * 1000;

const rowId = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const makeRow = (index) => ({
  id: rowId(index), vector: [1, 0, 0], text: `memory ${index}`, agentId: "agent-a", status: "active", createdAt: 1_000 + index, updatedAt: 1_000 + index,
});

describe("reembedding lifecycle (7.27.0)", () => {
  let root;
  let activeRoot;
  let stateRoot;
  let clock;
  let audits;
  let auditOk;
  let handles;
  let selection;

  it("keeps a Neo backup only with the generation that owns it", async () => {
    const record = { state: "completed", id: "m", source: { generation: "g1" }, target: { generation: "g2" } };
    const lifecycle = createReembeddingLifecycle({
      stateStore: { transition() {}, list: () => [record] },
      backend: {
        removeGeneration() { assert.fail("dry run"); },
        listGenerations: () => ["g1", "g2"].map(generation => ({ generation, manifest: {}, mtimeMs: 1, bytes: 42 })),
      },
      neoSidecar: { holdsBackup: () => true },
      appendAudit: () => true,
    });
    const result = await lifecycle.cleanup();
    assert.deepEqual(result.candidates.map(item => item.generation), ["g1"]);
    assert.deepEqual(result.kept, [{ generation: "g2", reason: "neo_backup" }]);
  });

  const open = ({ embedder } = {}) => {
    const backend = createLanceGenerationBackend({ stateRoot, activeRoot, activeGeneration: "generation-active", activeFingerprint: sourceFingerprint });
    const stateStore = createMigrationStateStore({ stateRoot, now: () => clock });
    const coordinator = createReembeddingCoordinator({
      stateStore,
      backend,
      createTargetProvider: async () => ({
        async embedBatch(texts) { if (embedder) await embedder(); return texts.map((text) => [text.length, 1, 2, 3]); },
        async shutdown() {},
      }),
      plannerDependencies: { now: () => clock, randomBytes: () => Buffer.alloc(32, 8), statDisk: async () => ({ freeBytes: 1e9 }), probeTargetProvider: async () => [0, 1, 2, 3] },
      runValidationProbes: async () => ({ semanticRecall: true }),
    });
    const driver = createCopyDriver({
      coordinator, stateStore, backend, maintenanceGate: createMemoryMaintenanceGate(),
      runValidationProbes: async () => ({ semanticRecall: true }), now: () => clock,
      limits: { remoteBatchSize: 4, retryDelayMs: 0, batchRetries: 1 },
    });
    const lifecycle = createReembeddingLifecycle({
      stateStore, backend, driver, now: () => clock,
      readActiveSelection: () => selection,
      appendAudit: (entry) => { audits.push(entry); return auditOk; },
    });
    const handle = { backend, stateStore, coordinator, driver, lifecycle };
    handles.push(handle);
    return handle;
  };

  const plan = async (handle, id = "migration-lc", generation = "generation-target") => {
    const planned = await handle.coordinator.plan({ id, targetGeneration: generation, target: { fingerprint: targetFingerprint } });
    return { id, token: planned.confirmation.token };
  };

  beforeEach(async () => {
    root = makeTempDir("plur1bus-lifecycle-");
    activeRoot = join(root, "active");
    stateRoot = join(root, "state");
    clock = Date.now();
    audits = [];
    auditOk = true;
    handles = [];
    selection = { generation: null };
    const db = await connect(join(activeRoot, "agent-a"));
    await db.createTable("memories", Array.from({ length: 9 }, (_, index) => makeRow(index + 1)));
  });

  afterEach(async () => {
    for (const handle of handles) {
      try { await handle.driver.stop(); } catch { /* stopped */ }
      try { await handle.coordinator.shutdown(); } catch { /* closed */ }
    }
  });

  const generationDir = (name) => join(stateRoot, "generations", name);

  it("cancels a validated migration, keeps its generation and refuses further work", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");

    const cancelled = await handle.lifecycle.cancel({ id, reason: "changed my mind" });
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.error.code, "cancelled");
    assert.equal(existsSync(generationDir("generation-target")), true);
    await assert.rejects(handle.lifecycle.cancel({ id }), { code: "cancel_not_allowed" });
    await assert.rejects(handle.driver.start({ id, token }));
    // A cancelled migration no longer blocks a new plan.
    const next = await plan(handle, "migration-next", "generation-next");
    assert.equal(handle.stateStore.get(next.id).state, "planned");
  });

  it("stops a running copy at the batch boundary before it ends the migration", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let started;
    const reached = new Promise((resolve) => { started = resolve; });
    const handle = open({ embedder: async () => { started(); await gate; } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await reached;
    const pending = handle.lifecycle.cancel({ id });
    release();
    const record = await pending;
    assert.equal(record.state, "cancelled");
    assert.equal(handle.driver.status(id).active, false);
    assert.equal(record.receipts.copy.phase, "cancelled");
  });

  it("discards the generation with an audit entry, and only for an ended migration", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    await assert.rejects(handle.lifecycle.discard({ id }), { code: "discard_not_allowed" });
    await handle.lifecycle.cancel({ id });

    auditOk = false;
    await assert.rejects(handle.lifecycle.discard({ id }), { code: "audit_failed" });
    assert.equal(existsSync(generationDir("generation-target")), true, "a failed audit write removes nothing");

    auditOk = true;
    const result = await handle.lifecycle.discard({ id });
    assert.equal(result.removed, true);
    assert.ok(result.bytes > 0);
    assert.equal(existsSync(generationDir("generation-target")), false);
    assert.equal(audits.at(-1).event, "reembedding.generation_discard");
    assert.equal(audits.at(-1).generation, "generation-target");
    assert.equal(handle.stateStore.get(id).receipts.discarded.generation, "generation-target");
    const again = await handle.lifecycle.discard({ id });
    assert.equal(again.alreadyDiscarded, true);
    // The source data is untouched.
    assert.equal((await handle.backend.listSourceIds("agent-a/memories")).ids.length, 9);
  });

  it("never removes the active generation", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    await handle.lifecycle.cancel({ id });
    selection = { generation: "generation-target" };
    await assert.rejects(handle.lifecycle.discard({ id }), { code: "discard_active_generation" });
    await assert.rejects(handle.backend.removeGeneration("generation-target", { protect: ["generation-target"] }), /active/);
    await assert.rejects(handle.backend.removeGeneration("generation-active"), /active/);
    assert.equal(existsSync(generationDir("generation-target")), true);
  });

  it("cleans up only after the grace period and only on explicit apply", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    await handle.lifecycle.cancel({ id });
    const dry = await handle.lifecycle.cleanup();
    assert.equal(dry.dryRun, true);
    assert.deepStrictEqual(dry.candidates, []);
    assert.equal(dry.kept[0].reason, "grace");

    clock += 15 * DAY;
    const aged = await handle.lifecycle.cleanup();
    assert.equal(aged.dryRun, true);
    assert.equal(aged.candidates.length, 1);
    assert.equal(existsSync(generationDir("generation-target")), true, "a dry run removes nothing");

    const applied = await handle.lifecycle.cleanup({ apply: true });
    assert.equal(applied.removed.length, 1);
    assert.equal(existsSync(generationDir("generation-target")), false);
    assert.equal(handle.stateStore.get(id).receipts.discarded.generation, "generation-target");
    assert.equal(audits.length, 1);
  });

  it("redacts secrets in the cleanup failure report", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    await handle.lifecycle.cancel({ id });
    clock += 15 * DAY;
    const failing = createReembeddingLifecycle({
      stateStore: handle.stateStore, driver: handle.driver, now: () => clock,
      backend: { ...handle.backend, removeGeneration: async () => { throw new Error("remove failed sk-proj-abcdefghijklmnopqrstuvwx"); } },
      readActiveSelection: () => selection,
      appendAudit: (entry) => { audits.push(entry); return auditOk; },
    });
    const applied = await failing.cleanup({ apply: true });
    assert.equal(applied.failed.length, 1);
    assert.ok(!applied.failed[0].message.includes("sk-proj-abcdefghijklmnopqrstuvwx"), applied.failed[0].message);
  });

  it("keeps generations that an unfinished migration or the selection still needs", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    clock += 30 * DAY;
    const inUse = await handle.lifecycle.cleanup({ graceDays: 0, apply: true });
    assert.deepStrictEqual(inUse.removed, []);
    assert.equal(inUse.kept.find((item) => item.generation === "generation-target").reason, "in_use");
    await assert.rejects(handle.lifecycle.cleanup({ graceDays: -1 }), { code: "invalid_grace" });
  });

  it("issues a new token after a restart, bound to the plan digest, and revokes the old one", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    const before = handle.stateStore.get(id);

    // Restart: a fresh store instance sees only hashes on disk.
    const reopened = createMigrationStateStore({ stateRoot, now: () => clock });
    const lifecycle = createReembeddingLifecycle({ stateStore: reopened, backend: handle.backend, now: () => clock, appendAudit: () => true });
    const fresh = await lifecycle.reissueToken({ id, ttlMs: 60 * 60 * 1000 });
    assert.notEqual(fresh.token, token);
    const record = reopened.get(id);
    assert.equal(record.planDigest, before.planDigest);
    assert.equal(record.confirmation.planDigest, before.planDigest);
    assert.equal(record.confirmation.expiresAt, clock + 60 * 60 * 1000);
    assert.equal(verifyMigrationConfirmationBinding(fresh.token, record.confirmation), true);
    assert.equal(verifyMigrationConfirmationBinding(token, record.confirmation), false);
    const onDisk = readFileSync(reopened.statePath, "utf8");
    assert.equal(onDisk.includes(fresh.token), false);
    assert.equal(onDisk.includes(token), false);
    assert.match(record.confirmation.tokenHash, /^[a-f0-9]{64}$/);

    // The new token drives the migration.
    await handle.driver.start({ id, token: fresh.token });
    await handle.driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");
    await assert.rejects(lifecycle.reissueToken({ id, ttlMs: 10 }), { code: "invalid_ttl" });
    await lifecycle.cancel({ id });
    await assert.rejects(lifecycle.reissueToken({ id }), { code: "reissue_not_allowed" });
  });

  it("refuses to re-issue a token while a copy job is running and leaves the job intact", async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    let started;
    const reached = new Promise((resolve) => { started = resolve; });
    const handle = open({ embedder: async () => { started(); await gate; } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await reached;
    await assert.rejects(handle.lifecycle.reissueToken({ id }), { code: "reissue_not_allowed" });
    release();
    await handle.driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");
  });

  it("changes nothing without an explicit call (7.26.1 behavior)", async () => {
    const handle = open();
    const { id } = await plan(handle);
    assert.equal(handle.stateStore.get(id).state, "planned");
    assert.equal(existsSync(generationDir("generation-target")), false);
    assert.equal(audits.length, 0);
  });
});
