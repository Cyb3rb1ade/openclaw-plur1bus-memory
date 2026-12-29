/**
 * tests/gc-neverforget-guard.test.js
 *
 * Regression: GC must never archive neverForget / core-class memories.
 * Two compounding defects guarded here:
 *  1. The active-scan projection (normalizeActiveScanRow) stripped neverForget
 *     and memoryClass, so the protected fields never reached selection.
 *  2. selectCandidatesForGc had no neverForget/core guard.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { MemoryDB } from "../index.js";
import { archiveMemories, selectCandidatesForGc } from "../lib/garbage-collector.js";
import { hasExplicitImportanceSignal } from "../lib/critical-review.js";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("GC neverForget/core protection", () => {
  it("normalizeActiveScanRow carries neverForget and memoryClass through the projection", () => {
    const db = new MemoryDB("/tmp/gc-neverforget-test", 3);
    const row = db.normalizeActiveScanRow({
      id: "a", text: "t", neverForget: true, memoryClass: "core", status: "active",
    });
    assert.strictEqual(row.neverForget, true, "neverForget must survive the active-scan projection");
    assert.strictEqual(row.memoryClass, "core", "memoryClass must survive the active-scan projection");
  });

  it("selectCandidatesForGc never selects neverForget or core memories under count pressure", () => {
    const memories = [
      { id: "keep-nf", memoryStrength: 0.01, createdAt: 1, neverForget: true, status: "active" },
      { id: "keep-nf1", memoryStrength: 0.01, createdAt: 2, neverForget: 1, status: "active" },
      { id: "keep-core", memoryStrength: 0.01, createdAt: 3, memoryClass: "core", status: "active" },
      { id: "evict-1", memoryStrength: 0.02, createdAt: 4, status: "active" },
      { id: "evict-2", memoryStrength: 0.03, createdAt: 5, status: "active" },
    ];
    // Pressure: keep at most 1 → must remove the weakest, but protected ones are off-limits.
    const ids = selectCandidatesForGc(memories, { maxMemoryCount: 1 });
    assert.ok(!ids.includes("keep-nf"), "neverForget:true must not be archived");
    assert.ok(!ids.includes("keep-nf1"), "neverForget:1 must not be archived");
    assert.ok(!ids.includes("keep-core"), "memoryClass:core must not be archived");
  });

  it("selectCandidatesForGc never selects protected memories under minMemoryStrength", () => {
    const memories = [
      { id: "keep-nf", memoryStrength: 0.01, createdAt: 1, neverForget: true, status: "active" },
      { id: "evict-1", memoryStrength: 0.01, createdAt: 2, status: "active" },
    ];
    const ids = selectCandidatesForGc(memories, { minMemoryStrength: 0.5 });
    assert.ok(!ids.includes("keep-nf"), "neverForget must survive minMemoryStrength sweep");
    assert.ok(ids.includes("evict-1"), "unprotected weak memory is still eligible");
  });

  it("purgeExpired hard-delete excludes neverForget and core memories", async () => {
    const db = new MemoryDB("/tmp/gc-purge-neverforget-test", 3);
    let deleteSql = "";
    db.init = async () => {};
    db._write = async (promise) => promise;
    db.table = {
      delete: async (sql) => {
        deleteSql = sql;
      },
    };

    await db.purgeExpired();

    assert.match(deleteSql, /expiresAt > 0/);
    assert.match(deleteSql, /neverForget/);
    assert.match(deleteSql, /memoryClass/);
    assert.match(deleteSql, /core/);
    assert.doesNotMatch(deleteSql, /neverForget\s*=\s*false/);
  });

  it("N18-2-5: protects BigInt neverForget=1n and archives rows with BigInt Int64 columns", async (t) => {
    assert.equal(hasExplicitImportanceSignal({ neverForget: 1n }), true);
    const ids = selectCandidatesForGc([
      { id: "keep-nf1n", memoryStrength: 0.01, createdAt: 1n, neverForget: 1n, status: "active" },
      { id: "evict-bi", memoryStrength: 0.02, createdAt: 2n, neverForget: 0n, expiresAt: 0n, status: "active" },
    ], { minMemoryStrength: 0.5 });
    assert.deepEqual(ids, ["evict-bi"]);

    const archiveDir = makeTempDir("n18-2-5-gc-");
    t.after(() => rmSync(archiveDir, { recursive: true, force: true }));
    const updated = [];
    const rows = new Map([
      ["keep-nf1n", { id: "keep-nf1n", text: "protected", status: "active", neverForget: 1n, createdAt: 1n }],
      ["evict-bi", { id: "evict-bi", text: "archivable", status: "active", neverForget: 0n, expiresAt: 0n, createdAt: 2n }],
    ]);
    const db = {
      async getById(id) { return rows.get(id) || null; },
      async update(id, patch) { updated.push([id, patch]); },
    };
    const res = await archiveMemories(db, ["keep-nf1n", "evict-bi"], archiveDir);
    assert.deepEqual(res, { archived: 1, skipped: 1 });
    assert.deepEqual(updated, [["evict-bi", { status: "archived" }]]);
    const files = readdirSync(archiveDir);
    assert.equal(files.length, 1);
    const parsed = JSON.parse(readFileSync(join(archiveDir, files[0]), "utf8"));
    assert.equal(parsed.id, "evict-bi");
    assert.equal(parsed.createdAt, "2");
  });

  it("N20-2-2: scan projection preserves memoryStrength and selectCandidatesForGc orders BigInt createdAt oldest-first", () => {
    const db = new MemoryDB("/tmp/gc-n20-2-2-test", 3);
    db.schemaFieldNames = new Set(["id", "text", "memoryStrength", "createdAt", "neverForget", "memoryClass"]);
    let selectedCols = null;
    db.table = {
      query() {
        return {
          where() { return this; },
          select(cols) { selectedCols = cols; return this; },
        };
      },
    };
    db._buildScanQuery("status = 'active'");
    assert.ok(Array.isArray(selectedCols) && selectedCols.includes("memoryStrength"), "scan query must select memoryStrength");

    const weak = db.normalizeActiveScanRow({ id: "weak", text: "w", status: "active", memoryStrength: 0.2, createdAt: 300n });
    const strongOld = db.normalizeActiveScanRow({ id: "strong-old", text: "so", status: "active", memoryStrength: 0.9, createdAt: 100n });
    const strongMid = db.normalizeActiveScanRow({ id: "strong-mid", text: "sm", status: "active", memoryStrength: 0.9, createdAt: 200n });
    const strongNew = db.normalizeActiveScanRow({ id: "strong-new", text: "sn", status: "active", memoryStrength: 0.9, createdAt: 400n });
    assert.strictEqual(weak.memoryStrength, 0.2);

    assert.deepEqual(
      selectCandidatesForGc([strongNew, strongOld, weak, strongMid], { minMemoryStrength: 0.5 }),
      ["weak"],
    );
    assert.deepEqual(
      selectCandidatesForGc([strongNew, strongOld, strongMid], { maxMemoryCount: 1 }),
      ["strong-old", "strong-mid"],
    );
  });
});
