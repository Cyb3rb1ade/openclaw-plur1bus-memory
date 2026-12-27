// Review round 60, N60-E: true distances with a vector index, supersession marks on joined
// turn parts, and page-wise reads that stay on one table version.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { loadCandidateMemories } from "../lib/dreaming/rem-dream.js";
import { createStubHost } from "../lib/host-services.js";
import { enumerateCompactionPartitions } from "../lib/jobs/daily-consolidation.js";
import { loadCompactionCandidates } from "../lib/jobs/memory-compaction.js";
import { applyDailyDecayToAll } from "../lib/jobs/memory-dynamics-maintenance.js";
import { loadMemories } from "../lib/jobs/skill-miner.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import { listReminders } from "../lib/reminder-store.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { distanceToScore } from "../lib/score.js";
import { openRowPages } from "../lib/table-scan.js";
import { findExistingDuplicateIndexes } from "../scripts/auto-capture-lancedb.mjs";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const now = Date.now();
const DM = "agent:main:telegram:direct:1";
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const row = (n, extra = {}) => ({
  id: id(n), text: `User: Eintrag ${n}`, summary: `Eintrag ${n}`, category: "fact", importance: 0.5, createdAt: now - DAY - n, scope: "agent-private",
  agentId: "main", storedBy: "main", origin: "dm", status: "active", sourceMessageRole: "user", sessionKey: DM,
  sensitivity: "banal", sensitivitySource: "llm", ...extra,
});

async function openDb(t, rows, dimension, warnings = []) {
  const db = new MemoryDB(join(makeTempDir("recall-n60-"), "main"), dimension, { info() {}, debug() {}, error() {}, warn: (line) => warnings.push(line) });
  t.after(() => db.shutdown());
  await db.init();
  await db.table.add(rows.map((entry) => db.normalizeEntryForTable(entry)));
  return db;
}

function randomNumbers(seed) {
  let state = seed;
  return () => ((state = (state * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) - 0.5;
}
const unit = (vector) => {
  const length = Math.hypot(...vector);
  return vector.map((value) => value / length);
};
const hasVectorIndex = async (db) => (await db.table.listIndices()).some((index) => index.columns.includes("vector"));
const rounded = (hits) => hits.map(({ entry, score }) => [entry.id, score.toFixed(4)]);

test("the scores of a search do not change when the vector index covers every row", async (t) => {
  const dimension = 1024;
  const random = randomNumbers(7);
  const noise = (vector, amount) => unit(vector.map((value) => value + random() * amount));
  const topics = Array.from({ length: 12 }, () => unit(Array.from({ length: dimension }, random)));
  const rows = Array.from({ length: 480 }, (_, n) => row(n, { vector: noise(topics[n % topics.length], 0.04), origin: "tool", sourceMessageRole: "", sessionKey: "" }));
  const db = await openDb(t, [...rows, row(900, { vector: noise(topics[0], 0.04), status: "deleted" })], dimension);
  const near = noise(rows[24].vector, 0.004);
  const adapter = createDbAdapter({ basePath: dirname(db.dbPath), getEmbedding: async () => near });
  t.after(() => adapter.shutdown?.());
  const read = async () => ({
    cronCapture: [...await findExistingDuplicateIndexes(db.table, [noise(topics[3], 0.04), near, rows[7].vector], { duplicateThreshold: 0.95, distanceToScore })].sort(),
    cronFallback: [...await findExistingDuplicateIndexes({ search: (vector) => db.table.search(vector) }, [near], { duplicateThreshold: 0.95, distanceToScore })],
    search: rounded(await db.search(near, 5)),
    similar: rounded(await db.findSimilar(near, "anders formuliert")),
    merge: rounded([await db.findMergeCandidate(near, 0.7, 0.99999)].filter(Boolean)),
    deleted: (await db.searchDeleted(near, 1)).map((hit) => [hit.id, hit.score.toFixed(4)]),
    adapter: (await adapter.searchByTopic("main", "Eintrag", { limit: 3 })).map((card) => [card.id, card.score.toFixed(4)]),
    recall: rounded((await runRecallPipeline({
      query: "Eintrag", dbTable: db.table, embeddings: { embedQuery: async () => near, embed: async () => near },
      agentId: "main", topN: 3, minScore: 0.15, canonical: { enabled: false }, workspaceDir: "", logger: db.logger,
    })).memories ?? []),
  });
  const before = await read();
  assert.deepEqual(before.cronCapture, [1, 2]);
  assert.deepEqual(before.cronFallback, [0]);
  assert.equal(before.similar[0]?.[0], id(24));
  assert.equal(before.merge[0]?.[0], id(24));
  assert.equal(before.deleted.length, 1);
  assert.equal(before.adapter.length, 3);
  assert.equal(before.recall.length, 3);
  await db._maybeReindex();
  assert.ok(await hasVectorIndex(db));
  assert.equal((await db.table.indexStats("vector_idx")).numUnindexedRows, 0);
  assert.deepEqual(await read(), before);
});

test("a dimension without a usable divisor gets no vector index", async (t) => {
  for (const [dimension, indexed] of [[1000, true], [521, false]]) {
    const random = randomNumbers(dimension);
    const warnings = [];
    const db = await openDb(t, Array.from({ length: 260 }, (_, n) => row(n, { vector: unit(Array.from({ length: dimension }, random)) })), dimension, warnings);
    await db._maybeReindex();
    assert.equal(await hasVectorIndex(db), indexed, String(dimension));
    assert.deepEqual(warnings, []);
  }
});

test("every vector search of the plugin asks for true distances", () => {
  // These two read one named row, or only check that a distance is a number.
  const exact = ["session-key-backfill.mjs", "memory-backfill.mjs"];
  const files = ["engine", "lib", "scripts"].flatMap((dir) => readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.m?js$/u.test(entry.name) && !exact.includes(entry.name)).map((entry) => join(entry.parentPath, entry.name)));
  const bare = files.flatMap((file) => readFileSync(file, "utf8").split("\n")
    .filter((line) => /\b(?:table|dbTable)\.(?:vectorSearch|search)\(/iu.test(line) && !/withTrueDistances\(|rawTable\.|^\s*\*/u.test(line))
    .map((line) => `${file}: ${line.trim()}`));
  assert.deepEqual(bare, []);
});

const agentId = "golden-agent";
const goldenDm = `agent:${agentId}:telegram:default:direct:42`;
const port = { old: "Der Testserver Aurora hört auf Port 3000.", more: "Das Passwort für Aurora liegt im Tresor.", next: "Der Testserver Aurora hört jetzt auf Port 8080.", other: "Morgen prüft der Elektriker Aurora." };
const question = "Auf welchem Port hört der Testserver Aurora?";

/** Recall over a turn whose parts are joined. `far`: the texts the question does not find. */
async function portBlock({ far, maxInserted = 2 }) {
  const base = SCENARIOS.find((s) => s.name === "recall-basic");
  const memory = (n, text, turn, day) => ({
    id: id(n), text, category: "fact",
    fields: {
      status: "active", origin: "dm", sourceMessageRole: "user", sessionKey: goldenDm, sourceTurnId: turn,
      sourceMessageId: `msg-${turn.repeat(64)}`, createdAt: Date.UTC(2026, 0, day) + n,
    },
  });
  const block = await runScenario({
    ...base, name: "supersession-n60",
    config: {
      recall: {
        canonicalFirst: false, maxPromptMemories: 5, decisionTrace: { enabled: false }, semanticCompression: { enabled: false },
        chronologicalGrouping: false, relativeFreshness: false, supersession: { mode: "on", timeoutMs: 2000, maxInserted },
      },
    },
    topics: { [question]: "port", ...Object.fromEntries(Object.values(port).map((text) => [text, far.includes(text) ? "far" : "port"])) },
    memories: [memory(1, port.old, "a", 10), memory(2, port.more, "a", 10), memory(3, port.next, "b", 12), memory(5, port.other, "b", 12)],
    event: { ...base.event, prompt: question, messages: [{ role: "user", content: question }], sessionKey: goldenDm },
    ctx: { ...base.ctx, sessionKey: goldenDm },
  }, {
    async prepare({ baseDbPath, db }) {
      const sidecar = openSupersessionStore(baseDbPath, agentId, { write: true });
      try {
        sidecar.record("", await db.getById(id(1)), await db.getById(id(3)), { relation: "ERSETZT", confidence: 0.95 }, "test-model", now, "scan");
      } finally { sidecar.close(); }
    },
  });
  const records = [...block.matchAll(/<memory-record[^>]*?\bid="([^"]+)"[^>]*>([\s\S]*?)<\/memory-record>/gu)];
  return records.map(([whole, recordId, body]) => ({
    ids: Object.entries(port).filter(([, text]) => body.includes(text.slice(0, -1))).map(([name]) => name).sort(),
    mark: / supersession="([^"]*)"/u.exec(whole)?.[1], recordId,
  }));
}

test("a joined turn names its outdated part, and the newer statement is added", async () => {
  const shown = await portBlock({ far: [port.next, port.other] });
  const joined = shown.find(({ ids }) => ids.includes("old"));
  assert.deepEqual(joined?.ids, ["more", "old"]);
  assert.equal(joined.mark, `teilweise überholt: „${port.old}“ durch Stand vom 12.01.2026`);
  assert.equal(shown.filter(({ ids }) => ids.includes("next")).length, 1);
});

test("a newer statement inside a joined turn is not added a second time", async () => {
  const shown = await portBlock({ far: [port.more] });
  const old = shown.find(({ ids }) => ids.includes("old"));
  assert.equal(old?.mark, `teilweise überholt: „${port.old}“ durch Stand vom 12.01.2026`);
  assert.deepEqual(shown.filter(({ ids }) => ids.includes("next")).map(({ ids }) => ids), [["next", "other"]]);
});

/** The table is changed right after its first page was read. */
function changedAfterFirstPage(table, change) {
  let pending = change;
  const once = async () => { const run = pending; pending = null; await run?.(); };
  const wrap = (query) => new Proxy(query, {
    get(target, property) {
      if (property === "toArray") return async (...args) => { const rows = await target.toArray(...args); await once(); return rows; };
      if (property === "execute") {
        return async function* (...args) { for await (const batch of target.execute(...args)) { await once(); yield batch; } };
      }
      const value = target[property];
      if (typeof value !== "function") return value;
      return (...args) => { const next = value.apply(target, args); return next === target ? wrap(target) : next; };
    },
  });
  return new Proxy(table, {
    get(target, property) {
      if (property === "query") return (...args) => wrap(target.query(...args));
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

const COUNT = 1100;
const partition = { scope: "agent-private", agentId: "main", workspaceIdentity: "", ownerUserId: "" };
const requestContext = resolveMemoryRequestContext({ agentId: "main", sessionKey: DM, userId: "1", channel: "telegram", accountId: "default", chatKind: "private", chatId: "1" });
const all = Array.from({ length: COUNT }, (_, n) => id(n));
const idsOf = (rows) => rows.map((entry) => entry.id);
// Position 200/250/500 is the first row of the second page of one of the readers.
const readers = {
  "scanActive": async (db) => idsOf(await db.scanActive({ batchSize: 200 })),
  "findCaptureReplayRows": async (db) => idsOf(await db.findCaptureReplayRows(DM, "user", "", true)),
  "compaction candidates": async (db) => idsOf(await loadCompactionCandidates(db.table, 30, { agentId: "main", scanLimit: 200, unboundedScan: true, aclPartition: partition })),
  "skill miner": async (db) => idsOf(await loadMemories(db, 30, { requestContext, aclPartition: partition, scanLimit: 200, maxScanRows: 5000 })),
  "REM candidates": async (db) => idsOf(await loadCandidateMemories(db, { weekStartMs: now - 7 * DAY, requestContext, aclPartition: partition })),
};

for (const [name, read] of Object.entries(readers)) {
  test(`${name}: a write between two pages leaves no row out`, async (t) => {
    const db = await openDb(t, all.map((_, n) => row(n, { vector: [n, 1], epistemicStatus: "observed", sourceTurnId: `turn-${n}` })), 2);
    const table = db.table;
    db.table = changedAfterFirstPage(table, () => table.delete(`id = '${id(3)}'`));
    const found = await read(db);
    db.table = table;
    assert.deepEqual(all.filter((key) => !found.includes(key)), []);
    assert.equal(new Set(found).size, found.length);
  });
}

test("compaction reaches every row when a run may read only a part of the table", async (t) => {
  const db = await openDb(t, Array.from({ length: 50 }, (_, n) => row(n, { vector: [n, 1], createdAt: now - 2 * DAY + ((n * 7) % 50) * 1000 })), 2);
  const seen = new Set();
  let cursor = null;
  for (let run = 0; run < 4; run++) {
    const found = await loadCompactionCandidates(db.table, 30, { agentId: "main", scanLimit: 6, maxScanRows: 15, scanCursor: cursor });
    assert.ok(found.length <= 15);
    assert.equal(found.scanMeta.exhausted, run === 3);
    for (const { id: key } of found) assert.ok(!seen.has(key) && seen.add(key));
    cursor = found.scanMeta.lastScannedCursor;
  }
  assert.equal(seen.size, 50);
});

test("the owner of a row is found although another row was rewritten between two pages", async (t) => {
  const db = await openDb(t, all.map((_, n) => row(n, { vector: [n, 1], ...(n === 500 ? { scope: "user", ownerUserId: requestContext.userPrincipal } : {}) })), 2);
  const table = changedAfterFirstPage(db.table, () => db.table.update({ where: `id = '${id(3)}'`, values: { importance: 0.9 } }));
  const { partitions } = await enumerateCompactionPartitions(table, "main");
  assert.deepEqual(partitions.map(({ aclPartition }) => aclPartition.scope).sort(), ["agent-private", "user"]);
});

test("the row-wise decay reaches every row", async (t) => {
  const db = await openDb(t, all.map((_, n) => row(n, { vector: [n, 1] })), 2);
  const table = db.table;
  const scan = { table: changedAfterFirstPage(table, () => table.delete(`id = '${id(3)}'`)), update: async () => {} };
  assert.equal((await applyDailyDecayToAll(scan, { partition, dryRun: true, logger: db.logger })).decayed, COUNT);
});

test("reminders of an old table without session keys are listed completely", async (t) => {
  const rows = Array.from({ length: 150 }, (_, n) => row(n, {
    vector: [n, 1], memoryKind: "reminder", workspaceKey: "ws", sessionKey: "", reminderStatus: "pending", remindAt: now + DAY + n,
  }));
  const db = await openDb(t, rows, 2);
  const list = (table) => listReminders({ table, schemaFieldNames: new Set([...db.schemaFieldNames].filter((name) => name !== "sessionKey")) },
    "main", "ws", { sessionKey: DM, includeLegacy: true });
  const complete = idsOf(await list(db.table));
  assert.equal(complete.length, 150);
  const changed = changedAfterFirstPage(db.table, () => db.table.update({ where: `id = '${id(3)}'`, values: { importance: 0.9 } }));
  assert.deepEqual(idsOf(await list(changed)), complete);
});

test("pages have the requested size, start at an offset, and work without a stream", async (t) => {
  const db = await openDb(t, all.slice(0, 25).map((_, n) => row(n, { vector: [n, 1] })), 2);
  const plain = (query) => ({ where: (clause) => plain(query.where(clause)), limit: (n) => plain(query.limit(n)), offset: (n) => plain(query.offset(n)), toArray: () => query.toArray() });
  for (const build of [() => db.table.query().where("importance > 0.1"), () => plain(db.table.query().where("importance > 0.1"))]) {
    const labels = [];
    const nextPage = openRowPages(build, { offset: 5, read: (pending) => { labels.push(1); return pending; } });
    const pages = [await nextPage(8), await nextPage(8), await nextPage(8), await nextPage(8)];
    assert.deepEqual(pages.map((page) => page.length), [8, 8, 4, 0]);
    assert.deepEqual(idsOf(pages.flat()), all.slice(5, 25));
    assert.ok(labels.length >= 3);
  }
  await assert.rejects(openRowPages(() => db.table.query().where("missing = 1"))(5), /missing/u);
});

test("the owner check of a background job covers streamed rows", async (t) => {
  const base = makeTempDir("recall-n60-engine-");
  const workspaceDir = join(base, "workspace");
  mkdirSync(workspaceDir);
  const hostConfig = { agents: { entries: { main: { workspace: workspaceDir } } } };
  const quiet = { info() {}, warn() {}, debug() {}, error() {} };
  const engine = createEngine(createStubHost({
    stateDir: join(base, "state"), config: () => hostConfig, workspaceDir: async () => workspaceDir, logger: quiet,
    runtime: { config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir } },
  }), {
    baseDbPath: join(base, "db"), embedding: { provider: "local-transformers", local: { dimensions: 384 } }, autoCapture: false,
    neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false }, dreaming: { enabled: false },
  });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const { createPartitionScopedDb } = internalsOf(engine);
  const db = await openDb(t, [row(1, { vector: [1, 1] }), row(2, { vector: [2, 1], scope: "user", ownerUserId: "user:v1:telegram:999" })], 2);
  const scoped = createPartitionScopedDb(db, partition, requestContext);
  assert.deepEqual(idsOf(await openRowPages(() => scoped.table.query().where("scope = 'agent-private'"))(10)), [id(1)]);
  await assert.rejects(openRowPages(() => scoped.table.query())(10), { code: "PLUR1BUS_ACL_DENIED" });
});
