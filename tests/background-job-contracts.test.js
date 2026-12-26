import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { aggregateSkillMinerRuns } from "../engine/commands/command-helpers.js";
import { createPostTurnWorkers, postTurnStore } from "../engine/capture/post-turn-work.js";
import { createJobRegistry } from "../engine/jobs/job-registry.js";
import { remJobOutcome } from "../engine/jobs/rem-outcome.js";
import { createStubHost } from "../lib/host-services.js";
import { completePendingReplyOutcomes, readReplyOutcomeLog, recordPendingReplyOutcome } from "../lib/reply-outcome-tracking.js";
import { createNeoStore, turnEventsFromMessages } from "../lib/neo-arch.js";
import { createEpisode, extractEpisodesWithState, episodeRebuildSources, writeEpisodeToVault } from "../lib/episodes.js";
import { buildEpisodeAnchorEdges, canonicalGraphOwnership, writeGraphConstellationReport } from "../lib/memory-graph.js";
import { findActivatedMemories, lightDream, writeLightDreamToVault } from "../lib/dreaming/light-dream.js";
import { storeDreamAsMemory } from "../lib/dreaming/dream-narrative.js";
import { validateClusters } from "../lib/dreaming/rem-dream.js";
import { runConsolidation } from "../lib/jobs/daily-consolidation.js";
import { runFeedbackAnalyzer } from "../lib/jobs/feedback-analyzer.js";
import { jobStatus } from "../lib/job-output.js";

const agentId = "agent-a";
const workspaceKey = "team";
const logger = { warn() {}, info() {}, debug() {} };
const day = 86_400_000;
const epoch = Date.UTC(2027, 0, 18);
const makeStore = () => createNeoStore(makeTempDir(), workspaceKey, { hookAgentId: agentId });
function turn(id, offset = 0) {
  return { id, role: "user", content: "Remember the new release date", createdAt: new Date(epoch + offset).toISOString(), agentId, workspaceKey };
}

test("edited graph reports survive subsequent runs", () => {
  const dir = makeTempDir();
  const edges = buildEpisodeAnchorEdges([{ id: "ep", agentId }], [{ id: "m", scope: "agent-private", agentId }]);
  const path = writeGraphConstellationReport(edges, dir);
  appendFileSync(path, "manual annotation");
  const second = writeGraphConstellationReport(edges, dir);
  assert.notEqual(path, second);
  assert.match(readFileSync(path, "utf8"), /manual annotation$/);
  assert.equal(writeGraphConstellationReport(edges, dir), second);
});

test("retries retain one outcome and the feedback file contains the measured time range", async () => {
  const dir = makeTempDir();
  const params = { agentId, sessionKey: "chat", now: epoch };
  recordPendingReplyOutcome(dir, { ...params, userPrompt: "which date?", memoryIds: ["m"] });
  const reply = { ...params, replyText: "yes", applyDynamics: true };
  await assert.rejects(completePendingReplyOutcomes(dir, {
    ...reply, prepareReplyFeedback: async () => { throw Error("not ready"); },
  }), /not ready/);
  let calls = 0;
  const retry = now => completePendingReplyOutcomes(dir, { ...reply, now, prepareReplyFeedback: async () => { calls++; } });
  await Promise.all([retry(epoch + 1), retry(epoch + 2)]);
  assert.equal(calls, 1);
  assert.equal(readReplyOutcomeLog(dir).length, 1);
  const report = await runFeedbackAnalyzer(dir, agentId);
  assert.equal(report.totalEntries, 1);
  assert.ok(report.timeRange.from > 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, ".adaptive-learning", "feedback-report.json"))).timeRange, report.timeRange);
});

test("REM gives a late partition its full budget across a legacy week key and keeps the private diary outcome", async () => {
  let now = epoch;
  const host = createStubHost({ clock: () => now });
  const jobs = createJobRegistry({ host, jobsRoot: makeTempDir() });
  const key = "rem:w:a:private:2027-W02";
  const late = "rem:w:a:workspace:2027-W02";
  jobs.bind("rem-dream", (_name, ctx) => {
    ctx.noteDiary({ written: true });
    ctx.noteDiary({ written: false, reason: "not_attempted" });
    if (now < epoch + 2 * day) ctx.notePendingKey(key.replace("W02", "W2"));
    else {
      if (!ctx.isAbandonedKey(key)) ctx.notePendingKey(key);
      ctx.notePendingKey(late);
    }
    ctx.setDiaryTarget(null, { disabled: true });
    return ctx.incomplete("no_narrative");
  });
  const runs = [];
  for (let n = 0; n < 5; n++, now += day) runs.push(await jobs.run("rem-dream", agentId));
  assert.deepEqual(runs[2].diary, { written: true });
  assert.deepEqual(runs[2].abandonedKeys, [key]);
  assert.deepEqual(runs[2].pendingKeys, [late]);
  assert.deepEqual(runs[3].pendingKeys, [late]);
  assert.deepEqual(runs.map(r => r.outcome), ["incomplete", "incomplete", "incomplete", "incomplete", "abandoned"]);
  assert.equal(remJobOutcome([{ result: { report: { patternsFound: 0, runKey: key } } }], { narrativeExpected: true }).outcome, "completed");
});

test("activation and dream persistence both request the agent embedding route", async () => {
  const agents = [];
  const embeddings = { async embed(_text, opts) { agents.push(opts.agentId); return [1, 0]; } };
  const db = { search: async () => [], store: async () => {} };
  await findActivatedMemories(["insight"], db, embeddings, agentId);
  assert.ok(await storeDreamAsMemory({ db, embeddings, narrative: "An ordinary night.", agentId }));
  assert.deepEqual(agents, [agentId, agentId]);
});

test("post-turn state is isolated across interleaved sessions and refuses a backwards continuation", async () => {
  const store = makeStore();
  const a = postTurnStore(store, "chat-a");
  const b = postTurnStore(store, "chat-b");
  const first = await extractEpisodesWithState([turn("a")], { agentId, sessionKey: "chat-a" });
  a.recordHook("agent_end", { lastProcessedMessageCount: 6, openEpisode: first.openEpisode });
  assert.equal(b.readHooks(6).agent_end?.lastProcessedMessageCount ?? 0, 0);
  b.recordHook("agent_end", { lastProcessedMessageCount: 2 });
  assert.equal(a.readHooks(8).agent_end.lastProcessedMessageCount, 6);
  assert.equal(b.readHooks(3).agent_end.openEpisode, undefined);
  for (const [sessionKey, offset] of [["chat-b", 100], ["chat-a", -100]]) {
    const next = await extractEpisodesWithState([turn("b", offset)], { agentId, sessionKey, openEpisode: first.openEpisode });
    assert.equal(next.continuedId, null);
  }
});

test("an upgrade cannot attribute a global count or a hook session ID to the first session", () => {
  const store = makeStore();
  const messages = [{ role: "user", content: "same message" }];
  const ids = sessionKey => turnEventsFromMessages(messages, { agentId, workspaceKey, sessionKey }).map(t => t.id);
  store.recordHook("agent_end", {
    lastProcessedMessageCount: 1, episodedTurnIds: ids("chat-a"), openEpisode: { id: "foreign" },
  });
  // The new agent_end counter may have already overwritten the old session ID.
  store.recordHook("agent_end", { agentId, sessionId: "chat-b" });
  const first = postTurnStore(store, "chat-b").readHooks(1);
  assert.equal(first.agent_end?.lastProcessedMessageCount ?? 0, 0);
  assert.equal(first.agent_end?.openEpisode, undefined);
  assert.equal(first.knownEpisodedTurnIds.has(ids("chat-b")[0]), false);
  assert.equal(first.knownEpisodedTurnIds.has(ids("chat-a")[0]), true);
  postTurnStore(store, "chat-a").recordHook("agent_end", { lastProcessedMessageCount: 1 });
  assert.equal(postTurnStore(store, "chat-a").readHooks().knownEpisodedTurnIds.has(ids("chat-a")[0]), true,
    "the session's own watermark does not end the proof of v7.29.3");
});

test("a repeated message in a suffix has the corresponding full journal ID even after filtering", () => {
  const messages = [{ role: "user", content: "ok" }, { role: "system", content: "ignore" }, { role: "user", content: "ok" }];
  const journal = turnEventsFromMessages(messages, { agentId });
  const sources = new Map();
  const suffix = turnEventsFromMessages(messages, { agentId, skipMessages: 2, onTurn: (msg, event) => sources.set(msg, event.id) });
  assert.equal(suffix.length, 1);
  assert.equal(suffix[0].id, journal[1].id);
  assert.equal(sources.get(messages[2]), journal[1].id);
  assert.notEqual(suffix[0].id, journal[0].id);
});

test("episode rebuild rejects a partial journal and ambiguous legacy windows", () => {
  const turns = [turn("a"), turn("b", 1000)];
  const ep = createEpisode(turns);
  const byId = new Map(turns.map(t => [t.id, t]));
  assert.equal(episodeRebuildSources(ep, byId, turns).turns.length, 2);
  byId.delete("b");
  assert.deepEqual(episodeRebuildSources(ep, byId, turns).turns, []);
  const window = turns.map(t => ({ ...t, sessionId: t.id }));
  assert.deepEqual(episodeRebuildSources(ep, new Map(), window).turns, []);
  window[1].sessionId = "a";
  assert.equal(episodeRebuildSources(ep, new Map(), window).byWindow, true);
});

test("episode commit anchors only corresponding source rows after the split", async () => {
  const turns = [turn("a"), turn("b", 3_600_000)];
  const edges = [];
  const episodes = [];
  const neoStore = { readHooks: () => ({}), recordHook() {}, appendEpisodes: rows => episodes.push(...rows), appendGraphEdges: rows => edges.push(...rows) };
  const workers = createPostTurnWorkers({ logger, mergingEnabled: false });
  const ownership = canonicalGraphOwnership({ agentId, scope: "agent-private" });
  const episodeSources = ["a", "b", "other"].map(turnId => ({ turnId, id: "row-" + turnId, ownership }));
  const ok = await workers.runEpisodePostTurn({ agentId, ctx: { workspaceKey }, sessionKey: "x", neoStore, normalizedTurns: turns, digestHash: "abc", episodeSources });
  assert.equal(ok, true);
  assert.equal(episodes.length, 2);
  assert.equal(edges.length, 2);
  for (const episode of episodes) {
    const bound = edges.find(edge => [edge.source, edge.target].includes("episode-" + episode.id));
    assert.ok([bound.source, bound.target].includes("row-" + episode.memoryIds[0]));
  }
});

test("the emergency append cap protects a pending item and evicts a weaker one", async () => {
  const names = ["PLUR1BUS_NEO_MAX_RECORDS", "PLUR1BUS_NEO_CAP_CHECK_BYTES"];
  const before = names.map(name => process.env[name]);
  let module;
  try {
    process.env[names[0]] = "500";
    process.env[names[1]] = "262144";
    module = await import("../lib/neo-arch.js?test-append-cap");
  } finally {
    names.forEach((name, i) => { if (before[i] === undefined) delete process.env[name]; else process.env[name] = before[i]; });
  }
  const store = module.createNeoStore(makeTempDir(), "team");
  store.appendTurns(Array.from({ length: 501 }, (_, i) => ({ id: String(i), content: "x".repeat(600), status: i ? "candidate" : "pending" })));
  const records = readFileSync(store.paths.turns, "utf8").trim().split("\n").map(line => JSON.parse(line));
  assert.equal(records.length, 500);
  assert.equal(records[0].id, "0");
});

test("private daily maintenance honors dry runs and throttles follow-up runs", async () => {
  let purges = 0;
  const db = { async purgeExpired() { purges++; return 3; } };
  const opts = { neoStore: makeStore(), workspaceDir: makeTempDir(), aclPartition: { agentId, scope: "agent-private" } };
  const dry = await runConsolidation(db, agentId, { ...opts, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(purges, 0);
  const active = await runConsolidation(db, agentId, opts);
  assert.equal(active.expiredDeleted, 3);
  assert.equal((await runConsolidation(db, agentId, opts)).reason, "rate_limited");
  assert.equal(purges, 1);
});

test("a failed partition next to a skipped one fails the job", () => {
  const skipped = { scope: "workspace", result: { skipped: true, reason: "shared_workspace_absent" } };
  const failed = { scope: "agent-private", failed: true };
  const report = aggregateSkillMinerRuns([failed, skipped], agentId);
  assert.equal(report.reason, "all_partitions_failed");
  assert.deepEqual(report.failedPartitions, ["agent-private"]);
  assert.equal(aggregateSkillMinerRuns([skipped], agentId).reason, "all_partitions_skipped");
  const partial = aggregateSkillMinerRuns([failed, { scope: "workspace", result: { scanned: 2 } }], agentId);
  assert.deepEqual([partial.skipped, partial.reason, partial.partialFailure], [undefined, undefined, true]);
});

test("skill partition reasons survive projection and complete failures reach the ledger", async () => {
  for (const reason of ["shared_user_absent", "shared_workspace_absent"]) {
    assert.equal(jobStatus("skill-miner", { partitions: [{ reason }] }).partitions[0].reason, reason);
  }
  const host = createStubHost();
  const jobs = createJobRegistry({ host, jobsRoot: makeTempDir() });
  const run = createInternalJobBodies({
    host, aggregateSkillMinerRuns, skillMinerEnabled: true, skillMinerLlmCfg: {}, createOwnerBoundNeoStore: makeStore,
    skillMinerCfg: {}, pool: { withDb() { throw Error("db offline"); } }, formatJsonCommandResult: value => value,
  });
  jobs.bind("skill-miner", run);
  const result = await jobs.run("skill-miner", agentId, { input: { commandCtx: { agentId }, memoryCtx: { agentId } } });
  assert.equal(result.outcome, "failed");
  assert.equal(result.output.reason, "all_partitions_failed");
  assert.equal(jobStatus("skill-miner", { reason: "all_partitions_skipped" }).reason, "all_partitions_skipped");
});

test("split REM components respect the size limit and validate centroid membership", () => {
  const rows = Array.from({ length: 101 }, (_, id) => ({ id, vector: id ? [1, 0] : [-1, 0] }));
  const result = validateClusters([rows.map(r => r.id)], rows);
  assert.deepEqual(result.outliers, [0]);
  assert.equal(result.clusters.flat().length, 100);
  assert.ok(result.clusters.every(cluster => cluster.length >= 3 && cluster.length <= 50));
});

test("light dreams count turns, and skip instructions already owned by Neo", async () => {
  const turns = [{ ...turn("a"), content: "Bitte immer die kurze Variante zeigen" }, turn("b")];
  const neoStore = makeStore();
  const result = await lightDream({ turns, neoStore, db: {}, logger, callLlm: async () => "[]", narrativeCfg: { enabled: false } });
  assert.equal(result.behaviorCandidateCount, 0);
  const entry = writeLightDreamToVault({ ...result, insights: ["one"], aclScope: "agent-private" }, makeTempDir(), turns);
  assert.equal(entry.written, true);
  assert.match(readFileSync(entry.path, "utf8"), /turn_count: 2/);
});

test("episode metadata quotes commas and mapping separators", () => {
  const ep = createEpisode([turn("a")], { location: "group" });
  const { path } = writeEpisodeToVault({ ...ep, turningPoint: "Decision: Friday", topics: ["Mail, Calendar"] }, makeTempDir());
  const body = readFileSync(path, "utf8");
  assert.ok(body.includes('turning_point: "Decision: Friday"'));
  assert.ok(body.includes('topics: ["Mail, Calendar"]'));
});

test("a full emotion read window reports a lower bound", async () => {
  const query = { where() { return this; }, limit(n) { this.n = n; return this; }, async toArray() { return Array(this.n).fill({}); } };
  const db = { table: { query: () => query }, schemaFieldNames: new Set(["importanceStatus", "emotionStatus"]) };
  const body = createInternalJobBodies({
    host: { logger }, pool: { withDb: (_agent, fn) => fn(db) }, formatJsonCommandResult: item => item,
    EMOTION_REFINE_MAX_ROWS: 2, EMOTION_REFINE_DEADLINE_MS: 1000, emotionRefineRowFailures: new Map(),
  });
  const result = await body("emotion-refine", { input: { commandCtx: { agentId } }, skip: (_reason, reply) => reply });
  assert.equal(result.pending, 3);
  assert.equal(result.pendingLowerBound, true);
});
