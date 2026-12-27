// Review round 57, recall: a row the origin rules withhold takes no place, suppresses no row and lends no text.
import { it } from "node:test";
import assert from "node:assert/strict";
import * as lancedb from "@lancedb/lancedb";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { createStubHost } from "../lib/host-services.js";
import { appendDreamEcho } from "../lib/dream-echo.js";
import { chatContextFromSessionKey, createOriginGate, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { searchKeywordRecentFallback, KEYWORD_FALLBACK_KEYWORD_LIMIT, KEYWORD_FALLBACK_RECENT_LIMIT } from "../lib/recall-keyword-fallback.js";
import { hydrateGraphResults } from "../lib/recall-pipeline.js";
import { supersessionScanReads } from "../lib/supersession-scan.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { findMemoryAcrossAccessPools } from "../lib/telegram-commands/memory-query.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const GROUP = "agent:a:telegram:group:-100";
const DIRECT = "agent:a:telegram:direct:1";
const DAY = 86_400_000;
const T = Date.now() - DAY;
const logger = { info() {}, warn() {}, debug() {} };
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const nr = (value) => Number(value.slice(-6));
const row = (n, text, extra = {}) => ({
  id: id(n), text, createdAt: T + n, scope: "agent-private", agentId: "a", storedBy: "a", category: "fact",
  origin: "dm", status: "active", sessionKey: DIRECT, sourceMessageRole: "user", _distance: 0.2, ...extra,
});
const own = (n, text, extra = {}) => row(n, text, { origin: "group", sessionKey: GROUP, ...extra });
const WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa".split(" ");
/** A text that shares no words with the same filler of another number. */
const filler = (n) => WORDS.map((word, i) => word + (n * 10 + i)).join(" ");

function tableOf(hits, stored = []) {
  return {
    vectorSearch: () => ({ where() { return this; }, limit(n) { this.n = n; return this; }, async toArray() { return hits.slice(0, this.n); } }),
    query: () => ({ where() { return this; }, select() { return this; }, limit() { return this; }, async toArray() { return stored; } }),
  };
}

/** Recall for the group; `verdicts` maps row numbers to LLM verdicts. */
async function recall(sources, { verdicts = {}, weighting = {}, queued = [], stored = [], ...extra } = {}) {
  const readDbs = (Array.isArray(sources[0]) ? sources : [sources])
    .map((hits, i) => ({ namespace: i ? "shared-workspace" : "private", sourceKind: i ? "workspace" : "private", db: { table: tableOf(hits, stored) } }));
  return runMergedNamespaceRecall(readDbs, {
    query: "Sommerfest Termin", agentId: "a", embeddings: { embedQuery: async () => [1, 0] },
    canonicalEnabled: false, associativeEnabled: false, dedupEnabled: true, adaptiveBudget: { enabled: false },
    scopeDisambiguation: { enabled: false }, topN: 5, logger,
    autoRecallPolicy: { sessionKey: "", qualityWeighting: { enabled: false }, mergeTurnParts: true },
    contextPolicy: {
      request: { ...chatContextFromSessionKey(GROUP), ownerDirect: false }, config: resolveContextWeightingConfig(weighting),
      sensitivityLookup: (key) => (verdicts[nr(key)] ? { sensitivity: verdicts[nr(key)], source: "llm" } : null),
      enqueueClassification: (entry) => queued.push(nr(entry.id)),
    },
    ...extra,
  });
}
const shown = ({ memories }) => memories.map(({ entry }) => nr(entry.id));

const FEST = "Das Sommerfest findet am 14. Juli um 18 Uhr im Garten von Jonas statt.";
const groupCopy = own(1, FEST, { _distance: 0.3 });
const directCopy = row(2, FEST.replace(".", " ") + " Wichtig.", { _distance: 0.2 });
const rank = { rerank: async (_query, docs, n) => docs.map((_, index) => ({ index, relevance_score: 0.9 - index / 1000 })).slice(0, n) };

const MODES = [
  ["default", {}], ["shadow width", { adaptiveWidth: { mode: "shadow" } }], ["adaptive width", { adaptiveWidth: { mode: "on" } }],
  ["tool call", { autoRecallPolicy: null }], ["reranker", { reranker: rank }], ["dedup off", { dedupEnabled: false }],
  ["keyword fallback", { keywordFallback: true, embeddings: { embedQuery: async () => { throw new Error("offline"); } } }],
];
for (const [name, extra] of MODES) {
  it(`N57-E-1 a withheld copy from a direct chat does not suppress the group's own row (${name})`, async () => {
    const hits = [directCopy, groupCopy];
    for (const verdicts of [{}, { 2: "confidential" }]) {
      const queued = [];
      const result = await recall(hits, { verdicts, queued, stored: hits, ...extra });
      assert.deepEqual(shown(result), [1]);
      assert.equal(result.contextCounts.filteredConfidential, 1);
      assert.deepEqual(queued, verdicts[2] ? [] : [2]);
    }
  });
}

it("N57-E-1 the own copy also wins across namespaces and embedding identities", async () => {
  assert.deepEqual(shown(await recall([[directCopy], [groupCopy]])), [1]);

  const identity = (model) => ({ provider: "p", model, dimensions: 2 });
  const embedder = (model) => ({ identity: identity(model), embedQuery: async () => [1, 0], embed: async () => [1, 0] });
  const { identityId } = await import("../lib/providers/embedding-identity.js");
  const providers = new Map(["x", "y"].map((model) => [identityId(identity(model)), embedder(model)]));
  const judged = { ...directCopy, sensitivity: "banal", sensitivitySource: "llm" };
  for (const reranker of [null, rank]) {
    const result = await runMergedNamespaceRecall([
      { namespace: "private", sourceKind: "private", db: { identity: identity("x"), table: tableOf([judged, groupCopy]) } },
      { namespace: "shared-workspace", sourceKind: "workspace", db: { identity: identity("y"), table: tableOf([]) } },
    ], {
      query: "Sommerfest", agentId: "a", embeddings: embedder("x"), identityProviders: providers, reranker, rerankCandidates: 20,
      canonicalEnabled: false, associativeEnabled: false, adaptiveBudget: { enabled: false }, scopeDisambiguation: { enabled: false }, topN: 5, logger,
      contextPolicy: { request: chatContextFromSessionKey(GROUP), config: resolveContextWeightingConfig({}) },
    });
    assert.deepEqual(shown(result), [1]);
  }
});

it("N57-E-1 a foreign copy beyond maxForeignPerBlock suppresses nothing", async () => {
  const hits = [{ ...directCopy, _distance: 0.05 }, { ...groupCopy, _distance: 3 }];
  const result = await recall(hits, { verdicts: { 2: "banal" }, weighting: { maxForeignPerBlock: 0 } });
  assert.deepEqual(shown(result), [1]);
  assert.equal(result.contextCounts.capped, 1);
  assert.equal(result.contextCounts.foreignPassed, 0);
});

it("N57-E-1 withheld rows use up neither search nor reranker places", async () => {
  const foreign = Array.from({ length: 60 }, (_, i) => row(100 + i, filler(i), { _distance: 0.2 + i / 1000 }));
  const mine = own(99, FEST, { _distance: 0.5 });
  assert.deepEqual(shown(await recall([...foreign, mine])), [99]);

  let documents = 0;
  const reranker = { rerank: async (...args) => { documents = args[1].length; return rank.rerank(...args); } };
  const queued = [];
  const reranked = await recall([...foreign.slice(0, 30), mine, own(98, filler(80), { _distance: 0.6 })], { reranker, rerankCandidates: 20, queued });
  assert.deepEqual(shown(reranked), [99, 98]);
  assert.equal(documents, 2);
  // As many verdicts are asked for as rows were ranked before.
  assert.equal(queued.length, 20);
});

it("N57-E-4 a joined turn holds no part that may not be shown in this chat", async () => {
  const soup = row(1, "Am Samstag koche ich Linsensuppe.", { sourceTurnId: "t" });
  const doctor = row(2, "Der Befund vom Arzt war auffällig.", { sourceTurnId: "t", _distance: 0.3 });
  for (const [verdicts, expected] of [
    [{ 1: "banal", 2: "confidential" }, soup], [{ 1: "banal" }, soup], [{ 1: "confidential", 2: "banal" }, doctor],
  ]) {
    const { memories } = await recall([soup, doctor], { verdicts });
    assert.deepEqual(memories.map(({ entry }) => entry.text), [expected.text]);
  }
  const { memories } = await recall([soup, doctor], { verdicts: { 1: "banal", 2: "personal" } });
  assert.equal(memories[0].entry.text, `${soup.text}\n\n${doctor.text}`);
});

it("N57-E-1 a withheld original does not replace its part", async () => {
  const whole = row(50, "Heute Suppe gekocht. Der Befund vom Arzt war auffällig.", { sourceTurnId: "z" });
  const part = row(51, "Heute Suppe gekocht.", { sourceTurnId: "z", chunkGroupId: "g" });
  const run = (verdicts) => runMergedNamespaceRecall([{ db: { table: tableOf([part], [whole]) } }], {
    query: "Suppe", agentId: "a", embeddings: { embedQuery: async () => [1, 0] }, canonicalEnabled: false, associativeEnabled: false,
    adaptiveBudget: { enabled: false }, topN: 5, logger,
    contextPolicy: {
      request: chatContextFromSessionKey(GROUP), config: resolveContextWeightingConfig({}),
      sensitivityLookup: (key) => ({ sensitivity: verdicts[nr(key)], source: "llm" }),
    },
  });
  assert.deepEqual(shown(await run({ 50: "confidential", 51: "banal" })), [51]);
  assert.deepEqual(shown(await run({ 50: "banal", 51: "banal" })), [50]);
});

it("N57-E-1 rows that are dead or belong to another agent are not queued for a verdict", async () => {
  const queued = [];
  await recall([row(1, filler(1), { status: "deleted" }), row(2, filler(2), { agentId: "b", storedBy: "b" }), row(3, filler(3))], { queued });
  assert.deepEqual(queued, [3]);
  assert.equal(createOriginGate(null), null);
});

it("N57-E-2 a neighbour merged with its turn is still found next to the hit", async () => {
  const chat = { sessionKey: DIRECT };
  const hit = row(100, "Kosten der Serverumstellung geschätzt.", { ...chat, createdAt: T, _distance: 0.1 });
  const parts = [[101, "Ja, genau so machen wir das."], [102, "Und bitte bis Freitag."]]
    .map(([n, text]) => row(n, text, { createdAt: T + n * 100, sourceTurnId: "reply", _distance: 0.9 }));
  const deep = Array.from({ length: 12 }, (_, i) => row(200 + i, filler(i), { createdAt: T - DAY * (i + 2), _distance: 0.25 + i / 100 }));
  const table = {
    ...tableOf([hit, ...deep, ...parts]),
    query: () => ({
      where(clause) { this.clause = clause; return this; }, limit() { return this; },
      async toArray() { return this.clause.includes("createdAt >=") ? [hit, ...parts] : []; },
    }),
  };
  for (const [mergeTurnParts, window] of [[true, 1], [true, 2], [false, 1]]) {
    const { memories } = await runMergedNamespaceRecall([{ db: { table } }], {
      query: "server", agentId: "a", embeddings: { embedQuery: async () => [1, 0] }, canonicalEnabled: false, associativeEnabled: false,
      adaptiveBudget: { enabled: false }, scopeDisambiguation: { enabled: false }, topN: 5, neighborExpansion: { enabled: true, window }, logger,
      autoRecallPolicy: { sessionKey: "", qualityWeighting: { enabled: false }, mergeTurnParts },
    });
    const near = memories.filter(({ source }) => source === "neighbor");
    assert.deepEqual(near.map(({ entry }) => entry.text), [mergeTurnParts ? parts.map(({ text }) => text).join("\n\n") : parts[0].text]);
    assert.equal(memories.length, 5);
  }
});

async function storedTable(t, rows) {
  const db = await lancedb.connect(makeTempDir("recall-n57-"));
  t.after(() => db.close());
  return db.createTable("memories", rows.map((entry) => ({ ...entry, vector: [0.1, 1] })));
}

it("N57-E-3 the fallback finds the newest and the best rows of a full window", async (t) => {
  const now = Date.now();
  const count = KEYWORD_FALLBACK_RECENT_LIMIT + 100;
  const rows = Array.from({ length: count }, (_, i) => ({
    id: id(i), status: "active", createdAt: Math.floor(now - 6 * DAY + i * (6 * DAY / count)),
    text: i === count - 2 ? "Rechnung und Zahnarzt" : `Rechnung ${i}`,
  }));
  const table = await storedTable(t, rows);
  const reads = [];
  const counted = {
    schema: () => table.schema(),
    query: () => {
      const query = table.query();
      const where = query.where.bind(query);
      query.where = (clause) => { reads.push(clause); return where(clause); };
      return query;
    },
  };
  const recent = await searchKeywordRecentFallback({ dbTable: counted, query: "Und du?", now });
  assert.equal(recent.rows[0].row.id, id(count - 1));
  assert.deepEqual(recent.errors, []);
  const keyword = await searchKeywordRecentFallback({ dbTable: table, query: "Rechnung Zahnarzt", now });
  assert.equal(keyword.rows[0].row.id, id(count - 2));

  // Nothing is read twice while the limit is not reached.
  reads.length = 0;
  await searchKeywordRecentFallback({ dbTable: counted, query: "Zahnarzt", now, recentDays: 1 });
  assert.equal(reads.length, 2);
});

it("N57-E-3 unusable rows take no place in the fallback, and a failing second read keeps the first", async (t) => {
  const now = Date.now();
  const count = KEYWORD_FALLBACK_KEYWORD_LIMIT * 2 + 20;
  const table = await storedTable(t, Array.from({ length: count }, (_, i) => ({
    id: id(i), status: "active", createdAt: now - 30 * DAY + i * 1000, text: "Rechnung",
  })));
  const usable = ({ id: key }) => nr(key) < 20;
  const found = await searchKeywordRecentFallback({ dbTable: table, query: "Rechnung", now, usable });
  const ids = new Set(found.rows.map(({ row: entry }) => nr(entry.id)));
  assert.ok(Array.from({ length: 20 }, (_, i) => i).every((n) => ids.has(n)));

  const broken = {
    schema: async () => ({ fields: ["id", "status", "createdAt", "text"].map((name) => ({ name })) }),
    query: () => {
      const query = table.query();
      const select = query.select.bind(query);
      query.select = (columns) => { if (columns.length === 3) throw new Error("read failed"); return select(columns); };
      return query;
    },
  };
  const partial = await searchKeywordRecentFallback({ dbTable: broken, query: "Rechnung", now });
  assert.equal(partial.rows.length, KEYWORD_FALLBACK_KEYWORD_LIMIT);
  assert.deepEqual(partial.errors, ["keyword: read failed"]);
});

it("N57-E-6 the anchor lookup counts rows, not shared anchors", () => {
  const store = openSupersessionStore(makeTempDir("recall-n57-anchors-"), "a", { write: true });
  const anchors = ["budget", "deadline", "supplier", "location"];
  for (let i = 1; i <= 4; i++) store.rememberRowAnchors("private", { id: id(i), createdAt: 1000 + i, sessionKey: DIRECT }, anchors);
  const hits = store.findAnchorRows("private", { anchors, beforeCreatedAt: 5000, limit: 4 });
  assert.deepEqual(hits.map((hit) => nr(hit.id)), [4, 3, 2, 1]);
  assert.equal(hits[0].session_key, DIRECT);
  store.close();
});

it("N57-E-5 dream echo and skill proposal reach only the owner's direct chat", async (t) => {
  const root = makeTempDir("recall-n57-echo-");
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir, { recursive: true });
  const hostConfig = { agents: { entries: { main: { workspace: workspaceDir } } } };
  const host = createStubHost({
    stateDir: join(root, "state"), config: () => hostConfig, workspaceDir: async () => workspaceDir, logger: { ...logger, error() {} },
    runtime: { config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir } },
  });
  const vector = Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0));
  const embed = async () => vector;
  const engine = createEngine(host, {
    baseDbPath: join(root, "lancedb-namespaced"), embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, temporalContext: { enabled: false },
    conversationReactivationRecall: { enabled: false }, skillMiner: { enabled: true }, dreamEcho: { enabled: true },
    recall: { contextWeighting: { owners: { main: ["telegram:1"] } } },
  }, { internals: { embeddings: { embed, embedQuery: embed, embedPassage: embed, embedBatch: async (texts) => texts.map(() => vector), shutdown: async () => {} } } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  const internals = internalsOf(engine);
  const ledger = join(internals.skillLedgerDirForAgent("main"), ".adaptive-learning");
  mkdirSync(ledger, { recursive: true });
  writeFileSync(join(ledger, "skill-proposals.jsonl"), `${JSON.stringify({
    id: id(1), agentId: "main", skillName: "s", skillTitle: "s", description: "Arztbrief ablegen", instructions: "i",
    status: "pending_review", evidence: { memoryIds: [] }, createdAt: new Date().toISOString(),
  })}\n`);
  assert.ok(appendDreamEcho(workspaceDir, {
    sentence: "Mir ging der Arztbrief durch den Kopf.", topics: [], createdAt: Date.now() - 1000, aclBindings: { scope: "agent-private", agentId: "main" },
  }));
  const assemble = createPromptContextAssembler(internals.recallContext);
  const ask = async (sessionKey, userId, chatKind) => {
    const hookCtx = { agentId: "main", workspaceDir, sessionKey };
    const memoryCtx = resolveMemoryRequestContext({ ...hookCtx, userId, chatKind, channel: "telegram", accountId: "default" });
    const { blocks } = await assemble({ prompt: "Was steht heute in der Planung an?", messages: [] }, hookCtx,
      { memoryCtx, agentContext: { origin: "user", background: false }, signal: AbortSignal.timeout(60_000) });
    const text = JSON.stringify(blocks);
    return [text.includes("dream-echo-context"), text.includes("skill-proposal-reminder")];
  };
  assert.deepEqual(await ask("agent:main:telegram:group:-100", "1", "group"), [false, false]);
  assert.deepEqual(await ask("agent:main:telegram:direct:2", "2", "private"), [false, false]);
  // Neither chat has used up the owner's echo of the day or reminder of the week.
  assert.deepEqual(await ask("agent:main:telegram:direct:1", "1", "private"), [true, true]);
});

const USER = `user:v1:${"a".repeat(64)}`;
const WORKSPACE = `workspace:v1:${"b".repeat(64)}`;
const STALE = [
  ["deleted", { status: "deleted", epistemicStatus: "invalidated" }], ["superseded", { status: "superseded" }], ["expired", { expiresAt: 1 }],
  ["another agent's", { agentId: "b", storedBy: "b" }], ["older", { createdAt: T - DAY }],
];
/** Rows with every column a twin can differ in. */
const stored = (n, text, extra = {}) => {
  const { _distance, ...rest } = row(n, text, extra);
  return { epistemicStatus: "", expiresAt: 0, workspaceId: "", workspaceKey: "", ownerUserId: "", ...rest };
};
const found = (table) => ({ init: async () => true, table });

it("N57-E-7 the lookup by id finds the active row next to a stale twin", async (t) => {
  const active = stored(1, "aktiv");
  const lookup = ({ privateRows, workspace = null, user = null }) => findMemoryAcrossAccessPools({
    privatePool: { withReadDbs: async (_agent, fn) => fn(privateRows.map((table, i) => ({ namespace: `private-${i}`, db: found(table) }))) },
    sharedPool: {
      withWorkspaceReadDb: async (_ctx, fn) => fn(workspace ? found(workspace) : { init: async () => false }),
      withUserReadDb: async (_ctx, fn) => fn(user ? found(user) : { init: async () => false }),
    },
    agent: "a", id: id(1), ctx: { agentId: "a", workspaceIdentity: WORKSPACE, userPrincipal: USER, workspaceAliases: { paths: [], aliases: [] } },
  });
  for (const [name, change] of STALE) {
    const twin = stored(1, "veraltet", change);
    for (const rows of [[active, twin], [twin, active], [twin, twin, active]]) {
      const hit = await lookup({ privateRows: [await storedTable(t, rows)] });
      assert.equal(hit?.card.text, "aktiv", `${name} twin, stored ${rows.indexOf(active) ? "first" : "last"}`);
      assert.equal(hit.sourceKind, "private");
    }
    if (name === "older") continue;
    const stale = await storedTable(t, [twin]);
    assert.equal(await lookup({ privateRows: [stale] }), null);
    // The same across the pools: another private table, the workspace, the user.
    assert.equal((await lookup({ privateRows: [stale, await storedTable(t, [active])] }))?.card.text, "aktiv", name);
    const mine = { workspace: { scope: "workspace", workspaceId: WORKSPACE, workspaceKey: WORKSPACE }, user: { scope: "user", ownerUserId: USER } };
    for (const [kind, owner] of Object.entries(mine)) {
      const shared = await storedTable(t, [stored(1, "veraltet", { ...owner, status: "deleted" }), stored(1, "geteilt", owner)]);
      const hit = await lookup({ privateRows: [stale], [kind]: shared });
      assert.deepEqual([hit?.card.text, hit?.sourceKind], ["geteilt", kind], name);
    }
  }
});

it("N57-E-7 twins of an id neither hide a graph neighbour nor push another one out", async (t) => {
  const active = stored(1, "aktiv");
  const ids = [1, 2, 3].map((n) => ({ entry: { id: id(n) }, score: 0.5, source: "graph" }));
  for (const [name, change] of STALE) {
    const twin = stored(1, "veraltet", change);
    for (const twins of [[active, twin, twin], [twin, twin, active]]) {
      const table = await storedTable(t, [...twins, stored(2, "zwei"), stored(3, "drei")]);
      const result = await hydrateGraphResults(table, ids, logger, { aclCtx: { agentId: "a" }, graphConfig: {} });
      assert.deepEqual(result.map(({ entry }) => entry.text), ["aktiv", "zwei", "drei"], name);
    }
  }
});

it("N57-E-7 deleted twins take no place among the anchor predecessors", async (t) => {
  const rows = [1, 2, 3, 4, 5].flatMap((n) => [stored(n, "alt", { status: "deleted" }), stored(n, `Zeile ${n}`)]);
  const { readRowsByIds } = supersessionScanReads(await storedTable(t, rows));
  const read = await readRowsByIds([1, 2, 3, 4, 5].map(id));
  assert.deepEqual(read.map((entry) => nr(entry.id)).sort(), [1, 2, 3, 4, 5]);
});
