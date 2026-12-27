/**
 * Registered recall entry points must use the one global namespace merge.
 */

import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import plugin, { MemoryDB } from "../index.js";
import { stableDirectoryCapabilitiesSupported } from "../lib/directory-capability.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { CohereRerankerProvider } from "../lib/providers/reranker-cohere.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { raceAbort } from "../lib/abort.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 384;
const AGENT_ID = "namespace-recall-agent";

const routingCapability = Object.freeze({
  parseAgentSessionKey(value) {
    const match = /^agent:([^:]+):(.+)$/.exec(value);
    return match ? { agentId: match[1], rest: match[2] } : null;
  },
  parseThreadSessionSuffix(value) {
    return { baseSessionKey: value, threadId: "" };
  },
  normalizeOptionalAccountId(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
  normalizeMessageChannel(value) {
    return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
  },
});

function vector() {
  return Array(VECTOR_DIM).fill(0.1);
}

function deferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => { resolve = resolvePromise; });
  return { promise, resolve };
}

function readRetrievalLedger(baseDbPath) {
  const [partition] = buildRemPartitions({ agentId: AGENT_ID });
  const path = createNeoStore(
    join(baseDbPath, "_neo"),
    `acl-owner-v1:agent-private:${AGENT_ID}:${partition.key}`,
  ).paths.retrievalLedger;
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function makeApi(baseDbPath) {
  const handlers = new Map();
  const noop = () => {};
  return {
    pluginConfig: {
      baseDbPath,
      reranker: { enabled: false },
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      autoCapture: false,
      autoRecall: true,
      merging: { enabled: false },
      duplicateThreshold: 0.9999,
      obsidianBridge: { enabled: false },
      neo: { enabled: false },
      gc: { enabled: false },
      continuityEngine: { enabled: false },
      conversationReactivationRecall: { enabled: false },
      replyOutcomeTracking: { enabled: false },
      temporalContext: { enabled: false },
      personaVoice: { enabled: false },
      emotion: { t3: { enabled: false } },
      runtime: { recallTimeoutMs: 5_000 },
      recall: {
        dedup: false,
        canonicalFirst: true,
        canonicalMaxItems: 1,
        maxPromptMemories: 5,
        decisionTrace: { enabled: true, includeInPrompt: true },
      },
      namespaces: {
        activeWriteNamespace: "active",
        activeRecallNamespaces: ["active"],
        legacyReadOnlyNamespaces: ["legacy"],
        crossNamespaceRecall: true,
      },
    },
    logger: { info: noop, warn: noop, error: noop, debug: noop },
    resolvePath(value) { return value; },
    registerCommand: noop,
    registerTool(factory) { this.toolFactory = factory; },
    registerService: noop,
    on(name, handler) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(handler);
    },
    handlers,
  };
}

async function storeFixture(dbPath, id, text, summary) {
  const db = new MemoryDB(dbPath, VECTOR_DIM);
  await db.store({
    id,
    text,
    summary,
    vector: vector(),
    category: "fact",
    createdAt: Date.now(),
    storedBy: AGENT_ID,
    workspaceKey: "namespace-workspace",
  });
  return db;
}

const namespaceRoutingOptions = stableDirectoryCapabilitiesSupported()
  ? {}
  : { skip: "fd-backed directory capabilities are unavailable on this platform; named namespace routing is disabled" };

describe("multi-namespace registered recall", namespaceRoutingOptions, () => {
  for (const explicit of [undefined, 8, 20]) {
    it(`registered recall preserves the configured candidate pool (explicit cap ${explicit ?? "omitted"})`, async (t) => {
      const baseDbPath = makeTempDir("plur1bus-rerank-default-");
      const workspaceDir = makeTempDir("plur1bus-rerank-default-workspace-");
      const originalInit = MemoryDB.prototype.init;
      const originalEmbed = LocalTransformersEmbeddingProvider.prototype.embedQuery;
      const originalRerank = CohereRerankerProvider.prototype.rerank;
      const seen = [];
      const rows = Array.from({ length: 40 }, (_, i) => ({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        text: `Unique fact ${i}`, summary: `Candidate ${i}`, category: "fact", status: "active",
        scope: "agent-private", agentId: AGENT_ID, storedBy: AGENT_ID, _distance: i / 100, memoryStrength: 1,
      }));
      MemoryDB.prototype.init = async function () {
        this.table = {
          vectorSearch() { return { limit(n) { return { async toArray() { return rows.slice(0, n); } }; } }; },
          query() { return { where() { return { limit() { return { async toArray() { return []; } }; } }; } }; },
        };
        return true;
      };
      LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
      CohereRerankerProvider.prototype.rerank = async (_q, docs) => {
        seen.push(docs.length);
        return docs.map((_, i) => ({ index: docs.length - 1 - i, relevance_score: 1 - i / docs.length }));
      };
      const api = makeApi(baseDbPath);
      t.after(async () => {
        for (const stop of api.handlers.get("gateway_stop") || []) await stop();
        MemoryDB.prototype.init = originalInit;
        LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbed;
        CohereRerankerProvider.prototype.rerank = originalRerank;
        rmSync(baseDbPath, { recursive: true, force: true });
        rmSync(workspaceDir, { recursive: true, force: true });
      });
      api.pluginConfig.autoRecall = false;
      api.pluginConfig.recall.canonicalFirst = false;
      api.pluginConfig.recall.candidateTopK = 40;
      api.pluginConfig.reranker = { enabled: true, provider: "cohere", apiKey: "unit-test", ...(explicit === undefined ? {} : { candidates: explicit }) };
      plugin.register(api, { importRouting: async () => routingCapability });
      const tool = api.toolFactory({ agentId: AGENT_ID, workspaceDir, workspaceKey: "namespace-workspace", userId: "namespace-owner" }).find((entry) => entry.name === "memory_recall");
      await tool.execute("candidate-default", { query: "candidate pool", limit: 5 });
      assert.ok(seen.length > 0, "registered recall reached the reranker");
      assert.ok(seen.every((count) => count === (explicit ?? 40)), JSON.stringify(seen));
    });
  }
  it("merges same-agent namespace records globally for memory_recall, memory_search, and before_prompt_build without writing legacy storage", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-runtime-");
    const workspaceDir = makeTempDir("plur1bus-namespace-workspace-");
    const activePath = join(baseDbPath, "active", AGENT_ID);
    const legacyPath = join(baseDbPath, "legacy", AGENT_ID);
    const originalEmbedPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => vector();
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    t.after(async () => {
      LocalTransformersEmbeddingProvider.prototype.embedPassage = originalEmbedPassage;
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const active = await storeFixture(
      activePath,
      "11111111-1111-4111-8111-111111111111",
      "Active namespace remembers the release decision.",
      "active release decision",
    );
    await active.store({
      id: "22222222-2222-4222-8222-222222222222",
      text: "The user prefers a navy theme for the dashboard.",
      summary: "navy dashboard theme",
      vector: vector(),
      category: "preference",
      createdAt: Date.now(),
      storedBy: AGENT_ID,
      workspaceKey: "namespace-workspace",
    });
    const legacy = await storeFixture(
      legacyPath,
      "33333333-3333-4333-8333-333333333333",
      "Legacy namespace remembers the migration deadline.",
      "legacy migration deadline",
    );
    await legacy.store({
      id: "44444444-4444-4444-8444-444444444444",
      text: "The user prefers a navy dashboard theme.",
      summary: "navy dashboard preference",
      vector: vector(),
      category: "preference",
      createdAt: Date.now(),
      storedBy: AGENT_ID,
      workspaceKey: "namespace-workspace",
    });
    const legacyRowsBeforeStore = (await legacy.table.query().toArray()).map((row) => row.id);
    const legacySchemaBeforeStore = (await legacy.table.schema()).fields.map((field) => field.name);

    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    writeFileSync(
      join(workspaceDir, "memory", "KNOWLEDGE.md"),
      "# Namespace knowledge\n\nThe canonical knowledge record must appear once across every namespace.\n",
    );

    const api = makeApi(baseDbPath);
    plugin.register(api, { importRouting: async () => routingCapability });
    assert.equal(api.handlers.get("reply_dispatch")?.length, 1, "shared recall reuses the one Task 1 route observer");
    const context = {
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    };
    const tools = api.toolFactory(context);
    const recall = tools.find((tool) => tool.name === "memory_recall");
    const search = tools.find((tool) => tool.name === "memory_search");
    assert.ok(recall && search, "both public aliases must be registered");

    const recallResult = await recall.execute("namespace-recall", { query: "dashboard release migration", limit: 5 });
    const recallText = recallResult.content[0].text;
    assert.match(recallText, /11111111-1111-4111-8111-111111111111/);
    assert.match(recallText, /33333333-3333-4333-8333-333333333333/);
    assert.match(recallText, /22222222-2222-4222-8222-222222222222/);
    assert.match(recallText, /44444444-4444-4444-8444-444444444444/);
    assert.equal((recallText.match(/\[canonical\|knowledge\]/g) || []).length, 1, "canonical content is global");
    assert.equal(readRetrievalLedger(baseDbPath).length, 1, "multi-namespace recall emits one final ledger entry");

    const searchResult = await search.execute("namespace-search", { query: "dashboard release migration", limit: 5 });
    const searchText = searchResult.content[0].text;
    assert.match(searchText, /11111111-1111-4111-8111-111111111111/);
    assert.match(searchText, /33333333-3333-4333-8333-333333333333/);
    assert.equal(readRetrievalLedger(baseDbPath).length, 2, "the search alias emits one additional ledger entry");
    const limitedResult = await search.execute("namespace-search-limited", { query: "dashboard release migration", limit: 2 });
    assert.equal((limitedResult.content[0].text.match(/ID: /g) || []).length, 1, "limit is applied globally after canonical slots");
    assert.equal(readRetrievalLedger(baseDbPath).length, 3, "global limiting does not duplicate ledger writes");

    const hook = api.handlers.get("before_prompt_build")?.at(-1);
    assert.equal(typeof hook, "function");
    const hookResult = await hook(
      { prompt: "dashboard release migration", messages: [{ role: "user", content: "dashboard release migration" }] },
      { ...context, sessionKey: "namespace-recall-session" },
    );
    assert.match(hookResult?.prependContext || "", /11111111-1111-4111-8111-111111111111/);
    assert.match(hookResult?.prependContext || "", /33333333-3333-4333-8333-333333333333/);
    assert.equal((hookResult?.prependContext?.match(/category="canonical"/g) || []).length, 1);
    assert.equal(readRetrievalLedger(baseDbPath).length, 4, "the hook emits one final merged ledger entry");

    const store = tools.find((tool) => tool.name === "memory_store");
    const storeResult = await store.execute("namespace-store", {
      text: "Only the active namespace receives this new record.",
      category: "fact",
    });
    assert.equal(storeResult.details?.action, "stored");
    const legacyRowsAfterStore = (await legacy.table.query().toArray()).map((row) => row.id);
    const legacySchemaAfterStore = (await legacy.table.schema()).fields.map((field) => field.name);
    assert.deepEqual(legacyRowsAfterStore, legacyRowsBeforeStore, "legacy storage remains unchanged by memory_store");
    assert.deepEqual(legacySchemaAfterStore, legacySchemaBeforeStore, "legacy storage schema remains unchanged by memory_store");

    for (const stop of api.handlers.get("gateway_stop") || []) await stop();
  });

  it("quotes the requested decision from a long knowledge section through the hook and both tools", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-knowledge-passages-db-");
    const workspaceDir = makeTempDir("plur1bus-knowledge-passages-workspace-");
    const api = makeApi(baseDbPath);
    t.after(async () => {
      for (const stop of api.handlers.get("gateway_stop") || []) await stop();
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });
    const embed = async (text) => {
      const result = Array(VECTOR_DIM).fill(0);
      result[/archive|Archivierung/i.test(text) ? 0 : /rollback/i.test(text) ? 1 : 2] = 1;
      return result;
    };
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedQuery", embed);
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedPassage", embed);
    const rollback = "For a rollback, restore the last signed release.";
    const archive = "Die Archivierung beginnt nach 300.000 aktiven Einträgen pro Agent.";
    const routine = "Die tägliche Wartung prüft die Integrität der gespeicherten Daten.";
    const body = [rollback, ...Array(100).fill(routine), archive].join("\n\n");
    assert(body.indexOf(archive) > 4000);
    mkdirSync(join(workspaceDir, "memory"), { recursive: true });
    writeFileSync(join(workspaceDir, "memory", "KNOWLEDGE.md"), `# Betriebsentscheidungen\n\n${body}\n`);
    await storeFixture(
      join(baseDbPath, "active", AGENT_ID),
      "11111111-1111-4111-8111-111111111111", routine, routine,
    );
    plugin.register(api, { importRouting: async () => routingCapability });
    const context = { agentId: AGENT_ID, workspaceDir, workspaceKey: "namespace-workspace", userId: "namespace-owner" };
    const tools = api.toolFactory(context);
    const recall = tools.find(tool => tool.name === "memory_recall");
    const search = tools.find(tool => tool.name === "memory_search");
    const hook = api.handlers.get("before_prompt_build").at(-1);
    for (const [query, wanted] of [
      ["Wann beginnt die Archivierung pro Agent?", archive],
      ["Which release should we restore for a rollback?", rollback],
    ]) {
      const prompt = await hook(
        { prompt: query, messages: [{ role: "user", content: query }] },
        { ...context, sessionKey: "agent:namespace-recall-agent:direct:operator" },
      );
      assert.ok(prompt?.prependContext?.includes(wanted), `Missing answer to "${query}" in ${prompt?.prependContext ?? "(no prompt)"}`);
      for (const tool of [recall, search]) {
        const response = await tool.execute("knowledge-passage", { query, limit: 5 });
        assert(response.content[0].text.includes(wanted), tool.name + " quotes the requested decision");
      }
    }
    const full = await recall.execute("knowledge-section", { query: "Wie läuft die Archivierung?", full_text: true });
    assert(full.content[0].text.includes(rollback) && full.content[0].text.includes(archive),
      "full_text retrieves both ends of the original section");
  });

  it("waits for every namespace pipeline before reporting a query failure", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-settlement-");
    const workspaceDir = makeTempDir("plur1bus-namespace-settlement-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const legacyStarted = deferred();
    const releaseLegacy = deferred();
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initSettlementFixture() {
      const legacy = this.dbPath.endsWith(join("legacy", AGENT_ID));
      this.table = {
        vectorSearch() {
          return {
            limit() { return this; },
            async toArray() {
              if (!legacy) throw new Error("injected active namespace query failure");
              legacyStarted.resolve();
              await releaseLegacy.promise;
              return [];
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      releaseLegacy.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");
    let recallSettled = false;
    const resultPromise = recall.execute("namespace-query-failure", { query: "settlement" })
      .then((result) => {
        recallSettled = true;
        return result;
      });

    await legacyStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(recallSettled, false, "the public call retains all namespace work until every pipeline settles");
    releaseLegacy.resolve();
    const result = await resultPromise;
    assert.match(result.content[0].text, /memory recall failed.*active namespace query failure/i);
    assert.equal(readRetrievalLedger(baseDbPath).length, 0, "a failed merged recall emits no partial ledger entry");
    for (const stop of api.handlers.get("gateway_stop") || []) await stop();
  });

  it("rejects a merged namespace recall when strict graph endpoint authorization cannot read", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-graph-read-");
    const workspaceDir = makeTempDir("plur1bus-namespace-graph-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const seedId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const neighborId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const makeRow = (id, text) => ({
      id,
      text,
      summary: text,
      vector: vector(),
      category: "fact",
      status: "active",
      scope: "agent-private",
      agentId: AGENT_ID,
      storedBy: AGENT_ID,
      workspaceKey: "namespace-workspace",
      _distance: 0,
    });
    const seed = makeRow(seedId, "strict graph seed");
    const neighbor = makeRow(neighborId, "strict graph neighbor");
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initGraphReadFixture() {
      const active = this.dbPath.endsWith(join("active", AGENT_ID));
      this.table = {
        vectorSearch() {
          return { limit() { return this; }, async toArray() { return [seed]; } };
        },
        query() {
          return {
            where() {
              return {
                limit() { return this; },
                async toArray() {
                  if (active) throw new Error("injected strict graph endpoint read failure");
                  return [seed, neighbor];
                },
              };
            },
          };
        },
      };
      return true;
    };
    const owner = { schemaVersion: 1, scope: "agent-private", agentId: AGENT_ID, workspaceIdentity: "", ownerUserId: "" };
    createNeoStore(join(baseDbPath, "_neo"), "namespace-workspace").appendGraphEdges([{
      sourceOwnership: owner,
      targetOwnership: owner,
      ownership: { source: owner, target: owner },
      ownershipStatus: "bound",
      source: seedId,
      target: neighborId,
      type: "semantic",
      strength: 0.9,
      directed: false,
    }]);
    t.after(() => {
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    const result = await recall.execute("namespace-graph-read-failure", {
      query: "strict graph endpoint",
    });

    assert.match(result.content[0].text, /memory recall failed.*strict graph endpoint read failure/i);
    assert.doesNotMatch(result.content[0].text, new RegExp(seedId));
    assert.doesNotMatch(result.content[0].text, new RegExp(neighborId));
    assert.equal(readRetrievalLedger(baseDbPath).length, 0, "failed merged graph recall emits no partial ledger");
    for (const stop of api.handlers.get("gateway_stop") || []) await stop();
  });

  it("rejects a multi-namespace read timeout and retains leases through its raw settlement", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-timeout-");
    const workspaceDir = makeTempDir("plur1bus-namespace-timeout-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const rawSettlements = [deferred(), deferred()];
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initTimeoutFixture() {
      const legacyIndex = this.dbPath.endsWith(join("legacy-a", AGENT_ID))
        ? 0
        : (this.dbPath.endsWith(join("legacy-b", AGENT_ID)) ? 1 : -1);
      this.table = {
        vectorSearch() {
          return {
            limit() { return this; },
            async toArray() {
              if (legacyIndex === -1) {
                return [{
                  id: "55555555-5555-4555-8555-555555555555",
                  text: "Active namespace result must never escape a failed sibling.",
                  summary: "active result",
                  category: "fact",
                  storedBy: AGENT_ID,
                  workspaceKey: "namespace-workspace",
                  _distance: 0,
                }];
              }
              throw new TimeoutError(
                `legacy namespace ${legacyIndex + 1} vector read`,
                10,
                rawSettlements[legacyIndex].promise,
              );
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      for (const settlement of rawSettlements) settlement.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    api.pluginConfig.namespaces.legacyReadOnlyNamespaces = ["legacy-a", "legacy-b"];
    plugin.register(api, { importRouting: async () => routingCapability });
    api.logger.warn = () => { throw new Error("injected namespace phase logger failure"); };
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    const result = await recall.execute("namespace-read-timeout", { query: "timeout isolation" });
    assert.match(result.content[0].text, /memory recall failed.*legacy namespace 1 vector read timed out/i);
    assert.doesNotMatch(result.content[0].text, /namespace phase logger failure/i);
    assert.doesNotMatch(result.content[0].text, /55555555-5555-4555-8555-555555555555/);
    assert.equal(readRetrievalLedger(baseDbPath).length, 0, "a timed-out sibling emits no partial ledger");

    let shutdownSettled = false;
    const shutdownPromise = Promise.all(
      (api.handlers.get("gateway_stop") || []).map((stop) => stop()),
    ).then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false, "shutdown waits for the timed-out raw namespace read");
    rawSettlements[0].resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false, "shutdown also waits for the second timed-out namespace read");
    rawSettlements[1].resolve();
    await shutdownPromise;
  });

  it("rejects a multi-namespace read abort and retains leases through both raw settlements (fix round 2)", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-abort-");
    const workspaceDir = makeTempDir("plur1bus-namespace-abort-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const rawSettlements = [deferred(), deferred()];
    const sharedController = new AbortController();
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initAbortFixture() {
      const legacyIndex = this.dbPath.endsWith(join("legacy-a", AGENT_ID))
        ? 0
        : (this.dbPath.endsWith(join("legacy-b", AGENT_ID)) ? 1 : -1);
      this.table = {
        vectorSearch() {
          return {
            limit() { return this; },
            async toArray() {
              if (legacyIndex === -1) {
                return [{
                  id: "66666666-6666-4666-8666-666666666666",
                  text: "Active namespace result must never escape an aborted sibling.",
                  summary: "active result",
                  category: "fact",
                  storedBy: AGENT_ID,
                  workspaceKey: "namespace-workspace",
                  _distance: 0,
                }];
              }
              // Mirrors runVectorSearchWithValidTimeFallback wrapping the raw
              // toArray() promise in raceAbort against one caller signal
              // shared by every namespace's read (fix round 2: each call now
              // gets its own fresh error and settlement — lib/abort.js).
              return raceAbort(
                rawSettlements[legacyIndex].promise,
                sharedController.signal,
                `legacy namespace ${legacyIndex + 1} vector read aborted`,
              );
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      for (const settlement of rawSettlements) settlement.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    api.pluginConfig.namespaces.legacyReadOnlyNamespaces = ["legacy-a", "legacy-b"];
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    sharedController.abort();
    const result = await recall.execute("namespace-read-abort", { query: "abort isolation" });
    assert.match(result.content[0].text, /memory recall failed.*legacy namespace 1 vector read aborted/i);
    assert.doesNotMatch(result.content[0].text, /66666666-6666-4666-8666-666666666666/);

    let shutdownSettled = false;
    const shutdownPromise = Promise.all(
      (api.handlers.get("gateway_stop") || []).map((stop) => stop()),
    ).then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false, "shutdown waits for the aborted raw namespace read");
    rawSettlements[0].resolve();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false, "shutdown also waits for the second aborted namespace read, not just the first (the fix round 2 bug: a shared error object made the second's settlement invisible)");
    rawSettlements[1].resolve();
    await shutdownPromise;
  });

  it("keeps strict read semantics after an absent configured legacy namespace", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-missing-legacy-timeout-");
    const workspaceDir = makeTempDir("plur1bus-namespace-missing-legacy-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const rawSettlement = deferred();
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initMissingLegacyTimeoutFixture() {
      if (this.dbPath.endsWith(join("legacy", AGENT_ID))) return false;
      this.table = {
        vectorSearch() {
          return {
            limit() { return this; },
            async toArray() {
              throw new TimeoutError(
                "active read after absent legacy",
                10,
                rawSettlement.promise,
              );
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      rawSettlement.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    const result = await recall.execute("namespace-missing-legacy-timeout", {
      query: "strict active read",
    });
    assert.match(result.content[0].text, /memory recall failed.*active read after absent legacy timed out/i);
    assert.equal(readRetrievalLedger(baseDbPath).length, 0, "the strict active failure emits no ledger");

    let shutdownSettled = false;
    const shutdownPromise = Promise.all(
      (api.handlers.get("gateway_stop") || []).map((stop) => stop()),
    ).then(() => { shutdownSettled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(shutdownSettled, false, "the configured multi-namespace lease waits for raw settlement");
    rawSettlement.resolve();
    await shutdownPromise;
  });

  it("preserves fail-soft reads for a genuinely single configured namespace", async (t) => {
    const baseDbPath = makeTempDir("plur1bus-namespace-single-timeout-");
    const workspaceDir = makeTempDir("plur1bus-namespace-single-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalInit = MemoryDB.prototype.init;
    const rawSettlement = deferred();
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    MemoryDB.prototype.init = async function initSingleNamespaceTimeoutFixture() {
      this.table = {
        vectorSearch() {
          return {
            limit() { return this; },
            async toArray() {
              throw new TimeoutError("single namespace compatibility read", 10, rawSettlement.promise);
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      rawSettlement.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    api.pluginConfig.namespaces.legacyReadOnlyNamespaces = [];
    api.pluginConfig.namespaces.crossNamespaceRecall = false;
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    const result = await recall.execute("namespace-single-timeout", {
      query: "single namespace compatibility",
    });
    assert.equal(result.content[0].text, "No relevant memories found.");

    rawSettlement.resolve();
    for (const stop of api.handlers.get("gateway_stop") || []) await stop();
  });

  it("7.20.8: an anchor phrase triggers no second (anchor) read in any namespace", async (t) => {
    // Bis 7.20.7 löste „after the X“ einen zweiten, ACL-losen vectorSearch pro
    // Namensraum aus; ein Timeout dort ließ den ganzen Recall scheitern. Der
    // Plugin-Pfad nutzt jetzt den intent-Modus: kein Anker-Lookup mehr.
    const baseDbPath = makeTempDir("plur1bus-namespace-anchor-timeout-");
    const workspaceDir = makeTempDir("plur1bus-namespace-anchor-workspace-");
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    const originalEmbedPassage = LocalTransformersEmbeddingProvider.prototype.embedPassage;
    const originalInit = MemoryDB.prototype.init;
    const rawSettlement = deferred();
    const vectorSearchCalls = { active: 0, legacy: 0 };
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async () => vector();
    LocalTransformersEmbeddingProvider.prototype.embedPassage = async () => vector();
    MemoryDB.prototype.init = async function initAnchorTimeoutFixture() {
      const legacy = this.dbPath.endsWith(join("legacy", AGENT_ID));
      const key = legacy ? "legacy" : "active";
      this.table = {
        vectorSearch() {
          vectorSearchCalls[key]++;
          const call = vectorSearchCalls[key];
          return {
            limit() { return this; },
            async toArray() {
              if (call === 1) {
                return [{
                  id: legacy
                    ? "77777777-7777-4777-8777-777777777777"
                    : "66666666-6666-4666-8666-666666666666",
                  text: legacy ? "Legacy temporal candidate." : "Active temporal candidate.",
                  summary: legacy ? "legacy temporal" : "active temporal",
                  category: "fact",
                  createdAt: 2_000,
                  storedBy: AGENT_ID,
                  workspaceKey: "namespace-workspace",
                  _distance: 0,
                }];
              }
              if (legacy) {
                throw new TimeoutError("legacy temporal anchor read", 10, rawSettlement.promise);
              }
              return [{ createdAt: 1_000 }];
            },
          };
        },
      };
      return true;
    };
    t.after(() => {
      rawSettlement.resolve();
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
      LocalTransformersEmbeddingProvider.prototype.embedPassage = originalEmbedPassage;
      MemoryDB.prototype.init = originalInit;
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });

    const api = makeApi(baseDbPath);
    api.pluginConfig.autoRecall = false;
    api.pluginConfig.recall.canonicalFirst = false;
    plugin.register(api, { importRouting: async () => routingCapability });
    const recall = api.toolFactory({
      agentId: AGENT_ID,
      workspaceDir,
      workspaceKey: "namespace-workspace",
      userId: "namespace-owner",
    }).find((tool) => tool.name === "memory_recall");

    const result = await recall.execute("namespace-anchor-timeout", {
      query: "what happened after the Docker setup",
    });
    assert.doesNotMatch(result.content[0].text, /memory recall failed/i);
    assert.doesNotMatch(result.content[0].text, /anchor read timed out/i);
    assert.match(result.content[0].text, /Active temporal candidate|active temporal/);
    assert.match(result.content[0].text, /Legacy temporal candidate|legacy temporal/);
    assert.deepEqual(vectorSearchCalls, { active: 1, legacy: 1 }, "only the primary vector read per namespace");
    assert.equal(readRetrievalLedger(baseDbPath).length, 1, "a successful merged recall writes one ledger entry");

    for (const stop of api.handlers.get("gateway_stop") || []) await stop();
  });
});
