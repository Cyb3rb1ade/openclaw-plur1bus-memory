import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { withTimeout } from "../lib/with-timeout.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const VECTOR_DIM = 384;
// Capture fails closed without the host incognito classifier (since the
// incognito fix); every ordinary-capture fixture needs a classifier stub,
// or the turn is skipped before embedding and the batch/abort tests wait
// on an embed that never starts.
const CLASSIFIED_HOST = Object.freeze({ importRouting: async () => ({ isIncognitoSessionKey: () => false }) });

function makeVector(offset = 0) {
  const vec = Array(VECTOR_DIM).fill(0.1);
  vec[0] = 0.1 + offset;
  return vec;
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeMockApi(baseDbPath, overrides = {}) {
  const handlers = {};
  const services = [];
  return {
    pluginConfig: {
      baseDbPath,
      embedding: { provider: "local-transformers", local: { dimensions: VECTOR_DIM } },
      merging: { enabled: false },
      duplicateThreshold: 0.9,
      obsidianBridge: { enabled: false },
      autoCapture: true,
      autoRecall: false,
      neo: { enabled: false },
      gc: { enabled: false },
      ...overrides,
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    resolvePath: (p) => p,
    registerCommand() {},
    registerTool() {},
    on(event, fn) {
      handlers[event] = handlers[event] || [];
      handlers[event].push(fn);
    },
    async emit(event, ...args) {
      const results = [];
      for (const fn of handlers[event] || []) {
        const result = await fn(...args);
        // Lifecycle hooks have no result; retain only returned hook outcomes.
        if (result !== undefined) results.push(result);
      }
      return results;
    },
    registerService(service) {
      services.push(service);
    },
    async shutdown() {
      await this.emit("gateway_stop");
      await Promise.all(services.map((service) => service?.stop?.()));
    },
  };
}

function trackApi(t, api) {
  t.after(async () => {
    await api.shutdown();
  });
  return api;
}

function emptyQueryTable() {
  const builder = {
    where() { return builder; },
    limit() { return builder; },
    async toArray() { return []; },
  };
  return { query: () => builder };
}

async function loadFreshPlugin() {
  // Frische Modulinstanz für jeden Test, damit register() isoliert läuft.
  const { default: plugin } = await import(`../index.js?test=${Date.now()}`);
  return plugin;
}

async function loadFreshPluginModule() {
  return import(`../index.js?b3-test=${Date.now()}`);
}

describe("auto-capture uses embedBatch when available", () => {
  let basePath;
  let openclawHome;
  let originalOpenClawHome;
  let originalEmbedBatch;
  let originalEmbed;

  before(() => {
    // The epistemic cutoff lives beside the DB path.
    basePath = join(makeTempDir("plur1bus-auto-capture-batch-"), "db");
    originalOpenClawHome = process.env.OPENCLAW_HOME;
    openclawHome = makeTempDir("openclaw-test-");
    process.env.OPENCLAW_HOME = openclawHome;
    const archiveDir = join(openclawHome, ".openclaw", "memory", "_archive");
    mkdirSync(archiveDir, { recursive: true });
    originalEmbedBatch = LocalTransformersEmbeddingProvider.prototype.embedBatch;
    originalEmbed = LocalTransformersEmbeddingProvider.prototype.embed;
  });

  after(() => {
    LocalTransformersEmbeddingProvider.prototype.embedBatch = originalEmbedBatch;
    LocalTransformersEmbeddingProvider.prototype.embed = originalEmbed;
    try { rmSync(basePath, { recursive: true, force: true }); } catch {}
    try { rmSync(openclawHome, { recursive: true, force: true }); } catch {}
    if (originalOpenClawHome === undefined) {
      delete process.env.OPENCLAW_HOME;
    } else {
      process.env.OPENCLAW_HOME = originalOpenClawHome;
    }
  });

  it("calls embedBatch with captured texts", async (t) => {
    const batchCalls = [];
    const individualCalls = [];

    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function mockedEmbedBatch(texts) {
      batchCalls.push(texts);
      return texts.map((_, i) => makeVector(i * 0.01));
    };
    LocalTransformersEmbeddingProvider.prototype.embed = async function mockedEmbed(text) {
      individualCalls.push(text);
      return makeVector(0.99);
    };

    const plugin = await loadFreshPlugin();
    const api = trackApi(t, makeMockApi(basePath));
    plugin.register(api, CLASSIFIED_HOST);

    const event = {
      success: true,
      turnId: "turn-1",
      sessionKey: "agent:main:main",
      messages: [
        { role: "user", content: "I prefer dark mode and two spaces indentation." },
        { role: "assistant", content: "Noted, I will remember that preference." },
      ],
    };
    const ctx = { agentId: "main", workspaceDir: basePath };

    await api.emit("agent_end", event, ctx);

    assert.ok(batchCalls.length > 0, "embedBatch should have been called during auto-capture");
    const firstBatch = batchCalls[0];
    assert.ok(firstBatch.some((t) => t.includes("dark mode")), "batch should include captured user text");
    assert.strictEqual(individualCalls.length, 0, "individual embed should not be needed when embedBatch succeeds");
  });

  it("skips incognito agent_end before embedding or durable storage", async (t) => {
    let embedCalls = 0;
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function forbiddenIncognitoEmbed() {
      embedCalls += 1;
      throw new Error("incognito capture must not embed");
    };

    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    let storeCalls = 0;
    pluginModule.MemoryDB.prototype.store = async function forbiddenIncognitoStore(...args) {
      storeCalls += 1;
      return originalStore.apply(this, args);
    };
    t.after(() => {
      pluginModule.MemoryDB.prototype.store = originalStore;
    });

    const api = trackApi(t, makeMockApi(basePath));
    pluginModule.default.register(api, {
      importRouting: async () => ({
        isIncognitoSessionKey: (value) => value === "agent:incognito-agent:dashboard:incognito-review",
      }),
    });

    await api.emit("agent_end", {
      success: true,
      turnId: "turn-incognito",
      sessionKey: "agent:incognito-agent:dashboard:incognito-review",
      messages: [{ role: "user", content: "This incognito detail must never be stored." }],
    }, { agentId: "incognito-agent", workspaceDir: basePath });

    assert.equal(embedCalls, 0);
    assert.equal(storeCalls, 0);
  });

  it("fails closed before capture when the host incognito classifier is unavailable", async (t) => {
    let embedCalls = 0;
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function forbiddenUnclassifiedEmbed() {
      embedCalls += 1;
      throw new Error("unclassified capture must not embed");
    };

    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    let storeCalls = 0;
    pluginModule.MemoryDB.prototype.store = async function forbiddenUnclassifiedStore(...args) {
      storeCalls += 1;
      return originalStore.apply(this, args);
    };
    t.after(() => {
      pluginModule.MemoryDB.prototype.store = originalStore;
    });

    const api = trackApi(t, makeMockApi(basePath));
    pluginModule.default.register(api, {
      importRouting: async () => {
        throw new Error("routing import unavailable");
      },
    });

    await api.emit("agent_end", {
      success: true,
      turnId: "turn-unclassified",
      sessionKey: "agent:unclassified-agent:main",
      messages: [{ role: "user", content: "This unclassified detail must not reach storage." }],
    }, { agentId: "unclassified-agent", workspaceDir: basePath });

    assert.equal(embedCalls, 0);
    assert.equal(storeCalls, 0);
  });

  it("keeps ordinary agent_end capture enabled after successful classification", async (t) => {
    let embedCalls = 0;
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function classifiedNormalEmbed(texts) {
      embedCalls += 1;
      return texts.map((_, index) => makeVector(index * 0.01));
    };

    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    let storeCalls = 0;
    pluginModule.MemoryDB.prototype.store = async function trackedClassifiedStore(...args) {
      storeCalls += 1;
      return originalStore.apply(this, args);
    };
    t.after(() => {
      pluginModule.MemoryDB.prototype.store = originalStore;
    });

    const api = trackApi(t, makeMockApi(basePath));
    pluginModule.default.register(api, {
      importRouting: async () => ({ isIncognitoSessionKey: () => false }),
    });

    await api.emit("agent_end", {
      success: true,
      turnId: "turn-classified-normal",
      sessionKey: "agent:classified-agent:main",
      messages: [{ role: "user", content: "Remember this ordinary classified session detail." }],
    }, { agentId: "classified-agent", workspaceDir: basePath });

    assert.ok(embedCalls > 0);
    assert.ok(storeCalls > 0);
  });

  it("still captures a turn that carries no session key at all", async (t) => {
    // The host declares sessionKey as optional on most surfaces, and a turn
    // without one cannot be an incognito session. Dropping it would silently
    // disable capture, so it must be stored, not skipped.
    let embedCalls = 0;
    let classifierCalls = 0;
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function keylessEmbed(texts) {
      embedCalls += 1;
      return texts.map((_, index) => makeVector(index * 0.01));
    };

    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    let storeCalls = 0;
    pluginModule.MemoryDB.prototype.store = async function trackedKeylessStore(...args) {
      storeCalls += 1;
      return originalStore.apply(this, args);
    };
    t.after(() => {
      pluginModule.MemoryDB.prototype.store = originalStore;
    });

    const api = trackApi(t, makeMockApi(basePath));
    pluginModule.default.register(api, {
      importRouting: async () => ({
        isIncognitoSessionKey: () => {
          classifierCalls += 1;
          return false;
        },
      }),
    });

    await api.emit("agent_end", {
      success: true,
      turnId: "turn-without-session-key",
      messages: [{ role: "user", content: "Remember this keyless session detail." }],
    }, { agentId: "keyless-agent", workspaceDir: basePath });

    assert.ok(embedCalls > 0, "a keyless turn must still be embedded");
    assert.ok(storeCalls > 0, "a keyless turn must still be stored");
    assert.equal(classifierCalls, 0, "there is no key to classify");
  });

  it("falls back to individual embed when embedBatch is not available", async (t) => {
    const individualCalls = [];

    LocalTransformersEmbeddingProvider.prototype.embedBatch = undefined;
    LocalTransformersEmbeddingProvider.prototype.embed = async function mockedEmbed(text) {
      individualCalls.push(text);
      return makeVector(0.99);
    };

    const plugin = await loadFreshPlugin();
    const api = trackApi(t, makeMockApi(basePath));
    plugin.register(api, CLASSIFIED_HOST);

    const event = {
      success: true,
      turnId: "turn-2",
      sessionKey: "agent:main:main",
      messages: [
        { role: "user", content: "My favorite color is blue." },
      ],
    };
    const ctx = { agentId: "main", workspaceDir: basePath };

    await api.emit("agent_end", event, ctx);

    assert.ok(individualCalls.length > 0, "individual embed should be used as fallback");
    assert.ok(individualCalls.some((t) => t.includes("blue")), "individual embed should include captured text");
  });

  it("checks abort after a late batch embed and performs no durable capture write", async (t) => {
    const batchStarted = deferred();
    const batchGate = deferred();
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function slowBatch(texts) {
      batchStarted.resolve();
      await batchGate.promise;
      return texts.map((_, index) => makeVector(index * 0.01));
    };

    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    let storeCalls = 0;
    pluginModule.MemoryDB.prototype.store = async function trackedStore(...args) {
      storeCalls += 1;
      return originalStore.apply(this, args);
    };
    t.after(() => {
      batchGate.resolve();
      pluginModule.MemoryDB.prototype.store = originalStore;
    });

    const api = trackApi(t, makeMockApi(basePath, {
      runtime: { captureTimeoutMs: 20, maxConcurrentCapturePerAgent: 1 },
    }));
    pluginModule.default.register(api, CLASSIFIED_HOST);
    const event = {
      success: true,
      turnId: "turn-b3-abort",
      sessionKey: "agent:abort-agent:main",
      messages: [{ role: "user", content: "Remember this delayed batch capture must stop after timeout." }],
    };

    const timers = new Map();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 20) return schedule(callback, ms, ...args);
      timers.set(ms, callback);
      return { unref() {} };
    });

    const emitted = api.emit("agent_end", event, { agentId: "abort-agent", workspaceDir: basePath });
    await Promise.race([batchStarted.promise, emitted.then(() => assert.fail("capture ended before embedBatch"))]);
    timers.get(20)();
    const results = await emitted;
    assert.deepEqual(results, [{ ok: false, timedOut: true, background: false }],
      "the hook should return exactly its prompt timeout result");

    batchGate.resolve();
    await new Promise((resolve) => setImmediate(resolve));
    await sleep(50);
    assert.equal(storeCalls, 0, "an abort observed after embedding must stop before the durable store boundary");
  });

  it("retains the same-agent capture slot until a timed-out store really settles", async (t) => {
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function mockedEmbedBatch(texts) {
      return texts.map((_, index) => makeVector(index * 0.01));
    };

    const firstStoreGate = deferred();
    const secondStoreGate = deferred();
    const firstStoreStarted = deferred();
    const secondStoreStarted = deferred();
    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    const originalSearch = pluginModule.MemoryDB.prototype.search;
    let firstStoreCalls = 0;
    let secondStoreCalls = 0;
    let rawActive = 0;
    let rawMaxActive = 0;
    let firstRun;
    let secondRun;

    pluginModule.MemoryDB.prototype.store = function controlledTimedStore(entry) {
      const firstTurn = entry?.sourceTurnId === "turn-b3-store-timeout-1";
      const secondTurn = entry?.sourceTurnId === "turn-b3-store-timeout-2";
      if (!firstTurn && !secondTurn) throw new Error("unexpected capture turn in settlement test");
      if (firstTurn) firstStoreCalls += 1;
      if (secondTurn) secondStoreCalls += 1;
      const gate = firstTurn ? firstStoreGate : secondStoreGate;
      const started = firstTurn ? firstStoreStarted : secondStoreStarted;
      const rawStore = (async () => {
        rawActive += 1;
        rawMaxActive = Math.max(rawMaxActive, rawActive);
        started.resolve();
        try {
          await gate.promise;
        } finally {
          rawActive -= 1;
        }
      })();
      return firstTurn ? withTimeout(rawStore, 20, "MemoryDB.store") : rawStore;
    };
    pluginModule.MemoryDB.prototype.search = async function emptyDedupSearch() {
      return [];
    };
    t.after(async () => {
      firstStoreGate.resolve();
      secondStoreGate.resolve();
      await Promise.allSettled([firstRun, secondRun].filter(Boolean));
      pluginModule.MemoryDB.prototype.store = originalStore;
      pluginModule.MemoryDB.prototype.search = originalSearch;
    });

    const api = trackApi(t, makeMockApi(basePath, {
      runtime: { captureTimeoutMs: 500, maxConcurrentCapturePerAgent: 1 },
    }));
    pluginModule.default.register(api, CLASSIFIED_HOST);
    const ctx = { agentId: "capture-settlement-agent", workspaceDir: basePath };
    const timers = new Map();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 500 && ms !== 20) return schedule(callback, ms, ...args);
      timers.set(ms, callback);
      return { unref() {} };
    });
    firstRun = api.emit("agent_end", {
      success: true,
      turnId: "turn-b3-store-timeout-1",
      sessionKey: "agent:capture-settlement-agent:main",
      messages: [{ role: "user", content: "Remember this first capture while its raw store remains deliberately active." }],
    }, ctx);
    await Promise.race([firstStoreStarted.promise, firstRun.then(() => assert.fail("capture ended before store"))]);
    timers.get(20)();
    await new Promise((resolve) => setImmediate(resolve));

    secondRun = api.emit("agent_end", {
      success: true,
      turnId: "turn-b3-store-timeout-2",
      sessionKey: "agent:capture-settlement-agent:main",
      messages: [{ role: "user", content: "Remember this second capture only after the first raw store has settled." }],
    }, ctx);

    timers.get(500)();
    const firstResults = await firstRun;
    const secondStartedBeforeSettlement = await Promise.race([
      secondStoreStarted.promise.then(() => true),
      sleep(50).then(() => false),
    ]);
    assert.equal(secondStartedBeforeSettlement, false, "the second capture must not reach its store before first settlement");
    assert.equal(firstStoreCalls, 1, "the first turn must have exactly one active raw store");
    assert.equal(secondStoreCalls, 0, "a second same-agent capture must remain queued while the first raw store is active");
    assert.equal(rawActive, 1);
    assert.equal(rawMaxActive, 1);
    assert.deepEqual(firstResults, [{ ok: false, timedOut: true, background: false }],
      "the scheduler should return exactly its prompt timeout result");

    firstStoreGate.resolve();
    await Promise.race([secondStoreStarted.promise, secondRun.then(() => assert.fail("capture ended before second store"))]);
    assert.equal(rawMaxActive, 1, "same-agent raw capture mutations must never overlap");
    secondStoreGate.resolve();
    const secondResults = await secondRun;
    assert.deepEqual(secondResults, [{ ok: true, background: false }],
      "the queued capture should return exactly one successful result after settlement");
  });

  it("retains the same-agent capture slot through a timed-out reminder store", async (t) => {
    LocalTransformersEmbeddingProvider.prototype.embedBatch = async function mockedEmbedBatch(texts) {
      return texts.map((_, index) => makeVector(index * 0.01));
    };
    const originalEmbedQuery = LocalTransformersEmbeddingProvider.prototype.embedQuery;
    LocalTransformersEmbeddingProvider.prototype.embedQuery = async function mockedEmbedQuery() {
      return makeVector(0.2);
    };

    const reminderGate = deferred();
    const secondStoreGate = deferred();
    const reminderStarted = deferred();
    const secondStoreStarted = deferred();
    const pluginModule = await loadFreshPluginModule();
    const originalStore = pluginModule.MemoryDB.prototype.store;
    const originalSearch = pluginModule.MemoryDB.prototype.search;
    let firstNormalStoreCalls = 0;
    let secondStoreCalls = 0;
    let trackedActive = 0;
    let trackedMaxActive = 0;
    let firstRun;
    let secondRun;

    pluginModule.MemoryDB.prototype.store = function controlledReminderStore(entry) {
      if (entry?.sourceTurnId === "turn-b3-reminder-timeout-2") {
        secondStoreCalls += 1;
        const rawSecondStore = (async () => {
          trackedActive += 1;
          trackedMaxActive = Math.max(trackedMaxActive, trackedActive);
          secondStoreStarted.resolve();
          try {
            await secondStoreGate.promise;
          } finally {
            trackedActive -= 1;
          }
        })();
        return rawSecondStore;
      }

      if (entry?.memoryKind !== "reminder") {
        if (entry?.sourceTurnId !== "turn-b3-reminder-timeout-1") {
          throw new Error("unexpected capture turn in reminder settlement test");
        }
        firstNormalStoreCalls += 1;
        this.table = emptyQueryTable();
        return Promise.resolve();
      }

      const rawReminderStore = (async () => {
        trackedActive += 1;
        trackedMaxActive = Math.max(trackedMaxActive, trackedActive);
        reminderStarted.resolve();
        try {
          await reminderGate.promise;
        } finally {
          trackedActive -= 1;
        }
      })();
      return withTimeout(rawReminderStore, 20, "MemoryDB.store:reminder");
    };
    pluginModule.MemoryDB.prototype.search = async function emptyDedupSearch() {
      return [];
    };
    t.after(async () => {
      reminderGate.resolve();
      secondStoreGate.resolve();
      await Promise.allSettled([firstRun, secondRun].filter(Boolean));
      pluginModule.MemoryDB.prototype.store = originalStore;
      pluginModule.MemoryDB.prototype.search = originalSearch;
      LocalTransformersEmbeddingProvider.prototype.embedQuery = originalEmbedQuery;
    });

    const api = trackApi(t, makeMockApi(basePath, {
      runtime: { captureTimeoutMs: 500, maxConcurrentCapturePerAgent: 1 },
    }));
    pluginModule.default.register(api, CLASSIFIED_HOST);
    const ctx = { agentId: "reminder-settlement-agent", workspaceDir: basePath };
    const timers = new Map();
    const schedule = globalThis.setTimeout;
    t.mock.method(globalThis, "setTimeout", (callback, ms, ...args) => {
      if (ms !== 500 && ms !== 20) return schedule(callback, ms, ...args);
      timers.set(ms, callback);
      return { unref() {} };
    });
    firstRun = api.emit("agent_end", {
      success: true,
      turnId: "turn-b3-reminder-timeout-1",
      sessionKey: "agent:reminder-settlement-agent:main",
      messages: [{ role: "user", content: "Let's check in 30 minutes, please review this timeout boundary." }],
    }, ctx);
    await Promise.race([reminderStarted.promise, firstRun.then(() => assert.fail("capture ended before reminder"))]);
    timers.get(20)();
    await new Promise(resolve => setImmediate(resolve));

    secondRun = api.emit("agent_end", {
      success: true,
      turnId: "turn-b3-reminder-timeout-2",
      sessionKey: "agent:reminder-settlement-agent:main",
      messages: [{ role: "user", content: "Remember this next capture only after the reminder write has settled." }],
    }, ctx);

    timers.get(500)();
    const firstResults = await firstRun;
    assert.ok(firstNormalStoreCalls >= 1, "the first turn must reach its normal memory store before the reminder");
    assert.equal(secondStoreCalls, 0, "the next same-agent capture must remain queued behind the reminder mutation");
    assert.equal(trackedActive, 1);
    assert.equal(trackedMaxActive, 1);
    assert.deepEqual(firstResults, [{ ok: false, timedOut: true, background: false }],
      "a pending reminder mutation should return exactly its prompt timeout result");

    reminderGate.resolve();
    await Promise.race([secondStoreStarted.promise, secondRun.then(() => assert.fail("capture ended before store"))]);
    assert.equal(trackedMaxActive, 1, "a reminder write must not overlap the next capture mutation");
    secondStoreGate.resolve();
    const secondResults = await secondRun;
    assert.deepEqual(secondResults, [{ ok: true, background: false }],
      "the next capture should return exactly one successful result after reminder settlement");
  });

  it("captures a short accepted reminder offer through agent_end only once", async (t) => {
    const pluginModule = await loadFreshPluginModule();
    const saved = [];
    const requests = [];
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedQuery", async () => makeVector());
    t.mock.method(pluginModule.MemoryDB.prototype, "store", async (row) => {
      saved.push(row);
    });
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const { state, questions } = JSON.parse(init.body);
      requests.push(JSON.parse(state));
      const answers = Object.fromEntries(Object.keys(questions).map((id) => {
        if (questions[id].type === "noul") return [id, { type: "noul", noul: id === "plan" ? 0 : 0.9 }];
        const choice = id === "source" ? "offer_delay" : "none";
        return [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }];
      }));
      return Response.json({ answers });
    });
    const api = trackApi(t, makeMockApi(basePath, { reminders: { jev: { apiKey: "fixture-key" } } }));
    pluginModule.default.register(api, CLASSIFIED_HOST);
    const timestamp = Date.parse("2026-04-04T08:13:52.375Z");
    const agentId = "short-reminder-agent";
    const sessionKey = `agent:${agentId}:telegram:default:direct:42`;
    const ctx = { agentId, workspaceDir: basePath, sessionKey };
    const event = {
      success: true, turnId: "short-reminder-turn", sessionKey,
      messages: [{ role: "assistant", content: "In two hours?" }, { role: "user", content: "Yes!", timestamp }],
    };
    await api.emit("agent_end", event, ctx, { provedUserPrincipal: "telegram:default:42" });
    await api.emit("agent_end", structuredClone(event), ctx, { provedUserPrincipal: "telegram:default:42" });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].previous_assistant_message, "In two hours?");
    assert.equal(saved.length, 1);
    assert.equal(saved[0].memoryKind, "reminder");
    assert.equal(saved[0].remindAt, timestamp + 2 * 60 * 60_000);
    assert.equal(saved[0].sessionKey, sessionKey);
    assert.equal(saved[0].ownerUserId, "telegram:default:42");
  });

  it("saves an unsure Telegram question before sending it through the adapter after capture", async (t) => {
    const pluginModule = await loadFreshPluginModule();
    const writes = [];
    const outbound = [];
    const interactive = [];
    const logs = [];
    const committing = deferred();
    const commit = deferred();
    t.after(() => commit.resolve());
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedQuery", async () => makeVector());
    t.mock.method(LocalTransformersEmbeddingProvider.prototype, "embedBatch", async texts => texts.map(() => makeVector()));
    t.mock.method(pluginModule.MemoryDB.prototype, "store", async row => {
      if (row.memoryKind !== "reminder") return;
      committing.resolve();
      await commit.promise;
      writes.push(row);
    });
    t.mock.method(globalThis, "fetch", async (_url, init) => {
      const { questions } = JSON.parse(init.body);
      const answers = Object.fromEntries(Object.keys(questions).map(id => {
        if (questions[id].type === "noul") return [id, { type: "noul", noul: id === "asks" ? 0.9 : 0 }];
        const choice = id === "source" ? "message" : id === "day" ? "past" : "none";
        return [id, { type: "choice", choice, confidence: 1, probabilities: { [choice]: 1 } }];
      }));
      return Response.json({ answers });
    });

    const agentId = "question-fixture-agent";
    const sessionKey = `agent:${agentId}:telegram:fixture-bot:direct:42`;
    const api = trackApi(t, makeMockApi(basePath, {
      language: "de", reminders: { jev: { apiKey: "fixture-key" } },
    }));
    const collectReminderLog = line => { if (line.startsWith("plur1bus-reminder:")) logs.push(line); };
    api.logger.warn = collectReminderLog;
    api.logger.info = collectReminderLog;
    api.config = { bindings: [{ agentId, match: { channel: "telegram", accountId: "fixture-bot" } }] };
    api.registerInteractiveHandler = registration => interactive.push(registration);
    api.runtime = { channel: { outbound: { loadAdapter: async channel => {
      assert.equal(channel, "telegram");
      return { sendPayload: async args => {
        assert.equal(writes.length, 1);
        outbound.push(args);
      } };
    } } } };
    pluginModule.default.register(api, CLASSIFIED_HOST);
    const namespaces = interactive.filter(entry => entry.channel === "telegram").map(entry => entry.namespace);
    assert.equal(new Set(namespaces).size, namespaces.length, "each Telegram namespace has a single owner");
    assert.ok(namespaces.includes("plurr"));
    assert.ok(namespaces.includes("plurq"));
    const ctx = { agentId, workspaceDir: basePath, sessionKey };
    const event = {
      success: true, turnId: "question-fixture-turn", sessionKey,
      messages: [
        { role: "user", content: "Bitte erinnere mich an den blauen Helm.", timestamp: Date.now() },
        { role: "assistant", content: "Ich habe die Bitte verstanden." },
      ],
    };
    const opts = { provedUserPrincipal: channelIdentityUserPrincipal("telegram", "42", "fixture-bot") };
    const captured = api.emit("agent_end", event, ctx, opts);
    await Promise.race([committing.promise, captured.then(result => assert.fail(`Capture did not save a question: ${JSON.stringify({ result, logs })}`))]);
    assert.equal(outbound.length, 0);
    commit.resolve();
    await captured;
    await api.emit("agent_end", structuredClone(event), ctx, opts);

    assert.equal(writes.length, 1);
    assert.equal(writes[0].reminderStatus, "pending_confirmation");
    assert.equal(writes[0].remindAt, 0);
    assert.equal(writes[0].sessionKey, sessionKey);
    assert.equal(writes[0].ownerUserId, opts.provedUserPrincipal);
    assert.equal(outbound.length, 1);
    assert.deepEqual([outbound[0].to, outbound[0].accountId], ["42", "fixture-bot"]);
    assert.deepEqual(outbound[0].payload.channelData.telegram.buttons[0].map(button => button.text), ["In 1 Std.", "Morgen 9:00", "Nein"]);
  });
});
