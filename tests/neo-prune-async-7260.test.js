/**
 * 7.26.0: Neo journal retention without holding the main thread. The async
 * prune must change nothing about what is kept, archived or reported, must give
 * the event loop turns, and must never hold the workspace lock across one.
 */

import { describe, it } from "node:test";
import assert from "node:assert";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { makeTempDir } from "./helpers/temp-dir.js";
import {
  createNeoStore,
  pruneHookNeoStoreFiles,
  pruneHookNeoStoreFilesAsync,
  pruneNeoJsonlFile,
  pruneNeoJsonlFileAsync,
} from "../lib/neo-arch.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-09T04:00:00.000Z");
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

// 9,000 lines; every 3rd id has two revisions (must stay or go together), a third are older than 90 days.
function journalLines(count = 9000) {
  const lines = [];
  for (let i = 0; i < count; i++) {
    const id = `c${Math.floor(i / 3)}`;
    const age = (Math.floor(i / 3) % 3 === 0) ? 200 : 5;
    lines.push(JSON.stringify({ id, status: "candidate", statement: `s${i}`, confidence: 0.2, salience: 0.2, createdAt: iso(age), rev: i }));
  }
  return lines;
}

function readArchive(dir) {
  const archiveDir = join(dir, "archive");
  if (!existsSync(archiveDir)) return [];
  return readdirSync(archiveDir).sort().flatMap((name) => gunzipSync(readFileSync(join(archiveDir, name))).toString("utf8").split("\n").filter(Boolean));
}

const OPTIONS = { softMaxRecords: 100, retentionDays: 90, now: NOW, dedup: false };

describe("pruneNeoJsonlFileAsync", () => {
  it("keeps, archives and reports exactly what the synchronous prune does", async () => {
    const a = makeTempDir("neo-prune-sync-");
    const b = makeTempDir("neo-prune-async-");
    const content = journalLines().join("\n") + "\n";
    writeFileSync(join(a, "memory-candidates.jsonl"), content);
    writeFileSync(join(b, "memory-candidates.jsonl"), content);
    const syncStats = pruneNeoJsonlFile(join(a, "memory-candidates.jsonl"), OPTIONS);
    const asyncStats = await pruneNeoJsonlFileAsync(join(b, "memory-candidates.jsonl"), OPTIONS);
    assert.ok(syncStats.removedAge > 0, "the fixture must exercise the age rule");
    assert.deepStrictEqual({ ...asyncStats, path: "" }, { ...syncStats, path: "" });
    assert.strictEqual(readFileSync(join(b, "memory-candidates.jsonl"), "utf8"), readFileSync(join(a, "memory-candidates.jsonl"), "utf8"));
    assert.deepStrictEqual(readArchive(b), readArchive(a));
  });

  it("lets timers run while a large journal is evaluated", async () => {
    const dir = makeTempDir("neo-prune-yield-");
    const path = join(dir, "memory-candidates.jsonl");
    writeFileSync(path, journalLines(12000).join("\n") + "\n");
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 0);
    try {
      await pruneNeoJsonlFileAsync(path, OPTIONS);
    } finally {
      clearInterval(timer);
    }
    assert.ok(ticks >= 8, `timer fired ${ticks} times during the prune`);
  });

  it("keeps the longest block of the event loop well below the synchronous prune time", async () => {
    const a = makeTempDir("neo-prune-gap-sync-");
    const b = makeTempDir("neo-prune-gap-async-");
    const content = journalLines(30000).join("\n") + "\n";
    writeFileSync(join(a, "memory-candidates.jsonl"), content);
    writeFileSync(join(b, "memory-candidates.jsonl"), content);
    const t0 = process.hrtime.bigint();
    pruneNeoJsonlFile(join(a, "memory-candidates.jsonl"), OPTIONS);
    const syncMs = Number(process.hrtime.bigint() - t0) / 1e6;
    let last = process.hrtime.bigint();
    let maxGapMs = 0;
    const timer = setInterval(() => {
      const now = process.hrtime.bigint();
      maxGapMs = Math.max(maxGapMs, Number(now - last) / 1e6);
      last = now;
    }, 0);
    try {
      await pruneNeoJsonlFileAsync(join(b, "memory-candidates.jsonl"), OPTIONS);
    } finally {
      clearInterval(timer);
    }
    // Relative bound (machine independent): the remaining synchronous step
    // (rewrite under the lock) must be a fraction of the whole synchronous prune.
    assert.ok(maxGapMs < syncMs * 0.75, `longest block ${maxGapMs.toFixed(0)} ms vs synchronous prune ${syncMs.toFixed(0)} ms`);
  });

  it("discards its plan when an appender touched the file before the lock was taken", async () => {
    const dir = makeTempDir("neo-prune-race-");
    const path = join(dir, "memory-candidates.jsonl");
    writeFileSync(path, journalLines(6000).join("\n") + "\n");
    const late = JSON.stringify({ id: "c0", status: "candidate", statement: "late revision", confidence: 0.2, salience: 0.2, createdAt: iso(1), rev: 99999 });
    let locks = 0;
    const stats = await pruneNeoJsonlFileAsync(path, OPTIONS, {
      withLock: async (action) => {
        locks += 1;
        if (locks === 1) appendFileSync(path, `${late}\n`);
        return action();
      },
    });
    assert.ok(locks >= 2, "the stale plan was redone");
    const kept = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(kept.some((r) => r.rev === 99999), "the appended revision survived");
    // c0 was old (200 days) but now has a young revision: the whole id group stays.
    assert.ok(kept.filter((r) => r.id === "c0").length >= 2, "revisions of one id stay together");
    assert.strictEqual(stats.after, kept.length);
  });

  it("falls back to the synchronous prune under the lock when the file keeps changing", async () => {
    const dir = makeTempDir("neo-prune-busy-");
    const path = join(dir, "memory-candidates.jsonl");
    writeFileSync(path, journalLines(4000).join("\n") + "\n");
    let n = 0;
    const stats = await pruneNeoJsonlFileAsync(path, OPTIONS, {
      withLock: async (action) => {
        n += 1;
        if (n <= 3) appendFileSync(path, `${JSON.stringify({ id: `late${n}`, createdAt: iso(1) })}\n`);
        return action();
      },
    });
    assert.ok(stats.after > 0);
    const text = readFileSync(path, "utf8");
    assert.strictEqual(n, 4, "three discarded plans, then the synchronous fallback under the lock");
    for (const id of ["late1", "late2", "late3"]) assert.ok(text.includes(`"${id}"`), id);
  });

  it("leaves the journal untouched when the archive cannot be written (archive first)", async () => {
    const dir = makeTempDir("neo-prune-archive-fail-");
    const path = join(dir, "memory-candidates.jsonl");
    const content = journalLines(1500).join("\n") + "\n";
    writeFileSync(path, content);
    writeFileSync(join(dir, "archive"), "not a directory");
    await assert.rejects(() => pruneNeoJsonlFileAsync(path, OPTIONS));
    assert.strictEqual(readFileSync(path, "utf8"), content);
  });

  it("dry run reports without writing", async () => {
    const dir = makeTempDir("neo-prune-dry-");
    const path = join(dir, "memory-candidates.jsonl");
    const content = journalLines(1500).join("\n") + "\n";
    writeFileSync(path, content);
    const stats = await pruneNeoJsonlFileAsync(path, { ...OPTIONS, dryRun: true });
    assert.ok(stats.removedAge > 0);
    assert.strictEqual(readFileSync(path, "utf8"), content);
    assert.strictEqual(existsSync(join(dir, "archive")), false);
  });

  it("returns the empty report for a missing file", async () => {
    const dir = makeTempDir("neo-prune-missing-");
    const stats = await pruneNeoJsonlFileAsync(join(dir, "nope.jsonl"), OPTIONS);
    assert.strictEqual(stats.exists, false);
  });
});

describe("store.pruneAllAsync", () => {
  function seed(store) {
    mkdirSync(store.paths.workspaceDir, { recursive: true });
    const content = journalLines(5000).join("\n") + "\n";
    writeFileSync(store.paths.candidates, content);
    writeFileSync(store.paths.turns, content.replace(/"c/g, '"t'));
    writeFileSync(store.paths.graph, Array.from({ length: 3000 }, (_, i) => JSON.stringify({ source: `a${i % 50}`, target: `b${i}`, type: "semantic", strength: 0.2, createdAt: iso(i % 150) })).join("\n") + "\n");
  }

  it("reports and writes what pruneAll does", async () => {
    const rootA = makeTempDir("neo-pruneall-a-");
    const rootB = makeTempDir("neo-pruneall-b-");
    const a = createNeoStore(rootA, "main");
    const b = createNeoStore(rootB, "main");
    seed(a);
    seed(b);
    const opts = { softMaxRecords: 100, retentionDays: 90, now: NOW, dedup: false };
    const syncReport = a.pruneAll(opts);
    const asyncReport = await b.pruneAllAsync(opts);
    const strip = (report) => JSON.parse(JSON.stringify(report, (k, v) => (k === "path" ? undefined : v)));
    assert.deepStrictEqual(strip(asyncReport), strip(syncReport));
    for (const file of ["candidates", "turns", "graph"]) {
      assert.strictEqual(readFileSync(b.paths[file], "utf8"), readFileSync(a.paths[file], "utf8"), file);
    }
  });

  it("never holds the workspace lock while the event loop runs", async () => {
    const root = makeTempDir("neo-pruneall-lock-");
    const store = createNeoStore(root, "main");
    seed(store);
    const failures = [];
    let probes = 0;
    // The synchronous lock waits with Atomics.wait; a lock parked across a yield would
    // stall this probe until its acquire deadline and then throw backpressure.
    const timer = setInterval(() => {
      probes += 1;
      const started = Date.now();
      try {
        store.recordHook("probe", { n: probes });
      } catch (err) {
        failures.push(String(err?.message || err));
      }
      if (Date.now() - started > 1500) failures.push(`probe ${probes} waited ${Date.now() - started} ms`);
    }, 1);
    try {
      await store.pruneAllAsync({ softMaxRecords: 100, retentionDays: 90, now: NOW, dedup: false });
    } finally {
      clearInterval(timer);
    }
    assert.ok(probes >= 5, `probes ${probes}`);
    assert.deepStrictEqual(failures, []);
  });
});

describe("pruneHookNeoStoreFilesAsync", () => {
  it("matches the synchronous hook-store prune and skips handled stores", async () => {
    const rootA = makeTempDir("neo-hook-a-");
    const rootB = makeTempDir("neo-hook-b-");
    const injected = JSON.stringify({ id: "inj", statement: "<relevant-memories>\nx\n</relevant-memories>", createdAt: iso(1) });
    const make = (root) => {
      const store = createNeoStore(root, "main--abc");
      store.appendCandidates([{ id: "keep", statement: "Bleibt.", category: "project_fact", createdAt: iso(1) }]);
      writeFileSync(store.paths.candidates, readFileSync(store.paths.candidates, "utf8") + injected + "\n");
      return store;
    };
    const a = make(rootA);
    const b = make(rootB);
    const syncReport = pruneHookNeoStoreFiles(a, new Set());
    const asyncReport = await pruneHookNeoStoreFilesAsync(b, new Set());
    assert.deepStrictEqual(asyncReport, syncReport);
    assert.strictEqual(readFileSync(b.paths.candidates, "utf8"), readFileSync(a.paths.candidates, "utf8"));
    assert.deepStrictEqual(await pruneHookNeoStoreFilesAsync(b, new Set([b.paths.workspaceDir])), { skipped: true, reason: "already_pruned" });
    assert.deepStrictEqual(await pruneHookNeoStoreFilesAsync(null), { skipped: true, reason: "no_store" });
  });
});
