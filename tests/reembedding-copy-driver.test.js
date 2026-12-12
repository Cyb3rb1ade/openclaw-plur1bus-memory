import assert from "node:assert/strict";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sourceFingerprint = normalizeEmbeddingFingerprint({
  provider: "local-transformers",
  model: "source-model",
  revision: "source-revision",
  dimensions: 3,
}, []);
const remoteTarget = normalizeEmbeddingFingerprint({ provider: "openai", model: "target-model", dimensions: 4 }, []);
const localTarget = normalizeEmbeddingFingerprint({
  provider: "local-transformers",
  model: "local-target",
  revision: "local-revision",
  dimensions: 4,
}, []);

const rowId = (index) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const makeRow = (index, text = `memory number ${index}`) => ({
  id: rowId(index),
  vector: [1, 0, 0],
  text,
  agentId: "agent-a",
  status: "active",
  createdAt: 1_000 + index,
  updatedAt: 1_000 + index,
});

function vectorFor(text) {
  return [text.length, 1, 2, 3];
}

describe("reembedding copy driver (7.27.0)", () => {
  let root;
  let activeRoot;
  let stateRoot;
  let sourceTable;
  let opened;

  const open = ({ fingerprint = remoteTarget, embedder, limits = {}, gate = createMemoryMaintenanceGate(), probes, planId = "migration-copy", logger, monotonicNow, sleep, backendOverrides } = {}) => {
    const baseBackend = createLanceGenerationBackend({
      stateRoot,
      activeRoot,
      activeGeneration: "generation-active",
      activeFingerprint: sourceFingerprint,
    });
    const backend = backendOverrides ? { ...baseBackend, ...backendOverrides(baseBackend) } : baseBackend;
    const stateStore = createMigrationStateStore({ stateRoot, now: () => 1_000 });
    const embedCalls = [];
    const coordinator = createReembeddingCoordinator({
      stateStore,
      backend,
      createTargetProvider: async () => ({
        async embedBatch(texts) {
          embedCalls.push(texts.slice());
          if (embedder) await embedder(texts, embedCalls.length);
          return texts.map(vectorFor);
        },
        async shutdown() {},
      }),
      plannerDependencies: {
        now: () => 1_000,
        randomBytes: () => Buffer.alloc(32, 8),
        statDisk: async () => ({ freeBytes: 1_000_000_000 }),
        probeTargetProvider: async () => [0, 1, 2, 3],
      },
      runValidationProbes: async () => ({ semanticRecall: true }),
    });
    const driver = createCopyDriver({
      coordinator,
      stateStore,
      backend,
      maintenanceGate: gate,
      runValidationProbes: probes || (async () => ({ semanticRecall: true })),
      now: () => 1_000,
      ...(logger ? { logger } : {}),
      ...(monotonicNow ? { monotonicNow } : {}),
      ...(sleep ? { sleep } : {}),
      limits: { remoteBatchSize: 5, localBatchSize: 8, retryDelayMs: 0, batchRetries: 1, freezeDeltaRows: 50, ...limits },
    });
    const handle = { backend, stateStore, coordinator, driver, embedCalls, gate, planId, fingerprint };
    opened.push(handle);
    return handle;
  };

  const plan = async (handle) => {
    const planned = await handle.coordinator.plan({
      id: handle.planId,
      targetGeneration: "generation-target",
      target: { fingerprint: handle.fingerprint },
    });
    return { id: planned.record.id, token: planned.confirmation.token };
  };

  const targetIds = async (handle) => handle.backend.listTargetIds("generation-target", "agent-a/memories");
  const sourceIds = async (handle) => (await handle.backend.listSourceIds("agent-a/memories")).ids;

  beforeEach(async () => {
    opened = [];
    root = makeTempDir("plur1bus-copy-driver-");
    activeRoot = join(root, "active");
    stateRoot = join(root, "state");
    const db = await connect(join(activeRoot, "agent-a"));
    sourceTable = await db.createTable("memories", Array.from({ length: 23 }, (_, index) => makeRow(index + 1)));
  });

  afterEach(async () => {
    for (const handle of opened) {
      try { await handle.driver.stop(); } catch { /* already stopped */ }
      try { await handle.coordinator.shutdown(); } catch { /* already closed */ }
    }
  });

  it("copies across several batches, yields a validated generation and records progress", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    const started = await handle.driver.start({ id, token });
    assert.equal(started.state, "running");
    await handle.driver.whenIdle();

    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch");
    assert.ok(handle.embedCalls.length >= 5, "23 rows at batch size 5 need at least five provider calls");
    assert.deepStrictEqual(await targetIds(handle), await sourceIds(handle));
    assert.equal(record.receipts.validation.rows, 23);
    assert.equal(record.receipts.validation.dimensions, 4);
    assert.equal(record.receipts.validation.semanticRecall, true);
    assert.equal(record.receipts.copy.rowsWritten, 23);
    assert.equal(record.receipts.copy.history[0].changes, 23);
    const status = handle.driver.status(id);
    assert.equal(status.active, false);
    assert.equal(status.progress.percent, 100);
    assert.equal(handle.gate.status().active, false);
    assert.equal(await handle.driver.verifySourceUnchanged(record), undefined);
  });

  it("pulls in rows that were added, changed or deleted while the copy ran", async () => {
    const handle = open({
      embedder: async (_texts, call) => {
        if (call !== 2) return;
        await sourceTable.add([makeRow(100), makeRow(101)]);
        await sourceTable.update({ where: `id = '${rowId(1)}'`, values: { text: "memory number one, reworded" } });
        await sourceTable.delete(`id = '${rowId(2)}'`);
        await sourceTable.delete(`id = '${rowId(20)}'`);
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();

    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    const ids = await targetIds(handle);
    assert.deepStrictEqual(ids, await sourceIds(handle));
    assert.ok(ids.includes(rowId(100)) && ids.includes(rowId(101)));
    assert.ok(!ids.includes(rowId(2)) && !ids.includes(rowId(20)));
    const [reworded] = await handle.backend.readBackTargetRows("generation-target", "agent-a/memories", [rowId(1)]);
    assert.equal(reworded.text, "memory number one, reworded");
    assert.deepStrictEqual(reworded.vector.map((value) => Math.round(value)), vectorFor("memory number one, reworded"));
    assert.ok(record.receipts.copy.pass >= 2, "a delta pass followed the first pass");
    assert.equal(record.receipts.validation.rows, 23);
    assert.ok(record.receipts.copy.history.some((entry) => entry.pass === 2 && entry.changes >= 2));
  });

  it("continues after a restart in the middle of the copy without re-embedding finished rows", async () => {
    const first = open({
      embedder: async (_texts, call) => {
        if (call === 3) void first.driver.stop();
      },
    });
    const { id, token } = await plan(first);
    await first.driver.start({ id, token });
    await first.driver.whenIdle();
    const interrupted = first.stateStore.get(id);
    assert.equal(interrupted.state, "running");
    assert.equal(interrupted.receipts.copy.interrupted, true);
    assert.ok(interrupted.receipts.copy.passRowsDone > 0 && interrupted.receipts.copy.passRowsDone < 23);
    assert.equal(first.driver.status(id).progress.etaMs > 0, true);
    await first.coordinator.shutdown();

    // A new process: new store, backend, coordinator and driver on the same files.
    const second = open();
    const status = second.driver.status(id);
    assert.equal(status.active, false);
    assert.equal(status.record.state, "running");
    await second.driver.start({ id, token });
    await second.driver.whenIdle();

    const record = second.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    const embeddedTexts = [...first.embedCalls, ...second.embedCalls].flat();
    assert.equal(new Set(embeddedTexts).size, embeddedTexts.length, "no row is embedded twice across the restart");
    assert.equal(embeddedTexts.length, 23);
    assert.deepStrictEqual(await targetIds(second), await sourceIds(second));
  });

  it("pauses at a batch boundary, persists the pause and continues on start", async () => {
    const handle = open({
      embedder: async (_texts, call) => {
        if (call === 2) void handle.driver.pause({ id: "migration-copy" });
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    let record = handle.stateStore.get(id);
    assert.equal(record.state, "running");
    assert.equal(record.receipts.copy.paused, true);
    assert.equal(handle.driver.status(id).progress.paused, true);
    const callsAtPause = handle.embedCalls.length;

    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch");
    assert.equal(record.receipts.copy.paused, false);
    assert.ok(handle.embedCalls.length > callsAtPause);
  });

  it("keeps the freeze short: the last delta is the only embedding done behind the gate", async () => {
    const baseGate = createMemoryMaintenanceGate();
    let sneaked = false;
    const gate = {
      status: baseGate.status,
      exit: baseGate.exit,
      async enter(input) {
        if (!sneaked) {
          sneaked = true;
          await sourceTable.add([makeRow(200)]);
        }
        return baseGate.enter(input);
      },
    };
    const gated = [];
    const handle = open({
      gate,
      limits: { remoteBatchSize: 10 },
      embedder: async (texts) => { if (baseGate.status().active) gated.push(...texts); },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();

    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.deepStrictEqual(gated, [makeRow(200).text], "only the one late row is embedded while writes are frozen");
    assert.equal(record.receipts.validation.finalDeltaRows, 1);
    assert.equal(typeof record.receipts.validation.freezeMs, "number");
    assert.equal(baseGate.status().active, false);
    assert.deepStrictEqual(await targetIds(handle), await sourceIds(handle));
  });

  it("refuses a switch after later source writes until a catch-up pulled them in", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");

    await sourceTable.add([makeRow(300)]);
    await assert.rejects(
      handle.driver.verifySourceUnchanged(handle.stateStore.get(id)),
      (error) => error.code === "reembedding_source_changed",
    );
    await handle.driver.catchUp({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.ok((await targetIds(handle)).includes(rowId(300)));
    assert.equal(await handle.driver.verifySourceUnchanged(record), undefined);
  });

  it("pulls writes made after ready_to_switch into the target behind the switch gate", async () => {
    const handle = open();
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const ready = handle.stateStore.get(id);
    assert.equal(ready.state, "ready_to_switch");
    assert.equal(await handle.driver.catchUpForSwitch(ready), ready, "an unchanged source needs no catch-up");

    await sourceTable.add([makeRow(300), makeRow(301)]);
    await sourceTable.update({ where: `id = '${rowId(2)}'`, values: { text: "memory number two, reworded" } });
    await sourceTable.delete(`id = '${rowId(3)}'`);
    const callsBefore = handle.embedCalls.length;

    const caught = await handle.driver.catchUpForSwitch(ready);
    assert.equal(caught.state, "ready_to_switch");
    assert.ok(caught.revision > ready.revision);
    assert.deepStrictEqual(await targetIds(handle), await sourceIds(handle));
    assert.ok((await targetIds(handle)).includes(rowId(300)));
    assert.ok(!(await targetIds(handle)).includes(rowId(3)));
    assert.ok(handle.embedCalls.length > callsBefore);
    assert.equal(caught.receipts.switchCatchUp.rows, 4);
    assert.equal(caught.receipts.validation.semanticRecall, true);
    assert.equal(await handle.driver.verifySourceUnchanged(caught), undefined, "the record carries the new source versions");
    assert.equal(handle.gate.status().active, false, "the hook leaves the gate to the switch");
  });

  it("keeps ready_to_switch with a retryable error when the catch-up exceeds the freeze cap", async () => {
    let fakeClock = 0;
    let slow = false;
    const handle = open({
      limits: { remoteBatchSize: 1, freezeMaxMs: 500 },
      monotonicNow: () => fakeClock,
      embedder: async () => { if (slow) fakeClock += 1_000; },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const ready = handle.stateStore.get(id);
    assert.equal(ready.state, "ready_to_switch");

    await sourceTable.add([makeRow(400), makeRow(401), makeRow(402)]);
    slow = true;
    await assert.rejects(
      handle.driver.catchUpForSwitch(ready),
      (error) => error.code === "reembedding_catchup_timeout" && error.retryable === true,
    );
    const after = handle.stateStore.get(id);
    assert.equal(after.state, "ready_to_switch");
    assert.equal(after.revision, ready.revision, "a timed-out catch-up does not touch the record");

    slow = false;
    const caught = await handle.driver.catchUpForSwitch(after);
    assert.equal(caught.state, "ready_to_switch");
    assert.deepStrictEqual(await targetIds(handle), await sourceIds(handle));
  });

  it("asks for a normal catch-up when too many rows changed to finish behind the gate", async () => {
    const handle = open({ limits: { freezeMaxDeltaRows: 2 } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const ready = handle.stateStore.get(id);
    await sourceTable.add([makeRow(500), makeRow(501), makeRow(502)]);
    await assert.rejects(handle.driver.catchUpForSwitch(ready), (error) => error.code === "reembedding_catchup_too_large");
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");
  });

  describe("switch catch-up bounds (7.27.0)", () => {
    const readyHandle = async (options) => {
      const handle = open(options);
      const { id, token } = await plan(handle);
      await handle.driver.start({ id, token });
      await handle.driver.whenIdle();
      const ready = handle.stateStore.get(id);
      assert.equal(ready.state, "ready_to_switch", JSON.stringify(ready.error));
      return { handle, ready };
    };

    it("stops at a shutdown instead of holding the gate until the freeze cap", async () => {
      let fail = false;
      let handleRef = null;
      const realSleep = (ms, signal) => new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      const { handle, ready } = await readyHandle({
        limits: { batchRetries: 50, retryDelayMs: 1, remoteBatchSize: 1 },
        sleep: realSleep,
        embedder: async () => {
          if (!fail) return;
          if (handleRef) { const stop = handleRef.coordinator.shutdown(); handleRef = null; stop.catch(() => {}); }
          throw new Error("provider down");
        },
      });
      await sourceTable.add([makeRow(600)]);
      fail = true;
      handleRef = handle;
      await assert.rejects(
        handle.driver.catchUpForSwitch(ready),
        (error) => error.code === "reembedding_catchup_stopped" && error.retryable === true,
      );
      assert.equal(handle.stateStore.get(ready.id).revision, ready.revision);
    });

    it("counts the freeze cap from entering the hook, not from the exclusive section", async () => {
      let fakeClock = 0;
      let first = false;
      const { handle, ready } = await readyHandle({
        limits: { freezeMaxMs: 500 },
        monotonicNow: () => fakeClock,
        backendOverrides: (base) => ({
          async inventoryActiveGeneration(...args) {
            const result = await base.inventoryActiveGeneration(...args);
            if (first) { first = false; fakeClock += 1_000; }
            return result;
          },
        }),
      });
      await sourceTable.add([makeRow(610)]);
      first = true;
      await assert.rejects(
        handle.driver.catchUpForSwitch(ready),
        (error) => error.code === "reembedding_catchup_timeout" && error.retryable === true,
      );
    });

    it("cuts a hanging provider call at the freeze cap", async () => {
      let hang = false;
      // The copy itself runs with the default freeze cap: a 150 ms cap would also cut the setup on a loaded machine.
      const { ready } = await readyHandle({ embedder: () => (hang ? new Promise(() => {}) : undefined) });
      const capped = open({
        limits: { freezeMaxMs: 150 },
        monotonicNow: () => 0,
        embedder: () => (hang ? new Promise(() => {}) : undefined),
      });
      await sourceTable.add([makeRow(620)]);
      hang = true;
      await assert.rejects(
        capped.driver.catchUpForSwitch(ready),
        (error) => error.code === "reembedding_catchup_timeout" && error.retryable === true,
      );
    });

    it("does not mark a permanent budget failure as retryable", async () => {
      const { ready } = await readyHandle();
      const second = open({ limits: { maxCalls: ready.receipts.copy.providerCalls } });
      await sourceTable.add([makeRow(630)]);
      await assert.rejects(
        second.driver.catchUpForSwitch(ready),
        (error) => error.code === "budget_exceeded" && error.retryable !== true,
      );
    });
  });

  it("waits out a provider outage instead of failing the copy", async () => {
    let failures = 4;
    const handle = open({
      embedder: async () => {
        if (failures > 0) {
          failures -= 1;
          throw Object.assign(new Error("local-inference embedding unavailable: no-candidate"), { code: "EMBEDDER_UNAVAILABLE", reason: "no-candidate" });
        }
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.equal(failures, 0);
  });

  it("ends in failed with a reason when the provider keeps failing", async () => {
    const handle = open({ embedder: async () => { throw new Error("provider down"); } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "provider_error");
    assert.match(record.error.message, /provider down/);
    assert.equal(handle.driver.status(id).active, false);
    assert.equal(handle.gate.status().active, false);
  });

  it("never writes a provider secret into the state, the error or the log", async () => {
    const lines = [];
    const logger = { info() {}, debug() {}, error() {}, warn: (...args) => lines.push(args.map(String).join(" ")) };
    const secret = "sk-test-SECRETSECRET1234567890abcdef";
    const handle = open({ logger, embedder: async () => { throw new Error(`401 Authorization: Bearer ${secret} rejected`); } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.ok(!JSON.stringify(record).includes(secret), "state record");
    assert.ok(!lines.join("\n").includes(secret), "log lines");
    assert.ok(lines.length > 0, "the retry was logged");
  });

  it("releases the gate when the frozen pass exceeds its time limit and finishes unfrozen", async () => {
    const baseGate = createMemoryMaintenanceGate();
    let sneaked = false;
    const gate = {
      status: baseGate.status,
      exit: baseGate.exit,
      async enter(input) {
        if (!sneaked) {
          sneaked = true;
          await sourceTable.add([makeRow(200), makeRow(201), makeRow(202)]);
        }
        return baseGate.enter(input);
      },
    };
    const gated = [];
    let fakeClock = 0;
    const lines = [];
    const logger = { info() {}, debug() {}, error() {}, warn: (...args) => lines.push(args.map(String).join(" ")) };
    const handle = open({
      gate,
      logger,
      limits: { remoteBatchSize: 1, freezeMaxMs: 500 },
      monotonicNow: () => fakeClock,
      embedder: async (texts) => {
        if (baseGate.status().active) {
          gated.push(...texts);
          fakeClock += 1_000; // each embedding behind the gate "takes" a second

        }
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.deepStrictEqual(gated, ["memory number 200"], "the gate was released after the first late row");
    assert.ok(lines.some((line) => line.includes("freeze released")));
    assert.equal(baseGate.status().active, false);
    assert.deepStrictEqual(await targetIds(handle), await sourceIds(handle));
  });

  it("ends in failed when validation fails and always releases the freeze gate", async () => {
    const handle = open({ probes: async () => ({ semanticRecall: false }) });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "validation_failed");
    assert.equal(handle.gate.status().active, false);
  });

  it("caps the gate hold time over validation and probes, not only the delta pass", async () => {
    const lines = [];
    const logger = { info() {}, debug: (...args) => lines.push(args.map(String).join(" ")), error() {}, warn() {} };
    const handle = open({
      logger,
      limits: { freezeMaxMs: 60 },
      monotonicNow: () => 0, // the delta pass never hits the cap, only the real timer around the probes does
      probes: async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
        return { semanticRecall: true };
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "validation_timeout");
    assert.equal(handle.gate.status().active, false);
  });

  it("fails with a reason when the set of source tables changes during the copy", async () => {
    const handle = open({
      embedder: async (_texts, call) => {
        if (call !== 1) return;
        const db = await connect(join(activeRoot, "agent-b"));
        await db.createTable("memories", [makeRow(500)]);
      },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "source_table_set_changed");
  });

  it("fails with delta_not_converging when the source never settles", async () => {
    let counter = 1_000;
    const handle = open({
      limits: { remoteBatchSize: 10, freezeDeltaRows: 1, maxPasses: 3 },
      embedder: async () => { await sourceTable.add([makeRow(counter += 1), makeRow(counter += 1), makeRow(counter += 1)]); },
    });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    const record = handle.stateStore.get(id);
    assert.equal(record.state, "failed");
    assert.equal(record.error.code, "delta_not_converging");
  });

  it("sizes batches by provider type: local targets small, remote targets large", async () => {
    const rows = Array.from({ length: 100 }, (_, index) => makeRow(1_000 + index));
    await sourceTable.add(rows);

    const local = open({ fingerprint: localTarget, limits: { remoteBatchSize: 64, localBatchSize: 8 }, planId: "migration-local" });
    const localPlan = await plan(local);
    await local.driver.start(localPlan);
    await local.driver.whenIdle();
    assert.equal(local.stateStore.get(localPlan.id).state, "ready_to_switch");
    assert.equal(Math.max(...local.embedCalls.map((call) => call.length)), 8);
    await local.coordinator.shutdown();
  });

  it("uses the remote batch size for remote targets", async () => {
    await sourceTable.add(Array.from({ length: 100 }, (_, index) => makeRow(1_000 + index)));
    const remote = open({ limits: { remoteBatchSize: 64 } });
    const remotePlan = await plan(remote);
    await remote.driver.start(remotePlan);
    await remote.driver.whenIdle();
    assert.equal(remote.stateStore.get(remotePlan.id).state, "ready_to_switch");
    assert.equal(Math.max(...remote.embedCalls.map((call) => call.length)), 64);
  });

  it("throttles local batches with the configured duty cycle and yields in between", async () => {
    const sleeps = [];
    const handle = open({ fingerprint: localTarget, limits: { localDutyCycle: 0.5, minDelayMs: 7 } });
    // Re-open the driver with an injected sleep to observe the throttle.
    const driver = createCopyDriver({
      coordinator: handle.coordinator,
      stateStore: handle.stateStore,
      backend: handle.backend,
      maintenanceGate: handle.gate,
      runValidationProbes: async () => ({ semanticRecall: true }),
      now: () => 1_000,
      sleep: async (ms) => { sleeps.push(ms); },
      limits: { localDutyCycle: 0.5, minDelayMs: 7 },
    });
    const { id, token } = await plan(handle);
    await driver.start({ id, token });
    await driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "ready_to_switch");
    assert.ok(sleeps.length >= 3 && sleeps.every((ms) => ms >= 7), `sleeps: ${sleeps}`);
  });

  it("keeps the 7.26.1 behavior without a driver: nothing runs, legacy resume refuses driver-managed records", async () => {
    const handle = open();
    assert.equal(handle.driver.status("migration-copy"), null);
    const { id, token } = await plan(handle);
    assert.equal(handle.stateStore.get(id).state, "planned");
    assert.equal(handle.stateStore.get(id).receipts.copy, undefined);
    assert.equal(handle.embedCalls.length, 0);

    // The legacy coordinator path still works on a fresh plan without the driver.
    const legacy = await handle.coordinator.apply({ id, token });
    assert.equal(legacy.state, "running");
    assert.equal(legacy.receipts.copy, undefined);
    assert.equal(legacy.cursor.completedRows, 8);
  });

  it("refuses to hand a driver-managed migration to the legacy batch loop", async () => {
    const handle = open({ embedder: async (_texts, call) => { if (call === 2) void handle.driver.stop(); } });
    const { id, token } = await plan(handle);
    await handle.driver.start({ id, token });
    await handle.driver.whenIdle();
    assert.equal(handle.stateStore.get(id).state, "running");
    await assert.rejects(handle.coordinator.resume({ id, token }), /driver-managed/);
  });

  it("rejects a wrong confirmation token without touching the migration", async () => {
    const handle = open();
    const { id } = await plan(handle);
    await assert.rejects(handle.driver.start({ id, token: "reemb_v1_" + "A".repeat(43) }), /invalid or expired/);
    assert.equal(handle.stateStore.get(id).state, "planned");
    assert.equal(handle.driver.status(id).active, false);
  });
  describe("restart from validating", () => {
    // The process died after the freeze: the state says validating, the gate (memory only) is gone.
    const crashInValidating = async () => {
      const first = open();
      const { id, token } = await plan(first);
      await first.driver.start({ id, token });
      await first.driver.whenIdle();
      assert.equal(first.stateStore.get(id).state, "ready_to_switch");
      let record = first.stateStore.get(id);
      record = await first.stateStore.transition(id, "ready_to_switch", "running", { expectedRevision: record.revision });
      await first.stateStore.transition(id, "running", "validating", { expectedRevision: record.revision });
      await first.coordinator.shutdown();
      return { id, token, firstCalls: first.embedCalls.flat() };
    };

    it("resumes with the copy progress kept, pulls in later writes and validates again", async () => {
      const { id, token } = await crashInValidating();
      await sourceTable.add([makeRow(300)]);
      await sourceTable.update({ where: `id = '${rowId(1)}'`, values: { text: "memory number one, after the crash" } });
      await sourceTable.delete(`id = '${rowId(2)}'`);

      const second = open(); // a new process on the same files
      assert.equal(second.stateStore.get(id).state, "validating");
      assert.equal(second.gate.status().active, false);
      await assert.rejects(second.coordinator.validate({ id }), /driver-managed/);
      await second.driver.start({ id, token });
      await second.driver.whenIdle();

      const record = second.stateStore.get(id);
      assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
      assert.deepStrictEqual(await targetIds(second), await sourceIds(second));
      assert.deepStrictEqual(second.embedCalls.flat().sort(), ["memory number 300", "memory number one, after the crash"].sort(), "only the delta is embedded again");
      assert.equal(record.receipts.validation.rows, 23);
      assert.equal(second.gate.status().active, false);
      assert.equal(await second.driver.verifySourceUnchanged(record), undefined);
    });

    it("resumes through catchUp as well and never re-embeds finished rows", async () => {
      const { id, token } = await crashInValidating();
      const second = open();
      await second.driver.catchUp({ id, token });
      await second.driver.whenIdle();
      assert.equal(second.stateStore.get(id).state, "ready_to_switch");
      assert.equal(second.embedCalls.length, 0);
    });

    it("keeps refusing validating records without copy-driver receipts", async () => {
      const handle = open();
      const { id, token } = await plan(handle);
      let record = handle.stateStore.get(id);
      record = await handle.stateStore.transition(id, "planned", "confirmed", { expectedRevision: record.revision });
      record = await handle.stateStore.transition(id, "confirmed", "running", { expectedRevision: record.revision });
      await handle.stateStore.transition(id, "running", "validating", { expectedRevision: record.revision });
      await assert.rejects(handle.driver.start({ id, token }), /requires planned, confirmed, or running/);
      assert.equal(handle.stateStore.get(id).state, "validating");
    });
  });
});
