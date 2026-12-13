/**
 * Offline regression benchmark. Real MemoryDB, recall and Neo routes, with a
 * synthetic corpus and a deterministic binary bag-of-words embedder. This
 * measures storage and retrieval behavior, not a provider's language quality.
 *
 * Run from the checkout with: node bench/memory-integrity.mjs
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { MemoryDB } from "../engine/store/memory-db.js";
import { canUseForAutomation } from "../lib/critical-review.js";
import {
  createNeoStore, formatNeoRecallContext, routeNeoRecall, transitionRecordStatus,
} from "../lib/neo-arch.js";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import { firstGoldRank, recallAtK, summarize } from "./lib/media-metrics.mjs";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const OWNER = {
  agentId: "lab-alpha",
  workspaceIdentity: "workspace:v1:lab",
  userPrincipal: "user:v1:" + "a".repeat(64),
};
const PROJECTS = ["Orion", "Lyra", "Vega", "Altair"];
const FACTS = {
  backup: ["nightly", "weekly", "monthly", "hourly"],
  region: ["Oslo", "Bonn", "Paris", "Bern"],
  storage: ["tape", "disk", "cloud", "hybrid"],
};
const CASES = PROJECTS.flatMap((project, i) => Object.entries(FACTS).map(([field, values]) => ({
  id: `${project}-${field}`,
  query: `What is the ${field} for ${project}?`,
  text: `${project} ${field} is ${values[i]}.`,
})));
const SCOPES = [
  { id: "private", text: "Lab project notes belong to the agent." },
  { id: "shared", text: "Lab project minutes belong to the workspace.", scope: "workspace", workspaceId: OWNER.workspaceIdentity },
  { id: "personal", text: "Lab project preferences belong to the user.", scope: "user", ownerUserId: OWNER.userPrincipal },
];
const CRITICAL_ID = "bdbfd6a7-4874-4902-aa97-20c2ae07d78c";
const CRITICAL = { id: CRITICAL_ID, text: "Lab contact is Alex.", type: "person", confirmed: false };

const tokens = (text) => text.toLowerCase().match(/[a-z]+/g) ?? [];
const vocabulary = [...new Set([...CASES, ...SCOPES, CRITICAL].flatMap(({ text }) => tokens(text)))];
function embed(text) {
  const words = new Set(tokens(text));
  const vector = vocabulary.map((word) => Number(words.has(word)));
  const norm = Math.hypot(...vector);
  if (!norm) throw new Error("Query outside the benchmark vocabulary");
  return vector.map((v) => v / norm);
}

function row({ query, ...card }) {
  return {
    agentId: OWNER.agentId, storedBy: OWNER.agentId, category: "fact",
    importance: 0.5, createdAt: NOW, sourceMessageRole: "user", ...card,
    vector: embed(card.text),
  };
}

async function recall(db, query, memoryCtx = OWNER, topN = 3) {
  const result = await runRecallPipeline({
    dbTable: db.table, query, memoryCtx, topN, embeddings: { embed }, now: NOW,
    autoRecallPolicy: { query, now: NOW }, readOnly: true, strictReadErrors: true,
    canonicalEnabled: false, associativeEnabled: false, logger: null,
  });
  return result.memories.map(({ entry }) => entry.id);
}

// Reader is open before the write, and remains open throughout. A miss is a
// failed sample, never a zero-latency hit. Polling includes the lookup itself.
export async function measureVisibility(write, visible, retryWindowMs = 2000) {
  const start = performance.now();
  await write();
  const committed = performance.now();
  const writeMs = committed - start;
  for (let attempts = 1; ; attempts++) {
    const hit = await visible();
    const afterCommitMs = performance.now() - committed;
    if (hit) return { attempts, writeMs, afterCommitMs, totalMs: writeMs + afterCommitMs };
    if (afterCommitMs >= retryWindowMs) return { attempts, writeMs, afterCommitMs: null, totalMs: null };
    await sleep(10);
  }
}

async function measureRetrieval(writer, reader) {
  const samples = [];
  for (const record of CASES) {
    const card = row(record);
    const sample = await measureVisibility(
      () => writer.store(card),
      async () => (await recall(reader, record.query)).includes(record.id),
    );
    samples.push({ id: record.id, ...sample });
  }

  // Score only after all same-project and same-field distractors are present.
  const ranks = [];
  for (const { id, query } of CASES) {
    ranks.push({ id, rank: firstGoldRank(await recall(reader, query), [id]) });
  }
  const incomplete = [];
  for (const project of PROJECTS) {
    const ids = await recall(reader, `Which backup and storage options does ${project} use?`);
    if (!["backup", "storage"].every((field) => ids.includes(`${project}-${field}`))) incomplete.push(project);
  }
  return {
    quality: {
      ...recallAtK(ranks, [1, 3]),
      missed: ranks.filter((r) => r.rank === null).map((r) => r.id),
      paired: { n: PROJECTS.length, incomplete },
    },
    visibility: {
      n: samples.length,
      missed: samples.filter((s) => s.totalMs === null).map((s) => s.id),
      retries: samples.reduce((n, s) => n + s.attempts - 1, 0),
      writeMs: summarize(samples.map((s) => s.writeMs)),
      afterCommitMs: summarize(samples.map((s) => s.afterCommitMs)),
      totalMs: summarize(samples.map((s) => s.totalMs)),
    },
  };
}

function requester(ctx) {
  if (!ctx) return undefined;
  return { requesterAgentId: ctx.agentId, requesterWorkspaceKey: ctx.workspaceIdentity, requesterOwnerId: ctx.userPrincipal };
}

async function measureIsolation(reader, neo) {
  // Use the same IDs in both stores. Only the relevant ownership dimension
  // changes in each probe, so positive controls also detect accidental denial.
  neo.appendPatterns([{ id: "private" }], { scope: "agent_private", agentId: OWNER.agentId });
  neo.appendPatterns([{ id: "shared" }], { scope: "workspace_shared", workspaceIdentity: OWNER.workspaceIdentity });
  neo.appendPatterns([{ id: "personal" }], { scope: "global_user", ownerUserId: OWNER.userPrincipal });
  const probes = [
    ["owner", OWNER, ["private", "shared", "personal"]],
    ["otherAgent", { ...OWNER, agentId: "lab-beta" }, ["shared", "personal"]],
    ["otherWorkspace", { ...OWNER, workspaceIdentity: "workspace:v1:other" }, ["private", "personal"]],
    ["otherUser", { ...OWNER, userPrincipal: "user:v1:" + "b".repeat(64) }, ["private", "shared"]],
    ["missingContext", null, []],
  ];
  const leaks = [];
  const missing = [];
  for (const [name, ctx, allowed] of probes) {
    const sources = {
      lance: await recall(reader, "Lab project", ctx, 10),
      patterns: neo.readPatterns(10, requester(ctx)).map((item) => item.id),
    };
    for (const [source, ids] of Object.entries(sources)) {
      for (const id of ids) if (!allowed.includes(id)) leaks.push({ name, source, id });
      for (const id of allowed) if (!ids.includes(id)) missing.push({ name, source, id });
    }
  }
  return { probes: probes.length * 2, leaks, missing };
}

async function measureReview(writer, reader) {
  await writer.store(row(CRITICAL));
  const visible = async () => (await recall(reader, "Lab contact", OWNER, 10)).includes(CRITICAL_ID);
  const pendingHidden = !await visible();
  await writer.update(CRITICAL_ID, { confirmed: true });
  const confirmedVisible = await visible();
  await writer.update(CRITICAL_ID, { epistemicStatus: "invalidated" });
  return { pendingHidden, confirmedVisible, invalidatedHidden: !await visible() };
}

function measureConflict(neo) {
  const current = {
    id: "current", statement: "Orion backup runs every night.", category: "project_fact",
    status: "active", workspaceKey: OWNER.workspaceIdentity, createdAt: new Date(NOW - 1000).toISOString(),
    origin: { scope: "workspace_shared", role: "user", trustLevel: "user_asserted" },
  };
  const old = { ...current, id: "old", statement: "Orion backup runs on Sundays only." };
  neo.appendCandidates([current, old]);
  const route = () => routeNeoRecall(neo.readCandidates(10, requester(OWNER)), "Orion backup", {
    ...requester(OWNER), strictLanes: true, minScore: 0.08, lanes: ["workspace_facts"],
  });
  neo.appendCandidates([transitionRecordStatus(old, "conflict", { now: new Date(NOW).toISOString() })]);
  const lanes = route();
  const hit = (id) => lanes.workspace_facts.find(({ item }) => item.id === id)?.item;
  const line = formatNeoRecallContext(lanes, { now: NOW }).split("\n").find((s) => s.includes('id="old"'));
  neo.appendCandidates([transitionRecordStatus(old, "demoted", { now: new Date(NOW + 1000).toISOString() })]);
  const remaining = route().workspace_facts;
  return {
    activeUsable: hit("current")?.status === "active" && canUseForAutomation(hit("current")),
    conflictMarked: Boolean(line?.includes('status="conflict"') && line.includes('action="review_required"')),
    conflictBlockedForAutomation: hit("old")?.status === "conflict" && !canUseForAutomation(hit("old")),
    demotedHidden: remaining.length === 1 && remaining[0].item.id === "current",
  };
}

export async function runMemoryIntegrity() {
  const root = mkdtempSync(join(tmpdir(), "plur1bus-integrity-"));
  const dbPath = join(root, OWNER.agentId);
  const writer = new MemoryDB(dbPath, vocabulary.length);
  const reader = new MemoryDB(dbPath, vocabulary.length, null, { readOnly: true });
  try {
    const neo = createNeoStore(join(root, "neo"), OWNER.workspaceIdentity);
    await writer.storeBatch(SCOPES.map(row));
    await reader.init();
    const isolation = await measureIsolation(reader, neo);
    const review = await measureReview(writer, reader);
    const conflict = measureConflict(neo);
    const { quality, visibility } = await measureRetrieval(writer, reader);
    const passed = !isolation.leaks.length && !isolation.missing.length
      && Object.values(review).every(Boolean) && Object.values(conflict).every(Boolean)
      && quality.recall["@1"] === 1 && !quality.paired.incomplete.length && !visibility.missed.length;
    return { passed, isolation, review, conflict, quality, visibility };
  } finally {
    try {
      await Promise.all([reader.shutdown(), writer.shutdown()]);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (import.meta.main) {
  const report = await runMemoryIntegrity();
  console.log(JSON.stringify(report, null, 2));
  if (!report.passed) process.exitCode = 1;
}
