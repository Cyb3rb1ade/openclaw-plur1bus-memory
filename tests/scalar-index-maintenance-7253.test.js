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
    const first = await adapter.optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.deepEqual(first.scalarIndexes, { created: ["sessionKey", "createdAt"], present: [], failed: [] });
    const second = await adapter.optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.deepEqual(second.scalarIndexes, { created: [], present: ["sessionKey", "createdAt"], failed: [] });
    assert.deepEqual(table.created, ["sessionKey", "createdAt"]);
  });

  it("only builds the missing one and does not pass the option to LanceDB", async () => {
    const table = makeTable({ existing: ["createdAt"] });
    let lanceOpts = null;
    table.optimize = async (opts) => { lanceOpts = opts; return {}; };
    const result = await adapterFor(table).optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.deepEqual(result.scalarIndexes, { created: ["sessionKey"], present: ["createdAt"], failed: [] });
    assert.equal("ensureScalarIndexes" in lanceOpts, false);
  });

  it("a failing index never fails the optimize and is logged", async () => {
    const warnings = [];
    const table = makeTable({ failOn: ["sessionKey"] });
    const result = await adapterFor(table, warnings).optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.equal(result.ok, true);
    assert.deepEqual(result.scalarIndexes, { created: ["createdAt"], present: [], failed: ["sessionKey"] });
    assert.ok(warnings.some((m) => /Skalarindex 'sessionKey'/.test(m)));

    const warnings2 = [];
    const listFail = await adapterFor(makeTable({ failList: true }), warnings2).optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
    assert.equal(listFail.ok, true);
    assert.equal(listFail.scalarIndexes.failed, true);
    assert.ok(warnings2.length >= 1);
  });

  it("a table without index support is skipped quietly", async () => {
    const table = { optimize: async () => ({}) };
    const result = await adapterFor(table).optimizeTable("main", { timeoutMs: 20_000, ensureScalarIndexes: true });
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
