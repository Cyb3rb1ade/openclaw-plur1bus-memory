import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { makeTempDir } from "./helpers/temp-dir.js";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import {
  applyScopeDisambiguation,
  extractSubjectScopeAnchors,
  resolveScopeDisambiguationConfig,
} from "../lib/subject-scope-anchors.js";
import {
  filterSameChatAnchorHits,
  runSupersessionScan,
  selectSupersessionCandidates,
} from "../lib/supersession-scan.js";
import { openSupersessionStore } from "../lib/supersession-store.js";
import { resolveSupersessionConfig } from "../lib/supersession-recall.js";

const sessionKey = "agent:main:telegram:default:direct:42";
const memoryCtx = { agentId: "main" };

function row(createdAt, similarity, overrides = {}) {
  return {
    id: randomUUID(),
    text: `Stand ${createdAt}`,
    createdAt,
    status: "active",
    origin: "dm",
    sourceMessageRole: "user",
    sessionKey,
    agentId: "main",
    vector: [similarity, Math.sqrt(1 - similarity * similarity)],
    ...overrides,
  };
}

test("anchor extraction keeps German and English property and scope keys", () => {
  const german = extractSubjectScopeAnchors({
    text: "Die Puffergrenze steht auf 4096. Ticket PLUR-12 bleibt bei `buffer_limit`.",
    groupTitle: "Deploy Fenster",
    threadId: "17",
  });
  assert.ok(german.propertyAnchors.includes("puffergrenze"));
  assert.ok(german.propertyAnchors.includes("buffer_limit"));
  assert.ok(german.propertyAnchors.includes("plur_12"));
  assert.ok(german.scopeAnchors.includes("thread_17"));
  assert.ok(german.scopeAnchors.includes("deploy_fenster"));

  const english = extractSubjectScopeAnchors({
    text: "The buffer_limit is 4096 in lib/supersession-scan.js. See recall.scopeDisambiguation and billing-api.",
    sessionKey: "agent:main:telegram:default:group:-9:thread:ops",
  });
  assert.ok(english.propertyAnchors.includes("buffer_limit"));
  assert.ok(english.propertyAnchors.includes("recall_scope_disambiguation"));
  assert.ok(english.scopeAnchors.includes("lib_supersession_scan"));
  assert.ok(english.scopeAnchors.includes("billing_api"));
  assert.ok(english.scopeAnchors.includes("thread_ops"));
  assert.equal(german.propertyAnchors.length <= 4 && german.scopeAnchors.length <= 4, true);
  assert.equal(english.propertyAnchors.length <= 4 && english.scopeAnchors.length <= 4, true);

  const generic = extractSubjectScopeAnchors({ text: "Der Port steht auf 8080. The limit is 1." });
  assert.deepEqual(generic.propertyAnchors, []);
});

test("anchor extraction caps each side at four keys", () => {
  const text = ["alpha_one", "beta_two", "gamma_three", "delta_four", "epsilon_five", "zeta_six"]
    .map((key) => `\`${key}\``).join(" ");
  const anchors = extractSubjectScopeAnchors({
    text,
    groupTitle: "one-two",
    threadId: "t1",
  });
  assert.equal(anchors.propertyAnchors.length, 4);
  assert.equal(anchors.scopeAnchors.length <= 4, true);
  assert.equal(anchors.propertyAnchors.includes("zeta_six"), false);
});

test("sqlite anchor shortlist finds a same-chat predecessor below the cosine band and drops the other chat", async () => {
  const newer = row(10, 1, { text: "Die Puffergrenze steht auf 8192." });
  const older = row(4, 0.4, { text: "Die Puffergrenze steht auf 4096." });
  const tooFar = row(3, 0.2, { text: "Die Puffergrenze steht auf 2048." });
  const foreign = row(5, 0.9, {
    text: "Die Puffergrenze steht auf 1111.",
    sessionKey: sessionKey.replace("42", "43"),
  });
  const hits = [older, tooFar, foreign].map((entry) => ({ id: entry.id, session_key: entry.sessionKey, created_at: entry.createdAt }));
  assert.deepEqual(filterSameChatAnchorHits(newer, hits), [older.id, tooFar.id]);

  const selected = await selectSupersessionCandidates(newer, [], memoryCtx, {
    minSimilarity: 0.75,
    maxSimilarity: 0.95,
    anchorRows: [older, tooFar, foreign],
  });
  assert.deepEqual(selected.map((entry) => entry.id), [older.id]);
});

test("forward scan and backfill judge the anchor predecessor the vector page missed", async () => {
  const baseDir = makeTempDir("subject-anchors-");
  const older = row(100, 0.4, { text: "Die Puffergrenze steht auf 4096." });
  const foreign = row(150, 0.92, {
    text: "Die Puffergrenze steht auf 1111.",
    sessionKey: sessionKey.replace("42", "43"),
  });
  const newer = row(200, 1, { text: "Die Puffergrenze steht auf 8192." });
  const verdict = JSON.stringify({ relation: "ERSETZT", confidence: 0.95, reason: "neuer Stand" });
  const requested = [];
  const readRowsByIds = async (ids) => {
    requested.push(ids.join(","));
    return [older, foreign].filter((entry) => ids.includes(entry.id));
  };
  const seeded = openSupersessionStore(baseDir, "main", { write: true });
  seeded.checkpoint("", { createdAt: 50, id: "" });
  seeded.close();

  const forward = await runSupersessionScan({
    baseDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: false } }),
    readNewer: () => [older, foreign, newer],
    readOlder: () => [],
    readRowsByIds,
    complete: async () => ({ text: verdict }),
  });
  assert.equal(forward.checked, 1);
  assert.deepEqual(forward.classes, { ERSETZT: 1 });
  assert.deepEqual(requested, [older.id]);

  const backfillDir = makeTempDir("subject-anchors-backfill-");
  const backfillStore = openSupersessionStore(backfillDir, "main", { write: true });
  backfillStore.checkpoint("", { createdAt: 1_000, id: "" });
  backfillStore.rememberRowAnchors("", older, ["puffergrenze"]);
  backfillStore.rememberRowAnchors("", foreign, ["puffergrenze"]);
  backfillStore.close();
  const backfillRequested = [];
  const backfill = await runSupersessionScan({
    baseDir: backfillDir, agentId: "main", namespace: "", memoryCtx, now: () => 1_000_000,
    config: resolveSupersessionConfig({ mode: "on", backfill: { enabled: true, minSimilarity: 0.75 } }),
    readNewer: () => [],
    readOlder: () => [],
    readBackfill: () => [newer],
    readBackfillPair: () => [],
    readRowsByIds: async (ids) => {
      backfillRequested.push(ids.join(","));
      return [older, foreign].filter((entry) => ids.includes(entry.id));
    },
    complete: async () => ({ text: verdict }),
  });
  assert.equal(backfill.checked, 0);
  assert.equal(backfill.backfill.checked, 1);
  assert.deepEqual(backfill.backfill.classes, { ERSETZT: 1 });
  assert.deepEqual(backfillRequested, [older.id]);
});

test("scope disambiguation separates the same term in two components without bypassing ACL", async () => {
  const distance = (score) => 1 / score - 1;
  const base = {
    text: "Der Port steht auf 8080.",
    origin: "group",
    status: "active",
    scope: "agent-private",
    agentId: "a",
    storedBy: "a",
    memoryStrength: 1,
  };
  const rows = [
    {
      ...base,
      id: "billing",
      groupTitle: "billing-api",
      threadId: "billing",
      sessionKey: "agent:a:telegram:default:group:-10:thread:billing",
      _distance: distance(0.7),
    },
    {
      ...base,
      id: "ingest",
      text: "Der Port steht auf 9090.",
      groupTitle: "ingest-worker",
      threadId: "ingest",
      sessionKey: "agent:a:telegram:default:group:-11:thread:ingest",
      _distance: distance(0.72),
    },
    {
      ...base,
      id: "stranger",
      agentId: "other",
      storedBy: "other",
      groupTitle: "billing-api",
      threadId: "billing",
      sessionKey: "agent:other:telegram:default:group:-10:thread:billing",
      _distance: distance(0.95),
    },
  ];
  const dbTable = {
    vectorSearch: () => ({ limit: () => ({ toArray: async () => rows }) }),
  };
  const embeddings = { dim: 3, embedQuery: async () => [0.1, 0.2, 0.3] };
  const logger = { info() {}, warn() {} };
  const query = "Welcher Port gilt in billing-api?";
  const boosted = await runRecallPipeline({
    query, dbTable, embeddings, agentId: "a", topN: 1, canonicalEnabled: false,
    dedupEnabled: false, associativeEnabled: false, graphEdges: [], logger,
  });
  assert.equal(boosted.memories.length, 1);
  assert.equal(boosted.memories[0].entry.id, "billing");
  assert.equal(boosted.memories[0].scopeAnchorBoost, resolveScopeDisambiguationConfig().boost);
  assert.ok(boosted.memories.every((item) => item.entry.id !== "stranger"));

  const plain = await runRecallPipeline({
    query, dbTable, embeddings, agentId: "a", topN: 1, canonicalEnabled: false,
    dedupEnabled: false, associativeEnabled: false, graphEdges: [], logger,
    scopeDisambiguation: { enabled: false },
  });
  assert.equal(plain.memories[0].entry.id, "ingest");
  assert.equal(plain.memories[0].scopeAnchorBoost, undefined);

  const direct = applyScopeDisambiguation([
    { entry: { id: "ingest", text: "Port", groupTitle: "ingest-worker" }, score: 0.72 },
    { entry: { id: "billing", text: "Port", groupTitle: "billing-api" }, score: 0.7 },
  ], query, resolveScopeDisambiguationConfig());
  assert.deepEqual(direct.map((item) => item.entry.id), ["billing", "ingest"]);
});
