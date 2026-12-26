import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import { MemoryDB } from "../engine/store/memory-db.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend, migrationBatchBytes } from "../lib/reembedding/lance-backend.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const sourceFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "source", dimensions: 3 }, []);
const targetFingerprint = normalizeEmbeddingFingerprint({ provider: "openai", model: "target", dimensions: 4 }, []);
const secretRef = { source: "env", provider: "default", id: "OPENAI_API_KEY" };
const TABLE = "main/memories";
const VALID_FROM = 1_700_000_000_000;
const SOURCE_HASH = "a".repeat(64);
const rowId = (n) => `${String(n).padStart(8, "0")}-1111-4111-8111-111111111111`;
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const gate = { enter: async () => {}, exit: async () => {} };

/** A table from before the later columns existed, opened once by the store: `addColumns` made them int64, and they read back as BigInt. */
async function retrofittedStore(rowCount) {
  const root = makeTempDir("reembedding-retrofit-");
  const partition = join(root, "main");
  mkdirSync(partition);
  const old = await connect(partition);
  await old.createTable("memories", Array.from({ length: rowCount }, (_, n) => ({
    id: rowId(n + 1), text: `memory ${n}`, vector: [1, n, 0], importance: 0.5, category: "fact", createdAt: 1_000 + n, agentId: "main", status: "active",
  })));
  const store = new MemoryDB(partition, 3, silent);
  await store.init();
  await store.table.update({ where: `id = '${rowId(1)}'`, valuesSql: { validFrom: String(VALID_FROM), sourceTextHash: `'${SOURCE_HASH}'` } });
  await store.shutdown();
  return root;
}

describe("re-embedding of a table with columns that were added later", () => {
  const open = [];
  after(async () => { for (const entry of open) await entry.shutdown(); });

  function machine(root, onEmbed = async () => {}) {
    const backend = createLanceGenerationBackend({
      stateRoot: root, activeRoot: root, activeGeneration: "generation-active", activeSelection: { mode: "legacy" },
      activeFingerprint: sourceFingerprint, activeSecretRef: secretRef, configRevision: "config-a",
    });
    const stateStore = createMigrationStateStore({ stateRoot: root });
    const coordinator = createReembeddingCoordinator({
      stateStore, backend,
      createTargetProvider: async () => ({ embedBatch: async (texts) => { await onEmbed(texts); return texts.map((text) => [1, 0, 0, text.length]); } }),
      plannerDependencies: { statDisk: async () => ({ freeBytes: 1e12 }), probeTargetProvider: async () => [1, 0, 0, 0] },
      runValidationProbes: async () => ({ semanticRecall: true }),
    });
    open.push(coordinator);
    return { backend, stateStore, coordinator };
  }

  const plan = (coordinator) => coordinator.plan({ id: "retrofit", target: { fingerprint: targetFingerprint, secretRef } });

  async function assertTarget(backend) {
    const [copied, other] = await backend.readBackTargetRows("generation-retrofit", TABLE, [rowId(1), rowId(2)]);
    assert.equal(Number(copied.validFrom), VALID_FROM);
    assert.deepEqual([copied.sourceTextHash, other.sourceTextHash], [SOURCE_HASH, null]);
    assert.equal(copied.vector.length, 4);
    assert.equal((await backend.listTargetIds("generation-retrofit", TABLE)).length, 9);
  }

  it("N57-C-1: apply, resume after a restart, validate and switch", async () => {
    const root = await retrofittedStore(9);
    const first = machine(root);
    const [source] = await first.backend.readSourceBatch(TABLE, { limit: 1 });
    assert.equal(typeof source.validFrom, "bigint", "the table really has added columns");
    const { confirmation: { token } } = await plan(first.coordinator);
    const applied = await first.coordinator.apply({ id: "retrofit", token });
    assert.deepEqual([applied.state, applied.cursor.completedRows], ["running", 8]);
    assert.ok(Number.isSafeInteger(applied.cursor.bytes) && applied.cursor.bytes > 0);

    const second = machine(root);
    assert.equal((await second.coordinator.resume({ id: "retrofit", token })).state, "validating");
    const ready = await second.coordinator.validate({ id: "retrofit" });
    assert.equal(ready.state, "ready_to_switch");
    assert.equal(ready.receipts.validation.rows, 9);
    const selections = [];
    const switcher = createReembeddingSwitchRuntime({
      stateStore: second.stateStore, maintenanceGate: gate, mutateSelection: async (selection) => { selections.push(selection.generation); },
      catchUpSource: createCopyDriver({ ...second, maintenanceGate: gate, runValidationProbes: async () => ({ semanticRecall: true }) }).catchUpForSwitch,
    });
    assert.equal((await switcher.switchGeneration({ id: "retrofit", token })).state, "switching");
    assert.deepEqual(selections, ["generation-retrofit"]);
    await assertTarget(second.backend);
  });

  it("the copy driver takes the same table and counts the same bytes", async () => {
    const root = await retrofittedStore(9);
    const { backend, stateStore, coordinator } = machine(root);
    const { confirmation: { token } } = await plan(coordinator);
    const driver = createCopyDriver({
      coordinator, stateStore, backend, maintenanceGate: gate, runValidationProbes: async () => ({ semanticRecall: true }), limits: { retryDelayMs: 1 },
    });
    await driver.start({ id: "retrofit", token });
    await driver.whenIdle();
    const record = stateStore.get("retrofit");
    assert.equal(record.state, "ready_to_switch");
    assert.ok(record.receipts.copy.bytes > 0);
    await assertTarget(backend);
    assert.equal(migrationBatchBytes([{ a: 5n }]), migrationBatchBytes([{ a: 5 }]));
  });

  /** A copy of nine rows in batches of three; `onEmbed(call)` runs before each answer of the provider. */
  async function copying({ onEmbed = async () => {}, limits = {}, columns = {} } = {}) {
    const root = makeTempDir("reembedding-newcolumn-");
    mkdirSync(join(root, "main"));
    await (await connect(join(root, "main"))).createTable("memories", Array.from({ length: 9 }, (_, n) => ({
      id: rowId(n + 1), text: `memory ${n}`, vector: [1, n, 0], importance: 0.5, category: "fact", createdAt: 1_000 + n, agentId: "main", status: "active", ...columns,
    })));
    const paid = [];
    const parts = machine(root, async (texts) => { paid.push(...texts); await onEmbed(paid.length); });
    const { confirmation: { token } } = await plan(parts.coordinator);
    const driver = createCopyDriver({
      ...parts, maintenanceGate: gate, runValidationProbes: async () => ({ semanticRecall: true }), limits: { remoteBatchSize: 3, minDelayMs: 0, retryDelayMs: 1, ...limits },
    });
    const run = async (step) => { await driver[step]({ id: "retrofit", token }); await driver.whenIdle(); return parts.stateStore.get("retrofit"); };
    return { ...parts, root, token, driver, paid, run };
  }

  const openStore = async (root) => {
    const store = new MemoryDB(join(root, "main"), 3, silent);
    await store.init();
    await store.shutdown();
  };
  const addColumns = async (root) => (await (await connect(join(root, "main"))).openTable("memories")).addColumns([
    { name: "note", valueSql: "nullif('', '')" }, { name: "flag", valueSql: "true" }, { name: "count", valueSql: "7" }, { name: "weight", valueSql: "0.5" },
  ]);
  /** The copy holds the columns and values of the source, and every text was paid for once. */
  async function assertSame({ backend, paid }, texts = 9) {
    const ids = Array.from({ length: 9 }, (_, n) => rowId(n + 1));
    const plain = (rows) => rows.map(({ vector: _vector, ...row }) => row).sort((a, b) => a.id.localeCompare(b.id));
    const source = plain(await backend.readSourceRowsByIds(TABLE, ids, { withVector: false }));
    assert.equal(source.length, 9);
    assert.deepEqual(plain(await backend.readBackTargetRows("generation-retrofit", TABLE, ids)), source);
    assert.deepEqual([paid.length, new Set(paid).size], [texts, texts]);
    return source;
  }

  for (const [name, change] of [["a store of this release opens the table", openStore], ["columns of every type are added", addColumns]]) {
    describe(`N65-C-2: ${name}`, () => {
      it("in the middle of the copy", async () => {
        let changed = false;
        const env = await copying({ onEmbed: async (count) => { if (count === 3) { changed = true; await change(env.root); } } });
        const record = await env.run("start");
        assert.equal(changed, true);
        assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
        const [row] = await assertSame(env);
        if (change === addColumns) assert.deepEqual([row.note, row.flag, Number(row.count), row.weight], [null, true, 7, 0.5]);
        else assert.ok(Object.hasOwn(row, "retrievalOperationId"));
      });

      it("after ready_to_switch, with a catch-up", async () => {
        const env = await copying();
        assert.equal((await env.run("start")).state, "ready_to_switch");
        await change(env.root);
        const record = await env.run("catchUp");
        assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
        await assertSame(env);
      });

      it("after ready_to_switch, with the catch-up of the switch", async () => {
        const env = await copying();
        assert.equal((await env.run("start")).state, "ready_to_switch");
        await change(env.root);
        const store = await connect(join(env.root, "main"));
        const table = await store.openTable("memories");
        await table.update({ where: `id = '${rowId(9)}'`, values: { text: "changed" } });
        const switcher = createReembeddingSwitchRuntime({
          stateStore: env.stateStore, maintenanceGate: gate, mutateSelection: async () => {}, catchUpSource: env.driver.catchUpForSwitch,
        });
        assert.equal((await switcher.switchGeneration({ id: "retrofit", token: env.token })).state, "switching");
        await assertSame(env, 10);
      });
    });
  }

  it("N65-C-2: a changed row whose label the copy downgraded keeps its vector and the new label", async () => {
    const env = await copying({ columns: { embeddingTextMode: "clean-v2-contextual" } });
    assert.equal((await env.run("start")).state, "ready_to_switch");
    await (await (await connect(join(env.root, "main"))).openTable("memories")).update({ where: `id = '${rowId(1)}'`, values: { status: "archived" } });
    const record = await env.run("catchUp");
    assert.equal(record.state, "ready_to_switch", JSON.stringify(record.error));
    assert.equal(env.paid.length, 9);
    const [row] = await env.backend.readBackTargetRows("generation-retrofit", TABLE, [rowId(1)]);
    assert.deepEqual([row.status, row.embeddingTextMode], ["archived", "clean-v1"]);
  });
});
