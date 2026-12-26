/**
 * tests/gc-superseded-scan.test.js
 *
 * B3: Der Active-Scan wurde auf eine Positiv-Whitelist umgestellt und schließt
 * seither `superseded` aus. Das ist für Recall, Shared Search und Vault richtig —
 * der GC verliert dadurch aber seine Kandidaten: `garbage-collector.js` zählt
 * alles außer `archived`/`deleted` als sammelbar, bezieht seine Eingabe aber
 * ausschließlich aus dem Active-Scan. Zusammen mit dem entfallenen Hard-Delete
 * wächst die Tabelle dann nur noch.
 *
 * Der GC bekommt deshalb einen eigenen, ausdrücklich benannten Scan-Pfad.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { collectActiveMemories, runGcJob } from "../lib/jobs/gc-job.js";
import { archiveMemories, countsTowardGcCap, GC_CAP_FIELDS, selectCandidatesForGc } from "../lib/garbage-collector.js";
import { createControlPlaneHealthScan } from "../lib/control-plane-health.js";
import { buildControlPlaneProjection } from "../lib/control-plane-projection.js";
import { createSettingMutator, largestKnownAgentCount } from "../lib/dashboard-settings.js";
import { createControlHealthRowInspector } from "../engine/store/control-health.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 8;
const AGENT = "gc-scan-agent";

async function loadFreshPlugin() {
  return import(`../index.js?gc-superseded-scan=${Date.now()}-${Math.random()}`);
}

function tempBase(t) {
  const dir = makeTempDir("gc-superseded-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ACTIVE_ID = "00000000-0000-4000-8000-00000000a001";
const SUPERSEDED_ID = "00000000-0000-4000-8000-00000000a002";
const DELETED_ID = "00000000-0000-4000-8000-00000000a003";
const ARCHIVED_ID = "00000000-0000-4000-8000-00000000a004";

async function seededDb(pluginModule, baseDbPath) {
  const db = new pluginModule.MemoryDB(join(baseDbPath, AGENT), VECTOR_DIM);
  const base = {
    vector: Array(VECTOR_DIM).fill(0.1),
    category: "fact",
    storedBy: AGENT,
    origin: "dm",
    trustLevel: "untrusted",
    createdAt: Date.now(),
  };
  await db.store({ ...base, id: ACTIVE_ID, text: "aktuell", status: "active" });
  await db.store({ ...base, id: SUPERSEDED_ID, text: "alte Fassung", status: "superseded" });
  await db.store({ ...base, id: DELETED_ID, text: "vergessen", status: "deleted" });
  await db.store({ ...base, id: ARCHIVED_ID, text: "archiviert", status: "archived" });
  return db;
}

describe("B3 GC-Scan vs. Active-Scan", () => {
  it("hält superseded aus dem Active-Scan heraus", async (t) => {
    const pluginModule = await loadFreshPlugin();
    const db = await seededDb(pluginModule, tempBase(t));
    try {
      const ids = (await db.scanActive()).map((r) => r.id);
      assert.deepEqual(ids, [ACTIVE_ID], "Recall/Shared Search/Vault dürfen keine alten Fassungen sehen");
    } finally {
      await db.shutdown();
    }
  });

  it("liefert dem GC superseded als Kandidat", async (t) => {
    const pluginModule = await loadFreshPlugin();
    const db = await seededDb(pluginModule, tempBase(t));
    try {
      const ids = (await db.scanCollectable()).map((r) => r.id).sort();
      assert.deepEqual(ids, [ACTIVE_ID, SUPERSEDED_ID].sort());
    } finally {
      await db.shutdown();
    }
  });

  it("führt den GC-Job über den Collectable-Pfad", async (t) => {
    const pluginModule = await loadFreshPlugin();
    const db = await seededDb(pluginModule, tempBase(t));
    try {
      const ids = (await collectActiveMemories(db)).map((r) => r.id).sort();
      assert.deepEqual(
        ids,
        [ACTIVE_ID, SUPERSEDED_ID].sort(),
        "der GC muss alte Fassungen wieder als Archivkandidaten sehen",
      );
    } finally {
      await db.shutdown();
    }
  });

  it("archiviert eine superseded Zeile tatsächlich (Scan → Auswahl → Archiv)", async (t) => {
    const pluginModule = await loadFreshPlugin();
    const baseDbPath = tempBase(t);
    const db = await seededDb(pluginModule, baseDbPath);
    try {
      const memories = await collectActiveMemories(db);
      // maxMemoryCount: 0 ⇒ alles Sammelbare wird Kandidat; damit hängt der Test
      // nicht an der Prioritätssortierung.
      const candidates = selectCandidatesForGc(memories, { maxMemoryCount: 0 });
      assert.ok(candidates.includes(SUPERSEDED_ID), "die alte Fassung muss Kandidat werden");

      await archiveMemories(db, candidates, join(baseDbPath, "archive"));

      const row = await db.getById(SUPERSEDED_ID);
      assert.equal(row.status, "archived", "der GC muss die alte Fassung wirklich archivieren, nicht nur sehen");
    } finally {
      await db.shutdown();
    }
  });

  it("fällt für DB-Objekte ohne Collectable-Pfad auf den Active-Scan zurück", async () => {
    const legacyDb = {
      async scanActive() {
        return [{ id: ACTIVE_ID }];
      },
    };
    assert.deepEqual((await collectActiveMemories(legacyDb)).map((r) => r.id), [ACTIVE_ID]);
  });
});

for (const concurrent of [true, false]) it("N49-2-3 count pressure honors live table versions, concurrent=" + concurrent, async t => {
  const root = tempBase(t);
  const baseDbPath = join(root, "store");
  const db = await seededDb(await loadFreshPlugin(), baseDbPath);
  t.after(() => db.shutdown());
  const result = await runGcJob({
    baseDbPath, dbPool: { getDb: () => db }, policy: { maxMemoryCount: 0 },
    auditDirectory: async () => {
      if (concurrent) await db.update(ACTIVE_ID, { status: "deleted" });
      return root;
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.totalArchived, concurrent ? 0 : 2);
});

it("N50-2-2 an intervening forget during the final read removes count pressure", async t => {
  const root = tempBase(t);
  const baseDbPath = join(root, "store");
  const db = await seededDb(await loadFreshPlugin(), baseDbPath);
  t.after(() => db.shutdown());
  await db.update(SUPERSEDED_ID, { status: "active", createdAt: Date.now() + 1000 });
  const unique = db._uniqueRow.bind(db);
  let removed = false;
  db._uniqueRow = async (id, label) => {
    const row = await unique(id, label);
    if (!removed && label === "MemoryDB.update.query:") {
      removed = true;
      await db.tombstone(id === ACTIVE_ID ? SUPERSEDED_ID : ACTIVE_ID);
    }
    return row;
  };
  const result = await runGcJob({ baseDbPath, dbPool: { getDb: () => db }, policy: { maxMemoryCount: 1 } });
  assert.equal(removed, true);
  assert.equal(result.ok, true);
  assert.equal(result.totalArchived, 0);
  assert.equal((await db.scanActive()).length, 1);
});

it("N50-2-3 expired cards do not create count pressure", () => {
  const rows = [{ id: ACTIVE_ID, memoryStrength: 0.4 }, { id: SUPERSEDED_ID, memoryStrength: 0.9, expiresAt: 1n }];
  const inventory = {};
  assert.deepEqual(selectCandidatesForGc(rows, { maxMemoryCount: 1 }, null, inventory), []);
  assert.equal(inventory.memoryCount, 1);
  assert.deepEqual(selectCandidatesForGc(rows, { maxMemoryCount: 0 }), [ACTIVE_ID]);
  assert.equal(selectCandidatesForGc(rows, { minMemoryStrength: 1 }).length, 2);
});

it("N59-F-3 dashboard headroom and cap guard use the rows gc counts, not every row", async t => {
  const pluginModule = await loadFreshPlugin();
  const base = tempBase(t);
  const db = await seededDb(pluginModule, base);
  const row = (n, extra) => ({
    id: `00000000-0000-4000-8000-00000000b00${n}`, vector: Array(VECTOR_DIM).fill(0.1), text: `card ${n}`,
    category: "fact", storedBy: AGENT, origin: "dm", trustLevel: "untrusted", createdAt: Date.now(), status: "active", ...extra,
  });
  await db.store(row(1, { neverForget: true }));
  await db.store(row(2, { memoryClass: "core" }));
  await db.store(row(3, { expiresAt: Date.now() - 60_000 }));
  await db.store(row(4, { memoryKind: "rem-pattern" }));
  await db.store(row(5, { type: "person", confirmed: false }));
  await db.store(row(6, { epistemicStatus: "invalidated" }));
  const collected = await collectActiveMemories(db);
  await db.shutdown();
  // What the job itself does decides: no pressure at this cap, pressure one below.
  assert.deepEqual(selectCandidatesForGc(collected, { maxMemoryCount: 2 }), []);
  assert.equal(selectCandidatesForGc(collected, { maxMemoryCount: 1 }).length, 1);

  const health = await createControlPlaneHealthScan({
    namespaceRoots: [{ id: "main-store", path: base, dimensions: VECTOR_DIM }],
    listPartitions: async () => [AGENT],
    inspectRows: createControlHealthRowInspector(VECTOR_DIM, null),
    measureStorage: async () => ({ bytes: 1, complete: true }),
  })();
  assert.equal(health.status, "ready");
  assert.deepEqual(health.cards.byAgent, [{ id: AGENT, cards: 10, gcCards: 2 }]);
  assert.equal(largestKnownAgentCount(health), 2);

  const operations = buildControlPlaneProjection({ config: { gc: { maxMemoryCount: 4 } }, health }).operations;
  assert.equal(operations.gc.agents[0].cards, 2);
  assert.equal(operations.gc.agents[0].usedPct, 50);
  let writes = 0;
  const mutate = createSettingMutator({
    api: { runtime: { config: { mutateConfigFile: async () => { writes += 1; } } } },
    validate: () => {}, maxAgentCards: async () => largestKnownAgentCount(health),
  });
  await mutate({ id: "gc.maxMemoryCount", value: "5" });
  await assert.rejects(mutate({ id: "gc.maxMemoryCount", value: "1" }), { code: "denied_value" });
  assert.equal(writes, 1);
});

it("N59-F-3 a failed gc count is unknown, never the raw total", async () => {
  const health = await createControlPlaneHealthScan({
    namespaceRoots: [{ id: "main-store", path: "/not-read", dimensions: VECTOR_DIM }],
    listPartitions: async () => ["agent-a", "agent-b"],
    inspectRows: async ({ partitionId }) => ({ rows: 9, gcRows: partitionId === "agent-a" ? null : 4 }),
    measureStorage: async () => ({ bytes: 1, complete: true }),
  })();
  assert.deepEqual(health.lastError, { component: "lancedb", code: "gc_count_failed" });
  assert.equal(largestKnownAgentCount(health), null);
  assert.deepEqual(health.cards.byAgent, [{ id: "agent-a", cards: 9, gcCards: null }, { id: "agent-b", cards: 9, gcCards: 4 }]);
  const [unknown, known] = buildControlPlaneProjection({ config: { gc: { maxMemoryCount: 8 } }, health }).operations.gc.agents;
  assert.deepEqual([unknown.id, unknown.cards, unknown.usedPct], ["agent-a", null, null]);
  assert.deepEqual([known.id, known.cards, known.usedPct], ["agent-b", 4, 50]);
});

it("N59-F-3 the cap projection carries every column the rule reads", () => {
  const read = new Set();
  const probe = overrides => new Proxy(overrides, { get(target, key) { if (typeof key === "string") read.add(key); return target[key]; } });
  for (const overrides of [{}, { status: "superseded" }, { type: "person" }, { memoryKind: "memory", status: "active", expiresAt: 0 }]) countsTowardGcCap(probe(overrides));
  assert.deepEqual([...read].filter(key => !GC_CAP_FIELDS.includes(key)), []);
});
