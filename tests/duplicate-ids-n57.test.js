// Review round 57, N57-E-8: several rows with one id. Reads take the newest current row,
// no row pushes another out, and an id that refuses every write holds nothing up.
import { it } from "node:test";
import assert from "node:assert/strict";
import * as lancedb from "@lancedb/lancedb";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { scheduleReplyFeedback, userRetrievalDb } from "../engine/recall/namespace-recall.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { refreshAgentLens } from "../engine/runtime/semantic-discovery.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createMemoryExpandTool } from "../engine/tools/memory-expand.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { createStubHost } from "../lib/host-services.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runMemoryCompaction } from "../lib/jobs/memory-compaction.js";
import { selectStalePendingKeys } from "../lib/knowledge-pending-prune.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { cancelReminder, findReminderRows } from "../lib/reminder-store.js";
import { successorId } from "../lib/safe-update.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { createLanceMemoryLoader } from "../scripts/knowledge-align.mjs";
import { buildSupersessionReport } from "../scripts/supersession-report.mjs";
import { makeTempDir } from "./helpers/temp-dir.js";

const agentId = "agent-a";
const DAY = 86_400_000;
const T = Date.now() - DAY;
const logger = { info() {}, warn() {}, debug() {} };
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const nr = (value) => Number(value.slice(-6));
const row = (n, text, extra = {}) => ({
  id: id(n), text, summary: text, vector: [1, 0], category: "fact", importance: 0.5, createdAt: T + n, scope: "agent-private",
  agentId, storedBy: agentId, origin: "dm", status: "active", sourceMessageRole: "user", ...extra,
});
const STALE = [
  ["deleted", { status: "deleted", epistemicStatus: "invalidated" }], ["superseded", { status: "superseded" }],
  ["expired", { expiresAt: 1 }], ["older", { createdAt: T - DAY }],
];

/** A MemoryDB whose table holds these rows in this order, duplicates included. */
async function storeOf(t, rows) {
  const db = new MemoryDB(join(makeTempDir("duplicate-ids-"), agentId), 2, logger);
  t.after(() => db.shutdown());
  await db.init();
  await db.table.add(rows.map((entry) => db.normalizeEntryForTable(entry)));
  return db;
}
const textsOf = (db) => db.table.query().select(["id", "text", "status"]).toArray();

it("the batch lookup returns the newest current row and every other id", async (t) => {
  const cases = STALE.flatMap(([name, change], i) => [[0, 1], [1, 0], [1, 1, 0]].map((order, k) => ({ name, change, order, n: 10 + 3 * i + k })));
  const db = await storeOf(t, [
    ...cases.flatMap(({ n, change, order }) => order.map((stale) => (stale ? row(n, "veraltet", change) : row(n, "aktiv")))),
    row(1, "eins"), row(2, "zwei"),
    row(3, "neu", { status: "deleted" }), row(3, "alt", { status: "deleted", createdAt: T - DAY }),
  ]);
  for (const { n, name } of cases) {
    const read = await db.getByIds([n, 1, 2].map(id));
    assert.deepEqual([n, 1, 2].map((key) => read.get(id(key))?.text), ["aktiv", "eins", "zwei"], name);
  }
  assert.equal((await db.getByIds([id(3)])).get(id(3)).text, "neu");
  // Writes and the single read still refuse the id.
  await assert.rejects(db.getById(id(10)), { code: "PLUR1BUS_AMBIGUOUS_ID" });
  await assert.rejects(db.update(id(10), { importance: 1 }), /Ambiguous memory ID/);
});

it("a twin in the retrieval ledger does not stop the reinforcement of other memories", async (t) => {
  const partition = (db) => userRetrievalDb(db, { agentId }, {}, (inner) => inner);
  for (const scoped of [(db) => db, partition]) {
    const db = await storeOf(t, [row(1, "aktiv"), row(1, "alt", { status: "deleted" }), row(2, "zwei"), row(3, "drei")]);
    const store = createNeoStore(makeTempDir("duplicate-ids-ledger-"), agentId);
    const run = () => processRetrievalLedger(scoped(db), store, { agentId, workspaceKey: agentId, logger });
    store.appendRetrievalLedger([
      { timestamp: 100, agentId, workspaceKey: agentId, selectedIds: [id(1), id(2)] },
      { timestamp: 200, agentId, workspaceKey: agentId, selectedIds: [id(3)] },
    ]);
    const first = await run();
    assert.deepEqual([first.processed, first.failed], [2, 0]);
    // A booking left open before the twin appeared must not block either.
    await db.table.add([db.normalizeEntryForTable(row(3, "alt", { status: "deleted" }))]);
    await store.updateRunState((state) => {
      const [progress] = Object.values(state.memoryDynamics);
      progress.pendingReinforcements = [{ id: id(3), selections: [], before: 5, after: 6, through: 1 }];
      return state;
    });
    store.appendRetrievalLedger([{ timestamp: 300, agentId, workspaceKey: agentId, selectedIds: [id(3), id(2)] }]);
    const second = await run();
    assert.deepEqual([second.processed, second.failed], [1, 0]);
    const rows = await db.table.query().toArray();
    const counts = [1, 2, 3].map((n) => rows.filter((entry) => entry.id === id(n)).map((entry) => Number(entry.retrievalCount)).sort());
    assert.deepEqual(counts, [[0, 0], [2], [0, 1]]);
  }
});

it("negative feedback reaches the memories after a twin", async (t) => {
  const db = await storeOf(t, [row(1, "aktiv"), row(1, "alt", { status: "deleted" }), row(2, "zwei")]);
  const ctx = resolveMemoryRequestContext({ agentId, workspaceDir: makeTempDir("duplicate-ids-feedback-"), channel: "telegram", accountId: "a", userId: "1", chatKind: "private" });
  const own = buildRemPartitions(ctx).find((p) => p.scope === "agent-private");
  const tasks = [];
  scheduleReplyFeedback({
    workspacePolicyGuard: { automatic: () => ({ allowed: true }) }, createOwnerBoundNeoStore: () => ({}), logger,
    pool: { withWriteDb: (_agent, fn) => fn(db) }, createPartitionScopedDb: (raw) => raw,
  }, ctx, { agentId, memoryIds: [id(1), id(2)], feedbackTargets: [1, 2].map((n) => [id(n), { partition: own.key, local: false }]) },
  "negative", (fn) => tasks.push(fn));
  for (const task of tasks) await task();
  assert.ok((await db.getById(id(2))).memoryStrength < 1);
});

it("compaction works around a twin instead of failing on it every night", async (t) => {
  const text = "Der Export läuft jede Nacht um drei Uhr.";
  for (const twinOf of [1, 2, 3]) {
    const db = await storeOf(t, [row(1, text), row(2, text), row(3, text), row(twinOf, "gelöscht", { status: "deleted" })]);
    const opts = { agentId, lookbackDays: 30, autoApply: true, workspaceDir: makeTempDir("duplicate-ids-compaction-"), logger };
    const result = await runMemoryCompaction(db, opts);
    assert.deepEqual([result.deleted, result.errors], [1, 0], `twin of ${twinOf}`);
    const rows = await textsOf(db);
    // Of the two unambiguous copies one stays, the ambiguous one is not touched.
    assert.equal(rows.filter((entry) => entry.status === "archived").length, 1);
    assert.deepEqual(rows.filter((entry) => nr(entry.id) === twinOf).map((entry) => entry.status).sort(), ["active", "deleted"]);
  }
  const pair = await storeOf(t, [row(1, text), row(2, text), row(1, "gelöscht", { status: "deleted" })]);
  const alone = await runMemoryCompaction(pair, { agentId, lookbackDays: 30, autoApply: true, workspaceDir: makeTempDir("duplicate-ids-compaction-"), logger });
  assert.deepEqual([alone.deleted, alone.errors ?? 0], [0, 0]);
  assert.equal((await textsOf(pair)).some((entry) => entry.status === "archived"), false);
});

it("compaction finds an earlier duplicate although twins fill the overlap read", async (t) => {
  const text = "Die Sicherung liegt auf dem zweiten Server.";
  // One row per run. Rows 9 and 8 are remembered as references before row 1 repeats the text of row 8.
  const workspace = `workspace:v1:${"b".repeat(64)}`;
  const own = { scope: "workspace", workspaceId: workspace, workspaceKey: workspace };
  const db = await storeOf(t, [
    row(9, "alt", { ...own, status: "deleted" }), row(9, "Notiz zu einem anderen Thema", own), row(8, text, own), row(1, text, own),
  ]);
  const ctx = { agentId, workspaceIdentity: workspace, userPrincipal: "", workspaceAliases: { paths: [], aliases: [] } };
  const opts = {
    agentId, requestContext: ctx, aclPartition: { scope: "workspace", agentId, workspaceIdentity: workspace, ownerUserId: "" },
    lookbackDays: 30, autoApply: true, scanLimit: 1, maxScanRows: 1, logger,
    neoStore: createNeoStore(makeTempDir("duplicate-ids-scan-"), workspace), workspaceDir: makeTempDir("duplicate-ids-overlap-"),
  };
  const results = [];
  for (let i = 0; i < 3; i++) results.push(await runMemoryCompaction(db, opts));
  assert.deepEqual(results.map((result) => result.deleted), [0, 0, 1]);
  assert.deepEqual((await textsOf(db)).filter((entry) => entry.status === "archived").map((entry) => nr(entry.id)), [1]);
});

it("a reminder stays cancellable next to a deleted twin", async (t) => {
  const reminder = row(1, "Termin", { memoryKind: "reminder", reminderStatus: "scheduled", remindAt: T });
  const twin = { ...reminder, status: "deleted" };
  for (const rows of [[reminder, twin], [twin, reminder]]) {
    const db = await storeOf(t, rows);
    const found = (await findReminderRows(db, [id(1)])).get(id(1));
    assert.equal(found.status, "active");
    assert.equal(await cancelReminder(db, id(1), { requireActive: true, observed: found }), true);
  }
});

it("a pending promotion survives a deleted twin", async (t) => {
  const active = row(1, "Der Export läuft nachts."), twin = row(1, "alt", { status: "deleted" });
  for (const rows of [[active, twin], [twin, active]]) {
    assert.deepEqual(selectStalePendingKeys({ pending: [{ key: "k", memoryId: id(1) }], rows, queriedIds: [id(1)] }), []);
    const db = await storeOf(t, rows);
    const loaded = await createLanceMemoryLoader(join(db.dbPath, ".."))(agentId, [id(1)]);
    assert.equal(loaded.get(id(1)).status, "active");
  }
  assert.deepEqual(selectStalePendingKeys({ pending: [{ key: "k", memoryId: id(1) }], rows: [twin, twin], queriedIds: [id(1)] }), ["k"]);
});

it("deleted twins do not hide an open correction from the review", async (t) => {
  const old = row(1, "Alter Wortlaut", { type: "person" });
  const correction = { ...row(2, "Neuer Wortlaut", { type: "person" }), id: successorId(old.id), previousVersion: old.id };
  const twin = { ...old, status: "deleted" };
  const db = await storeOf(t, [twin, twin, twin, old, correction]);
  const adapter = createDbAdapter({ basePath: makeTempDir("duplicate-ids-adapter-"), getTable: async () => db.table, logger });
  t.after(() => adapter.shutdown());
  assert.deepEqual(await adapter.markCriticalAccepted(agentId, correction.id), { ok: false, error: "not_pending" });
});

it("Semantic Lens shows the active row next to a stale twin", async (t) => {
  const root = makeTempDir("duplicate-ids-lens-");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const hostConfig = { agents: { entries: { main: { workspace: workspaceDir } } } };
  const host = createStubHost({
    stateDir: join(root, "state"), config: () => hostConfig, workspaceDir: async () => workspaceDir, logger: { ...logger, error() {} },
    runtime: { config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir } },
  });
  const axis = (...values) => Array.from({ length: 384 }, (_, i) => values[i] ?? 0);
  const embed = async () => axis(1);
  const engine = createEngine(host, {
    baseDbPath: join(root, "lancedb-namespaced"), embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: true, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, temporalContext: { enabled: false },
    recall: { scopeArm: { enabled: false }, neighborExpansion: { enabled: false }, contextWeighting: { owners: { main: ["telegram:1"] } } },
    autoRecallMinScore: 0.9, reranker: { enabled: false }, semanticLens: { enabled: true, timeoutMs: 5_000 },
  }, { internals: { embeddings: { embed, embedQuery: embed, embedPassage: embed, embedBatch: async (texts) => texts.map(() => axis(1)), shutdown: async () => {} } } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const { recallContext } = internalsOf(engine);
  const sessionKey = "agent:main:telegram:direct:1";
  const hookCtx = { agentId: "main", workspaceDir, sessionKey };
  const memoryCtx = resolveMemoryRequestContext({ ...hookCtx, userId: "1", chatKind: "private", channel: "telegram", accountId: "default" });
  const mine = { agentId: "main", storedBy: "main", sessionKey };
  const target = row(2, "Bewässerung der Obstwiese am Hang läuft über den Brunnen", { ...mine, createdAt: T - 5 * DAY, vector: axis(0.9, 0.436) });
  await recallContext.pool.withWriteDb("main", async (db) => {
    await db.init();
    for (const entry of [row(1, "Bewässerung der Obstwiese im Sommer", { ...mine, vector: axis(1) }), target]) {
      await db.table.add([db.normalizeEntryForTable(entry)]);
    }
    await refreshAgentLens({ db, baseDbPath: recallContext.baseDbPath, requestContext: memoryCtx, logger });
    await db.table.add([db.normalizeEntryForTable({ ...target, text: "veraltet", status: "deleted" })]);
  });
  const assemble = createPromptContextAssembler(recallContext);
  const { blocks } = await assemble({ prompt: "Wie läuft die Bewässerung der Obstwiese?", messages: [] }, hookCtx,
    { memoryCtx, agentContext: { origin: "user", background: false }, signal: AbortSignal.timeout(60_000) });
  assert.match(JSON.stringify(blocks), /am Hang läuft über den Brunnen/);
});

it("memory_expand opens the active row next to a stale twin", async (t) => {
  const db = await storeOf(t, [row(1, "veraltet", { status: "deleted" }), row(1, "Der volle Wortlaut")]);
  const tool = createMemoryExpandTool({ cfg: {}, formatKnownValidityLabel: () => "", host: { logger }, pool: { withReadOnlyReadDbs: (_agent, read) => read([{ db, namespace: null }]) } },
    { memoryCtx: { agentId, workspaceAliases: { paths: [], aliases: [] } }, sessionKey: "", requestContextPolicy: () => null });
  assert.match((await tool.execute("test", { id: id(1) })).content[0].text, /Der volle Wortlaut/);
});

it("the supersession report compares the active row, not its stale twin", async (t) => {
  const base = makeTempDir("duplicate-ids-report-");
  const [older, newer] = [row(1, "Der Termin ist am Montag"), row(2, "Der Termin ist am Dienstag")];
  const store = openSupersessionStore(base, "main", { write: true });
  store.record("", older, newer, { relation: "ERSETZT", confidence: 0.95, reason: "neuer Stand" }, "test-model", T);
  store.close();
  const connection = await lancedb.connect(join(base, "main"));
  t.after(() => connection.close());
  (await connection.createTable("memories", [older, newer, { ...newer, text: "veraltet", status: "deleted" }])).close();
  const report = await buildSupersessionReport({ base, agent: "main" });
  assert.deepEqual([report.staleLinks, report.sample[0].newerText], [0, newer.text]);
});
