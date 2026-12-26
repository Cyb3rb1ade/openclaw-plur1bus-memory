/**
 * tests/fts-index-maintenance.test.js — 7.21.10: the full-text index of the
 * lexical arm is kept present on tables created after the deploy (nightly
 * consolidate-daily: agent table inside the optimize lock, shared pools), and
 * scripts/build-fts-index.mjs --all includes the shared pools.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { makeTempDir } from "./helpers/temp-dir.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { TimeoutError } from "../lib/with-timeout.js";
import {
  ensureSharedPoolFtsIndexes,
  findSharedPoolTableDirs,
  lexicalArmWantsIndex,
} from "../lib/fts-index-maintenance.js";
import { selectTableDirs } from "../scripts/build-fts-index.mjs";

const FTS_INDEX = { name: "text_idx", indexType: "FTS", columns: ["text"] };

function makeTable({ indices = [], failCreate = false } = {}) {
  const state = { indices: [...indices], created: 0, closed: 0 };
  return {
    state,
    async listIndices() { return state.indices; },
    async createIndex(column) {
      if (failCreate) throw new Error("create failed");
      state.created += 1;
      state.indices = [{ ...FTS_INDEX, columns: [column] }];
    },
    close() { state.closed += 1; },
  };
}

function makeLancedb(tablesByDir, { failConnectFor = new Set() } = {}) {
  return {
    Index: { fts: (o) => ({ fts: o }) },
    async connect(dir) {
      if (failConnectFor.has(dir)) throw new Error("connect failed");
      return {
        async openTable(name) {
          assert.equal(name, "memories");
          return tablesByDir.get(dir);
        },
        close() {},
      };
    },
  };
}

/** Base dir with tables: two agents, a hidden and an underscore dir, two pools. */
function makeBase() {
  // Real path: on macOS the temp dir is /var/… → /private/var/…, and the
  // module returns real paths.
  const base = realpathSync(makeTempDir("plur1bus-fts-maint-"));
  const table = (...parts) => {
    const dir = join(base, ...parts);
    mkdirSync(join(dir, "memories.lance"), { recursive: true });
    return dir;
  };
  table("main");
  table("bernhardine");
  table("_neo", "x");
  table(".adaptive-learning", "y");
  const user = table(".plur1bus-shared", "users", "u-aaa");
  const workspace = table(".plur1bus-shared", "workspaces", "w-bbb");
  mkdirSync(join(base, ".plur1bus-shared", "users", "u-empty"), { recursive: true });
  return { base, user, workspace };
}

describe("lexicalArmWantsIndex", () => {
  it("only shadow and on want the index", () => {
    assert.equal(lexicalArmWantsIndex(undefined), false);
    assert.equal(lexicalArmWantsIndex({}), false);
    assert.equal(lexicalArmWantsIndex({ recall: { lexicalArm: { mode: "off" } } }), false);
    assert.equal(lexicalArmWantsIndex({ recall: { lexicalArm: { mode: "shadow" } } }), true);
    assert.equal(lexicalArmWantsIndex({ recall: { lexicalArm: { mode: "on" } } }), true);
  });
});

describe("findSharedPoolTableDirs", () => {
  it("lists the users and workspaces pools that hold a table", () => {
    const { base, user, workspace } = makeBase();
    assert.deepEqual(findSharedPoolTableDirs(base), [user, workspace]);
  });

  it("skips symlinked pools and copes with a missing shared root", () => {
    const { base, user, workspace } = makeBase();
    const outside = makeTempDir("plur1bus-fts-outside-");
    mkdirSync(join(outside, "memories.lance"), { recursive: true });
    // A junction on Windows (no symlink privilege needed); lstat reports it as a link too.
    symlinkSync(outside, join(base, ".plur1bus-shared", "users", "u-link"), process.platform === "win32" ? "junction" : "dir");
    assert.deepEqual(findSharedPoolTableDirs(base), [user, workspace]);
    assert.deepEqual(findSharedPoolTableDirs(makeTempDir("plur1bus-fts-empty-")), []);
    assert.deepEqual(findSharedPoolTableDirs(""), []);
  });
});

describe("ensureSharedPoolFtsIndexes", () => {
  it("builds a missing index once, keeps an existing one", async () => {
    const { base, user, workspace } = makeBase();
    const tables = new Map([[user, makeTable()], [workspace, makeTable({ indices: [FTS_INDEX] })]]);
    const lancedb = makeLancedb(tables);
    assert.deepEqual(await ensureSharedPoolFtsIndexes({ baseDbPath: base, lancedb }), { checked: 2, built: 1, present: 1, failed: 0 });
    assert.deepEqual(await ensureSharedPoolFtsIndexes({ baseDbPath: base, lancedb }), { checked: 2, built: 0, present: 2, failed: 0 });
    assert.equal(tables.get(user).state.created, 1);
    assert.equal(tables.get(workspace).state.created, 0);
    assert.ok(tables.get(user).state.closed >= 2, "tables are closed after each run");
  });

  it("fails open: a pool that cannot be opened or indexed is counted, the others still run", async () => {
    const { base, user, workspace } = makeBase();
    const warnings = [];
    const logger = { warn: (m) => warnings.push(m), debug() {} };
    const tables = new Map([[user, makeTable()], [workspace, makeTable({ failCreate: true })]]);
    const summary = await ensureSharedPoolFtsIndexes({ baseDbPath: base, lancedb: makeLancedb(tables), logger });
    assert.deepEqual(summary, { checked: 2, built: 1, present: 0, failed: 1 });
    const summary2 = await ensureSharedPoolFtsIndexes({
      baseDbPath: base,
      lancedb: makeLancedb(new Map(), { failConnectFor: new Set([user, workspace]) }),
      logger,
    });
    assert.deepEqual(summary2, { checked: 2, built: 0, present: 0, failed: 2 });
    assert.ok(warnings.length >= 3);
    assert.ok(warnings.every((m) => !m.includes(base)), "warnings name the pool relative to the shared root");
  });

  it("does nothing without shared pools", async () => {
    const base = makeTempDir("plur1bus-fts-nopools-");
    let connected = false;
    const lancedb = { Index: {}, async connect() { connected = true; } };
    assert.deepEqual(await ensureSharedPoolFtsIndexes({ baseDbPath: base, lancedb }), { checked: 0, built: 0, present: 0, failed: 0 });
    assert.equal(connected, false);
  });
});

describe("db-adapter optimizeTable with ensureFtsIndex", () => {
  function adapterFor(table, warnings = []) {
    return createDbAdapter({
      basePath: makeTempDir("plur1bus-fts-adapter-"),
      getTable: async () => table,
      readTimeoutMs: 5000,
      writeTimeoutMs: 5000,
      logger: { warn: (m) => warnings.push(m), info() {}, debug() {}, error() {} },
    });
  }

  it("builds the index after the optimize only when asked, and keeps an existing one", async () => {
    const table = makeTable();
    table.optimize = async () => ({ compaction: { fragmentsRemoved: 1 } });
    const adapter = adapterFor(table);
    const plain = await adapter.optimizeTable("main", { timeoutMs: 20_000 });
    assert.equal(plain.ok, true);
    assert.equal("ftsIndex" in plain, false);
    assert.equal(table.state.created, 0);
    const first = await adapter.optimizeTable("main", { timeoutMs: 20_000, ensureFtsIndex: true });
    assert.equal(first.ok, true);
    assert.equal(first.ftsIndex.built, true);
    const second = await adapter.optimizeTable("main", { timeoutMs: 20_000, ensureFtsIndex: true });
    assert.deepEqual(second.ftsIndex, { present: true });
    assert.equal(table.state.created, 1);
  });

  it("a failing index build never fails the optimize, and ensureFtsIndex is not passed to LanceDB", async () => {
    const table = makeTable({ failCreate: true });
    let lanceOpts = null;
    table.optimize = async (opts) => { lanceOpts = opts; return {}; };
    const warnings = [];
    const result = await adapterFor(table, warnings).optimizeTable("main", { timeoutMs: 20_000, ensureFtsIndex: true });
    assert.equal(result.ok, true);
    assert.equal(result.ftsIndex.failed, true);
    assert.equal("ensureFtsIndex" in lanceOpts, false);
    assert.ok(warnings.some((m) => /Volltextindex/.test(m)));
  });
});

describe("consolidate-daily and build-fts-index wiring", () => {
  it("consolidate-daily asks for the index only with the arm on or in shadow, and indexes the shared pools", () => {
    const src = readFileSync(new URL("../engine/jobs/internal-job-bodies.js", import.meta.url), "utf8");
    assert.match(src, /const ftsIndexWanted = lexicalArmWantsIndex\(cfg\)/);
    assert.match(src, /ftsIndexWanted \? \{ ensureFtsIndex: true \} : \{\}/);
    assert.match(
      src,
      /if \(ftsIndexWanted\) \{[\s\S]*?ensureSharedPoolFtsIndexes\(\{[\s\S]*?baseDbPath:\s*sharedBaseDir \|\| baseDbPath,[\s\S]*?logger:\s*host\.logger,[\s\S]*?writeGate:[\s\S]*?memoryMaintenanceGate\.assertWritable/,
    );
  });

  it("--all includes the shared pools but no other dot or underscore directory", () => {
    const { base, user, workspace } = makeBase();
    const dirs = selectTableDirs({ agents: [], all: true, tableDirs: [], base });
    const names = dirs.map((d) => relative(base, d).split(sep).join("/")).sort();
    assert.deepEqual(names, [
      ".plur1bus-shared/users/u-aaa",
      ".plur1bus-shared/workspaces/w-bbb",
      "bernhardine",
      "main",
    ]);
    assert.ok(dirs.includes(user) && dirs.includes(workspace));
  });

  it("the new module ships in DEPLOY_FILES", async () => {
    const { DEPLOY_FILES } = await import("../scripts/lib/deploy-integrity.mjs");
    assert.ok(DEPLOY_FILES.includes("lib/fts-index-maintenance.js"));
  });

  it("N19-2-3 waits for timed-out FTS index build settlement before closing handles or releasing optimize lock", async () => {
    // 1) Shared pool: table.close() / db.close() must wait until timed-out build settles
    const { base, user } = makeBase();
    const events = [];
    const buildGate = Promise.withResolvers();
    const fakeTable = {
      async listIndices() { return []; },
      async createIndex() {
        events.push("build:start");
        await buildGate.promise;
        events.push("build:settled");
      },
      close() { events.push("table:close"); },
    };
    const fakeLancedb = {
      Index: { fts: (o) => ({ fts: o }) },
      async connect(dir) {
        if (dir !== user) throw new Error("skip");
        return {
          async openTable() { return fakeTable; },
          close() { events.push("db:close"); },
        };
      },
    };
    const p = ensureSharedPoolFtsIndexes({ baseDbPath: base, lancedb: fakeLancedb, timeoutMs: 15, logger: { warn() {}, debug() {} } });
    await new Promise((r) => setTimeout(r, 40));
    assert.deepEqual(events, ["build:start"], "handles must not close while timed-out createIndex is still running");
    buildGate.resolve();
    const summary = await p;
    // The other pool cannot be opened. This build ended late, but it ended well.
    assert.deepEqual([summary.failed, summary.built], [1, 1]);
    assert.deepEqual(events, ["build:start", "build:settled", "table:close", "db:close"]);

    // 2) Agent table optimizeTable: lock stays held until timed-out ensureAgentFtsIndex settles
    const optEvents = [];
    const optGate = Promise.withResolvers();
    const optTable = {
      async stats() { return { fragmentStats: { numFragments: 1 } }; },
      async optimize() { optEvents.push("optimize"); return {}; },
      async listIndices() { return []; },
      async createIndex() {
        optEvents.push("fts:start");
        const settlement = optGate.promise.then(() => { optEvents.push("fts:settled"); });
        throw new TimeoutError("db-adapter.ftsIndex:main", 60_000, settlement);
      },
    };
    const adapter = createDbAdapter({
      getTable: async () => optTable,
      logger: { info() {}, warn() {}, debug() {} },
    });
    const r1 = await adapter.optimizeTable("main", { timeoutMs: 20_000, ensureFtsIndex: true });
    assert.equal(r1.ok, true);
    assert.equal(r1.ftsIndex.failed, true);
    let secondStarted = false;
    const r2Promise = adapter.optimizeTable("main", { timeoutMs: 20_000, ensureFtsIndex: false }).then((r) => {
      secondStarted = true;
      return r;
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(secondStarted, false, "second optimize must wait for timed-out FTS settlement");
    optGate.resolve();
    const r2 = await r2Promise;
    assert.equal(r2.ok, true);
    assert.equal(optEvents.indexOf("fts:settled") < optEvents.lastIndexOf("optimize"), true);
  });
});
