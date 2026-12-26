// N66-E-2: an index build that outlives its time limit but succeeds is a success.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { MemoryDB } from "../engine/store/memory-db.js";
import { ensureSharedPoolFtsIndexes } from "../lib/fts-index-maintenance.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { makeTempDir } from "./helpers/temp-dir.js";

async function reindex(settlement) {
  const warnings = [];
  const db = new MemoryDB(join(makeTempDir("late-index-"), "main"), 96, { warn: (m) => warnings.push(m), debug() {} });
  db._assertTrustedPath = () => {};
  db.ensureScalarIndexes = async () => {};
  db.table = { countRows: async () => 100_000, createIndex: async () => {} };
  db._write = async () => { throw new TimeoutError("MemoryDB.createIndex", 1, settlement); };
  db._writeCounter = 5000;
  await db._maybeReindex();
  return { warnings, writes: db._writeCounter, dated: db._lastReindexAt > 0 };
}

test("a vector index that is finished after the time limit counts as built", async () => {
  assert.deepEqual(await reindex(sleep(5)), { warnings: [], writes: 0, dated: true });
});

test("a vector index that fails after the time limit is reported", async () => {
  const result = await reindex(sleep(5).then(() => { throw new Error("disk full"); }));
  assert.deepEqual([result.writes, result.dated, result.warnings.length], [5000, false, 1]);
  assert.match(result.warnings[0], /reindex failed/);
});

test("a full-text index of a shared pool that is finished after the time limit counts as built", async () => {
  const baseDbPath = makeTempDir("late-fts-"), warnings = [];
  mkdirSync(join(baseDbPath, ".plur1bus-shared/users/u-aaa/memories.lance"), { recursive: true });
  const pool = (build) => {
    let indices = [];
    const table = { listIndices: async () => indices, createIndex: async (column) => { await build(); indices = [{ name: "text_idx", indexType: "FTS", columns: [column] }]; }, close() {} };
    return { Index: { fts: (options) => options }, connect: async () => ({ openTable: async () => table, close() {} }) };
  };
  const run = (build) => ensureSharedPoolFtsIndexes({ baseDbPath, lancedb: pool(build), timeoutMs: 10, logger: { warn: (m) => warnings.push(m), debug() {} } });
  assert.deepEqual(await run(() => sleep(60)), { checked: 1, built: 1, present: 0, failed: 0 });
  assert.deepEqual(warnings, []);
  assert.deepEqual(await run(() => sleep(60).then(() => { throw new Error("disk full"); })), { checked: 1, built: 0, present: 0, failed: 1 });
  assert.equal(warnings.length, 1);
});
