import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createPlur1busCommandRunner } from "../engine/commands/plur1bus-command.js";
import { runAfterthoughtJob } from "../lib/afterthought.js";
import { recordFeedback } from "../lib/feedback-log.js";
import { InterpretationOverlayStore } from "../lib/interpretation-overlay.js";
import { runFeedbackAnalyzer } from "../lib/jobs/feedback-analyzer.js";
import { runProactiveCheck } from "../lib/jobs/proactive-check.js";
import { runReflectionJob } from "../lib/jobs/reflection-job.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { createNeoStore, createTurnEvent } from "../lib/neo-arch.js";
import { runOverlayAuditCommand } from "../lib/overlay-commands.js";
import { completePendingReplyOutcomes, readReplyOutcomeLog, recordPendingReplyOutcome } from "../lib/reply-outcome-tracking.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { fencedJson } from "./helpers/fenced-json.js";

test("overlay commands recheck owner, user, live target and trigger cards before audit or mutation", async () => {
  const workspaceDir = makeTempDir();
  const context = (agentId, userId) => resolveMemoryRequestContext({
    workspaceDir, agentId, userId, channel: "telegram", accountId: "primary",
  });
  const memoryCtx = context("a", "1");
  const own = randomUUID(), foreign = randomUUID(), deleted = randomUUID();
  const cards = new Map([
    [own, { id: own, agentId: "a", text: "mine" }],
    [foreign, { id: foreign, agentId: "b", text: "private" }],
    [deleted, { id: deleted, agentId: "a", status: "deleted", text: "deleted" }],
  ]);
  const db = { getByIds: async ids => new Map(ids.filter(id => cards.has(id)).map(id => [id, cards.get(id)])) };
  const run = createPlur1busCommandRunner({
    cfg: { continuityEngine: { doctor: { enabled: true } } },
    host: { config: () => ({}) }, knownPlur1busActions: new Set(["memory"]), obsidianActionNames: new Set(),
    isSensitiveChatRead: () => true, isDestructiveAction: () => false, checkAuth: () => null,
    checkArgsLength: () => null, parsePlur1busArgs: ctx => ctx.args.split(" "),
    resolveRegisteredMemoryContext: () => memoryCtx, workspacePolicyGuard: { decision: () => ({ allowed: true }) },
    pool: { withReadOnlyReadDbs: (agentId, fn) => { assert.equal(agentId, "a"); return fn([{ db }]); } },
    sharedMemoryPool: { withWorkspaceReadDb: (_, fn) => fn(null), withUserReadDb: (_, fn) => fn(null) },
    getNeoStore: () => ({}), resolveDenialLocale: () => ({ lang: "en" }),
  });
  const command = args => run({ agentId: "a", workspaceDir, args: "memory " + args });
  const add = async (ctx, text, targetMemoryId = own, trigger = targetMemoryId) => {
    const access = ctx && { memoryCtx: ctx, readableIds: ids => new Set(ids) };
    const store = new InterpretationOverlayStore(workspaceDir, access);
    const id = randomUUID();
    assert.equal(await store.append({
      id, targetMemoryId, shiftType: "meaning", triggerContext: text, shiftDescription: text,
      provenance: { triggerMemoryIds: [trigger] },
    }), true);
    return id;
  };
  const visible = await add(memoryCtx, "visible");
  const hidden = await add(context("b", "1"), "foreign agent");
  await add(context("a", "2"), "foreign user");
  await add(memoryCtx, "foreign target", foreign);
  await add(memoryCtx, "revoked trigger", own, foreign);
  await add(memoryCtx, "deleted card", deleted);
  await add(null, "unstamped legacy");

  const listed = fencedJson((await command("overlays")).text);
  assert.deepEqual(listed.overlays.map(o => o.id), [visible]);
  const anonymous = await runOverlayAuditCommand({ workspaceDir, subCommand: "overlays" });
  assert.equal(fencedJson(anonymous.text).count, 0);
  assert.equal(fencedJson((await command("doctor")).text).totalOverlays, 1);
  assert.equal(fencedJson((await command("doctor overlay " + hidden)).text).found, false);
  assert.match((await command("overlay " + hidden)).text, /No overlay found/);
  assert.equal((await command("disable-overlay " + hidden)).ok, false);
  assert.equal((await command("supersede-overlay " + hidden + " private")).ok, false);
  assert.equal((await command("supersede-overlay " + visible + " newer")).ok, true);
  assert.equal(fencedJson((await command("overlay " + visible)).text).successors.length, 1);
  cards.delete(own);
  assert.equal(fencedJson((await command("overlays")).text).count, 0);
});

test("reflection and feedback isolate identical session ids and bind all derived cards to their agent", async () => {
  const workspaceDir = makeTempDir();
  const store = createNeoStore(workspaceDir, "team");
  const job = agentId => runReflectionJob({ workspaceDir, agentId, workspaceKey: "team", store });
  for (const agentId of ["a", "b"]) {
    store.appendTurns([createTurnEvent({ agentId, workspaceKey: "team", sessionId: "same", content: "topic " + agentId })]);
    store.appendRetrievalLedger([{ id: randomUUID(), agentId, sessionId: "same", memory: { text: "topic" + agentId } }]);
    recordFeedback(workspaceDir, "query", "same", agentId === "a" ? "positive" : "negative", {}, { agentId });
  }
  store.appendTurns([createTurnEvent({ agentId: "b", workspaceKey: "team", sessionId: "foreign", content: "latest" })]);
  const first = await job("a");
  assert.equal(first.sessionId, "same");
  assert.equal(first.metrics.total, 1);
  assert.equal(first.metrics.positive, 1);
  assert.equal((await job("a")).reason, "already_reflected");
  const b = await runReflectionJob({ workspaceDir, agentId: "b", capturedSessionId: "same", store });
  assert.equal(b.metrics.negative, 1);
  for (const agentId of ["a", "b"]) {
    const requester = { requesterAgentId: agentId };
    assert.equal(store.readBehaviorCards(20, requester).length, 1);
    const cards = store.readCandidates(20, requester);
    assert.ok(cards.length);
    assert.ok(cards.every(row => row.agentId === agentId && row.statement.includes("topic" + agentId)));
    const report = await runFeedbackAnalyzer(workspaceDir, agentId);
    assert.equal(report.totalEntries, 1);
    assert.equal(report.negativeCount, agentId === "b" ? 1 : 0);
  }
  assert.equal((await job(undefined)).reason, "missing_agent");
  assert.equal((await runFeedbackAnalyzer(workspaceDir)).totalEntries, 0);
});

test("proactive detection never embeds other agents' turns and has independent daily limits", async () => {
  const workspaceDir = makeTempDir();
  const now = Date.parse("2026-07-15T12:00:00Z");
  const turns = ["a", "b"].flatMap(agentId => [1, 2, 3].map(day => ({
    id: agentId + day, agentId, content: "integration " + agentId + day,
    workspaceKey: "team", visibility: { scope: "workspace_shared" }, createdAt: now - day * 86400000,
  })));
  for (const agentId of ["a", "b"]) {
    const embedded = [];
    const store = { readTurns: (_, requester) => { assert.equal(requester.requesterAgentId, agentId); return turns; } };
    const result = await runProactiveCheck(store, agentId, {
      workspaceDir, workspaceKey: "team", now, threshold: 0,
      embedFn: text => { embedded.push(text); return [1, 0]; },
    });
    assert.ok(result.nudgesGenerated > 0);
    assert.equal(embedded.length, 3);
    assert.ok(embedded.every(text => text.includes(" " + agentId)));
  }
  const patterns = readFileSync(join(workspaceDir, ".adaptive-learning", "patterns.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.deepEqual(patterns.map(row => row.agentId), ["a", "b"]);
  assert.ok(patterns.every(row => row.turnIds.every(id => id.startsWith(row.agentId))));
});

test("outcome readers filter by agent and session before the result cap or model call", async () => {
  const workspaceDir = makeTempDir();
  for (const [agentId, sessionKey] of [["a", "s1"], ["a", "s2"], ["b", "s1"]]) {
    const params = { agentId, sessionKey, memoryIds: [randomUUID()] };
    recordPendingReplyOutcome(workspaceDir, { ...params, userPrompt: agentId + sessionKey });
    await completePendingReplyOutcomes(workspaceDir, { ...params, replyText: "Was genau meinst du?" });
  }
  const read = options => readReplyOutcomeLog(workspaceDir, { limit: 1, ...options }).map(row => row.userPrompt);
  assert.deepEqual(read({ agentId: "a" }), ["as2"]);
  assert.deepEqual(read({ agentId: "a", sessionKey: "s1" }), ["as1"]);
  assert.deepEqual(read({ agentId: "a", sessionKey: "" }), []);
  const result = await runAfterthoughtJob({
    workspaceDir, agentId: "c", now: Date.now() + 45 * 60000, hour: 12, llmCfg: {},
    callLlm: () => assert.fail("foreign prompt sent to model"),
  });
  assert.equal(result.reason, "no_candidate");
});
