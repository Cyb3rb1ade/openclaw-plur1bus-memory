import test from "node:test";
import assert from "node:assert/strict";

import { SCENARIOS } from "./fixtures/golden-prefix/scenarios.js";
import { runScenario } from "./helpers/golden-prefix-driver.js";
import { setEmotionConfig } from "../lib/emotion.js";

const basic = SCENARIOS.find((s) => s.name === "recall-basic");

function countingReranker() {
  const calls = [];
  return {
    calls,
    reranker: {
      async rerank(query, docs) {
        calls.push(docs.length);
        return docs.map((_, index) => ({ index, score: 1 - index / 10 }));
      },
      docCharLimit: () => 0,
    },
  };
}

async function rerankCalls(config) {
  const probe = countingReranker();
  await runScenario({ ...basic, config: { reranker: { enabled: true, provider: "cohere" }, ...config } }, { internals: { reranker: probe.reranker } });
  return probe.calls.length;
}

test("recall: without an experience block the reranker runs as before", async () => {
  assert.ok(await rerankCalls({}) >= 1);
});

test("recall: aware skips the reranker call, accurate and alive keep it", async () => {
  assert.equal(await rerankCalls({ experience: { level: "aware" } }), 0);
  assert.ok(await rerankCalls({ experience: { level: "accurate" } }) >= 1);
  assert.ok(await rerankCalls({ experience: { level: "alive" } }) >= 1);
});

test("recall: aware reads the mood of a message without an LLM", async () => {
  const llmCalls = async (config) => {
    let calls = 0;
    const callLlm = async () => { calls += 1; return '{"primary_emotion":"neutral","intensity":0.1,"confidence":0.9}'; };
    await runScenario({ ...basic, config: { emotion: { t3: { enabled: true } }, ...config } }, { prepare: () => setEmotionConfig({ tier: "auto", t3: { enabled: true, callLlm } }) });
    return calls;
  };
  try {
    assert.equal(await llmCalls({ experience: { level: "aware" } }), 0);
    assert.equal(await llmCalls({ experience: { level: "accurate" } }), 0);
    assert.ok(await llmCalls({ experience: { level: "active" } }) >= 1);
    assert.ok(await llmCalls({}) >= 1, "no level: as before");
  } finally {
    setEmotionConfig({ tier: "auto", t3: { enabled: false } });
  }
});

test("recall: a per-agent row beats the global level", async () => {
  assert.equal(await rerankCalls({ experience: { level: "alive", agents: { "golden-agent": "aware" } } }), 0);
  assert.ok(await rerankCalls({ experience: { level: "aware", agents: { "golden-agent": "accurate" } } }) >= 1);
  assert.ok(await rerankCalls({ experience: { level: "aware", agents: { other: "aware" } } }) === 0);
});

test("recall: an empty experience block leaves the prompt byte-identical", async () => {
  const plain = await runScenario(basic);
  const withEmpty = await runScenario({ ...basic, config: { ...basic.config, experience: {} } });
  assert.equal(withEmpty, plain);
});

import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { registerAfterthoughtActivityHooks } from "../adapter/openclaw/afterthought-hooks.js";
import { createPostTurnWorkers } from "../engine/capture/post-turn-work.js";
import { createJevEmotionRuntime, createSharedJevEmotionalPool, jevEmotionAgentIds } from "../lib/jevEmotionRuntime.js";
import { createExperienceGate } from "../lib/setup/experience-levels.js";

const gateFor = (raw, cfg = raw) => createExperienceGate({ cfg, readRaw: () => raw });

function jobCtxFor(agentId, cronInternal = false) {
  const skips = [];
  return {
    skips,
    ctx: {
      input: { commandCtx: { agentId }, memoryCtx: {}, cronInternal, id: "", tokens: [] },
      skip: (reason, reply) => { skips.push(reason); return reply; },
    },
  };
}

test("jobs: a level below the job's level skips with experience-level, without work", async () => {
  const cfg = { dailyConsolidation: { enabled: true } };
  const run = createInternalJobBodies({ cfg, formatJsonCommandResult: (v) => JSON.stringify(v), experienceGate: gateFor({ experience: { level: "accurate" } }) });
  const probe = jobCtxFor("main");
  const reply = await run("emotion-refine", probe.ctx);
  assert.deepEqual(probe.skips, ["experience-level"]);
  assert.match(reply, /experience-level/);
  const afterthought = jobCtxFor("main", true);
  const silent = await createInternalJobBodies({ cfg, formatJsonCommandResult: String, experienceGate: gateFor({ experience: { level: "active" } }) })("afterthought", afterthought.ctx);
  assert.deepEqual(afterthought.skips, ["experience-level"]);
  assert.deepEqual(silent, { text: "NO_REPLY" }, "a cron skip delivers nothing to a chat");
});

test("jobs: without a level the job body runs its own checks", async () => {
  const cfg = { dailyConsolidation: { enabled: false } };
  const probe = jobCtxFor("main");
  await createInternalJobBodies({ cfg, formatJsonCommandResult: String, experienceGate: gateFor({}) })("consolidate-daily", probe.ctx);
  assert.deepEqual(probe.skips, ["dailyConsolidation_disabled"]);
});

test("jobs: the level is per agent and embedding-drain is never gated", async () => {
  const gate = gateFor({ experience: { level: "alive", agents: { quiet: "aware" } } });
  assert.equal(gate.job("quiet", "emotion-refine"), false);
  assert.equal(gate.job("quiet", "consolidate-daily"), true, "Neo maintenance is level independent");
  assert.equal(gate.job("quiet", "embedding-drain"), true);
  assert.equal(gate.job("quiet", "gc-run"), true);
  assert.equal(gate.job("other", "consolidate-daily"), true);
});

test("jobs: consolidate-daily is not skipped for aware or accurate; only its LLM parts follow the level", async () => {
  for (const level of ["aware", "accurate"]) {
    const cfg = { dailyConsolidation: { enabled: false } };
    const probe = jobCtxFor("main");
    const gate = gateFor({ experience: { level } });
    await createInternalJobBodies({ cfg, formatJsonCommandResult: String, experienceGate: gate })("consolidate-daily", probe.ctx);
    assert.deepEqual(probe.skips, ["dailyConsolidation_disabled"], level);
    assert.equal(gate.enabled("main", "dailyConsolidation", true), false, level);
    assert.equal(gate.enabled("main", "merging", true), false, level);
  }
  const active = gateFor({ experience: { level: "active" } });
  assert.equal(active.enabled("main", "dailyConsolidation", true) && active.enabled("main", "merging", true), true);
});

test("afterthought: observation stops for an agent whose level lacks it", async () => {
  const handlers = [];
  const observed = [];
  const hooksFor = (raw) => {
    handlers.length = 0;
    registerAfterthoughtActivityHooks({
      api: { on: (name, fn) => handlers.push([name, fn]), logger: {} },
      observe: async (_dir, entry) => { observed.push(entry.phase); },
      classifyIncognito: async () => false,
      experienceGate: gateFor(raw),
    });
  };
  const ctx = { workspaceDir: "/w", sessionKey: "agent:a:s", agentId: "a", sessionId: "s1" };
  const event = { prompt: "hello", sessionKey: "agent:a:s" };
  hooksFor({ experience: { level: "active" } });
  await handlers.find(([n]) => n === "before_prompt_build")[1](event, ctx);
  assert.deepEqual(observed, []);
  hooksFor({ experience: { level: "alive" } });
  await handlers.find(([n]) => n === "before_prompt_build")[1](event, ctx);
  assert.deepEqual(observed, ["start"]);
  hooksFor({});
  await handlers.find(([n]) => n === "before_prompt_build")[1](event, ctx);
  assert.deepEqual(observed, ["start", "start"]);
});

test("capture post-turn: episode extraction makes no LLM call at aware", async () => {
  const turns = [
    { role: "user", content: "Wir planen die Migration der Datenbank am Montag.", createdAt: "2026-01-01T10:00:00.000Z" },
    { role: "assistant", content: "Verstanden, Montag.", createdAt: "2026-01-01T10:01:00.000Z" },
    { role: "user", content: "Danach testen wir den Rollback.", createdAt: "2026-01-01T10:02:00.000Z" },
    { role: "assistant", content: "Okay.", createdAt: "2026-01-01T10:03:00.000Z" },
  ];
  const run = async (raw) => {
    let llmCalls = 0;
    const workers = createPostTurnWorkers({
      embeddings: {}, mergingEnabled: true, skillMinerEnabled: false,
      callLlm: async () => { llmCalls += 1; return { text: "[]" }; },
      logger: {}, cfg: {}, emotionalPool: { describe: () => null },
      episodeExtractionLlmCfg: { baseUrl: "http://127.0.0.1:1", model: "m", apiKey: "k" },
      resolveTemperamentName: () => "ausgewogen", baseDbPath: "/nonexistent-base",
      experienceGate: raw ? gateFor(raw) : null,
    });
    try {
      await workers.runEpisodePostTurn({ agentId: "a", ctx: {}, sessionKey: "s", neoStore: { readHooks: () => ({}), appendEpisodes() {}, recordHook() {} }, normalizedTurns: turns, digestHash: "h" });
    } catch (error) { if (process.env.XP_DEBUG) console.log("ERR", error); }
    return llmCalls;
  };
  assert.equal(await run({ experience: { level: "aware" } }), 0);
  assert.equal(await run({ experience: { level: "accurate" } }), 0);
  const unchosen = await run(null);
  assert.ok(unchosen >= 1, `without a level the LLM route is used (got ${unchosen})`);
  assert.equal(await run({ experience: { level: "active" } }), unchosen);
});

test("jev emotion: any agent id named in the settings is served; the level limits it", () => {
  assert.deepEqual(jevEmotionAgentIds({ agents: { eva: true, "../x": true } }).sort(), ["bernhardine", "eva", "heisenberg", "main"]);
  const config = { baseDbPath: "/jev-test", emotion: { jev: { enabled: true, mode: "active", agents: { eva: true } } } };
  const pool = createSharedJevEmotionalPool(config);
  const runtime = createJevEmotionRuntime({ config, emotionalPool: pool, assessor: async () => null, experienceGate: gateFor({ experience: { level: "accurate" } }) });
  assert.equal(runtime.isEnabled("eva"), false, "below active the legacy mood path owns the mood");
  assert.equal(gateFor({ experience: { level: "accurate" } }).decision("eva", "jevEmotion"), false);
  assert.equal(gateFor({ experience: { level: "active" } }).decision("eva", "jevEmotion"), true);
});

import { createEngine } from "../engine/create-engine.js";
import { internalsOf } from "../engine/internals.js";
import { createStubHost } from "../lib/host-services.js";
import { makeTempDir } from "./helpers/temp-dir.js";

test("engine: the level is re-read at run time, and tier 3 emotion follows it", async () => {
  const pluginId = "memory-lancedb-namespaced";
  let live = { plugins: { entries: { [pluginId]: { config: {} } } } };
  const host = Object.assign(createStubHost({ stateDir: makeTempDir("plur1bus-xp-state-") }), {
    runtime: { config: { current: () => live } },
  });
  const config = {
    baseDbPath: makeTempDir("plur1bus-xp-db-"),
    embedding: { provider: "local-transformers", local: { dimensions: 384 } },
    autoCapture: false, autoRecall: true, neo: { enabled: false }, gc: { enabled: false }, emotion: { t3: { enabled: true, onlyWhenProviderAvailable: false } },
    obsidianBridge: { enabled: false }, merging: { enabled: false }, dreaming: { enabled: false }, skillMiner: { enabled: false },
  };
  const engine = createEngine(host, config);
  try {
    const { experienceGate, classifyEmotionForStore } = internalsOf(engine);
    const setLevel = (experience) => {
      live = { plugins: { entries: { [pluginId]: { config: experience ? { experience } : {} } } } };
      experienceGate.invalidate();
    };
    assert.equal(experienceGate.level("a").source, "unset");
    const store = (level) => { setLevel(level ? { level } : null); return classifyEmotionForStore("Ich bin so traurig und besorgt.", { agentId: "a", importance: 1 }); };
    assert.equal((await store(null)).emotionStatus, "pending_t3", "unset behaves as before: core memories wait for tier 3");
    assert.equal((await store("aware")).emotionStatus, "final", "aware never schedules a tier 3 call");
    assert.equal((await store("active")).emotionStatus, "pending_t3");
    setLevel({ agents: { a: "aware" }, level: "alive" });
    assert.equal(experienceGate.enabled("a", "emotionTier3", true), false);
    assert.equal(experienceGate.enabled("b", "emotionTier3", true), true);
  } finally {
    await engine.close({ budgetMs: 5_000 });
  }
});

import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { makeRow, mockTable } from "./helpers/golden-recall-harness.js";
import { jobAllowed } from "../lib/setup/experience-levels.js";

test("multi-identity recall: aware skips the merge rerank, alive and no level keep it", async () => {
  const a = { provider: "fake", model: "a", revision: "r1", dimension: 2, normalization: "l2", prefixScheme: "query/passage", instruction: "", dtype: "float32" };
  const b = { ...a, model: "b", dimension: 3 };
  const providers = new Map([[identityId(a), { embedQuery: async () => [1, 0] }], [identityId(b), { embedQuery: async () => [0, 1, 0] }]]);
  const routes = [a, b].map((identity, i) => ({ namespace: `n${i}`, sourceKind: "private", db: { identity, table: mockTable([makeRow({ id: `row-${i}`, text: `fact ${i}`, agentId: "test" })]) } }));
  const run = async (raw) => {
    let reranks = 0;
    const params = {
      query: "fact", agentId: "test", identityProviders: providers, embeddings: providers.get(identityId(a)),
      canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false, minScore: 0, topN: 10,
      adaptiveBudget: { enabled: false }, logger: { warn() {} },
      reranker: { rerank: async (_q, docs) => { reranks++; return docs.map((_, index) => ({ index, score: 1 - index / 10 })); } },
      ...(raw ? { experienceGate: gateFor(raw) } : {}),
    };
    await runMergedNamespaceRecall(routes, params);
    return reranks;
  };
  assert.equal(await run(null), 1);
  assert.equal(await run({ experience: { level: "aware" } }), 0);
  assert.equal(await run({ experience: { level: "alive" } }), 1);
});

test("jobs: discover-semantic-links maintains the private Lens from accurate without a vault", () => {
  const raw = { experience: { level: "alive" } };
  assert.equal(jobAllowed({ experience: { level: "aware" } }, "a", "discover-semantic-links"), false);
  assert.equal(jobAllowed({ experience: { level: "accurate" } }, "a", "discover-semantic-links"), true);
  assert.equal(jobAllowed(raw, "a", "discover-semantic-links"), true);
  assert.equal(jobAllowed({ ...raw, obsidianBridge: { vaultPath: "/vault" } }, "a", "discover-semantic-links"), true);
  assert.equal(jobAllowed({ obsidianBridge: {} }, "a", "discover-semantic-links"), true, "no level: as before");
});

import { enqueuePostTurnWork } from "../lib/post-turn-queue.js";
import { createNeoStore } from "../lib/neo-arch.js";

test("jobs: post-turn-refine hands the level to the light dream, so persona work needs alive", async () => {
  const route = { kind: "direct-override", baseUrl: "http://127.0.0.1:1/v1", model: "m", apiKey: "k" };
  const turns = [
    { role: "user", content: "Wir planen die Migration der Datenbank am Montag und brauchen vorher ein Backup." },
    { role: "assistant", content: "Verstanden, ich lege das Backup für Montag früh an und melde mich danach." },
    { role: "user", content: "Danach testen wir den Rollback gemeinsam, damit nichts schiefgehen kann." },
    { role: "assistant", content: "Gut, den Rollback-Test setze ich direkt nach der Migration an." },
  ];
  const run = async (level) => {
    const baseDbPath = makeTempDir("xp-refine-db-");
    const neoRoot = makeTempDir("xp-refine-neo-");
    const purposes = [];
    enqueuePostTurnWork(baseDbPath, "main", { lightDream: true, episodes: false, turns, digestHash: `h-${level}`, neoWorkspaceKey: "main", sessionKey: "s", ctx: { workspaceDir: makeTempDir("xp-refine-ws-") } });
    const bodies = createInternalJobBodies({
      cfg: {},
      formatJsonCommandResult: String,
      experienceGate: gateFor({ experience: { level } }),
      neoEnabled: true,
      neoRoot,
      baseDbPath,
      host: { logger: { info() {}, warn() {}, debug() {} } },
      pool: { withDb: async (_agent, work) => work({ table: null }) },
      embeddings: { embed: async () => [0, 1] },
      callLlm: async (_messages, cfg) => { purposes.push(cfg?.callContext?.purpose); return "[]"; },
      conversationInsightsLlmCfg: route,
      dreamNarrativeLlmCfg: route,
      dreamEchoLlmCfg: route,
      personaVoiceLlmCfg: route,
      episodeExtractionLlmCfg: route,
      mergingEnabled: true,
      skillMinerEnabled: true,
      dreamNarrativeCfg: {},
      resolveTemperamentName: () => "ausgewogen",
      memoryWorkspaceAliases: {},
      emotionalPool: { describe: () => null },
    });
    const probe = jobCtxFor("main");
    try {
      await bodies("post-turn-refine", probe.ctx);
    } finally {
      createNeoStore(neoRoot, "main");
    }
    return purposes;
  };
  const active = await run("active");
  const alive = await run("alive");
  assert.ok(alive.includes("persona-voice"), `alive reaches the persona voice (got ${JSON.stringify(alive)})`);
  assert.ok(!active.includes("persona-voice"), `active does not (got ${JSON.stringify(active)})`);
});
