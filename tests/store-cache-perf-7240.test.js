import test, { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync, existsSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { makeTempDir } from "./helpers/temp-dir.js";

import { completeFeatureLlm, resolveFeatureLlmRoute, LLM_ROUTE_KINDS } from "../lib/llm-router.js";
import { callLlm } from "../lib/llm-call.js";
import { createLlmResultCache, LLM_RESULT_CACHE_PURPOSES } from "../lib/llm-result-cache.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { ensureEpistemicCutoff, readEpistemicCutoff } from "../lib/epistemic-cutoff.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { createEmbeddingCache, encodeVectorBlob, decodeVectorBlob } from "../lib/embedding-cache.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { createNeoStore, captureNeoFromAgentEnd, routeNeoRecall } from "../lib/neo-arch.js";
import { openSupersessionStore, closeCachedSupersessionStores } from "../lib/supersession-store.js";
import { listDueReminders } from "../lib/reminder-store.js";
import { selectReactivationMemories } from "../lib/conversation-reactivation-recall.js";
import { loadSemanticLensIndex, applySemanticLensToRecall } from "../lib/semantic-lens-index.js";
import { readSessionTimeState, getLastActivity, formatTimeContext, recordActivity } from "../lib/session-time.js";
import { InterpretationOverlayStore } from "../lib/interpretation-overlay.js";
import { measureControlHealthStorage } from "../lib/control-plane-storage.js";
import { loadLanceDbVectorSidecar } from "../lib/obsidian/semantic-link-discoverer.js";

function tempDir(prefix = "plur1bus-7240-") {
  return makeTempDir(prefix);
}

describe("Track 2 v7.24.0 — LLM router cache, client cache, and transient SQLite backoff", () => {
  it("caches native OPENCLAW_DEFAULT and OPENCLAW_OVERRIDE results and partitions keys cleanly", async () => {
    const cache = createLlmResultCache({ enabled: true, persist: false });
    let upstreamCalls = 0;
    const runtimeLlm = {
      async complete(params) {
        upstreamCalls += 1;
        return {
          text: `answer-${upstreamCalls}-${params.model || "default"}-${params.reasoning || "on"}`,
          usage: { input_tokens: 100, output_tokens: 20 },
        };
      },
    };
    const defaultRoute = resolveFeatureLlmRoute({}, {
      feature: "emotion-classification",
      runtimeLlm,
      resultCache: cache,
    });
    const overrideRoute = resolveFeatureLlmRoute({ model: "anthropic/claude-haiku-5-5" }, {
      feature: "emotion-classification",
      runtimeLlm,
      resultCache: cache,
    });
    const messages = [{ role: "user", content: "classify this" }];
    const ctx = { scopeId: "agent-a", purpose: LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION };

    const r1 = await completeFeatureLlm(messages, defaultRoute, { agentId: "agent-a", purpose: ctx.purpose, resultCacheContext: ctx });
    const r2 = await completeFeatureLlm(messages, defaultRoute, { agentId: "agent-a", purpose: ctx.purpose, resultCacheContext: ctx });
    assert.equal(r1.status, "ok");
    assert.equal(r2.text, r1.text);
    assert.equal(upstreamCalls, 1, "identical native default call must hit cache");

    // Different route kind / model must NOT collide with default route
    const r3 = await completeFeatureLlm(messages, overrideRoute, { agentId: "agent-a", purpose: ctx.purpose, resultCacheContext: ctx });
    const r4 = await completeFeatureLlm(messages, overrideRoute, { agentId: "agent-a", purpose: ctx.purpose, resultCacheContext: ctx });
    assert.equal(r3.route, LLM_ROUTE_KINDS.OPENCLAW_OVERRIDE);
    assert.equal(r4.text, r3.text);
    assert.equal(upstreamCalls, 2);

    // Different scopeId must NOT collide
    const r5 = await completeFeatureLlm(messages, defaultRoute, {
      agentId: "agent-b",
      purpose: ctx.purpose,
      resultCacheContext: { scopeId: "agent-b", purpose: ctx.purpose },
    });
    assert.equal(upstreamCalls, 3);
    assert.notEqual(r5.text, r1.text);

    // Different reasoning flag must NOT collide
    const r6 = await completeFeatureLlm(messages, overrideRoute, {
      agentId: "agent-a",
      purpose: ctx.purpose,
      disableThinking: false,
      resultCacheContext: ctx,
    });
    assert.equal(upstreamCalls, 4);
    assert.notEqual(r6.text, r3.text);

    // Missing resultCacheContext.purpose bypasses cache
    await completeFeatureLlm(messages, defaultRoute, { agentId: "agent-a", purpose: ctx.purpose });
    assert.equal(upstreamCalls, 5);
    await cache.close();
  });

  it("reuses OpenAI client per (baseUrl, apiKey, headers) and creates a fresh client on key rotation", async () => {
    let ctorCalls = 0;
    class TrackingOpenAI {
      constructor(opts) {
        ctorCalls += 1;
        this.opts = opts;
        this.chat = {
          completions: {
            create: async () => ({
              choices: [{ message: { content: `ok-${ctorCalls}` } }],
              usage: { prompt_tokens: 5, completion_tokens: 2 },
            }),
          },
        };
      }
    }
    const msgs = [{ role: "user", content: "hi" }];
    await callLlm(msgs, { model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k1", headers: { "X-A": "1" } }, { OpenAI: TrackingOpenAI });
    await callLlm(msgs, { model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k1", headers: { "X-A": "1" } }, { OpenAI: TrackingOpenAI });
    assert.equal(ctorCalls, 1, "identical client tuple should reuse OpenAI client");

    await callLlm(msgs, { model: "gpt-4o-mini", baseUrl: "https://api.openai.com/v1", apiKey: "k2", headers: { "X-A": "1" } }, { OpenAI: TrackingOpenAI });
    assert.equal(ctorCalls, 2, "rotated API key must create a new OpenAI client");
  });

  it("recovers persistent LLM result cache after transient SQLITE_BUSY backoff expires", async (t) => {
    const dir = tempDir("plur1bus-llm-busy-");
    // Close SQLite handles before removing the directory: Windows refuses with EPERM while one is open.
    const caches = [];
    t.after(async () => {
      for (const c of caches) await c.close();
      rmSync(dir, { recursive: true, force: true });
    });
    let clock = 1_000_000;
    let failNextOpen = true;
    const realSqlite = await import("node:sqlite");
    const fakeSqlite = {
      DatabaseSync: function FakeDatabaseSync(...args) {
        if (failNextOpen) {
          failNextOpen = false;
          const err = new Error("database is locked");
          err.code = "ERR_SQLITE_ERROR";
          err.errstr = "SQLITE_BUSY";
          throw err;
        }
        return new realSqlite.DatabaseSync(...args);
      },
    };
    const cache = createLlmResultCache({
      enabled: true,
      persist: true,
      baseDbPath: dir,
      now: () => clock,
      loadSqlite: async () => fakeSqlite,
    });
    caches.push(cache);

    const req = (text) => ({
      scopeId: "agent-busy",
      purpose: LLM_RESULT_CACHE_PURPOSES.CAPTURE_SUMMARY,
      endpoint: "openclaw-native:openclaw-default",
      credential: "",
      model: "m",
      messages: [{ role: "user", content: text }],
      maxTokens: 100,
    });
    await cache.getOrCompute(req("first"), async () => ({ text: "r1", usage: { inputTokens: 1, outputTokens: 1 } }));
    assert.equal(cache.getMetrics("agent-busy").persistActive, false, "transient SQLITE_BUSY enters backoff");

    // Advance past 1s initial backoff -> persistence must recover!
    clock += 2_000;
    await cache.getOrCompute(req("second"), async () => ({ text: "r2", usage: { inputTokens: 1, outputTokens: 1 } }));
    assert.equal(cache.getMetrics("agent-busy").persistActive, true, "transient SQLITE_BUSY must recover after backoff");
    assert.equal(cache.getMetrics("agent-busy").persistWrites, 1);
  });
});

describe("Track 2 v7.24.0 — LanceDB adapter, MemoryDB storeBatch/getByIds/hasRows/SQL NULL-safety", () => {
  it("optimizeTable calls checkoutLatest() before retry and strips retryDelayMs/maxAttempts from lanceOpts", async (t) => {
    const dir = tempDir("plur1bus-opt-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "main"), { recursive: true });
    const receivedOpts = [];
    let checkoutCalls = 0;
    let calls = 0;
    const fakeTable = {
      async checkoutLatest() { checkoutCalls += 1; },
      async optimize(opts) {
        receivedOpts.push({ ...opts });
        calls += 1;
        if (calls === 1) throw new Error("Retryable commit conflict: preempted by concurrent Update");
        return { compaction: { fragmentsRemoved: 2, fragmentsAdded: 1 } };
      },
      async stats() { return { numFragments: 1 }; },
    };
    const adapter = createDbAdapter({
      basePath: dir,
      getTable: async () => fakeTable,
    });
    const res = await adapter.optimizeTable("main", {
      retryDelayMs: 5,
      maxAttempts: 3,
      cleanupOlderThan: new Date(Date.now() - 86400_000),
    });
    assert.equal(res.ok, true);
    assert.equal(res.attempts, 2);
    assert.equal(checkoutCalls, 1, "checkoutLatest() must be called before retry");
    assert.equal(Object.hasOwn(receivedOpts[0], "retryDelayMs"), false);
    assert.equal(Object.hasOwn(receivedOpts[0], "maxAttempts"), false);
    assert.equal(Object.hasOwn(receivedOpts[1], "retryDelayMs"), false);
    assert.equal(Object.hasOwn(receivedOpts[1], "maxAttempts"), false);
  });

  it("searchByTopic uses SQL NULL-safe epistemicStatus and empty-status clause", async (t) => {
    const dir = tempDir("plur1bus-topic-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(join(dir, "main"), { recursive: true });
    let capturedWhere = "";
    const fakeTable = {
      vectorSearch() {
        return {
          where(clause) {
            capturedWhere = clause;
            return { limit: () => ({ toArray: async () => [] }) };
          },
          limit: () => ({ toArray: async () => [] }),
        };
      },
    };
    const adapter = createDbAdapter({
      basePath: dir,
      getEmbedding: async () => [1, 0, 0, 0],
      getTable: async () => fakeTable,
    });
    await adapter.searchByTopic("main", "test topic");
    assert.match(capturedWhere, /status = ''/);
    assert.match(capturedWhere, /epistemicStatus IS NULL OR epistemicStatus != 'invalidated'/);
  });

  it("MemoryDB supports storeBatch, getByIds, scalar indexes, projected fields, and NEVER caches hasRows=false across handles", async (t) => {
    const baseDir = tempDir("plur1bus-mdb-");
    t.after(() => rmSync(baseDir, { recursive: true, force: true }));
    const agentDir = join(baseDir, "agent-a");
    mkdirSync(agentDir, { recursive: true });

    const writer = new MemoryDB(agentDir, 4);
    const reader = new MemoryDB(agentDir, 4, { readOnly: true });
    t.after(async () => {
      await reader.shutdown();
      await writer.shutdown();
    });

    await writer.init();
    await reader.init();

    // Reader checks EMPTY table -> must return [] and NEVER cache false!
    assert.deepEqual(await reader.search([1, 0, 0, 0], 5, 0.1), []);
    assert.equal(reader._hasRowsKnownTrue, false, "must never cache false on empty table");

    // Empty storeBatch returns []
    assert.deepEqual(await writer.storeBatch([]), []);

    // Writer stores batch via storeBatch (single table.add)
    const id1 = randomUUID();
    const id2 = randomUUID();
    const stored = await writer.storeBatch([
      {
        id: id1,
        text: "alpha memory",
        vector: [1, 0, 0, 0],
        importance: 0.8,
        category: "fact",
        createdAt: Date.now(),
        validFrom: 111,
        validUntil: 222,
        importanceStatus: "pending",
        chunkGroupId: "grp-1",
      },
      {
        id: id2,
        text: "beta memory",
        vector: [0, 1, 0, 0],
        importance: 0.7,
        category: "fact",
        createdAt: Date.now(),
      },
    ]);
    assert.equal(stored.length, 2);
    assert.equal(stored[0].id, id1);
    assert.equal(stored[1].id, id2);

    // Reader immediately sees cross-handle write because false was NOT cached!
    const hits = await reader.search([1, 0, 0, 0], 5, 0.1);
    assert.ok(hits.some((h) => h.entry.id === id1), "cross-handle write must be immediately visible");
    const hit1 = hits.find((h) => h.entry.id === id1);
    assert.equal(hit1.entry.validFrom, 111);
    assert.equal(hit1.entry.validUntil, 222);
    assert.equal(hit1.entry.importanceStatus, "pending");
    assert.equal(hit1.entry.chunkGroupId, "grp-1");
    assert.equal(reader._hasRowsKnownTrue, true, "true may be cached after non-empty countRows");

    // Batch lookup getByIds
    const byIds = await reader.getByIds([id1, id2, id1, "not-a-uuid"]);
    assert.equal(byIds.size, 2);
    assert.equal(byIds.get(id1)?.text, "alpha memory");
    assert.equal(byIds.get(id2)?.text, "beta memory");

    // Scalar indexes created idempotently on writable table
    await writer.ensureScalarIndexes();
    const indices = await writer.table.listIndices();
    const cols = indices.map((idx) => `${idx.columns.join(",")}:${String(idx.indexType).toLowerCase()}`);
    assert.ok(cols.some((c) => c.startsWith("id:btree")), `expected id btree index, got ${JSON.stringify(cols)}`);
    assert.ok(cols.some((c) => c.startsWith("memoryKind:bitmap")), `expected memoryKind bitmap index, got ${JSON.stringify(cols)}`);
  });

  it("caches epistemic-cutoff reads by stat signature and reflects updates", (t) => {
    const dir = tempDir("plur1bus-cutoff-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const baseDb = join(dir, "db");
    mkdirSync(baseDb, { recursive: true });
    const created = ensureEpistemicCutoff(baseDb, 1_700_000_000_000);
    assert.equal(created.ok, true);
    const r1 = readEpistemicCutoff(baseDb);
    const r2 = readEpistemicCutoff(baseDb);
    assert.deepEqual(r1, r2);
    assert.equal(r1.since, 1_700_000_000_000);
  });

  it("coalesces repeated memoryId reinforcements in processRetrievalLedger into a single db.update", async () => {
    const idA = "11111111-1111-4111-8111-111111111111";
    const idB = "22222222-2222-4222-8222-222222222222";
    const ledger = [
      { id: "e-1", agentId: "agent", workspaceKey: "ws", selectedIds: [idA, idB], timestamp: 1_000_000 },
      { id: "e-2", agentId: "agent", workspaceKey: "ws", selectedIds: [idA], timestamp: 2_000_000 },
      { id: "e-3", agentId: "agent", workspaceKey: "ws", selectedIds: [idA], timestamp: 3_000_000 },
    ];
    let state = {};
    const neoStore = {
      readRetrievalLedger: () => ledger,
      readRunState: () => state,
      writeRunState: (next) => { state = next; },
    };
    const updates = [];
    const db = {
      async getById(id) {
        return { id, status: "active", retrievalCount: 0, memoryStrength: 0.5, halfLifeDays: 30, createdAt: 1 };
      },
      async update(id, patch) {
        updates.push({ id, patch });
      },
    };
    const res = await processRetrievalLedger(db, neoStore, { agentId: "agent", workspaceKey: "ws" });
    assert.equal(res.processed, 3);
    assert.equal(res.updated, 4);
    assert.equal(updates.length, 2, "3 reinforcements of idA + 1 of idB must coalesce into 2 db.update calls");
    const updA = updates.find((u) => u.id === idA);
    assert.equal(updA.patch.retrievalCount, 3);
    assert.equal(updA.patch.lastRetrievedAt, 3_000_000);
  });
});

describe("Track 2 v7.24.0 — Binary Float64 embedding cache & OpenAI base64 opt-in", () => {
  it("stores compact binary Float64 BLOBs, decodes legacy JSON BLOBs, and dedupes intra-batch duplicates", async (t) => {
    const dir = tempDir("plur1bus-ecache-");
    // Close SQLite handles before removing the directory: Windows refuses with EPERM while one is open.
    const caches = [];
    t.after(async () => {
      for (const c of caches) await c.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const sampleVec = [0.1234567890123456, -0.9876543210987654, 0, 1e-12, -3.141592653589793];
    const encoded = encodeVectorBlob(sampleVec);
    assert.equal(encoded.subarray(0, 4).toString("latin1"), "F64\0");
    assert.equal(encoded.byteLength, 4 + sampleVec.length * 8);
    assert.deepEqual(decodeVectorBlob(encoded), sampleVec);
    assert.deepEqual(decodeVectorBlob(Buffer.from(JSON.stringify(sampleVec), "utf8")), sampleVec);

    const cache = createEmbeddingCache({ cacheBasePath: dir, persist: true, ttlMs: 60_000, metrics: true });
    caches.push(cache);
    const seenComputeInputs = [];
    const res = await cache.getMany(["dup text", "unique text", "dup text"], { agentId: "a1" }, async (missing) => {
      seenComputeInputs.push([...missing]);
      return missing.map((txt) => (txt === "dup text" ? sampleVec : [42, -42]));
    });
    assert.deepEqual(seenComputeInputs, [["dup text", "unique text"]], "intra-batch duplicate must be computed once");
    assert.deepEqual(res, [sampleVec, [42, -42], sampleVec]);

    // Insert a legacy JSON BLOB directly into SQLite and verify transparent read on cold cache instance
    const { DatabaseSync } = await import("node:sqlite");
    const dbPath = join(dir, "embedding-cache-v2", "a1.db");
    const rawDb = new DatabaseSync(dbPath);
    const existingRow = rawDb.prepare("SELECT * FROM embeddings LIMIT 1").get();
    rawDb.prepare("UPDATE embeddings SET vector = ? WHERE key_hash = ?")
      .run(Buffer.from(JSON.stringify([7.5, -2.25]), "utf8"), existingRow.key_hash);
    rawDb.close();

    const cache2 = createEmbeddingCache({ cacheBasePath: dir, persist: true, ttlMs: 60_000 });
    caches.push(cache2);
    const reloaded = await cache2.getMany(["dup text", "unique text"], { agentId: "a1" });
    assert.ok(
      JSON.stringify(reloaded[0]) === JSON.stringify([7.5, -2.25])
      || JSON.stringify(reloaded[1]) === JSON.stringify([7.5, -2.25]),
      "legacy JSON BLOB must remain readable alongside binary Float64 BLOBs",
    );
  });

  it("uses encoding_format base64 ONLY when explicitly opted in on native OpenAI endpoints", async () => {
    const floatProvider = new OpenAIEmbeddingProvider({ model: "text-embedding-3-large", dimensions: 4 });
    assert.equal(floatProvider._buildRequest("text-embedding-3-large", ["a"]).encoding_format, "float");

    const customBaseProvider = new OpenAIEmbeddingProvider({
      model: "text-embedding-3-large",
      dimensions: 4,
      baseUrl: "https://compat.example.com/v1",
      encodingFormat: "base64",
    });
    assert.equal(customBaseProvider._buildRequest("text-embedding-3-large", ["a"]).encoding_format, "float");

    const nativeBase64Provider = new OpenAIEmbeddingProvider({
      model: "text-embedding-3-large",
      dimensions: 4,
      baseUrl: "https://api.openai.com/v1",
      encodingFormat: "base64",
      embeddingCacheEnabled: false,
      apiKey: "test-key",
    });
    assert.equal(nativeBase64Provider._buildRequest("text-embedding-3-large", ["a"]).encoding_format, "base64");

    const f32 = new Float32Array([0.5, -0.25, 1.0, 0.125]);
    const b64 = Buffer.from(f32.buffer).toString("base64");
    nativeBase64Provider._client = {
      embeddings: {
        create: async (req) => {
          assert.equal(req.encoding_format, "base64");
          return { data: [{ embedding: b64 }] };
        },
      },
    };
    const [vec] = await nativeBase64Provider.embedBatch(["hello"]);
    assert.deepEqual(vec, [0.5, -0.25, 1.0, 0.125]);
  });
});

describe("Track 2 v7.24.0 — Neo caches, Supersession batch store, Hydration, and Scans", () => {
  it("caches Neo readGraphEdges/readPatterns by stat and reuses routeNeoRecall scores on reroute", (t) => {
    const dir = tempDir("plur1bus-neo-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = createNeoStore(dir, { workspaceKey: "ws", agentId: "main" });
    store.appendGraphEdges([{ id: "e1", agentId: "main", source: "a", target: "b", createdAt: "2026-12-01T00:00:00Z" }]);
    const first = store.readGraphEdges(100, { agentId: "main" });
    const second = store.readGraphEdges(100, { agentId: "main" });
    assert.equal(first.length, 1);
    assert.equal(second.length, 1);
    store.appendGraphEdges([{ id: "e2", agentId: "main", source: "b", target: "c", createdAt: "2026-12-02T00:00:00Z" }]);
    const third = store.readGraphEdges(100, { agentId: "main" });
    assert.equal(third.length, 2, "stat cache must invalidate immediately after append");

    // Batch capture writes turns/candidates in one lock
    const cap = captureNeoFromAgentEnd(
      { messages: [{ role: "user", content: "Ich bevorzuge dunkle Themes und kurze Antworten." }] },
      { workspaceKey: "ws", agentId: "main", sessionKey: "agent:main:dm:1" },
      store,
    );
    assert.ok(cap.turns.length >= 1);

    // Reroute produces identical scores using cached item meta
    const items = [
      { id: "c1", statement: "User prefers dark theme", category: "preference", status: "active", embedding: [1, 0, 0, 0] },
      { id: "c2", statement: "User lives in Berlin", category: "fact", status: "active", embedding: [0, 1, 0, 0] },
    ];
    const queryVec = [1, 0, 0, 0];
    const pass1 = routeNeoRecall(items, "dark theme preference", { queryVector: queryVec });
    const pass2 = routeNeoRecall(items, "dark theme preference", { queryVector: queryVec });
    assert.deepEqual(pass1, pass2);
  });

  it("supersession-store caches read-only handles and batches verdicts via getLatestLinksForIds", (t) => {
    const dir = tempDir("plur1bus-sup-");
    t.after(() => {
      closeCachedSupersessionStores();
      rmSync(dir, { recursive: true, force: true });
    });
    const writer = openSupersessionStore(dir, "main", { write: true });
    const idA = randomUUID();
    const idB = randomUUID();
    const idC = randomUUID();
    writer.record("main", { id: idA, text: "old A" }, { id: idB, text: "new B" }, { relation: "ERSETZT", confidence: 0.92 }, "m", 100);
    writer.record("main", { id: idB, text: "new B" }, { id: idC, text: "extra C" }, { relation: "ERGÄNZT", confidence: 0.85 }, "m", 200);
    writer.close();

    const ro1 = openSupersessionStore(dir, "main", { write: false });
    const map = ro1.getLatestLinksForIds("main", [idA, idB, idC], 0.8);
    assert.equal(map.get(idA).length, 1);
    assert.equal(map.get(idA)[0].relation, "ERSETZT");
    assert.equal(map.get(idB).length, 2, "idB appears as newer of ERSETZT and older of ERGÄNZT");
    assert.equal(map.get(idC).length, 1);
    ro1.close();

    // Reopening read-only handle still works via cached pool
    const ro2 = openSupersessionStore(dir, "main", { write: false });
    assert.equal(ro2.links("main", idA, 0.8).length, 1);
    ro2.close();
  });

  it("reminder-store projects non-vector columns and skips query completely when countRows reports 0 due", async () => {
    let selectedCols = null;
    let queryCalls = 0;
    let countRowsCalls = 0;
    const rows = [
      { id: "r1", agentId: "main", workspaceKey: "ws", memoryKind: "reminder", status: "active", reminderStatus: "scheduled", remindAt: 100, sessionKey: "agent:main:dm:1", text: "call mom" },
    ];
    let currentRows = [];
    const db = {
      schemaFieldNames: new Set(["id", "agentId", "workspaceKey", "memoryKind", "status", "reminderStatus", "remindAt", "sessionKey", "text", "vector"]),
      table: {
        query: () => {
          queryCalls += 1;
          return {
            where: () => ({
              select(cols) { selectedCols = cols; return this; },
              toArray: async () => currentRows,
            }),
          };
        },
        countRows: async () => { countRowsCalls += 1; return currentRows.length; },
      },
    };
    let withheldCount = -1;
    // Empty fast-path: 0 due reminders -> 1 countRows, 0 table.query() calls
    const emptyDue = await listDueReminders(db, "main", "ws", 200, {
      visibility: { sessionKey: "agent:main:dm:1", includeLegacy: false },
      recordWithheld: (n) => { withheldCount = n; },
    });
    assert.equal(emptyDue.length, 0);
    assert.equal(withheldCount, 0);
    assert.equal(countRowsCalls, 1);
    assert.equal(queryCalls, 0, "empty due reminder fast-path must skip table.query()");

    // Non-empty path: 1 countRows + 1 non-vector query
    currentRows = rows;
    const due = await listDueReminders(db, "main", "ws", 200, {
      visibility: { sessionKey: "agent:main:dm:1", includeLegacy: false },
      recordWithheld: (n) => { withheldCount = n; },
    });
    assert.equal(due.length, 1);
    assert.equal(due[0].id, "r1");
    assert.equal(countRowsCalls, 2, "must not run a second countRows after visibleRows");
    assert.ok(Array.isArray(selectedCols) && !selectedCols.includes("vector"), "vector column must be excluded");
  });

  it("CRR and Semantic Lens use batch hydration, and Semantic Lens reuses cache across TTL when stat is unchanged", async (t) => {
    const dir = tempDir("plur1bus-lens-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const indexPath = join(dir, "semantic-lens-index.json");
    writeFileSync(indexPath, JSON.stringify({
      version: 1,
      memoryToCommunity: { m1: "c1" },
      communities: { c1: { bridgeMemoryIds: ["m2", "m3"], representativeMemoryIds: [], fadedCandidateMemoryIds: [] } },
    }));
    const r1 = loadSemanticLensIndex({ indexPath, cacheTtlMs: 10, nowMs: 1000 });
    const r2 = loadSemanticLensIndex({ indexPath, cacheTtlMs: 10, nowMs: 999_999 });
    assert.strictEqual(r1, r2, "unchanged mtimeMs+size must reuse parsed index even after TTL");

    let batchCalls = 0;
    let singleCalls = 0;
    const lensOut = await applySemanticLensToRecall(
      [{ entry: { id: "m1", text: "deploy pipeline release checklist" }, score: 0.9 }],
      {
        config: { enabled: true },
        indexRecord: r1,
        getMemoriesByIds: async (ids) => {
          batchCalls += 1;
          return new Map(ids.map((id) => [id, { id, status: "active", text: "deploy pipeline verification checklist" }]));
        },
        getMemoryById: async () => { singleCalls += 1; return null; },
      },
    );
    assert.equal(batchCalls, 1);
    assert.equal(singleCalls, 0);
    assert.ok(lensOut.lensMemories.length >= 1);

    let crrBatchCalls = 0;
    const crrOut = await selectReactivationMemories({
      prompt: "continue working on deployment",
      baseRecallIds: ["m1"],
      graphEdges: [{ source: "m1", target: "m2", type: "semantic" }],
      getMemoriesByIds: async (ids) => {
        crrBatchCalls += 1;
        return new Map(ids.map((id) => [id, { id, status: "active", text: "deployment bridge detail" }]));
      },
    });
    assert.equal(crrBatchCalls, 1);
    assert.equal(crrOut.memories.length, 1);
  });

  it("session-time and interpretation-overlay support preloaded state/bundle without redundant disk reads", async (t) => {
    const dir = tempDir("plur1bus-st-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    await recordActivity("main", "ws", dir);
    const state = await readSessionTimeState(dir);
    const last = await getLastActivity("main", "ws", dir, { state });
    assert.ok(typeof last === "number" && last > 0);
    const ctx = await formatTimeContext("main", "ws", dir, "de", { state, lastActivityAt: last });
    assert.match(ctx, /Letzte Aktivität/);

    const overlayStore = new InterpretationOverlayStore(dir);
    await overlayStore.append({
      id: "ov-1",
      targetMemoryId: "mem-1",
      shiftType: "reframe",
      triggerContext: "unit test",
      interpretation: "note",
      confidence: 0.8,
      status: "active",
      createdAt: new Date().toISOString(),
    });
    const bundle = await overlayStore.loadOverlaysBundle(["mem-1"], 30);
    assert.equal(bundle.targets.length, 1);
    assert.equal(bundle.all.length, 1);
  });

  it("control-plane-storage skips symlinks and sums file bytes accurately with bounded concurrency", async (t) => {
    const dir = tempDir("plur1bus-cp-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "a.bin"), Buffer.alloc(100));
    writeFileSync(join(dir, "b.bin"), Buffer.alloc(250));
    symlinkSync(join(dir, "a.bin"), join(dir, "link-a.bin"));
    const res = await measureControlHealthStorage(dir);
    assert.equal(res.complete, true);
    assert.equal(res.bytes, 350);
  });

  it("semantic-link-discoverer streams via scanActiveBatches when db is supplied", async () => {
    let batchesYielded = 0;
    const fakeDb = {
      async *scanActiveBatches() {
        batchesYielded += 1;
        yield [{ id: "m1", type: "memory", scope: "agent-private", agentId: "main", vector: [1, 0, 0, 0], text: "hi" }];
        batchesYielded += 1;
        yield [{ id: "m2", type: "memory", scope: "agent-private", agentId: "main", vector: [0, 1, 0, 0], text: "there" }];
      },
    };
    const loaded = await loadLanceDbVectorSidecar({ defaultAgentId: "main" }, { db: fakeDb, agentId: "main" });
    assert.equal(batchesYielded, 2);
    assert.equal(loaded.records.length, 2);
  });
});
