// Review round 56, recall: which rows take the places of a recall, and which day a query means.
import { it } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { routeNeoLanes } from "../engine/recall/neo-prelude.js";
import plugin, { MemoryDB } from "../index.js";
import { selectReactivationMemories } from "../lib/conversation-reactivation-recall.js";
import { computeCutoff, createDbAdapter, memoryDay } from "../lib/db-adapter.js";
import { buildWhereClause } from "../lib/filter-parser.js";
import { createStubHost } from "../lib/host-services.js";
import { NEO_AUTO_RECALL_LANES } from "../lib/neo-arch.js";
import { chatContextFromSessionKey, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { applySemanticLensToRecall } from "../lib/semantic-lens-index.js";
import { applyAuthoritativeSupersession, applySupersession, resolveSupersessionConfig } from "../lib/supersession-recall.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { queryMemoryDbCandidates } from "../lib/telegram-commands/memory-query.js";
import { parseTemporal } from "../lib/temporal-parser.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";

const sessionKey = "agent:a:telegram:default:direct:1";
const logger = { info() {}, warn() {}, debug() {} };
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const T = Date.now() - 86_400_000;
const row = (n, text, dt = 0, extra = {}) => ({
  id: id(n), text, summary: text, createdAt: T + dt, scope: "agent-private", agentId: "a", storedBy: "a",
  category: "fact", origin: "dm", status: "active", sessionKey, sourceMessageRole: "user",
  sourceTurnId: "turn-" + n, _distance: 0.2, ...extra,
});
const PARTS = [
  "Der Server Frankfurt steht im Rechenzentrum und hat zwei Netzteile.",
  "Die Firewall vom Server Frankfurt wird jeden Montag neu geladen.",
  "Backups vom Server Frankfurt liegen verschlüsselt am zweiten Standort.",
];
const whole = (n, dt = 0) => row(n, PARTS.join(" "), dt, { sourceTurnId: "split" });
const part = (n, index, dt = 0) => row(n, PARTS[index], dt, { sourceTurnId: "split", chunkGroupId: "group-1" });

/** @returns {Promise<Array<{id: string, source: string}>>} */
async function recall(hits, chat, { window = 1, topN = 5, neighbors = {}, ...extra } = {}) {
  const table = {
    vectorSearch() { return { where() { return this; }, limit() { return this; }, async toArray() { return hits; } }; },
    query() {
      return {
        where(clause) { this.clause = clause; return this; },
        limit() { return this; },
        async toArray() { return this.clause.includes("createdAt >=") ? chat : []; },
      };
    },
  };
  const { memories } = await runMergedNamespaceRecall([{ db: { table } }], {
    query: "server", agentId: "a", embeddings: { embedQuery: async () => [1, 0] },
    canonicalEnabled: false, associativeEnabled: false, dedupEnabled: true, adaptiveBudget: { enabled: false },
    scopeDisambiguation: { enabled: false }, topN, neighborExpansion: { enabled: true, window, ...neighbors },
    autoRecallPolicy: { sessionKey: "", qualityWeighting: { enabled: false } }, logger, ...extra,
  });
  return memories.map(({ entry, source }) => ({ id: entry.id, source }));
}

const WORDS = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda omikron".split(" ");
const deepList = WORDS.map((word, i) => row(200 + i, `Thema ${word} ${WORDS[(i * 5 + 3) % 12]} Notiz ${i * 37}`, -86_400_000 * (i + 2), { _distance: 0.25 + i / 100 }));
const hit = row(100, "Kosten der Serverumstellung geschätzt.", 0, { _distance: 0.1 });
const reply = row(101, "Ja, genau so machen wir das.", 30_000, { _distance: 0.9 });
const score = (text) => (text.includes("Kosten") ? 0.9 : text.includes("genau so") ? 0.05 : 0.5);
const reranker = {
  rerank: async (_query, texts, n) => texts.map((text, index) => ({ index, score: score(text), relevance_score: score(text) }))
    .sort((a, b) => b.score - a.score).slice(0, n),
};

for (const [name, extra] of [["vector order", {}], ["reranker", { reranker }]]) {
  it(`N56-E-1 a neighbour far down the candidate list ranks like a freshly read one (${name})`, async () => {
    const fresh = await recall([hit, ...deepList], [hit, reply], extra);
    const listed = await recall([hit, ...deepList, reply], [hit, reply], extra);
    assert.deepEqual(fresh.slice(0, 2), [{ id: hit.id, source: "vector" }, { id: reply.id, source: "neighbor" }]);
    assert.deepEqual(listed, fresh);
  });
}

it("N56-E-1 a better hit keeps its place, and raised neighbours count against the limit", async () => {
  const strong = { ...reply, _distance: 0.11 };
  const kept = await recall([hit, strong, ...deepList], [hit, strong]);
  assert.deepEqual(kept.slice(0, 2), [{ id: hit.id, source: "vector" }, { id: reply.id, source: "vector" }]);

  const before = row(99, "Davor ging es um den Umzug im Sommer.", -30_000, { _distance: 0.95 });
  const limited = await recall([hit, ...deepList, before, reply], [before, hit, reply], { neighbors: { maxAddedRecords: 1 } });
  assert.equal(limited.filter(({ source }) => source === "neighbor").length, 1);
});

it("N56-E-1 a listed neighbour from another chat gets no way around the origin rule", async () => {
  const foreign = { ...reply, sessionKey: "agent:a:telegram:default:direct:2" };
  const contextPolicy = { request: { ...chatContextFromSessionKey(sessionKey), ownerDirect: true }, config: resolveContextWeightingConfig({ maxForeignPerBlock: 0 }) };
  const shown = await recall([hit, ...deepList, foreign], [hit, foreign], { contextPolicy });
  assert.ok(!shown.some((entry) => entry.id === reply.id));
});

it("N56-E-3 the message next to a hit is one neighbour, shown as its original", async () => {
  const split = [part(20, 0, -60_000), whole(50, -60_000), part(70, 1, -60_000), part(80, 2, -60_000)];
  const older = row(10, "Urlaub in Norwegen geplant.", -120_000);
  const chat = [hit, ...split, older];
  assert.deepEqual((await recall([hit], chat)).map((entry) => entry.id), [hit.id, id(50)]);
  assert.deepEqual((await recall([hit], chat, { window: 2 })).map((entry) => entry.id).sort(), [older.id, id(50), hit.id].sort());
});

const base = row(9, "Server Frankfurt Kosten im Monat");
const contract = row(7, "Server Frankfurt Vertrag verlängert, neuer Anbieter Hetzner");
const supplements = new Map([whole(5), part(1, 0), part(2, 1), part(3, 2), base, contract].map((entry) => [entry.id, entry]));
const orders = [[5, 1, 2, 3, 7], [1, 2, 3, 5, 7], [1, 7, 5, 2, 3]].map((order) => order.map(id));

for (const order of orders) {
  const label = order.map((value) => Number(value.slice(-2))).join(",");
  it(`N56-E-2 the lens shows an original once, without its parts (${label})`, async () => {
    const { lensMemories } = await applySemanticLensToRecall([{ entry: base, score: 0.8 }], {
      semanticLens: { maxLensMemories: 3, timeoutMs: 5000 }, requestContext: null,
      getMemoryById: async (key) => supplements.get(key),
      index: {
        version: 1, memoryToCommunity: Object.fromEntries([...supplements.keys()].map((key) => [key, "c1"])),
        communities: { c1: { id: "c1", bridgeMemoryIds: [], representativeMemoryIds: order, fadedCandidateMemoryIds: [] } },
      },
    });
    assert.deepEqual(lensMemories.map(({ entry }) => entry.id).sort(), [id(5), id(7)]);
  });

  it(`N56-E-2 the reactivation shows an original once, without its parts (${label})`, async () => {
    const { memories } = await selectReactivationMemories({
      prompt: "Wie geht es mit dem Server Frankfurt weiter?", baseRecallIds: new Set([base.id]), graphEdges: [],
      semanticLens: { index: { communities: [{ id: "c1", representativeMemoryIds: order }], memories: [], entries: {} } },
      cfg: { maxReactivationMemories: 3 }, requestContext: { agentId: "a", workspaceAliases: { paths: [], aliases: [] } }, getMemoryById: async (key) => supplements.get(key), now: Date.now(),
    });
    assert.deepEqual(memories.map((memory) => memory.id).sort(), [id(5), id(7)]);
  });
}

it("N56-E-4 an unjudged Neo entry is queued although judged ones hold the places", () => {
  const group = "agent:a:telegram:group:-100";
  const item = (n, text, confidence) => ({
    id: "mem_" + String(n).padStart(20, "0"), category: "project_fact", statement: "Projekt Terrasse Holz Lieferung " + text,
    status: "active", confidence, salience: confidence, agentId: "a", workspaceKey: "w", scope: "agent-private",
    createdAt: new Date(Date.now() - n * 6e6).toISOString(), sensitivity: "banal", sensitivitySource: "rules",
    origin: { role: "user", trustLevel: "user_asserted", sessionKey: "agent:a:telegram:group:-200" },
    visibility: { scope: "agent-private", agentId: "a", workspaceIdentity: "w" },
  });
  const confidential = [
    "Rechnung Zahnarzt offen seit März", "Adresse der Ferienwohnung in Husum", "Passwort für Router im Keller",
    "Scheidung von Familie Petersen", "Diagnose Blutdruck beim Hausarzt", "Kredit Sparkasse Laufzeit zehn Jahre",
    "Kontonummer des Händlers im blauen Ordner", "Streit mit Nachbar Meier wegen Zufahrt",
  ].map((text, i) => item(i + 10, text, 0.9));
  const open = [item(1, "kommt Dienstag gegen Mittag per Lastwagen an", 0.6), item(2, "liegt beim Zoll in Rotterdam fest", 0.55), item(3, "wurde von Schreiner Olsen ausgemessen", 0.5), item(4, "braucht noch vier Säcke Beton", 0.45)];
  const queued = [];
  const policy = {
    request: chatContextFromSessionKey(group), config: resolveContextWeightingConfig({}),
    sensitivityLookup: (key) => (confidential.some((entry) => entry.id === key) ? { sensitivity: "confidential", source: "llm" } : null),
    enqueueClassification: (entry) => queued.push(entry.id),
  };
  const { lanes } = routeNeoLanes([...confidential, ...open], "Projekt Terrasse Holz Lieferung",
    { requesterAgentId: "a", requesterWorkspaceKey: "w", lanes: NEO_AUTO_RECALL_LANES, maxPerLane: 2, strictLanes: true }, policy);
  assert.equal(Object.values(lanes).flat().length, 0);
  assert.equal(queued.length, 2, "one call per lane place");
  assert.ok(queued.every((key) => open.some((entry) => entry.id === key)));
});

function supersessionFixture(fill) {
  const baseDir = makeTempDir("n56-supersession-");
  const store = openSupersessionStore(baseDir, "a", { write: true });
  try { fill((older, newer) => store.record("", older, newer, { relation: "ERSETZT", confidence: 0.95 }, "model", Date.now())); }
  finally { store.close(); }
  return baseDir;
}

for (const batched of [true, false]) {
  it(`N56-E-5 of many earlier states the latest judged ones are read, the hint stays (${batched ? "batched" : "single"} reads)`, async () => {
    const current = row(500, "Der Tarif kostet heute 20 Euro.", 1e7);
    const earlier = Array.from({ length: 20 }, (_, i) => row(501 + i, `Der Tarif kostete ${i} Euro.`, i * 1000));
    const rows = new Map([current, ...earlier].map((entry) => [entry.id, entry]));
    const baseDir = supersessionFixture((record) => earlier.forEach((entry) => record(entry, current)));
    const read = new Set();
    const get = async (key) => { read.add(key); return rows.get(key) ?? null; };
    const getMany = async (keys) => { keys.forEach((key) => read.add(key)); return new Map(keys.filter((key) => rows.has(key)).map((key) => [key, rows.get(key)])); };
    const result = await applySupersession([{ entry: current, score: 0.5, namespace: "" }], {
      baseDir, agentId: "a", namespace: "", memoryCtx: { agentId: "a" }, sessionKey, logger,
      query: "Was galt vorher, wie war der Stand früher?",
      config: { ...resolveSupersessionConfig({ mode: "on", predecessors: "always" }), timeoutMs: 5000 },
      withReader: (fn) => (batched ? fn(get, getMany) : fn(get)),
    });
    assert.ok(result.inserted > 0);
    const readEarlier = earlier.filter((entry) => read.has(entry.id)).map((entry) => entry.id);
    assert.ok(readEarlier.length <= 16, `${readEarlier.length} earlier rows read`);
    assert.ok(!readEarlier.includes(earlier[0].id), "the oldest judgement is left out");
  });
}

it("N56-E-6 links to rows outside the output do not use up the limit of memory_expand", async () => {
  const shown = Array.from({ length: 9 }, (_, i) => row(600 + i, `Zeile ${i}`, i * 1000));
  const [older, newer] = [row(620, "Termin am Montag", 1e7), row(621, "Termin am Dienstag", 2e7)];
  const baseDir = supersessionFixture((record) => {
    shown.forEach((entry, i) => { for (let k = 0; k < 5; k++) record(entry, row(700 + i * 10 + k, `versteckt ${i} ${k}`, 1e6 + i * 100 + k)); });
    record(older, newer);
  });
  const result = await applyAuthoritativeSupersession([...shown, older, newer].map((entry) => ({ entry, namespace: "" })), {
    visibleOnly: true, rawConfig: { mode: "on", timeoutMs: 5000 }, pool: { authoritativeRouteDescriptor: () => ({ namespace: "" }) },
    baseDir, agentId: "a", memoryCtx: { agentId: "a" }, sessionKey, logger,
  });
  assert.equal(result.find(({ entry }) => entry.id === older.id).replacement?.id, newer.id);
});

const at = Date.parse;
const iso = ({ from, to }) => [new Date(from).toISOString(), new Date(to).toISOString()];
// 26 hours apart: the calendar day differs at every instant.
const SYSTEM = "Etc/GMT+12";
const CONFIGURED = "Pacific/Kiritimati";
const configuredDay = (ms) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: CONFIGURED });
function useSystemZone(t) {
  const previous = process.env.TZ;
  process.env.TZ = SYSTEM;
  t.after(() => { if (previous === undefined) delete process.env.TZ; else process.env.TZ = previous; });
}

it("N56-E-7 named ranges, date filters and shown days use the configured zone", async (t) => {
  useSystemZone(t);
  const now = at("2026-12-22T23:30:00Z"); // Berlin: 23.12., 00:30
  assert.deepEqual(iso(computeCutoff("today", now, "Europe/Berlin")), ["2026-12-22T23:00:00.000Z", "2026-12-22T23:30:00.000Z"]);
  assert.deepEqual(iso(computeCutoff("yesterday", now, "Europe/Berlin")), ["2026-12-21T23:00:00.000Z", "2026-12-22T22:59:59.999Z"]);
  assert.deepEqual(iso(computeCutoff("month:mai", now, "Europe/Berlin")), ["2026-04-30T22:00:00.000Z", "2026-05-31T21:59:59.999Z"]);
  assert.equal(memoryDay(now, "Europe/Berlin"), "2026-12-23");
  assert.equal(memoryDay(Number.NaN, "Europe/Berlin"), "");
  assert.equal(buildWhereClause({ from: "2026-10-25", to: "2026-10-25" }, { localDates: true, timeZone: "Europe/Berlin" }),
    `createdAt >= ${at("2026-10-24T22:00:00Z")} AND createdAt < ${at("2026-10-25T23:00:00Z")}`);

  const clauses = [];
  const table = {
    query() { return { where(clause) { clauses.push(clause); return this; }, select() { return this; }, async toArray() { return [row(1, "Notiz", 0, { createdAt: at("2026-12-22T22:30:00Z") })]; } }; },
    vectorSearch() { return { where(clause) { clauses.push(clause); return this; }, limit() { return this; }, async toArray() { return []; } }; },
  };
  const db = { init: async () => true, table };
  const embeddings = { embedQuery: async () => [1] };
  const options = { now, timeZone: "Europe/Berlin" };
  await queryMemoryDbCandidates(db, { mode: "time", range: "yesterday" }, embeddings, { agentId: "a" }, options);
  assert.match(clauses[0], new RegExp(`createdAt >= ${at("2026-12-21T23:00:00Z")} AND createdAt <= ${at("2026-12-22T22:59:59.999Z")}`));
  await queryMemoryDbCandidates(db, { mode: "topic", topic: "x", filters: { from: "2026-12-22" } }, embeddings, { agentId: "a" }, options);
  assert.match(clauses.at(-1), new RegExp(`createdAt >= ${at("2026-12-21T23:00:00Z")}`));

  const card = await createDbAdapter({ timeZone: CONFIGURED, getTable: async () => ({ query: () => ({ where() { return this; }, limit() { return this; }, toArray: async () => [row(1, "Notiz", 0, { createdAt: now })] }) }) }).getCard("a", id(1));
  assert.equal(card.date, "2026-12-23");
});

it("N56-E-7 the engine hands the zone to its store adapter", async (t) => {
  useSystemZone(t);
  const stateDir = makeTempDir("n56-zone-");
  const engine = createEngine(createStubHost({ stateDir, logger: { warn() {}, debug() {}, info() {} } }), {
    baseDbPath: join(stateDir, "db"), timezone: CONFIGURED, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: false, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    dreaming: { enabled: false }, skillMiner: { enabled: false }, merging: { enabled: false },
  }, { internals: { embeddings: hashEmbedder() } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  const createdAt = Date.now() - 60_000;
  const entry = { ...row(1, "Notiz zum Umzug"), createdAt, storedBy: "a", vector: await hashEmbedder().embed("Notiz zum Umzug") };
  delete entry._distance;
  await internals.pool.withWriteDb("a", (db) => db.store(entry));
  assert.equal((await internals.memoryDbAdapter.getCard("a", entry.id)).date, configuredDay(createdAt));
});

it("N56-E-7 the /memory command and memory_forget show the day in the configured zone", async (t) => {
  useSystemZone(t);
  const root = makeTempDir("n56-command-");
  const previousHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = join(root, "home");
  const commands = [];
  const services = [];
  const hooks = [];
  const vector = Array(384).fill(0.1);
  const embed = async () => vector;
  const api = {
    pluginConfig: {
      baseDbPath: join(root, "db"), timezone: CONFIGURED, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
      autoCapture: false, autoRecall: false, neo: { enabled: false }, obsidianBridge: { enabled: false },
      featureCronSetup: { auto: false }, gc: { enabled: false }, emotion: { t3: { enabled: false } }, merging: { enabled: false },
    },
    config: {}, logger: { debug() {}, error() {}, info() {}, warn() {} },
    runtime: { agent: { async resolveAgentWorkspaceDir() { return root; }, session: { async getSessionEntry() { return null; } } } },
    resolvePath: (value) => value, registerCommand: (command) => commands.push(command),
    registerTool(factory) { this.toolFactory = factory; }, registerService: (service) => services.push(service),
    on: (name, handler) => { if (name === "gateway_stop") hooks.push(handler); },
  };
  const routing = {
    parseAgentSessionKey(value) { const match = /^agent:([^:]+):(.+)$/.exec(value); return match ? { agentId: match[1], rest: match[2] } : null; },
    parseThreadSessionSuffix: (value) => ({ baseSessionKey: value, threadId: "" }),
    normalizeOptionalAccountId: (value) => value || undefined, normalizeMessageChannel: (value) => value || undefined, isIncognitoSessionKey: () => false,
  };
  plugin.register(api, { importRouting: async () => routing, engineInternals: { embeddings: { embed, embedQuery: embed, embedPassage: embed, embedRaw: embed, embedBatch: async (texts) => texts.map(() => vector), shutdown: async () => {} } } });
  t.after(async () => {
    await Promise.all(hooks.map((handler) => handler({}, {})));
    await Promise.all(services.map((service) => service?.stop?.()));
    if (previousHome === undefined) delete process.env.OPENCLAW_HOME; else process.env.OPENCLAW_HOME = previousHome;
  });
  const createdAt = Date.now() - 60_000;
  const db = new MemoryDB(join(root, "db", "a"), 384);
  for (const text of ["Notiz zum Umzug nach Husum", "Notiz zum Garten hinter dem Haus"]) {
    await db.store({ id: randomUUID(), text, summary: text, vector, category: "fact", createdAt, storedBy: "a", agentId: "a", scope: "agent-private", status: "active", origin: "dm", sessionKey });
  }
  await db.shutdown();
  const day = configuredDay(createdAt);
  const answer = await commands.find((command) => command.name === "memory").handler({
    args: "this week", agentId: "a", senderId: "1", channel: "telegram", accountId: "default", sessionKey,
    from: "telegram:1", to: "telegram:1", config: {}, getCurrentConversationBinding: () => null,
  });
  assert.match(answer.text, new RegExp(day), answer.text);
  const forget = api.toolFactory({ agentId: "a", workspaceDir: root, sessionKey, requesterSenderId: "1", messageChannel: "telegram", agentAccountId: "default", nativeChannelId: "1" })
    .find((tool) => tool.name === "memory_forget");
  const listing = (await forget.execute("call", { query: "Notiz" })).content[0].text;
  assert.match(listing, new RegExp(`\\(${day}, fact`), listing);
});

it("N56-E-7 the prompt names today's date in the configured zone", async () => {
  const scenario = structuredClone(SCENARIOS.find(({ name }) => name === "recall-basic"));
  scenario.config = { ...scenario.config, timezone: CONFIGURED, temporalContext: { enabled: true }, recall: { ...scenario.config?.recall, chronologicalGrouping: true } };
  const prompt = await runScenario(scenario); // frozen at 2026-01-15T12:00Z
  assert.match(prompt, /Reference date: 2026-01-16 \(Fri\)/);
  assert.match(prompt, /Current local time: 2026-01-16 02:00/);
});

it("N56-E-8 a month without a year is the latest one that has begun", () => {
  const now = at("2027-01-01T10:00:00Z");
  assert.deepEqual(iso(parseTemporal("im Dezember", now, "Europe/Berlin")), ["2026-11-30T23:00:00.000Z", "2026-12-31T23:00:00.000Z"]);
  assert.deepEqual(iso(parseTemporal("im Januar", now, "Europe/Berlin")), ["2026-12-31T23:00:00.000Z", "2027-01-01T10:00:00.000Z"]);
  assert.deepEqual(iso(computeCutoff("month:dezember", now, "Europe/Berlin")), ["2026-11-30T23:00:00.000Z", "2026-12-31T22:59:59.999Z"]);
  // New Year's Eve in Berlin is already January in UTC+14.
  assert.equal(new Date(parseTemporal("im Dezember", at("2026-12-31T12:00:00Z"), CONFIGURED).from).toISOString(), "2026-11-30T10:00:00.000Z");
});
