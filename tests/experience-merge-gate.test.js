// 7.26.0: Store-Time-Merge unter einer Erlebnis-Stufe. Beide Speicherwege
// (memory_store und storeMemoryFromToolParams) rufen unter aware und accurate
// kein LLM zum Zusammenfuehren auf, auch wenn merging.autoApply an ist.
// Ab active und ohne Stufe laeuft das Zusammenfuehren wie bisher.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import { registerMemoryTools } from "../adapter/openclaw/register-tools.js";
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

function fixture(t, experience) {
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
    merging: { enabled: true, autoApply: true },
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
  const existing = { id: "11111111-1111-4111-8111-111111111111", agentId, text: TEXT, scope: "agent-private", status: "active" };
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
  const tool = () => factory({ ...owner, workspaceDir }).find((item) => item.name === "memory_store");
  return {
    llmCalls,
    rows,
    store: (path, params) => (path === "memory_store"
      ? tool().execute("store", params)
      : internals.storeMemoryFromToolParams({ ...owner, workspaceDir }, params)),
  };
}

const params = { text: TEXT, category: "decision", importance: 0.95, scope: "agent-private" };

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
