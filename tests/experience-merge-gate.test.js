// 7.26.0: Store-Time-Merge unter einer Erlebnis-Stufe. Beide Speicherwege
// (memory_store und storeMemoryFromToolParams) rufen unter aware und accurate
// kein LLM zum Zusammenfuehren auf, auch wenn merging.autoApply an ist.
// Ab active und ohne Stufe laeuft das Zusammenfuehren wie bisher.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";
import { MemoryDB } from "../engine/store/memory-db.js";
import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createMemoryTools } from "../engine/tools/memory-tools.js";
import { createStubHost } from "../lib/host-services.js";
import { hashEmbedder } from "./helpers/hash-embedder.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const PLUGIN = "memory-lancedb-namespaced";
const agentId = "curator";
const owner = {
  agentId,
  sessionKey: "agent:curator:telegram:default:direct:42",
  messageChannel: "telegram",
  agentAccountId: "default",
  requesterSenderId: "42",
  nativeChannelId: "42",
};
const TEXT = "We decided to publish the deployment guide every Thursday.";

function fixture(t, experience, caller = owner) {
  const stateDir = makeTempDir("xp-merge-state-");
  const workspaceDir = makeTempDir("xp-merge-ws-");
  const llmCalls = [];
  const pluginConfig = {
    baseDbPath: join(stateDir, "db"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false,
    autoRecall: false,
    neo: { enabled: false },
    gc: { enabled: false },
    obsidianBridge: { enabled: false },
    dreaming: { enabled: false },
    skillMiner: { enabled: false },
    merging: { enabled: true, autoApply: true, policy: "semantic" },
    ...(experience ? { experience } : {}),
  };
  const host = createStubHost({
    stateDir,
    logger: { warn() {}, debug() {}, info() {} },
    config: () => ({
      channels: { telegram: { allowFrom: ["42"] } },
      plugins: { entries: { [PLUGIN]: { config: pluginConfig } } },
    }),
    runtime: { llm: { async complete(params) { llmCalls.push(params); return { text: "{}", model: "test", provider: "test" }; } } },
  });
  const engine = createEngine(host, pluginConfig, { internals: { embeddings: hashEmbedder() } });
  t.after(() => engine.close());
  const internals = internalsOf(engine);
  const existing = { id: "11111111-1111-4111-8111-111111111111", agentId, sessionKey: owner.sessionKey, text: TEXT, scope: "agent-private", status: "active" };
  const rows = new Map([[existing.id, existing]]);
  const db = {
    init: async () => true,
    table: { query: () => ({ where: (where) => ({ toArray: async () => [...rows.values()].filter((row) => where.includes(`'${row.id}'`)) }) }) },
    findSimilar: async () => [],
    findMergeCandidate: async () => ({ entry: existing, score: 0.8 }),
    getById: async (id) => rows.get(id),
    store: async (row) => rows.set(row.id, row),
  };
  t.mock.method(internals.pool, "withWriteDb", async (_agent, fn) => fn(db));
  t.mock.method(internals.pool, "withAuthoritativeReadDb", async (_agent, fn) => fn(db));
  let factory;
  registerMemoryTools({
    ...internals.toolContext,
    toolFactory: createMemoryTools(internals.toolContext),
    api: { on() {}, registerTool: (registered) => { factory = registered; } },
  });
  const tool = () => factory({ ...caller, workspaceDir }).find((item) => item.name === "memory_store");
  return {
    llmCalls,
    db,
    existing,
    rows,
    store: (path, params) => (path === "memory_store"
      ? tool().execute("store", params)
      : internals.storeMemoryFromToolParams({ ...caller, workspaceDir }, params)),
  };
}

const params = { text: TEXT, category: "decision", importance: 0.9, scope: "agent-private" };

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test(`${path}: without a level the merge check runs as before`, async (t) => {
    const f = fixture(t, null);
    await f.store(path, params);
    assert.ok(f.llmCalls.length >= 1, "merge LLM was called");
  });

  test(`${path}: an empty experience block changes nothing`, async (t) => {
    const f = fixture(t, {});
    await f.store(path, params);
    assert.ok(f.llmCalls.length >= 1);
  });

  for (const level of ["aware", "accurate"]) {
    test(`${path}: ${level} makes no merge LLM call despite merging.autoApply, and stores separately`, async (t) => {
      const f = fixture(t, { level });
      const result = await f.store(path, params);
      assert.equal(f.llmCalls.length, 0);
      assert.equal(result.details?.action, "stored", JSON.stringify(result));
      assert.equal(f.rows.size, 2, "the new row was stored next to the candidate");
    });
  }

  for (const level of ["active", "alive"]) {
    test(`${path}: ${level} keeps the merge check`, async (t) => {
      const f = fixture(t, { level });
      await f.store(path, params);
      assert.ok(f.llmCalls.length >= 1);
    });
  }

  test(`${path}: a per-agent row beats the global level`, async (t) => {
    const f = fixture(t, { level: "alive", agents: { [agentId]: "aware" } });
    await f.store(path, params);
    assert.equal(f.llmCalls.length, 0);
  });
}

test("the merge projection preserves the chat binding", async () => {
  const db = {
    init: async () => true,
    _hasAnyRows: async () => true,
    _storeCandidates: MemoryDB.prototype._storeCandidates,
    vectorSearchActive: async () => [{ text: TEXT, sessionKey: owner.sessionKey, _distance: 0.1 }],
  };
  const hit = await MemoryDB.prototype.findMergeCandidate.call(db, [], 0, 1);
  assert.equal(hit.entry.sessionKey, owner.sessionKey);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test(`${path}: a duplicate confirms the action without quoting the stored card`, async (t) => {
    const f = fixture(t);
    f.existing.text = TEXT.toUpperCase();
    f.db.findSimilar = async () => [{ entry: f.existing, score: 1 }];
    const result = await f.store(path, params);
    assert.equal(result.details.action, "duplicate");
    assert.equal(result.details.id, f.existing.id);
    assert.ok(!JSON.stringify(result).includes(f.existing.text));
    assert.equal(f.rows.size, 1);
  });

  for (const [label, sessionKey] of [
    ["another direct chat", "agent:curator:telegram:default:direct:77"],
    ["another bot", "agent:curator:telegram:other:direct:42"],
    ["a group", "agent:curator:telegram:default:group:42"],
    ["an unbound legacy card", ""],
  ]) {
    test(`${path}: ignores duplicates and merge candidates from ${label}`, async (t) => {
      const f = fixture(t);
      Object.assign(f.existing, { sessionKey, sensitivity: "confidential" });
      f.db.findSimilar = async () => [{ entry: f.existing, score: 1 }];
      const result = await f.store(path, { ...params, sessionKey });
      assert.equal(result.details.action, "stored");
      assert.ok(!JSON.stringify(result).includes(f.existing.id));
      assert.equal(f.llmCalls.length, 0);
      assert.equal(f.rows.size, 2);
      assert.equal(f.rows.get(result.details.id).sessionKey, owner.sessionKey);
    });
  }

  test(`${path}: a shared direct key does not authorize another sender`, async (t) => {
    const f = fixture(t, null, { ...owner, requesterSenderId: "77" });
    f.db.findSimilar = async () => [{ entry: f.existing, score: 1 }];
    const result = await f.store(path, params);
    assert.equal(result.details.action, "stored");
    assert.equal(f.llmCalls.length, 0);
    assert.ok(!JSON.stringify(result).includes(f.existing.id));
  });

  test(`${path}: a messenger without a session cannot match an unbound card`, async (t) => {
    const f = fixture(t, null, { ...owner, sessionKey: "" });
    f.existing.sessionKey = "";
    f.db.findSimilar = async () => [{ entry: f.existing, score: 1 }];
    const result = await f.store(path, params);
    assert.equal(result.details.action, "stored");
    assert.equal(f.llmCalls.length, 0);
  });

  test(`${path}: a group never passes a private candidate to the merge model or trace`, async (t) => {
    const f = fixture(t, null, { ...owner, sessionKey: "agent:curator:telegram:default:group:123" });
    const result = await f.store(path, params);
    assert.equal(f.llmCalls.length, 0);
    assert.equal(result.details.action, "stored");
    assert.ok(!JSON.stringify(result).includes(f.existing.id));
  });
}

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  for (const [label, original, request] of [
    ["W7 expired", { expiresAt: BigInt(Date.now() - 10) }, {}],
    ["T2-11 session request", {}, { ttl: "session" }],
    ["T4-2 temporary source", { expiresAt: BigInt(Date.now() + 86400000) }, {}],
    ["T2-12 incoming core", {}, { importance: 1 }],
    ["T2-13/T4-3/B3 private to workspace", {}, { scope: "workspace" }],
  ]) test(path + " keeps separate " + label, async t => {
    const f = fixture(t);
    Object.assign(f.existing, original);
    f.db.findSimilar = async () => [{ entry: f.existing, score: 1 }];
    const result = await f.store(path, { ...params, ...request });
    assert.equal(result.details.action, "stored");
    assert.equal(f.llmCalls.length, 0);
    assert.equal(f.rows.size, 2);
  });
  test(path + " T2-12 excludes neverForget and core candidates even without a duplicate hit", async t => {
    const f = fixture(t);
    for (const fields of [{ neverForget: 1n }, { neverForget: 0, memoryClass: "core" }]) {
      Object.assign(f.existing, fields);
      assert.equal((await f.store(path, params)).details.action, "stored");
    }
    assert.equal(f.llmCalls.length, 0);
  });
}

test("T2-20 filters exact matches and fetches past ineligible neighbours", async () => {
  const db = new MemoryDB("/tmp/unused-filter", 2);
  db.init = db._hasAnyRows = async () => true;
  const rows = Array.from({ length: 1030 }, (_, id) => ({ id, text: TEXT, _distance: 0.1 }));
  const accept = hit => hit.entry.id === 1025;
  db.vectorSearchActive = async (_, n) => rows.slice(0, n);
  db.table = { query() { return this; }, where() { return this; }, toArray: async () => rows };
  assert.equal((await db.findSimilar([], TEXT, 1, accept))[0].entry.id, 1025);
  assert.equal((await db.findMergeCandidate([], 0, 1, accept)).entry.id, 1025);
});

test("U4-10 stop duplicate and merge searches after the sorted page crosses the threshold", async () => {
  const db = new MemoryDB("/tmp/unused-filter", 2);
  db.init = db._hasAnyRows = async () => true;
  const limits = [];
  let exact = 0;
  db.table = { query() { return this; }, where() { return this; }, toArray: async () => { exact++; return []; } };
  db.vectorSearchActive = async (_, n) => {
    limits.push(n);
    return Array.from({ length: n }, (_, id) => ({ id, text: "Other", _distance: 2 + id }));
  };
  assert.deepEqual(await db.findSimilar([], TEXT, 0.95), []);
  assert.deepEqual(await db.findSimilar([], TEXT, 0.95, () => true), []);
  assert.equal(await db.findMergeCandidate([], 0.8, 0.95), null);
  assert.deepEqual(limits, [16, 16, 16]);
  assert.equal(exact, 1);
});

test("U4-10 equal-score neighbours still expand past an ineligible first page", async () => {
  const db = new MemoryDB("/tmp/unused-filter", 2);
  db.init = db._hasAnyRows = async () => true;
  db.table = { query() { return this; }, where() { return this; }, toArray: async () => [] };
  db.vectorSearchActive = async (_, n) => Array.from({ length: n }, (_, id) => ({ id, text: "Other", _distance: 0.25 }));
  const accept = hit => hit.entry.id === 17;
  assert.equal((await db.findSimilar([], TEXT, 0.8, accept))[0].entry.id, 17);
  assert.equal((await db.findMergeCandidate([], 0.8, 0.95, accept)).entry.id, 17);
});

test("U2-20 stops at a low scoring page and reuses it for merge", async () => {
  const db = new MemoryDB("/tmp/unused-filter", 2);
  db.init = db._hasAnyRows = async () => true;
  let calls = 0;
  db.vectorSearchActive = async (_, n) => { calls++; return Array(n).fill({ _distance: 99 }); };
  const page = {};
  assert.deepEqual(await db.findSimilar([], TEXT, .95, null, page), []);
  assert.equal(await db.findMergeCandidate([], .8, .95, null, page), null);
  assert.equal(calls, 1);
});

for (const path of ["memory_store", "storeMemoryFromToolParams"]) {
  test(path + " T2-20 skips disjoint and contradictory neighbours before limiting", async t => {
    const f = fixture(t);
    f.db.findMergeCandidate = async (_, low, high, accept) => {
      assert.equal(accept({ entry: { ...f.existing, validUntil: 1000n } }), false);
      assert.equal(accept({ entry: { ...f.existing, text: TEXT + " Never." } }), false);
      assert.equal(accept({ entry: f.existing }), true);
      return { entry: f.existing, score: .8 };
    };
    await f.store(path, { ...params, validFrom: "2020-01-01" });
    assert.ok(f.llmCalls.length);
  });
}
