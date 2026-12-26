import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildRemPartition, buildSparseNeighborGraph, loadCandidateMemories, runRemDream, writeRemDreamToVault } from "../lib/dreaming/rem-dream.js";
import { appendDreamEcho, loadFreshDreamEcho } from "../lib/dream-echo.js";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { lightDream } from "../lib/dreaming/light-dream.js";
import { makeTempDir } from "./helpers/temp-dir.js";

const NOW = Date.parse("2026-03-26T12:00:00Z");
const RUN_AT = Date.parse("2026-03-30T01:00:00Z");
const REQUEST_CONTEXT = Object.freeze({
  agentId: "agent-a",
  workspaceIdentity: "workspace:v1:workspace-a",
  userPrincipal: "user:v1:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  workspaceAliases: Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) }),
});
const WORKSPACE_PARTITION = buildRemPartition({
  scope: "workspace", agentId: "agent-a", workspaceIdentity: "workspace:v1:workspace-a", ownerUserId: "",
}, REQUEST_CONTEXT);

function row(id, text, overrides = {}) {
  return {
    id,
    text,
    summary: text,
    vector: [1, 0],
    createdAt: NOW,
    sourceTimestamp: NOW,
    status: "active",
    scope: "workspace",
    workspaceKey: "workspace:v1:workspace-a",
    workspaceId: "workspace:v1:workspace-a",
    agentId: "agent-a",
    storedBy: "agent-a",
    ownerUserId: "",
    ...overrides,
  };
}

function fieldsFor(rows) {
  return [...new Set(rows.flatMap((item) => Object.keys(item)))].map((name) => ({ name }));
}

function dbFor(rows, { schema = fieldsFor(rows), predicateRows = null } = {}) {
  return {
    table: {
      async schema() { return { fields: schema }; },
      query() {
        const state = { offset: 0, limit: rows.length, filtered: false };
        const builder = {
          where() { state.filtered = true; return builder; },
          offset(value) { state.offset = value; return builder; },
          limit(value) { state.limit = value; return builder; },
          async toArray() {
            const selected = typeof predicateRows === "function" ? predicateRows(rows) : rows;
            return selected.slice(state.offset, state.offset + state.limit);
          },
        };
        return builder;
      },
      vectorSearch() { return { limit() { return { async toArray() { return rows.map((item) => ({ ...item, _distance: 0 })); } }; } }; },
    },
  };
}

function makeSink(partition, { counters = {}, memoryStore = null, outputTarget = null } = {}) {
  const neoStore = {
    aclBindings: partition,
    hasCompletedRun() { counters.completed = (counters.completed || 0) + 1; return false; },
    readPatterns(limit, requester) {
      counters.readRequester = requester;
      return [];
    },
    appendPatterns(items) {
      counters.appended = (counters.appended || 0) + 1;
      counters.patterns = items;
    },
    markRunCompleted() { counters.completed = (counters.completed || 0) + 1; },
  };
  return {
    aclBindings: partition,
    neoStore,
    memoryStore,
    outputTarget: outputTarget || { aclBindings: partition, kind: partition.scope },
  };
}

test("REM candidate loading excludes foreign workspace and owner rows before provider input", async () => {
  const rows = [
    row("a1", "workspace-a material"),
    row("b1", "SECRET workspace-b material", { workspaceKey: "workspace:v1:workspace-b" }),
    row("u1", "SECRET owner-b material", {
      scope: "user",
      workspaceKey: "",
      ownerUserId: "user:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    }),
  ];

  const candidates = await loadCandidateMemories(dbFor(rows), {
    weekStartMs: NOW - 1_000,
    requestContext: REQUEST_CONTEXT,
    aclPartition: WORKSPACE_PARTITION,
  });

  assert.deepEqual(candidates.map((candidate) => candidate.id), ["a1"]);
});

test("REM selects exactly one normalized ACL partition even when workspace and user rows are both accessible", async () => {
  const partition = buildRemPartition({
    scope: "workspace", agentId: "agent-a", workspaceIdentity: "workspace:v1:workspace-a", ownerUserId: "",
  }, REQUEST_CONTEXT);
  const rows = [
    row("w1", "workspace material"),
    row("u1", "owner material", { scope: "user", workspaceKey: "", ownerUserId: REQUEST_CONTEXT.userPrincipal }),
  ];
  const candidates = await loadCandidateMemories(dbFor(rows), {
    weekStartMs: NOW - 1_000, requestContext: REQUEST_CONTEXT, aclPartition: partition,
  });
  assert.deepEqual(candidates.map((candidate) => candidate.id), ["w1"]);
});

test("REM owner partitions have distinct run, completion, lock, and vault identities", async () => {
  const ownerA = buildRemPartition({ scope: "user", agentId: "agent-a", workspaceIdentity: "", ownerUserId: REQUEST_CONTEXT.userPrincipal }, REQUEST_CONTEXT);
  const ownerBContext = { ...REQUEST_CONTEXT, userPrincipal: "user:v1:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" };
  const ownerB = buildRemPartition({ scope: "user", agentId: "agent-a", workspaceIdentity: "", ownerUserId: ownerBContext.userPrincipal }, ownerBContext);
  assert.notEqual(ownerA.key, ownerB.key);

  const reportA = { weekOf: "2026-W01", patternsFound: 0, new: 0, stronger: 0, weaker: 0, disappeared: 0, aclPartition: ownerA };
  const reportB = { ...reportA, aclPartition: ownerB };
  const vaultWritesA = [];
  const vaultWritesB = [];
  const outputA = writeRemDreamToVault(reportA, [], {
    aclBindings: ownerA,
    kind: "user",
    writeFile(payload) { vaultWritesA.push(payload); return { written: true }; },
  });
  const outputB = writeRemDreamToVault(reportB, [], {
    aclBindings: ownerB,
    kind: "user",
    writeFile(payload) { vaultWritesB.push(payload); return { written: true }; },
  });
  assert.notEqual(outputA.path, outputB.path);
  assert.equal(vaultWritesA[0].aclBindings.ownerUserId, REQUEST_CONTEXT.userPrincipal);
  assert.equal(vaultWritesB[0].aclBindings.ownerUserId, ownerBContext.userPrincipal);

  const completionKeys = [];
  const sinkA = makeSink(ownerA, { counters: { completionKeys }, outputTarget: { aclBindings: ownerA, kind: "user" } });
  const sinkB = makeSink(ownerB, { counters: { completionKeys }, outputTarget: { aclBindings: ownerB, kind: "user" } });
  sinkA.neoStore.hasCompletedRun = (key) => { completionKeys.push(key); return false; };
  sinkB.neoStore.hasCompletedRun = (key) => { completionKeys.push(key); return false; };
  const rowsA = ["1", "2", "3"].map((id) => row(`owner-a-${id}`, `owner A material ${id}`, {
    scope: "user", workspaceKey: "", workspaceId: "", ownerUserId: ownerA.ownerUserId,
  }));
  const rowsB = ["1", "2", "3"].map((id) => row(`owner-b-${id}`, `owner B material ${id}`, {
    scope: "user", workspaceKey: "", workspaceId: "", ownerUserId: ownerB.ownerUserId,
  }));
  await runRemDream({ now: RUN_AT, db: dbFor(rowsA), callLlm: async () => "{}", neoStore: sinkA.neoStore, partitionSink: sinkA, workspaceKey: "workspace-a", agentId: "agent-a", requestContext: REQUEST_CONTEXT, aclPartition: ownerA, force: false });
  await runRemDream({ now: RUN_AT, db: dbFor(rowsB), callLlm: async () => "{}", neoStore: sinkB.neoStore, partitionSink: sinkB, workspaceKey: "workspace-a", agentId: "agent-a", requestContext: ownerBContext, aclPartition: ownerB, force: false });
  assert.equal(completionKeys.length, 2);
  assert.notEqual(completionKeys[0], completionKeys[1]);
});

test("REM graph construction never links a memory of another partition", async () => {
  const local = row("a1", "workspace-a material");
  const foreign = row("b1", "SECRET workspace-b vector neighbor", { workspaceKey: "workspace:v1:workspace-b" });
  assert.deepEqual(await buildSparseNeighborGraph([local, foreign], { requestContext: REQUEST_CONTEXT, minSimilarity: 0.5 }), []);
  assert.equal((await buildSparseNeighborGraph([local, { ...local, id: "a2" }], { requestContext: REQUEST_CONTEXT })).length, 2);
});

test("REM denies a missing owner context before any provider receives user-scoped material", async () => {
  const rows = ["1", "2", "3"].map((id) => row(id, `SECRET owner material ${id}`, {
    scope: "user",
    workspaceKey: "",
    workspaceId: "",
    ownerUserId: REQUEST_CONTEXT.userPrincipal,
  }));
  const calls = [];

  const result = await runRemDream({ now: RUN_AT,
    db: dbFor(rows),
    callLlm: async (messages) => { calls.push(messages); return "{}"; },
    neoStore: { hasCompletedRun: () => false, readPatterns: () => [], appendPatterns() {}, markRunCompleted() {} },
    workspaceKey: "workspace-a",
    agentId: "agent-a",
    requestContext: { ...REQUEST_CONTEXT, userPrincipal: "" },
    aclPartition: WORKSPACE_PARTITION,
    force: true,
  });

  assert.equal(result.skipped, true);
  assert.equal(result.reason, "acl_sink_missing");
  assert.equal(calls.length, 0);
});

test("REM keeps the selected user ownership binding on its persisted dream memory", async () => {
  const rows = ["1", "2", "3"].map((id) => row(id, `owner material ${id}`, {
    scope: "user",
    workspaceKey: "",
    workspaceId: "",
    ownerUserId: REQUEST_CONTEXT.userPrincipal,
  }));
  const stored = [];
  let call = 0;
  const partition = buildRemPartition({ scope: "user", agentId: "agent-a", workspaceIdentity: "", ownerUserId: REQUEST_CONTEXT.userPrincipal }, REQUEST_CONTEXT);
  const memoryStore = { aclBindings: partition, store: async (memory) => stored.push(memory) };
  const sink = makeSink(partition, { memoryStore, outputTarget: { aclBindings: partition, kind: "user", appendEcho() {} } });

  const result = await runRemDream({ now: RUN_AT,
    db: dbFor(rows),
    callLlm: async () => {
      call += 1;
      return call === 1
        ? JSON.stringify({ patternName: "Owner pattern", description: "Repeated owner-only material.", trend: "neu", confidence: 0.9 })
        : call === 2
          ? "A sufficiently long owner-only dream narrative that remains private to this one owner."
          : JSON.stringify({ sentence: "Owner-only echo." });
    },
    patternLlmCfg: {},
    narrativeLlmCfg: {},
    neoStore: sink.neoStore,
    partitionSink: sink,
    workspaceKey: "workspace-a",
    agentId: "agent-a",
    requestContext: REQUEST_CONTEXT,
    aclPartition: partition,
    embeddings: { embed: async () => [1, 0] },
    narrativeCfg: { enabled: true, storeAsMemory: true },
    force: true,
  });

  assert.equal(stored.length, 1, JSON.stringify(result));
  assert.equal(stored[0].scope, "user");
  assert.equal(stored[0].ownerUserId, REQUEST_CONTEXT.userPrincipal);
  assert.equal(stored[0].workspaceKey, "");
  assert.equal(stored[0].agentId, "agent-a");
  assert.equal(result.trends[0].workspaceKey, "");
});

test("REM reads last-week patterns with a requester and stamps new pattern visibility", async () => {
  const rows = ["1", "2", "3"].map((id) => row(id, `workspace material ${id}`));
  const counters = {};
  const sink = makeSink(WORKSPACE_PARTITION, { counters });
  let call = 0;
  const result = await runRemDream({ now: RUN_AT,
    db: dbFor(rows),
    callLlm: async () => {
      call += 1;
      return call === 1
        ? JSON.stringify({ patternName: "Workspace pattern", description: "Repeated workspace material.", trend: "neu", confidence: 0.9 })
        : "A sufficiently long workspace dream narrative for visibility stamping.";
    },
    patternLlmCfg: {},
    narrativeLlmCfg: {},
    neoStore: sink.neoStore,
    partitionSink: sink,
    workspaceKey: "workspace-a",
    agentId: "agent-a",
    requestContext: REQUEST_CONTEXT,
    aclPartition: WORKSPACE_PARTITION,
    narrativeCfg: { enabled: false },
    force: true,
  });
  assert.ok(result.report || result.trends, JSON.stringify(result));
  assert.equal(counters.readRequester?.requesterAgentId, "agent-a");
  assert.equal(counters.patterns[0].visibility.agentId, "agent-a");
});

test("a protected REM echo is not loaded without its matching owner context", (t) => {
  const workspaceDir = makeTempDir("plur1bus-rem-echo-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  appendDreamEcho(workspaceDir, {
    sentence: "Private owner dream echo.",
    createdAt: NOW,
    aclBindings: { scope: "user", agentId: "agent-a", workspaceIdentity: "", ownerUserId: REQUEST_CONTEXT.userPrincipal },
  });

  assert.equal(loadFreshDreamEcho(workspaceDir, { now: NOW, requestContext: { ...REQUEST_CONTEXT, userPrincipal: "" } }), null);
  assert.equal(loadFreshDreamEcho(workspaceDir, { now: NOW, requestContext: REQUEST_CONTEXT })?.sentence, "Private owner dream echo.");
});

test("legacy or unbound dream echoes fail closed", (t) => {
  const workspaceDir = makeTempDir("plur1bus-unbound-echo-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  appendDreamEcho(workspaceDir, { sentence: "legacy echo", createdAt: NOW });
  assert.equal(loadFreshDreamEcho(workspaceDir, { now: NOW, requestContext: REQUEST_CONTEXT }), null);
});

test("light dreaming writes only a validated bound echo", async (t) => {
  const workspaceDir = makeTempDir("plur1bus-light-bound-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const aclBindings = { scope: "workspace", agentId: "agent-a", workspaceIdentity: "workspace:v1:workspace-a", ownerUserId: "" };
  await lightDream({
    turns: ["one", "two", "three"].map((content) => ({ role: "user", content, agentId: "agent-a" })),
    neoStore: { readReactions: () => [], appendDreams() {}, appendBehaviorCards() {} },
    db: { search: async () => [] }, embeddings: { embed: async () => [1, 0] },
    insightLlmCfg: {}, narrativeLlmCfg: {}, echoLlmCfg: {},
    callLlm: async () => JSON.stringify(["bound light insight"]),
    narrativeCfg: { enabled: true, storeAsMemory: false }, workspaceDir, aclBindings, requestContext: REQUEST_CONTEXT,
  });
  assert.equal(loadFreshDreamEcho(workspaceDir, { requestContext: REQUEST_CONTEXT })?.aclBindings?.scope, "workspace");
});

test("REM workspace vault output retains the matching workspace ACL binding", (t) => {
  const workspaceDir = makeTempDir("plur1bus-rem-vault-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const aclBindings = WORKSPACE_PARTITION;
  const output = writeRemDreamToVault({ weekOf: "2026-W01", patternsFound: 1, new: 1, stronger: 0, weaker: 0, disappeared: 0, aclPartition: aclBindings }, [{
    patternName: "Owner pattern", trend: "neu", evidenceQuotes: ["owner-only evidence"], aclBindings,
  }], { aclBindings, kind: "workspace", workspaceDir });

  const markdown = readFileSync(output.path, "utf8");
  assert.match(markdown, new RegExp(`workspace_identity: ${REQUEST_CONTEXT.workspaceIdentity}`));
  assert.match(markdown, /scope: workspace/);
});

test("REM vault output leaves out confidential dreams and patterns", (t) => {
  const workspaceDir = makeTempDir("plur1bus-rem-vault-");
  t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
  const aclBindings = WORKSPACE_PARTITION;
  const pattern = (patternName, evidenceQuotes) => ({ patternName, trend: "neu", evidenceQuotes, aclBindings });
  const output = writeRemDreamToVault({
    weekOf: "2026-W01", patternsFound: 2, new: 2, stronger: 0, weaker: 0, disappeared: 0, aclPartition: aclBindings,
    narrative: "Im Traum stand die Diagnose Depression an der Wand.",
  }, [
    pattern("Arztgespräche", ["Die Diagnose lautet Depression."]),
    pattern("Garten", ["Die Tomaten sind reif."]),
  ], { aclBindings, kind: "workspace", workspaceDir });
  const markdown = readFileSync(output.path, "utf8");
  assert.doesNotMatch(markdown, /Depression|Arztgespräche/);
  assert.match(markdown, /### Garten \(neu\)[\s\S]*Tomaten/);
});

// ─── Fail-closed query-builder contract ────────────────────────────────────
//
// A positively identified schema is required before candidate reads. Query
// builders without `where()` or with a throwing `where()` must never fall back
// to an unfiltered read.

function dbForNoWhere(rows) {
  return {
    table: {
      async schema() { return { fields: fieldsFor(rows) }; },
      query() { return { offset() { return this; }, limit() { return this; }, async toArray() { return rows; } }; },
      vectorSearch() { return { limit() { return { async toArray() { return rows.map((item) => ({ ...item, _distance: 0 })); } }; } }; },
    },
  };
}

function dbForThrowingWhere(rows) {
  return {
    table: {
      async schema() { return { fields: fieldsFor(rows) }; },
      query() {
        return {
          where() { throw new Error("simulated where() failure"); },
          offset() { return this; },
          limit() { return { async toArray() { return rows; } }; },
        };
      },
      vectorSearch() { return { limit() { return { async toArray() { return rows.map((item) => ({ ...item, _distance: 0 })); } }; } }; },
    },
  };
}

test("REM candidate loading without where() fails closed with zero provider or durable side effects", async () => {
  const rows = [
    row("live-1", "still-valid material"),
    row("invalid-1", "retracted material", { epistemicStatus: "invalidated" }),
  ];
  const counters = {};
  const sink = makeSink(WORKSPACE_PARTITION, { counters });
  let providerCalls = 0;
  const result = await runRemDream({ now: RUN_AT,
    db: dbForNoWhere(rows),
    callLlm: async () => { providerCalls += 1; return "{}"; },
    neoStore: sink.neoStore,
    partitionSink: sink,
    workspaceKey: "workspace-a",
    agentId: "agent-a",
    requestContext: REQUEST_CONTEXT,
    aclPartition: WORKSPACE_PARTITION,
    force: true,
  });
  assert.equal(result.reason, "candidate_read_failed");
  assert.equal(providerCalls, 0);
  assert.equal(counters.completed || 0, 0);
  assert.equal(counters.appended || 0, 0);
});

test("REM candidate loading with throwing where() fails closed with zero provider or durable side effects", async () => {
  const rows = [
    row("live-2", "still-valid material"),
    row("invalid-2", "retracted material", { epistemicStatus: "invalidated" }),
  ];
  const counters = {};
  const sink = makeSink(WORKSPACE_PARTITION, { counters });
  let providerCalls = 0;
  const result = await runRemDream({ now: RUN_AT,
    db: dbForThrowingWhere(rows),
    callLlm: async () => { providerCalls += 1; return "{}"; },
    neoStore: sink.neoStore,
    partitionSink: sink,
    workspaceKey: "workspace-a",
    agentId: "agent-a",
    requestContext: REQUEST_CONTEXT,
    aclPartition: WORKSPACE_PARTITION,
    force: true,
  });
  assert.equal(result.reason, "candidate_read_failed");
  assert.equal(providerCalls, 0);
  assert.equal(counters.completed || 0, 0);
  assert.equal(counters.appended || 0, 0);
});

test("N29-2-7 REM uses local Mondays through DST and honors source time before creation time", async () => {
  const { getPreviousWeekWindow } = await import("../lib/dreaming/rem-dream.js");
  const { startMs, endMs } = getPreviousWeekWindow(new Date(RUN_AT), "Europe/Zurich");
  assert.equal(new Date(startMs).toISOString(), "2026-03-22T23:00:00.000Z");
  assert.equal(new Date(endMs + 1).toISOString(), "2026-03-29T22:00:00.000Z");
  const rows = [
    row("start", "a", { sourceTimestamp: startMs, createdAt: RUN_AT }),
    row("end", "b", { sourceTimestamp: null, createdAt: endMs }),
    row("later", "c", { sourceTimestamp: endMs + 1 }),
    row("earlier", "d", { sourceTimestamp: startMs - 1 }),
  ];
  const candidates = await loadCandidateMemories(dbFor(rows), {
    weekStartMs: startMs, endExclusive: endMs + 1, requestContext: REQUEST_CONTEXT, aclPartition: WORKSPACE_PARTITION,
  });
  assert.deepEqual(candidates.map(r => r.id).sort(), ["end", "start"]);
});

test("REM retains an unpadded completion key across the upgrade", async () => {
  const sink = makeSink(WORKSPACE_PARTITION);
  sink.neoStore.hasCompletedRun = key => key.endsWith(":2027-W2");
  const sourceTimestamp = Date.parse("2027-01-13T12:00:00Z");
  const rows = ["a", "b", "c"].map(id => row(id, id, { sourceTimestamp, createdAt: sourceTimestamp }));
  const result = await runRemDream({
    now: Date.parse("2027-01-19T12:00:00Z"), db: dbFor(rows), partitionSink: sink,
    requestContext: REQUEST_CONTEXT, agentId: "agent-a", aclPartition: WORKSPACE_PARTITION,
  });
  assert.equal(result.reason, "already_processed");
  assert.match(result.runKey, /:2027-W02$/);
});

test("a week without a reachable model stays open, one with unusable answers does not", async () => {
  const week = async (callLlm, narrativeCfg) => {
    const counters = {};
    const sink = makeSink(WORKSPACE_PARTITION, { counters });
    sink.neoStore.hasCompletedRun = () => false;
    const { report } = await runRemDream({
      now: RUN_AT, db: dbFor(["a", "b", "c"].map(id => row(id, id))), partitionSink: sink, logger: { warn() {} },
      requestContext: REQUEST_CONTEXT, agentId: "agent-a", aclPartition: WORKSPACE_PARTITION,
      narrativeCfg, patternLlmCfg: {}, narrativeLlmCfg: {}, callLlm,
    });
    return { patterns: report.patternsFound, unreachable: report.modelUnreachable, appended: counters.appended, completed: counters.completed };
  };
  const prompts = [];
  const down = async ([message]) => { prompts.push(message.content); throw new Error("429"); };
  const open = { patterns: 1, unreachable: true, appended: undefined, completed: undefined };
  assert.deepEqual(await week(down, { enabled: false }), open);
  assert.deepEqual(await week(down, { enabled: true, storeAsMemory: false, diary: false }), open);
  assert.equal(prompts.length, 2, "no dream about patterns that were never analysed");
  assert.deepEqual(await week(async () => "no JSON", { enabled: false }), { patterns: 1, unreachable: undefined, appended: 1, completed: 1 });
});

test("REM compares only the preceding week and never recycles disappearance records", async () => {
  const sink = makeSink(WORKSPACE_PARTITION);
  const old = { id: "previous", weekOf: "2026-W12", aclBindings: WORKSPACE_PARTITION, patternKey: "unrelated" };
  sink.neoStore.readPatterns = () => [
    old, old, { ...old, id: "older", weekOf: "2026-W11" }, { ...old, id: "gone", trend: "verschwunden" },
  ];
  const result = await runRemDream({
    now: RUN_AT, db: dbFor(["a", "b", "c"].map(id => row(id, id))), partitionSink: sink,
    requestContext: REQUEST_CONTEXT, agentId: "agent-a", aclPartition: WORKSPACE_PARTITION,
    narrativeCfg: { enabled: false }, patternLlmCfg: {}, callLlm: async () => "{}",
  });
  assert.deepEqual(result.trends.filter(p => p.trend === "verschwunden").map(p => p.id), ["previous"]);
});

test("N59-F-2 /plur1bus dreaming reports the runs the scheduled job completed, per readable partition", async () => {
  const root = makeTempDir("rem-status-");
  const stores = new Map();
  const createOwnerBoundNeoStore = partition => {
    if (!stores.has(partition.key)) stores.set(partition.key, Object.freeze({ ...createNeoStore(root, `store-${stores.size}`), aclBindings: partition }));
    return stores.get(partition.key);
  };
  const warnings = [];
  const command = async memoryCtx => JSON.parse((await createPlur1busCommandRunner({
    host: { logger: { info() {}, warn(line) { warnings.push(line); }, debug() {} } }, cfg: {}, dreamNarrativeCfg: { timezone: "Europe/Zurich" },
    knownPlur1busActions: new Set(["dreaming"]), obsidianActionNames: new Set(), checkArgsLength: () => null,
    parsePlur1busArgs: c => c.args.split(" "), isDestructiveAction: () => false, isSensitiveChatRead: () => true, checkAuth: () => null,
    workspacePolicyGuard: { decision: () => ({ allowed: true }) }, resolveCommandLocale: () => ({ lang: "en" }), resolveDenialLocale: () => ({ lang: "en" }),
    resolveRegisteredMemoryContext: () => memoryCtx, getNeoStore: () => createNeoStore(root, "chat"), createOwnerBoundNeoStore,
    formatJsonCommandResult: value => ({ text: JSON.stringify(value) }),
  })({ agentId: "agent-a", workspaceKey: "chat-key", args: "dreaming" }, [], {})).text).rem;

  const before = await command(REQUEST_CONTEXT);
  assert.equal(before.lastRun, null);
  assert.equal(before.nextRun, "pending");
  assert.deepEqual(before.partitions.map(p => [p.scope, p.status]), [["agent-private", "pending"], ["workspace", "pending"]]);

  // The job runs once per partition, for the week that ended last Sunday.
  const { buildRemPartitions, getPreviousWeekWindow, remWorkspaceKey } = await import("../lib/dreaming/rem-dream.js");
  const { startMs, weekOf } = getPreviousWeekWindow(new Date(), "Europe/Zurich");
  const complete = async (partition, requestContext) => {
    const bindings = { scope: partition.scope, workspaceKey: partition.workspaceIdentity, workspaceId: partition.workspaceIdentity, ownerUserId: partition.ownerUserId };
    const rows = ["a", "b", "c"].map(id => row(id, id, { ...bindings, createdAt: startMs + 1000, sourceTimestamp: startMs + 1000 }));
    const neoStore = createOwnerBoundNeoStore(partition);
    const result = await runRemDream({
      db: dbFor(rows), requestContext, agentId: "agent-a", aclPartition: partition, workspaceKey: remWorkspaceKey(partition),
      partitionSink: { aclBindings: partition, neoStore, outputTarget: { aclBindings: partition, kind: partition.scope } },
      narrativeCfg: { enabled: false, timezone: "Europe/Zurich" }, patternLlmCfg: {}, callLlm: async () => "{}", logger: { debug() {}, info() {}, warn() {} },
    });
    assert.ok(result.report || result.runKey, JSON.stringify(result));
    assert.equal(Object.keys(neoStore.readRunState().completed).length, 1);
  };
  const [agentPrivate, user, workspace] = buildRemPartitions(REQUEST_CONTEXT);
  await complete(agentPrivate, REQUEST_CONTEXT);
  const partly = await command(REQUEST_CONTEXT);
  assert.equal(partly.lastRun.weekOf, weekOf);
  assert.ok(partly.lastRun.completedAt);
  assert.equal(partly.nextRun, "pending");
  assert.deepEqual(partly.partitions.map(p => p.status), ["completed", "pending"]);
  await complete(workspace, REQUEST_CONTEXT);
  assert.equal((await command(REQUEST_CONTEXT)).nextRun, "already completed this week");

  // Another reader sees neither the workspace partition nor any identity.
  await complete(user, REQUEST_CONTEXT);
  assert.deepEqual((await command(REQUEST_CONTEXT)).partitions.map(p => p.scope), ["agent-private", "user", "workspace"]);
  const foreign = await command({ ...REQUEST_CONTEXT, userPrincipal: "user:v1:" + "b".repeat(64), workspaceIdentity: "workspace:v1:workspace-b" });
  assert.deepEqual(foreign.partitions.map(p => [p.scope, p.status]), [["agent-private", "completed"], ["workspace", "pending"]]);
  assert.doesNotMatch(JSON.stringify(await command(REQUEST_CONTEXT)), /workspace-a|user:v1/);

  writeFileSync(createOwnerBoundNeoStore(workspace).paths.runs, "{");
  const damaged = await command(REQUEST_CONTEXT);
  assert.equal(damaged.partitions.at(-1).status, "unreadable");
  assert.equal(damaged.nextRun, "unknown");
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /workspace-a/);
});

test("N59-F-2 a run finished under the unpadded week key still counts", async () => {
  const { remRunWindow } = await import("../lib/dreaming/rem-dream.js");
  const window = remRunWindow({ partition: WORKSPACE_PARTITION, agentId: "agent-a", now: Date.parse("2027-01-19T12:00:00Z") });
  const base = `rem:workspace:v1:workspace-a:agent-a:${WORKSPACE_PARTITION.key}:2027-W`;
  assert.deepEqual(window.runKeys, [base + "02", base + "2"]);
  assert.equal(window.runKey, base + "02");
});
