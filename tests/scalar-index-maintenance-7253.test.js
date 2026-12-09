/**
 * BTree indexes on sessionKey/createdAt for the targeted arm reads (7.25.3):
 * built only by optimizeTable({ ensureScalarIndexes: true }), idempotent,
 * fail-open.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createDbAdapter } from "../lib/db-adapter.js";
import { recallArmsWantScalarIndexes } from "../lib/fts-index-maintenance.js";
import { makeTempDir } from "./helpers/temp-dir.js";

function makeTable({ existing = [], failOn = [], failList = false } = {}) {
  const indices = [...existing];
  const created = [];
  return {
    created,
    optimize: async () => ({}),
    listIndices: async () => {
      if (failList) throw new Error("list boom");
      return indices.map((columns) => ({ columns: [columns], indexType: "BTree" }));
    },
    createIndex: async (column, opts) => {
      if (failOn.includes(column)) throw new Error(`boom ${column}`);
      assert.equal(opts.replace, false);
      created.push(column);
      indices.push(column);
    },
  };
}

function adapterFor(table, warnings = []) {
  return createDbAdapter({
    basePath: makeTempDir("plur1bus-scalar-adapter-"),
    getTable: async () => table,
    readTimeoutMs: 5000,
    writeTimeoutMs: 5000,
    logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} },
  });
}

describe("optimizeTable with ensureScalarIndexes", () => {
  it("creates nothing unless asked, creates missing indexes once, leaves existing ones alone", async () => {
    const table = makeTable();
    const adapter = adapterFor(table);
    const plain = await adapter.optimizeTable("main", { timeoutMs: 20_000 });
    assert.equal("scalarIndexes" in plain, false);
    assert.deepEqual(table.created, []);
    const first = await adapter.optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.deepEqual(first.scalarIndexes, { created: ["sessionKey", "createdAt"], present: [], failed: [] });
    const second = await adapter.optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.deepEqual(second.scalarIndexes, { created: [], present: ["sessionKey", "createdAt"], failed: [] });
    assert.deepEqual(table.created, ["sessionKey", "createdAt"]);
  });

  it("only builds the missing one and does not pass the option to LanceDB", async () => {
    const table = makeTable({ existing: ["createdAt"] });
    let lanceOpts = null;
    table.optimize = async (opts) => { lanceOpts = opts; return {}; };
    const result = await adapterFor(table).optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.deepEqual(result.scalarIndexes, { created: ["sessionKey"], present: ["createdAt"], failed: [] });
    assert.equal("ensureScalarIndexes" in lanceOpts, false);
  });

  it("a failing index never fails the optimize and is logged", async () => {
    const warnings = [];
    const table = makeTable({ failOn: ["sessionKey"] });
    const result = await adapterFor(table, warnings).optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.equal(result.ok, true);
    assert.deepEqual(result.scalarIndexes, { created: ["createdAt"], present: [], failed: ["sessionKey"] });
    assert.ok(warnings.some((m) => /Skalarindex 'sessionKey'/.test(m)));

    const warnings2 = [];
    const listFail = await adapterFor(makeTable({ failList: true }), warnings2).optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.equal(listFail.ok, true);
    assert.equal(listFail.scalarIndexes.failed, true);
    assert.ok(warnings2.length >= 1);
  });

  it("skips the step when less than 60 s of the optimize budget is left", async () => {
    const table = makeTable();
    const result = await adapterFor(table).optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.equal(result.ok, true);
    assert.equal(result.scalarIndexes.skipped, "deadline");
    assert.deepEqual(result.scalarIndexes.created, []);
    assert.deepEqual(table.created, []);
  });

  it("keeps the optimize locks until a timed-out native index build has settled", async () => {
    const table = makeTable();
    let finishBuild;
    const building = new Promise((resolve) => { finishBuild = resolve; });
    const original = table.createIndex;
    table.createIndex = (column, opts) => (column === "sessionKey" ? building.then(() => original(column, opts)) : original(column, opts));
    const realSetTimeout = globalThis.setTimeout;
    // Shrink only the 60 s index timeout so the test does not wait a minute.
    globalThis.setTimeout = (fn, ms, ...rest) => realSetTimeout(fn, ms === 60_000 ? 30 : ms, ...rest);
    const adapter = adapterFor(table);
    let second;
    try {
      const first = await adapter.optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
      assert.deepEqual(first.scalarIndexes.failed, ["sessionKey"]);
      // A second optimize of the same table queues behind the still-running native build.
      let secondDone = false;
      second = adapter.optimizeTable("main", { timeoutMs: 600_000 }).then((r) => { secondDone = true; return r; });
      await new Promise((resolve) => realSetTimeout(resolve, 100));
      assert.equal(secondDone, false, "lock released before the native build settled");
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
    finishBuild();
    const result = await second;
    assert.equal(result.ok, true);
  });

  it("a table without index support is skipped quietly", async () => {
    const table = { optimize: async () => ({}) };
    const result = await adapterFor(table).optimizeTable("main", { timeoutMs: 600_000, ensureScalarIndexes: true });
    assert.equal(result.ok, true);
    assert.equal(result.scalarIndexes.unsupported, true);
  });
});

describe("recallArmsWantScalarIndexes", () => {
  it("is true only with neighborExpansion or scopeArm enabled", () => {
    assert.equal(recallArmsWantScalarIndexes({}), false);
    assert.equal(recallArmsWantScalarIndexes({ recall: { neighborExpansion: { enabled: false } } }), false);
    assert.equal(recallArmsWantScalarIndexes({ recall: { neighborExpansion: { enabled: true } } }), true);
    assert.equal(recallArmsWantScalarIndexes({ recall: { scopeArm: { enabled: true } } }), true);
  });
});
