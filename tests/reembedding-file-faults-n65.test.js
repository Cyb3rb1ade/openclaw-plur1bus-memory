/** N65-C-4: a disk that refuses a call stops a copy, it never ends it and never costs a finished or a paid row; a damaged copy ends it. */
import assert from "node:assert/strict";
import fs, { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
import { afterEach, describe, it } from "node:test";
import { connect } from "@lancedb/lancedb";

import { createExclusionStore } from "../lib/media/reembed-runtime.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { normalizeEmbeddingFingerprint } from "../lib/reembedding/fingerprint.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { createMigrationStateStore, readMigrationStateFile } from "../lib/reembedding/state-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const TABLE = "main/memories";
const TARGET = "generation-target";
const ROWS = 20;
const source = normalizeEmbeddingFingerprint({ provider: "local-transformers", model: "s", revision: "r", dimensions: 3 }, []);
const target = normalizeEmbeddingFingerprint({ provider: "openai", model: "t", dimensions: 4 }, []);
const rowId = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const diskFull = () => new Error("lance error: LanceError(IO): Generic LocalFileSystem error: No space left on device (os error 28)");

const cleanups = [];
afterEach(async () => { for (const step of cleanups.splice(0).reverse()) await step(); });

/** Refuse to create the files whose path `matches`, like a full disk does. */
function refuseFiles(matches) {
  const { openSync } = fs;
  const state = { refused: 0 };
  fs.openSync = (path, flags, ...rest) => {
    if (flags === "wx" && matches(String(path))) {
      state.refused += 1;
      throw Object.assign(new Error(`ENOSPC: no space left on device, open '${path}'`), { code: "ENOSPC", errno: -28, syscall: "open", path });
    }
    return openSync(path, flags, ...rest);
  };
  syncBuiltinESMExports();
  state.free = () => { fs.openSync = openSync; syncBuiltinESMExports(); };
  cleanups.push(state.free);
  return state;
}

/** A real LanceDB copy of 20 rows in blocks of five; `lance(name, side)` may return the error of one Lance call before (or, as `{after}`, behind) it. */
async function open({ lance = () => null, limits = {} } = {}) {
  const root = makeTempDir("file-faults-");
  mkdirSync(join(root, "active", "main"), { recursive: true });
  const table = await (await connect(join(root, "active", "main"))).createTable("memories", Array.from({ length: ROWS }, (_, n) => ({
    id: rowId(n + 1), vector: [1, 0, 0], text: `memory ${n}`, agentId: "main", status: "active", createdAt: n, updatedAt: n,
  })));
  const watched = (object, side) => new Proxy({}, { get: (_, name) => {
    const value = Reflect.get(object, name, object);
    if (typeof value !== "function") return value;
    return (...args) => {
      const fault = lance(String(name), side);
      if (fault instanceof Error) return Promise.reject(fault);
      const result = value.apply(object, args);
      if (fault?.after) return result.then(() => { throw fault.after; });
      if (typeof result?.then === "function") return /Table$/.test(String(name)) ? result.then((found) => watched(found, side)) : result;
      return result && typeof result === "object" ? watched(result, side) : result;
    };
  } });
  const state = join(root, "state");
  const paid = [];
  let probe = async () => {};
  const process = () => {
    const backend = createLanceGenerationBackend({
      stateRoot: state, activeRoot: join(root, "active"), activeGeneration: "generation-active", activeFingerprint: source,
      // The backend passes real paths, `state` may lead through a link.
      connect: async (path) => watched(await connect(path), path.split(sep).includes("generations") ? "target" : "source"),
    });
    const stateStore = createMigrationStateStore({ stateRoot: state });
    const runValidationProbes = async (input) => { await probe(input); return { semanticRecall: true }; };
    const coordinator = createReembeddingCoordinator({
      stateStore, backend, runValidationProbes,
      createTargetProvider: async () => ({ async embedBatch(texts) { paid.push(...texts); return texts.map((text) => [text.length, 1, 2, 3]); }, async shutdown() {} }),
      plannerDependencies: { statDisk: async () => ({ freeBytes: 1e12 }), probeTargetProvider: async () => [0, 1, 2, 3] },
    });
    const driver = createCopyDriver({
      coordinator, stateStore, backend, maintenanceGate: createMemoryMaintenanceGate(), runValidationProbes,
      limits: { remoteBatchSize: 5, freezeDeltaRows: 50, minDelayMs: 0, retryDelayMs: 1, ...limits },
    });
    cleanups.push(async () => { await driver.stop(); await coordinator.shutdown(); });
    return { backend, stateStore, coordinator, driver };
  };
  const env = { root, state, table, paid, ...process(), reopen: () => Object.assign(env, process()), onProbe: (fn) => { probe = fn; } };
  const { confirmation: { token } } = await env.coordinator.plan({ id: "m", targetGeneration: TARGET, target: { fingerprint: target } });
  env.token = token;
  env.run = async (step = "start") => { await env.driver[step]({ id: "m", token }); await env.driver.whenIdle(); return env.stateStore.get("m"); };
  return env;
}

/** The copy is stopped with its reason and nothing runs by itself. */
async function assertStopped(env, record, code, { state = "running" } = {}) {
  assert.deepEqual([record.state, record.error?.code], [state, code], JSON.stringify(record.error));
  assert.deepEqual([env.driver.status("m").active, env.driver.status("m").record.error.code], [false, code]);
}
/** The copy holds every row once, and `paid` different texts were paid once each. */
async function assertComplete(env, record, paid = ROWS) {
  assert.deepEqual([record.state, record.error ?? null], ["ready_to_switch", null], JSON.stringify(record.error));
  const stored = await (await connect(join(env.state, "generations", TARGET, "main"))).openTable("memories");
  const ids = (await stored.query().toArray()).map((row) => row.id).sort();
  assert.deepEqual(ids, Array.from({ length: ROWS }, (_, n) => rowId(n + 1)));
  assert.deepEqual([env.paid.length, new Set(env.paid).size], [paid, paid]);
}

describe("N65-C-4: a refused call stops the copy, the next start finishes it", () => {
  for (const [name, call, side, nth, after] of [
    ["writing a block", "add", "target", 3], ["writing a block, refused after it took effect", "add", "target", 3, true],
    ["reading the block back", "toArray", "target", 4], ["opening the copy", "schema", "target", 2],
    ["creating the copy", "createEmptyTable", "target", 1], ["reading the source", "toArray", "source", 4],
  ]) it(name, async () => {
    let count = 0;
    const env = await open({ lance: (method, where) => (method === call && where === side && (count += 1) === nth ? (after ? { after: diskFull() } : diskFull()) : null) });
    // The plan reads the source as well.
    count = 0;
    const stopped = await env.run();
    await assertStopped(env, stopped, side === "source" ? "source_read_failed" : "target_access_failed");
    assert.match(stopped.error.message, /No space left on device/);
    await assertComplete(env, await env.run());
  });

  for (const [name, call] of [["changed rows of a catch-up", "execute"], ["deleted rows of a catch-up", "delete"]]) it(name, async () => {
    let armed = false;
    const env = await open({ lance: (method, side) => (armed && method === call && side === "target" ? diskFull() : null) });
    await env.run();
    if (call === "delete") {
      await env.table.delete(`id = '${rowId(1)}'`);
      await env.table.add([{ id: rowId(1), vector: [1, 0, 0], text: "memory 0", agentId: "main", status: "active", createdAt: 0, updatedAt: 0 }]);
      await env.table.add([{ id: rowId(99), vector: [1, 0, 0], text: "gone", agentId: "main", status: "active", createdAt: 0, updatedAt: 0 }]);
      await env.run("catchUp");
      await env.table.delete(`id = '${rowId(99)}'`);
    } else await env.table.update({ where: `id = '${rowId(1)}'`, values: { text: "changed" } });
    armed = true;
    await assertStopped(env, await env.run("catchUp"), "target_access_failed");
    armed = false;
    await assertComplete(env, await env.run(), ROWS + 1);
  });

  it("the catch-up of the switch stays repeatable", async () => {
    let armed = false;
    const env = await open({ lance: (method, side) => (armed && method === "execute" && side === "target" ? diskFull() : null) });
    const ready = await env.run();
    await env.table.update({ where: `id = '${rowId(1)}'`, values: { text: "changed" } });
    armed = true;
    await assert.rejects(env.driver.catchUpForSwitch(ready), (error) => error.code === "target_access_failed" && error.retryable === true);
    assert.equal(env.stateStore.get("m").state, "ready_to_switch");
    armed = false;
    await env.driver.catchUpForSwitch(env.stateStore.get("m"));
    await assertComplete(env, env.stateStore.get("m"), ROWS + 1);
  });

  it("the check of the finished copy", async () => {
    let armed = false;
    const env = await open({ lance: (method, side) => (armed && method === "toArray" && side === "target" ? diskFull() : null) });
    env.onProbe(async ({ backend }) => { armed = true; await backend.searchTarget(TARGET, TABLE, [1, 1, 2, 3]); });
    await assertStopped(env, await env.run(), "target_access_failed");
    armed = false;
    env.onProbe(async () => {});
    await assertComplete(env, await env.run());
  });

  it("the manifest, between the written rows and their count", async () => {
    const env = await open();
    let writes = 0;
    const disk = refuseFiles((path) => path.includes("generation.json.") && (writes += 1) === 3);
    await assertStopped(env, await env.run(), "target_access_failed");
    assert.equal(disk.refused, 1);
    assert.equal((await env.backend.listTargetIds(TARGET, TABLE)).length, 10, "the block is in the table");
    await assertComplete(env, await env.run());
  });

  it("after a restart only the block that was not written is paid again", async () => {
    let count = 0;
    const env = await open({ lance: (method, side) => (method === "add" && side === "target" && (count += 1) === 3 ? diskFull() : null) });
    await assertStopped(env, await env.run(), "target_access_failed");
    env.reopen();
    const record = await env.run();
    assert.equal(record.state, "ready_to_switch");
    assert.deepEqual([env.paid.length, new Set(env.paid).size], [ROWS + 5, ROWS]);
  });

  it("a disk that stays full: the reason stands in every status, nothing starts by itself, and the copy is kept", async () => {
    let full = false;
    const env = await open({ lance: (method, side) => (full && ["add", "execute"].includes(method) && side === "target" ? diskFull() : null) });
    let writes = 0;
    refuseFiles((path) => { if (path.includes("generation.json.") && (writes += 1) === 3) full = true; return full; });
    await assertStopped(env, await env.run(), "target_access_failed");
    assert.equal(env.stateStore.list()[0].error.code, "target_access_failed");
    assert.equal(readMigrationStateFile(env.state).migrations.m.error.code, "target_access_failed");
    const before = env.paid.length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await assert.rejects(env.driver.start({ id: "m", token: env.token }), (error) => error.code === "state_access_failed");
      await env.driver.whenIdle();
      assert.deepEqual([env.stateStore.get("m").state, env.stateStore.get("m").error.code], ["running", "target_access_failed"]);
    }
    assert.equal(env.paid.length, before);
    full = false;
    await assertComplete(env, await env.run());
  });

  it("the state file alone, also at the end of the check", async () => {
    for (const nth of [4, "validating"]) {
      const env = await open();
      let writes = 0;
      const disk = refuseFiles((path) => path.includes("reembedding-state.json.")
        && (nth === "validating" ? env.stateStore.get("m").state === "validating" : (writes += 1) >= nth));
      const stopped = await env.run();
      await assertStopped(env, stopped, "state_access_failed", { state: nth === "validating" ? "validating" : "running" });
      disk.free();
      await assertComplete(env, await env.run());
    }
  });

  it("the list of media that stay behind", () => {
    const store = createExclusionStore(makeTempDir("exclusions-"));
    const disk = refuseFiles((path) => path.includes("exclusions"));
    assert.throws(() => store.save("m", []), (error) => error.code === "state_access_failed" && error.retryable === true);
    disk.free();
    store.save("m", [{ tableId: TABLE, id: rowId(1), reason: "x" }]);
    assert.equal(store.load("m").length, 1);
  });
});

describe("N65-C-4: a damaged or missing copy ends in failed", () => {
  const stopHalfway = async () => {
    let count = 0;
    const env = await open({ lance: (method, side) => (method === "add" && side === "target" && (count += 1) === 3 ? diskFull() : null) });
    await assertStopped(env, await env.run(), "target_access_failed");
    env.reopen();
    return { env, copy: join(env.state, "generations", TARGET) };
  };
  for (const [name, damage] of [
    ["a data file with other content", (copy) => { const dir = join(copy, "main", "memories.lance", "data"); for (const file of readdirSync(dir)) writeFileSync(join(dir, file), "garbage"); }],
    ["the table is gone", (copy) => rmSync(join(copy, "main"), { recursive: true })],
    ["the manifest is no JSON", (copy) => writeFileSync(join(copy, "generation.json"), "{")],
    ["the manifest is gone", (copy) => rmSync(join(copy, "generation.json"))],
    ["the generation is gone", (copy) => rmSync(copy, { recursive: true })],
  ]) it(name, async () => {
    const { env, copy } = await stopHalfway();
    damage(copy);
    const record = await env.run();
    assert.equal(record.state, "failed", JSON.stringify(record.error));
  });

  // N66-C-6
  it("also when the switch finds out", async () => {
    const env = await open();
    await assertComplete(env, await env.run());
    const dir = join(env.state, "generations", TARGET, "main", "memories.lance", "data");
    for (const file of readdirSync(dir)) writeFileSync(join(dir, file), "garbage");
    await env.table.update({ where: `id = '${rowId(3)}'`, values: { text: "changed" } });
    env.reopen();
    const maintenanceGate = createMemoryMaintenanceGate();
    const runtime = createReembeddingSwitchRuntime({
      stateStore: env.stateStore, maintenanceGate, requireRollbackCredential: false, catchUpSource: env.driver.catchUpForSwitch,
      mutateSelection: async () => assert.fail("the selection must not change"),
    });
    await assert.rejects(runtime.switchGeneration({ id: "m", token: env.token }), (error) => error.code === "target_damaged" && error.retryable !== true);
    const record = env.stateStore.get("m");
    assert.deepEqual([record.state, record.error.code, maintenanceGate.status().active], ["failed", "target_damaged", false]);
    await assert.rejects(runtime.switchGeneration({ id: "m", token: env.token }), /requires ready_to_switch/);
  });
});
