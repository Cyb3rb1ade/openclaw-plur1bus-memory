// Review round 58, N58-E-3 to E-6: of two active rows with one id every reader shows the newer version,
// whichever is stored first and whichever matches the question better.
import { it } from "node:test";
import assert from "node:assert/strict";
import * as lancedb from "@lancedb/lancedb";
import { join } from "node:path";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { refreshAgentLens } from "../engine/runtime/semantic-discovery.js";
import { createMemoryExpandTool } from "../engine/tools/memory-expand.js";
import { findActivatedMemories } from "../lib/dreaming/light-dream.js";
import { buildRemPartition, loadCandidateMemories } from "../lib/dreaming/rem-dream.js";
import { discoverSemanticLinks } from "../lib/obsidian/semantic-link-discoverer.js";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import { loadLensNeighbours } from "../lib/semantic-lens-writer.js";
import { applyAuthoritativeSupersession, resolveSupersessionConfig } from "../lib/supersession-recall.js";
import { supersessionScanReads } from "../lib/supersession-scan.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { findMemoryAcrossAccessPools, queryMemoryDbCandidates } from "../lib/telegram-commands/memory-query.js";
import { selectSurvivingRow } from "../scripts/dedupe-memory-ids.mjs";
import { createLanceMemoryLoader } from "../scripts/knowledge-align.mjs";
import { buildSupersessionReport } from "../scripts/supersession-report.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a";
const DAY = 86_400_000;
const T = Date.now() - 5 * DAY;
const logger = { info() {}, warn() {}, debug() {} };
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const sessionKey = "agent:agent-a:telegram:direct:1";
const memoryCtx = { agentId, workspaceAliases: { paths: [], aliases: [] } };
const row = (n, text, extra = {}) => ({
  id: id(n), text, summary: text, vector: [1, 0], category: "fact", importance: 0.5, createdAt: T + n * 1000, scope: "agent-private",
  agentId, storedBy: agentId, origin: "dm", status: "active", sourceMessageRole: "user", sessionKey,
  lastDynamicsAt: T, ...extra,
});
/** What an old update left behind: same `createdAt`, only the write stamps tell the versions apart. */
const NEWER = [
  { updatedAt: T + DAY }, { lastDynamicsAt: T + DAY }, { lastStrengthenedAt: T + DAY }, { retrievalCount: 3 }, { createdAt: T + DAY },
];
const bothOrders = (older, newer) => [[older, newer], [newer, older]];

/** A MemoryDB whose table holds these rows in this order, duplicates included. */
async function storeOf(t, rows) {
  const db = new MemoryDB(join(makeTempDir("duplicate-ids-n58-"), agentId), 2, logger);
  t.after(() => db.shutdown());
  await db.init();
  await db.table.add(rows.map((entry) => db.normalizeEntryForTable(entry)));
  return db;
}

it("every batch reader takes the version the repair script would keep", async (t) => {
  const pairs = NEWER.flatMap((change, i) => [[i, false], [i, true]].map(([k, first]) => {
    const older = row(10 + 2 * k + Number(first), "alt"), newer = { ...older, ...change, text: "neu" };
    return first ? [newer, older] : [older, newer];
  }));
  const ids = pairs.map(([entry]) => entry.id);
  const db = await storeOf(t, pairs.flat());
  const read = await db.getByIds(ids);
  const loaded = await createLanceMemoryLoader(join(db.dbPath, ".."))(agentId, ids);
  for (const [a, b] of pairs) {
    const name = JSON.stringify([a.text, a, b]);
    assert.equal(read.get(a.id).text, "neu", name);
    assert.equal(loaded.get(a.id).text, "neu", name);
    assert.equal(selectSurvivingRow(a, b).survivor.text, "neu", name);
  }
});

it("the supersession report compares the newer of two active versions", async (t) => {
  const base = makeTempDir("duplicate-ids-n58-report-");
  const [older, newer] = [row(1, "Der Termin ist am Montag"), row(2, "Der Termin ist am Dienstag", { updatedAt: T + DAY })];
  const store = openSupersessionStore(base, "main", { write: true });
  store.record("", older, newer, { relation: "ERSETZT", confidence: 0.95, reason: "neuer Stand" }, "test-model", T);
  store.close();
  const connection = await lancedb.connect(join(base, "main"));
  t.after(() => connection.close());
  (await connection.createTable("memories", [{ ...older, updatedAt: 0 }, { ...newer, text: "veraltet", updatedAt: 0 }, newer])).close();
  const report = await buildSupersessionReport({ base, agent: "main" });
  assert.deepEqual([report.staleLinks, report.sample[0].newerText], [0, newer.text]);
});

it("vector and keyword recall never show the outdated version", async (t) => {
  for (const vector of [[1, 0], [0.6, 0.8]]) {
    const older = row(1, "Der Zahnarzt Termin ist Montag");
    const newer = { ...older, text: "Der Zahnarzt Termin ist Dienstag", summary: "Der Zahnarzt Termin ist Dienstag", vector, updatedAt: T + DAY };
    for (const rows of bothOrders(older, newer)) {
      const db = await storeOf(t, rows);
      for (const offline of [false, true]) {
        const { memories } = await runMergedNamespaceRecall([{ namespace: "private", sourceKind: "private", db }], {
          query: "Zahnarzt Termin", agentId, keywordFallback: offline, topN: 5, logger,
          embeddings: { embedQuery: async () => { if (offline) throw new Error("offline"); return [1, 0]; } },
          canonicalEnabled: false, associativeEnabled: false, adaptiveBudget: { enabled: false }, scopeDisambiguation: { enabled: false },
          autoRecallPolicy: { sessionKey: "", qualityWeighting: { enabled: false }, mergeTurnParts: true },
        });
        assert.deepEqual(memories.map(({ entry }) => entry.text), [newer.text], JSON.stringify({ vector, offline }));
      }
    }
  }
});

it("a deleted newer version does not hide the active one from the recall", async (t) => {
  const active = row(1, "Der Zahnarzt Termin ist Montag");
  const db = await storeOf(t, [{ ...active, text: "gelöscht", status: "deleted", updatedAt: T + DAY }, active]);
  const { memories } = await runRecallPipeline({
    query: "Zahnarzt Termin", dbTable: db.table, agentId, topN: 5, logger, canonicalEnabled: false, associativeEnabled: false,
    embeddings: { embedQuery: async () => [1, 0] },
  });
  assert.deepEqual(memories.map(({ entry }) => entry.text), [active.text]);
});

it("the scope arm and the neighbours of a hit use the newer version", async (t) => {
  const hit = row(1, "Der Umzug der Praxis steht an");
  const older = row(2, "Der Termin ist Montag", { vector: [-1, 0] });
  const newer = { ...older, text: "Der Termin ist Dienstag", summary: "Der Termin ist Dienstag", updatedAt: T + DAY };
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, [hit, ...rows]);
    for (const option of [{ scopeArm: { enabled: true, timeoutMs: 3000 } }, { neighborExpansion: { enabled: true, timeoutMs: 3000 } }]) {
      const { memories } = await runRecallPipeline({
        query: "Umzug der Praxis", dbTable: db.table, agentId, topN: 5, recallMinScore: 0.9, logger, dedupEnabled: false,
        embeddings: { embedQuery: async () => [1, 0] }, canonicalEnabled: false, associativeEnabled: false, queryRefinerEnabled: false, ...option,
      });
      assert.deepEqual(memories.map(({ entry }) => entry.text), [hit.text, newer.text], Object.keys(option)[0]);
    }
  }
});

it("the supersession scan reads one version of an earlier anchor row", async (t) => {
  const older = row(1, "Der Termin ist Montag"), newer = { ...older, text: "Der Termin ist Dienstag", updatedAt: T + DAY };
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, rows);
    const read = await supersessionScanReads(db.table).readRowsByIds([id(1)]);
    assert.deepEqual(read.map((entry) => entry.text), [newer.text]);
  }
});

it("/memory lists and opens the newer version once", async (t) => {
  const older = row(1, "Der Termin ist Montag");
  const newer = { ...older, text: "Der Termin ist Dienstag", summary: "Der Termin ist Dienstag", vector: [0.6, 0.8], updatedAt: T + DAY };
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, rows);
    const embeddings = { embedQuery: async () => [1, 0] };
    for (const parsed of [{ mode: "topic", topic: "Termin", filters: {} }, { mode: "time", range: "this_month" }]) {
      const cards = await queryMemoryDbCandidates(db, parsed, embeddings, memoryCtx, { now: T + 2000 });
      assert.deepEqual(cards.map((card) => card.text), [newer.text], parsed.mode);
    }
    const found = await findMemoryAcrossAccessPools({
      privatePool: { withReadDbs: (_agent, read) => read([{ db, namespace: "private", sourceKind: "private" }]) },
      agent: agentId, id: id(1), ctx: memoryCtx,
    });
    assert.equal(found.card.text, newer.text);
  }
});

const expandTool = (db) => createMemoryExpandTool(
  { cfg: {}, formatKnownValidityLabel: () => "", host: { logger }, pool: { withReadOnlyReadDbs: (_agent, read) => read([{ db, namespace: null }]) } },
  { memoryCtx, sessionKey, requestContextPolicy: () => null },
);

it("memory_expand shows one version of a sibling, a neighbour and the opened memory", async (t) => {
  const turn = { sourceTurnId: "t", chunkGroupId: "g" };
  const older = row(1, "Der Termin ist Montag", { ...turn, createdAt: T - 30 * DAY });
  const newer = row(1, "Der Termin ist Dienstag", { ...turn, updatedAt: T + DAY });
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, [...rows, row(2, "Teil zwei der Nachricht", turn), row(3, "Nachbar danach", { sourceMessageRole: "assistant" })]);
    const open = async (params) => (await expandTool(db).execute("test", params)).content[0].text;
    const date = new Date(newer.createdAt).toISOString().slice(0, 10), oldDate = new Date(older.createdAt).toISOString().slice(0, 10);
    for (const params of [{ id: id(2) }, { id: id(1) }, { id: id(3), mode: "neighbors" }]) {
      const text = await open(params);
      assert.match(text, /ist Dienstag/, JSON.stringify(params));
      assert.doesNotMatch(text, /ist Montag/, JSON.stringify(params));
      assert.ok(!text.includes(oldDate) || date === oldDate, JSON.stringify(params));
    }
  }
});

it("a twin at the end of a replacement chain keeps the other replacements", async (t) => {
  const [a, b, c, d, e] = ["Der Termin ist Montag", "Der Termin ist Dienstag", "Der Termin ist Mittwoch", "Der Server steht in Bonn", "Der Server steht in Köln"]
    .map((text, i) => row(i + 1, text));
  const db = await storeOf(t, [a, b, c, d, e, { ...c, text: "veraltet", status: "deleted" }]);
  const baseDir = makeTempDir("duplicate-ids-n58-chain-");
  const store = openSupersessionStore(baseDir, agentId, { write: true });
  for (const [older, newer] of [[a, b], [b, c], [d, e]]) store.record("", older, newer, { relation: "ERSETZT", confidence: 0.95, reason: "neuer Stand" }, "test-model", T);
  store.close();
  const marked = await applyAuthoritativeSupersession([a, d].map((entry) => ({ entry, score: 0.5, namespace: "" })), {
    config: { ...resolveSupersessionConfig({ mode: "on" }), timeoutMs: 60_000 }, baseDir, agentId, memoryCtx, sessionKey, contextPolicy: null, query: "Termin Server", logger,
    pool: { authoritativeRouteDescriptor: () => ({ namespace: "" }), withAuthoritativeReadDb: (_agent, fn) => fn(db) },
  });
  assert.deepEqual([a, d].map((entry) => marked.find((r) => r.entry.id === entry.id)?.replacement?.id), [c.id, e.id]);
});

it("N58-E-8 REM dreams about the newer version, on one page or two", async (t) => {
  const older = row(1, "Der Termin ist Montag"), newer = { ...older, text: "Der Termin ist Dienstag", updatedAt: T + DAY };
  const partition = buildRemPartition({ scope: "agent-private", agentId, workspaceIdentity: "", ownerUserId: "" }, memoryCtx);
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, [rows[0], ...Array.from({ length: 251 }, (_, i) => row(i + 2, "Notiz " + i, { createdAt: T })), rows[1]]);
    const memories = await loadCandidateMemories(db, { weekStartMs: T - DAY, requestContext: memoryCtx, aclPartition: partition });
    assert.equal(memories.length, 252);
    assert.equal(memories.find((memory) => memory.id === id(1)).text, newer.text);
  }
});

it("N58-E-8 a light dream reports the newer version, and says when a search failed", async (t) => {
  const older = row(1, "Der Termin ist Montag"), newer = { ...older, text: "Der Termin ist Dienstag", vector: [0.9, 0.1], updatedAt: T + DAY };
  const debug = [];
  for (const rows of bothOrders(older, newer)) {
    const db = await storeOf(t, rows);
    const embeddings = { embed: async (text) => { if (text === "kaputt") throw new Error("offline"); return [1, 0]; } };
    const hits = await findActivatedMemories(["Termin", "kaputt"], db, embeddings, agentId, { debug: (line) => debug.push(line) });
    assert.deepEqual(hits.map((hit) => hit.entry.text), [newer.text]);
  }
  assert.equal(debug.length, 2);
  assert.doesNotMatch(debug.join(), /kaputt/);
});

it("N58-E-8 a neighbour stored twice takes one link", async () => {
  const [self, twin, others] = [row(1, "A"), row(2, "B"), [3, 4, 5, 6].map((n) => row(n, "C" + n))];
  const db = {
    async *scanActiveBatches() { yield [self, twin, { ...twin, text: "B neu" }, ...others]; },
    search: async () => [twin, { ...twin, text: "B neu" }, ...others].map((entry) => ({ entry, score: 0.9 })),
  };
  const expected = [2, 3, 4, 5, 6].map(id);
  const baseDbPath = makeTempDir("duplicate-ids-n58-lens-");
  await refreshAgentLens({ db, baseDbPath, requestContext: memoryCtx, logger });
  assert.deepEqual((await loadLensNeighbours(baseDbPath, memoryCtx))[id(1)].similar, expected);
  const linkIndex = { version: 1, entries: {} };
  await discoverSemanticLinks({ vaultPath: makeTempDir("duplicate-ids-n58-vault-") }, [self], { pool: {}, db, linkIndex });
  assert.deepEqual(linkIndex.entries[id(1)].similar, expected);
});
