/**
 * tests/critical-pending-scan.test.js
 *
 * B2: `findPendingCriticalReviews` holte 200 beliebige Zeilen OHNE where-Klausel
 * und filterte erst danach in JS. Auf einer produktiven Tabelle liegen die
 * unbestätigten Critical-Karten damit außerhalb des Ausschnitts — die Liste ist
 * leer und die Kurzreferenz nicht auflösbar.
 *
 * Läuft bewusst gegen echtes LanceDB: der Pushdown muss mit der realen
 * Query-Engine funktionieren (siehe DataFusion-AND-Workaround in db-adapter.js).
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createDbAdapter } from "../lib/db-adapter.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 8;
const AGENT = "pending-scan-agent";
const FILLER_COUNT = 260;

async function loadFreshPlugin() {
  return import(`../index.js?critical-pending-scan=${Date.now()}-${Math.random()}`);
}

function tempBase(t) {
  const dir = makeTempDir("critical-pending-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function uuidFor(n) {
  const hex = n.toString(16).padStart(12, "0");
  return `00000000-0000-4000-8000-${hex}`;
}

/**
 * Seedet `FILLER_COUNT` unkritische Karten und DANACH die interessanten —
 * genau die Reihenfolge, in der der Klassifizierer real arbeitet.
 */
async function seedTable(pluginModule, baseDbPath, extras) {
  const db = new pluginModule.MemoryDB(join(baseDbPath, AGENT), VECTOR_DIM);
  const base = {
    vector: Array(VECTOR_DIM).fill(0.1),
    category: "fact",
    storedBy: AGENT,
    origin: "dm",
    trustLevel: "untrusted",
    status: "active",
    sourceMessageRole: "user",
  };
  for (let i = 0; i < FILLER_COUNT; i += 1) {
    await db.store({ ...base, id: uuidFor(i), text: `Füller ${i}`, type: "note", createdAt: Date.now() + i });
  }
  for (const [offset, extra] of extras.entries()) {
    await db.store({ ...base, id: uuidFor(FILLER_COUNT + offset), createdAt: Date.now() + FILLER_COUNT + offset, ...extra });
  }
  await db.shutdown();
}

describe("B2 findPendingCriticalReviews", () => {
  it("findet eine Critical-Karte auch jenseits der ersten 200 Zeilen", async (t) => {
    const baseDbPath = tempBase(t);
    const pluginModule = await loadFreshPlugin();
    const wantedId = uuidFor(FILLER_COUNT);
    await seedTable(pluginModule, baseDbPath, [
      { id: wantedId, text: "Blutdruckwerte von Eva", type: "gesundheit" },
    ]);

    const adapter = createDbAdapter({ basePath: baseDbPath, logger: { info() {}, warn() {} } });
    try {
      const pending = await adapter.findPendingCriticalReviews(AGENT);
      assert.deepEqual(pending.map((c) => c.id), [wantedId]);
    } finally {
      await adapter.shutdown();
    }
  });

  it("filtert Karten heraus, die dem anfragenden Kontext nicht gehören (M1)", async (t) => {
    const baseDbPath = tempBase(t);
    const pluginModule = await loadFreshPlugin();
    const eigeneId = uuidFor(FILLER_COUNT);
    const fremdeId = uuidFor(FILLER_COUNT + 1);
    await seedTable(pluginModule, baseDbPath, [
      { id: eigeneId, text: "eigene Notiz", type: "person" },
      // Gleiche Agent-DB, aber fremde Eigentümerbindung.
      { id: fremdeId, text: "fremde Notiz", type: "zugang_passwort", agentId: "anderer-agent", storedBy: "anderer-agent" },
    ]);

    const adapter = createDbAdapter({ basePath: baseDbPath, logger: { info() {}, warn() {} } });
    try {
      // workspaceDir setzen, sonst schreibt logAclViolation sein acl-audit.jsonl
      // ins aktuelle Verzeichnis — also ins Repo.
      const ctx = { agentId: AGENT, workspaceDir: baseDbPath, workspaceAliases: { aliases: [] } };
      const ids = (await adapter.findPendingCriticalReviews(AGENT, { ctx })).map((c) => c.id);
      assert.ok(ids.includes(eigeneId), "die eigene Karte muss sichtbar bleiben");
      assert.equal(ids.includes(fremdeId), false, "fremde Critical-Karten dürfen nicht auftauchen");

      // Ohne ctx (Klassifizierer-Cron, Systemkontext) bleibt alles sichtbar.
      const ohneCtx = (await adapter.findPendingCriticalReviews(AGENT)).map((c) => c.id);
      assert.ok(ohneCtx.includes(fremdeId), "der Systempfad muss weiterhin alles sehen");
    } finally {
      await adapter.shutdown();
    }
  });

  it("übergeht bestätigte und getombsteinte Karten", async (t) => {
    const baseDbPath = tempBase(t);
    const pluginModule = await loadFreshPlugin();
    const openId = uuidFor(FILLER_COUNT);
    const confirmedId = uuidFor(FILLER_COUNT + 1);
    const forgottenId = uuidFor(FILLER_COUNT + 2);
    await seedTable(pluginModule, baseDbPath, [
      { id: openId, text: "offen", type: "person" },
      { id: confirmedId, text: "schon bestätigt", type: "person", confirmed: true },
      { id: forgottenId, text: "vergessen", type: "zugang_passwort", status: "deleted", epistemicStatus: "invalidated" },
    ]);

    const adapter = createDbAdapter({ basePath: baseDbPath, logger: { info() {}, warn() {} } });
    try {
      const ids = (await adapter.findPendingCriticalReviews(AGENT)).map((c) => c.id);
      assert.ok(ids.includes(openId), "die offene Critical-Karte muss auftauchen");
      assert.equal(ids.includes(confirmedId), false, "bestätigte Karten gehören nicht in den Review-Stapel");
      assert.equal(ids.includes(forgottenId), false, "getombsteinte Karten dürfen nicht wieder auftauchen");
    } finally {
      await adapter.shutdown();
    }
  });
});

it("N29-1-2 propagates a failed scan to the chat caller", async () => {
  const adapter = createDbAdapter({ basePath: makeTempDir("scan-"), getTable: async () => ({
    query() { throw new Error("scan unavailable"); },
  }) });
  try {
    await assert.rejects(adapter.findPendingCriticalReviews("main", { ctx: { agentId: "main" } }), /scan unavailable/);
  } finally { await adapter.shutdown(); }
});

it("N29-1-2: an unavailable table differs from an empty one for a chat reader", async (t) => {
  const { mkdirSync } = await import("node:fs");
  const basePath = tempBase(t);
  let closed = 0;
  const adapter = createDbAdapter({ basePath, logger: { warn() {} }, lancedbModule: {
    async connect() {
      return { tableNames: async () => ["memories"], close() { closed++; },
        async openTable() { throw new Error("offline"); } };
    },
  } });
  assert.deepEqual(await adapter.findPendingCriticalReviews(AGENT, { ctx: {} }), []);
  mkdirSync(join(basePath, AGENT));
  await assert.rejects(adapter.findPendingCriticalReviews(AGENT, { ctx: {} }), /offline/);
  assert.deepEqual(await adapter.findPendingCriticalReviews(AGENT), []);
  assert.equal(closed, 2);
});

it("N43-2-7 classifier and expiry distinguish read errors from empty tables", async t => {
  for (const method of ["findUnconfirmedCritical", "findRecentUnclassified"]) {
    for (const fail of ["read", "open"]) {
      const basePath = tempBase(t);
      const { mkdirSync } = await import("node:fs");
      const opts = fail === "open" ? { lancedbModule: { connect: async () => { throw new Error("offline"); } } }
        : { getTable: async () => ({ schema: async () => ({ fields: [{ name: "type" }, { name: "confirmed" }] }), query() { throw new Error("offline"); } }) };
      const adapter = createDbAdapter({ basePath, logger: {}, ...opts });
      try {
        if (fail === "open") assert.deepEqual(await adapter[method](AGENT), []);
        mkdirSync(join(basePath, AGENT));
        await assert.rejects(adapter[method](AGENT), /offline/);
      } finally { await adapter.shutdown(); }
    }
  }
});

it("N44-1-3 N44-2-4 count only visible cards and scan beyond the list for references", async t => {
  const basePath = tempBase(t);
  const rows = Array.from({ length: 1001 }, (_, n) => ({
    id: uuidFor(n), agentId: n < 500 ? "foreign" : AGENT, status: "active", type: "person", text: "Test", confirmed: false,
  }));
  const adapter = createDbAdapter({ basePath, logger: {}, getTable: async () => ({
    schema: async () => ({ fields: Object.keys(rows[0]).map(name => ({ name })) }),
    query() {
      let start = 0, count = 0;
      return { where() { return this; }, offset(n) { start = n; return this; }, limit(n) { count = n; return this; },
        select() { return this; }, async toArray() { return rows.slice(start, start + count); } };
    },
  }) });
  t.after(() => adapter.shutdown());
  const ctx = { agentId: AGENT, workspaceDir: basePath, workspaceAliases: { aliases: [] } };
  const page = await adapter.findPendingCriticalReviews(AGENT, { ctx });
  assert.equal(page.length, 500);
  assert.equal(page[0].id, uuidFor(500));
  assert.equal((await adapter.findPendingCriticalReviews(AGENT, { ctx, forReferences: true })).length, 501);
  assert.equal((await adapter.findPendingCriticalReviews(AGENT, { forReferences: true })).length, rows.length);
});
