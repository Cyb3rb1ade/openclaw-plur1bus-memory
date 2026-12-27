import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { readNeoPrelude, routeNeoLanes } from "../engine/recall/neo-prelude.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { applyContextWeighting, chatContextFromSessionKey, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { createAutoRecallPolicy, expandSessionNeighbors, projectRecallEntry, runRecallPipeline } from "../lib/recall-pipeline.js";
import { finishLexicalArm, normalizeLexicalArmConfig } from "../lib/recall-lexical-arm.js";
import { NEO_AUTO_RECALL_LANES } from "../lib/neo-arch.js";
import { mergeTurnParts } from "../lib/recall-turn-merge.js";
import { applySemanticLensToRecall } from "../lib/semantic-lens-index.js";
import { formatReactivationContext, runConversationReactivationRecall, selectReactivationMemories } from "../lib/conversation-reactivation-recall.js";
import { activitySessionKey, getLastActivity, recordActivity } from "../lib/session-time.js";
import { formatTemporalContinuityContext } from "../lib/temporal-context.js";
import { parseMemoryTimestamp } from "../lib/temporal-provenance.js";
import { parseTemporal } from "../lib/temporal-parser.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";

const sessionKey = "agent:a:telegram:default:direct:1";
const otherChat = "agent:a:telegram:default:direct:2";
const request = chatContextFromSessionKey(sessionKey);
const contextPolicy = { request, config: resolveContextWeightingConfig({ maxForeignPerBlock: 0 }) };
const logger = { info() {}, warn() {}, debug() {} };
const row = (n, extra = {}) => ({
  id: "00000000-0000-4000-8000-" + String(n).padStart(12, "0"),
  text: "dashboard architecture evidence " + n, createdAt: Date.now() - 10_000,
  scope: "agent-private", agentId: "a", storedBy: "a", category: "fact", origin: "dm",
  status: "active", sessionKey, _distance: 0.1 + n / 100, ...extra,
});
function table(rows) {
  function query() {
    return {
      where() { return this; },
      limit(count) { this.count = count; return this; },
      async toArray() { return rows.slice(0, this.count); },
    };
  }
  return { vectorSearch: query, query };
}
const params = {
  query: "dashboard architecture", agentId: "a", embeddings: { embedQuery: async () => [1, 0] },
  topN: 3, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false,
  adaptiveBudget: { enabled: false }, scopeDisambiguation: { enabled: false }, logger,
};

it("filters session echoes before choosing neighbors and weights additional evidence", async () => {
  const anchor = row(1, { createdAt: 100_000 });
  const result = await expandSessionNeighbors([{ entry: anchor, score: 0.9 }], table([
    row(2, { createdAt: 99_900 }), row(3, { createdAt: 100_100 }),
  ]), {
    config: { enabled: true }, aclCtx: { agentId: "a" },
    recallPolicy: createAutoRecallPolicy({ sessionKey, sessionContextSince: 100_050, qualityWeighting: { enabled: true } }),
  });
  assert.deepEqual(result.results.map(r => r.entry.id), [anchor.id, row(2).id]);
  assert.ok(Number.isFinite(result.results[1].weightedScore));
});

function multiIdentity(extra, fail = false) {
  const identity = { provider: "fake", revision: "r1", dimension: 2, normalization: "l2", prefixScheme: "query/passage", instruction: "", dtype: "float32" };
  const providers = new Map();
  const sources = ["x", "y"].map((model, i) => {
    const id = { ...identity, model };
    providers.set(identityId(id), { embedQuery: async () => {
      if (fail) throw new Error("unavailable");
      return [1, 0];
    } });
    return { namespace: model, db: { identity: id, table: table([row(1 + i), row(3 + i)]) } };
  });
  return runMergedNamespaceRecall(sources, { ...params, identityProviders: providers, ...extra });
}

it("uses the keyword path only when all identity vectors are unavailable and fallback is enabled", async () => {
  const absent = await multiIdentity({ keywordFallback: false }, true);
  assert.deepEqual(absent.memories, []);
  const result = await multiIdentity({ keywordFallback: true }, true);
  assert.equal(result.fallback.kind, "keyword-recent");
  assert.equal(result.degraded.reason, "embedding-unavailable");
  assert.ok(result.memories.length > 0);
});

it("limits the merged provider call and preserves its new first place through tool context weighting", async () => {
  const calls = [];
  const result = await multiIdentity({
    contextPolicy, topN: 1, rerankCandidates: 2,
    reranker: { async rerank(query, docs, count) {
      calls.push({ docs, count });
      return [{ index: 1, relevance_score: 0.98 }, { index: 0, relevance_score: 0.2 }];
    } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].docs.length, 2);
  assert.equal(calls[0].count, 2);
  assert.ok(calls[0].docs[1].includes(result.memories[0].entry.text));
  assert.equal(result.memories[0].rerankScore, 0.98);
});

it("retains the adaptive tail in a known chat while making a single width decision", async () => {
  const calls = [];
  const result = await runMergedNamespaceRecall([{ db: { table: table(Array.from({ length: 10 }, (_, i) => row(i))) } }], {
    ...params, contextPolicy, candidateTopK: 3, rerankCandidates: 3,
    adaptiveWidth: { mode: "on", maxExpandedMemories: 10, minQualifyingTailCount: 3 },
    reranker: { async rerank(query, docs) {
      calls.push(docs.length);
      return docs.map((_, index) => ({ index, relevance_score: 0.95 }));
    } },
  });
  assert.deepEqual(calls, [3, 7]);
  assert.equal(result.adaptiveWidth.widened, true);
  assert.equal(result.memories.length, 10);
});

it("does not admit out-of-quota foreign replacements when adaptive dedup removes duplicates", async () => {
  const rows = Array.from({ length: 5 }, (_, i) => row(i, { text: "identical entry" }));
  rows.push(row(9, { sessionKey: otherChat, sensitivity: "banal", sensitivitySource: "llm", text: "separate topic" }));
  const result = await runMergedNamespaceRecall([{ db: { table: table(rows) } }], {
    ...params, contextPolicy, dedupEnabled: true, adaptiveWidth: { mode: "on", maxExpandedMemories: 5 },
  });
  assert.equal(result.memories.length, 1);
  assert.equal(result.memories[0].entry.sessionKey, sessionKey);
  assert.equal(result.contextCounts.capped, 1);
});

it("honors the configured same-chat multiplier", () => {
  const config = resolveContextWeightingConfig({ weights: { sameChat: 0.25 } });
  const weighted = applyContextWeighting([{ entry: row(1), score: 0.8 }], { request, config });
  assert.equal(weighted.results[0].weightedScore, 0.2);
});

it("uses creation time for soft matches and treats validUntil as exclusive", async () => {
  const query = "im Mai 2025";
  const { from } = parseTemporal(query);
  const rows = [row(1, { createdAt: from + 1000 }), row(2, { createdAt: from - 1000, validUntil: from })];
  const search = temporalSoftBoost => runRecallPipeline({ ...params, query, dbTable: table(rows), temporalSoftBoost });
  const scores = async boost => new Map((await search(boost)).memories.map(r => [r.entry.id, r.score]));
  const before = await scores(0);
  const after = await scores(0.06);
  assert.ok(Math.abs((after.get(rows[0].id) - before.get(rows[0].id)) - 0.06) < 1e-8);
  assert.equal(after.get(rows[1].id), before.get(rows[1].id));
});

it("preserves the full vector list for expired and empty lexical additions", async () => {
  const config = normalizeLexicalArmConfig({ mode: "on", timeoutMs: 2000 });
  const vectorResults = [{ entry: row(1) }, { entry: row(2) }];
  const hits = [{ entry: row(1), row: { vector: [1, 0] } }];
  for (const late of [false, true]) {
    const task = { startedAt: Date.now() - (late ? 3000 : 0), promise: Promise.resolve({ hits, raw: 1 }) };
    const out = await finishLexicalArm(task, { config, vectorResults, queryVector: [1, 0], limit: 1 });
    assert.equal(out.diagnostics.timedOut, late);
    assert.equal(out.results, vectorResults);
  }
});

it("checks the Neo deadline again after synchronous global search", async t => {
  const now = 1_800_000_000_000;
  t.mock.timers.enable({ apis: ["Date"], now });
  const prelude = {};
  const out = await readNeoPrelude({
    neoStore: { readCandidates: () => [] }, requester: {}, prompt: params.query,
    embeddings: params.embeddings, embedTimeoutMs: 500, timeoutSymbol: Symbol(), logger, prelude,
    deadlineAt: now + 200, runNeoGlobalSearch() { t.mock.timers.tick(250); return new Set(); },
  });
  assert.equal(prelude.budgetExceeded, true);
  assert.equal(out.routeOptions, null);
});

it("keeps the warning and balances its surrounding memory block under a tiny cap", () => {
  const text = formatRelevantMemoriesContext([{ id: "op", category: "fact", display: "Gateway deploy cron systemd service" }], { maxTotalChars: 50 });
  assert.match(text, /<\/operational-memory-warning>/);
  assert.match(text, /<\/relevant-memories>\s*$/);
});

it("partitions continuity by session while preserving the general activity stamp", async () => {
  const dir = makeTempDir("activity-");
  const keyFor = chatId => activitySessionKey({}, {}, { channel: "signal", accountId: "a", chatId });
  assert.notEqual(keyFor("alice"), keyFor("bob"));
  await recordActivity("a", "ws", dir, { sessionKey });
  assert.ok(await getLastActivity("a", "ws", dir));
  assert.ok(await getLastActivity("a", "ws", dir, { sessionKey }));
  assert.equal(await getLastActivity("a", "ws", dir, { sessionKey: otherChat }), null);
  const context = await formatTemporalContinuityContext("a", "ws", dir, { sessionKey: otherChat, enabled: true });
  assert.match(context, /Previous user-visible turn: none/);
});

it("checks Lens echo and origin constraints before consuming the last slot", async () => {
  const base = row(1), echo = row(2), foreign = row(3, { sessionKey: otherChat }), eligible = row(4);
  const out = await applySemanticLensToRecall([{ entry: base }], {
    semanticLens: { maxLensMemories: 1 }, contextRequest: request, contextWeighting: contextPolicy.config,
    index: { memoryToCommunity: { [base.id]: "c" }, communities: { c: {
      id: "c", representativeMemoryIds: [echo.id, foreign.id, eligible.id],
    } } },
    memoryById: new Map([echo, foreign, eligible].map(item => [item.id, item])),
    exclusionReason: entry => entry.id === echo.id ? "session-echo" : null,
  });
  assert.deepEqual(out.lensMemories.map(hit => hit.entry.id), [eligible.id]);
});

it("deduplicates Lens hits, applies CRR quotas and renders historical validity and int64 timestamps", async () => {
  const start = BigInt(Date.UTC(2025, 0, 1));
  assert.equal(parseMemoryTimestamp(start), Number(start));
  assert.equal(parseMemoryTimestamp(0n), undefined);
  const memories = [row(1), row(2, { sessionKey: otherChat }),
    row(3, { validFrom: start, validUntil: start + 86400000n, createdAt: start })];
  const requestContext = { agentId: "a", workspaceAliases: { paths: [], aliases: [] } };
  const out = await selectReactivationMemories({
    requestContext,
    prompt: "dashboard architecture", cfg: { enabled: true }, contextRequest: request,
    contextWeighting: contextPolicy.config, additionalRecallIds: [memories[0].id],
    semanticLens: { communities: [{ id: "c", representativeMemoryIds: memories.map(m => m.id) }], memories },
  });
  assert.deepEqual(out.memories.map(m => m.id), [memories[2].id]);
  const text = formatReactivationContext(out.memories, { requestContext });
  assert.match(text, /valid-from="2025-01-01T/);
  assert.match(text, /valid-until="2025-01-02T/);
  assert.doesNotMatch(text, /age="unknown"/);
});

it("does not activate the CRR cooldown for a discarded attempt", async () => {
  const workspaceDir = makeTempDir("crr-expired-");
  mkdirSync(join(workspaceDir, ".plur1bus"));
  writeFileSync(join(workspaceDir, ".plur1bus", "semantic-lens-index.json"), JSON.stringify({
    communities: [{ id: "c", representativeMemoryIds: ["sample"] }],
    memories: [{ id: "sample", category: "project", display: "dashboard architecture plan" }],
  }));
  const args = { prompt: "continue dashboard architecture", messageText: "continue dashboard architecture",
    agentId: "crr-expired", sessionKey, cfg: { enabled: true }, workspaceDir, now: Date.now() };
  const expired = await runConversationReactivationRecall({ ...args, deadlineAt: args.now - 1 });
  assert.equal(expired.context, "");
  assert.match((await runConversationReactivationRecall(args)).context, /memory-reactivation/);
});

it("N54-C-2 Neo lane places go to entries that may be shown in this chat", async () => {
  const group = "agent:a:telegram:group:-100";
  const direct = "agent:a:telegram:direct:1";
  const item = (n, statement, session, extra = {}) => ({
    id: "mem_" + String(n).padStart(20, "0"), category: "project_fact", statement, status: "active", confidence: 0.7, salience: 0.5,
    agentId: "a", workspaceKey: "w", createdAt: new Date(Date.UTC(2026, 0, 10 - n)).toISOString(), scope: "agent-private",
    origin: { role: "user", trustLevel: "user_asserted", sessionKey: session }, sensitivity: "personal", sensitivitySource: "rules",
    visibility: { scope: "agent-private", agentId: "a", workspaceIdentity: "w" }, ...extra,
  });
  const own = item(3, "Terrasse: in der Gruppe wurde Lärche als Holz gewählt, Aufbau am Wochenende mit drei Helfern", group);
  const texts = ["Projekt Terrasse Lieferung Holz kommt Dienstag aus privatem Chat", "Projekt Terrasse Holz Kosten privat besprochen Lieferung"];
  const queued = [];
  const policy = {
    request: chatContextFromSessionKey(group), config: resolveContextWeightingConfig({}), enqueueClassification: entry => queued.push(entry.id),
  };
  const read = (items, contextPolicy) => readNeoPrelude({
    neoStore: { readCandidates: () => items }, requester: { requesterAgentId: "a", requesterWorkspaceKey: "w" },
    prompt: "Projekt Terrasse Holz Lieferung", embeddings: { embedQuery: async () => [1, 0] }, embedTimeoutMs: 1000,
    timeoutSymbol: Symbol(), logger, prelude: {}, runNeoGlobalSearch: () => null, contextPolicy,
  });
  const ids = out => Object.values(out.neoLanes).flat().map(entry => entry.item.id);

  const held = texts.map((text, i) => item(i + 1, text, direct));
  const out = await read([...held, own], policy);
  assert.deepEqual(ids(out), [own.id]);
  assert.equal(out.contextCounts.filteredConfidential, 2);
  assert.deepEqual(queued.sort(), held.map(entry => entry.id));
  // Without a chat policy (warm run) nothing changes.
  assert.deepEqual(ids(await read([...held, own], null)).sort(), held.map(entry => entry.id));

  // Allowed foreign entries rank with their weight, applied exactly once.
  const allowed = texts.map((text, i) => item(i + 1, text, direct, { sensitivitySource: "llm" }));
  const mixed = Object.values((await read([...allowed, own], policy)).neoLanes).flat();
  const plain = Object.values((await read([...allowed, own], null)).neoLanes).flat();
  assert.equal(mixed[0].item.id, own.id);
  const foreign = mixed.find(entry => entry.item.id !== own.id);
  assert.ok(Math.abs(foreign.score - plain.find(entry => entry.item.id === foreign.item.id).score * 0.35) < 1e-9);
});

it("N54-C-4 merged parts of a turn are not offered as neighbours", async () => {
  const at = Date.now() - 86_400_000;
  const part = (n, dt) => ({ ...row(n), createdAt: at + dt, text: "entry " + n, sessionKey });
  const rows = [part(1, 0), part(2, 10), part(3, 20), part(4, -60_000), part(5, 60_000)];
  const table = { query: () => ({ where() { return this; }, limit() { return this; }, toArray: async () => rows }) };
  const merged = { entry: { ...rows[0], mergedTurnPartIds: rows.slice(0, 3).map(entry => entry.id) }, score: 0.9 };
  const out = await expandSessionNeighbors([merged], table, { config: { enabled: true, window: 1 }, aclCtx: { agentId: "a" }, logger });
  assert.deepEqual(out.results.slice(1).map(hit => hit.entry.id).sort(), [rows[3].id, rows[4].id]);
});

it("N55-D-2 the lens does not repeat text a base memory already contains", async () => {
  const text = n => ["Server Frankfurt Rechenzentrum zwei Netzteile", "Firewall Server Frankfurt Montag geladen", "Backups Server Frankfurt verschlüsselt"][n - 1];
  const turn = n => ({ ...row(n), text: text(n), createdAt: 1_700_000_000_000 + n, sourceTurnId: "t1", sourceMessageRole: "user" });
  const other = { ...row(7), text: "Server Frankfurt Vertrag verlängert", sourceTurnId: "t9" };
  const lens = (base, rows) => applySemanticLensToRecall(base, {
    semanticLens: { maxLensMemories: 1 }, getMemoryById: async id => rows.find(entry => entry.id === id),
    index: {
      version: 1, memoryToCommunity: Object.fromEntries([...base.map(hit => hit.entry), ...rows].map(entry => [entry.id, "c1"])),
      communities: { c1: { id: "c1", bridgeMemoryIds: rows.map(entry => entry.id) } },
    },
  });
  const [merged] = mergeTurnParts([1, 2, 3].map(n => ({ entry: turn(n), score: 0.9 }))).results;
  assert.deepEqual((await lens([merged], [turn(2), turn(3), other])).lensMemories.map(hit => hit.entry.id), [other.id]);

  // A stored original stands for its parts. A database row lacks the defaults of a projected one.
  const whole = projectRecallEntry({ ...turn(1), text: [1, 2, 3].map(text).join(". ") });
  const part = { ...turn(2), createdAt: BigInt(turn(1).createdAt), chunkGroupId: "g1", expiresAt: 0n, validFrom: null };
  assert.deepEqual((await lens([{ entry: whole, score: 0.9 }], [part, other])).lensMemories.map(hit => hit.entry.id), [other.id]);
});

it("N55-D-4 a foreign text never replaces an own one, even in a place that was foreign first", () => {
  const direct = "agent:a:telegram:direct:1";
  const group = "agent:a:telegram:group:-100";
  const item = (n, day, session, extra) => ({
    id: "mem_" + String(n).padStart(20, "0"), category: "project_fact", agentId: "a", workspaceKey: "w", scope: "agent-private",
    statement: "Projekt Terrasse Holz Lieferung kommt laut Händler mit dem Lastwagen am " + day, createdAt: new Date(Date.UTC(2026, 0, n)).toISOString(),
    origin: { role: "user", trustLevel: "user_asserted", sessionKey: session }, sensitivity: "banal", sensitivitySource: "rules",
    visibility: { scope: "agent-private", agentId: "a", workspaceIdentity: "w" }, status: "active", confidence: 0.6, salience: 0.6, ...extra,
  });
  const items = [
    item(1, "Montag", group, { status: "promoted", salience: 1 }),
    item(2, "Dienstag", direct),
    item(3, "Freitag", group, { stale: true, salience: 0.3 }),
    item(4, "", group, { statement: "Terrasse: Helfer sind Max, Ina und Tom", stale: true, salience: 0.3 }),
  ];
  const route = maxForeignPerBlock => Object.values(routeNeoLanes(items, "Projekt Terrasse Holz Lieferung", {
    requesterAgentId: "a", requesterWorkspaceKey: "w", lanes: NEO_AUTO_RECALL_LANES, maxPerLane: 2, strictLanes: true,
  }, { request: { ...chatContextFromSessionKey(direct), ownerDirect: true }, config: resolveContextWeightingConfig({ maxForeignPerBlock }) }).lanes)
    .flat().map(entry => entry.item.id);
  assert.deepEqual(route(5), [items[1].id, items[3].id]);
  assert.deepEqual(route(1), [items[1].id, items[3].id], "the place taken over by the own text does not count as foreign");
});

it("N55-D-6 stored parts of a shown original are not offered as neighbours", async () => {
  const at = Date.now() - 86_400_000;
  const texts = ["Der Server steht in Frankfurt.", "Die Firewall wird montags geladen.", "Backups liegen am zweiten Standort."];
  const entry = (n, dt, extra) => ({ ...row(n), createdAt: at + dt, sourceTurnId: "t1", sourceMessageRole: "user", ...extra });
  const whole = entry(5, 0, { text: texts.join(" ") });
  const parts = texts.map((text, i) => entry([2, 4, 8][i], 0, { text, chunkGroupId: "g1" }));
  const before = entry(1, -60_000, { sourceTurnId: "t0", text: "Urlaub in Norwegen" });
  const after = entry(9, 60_000, { sourceTurnId: "t2", text: "Neue Kaffeemaschine" });
  const rows = [whole, ...parts, before, after];
  const dbTable = { query: () => ({ where() { return this; }, limit() { return this; }, toArray: async () => rows }) };
  for (const window of [1, 2]) {
    const out = await expandSessionNeighbors([{ entry: projectRecallEntry(whole), score: 0.9 }], dbTable, { config: { enabled: true, window }, aclCtx: { agentId: "a" }, logger });
    assert.deepEqual(out.results.slice(1).map(hit => hit.entry.id).sort(), [before.id, after.id]);
  }
});
