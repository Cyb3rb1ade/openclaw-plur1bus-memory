// N60-D-1 to N60-D-3: a dream or a reflection that fails runs again. The second attempt
// must not leave a second memory, diary entry, echo or reinforcement, and the
// wait for the Neo lock must not stop the event loop.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { describe, it, test } from "node:test";

import { createPostTurnWorkers, postTurnStore } from "../engine/capture/post-turn-work.js";
import { ledgerBackedCompletion } from "../engine/jobs/rem-outcome.js";
import { createMinimalMaintenance } from "../engine/recall/minimal-maintenance.js";
import { logSelectedRetrievals } from "../engine/recall/namespace-recall.js";
import { buildRemPartition, runRemDream } from "../lib/dreaming/rem-dream.js";
import { channelIdentityUserPrincipal } from "../lib/memory-request-context.js";
import { recordDynamicsDecayCursor } from "../lib/jobs/daily-consolidation.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { runReflectionJob } from "../lib/jobs/reflection-job.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const NARRATIVE = "Ich ging durch ein Haus aus Umzugskisten. Jede Kiste summte leise.";
const PERSONA = "- kurz\n- trocken\n- freundlich";
const logger = { debug() {}, info() {}, warn() {} };
const lines = path => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
const diaryEntries = dir => {
  const path = join(dir, "DREAMS.md");
  return existsSync(path) ? readFileSync(path, "utf8").split("Haus aus Umzugskisten").length - 1 : 0;
};

/** Another live writer holds the lock until a timer of this event loop frees it. */
function holdLock(store) {
  const lock = join(store.paths.workspaceDir, ".neo-write.lock");
  mkdirSync(lock, { recursive: true });
  writeFileSync(join(lock, "owner.json"), JSON.stringify({ nonce: "other", pid: process.pid, thread: 0, host: hostname() }));
  setTimeout(() => rmSync(lock, { recursive: true, force: true }), 50);
}

/** A path that cannot be appended to, until `free` is called. */
function block(path) {
  if (existsSync(path)) renameSync(path, `${path}.held`);
  mkdirSync(path, { recursive: true });
  return function free() {
    rmSync(path, { recursive: true });
    if (existsSync(`${path}.held`)) renameSync(`${path}.held`, path);
  };
}

function lightHarness(t) {
  const root = makeTempDir("dream-once-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaceDir = join(root, "workspace");
  mkdirSync(workspaceDir);
  const known = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const memories = [];
  const hold = {};
  let strengthened = 0;
  let digest = 0;
  const store = () => postTurnStore(createNeoStore(join(root, "_neo"), "main", { hookAgentId: "main" }), "agent:main:main");
  const db = {
    search: async () => [{ entry: { id: known, memoryClass: "standard" }, score: 0.9 }],
    store: async (row) => { memories.push(row.id); await hold.storing?.(); },
    getById: async () => ({ id: known, status: "active", replayCount: 0 }),
    update: async () => { strengthened += 1; },
  };
  return {
    store, hold, memories,
    journal: () => lines(store().paths.dreams).map(line => JSON.parse(line)),
    traces: () => ({
      memories: memories.length, strengthened, diary: diaryEntries(workspaceDir),
      echoes: lines(join(workspaceDir, ".dream-echoes.jsonl")).length,
      persona: existsSync(join(workspaceDir, "persona-voice.md")),
      vault: existsSync(join(workspaceDir, "memory", "dream-diary")),
    }),
    run({ neoStore = store(), signal } = {}) {
      const { runLightDreamPostTurn } = createPostTurnWorkers({
        embeddings: { embed: async () => [0.1] },
        ...Object.fromEntries(["conversationInsights", "dreamNarrative", "dreamEcho", "personaVoice"].map(name => [`${name}LlmCfg`, { feature: name }])),
        dreamNarrativeCfg: { enabled: true, diaryFromUserChats: true },
        mergingEnabled: true,
        callLlm: async (_messages, { feature }) => ({
          conversationInsights: JSON.stringify(["The move needs a signature before Friday."]),
          dreamNarrative: NARRATIVE,
          dreamEcho: JSON.stringify({ sentence: "Mir ging der Umzug durch den Kopf.", topics: ["Umzug"] }),
          personaVoice: PERSONA,
        })[feature],
        logger, cfg: {}, resolveTemperamentName: () => "", baseDbPath: root,
        memoryWorkspaceAliases: { paths: [{ path: realpathSync(workspaceDir), workspaceKey: "main" }], aliases: [] },
      });
      return runLightDreamPostTurn({
        agentId: "main", db, neoStore, signal, digestHash: `digest-${digest += 1}`,
        ctx: {
          agentId: "main", workspaceKey: "main", workspaceDir, channel: "telegram", accountId: "default", chatId: "chat-1", senderId: "alice",
          provedUserPrincipal: channelIdentityUserPrincipal("telegram", "alice", "default"),
        },
        normalizedTurns: ["a", "b", "c"].map((id, i) => ({
          id: `turn-${id}`, role: i % 2 ? "assistant" : "user", content: `Der Umzug braucht Schritt ${id}.`, agentId: "main", workspaceKey: "main", createdAt: new Date().toISOString(),
        })),
      });
    },
  };
}
const NOTHING = { memories: 0, strengthened: 0, diary: 0, echoes: 0, persona: false, vault: false };
const ONCE = { memories: 1, strengthened: 1, diary: 1, echoes: 1, persona: true, vault: true };

describe("light dream", () => {
  it("leaves nothing behind when the dream journal cannot be written, and one dream after the next attempt", async (t) => {
    const h = lightHarness(t);
    const free = block(h.store().paths.dreams);
    assert.equal(await h.run(), false);
    assert.deepEqual(h.traces(), NOTHING);
    free();
    assert.equal(await h.run(), true);
    assert.deepEqual(h.traces(), ONCE);
    assert.deepEqual(h.journal().map(entry => entry.dreamMemoryId), h.memories, "the entry names the stored memory");
    await h.run();
    assert.deepEqual(h.traces(), ONCE, "the turns are done");
  });

  it("leaves nothing behind when the turns cannot be marked as dreamed", async (t) => {
    const h = lightHarness(t);
    const real = h.store();
    const neoStore = { ...real, recordHookAsync: async (hook, meta) => {
      if (meta.processedDreams) throw new Error("disk full");
      return real.recordHookAsync(hook, meta);
    } };
    assert.equal(await h.run({ neoStore }), false);
    assert.deepEqual(h.traces(), NOTHING);
    assert.equal(await h.run(), true);
    assert.deepEqual(h.traces(), ONCE);
  });

  it("finishes a dream that is aborted while its memory is stored", async (t) => {
    const h = lightHarness(t);
    const controller = new AbortController();
    h.hold.storing = () => controller.abort();
    assert.equal(await h.run({ signal: controller.signal }), true);
    await h.run();
    assert.deepEqual(h.traces(), ONCE);
  });

  it("waits for the Neo lock without stopping the event loop", async (t) => {
    const h = lightHarness(t);
    const real = h.store();
    // Taken after the turns are stored, so the dream's own writes meet it.
    const neoStore = { ...real, readReactions: () => { holdLock(real); return []; } };
    assert.equal(await h.run({ neoStore }), true);
    assert.deepEqual(h.traces(), ONCE);
  });
});

function remHarness(t) {
  const root = makeTempDir("rem-once-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const requestContext = { agentId: "agent-a", workspaceIdentity: "", userPrincipal: "", workspaceAliases: { paths: [], aliases: [] } };
  const partition = buildRemPartition({ scope: "agent-private", agentId: "agent-a", workspaceIdentity: "", ownerUserId: "" }, requestContext);
  const createdAt = Date.parse("2026-03-26T12:00:00Z");
  const rows = ["a", "b", "c"].map(id => ({
    id, text: `Umzug ${id}`, summary: "", vector: [1, 0], createdAt, sourceTimestamp: createdAt, status: "active",
    scope: "agent-private", agentId: "agent-a", storedBy: "agent-a", workspaceKey: "", workspaceId: "", ownerUserId: "",
  }));
  const query = () => {
    let offset = 0, limit = rows.length;
    const builder = { where: () => builder, offset: n => { offset = n; return builder; }, limit: n => { limit = n; return builder; }, toArray: async () => rows.slice(offset, offset + limit) };
    return builder;
  };
  const table = {
    schema: async () => ({ fields: Object.keys(rows[0]).map(name => ({ name })) }), query,
    vectorSearch: () => ({ limit: () => ({ toArray: async () => rows.map(row => ({ ...row, _distance: 0 })) }) }),
  };
  const neoStore = Object.freeze({ ...createNeoStore(join(root, "_neo"), "rem"), aclBindings: partition });
  const keys = new Set();
  const memories = [];
  const echoes = [];
  return {
    neoStore, keys,
    jobCtx: { isAbandonedKey: () => false, noteAbandonedKey() {}, hasCompletedKey: key => keys.has(key), markCompletedKey: key => keys.add(key) },
    patterns: () => lines(neoStore.paths.patterns).length,
    traces: () => ({ memories: memories.length, diary: diaryEntries(root), echoes: echoes.length }),
    run: (store) => runRemDream({
      now: Date.parse("2026-03-30T01:00:00Z"), db: { table }, embeddings: { embed: async () => [1, 0] }, requestContext, agentId: "agent-a", aclPartition: partition,
      partitionSink: {
        aclBindings: partition, neoStore: store, memoryStore: { aclBindings: partition, store: async row => { memories.push(row.id); } },
        inputTarget: { aclBindings: partition, kind: "agent-private", workspaceDir: root },
        outputTarget: { aclBindings: partition, kind: "agent-private", appendEcho: echo => { echoes.push(echo); } },
      },
      workspaceDir: root, narrativeCfg: { enabled: true }, logger,
      patternLlmCfg: { feature: "pattern" }, narrativeLlmCfg: { feature: "narrative" }, echoLlmCfg: { feature: "echo" },
      callLlm: async (_messages, { feature }) => ({
        pattern: JSON.stringify({ title: "Umzug", summary: "Der Umzug", confidence: 0.8 }), narrative: NARRATIVE,
        echo: JSON.stringify({ sentence: "Mir ging der Umzug durch den Kopf.", topics: [] }),
      })[feature],
    }),
  };
}

describe("REM dream", () => {
  for (const method of ["appendPatterns", "markRunCompleted"]) {
    it(`leaves no dream behind when ${method} fails, and one after the next run`, async (t) => {
      const h = remHarness(t);
      let failing = true;
      const write = (...args) => {
        if (failing) throw new Error("disk full");
        return h.neoStore[method](...args);
      };
      const store = ledgerBackedCompletion({ ...h.neoStore, [method]: write }, h.jobCtx);
      await assert.rejects(h.run(store));
      assert.deepEqual(h.traces(), { memories: 0, diary: 0, echoes: 0 });
      assert.equal(h.keys.size, 0, "the week stays open in the ledger");
      failing = false;
      const { report, diary } = await h.run(store);
      assert.ok(report.dreamMemoryId);
      assert.equal(diary.written, true);
      assert.deepEqual(h.traces(), { memories: 1, diary: 1, echoes: 1 });
      assert.equal(h.patterns(), 1, "the patterns of the failed run are not written again");
      assert.equal((await h.run(store)).reason, "already_processed");
    });
  }

  it("dreams a week once when the process dies before the ledger row of the job", async (t) => {
    const h = remHarness(t);
    await h.run(ledgerBackedCompletion(h.neoStore, h.jobCtx));
    h.keys.clear();
    assert.equal((await h.run(ledgerBackedCompletion(h.neoStore, h.jobCtx))).reason, "already_processed");
    assert.deepEqual(h.traces(), { memories: 1, diary: 1, echoes: 1 });
    assert.equal(h.keys.size, 1, "the next ledger row carries the week");
  });

  it("waits for the Neo lock without stopping the event loop", async (t) => {
    const h = remHarness(t);
    const store = { ...h.neoStore, readPatterns: () => { holdLock(h.neoStore); return []; } };
    await h.run(ledgerBackedCompletion(store, h.jobCtx));
    assert.deepEqual(h.traces(), { memories: 1, diary: 1, echoes: 1 });
  });
});

describe("N60-D-2 reflection", () => {
  const reflection = (t) => {
    const workspaceDir = makeTempDir("reflection-once-");
    t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
    const store = createNeoStore(workspaceDir, "turns");
    store.appendRetrievalLedger(["code_context", "user_preference"].flatMap(category =>
      Array.from({ length: 6 }, () => ({ agentId: "agent-a", sessionId: "sample", memory: { category } }))));
    return {
      store, workspaceDir,
      run: () => runReflectionJob({ agentId: "agent-a", capturedSessionId: "sample", store, logger, workspaceDir }),
      statements: () => store.readBehaviorCards(50, { requesterAgentId: "agent-a" }).map(card => card.statement).sort(),
    };
  };

  it("writes its cards once when a failed run is repeated", async (t) => {
    const { workspaceDir, run, statements } = reflection(t);
    const free = block(join(workspaceDir, ".adaptive-learning", "meta-cognition-metrics.json"));
    await assert.rejects(run());
    const cards = statements();
    assert.equal(cards.length, 3, JSON.stringify(cards));
    free();
    assert.equal((await run()).classification, "over_recall");
    assert.deepEqual(statements(), cards);
  });

  it("waits for the Neo lock without stopping the event loop", async (t) => {
    const { store, run, statements } = reflection(t);
    holdLock(store);
    assert.equal((await run()).classification, "over_recall");
    assert.equal(statements().length, 3);
  });
});

describe("N60-D-3 writers beside the chats wait for the Neo lock without stopping the event loop", () => {
  const until = async (done) => {
    for (let i = 0; i < 500 && !done(); i += 1) await new Promise(resolve => setTimeout(resolve, 10));
    return done();
  };
  const open = (t) => {
    const root = makeTempDir("neo-writers-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = createNeoStore(root, "main");
    return { root, store };
  };

  it("a prompt without recall", async (t) => {
    const { root, store } = open(t);
    const maintenance = createMinimalMaintenance({
      host: { logger, workspaceDir: () => root }, automaticWorkspacePolicyDecision: () => ({ allowed: true }),
      buildMaintenanceNudges: () => ({ knowledgeNudge: "", conflictNudge: "" }), getNeoStore: () => store, neoEnabled: true, gcEnabled: false,
      pool: { withDb: async () => null }, resolveCommandLocaleRecall: () => ({ lang: "de", tone: "" }), stateDir: root,
    });
    holdLock(store);
    await maintenance({ prompt: "Hallo" }, { agentId: "main" });
    assert.ok(await until(() => store.readHooks().before_prompt_build?.count === 1));
  });

  it("the retrieval ledger of a recall", async (t) => {
    const { store } = open(t);
    holdLock(store);
    logSelectedRetrievals({
      agentId: "main", query: "Umzug", logger, createOwnerBoundNeoStore: () => store,
      memoryCtx: { agentId: "main", sessionId: "one", workspaceAliases: { paths: [], aliases: [] } },
    }, []);
    assert.ok(await until(() => store.readRetrievalLedger(10).length === 1));
  });

  it("the progress of the ledger and of the decay", async (t) => {
    const { store } = open(t);
    store.appendRetrievalLedger([{ timestamp: 100, agentId: "main", workspaceKey: "main", selectedIds: [] }]);
    holdLock(store);
    const result = await processRetrievalLedger({ getById: async () => null, update: async () => {} }, store, { agentId: "main", workspaceKey: "main", logger });
    assert.equal(result.failed, 0);
    assert.equal(Object.values(store.readRunState().memoryDynamics)[0].lastRetrievalLedgerProcessedAt, 100);
    holdLock(store);
    assert.equal(await recordDynamicsDecayCursor("", "main", "main", "cursor", store), true);
  });
});
