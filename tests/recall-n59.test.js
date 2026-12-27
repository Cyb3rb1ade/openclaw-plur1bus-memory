// Review round 59, N59-E: the original of a chunk is shown in its newer version,
// and the conversation reactivation reads the faded candidates of the lens index.
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { readNeoPrelude } from "../engine/recall/neo-prelude.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { runConversationReactivationRecall } from "../lib/conversation-reactivation-recall.js";
import { createStubHost } from "../lib/host-services.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { buildContextPolicy, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { expandChunkPartsToWholes, projectRecallEntry } from "../lib/recall-pipeline.js";
import { buildSemanticLensIndex, saveAgentLens } from "../lib/semantic-lens-writer.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const DAY = 86_400_000;
const now = Date.now();
const id = (n) => "00000000-0000-4000-8000-" + String(n).padStart(12, "0");
const quiet = { info() {}, warn() {}, debug() {}, error() {} };
const DM = "agent:main:telegram:direct:1", GROUP = "agent:main:telegram:group:-100";
const row = (n, text, extra = {}) => ({
  id: id(n), text, summary: text, category: "fact", importance: 0.5, createdAt: now - 10 * DAY - n * 1000, scope: "agent-private",
  agentId: "main", storedBy: "main", origin: "dm", status: "active", sourceMessageRole: "user", sessionKey: DM,
  sensitivity: "banal", sensitivitySource: "llm", ...extra,
});

test("a chunk gives its place to the newer version of its original", async (t) => {
  const part = row(1, "Der Termin ist am Montag um neun.", { chunkGroupId: "group-1", sourceTurnId: "turn-1", vector: [1, 0] });
  const older = row(2, "Der Termin ist am Montag um neun. Bitte die Akte mitbringen.", { summary: "alt", sourceTurnId: "turn-1", vector: [1, 0], lastDynamicsAt: now - DAY });
  const newer = { ...older, summary: "neu", lastDynamicsAt: now };
  for (const rows of [[older, newer], [newer, older]]) {
    const db = new MemoryDB(join(makeTempDir("chunk-n59-"), "main"), 2, quiet);
    t.after(() => db.shutdown());
    await db.init();
    await db.table.add([part, ...rows].map((entry) => db.normalizeEntryForTable(entry)));
    const found = await expandChunkPartsToWholes([{ entry: projectRecallEntry(part), score: 0.8 }], db.table);
    assert.deepEqual(found.map(({ entry }) => [entry.id, entry.summary]), [[id(2), "neu"]]);
  }
});

/** A community per list. Its first three memories are the representatives, the next ones its faded candidates. */
async function lensOf(rows, communities) {
  const baseDbPath = makeTempDir("crr-n59-");
  const requestContext = resolveMemoryRequestContext({ agentId: "main", workspaceDir: baseDbPath });
  await saveLens(baseDbPath, requestContext, rows, communities);
  return { baseDbPath, requestContext };
}
async function saveLens(baseDbPath, requestContext, rows, communities) {
  const entries = Object.fromEntries(communities.flatMap((members) => members.map((n) => [id(n), { similar: members.map(id) }])));
  const first = new Set(communities.flatMap((members) => members.slice(0, 3).map(id)));
  const records = rows.map((entry) => ({ ...entry, importance: first.has(entry.id) ? 0.9 : 0.1 }));
  const index = buildSemanticLensIndex({ linkIndex: { entries }, records });
  assert.deepEqual(Object.values(index.communities).map((c) => c.fadedCandidateMemoryIds.toSorted()), communities.map(([, , , ...faded]) => faded.map(id)));
  await saveAgentLens({ baseDbPath, requestContext, entries: {}, index });
}

let sessions = 0;
async function reactivate(lens, rows, { prompt, cfg, read, ...options } = {}) {
  const reads = [];
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  const { additions } = await runConversationReactivationRecall({
    prompt, messageText: prompt, baseRecallIds: new Set(), graphEdges: [], cfg: { enabled: true, ...cfg },
    agentId: "main", sessionKey: `n59-${sessions++}`, now, logger: quiet, ...lens,
    getMemoryById: async (key) => byId.get(key),
    getFadedMemoriesByIds: async (ids) => {
      reads.push(ids);
      return read ? read(ids) : new Map(ids.filter((key) => byId.has(key)).map((key) => [key, byId.get(key)]));
    },
    ...options,
  });
  return { found: additions.map((memory) => [Number(memory.id.slice(-12)), memory.source, memory.faded]), reads };
}

const GARDEN = "Projekt Gartenhaus: Fundament betonieren und Holzbalken bestellen";
const garden = [row(1, "Rezept für Brot"), row(2, "Rezept für Kuchen"), row(3, "Rezept für Suppe"), row(4, GARDEN)];

test("the reactivation finds a faded memory although the index holds ids only", async () => {
  const lens = await lensOf(garden, [[1, 2, 3, 4]]);
  const prompt = "Ich denke an Fundament und Holzbalken";
  const { found, reads } = await reactivate(lens, garden, { prompt });
  assert.deepEqual(found, [[4, "faded-memory", true]]);
  assert.deepEqual(reads, [[id(4)]]);
  assert.deepEqual((await reactivate(lens, garden, { prompt: "Was gibt es heute zu essen?" })).found, []);
  // Nothing to look for: no query.
  assert.deepEqual((await reactivate(lens, garden, { prompt, cfg: { maxFadedReactivationMemories: 0 } })).reads, []);
  assert.deepEqual((await reactivate(lens, garden, { prompt, baseRecallIds: new Set([id(4)]) })).reads, []);
});

test("after a continuation signal open projects come back within their own limit", async () => {
  const rows = [row(1, "a1"), row(2, "a2"), row(3, "a3"), row(4, `${GARDEN} eins`, { category: "project" }), row(5, `${GARDEN} zwei`, { category: "task" }), row(6, `${GARDEN} drei`)];
  const lens = await lensOf(rows, [[1, 2, 3, 4, 5, 6]]);
  const prompt = "Machen wir weiter mit Gartenhaus, Fundament und Holzbalken";
  const found = async (cfg) => (await reactivate(lens, rows, { prompt, cfg })).found.map(([n, source, faded]) => [n, source, faded]).sort();
  assert.deepEqual(await found(), [[4, "open-project", false], [5, "open-project", false], [6, "faded-memory", true]]);
  assert.deepEqual((await found({ maxOpenThreads: 1 })).map(([, source]) => source).sort(), ["faded-memory", "open-project"]);
  assert.deepEqual((await found({ maxOpenThreads: 0 })).map(([, source]) => source), ["faded-memory"]);
  assert.deepEqual((await found({ maxOpenThreads: 0, maxFadedReactivationMemories: 0 })), []);
  assert.equal((await found({ maxReactivationMemories: 1 })).length, 1);
});

test("the read of the faded candidates is one bounded query, fitting communities first", async () => {
  const groups = Array.from({ length: 30 }, (_, i) => [1, 2, 3, 4, 5].map((n) => 10 * (i + 1) + n));
  const rows = groups.flat().map((n) => row(n, `Eintrag ${n}`, n === 294 ? { category: "project" } : {}));
  const lens = await lensOf(rows, groups);
  const { reads } = await reactivate(lens, rows, { prompt: "Machen wir weiter mit Gartenhaus Fundament", baseRecallIds: new Set([id(301)]) });
  assert.equal(reads.length, 1);
  assert.equal(reads[0].length, 12);
  assert.deepEqual(reads[0].slice(0, 2).toSorted(), [id(304), id(305)]);
  assert.equal(Math.floor(Number(reads[0][2].slice(-12)) / 10), 29);
});

test("a faded read that fails or does not end keeps what was selected before", async () => {
  const rows = [row(1, "Der Zaun am Gartenhaus braucht Farbe"), ...garden.slice(1)];
  const lens = await lensOf(rows, [[1, 2, 3, 4]]);
  const prompt = "Gartenhaus, Zaun, Fundament, Holzbalken";
  assert.deepEqual((await reactivate(lens, rows, { prompt })).found, [[1, "semantic-lens-community", false], [4, "faded-memory", true]]);
  const kept = [[1, "semantic-lens-community", false]];
  assert.deepEqual((await reactivate(lens, rows, { prompt, read: async () => { throw new Error("read failed"); } })).found, kept);
  // The clock stands still, only the timer of the read runs: the deadline never passes by accident.
  const clock = Date.now;
  Date.now = () => now;
  try {
    assert.deepEqual((await reactivate(lens, rows, { prompt, deadlineAt: now + 60, read: () => new Promise(() => {}) })).found, kept);
    const late = await reactivate(lens, rows, { prompt, deadlineAt: now + 10 });
    assert.deepEqual([late.found, late.reads], [kept, []]);
  } finally { Date.now = clock; }
});

const axis = (k) => Array.from({ length: 384 }, (_, i) => Number(i === k));
function startEngine(t, config, vectorOf, llm) {
  const root = makeTempDir("recall-n59-engine-");
  const workspaceDir = join(root, "workspace"), baseDbPath = join(root, "db");
  mkdirSync(workspaceDir, { recursive: true });
  const hostConfig = { agents: { entries: { main: { workspace: workspaceDir } } } };
  const embed = async (text) => vectorOf(text);
  const engine = createEngine(createStubHost({
    stateDir: join(root, "state"), config: () => hostConfig, workspaceDir: async () => workspaceDir, logger: quiet,
    runtime: { config: { current: () => hostConfig }, agent: { resolveAgentWorkspaceDir: () => workspaceDir }, llm },
  }), {
    baseDbPath, embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: true, neo: { enabled: false }, gc: { enabled: false }, obsidianBridge: { enabled: false },
    merging: { enabled: false }, dreaming: { enabled: false }, temporalContext: { enabled: false }, reranker: { enabled: false },
    semanticLens: { enabled: false }, ...config,
  }, { internals: { embeddings: { embed, embedQuery: embed, embedPassage: embed, embedBatch: async (list) => list.map(vectorOf), shutdown: async () => {} } } });
  t.after(() => engine.close({ budgetMs: 5_000 }));
  return { engine, workspaceDir, baseDbPath };
}

test("the automatic recall brings a faded memory back and keeps the origin rules", async (t) => {
  const { engine, workspaceDir, baseDbPath } = startEngine(t, {
    conversationReactivationRecall: { timeoutMs: 2_000 },
    recall: { scopeArm: { enabled: false }, neighborExpansion: { enabled: false }, contextWeighting: { owners: { main: ["telegram:1"] } } },
  }, () => axis(0));
  const { recallContext } = internalsOf(engine);
  // Only this memory resembles the question for the vector search.
  const hit = row(9, "Der Zaun ist gestrichen");
  const far = axis(1).map((value) => value * 30);
  const rows = [
    ...garden.slice(0, 3),
    // Oldest first: the deleted one is never shown, the confidential one in its own chat only.
    row(4, GARDEN), row(5, `${GARDEN}, geheim`, { sensitivity: "confidential" }), row(6, `${GARDEN}, gelöscht`, { status: "deleted" }),
  ];
  await recallContext.pool.withWriteDb("main", async (db) => {
    await db.init();
    await db.table.add([hit, ...rows].map((entry) => db.normalizeEntryForTable({ ...entry, vector: entry === hit ? axis(0) : far })));
  });
  const assemble = createPromptContextAssembler(recallContext);
  const ask = async (sessionKey) => {
    const [, , , kind, chatId] = sessionKey.split(":");
    const memoryCtx = resolveMemoryRequestContext({
      agentId: "main", workspaceDir, sessionKey, userId: "1", channel: "telegram", accountId: "default",
      chatKind: kind === "direct" ? "private" : "group", chatId,
    });
    await saveLens(baseDbPath, memoryCtx, rows, [[1, 2, 3, 4, 5, 6]]);
    const { blocks } = await assemble({ prompt: "Denk an Fundament und Holzbalken", messages: [] }, { agentId: "main", workspaceDir, sessionKey },
      { memoryCtx, agentContext: { origin: "user", background: false }, signal: AbortSignal.timeout(60_000) });
    const text = blocks.map((block) => block.text).join("\n");
    return [...text.matchAll(/source="reactivation" id="[0-9-]*(\d)" faded="true"/g)].map((match) => Number(match[1]));
  };
  assert.deepEqual(await ask(DM), [5]);
  assert.deepEqual(await ask(GROUP), [4]);
});

for (const includeExplicitStores of [true, false]) {
  test(`the supersession scan judges memory_store entries ${includeExplicitStores ? "with" : "only with"} includeExplicitStores`, async (t) => {
    const judged = [];
    const { engine, workspaceDir, baseDbPath } = startEngine(t, {
      recall: { supersession: { mode: "shadow", includeExplicitStores } },
    }, (text) => (/8080/u.test(text) ? axis(0).with(1, 0.6) : axis(0)), {
      async complete(params) {
        if (params.purpose === "supersession-judgment") judged.push(JSON.parse(params.messages.at(-1).content));
        return { text: '{"relation":"ERSETZT","confidence":0.95,"reason":"neuer Stand"}', provider: "stub", model: "stub", usage: {} };
      },
    });
    const { recallContext, getToolFactory } = internalsOf(engine);
    const store = getToolFactory()({ agentId: "main", workspaceDir, sessionKey: DM, requesterSenderId: "1" }).find((tool) => tool.name === "memory_store");
    for (const text of ["Der Testserver hört auf Port 3000", "Der Testserver hört jetzt auf Port 8080"]) {
      assert.equal((await store.execute("call", { text })).details?.action, "stored");
    }
    await recallContext.pool.withWriteDb("main", async (db) => {
      await db.table.update({ where: "text LIKE '%3000'", values: { createdAt: now - 3 * DAY } });
      await db.table.update({ where: "text LIKE '%8080'", values: { createdAt: now - DAY } });
    });
    const sidecar = openSupersessionStore(baseDbPath, "main", { write: true });
    sidecar.checkpoint("", { createdAt: now - 2 * DAY, id: id(0) });
    sidecar.close();
    const run = await engine.jobs.run("supersession-scan", "main", { trigger: "harness" });
    assert.equal(run.outcome, "completed", JSON.stringify(run));
    assert.deepEqual(judged, includeExplicitStores
      ? [{ A: { text: "Der Testserver hört auf Port 3000" }, B: { text: "Der Testserver hört jetzt auf Port 8080" } }] : []);
  });
}

for (const dimension of [1024, 256, 384]) {
  test(`a table with ${dimension} dimensions gets its vector index`, async (t) => {
    const warnings = [];
    const db = new MemoryDB(join(makeTempDir("recall-n59-index-"), "main"), dimension, { ...quiet, warn: (line) => warnings.push(line) });
    t.after(() => db.shutdown());
    await db.init();
    const vector = (n) => Array.from({ length: dimension }, (_, i) => Math.sin((n + 1) * (i + 1)) / Math.sqrt(dimension / 2));
    await db.table.add(Array.from({ length: 300 }, (_, n) => db.normalizeEntryForTable({ ...row(n, `Eintrag ${n}`), vector: vector(n) })));
    await db._maybeReindex();
    assert.deepEqual(warnings, []);
    assert.ok((await db.table.listIndices()).some((index) => index.columns.includes("vector")));
    // The index is approximate and built at random: neither the rank of an entry nor every single one is certain.
    let found = 0;
    for (const n of [7, 57, 107, 157, 207]) if ((await db.search(vector(n), 100)).some(({ entry }) => entry.id === id(n))) found += 1;
    assert.ok(found >= 3, `${found} of 5`);
  });
}

test("the global Neo search finds an entry of this chat behind many of another chat", async (t) => {
  const { engine } = startEngine(t, { neo: { enabled: true } }, () => axis(0));
  const { runNeoGlobalSearch } = internalsOf(engine).recallContext;
  const store = createNeoStore(makeTempDir("neo-n59-"), "ws");
  const entry = (name, statement, sessionKey, sensitivity) => ({
    id: name, workspaceKey: "ws", agentId: "main", statement, normalizedStatement: statement, sourceTurnIds: ["turn"], category: "project_fact", status: "active",
    embeddingStatus: "pending", impact: "low", visibility: { scope: "agent_private" }, createdAt: new Date(now - DAY).toISOString(),
    origin: { kind: "chat", role: "user", sessionKey }, sensitivity, sensitivitySource: "llm",
  });
  const own = entry("own", "Der Zaun bekommt im Frühjahr neue Pfosten", GROUP, "banal");
  const foreign = Array.from({ length: 40 }, (_, n) => entry(`dm-${n}`, `Vertrauliche Notiz ${n}`, DM, "confidential"));
  // The newest 500 lines are read anyway. They push the others out of that window.
  const recent = Array.from({ length: 500 }, (_, n) => entry(`new-${n}`, `Protokoll ${n}`, DM, "confidential"));
  const items = [own, ...foreign, ...recent];
  store.appendCandidates(items);
  store.appendEmbeddingQueue(items);
  const near = axis(0).map((value, i) => value + axis(1)[i] / 2);
  await store.drainEmbeddingQueue({
    impact: "low", maxItems: 1_000, dimensions: 384,
    embedder: (_text, { id: name }) => (name === "own" ? near : name.startsWith("dm-") ? axis(0) : axis(2)),
  });
  const read = async (sessionKey) => {
    const { neoLanes, neoGlobalIds } = await readNeoPrelude({
      neoStore: store, requester: { requesterAgentId: "main", requesterWorkspaceKey: "ws" }, prompt: "Was ist mit dem Zaun geplant?",
      embeddings: { embed: async () => axis(0) }, embedTimeoutMs: 60_000, timeoutSymbol: Symbol("timeout"),
      runNeoGlobalSearch, logger: quiet, prelude: {},
      contextPolicy: buildContextPolicy({ contextWeightingCfg: resolveContextWeightingConfig({}), sessionKey, agentId: "main" }),
    });
    return [Object.values(neoLanes).flat().map(({ item }) => item.id), neoGlobalIds.size];
  };
  assert.deepEqual(await read(GROUP), [["own"], 31]);
  assert.equal((await read(DM))[1], 30);
});
