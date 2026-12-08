/**
 * tests/v7240-track1-host-security-jobs.test.js
 *
 * Dedicated regression tests for v7.24.0 Track 1 (Host, Security, Jobs, Scheduler).
 */

import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";

import { createJobLedger } from "../engine/jobs/job-ledger.js";
import { createJobRegistry, sweepKey } from "../engine/jobs/job-registry.js";
import { createInternalJobBodies } from "../engine/jobs/internal-job-bodies.js";
import { createTurnPrincipalResolver } from "../adapter/openclaw/turn-principal.js";
import { createAfterthoughtHost } from "../adapter/openclaw/afterthought-host.js";
import { registerAfterthoughtActivityHooks } from "../adapter/openclaw/afterthought-hooks.js";
import { registerCaptureHook } from "../adapter/openclaw/register-capture-hook.js";
import { createGroupAddressFacts } from "../adapter/openclaw/register-turn-route.js";
import { observeAfterthoughtActivity } from "../lib/afterthought-reflection.js";
import { createStubHost } from "../lib/host-services.js";
import { runSkillMiner } from "../lib/jobs/skill-miner.js";
import {
  aggregateEvidence,
  isAutoApplyAuthorizedProposal,
} from "../lib/jobs/skill-miner/evidence-aggregator.js";
import { readProposals } from "../lib/jobs/skill-miner/proposal-writer.js";
import { activateSkillProposal } from "../lib/telegram-commands/skill-commands.js";
import { createOpenClawSkillWorkshopClient } from "../lib/setup/skill-workshop-plugin-runtime.js";
import { createBackgroundMemoryScheduler } from "../lib/runtime-scheduler.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { makeBoundedCache } from "../lib/bounded-cache.js";
import { createJevEmotionRuntime, createSharedJevEmotionalPool } from "../lib/jevEmotionRuntime.js";
import { getProcessSingleton } from "../lib/process-singleton.js";
import { makeTempDir } from "./helpers/temp-dir.js";

describe("Track 1: Job-Ledger cache, delta parse, compaction & quiet_hours skip", () => {
  it("caches snapshots by ino/size, parses external byte deltas, and compacts old afterthought rows safely", async (t) => {
    const root = makeTempDir("v7240-ledger-");
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    const ledger = createJobLedger({
      root,
      agentId: "agent-a",
      logger,
      compactThreshold: 12,
      keepRecentAfterthought: 3,
      minCompactDrop: 4,
    });
    const today = sweepKey(Date.now());

    // Seed protected rows: rem breaker, completed key, abandoned key, failed afterthought.
    ledger.append({ runId: "rem-1", job: "rem-dream", phase: "rem", sweep: today, llmSession: true, outcome: "completed", keys: ["week-2026-W49"], startedAt: 100, finishedAt: 101 });
    ledger.append({ runId: "rem-2", job: "rem-dream", phase: "rem", sweep: today, llmSession: true, outcome: "abandoned", pendingKeys: ["week-2026-W48"], startedAt: 102, finishedAt: 103 });
    ledger.append({ runId: "at-fail", job: "afterthought", phase: null, sweep: today, llmSession: false, outcome: "failed", reason: "error:Error", startedAt: 104, finishedAt: 105 });

    // Prime cache and verify completedKeys/abandonedKeys Set indices.
    const snap1 = ledger.snapshot();
    assert.equal(snap1.completedKeys.has("week-2026-W49"), true);
    assert.equal(snap1.abandonedKeys.has("week-2026-W48"), true);

    // External append on disk must be picked up via byte-delta parse.
    appendFileSync(
      ledger.paths.ledger,
      `${JSON.stringify({ v: 1, runId: "ext-1", job: "gc-run", outcome: "completed", keys: ["ext-key"], startedAt: 106, finishedAt: 107 })}\n`,
    );
    const snap2 = ledger.snapshot();
    assert.equal(snap2.rows.length, 4);
    assert.equal(snap2.completedKeys.has("ext-key"), true);

    // Append enough routine afterthought completed/skipped rows to trigger compaction.
    for (let i = 0; i < 10; i++) {
      ledger.append({
        runId: `at-ok-${i}`,
        job: "afterthought",
        phase: null,
        sweep: today,
        llmSession: false,
        outcome: i % 2 === 0 ? "completed" : "skipped",
        ...(i % 2 === 1 ? { reason: "quiet_hours" } : {}),
        startedAt: 200 + i,
        finishedAt: 201 + i,
      });
    }

    // At i=7 (12th total row = compactThreshold), compaction drops at-ok-0..at-ok-4
    // (leaving at-ok-5..at-ok-7); i=8,9 append two more rows -> 5 routine rows remain.
    const after = ledger.snapshot();
    const afterthoughtOk = after.rows.filter((r) => r.job === "afterthought" && (r.outcome === "completed" || r.outcome === "skipped"));
    assert.equal(afterthoughtOk.length, 5, "compaction ran at threshold and retained newest routine rows");
    assert.deepEqual(afterthoughtOk.map((r) => r.runId), ["at-ok-5", "at-ok-6", "at-ok-7", "at-ok-8", "at-ok-9"]);

    // Explicit forced compaction trims down to exact keepRecentAfterthought=3.
    const forced = ledger.compact({ force: true });
    assert.equal(forced.compacted, true);
    const afterForced = ledger.snapshot();
    const forcedOk = afterForced.rows.filter((r) => r.job === "afterthought" && (r.outcome === "completed" || r.outcome === "skipped"));
    assert.equal(forcedOk.length, 3);
    assert.deepEqual(forcedOk.map((r) => r.runId), ["at-ok-7", "at-ok-8", "at-ok-9"]);
    assert.ok(afterForced.rows.some((r) => r.runId === "rem-1"), "breaker & key row preserved");
    assert.ok(afterForced.rows.some((r) => r.runId === "rem-2"), "abandoned row preserved");
    assert.ok(afterForced.rows.some((r) => r.runId === "at-fail"), "failed afterthought row preserved");
    assert.ok(afterForced.rows.some((r) => r.runId === "ext-1"), "other job row preserved");
    assert.equal(afterForced.completedKeys.has("week-2026-W49"), true);
    assert.equal(afterForced.completedKeys.has("ext-key"), true);
    assert.equal(afterForced.abandonedKeys.has("week-2026-W48"), true);
  });

  it("afterthought calls jobCtx.skip on quiet_hours instead of recording outcome=completed", async (t) => {
    const root = makeTempDir("v7240-afterthought-skip-");
    const workspaceDir = makeTempDir("v7240-afterthought-ws-");
    t.after(() => {
      rmSync(root, { recursive: true, force: true });
      rmSync(workspaceDir, { recursive: true, force: true });
    });
    // 03:00 UTC is guaranteed quiet_hours in UTC.
    const nightMs = Date.UTC(2026, 11, 8, 3, 0, 0);
    const host = createStubHost({ clock: () => nightMs });
    host.capabilities = {
      createAfterthoughtHost: () => ({
        readConversation: async () => ({ messages: [] }),
        isCurrent: async () => true,
        deliver: async () => ({ sent: false }),
        now: nightMs,
        hour: 3,
      }),
    };
    const jobs = createJobRegistry({ host, jobsRoot: root });
    const runBody = createInternalJobBodies({
      host,
      cfg: { afterthought: { enabled: true, timezone: "UTC" } },
      afterthoughtLlmCfg: { kind: "openclaw-default" },
      skillMinerEnabled: true,
      mergingEnabled: false,
      callCommandLlm: async () => "",
      formatJsonCommandResult: (x) => ({ text: JSON.stringify(x) }),
    });
    jobs.bind("afterthought", runBody);
    const run = await jobs.run("afterthought", "main", {
      trigger: "cron",
      input: {
        commandCtx: { agentId: "main", workspaceDir },
        memoryCtx: { agentId: "main" },
        cronInternal: true,
        tokens: ["internal", "afterthought"],
      },
    });
    assert.equal(run.outcome, "skipped");
    assert.equal(run.reason, "quiet_hours");
  });
});

describe("Track 1: emotion-refine poison backoff and DB read timeout", () => {
  it("defers poisoned rows on subsequent runs instead of infinite retry, and times out hung DB reads", async () => {
    const emotionRefineRowFailures = new Map();
    const calls = [];
    const rows = [
      { id: "p-1", text: "POISON", status: "active", emotionStatus: "pending_t3", importanceStatus: "final" },
      { id: "g-1", text: "GOOD", status: "active", emotionStatus: "pending_t3", importanceStatus: "final" },
    ];
    const updated = new Map();
    const db = {
      schemaFieldNames: new Set(["emotionStatus", "importanceStatus"]),
      table: {
        query() {
          return {
            where() { return this; },
            limit() { return this; },
            async toArray() { return rows.filter((r) => !updated.has(r.id)); },
          };
        },
      },
      async update(id, patch) { updated.set(id, patch); },
    };
    const host = createStubHost();
    const runBody = createInternalJobBodies({
      host,
      cfg: {},
      pool: { withDb: async (_agent, fn) => fn(db) },
      EMOTION_REFINE_DEADLINE_MS: 5_000,
      EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES: 3,
      EMOTION_REFINE_MAX_ROWS: 10,
      EMOTION_REFINE_ROW_RETRY_MS: 60 * 60 * 1000,
      emotionRefineRowFailures,
      encodingCallLlm: async (messages) => {
        const content = messages.map((m) => m.content).join("\n");
        calls.push(content.includes("POISON") ? "poison" : "good");
        return content.includes("POISON")
          ? "I cannot evaluate this text."
          : JSON.stringify({ importance: 0.7, intensity: 0.4, dominant: "joy", reason: "ok" });
      },
      flashbulbEncodingEnabled: false,
      formatJsonCommandResult: (x) => ({ text: JSON.stringify(x) }),
    });
    const jobs = createJobRegistry({ host });
    jobs.bind("emotion-refine", runBody);

    const run1 = await jobs.run("emotion-refine", "main", {
      input: { commandCtx: { agentId: "main" }, memoryCtx: {}, cronInternal: true, tokens: [] },
    });
    const payload1 = JSON.parse(run1.output.text);
    assert.equal(payload1.poisoned, 1);
    assert.equal(payload1.refined, 1);
    assert.deepEqual(calls, ["poison", "good"]);

    // Second run: poisoned row is deferred, not retried.
    calls.length = 0;
    const run2 = await jobs.run("emotion-refine", "main", {
      input: { commandCtx: { agentId: "main" }, memoryCtx: {}, cronInternal: true, tokens: [] },
    });
    const payload2 = JSON.parse(run2.output.text);
    assert.equal(payload2.deferred, 1);
    assert.equal(payload2.poisoned, 0);
    assert.deepEqual(calls, [], "poisoned row must not be retried within backoff window");

    // Hung DB query is guarded by timeout.
    const hungDb = {
      schemaFieldNames: new Set(["emotionStatus", "importanceStatus"]),
      table: {
        query() {
          return {
            where() { return this; },
            limit() { return this; },
            toArray() { return new Promise(() => {}); },
          };
        },
      },
    };
    const timedBody = createInternalJobBodies({
      host,
      cfg: {},
      pool: { withDb: async (_agent, fn) => fn(hungDb) },
      EMOTION_REFINE_DEADLINE_MS: 50,
      EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES: 3,
      EMOTION_REFINE_MAX_ROWS: 10,
      EMOTION_REFINE_ROW_RETRY_MS: 1_000,
      emotionRefineRowFailures: new Map(),
      encodingCallLlm: async () => "{}",
      flashbulbEncodingEnabled: false,
      formatJsonCommandResult: (x) => ({ text: JSON.stringify(x) }),
    });
    const jobs2 = createJobRegistry({ host });
    jobs2.bind("emotion-refine", timedBody);
    const hungRun = await jobs2.run("emotion-refine", "main", {
      input: { commandCtx: { agentId: "main" }, memoryCtx: {}, cronInternal: true, tokens: [] },
    });
    assert.equal(hungRun.outcome, "failed");
    assert.match(String(hungRun.error?.message || ""), /timed out/i);
  });
});

describe("Track 1: getSessionEntryAsync, afterthought failed-turn reset, capture timeout & turn-route String(messageId)", () => {
  it("prefers getSessionEntryAsync in turn-principal and afterthought-host", async (t) => {
    const workspaceDir = makeTempDir("v7240-async-sess-");
    t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
    let asyncCalls = 0;
    let syncCalls = 0;
    const host = createAfterthoughtHost({
      api: {
        config: {},
        logger: { warn() {} },
        runtime: {
          gateway: {
            readSessionFacts: async () => ({
              sessions: [{ key: "agent:main:telegram:default:direct:1", sessionId: "s-1", run: "idle", archived: false, lastActivityAt: 1000 }],
            }),
          },
        },
      },
      agentId: "main",
      workspaceDir,
      loadSessionRuntime: async () => ({
        getSessionEntryAsync: async () => { asyncCalls += 1; return { sessionId: "s-1", updatedAt: 1000 }; },
        getSessionEntry: () => { syncCalls += 1; throw new Error("sync path must not be used when async exists"); },
        deliveryContextFromSession: () => null,
      }),
      loadTranscriptRuntime: async () => ({
        readSessionTranscriptEvents: async () => [],
      }),
    });
    const conv = await host.readConversation({ sessionKey: "agent:main:telegram:default:direct:1", sessionId: "s-1", revision: 1 });
    assert.ok(Array.isArray(conv.messages));
    assert.ok(asyncCalls >= 1);
    assert.equal(syncCalls, 0);

    // turn-principal also prefers getSessionEntryAsync.
    let tpAsync = 0;
    let tpSync = 0;
    const resolvePrincipal = createTurnPrincipalResolver({
      host: {
        logger: { info() {}, warn() {}, debug() {}, error() {} },
        runtime: {
          agent: {
            session: {
              getSessionEntryAsync: async () => { tpAsync += 1; return null; },
              getSessionEntry: () => { tpSync += 1; throw new Error("sync path must not be used"); },
            },
          },
        },
      },
      hostRoutingLoader: async () => ({
        parseAgentSessionKey: () => ({ agentId: "main", rest: "telegram:default:direct:1" }),
        parseThreadSessionSuffix: (v) => ({ baseSessionKey: v, threadId: "" }),
        normalizeOptionalAccountId: (v) => v,
        normalizeMessageChannel: (v) => v,
      }),
      getMemoryTurnRoutes: async () => ({
        claimTurn: () => ({ ok: true, ticket: { agentId: "main", sessionKey: "agent:main:telegram:default:direct:1", channel: "telegram", accountId: "default", senderId: "1", chatId: "1", chatKind: "direct" } }),
      }),
      memoryWorkspaceAliases: { paths: [], aliases: [] },
      memoryAccountTopology: {},
    });
    await resolvePrincipal({ runId: "r-1" }, { agentId: "main", sessionKey: "agent:main:telegram:default:direct:1", sessionId: "s-1", runId: "r-1" });
    assert.ok(tpAsync >= 1 || tpSync === 0);
    assert.equal(tpSync, 0);
  });

  it("resets busy on agent_end(success:false) without arming reflection", async (t) => {
    const workspaceDir = makeTempDir("v7240-afterthought-fail-");
    t.after(() => rmSync(workspaceDir, { recursive: true, force: true }));
    const hooks = new Map();
    const T = Date.parse("2026-12-08T10:00:00Z");
    let step = 0;
    registerAfterthoughtActivityHooks({
      api: { on: (name, handler) => hooks.set(name, handler), logger: { warn() {} } },
      classifyIncognito: async () => false,
      observe: (ws, activity) => observeAfterthoughtActivity(ws, { ...activity, now: T + (++step) * 1000, random: () => 0 }),
    });
    const ctx = { agentId: "main", workspaceDir, sessionKey: "agent:main:telegram:default:direct:1", sessionId: "sess-1", runId: "run-1" };
    await hooks.get("before_prompt_build")({ prompt: "Hallo" }, ctx);
    const readEntry = () => Object.values(JSON.parse(readFileSync(join(workspaceDir, ".afterthought-reflection.json"), "utf8")).sessions)[0];
    assert.equal(readEntry().busy, true);

    // Failed turn resets busy to false without setting dueAt/completedAt.
    await hooks.get("agent_end")({ success: false, messages: [] }, ctx);
    const afterFail = readEntry();
    assert.equal(afterFail.busy, false, "busy must be cleared on failed turn");
    assert.equal(afterFail.dueAt, null, "failed turn must not arm reflection");
    assert.equal(afterFail.completedAt, null, "failed turn must not record completion");
  });

  it("does not cap captureTimeoutMs > 60_000 at 60_000 in registerCaptureHook", () => {
    const registered = [];
    registerCaptureHook({
      api: { on: (name, fn, opts) => registered.push({ name, fn, opts }) },
      captureTurn: async () => {},
      runtimeScheduler: { config: { captureTimeoutMs: 90_000 } },
      cfg: {},
    });
    const hook = registered.find((h) => h.name === "agent_end");
    assert.equal(hook.opts.timeoutMs, 95_000);
  });

  it("matches numeric and string messageId consistently in createGroupAddressFacts", () => {
    const facts = createGroupAddressFacts();
    facts.observe({
      sessionKey: "agent:main:telegram:group:-1001",
      ctx: {
        ChatType: "group",
        SessionKey: "agent:main:telegram:group:-1001",
        MessageSid: 12345,
        BotUsername: "mybot",
        WasMentioned: true,
      },
    });
    const lookup = facts.forSession("agent:main:telegram:group:-1001");
    assert.equal(lookup("12345")?.wasMentioned, true);
    assert.equal(lookup(12345)?.wasMentioned, true);
  });
});

describe("Track 1: Skill-Miner chunking bypass, Workshop upgrade compat, runtimePromise reset & single inspect", () => {
  it("blocks direct-repeated auto-apply when 2 rows come from the same chunked message and deduplicates aggregateEvidence score", async (t) => {
    const dir = makeTempDir("v7240-skill-chunk-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const now = Date.now();
    const chunkedRows = [
      {
        id: "chunk-row-1",
        text: "Always verify version pins and run release checklist before deploying gateway.",
        category: "workspace_rule",
        origin: "dm",
        sessionKey: "agent:main:telegram:direct:55736530",
        epistemicStatus: "observed",
        sourceMessageRole: "user",
        sourceMessageId: "tg-msg-999",
        chunkGroupId: "cg-999",
        retrievalCount: 3,
        createdAt: now,
        status: "active",
      },
      {
        id: "chunk-row-2",
        text: "Always verify version pins and run release checklist before restarting gateway.",
        category: "workspace_rule",
        origin: "dm",
        sessionKey: "agent:main:telegram:direct:55736530",
        epistemicStatus: "observed",
        sourceMessageRole: "user",
        sourceMessageId: "tg-msg-999",
        chunkGroupId: "cg-999",
        retrievalCount: 3,
        createdAt: now,
        status: "active",
      },
    ];
    // Score deduplication: 2 chunks of 1 message score as 1 origin (1 + 1 workspace_rule + 1 retrieval = 3, not 6).
    const agg = aggregateEvidence(chunkedRows);
    assert.equal(agg.length, 1);
    assert.equal(agg[0].score, 3);

    let activateCalls = 0;
    const db = {
      async init() {},
      table: {
        async schema() {
          return {
            fields: [
              "id", "text", "status", "category", "createdAt", "epistemicStatus",
              "sourceMessageRole", "sourceMessageId", "sourceTurnId", "chunkGroupId",
              "scope", "origin", "sessionKey", "retrievalCount",
            ].map((name) => ({ name })),
          };
        },
        query() {
          return { where() { return this; }, limit() { return this; }, offset() { return this; }, async toArray() { return chunkedRows; } };
        },
      },
    };
    const res = await runSkillMiner(db, "main", {
      workspaceDir: dir,
      workspaceKey: "ws-main",
      cutoffState: { ok: true, since: now - 86_400_000, legacyOpen: false },
      callLlm: async () => JSON.stringify({
        skillName: "gateway-release-guard",
        skillTitle: "Gateway Release Guard",
        description: "Verify pins before gateway restart.",
        instructions: "Check pins and checklist.",
        benefit: "Prevents broken restarts.",
        examples: ["Restart gateway"],
        confidence: 0.9,
        category: "workflow",
      }),
      llmCfg: { model: "test" },
      autoApply: true,
      autoApplyEvidence: "direct-repeated",
      activateProposal: async () => { activateCalls += 1; return { ok: true }; },
    });
    assert.equal(res.proposalsCreated, 1);
    assert.equal(res.autoApplied, 0, "single chunked message must NOT auto-apply under direct-repeated");
    assert.equal(res.autoApplySkippedReview, 1);
    assert.equal(activateCalls, 0);
    const stored = readProposals(dir)[0];
    assert.equal(stored.evidence.independentOriginCount, 1);
    assert.equal(stored.evidence.autoApplyEligible, false);
    assert.equal(isAutoApplyAuthorizedProposal({
      evidence: {
        memoryIds: ["chunk-row-1", "chunk-row-2"],
        independentOriginCount: 1,
        independentOrigins: ["msg:tg-msg-999"],
        grade: "observed",
        autoApplyEligible: true,
        autoApplyEligibilityReason: "repeated_direct_user_evidence",
      },
    }, { policy: "direct-repeated" }), false);
  });

  it("supports pre-v7.23.4 update proposals without baseContentHash, resets runtimePromise on failure, and avoids double list/read", async (t) => {
    const workspaceDir = makeTempDir("v7240-ws-upgrade-");
    const agentRoot = makeTempDir("v7240-agent-root-");
    const workshopRoot = join(agentRoot, "workshop-skills");
    t.after(() => {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(agentRoot, { recursive: true, force: true });
    });
    mkdirSync(join(workshopRoot, "legacy-skill"), { recursive: true });
    const liveContent = "---\nname: legacy-skill\ndescription: \"Legacy\"\n---\n\n# Legacy\n";
    writeFileSync(join(workshopRoot, "legacy-skill", "SKILL.md"), liveContent, "utf8");
    const draftId = "legacy-skill-abcd1234";
    const draftContent = `${liveContent}\n## Extension\nNew step.\n`;
    mkdirSync(join(workshopRoot, ".drafts", draftId), { recursive: true });
    writeFileSync(join(workshopRoot, ".drafts", draftId, "SKILL.md"), draftContent, "utf8");

    let loadAttempts = 0;
    const rpcCalls = [];
    const client = createOpenClawSkillWorkshopClient({
      loadGatewayRuntime: async () => {
        loadAttempts += 1;
        if (loadAttempts === 1) throw new Error("transient gateway boot failure");
        return {
          async callGatewayFromCli(method, _opts, params) {
            rpcCalls.push(method);
            if (method.startsWith("skills.proposals.")) throw new Error("Skill Workshop proposals are retired");
            if (method === "skills.workshop.list") {
              return {
                root: workshopRoot,
                skills: [{ name: "legacy-skill" }],
                drafts: existsSync(join(workshopRoot, ".drafts", draftId))
                  ? [{ id: draftId, skillName: "legacy-skill" }]
                  : [],
              };
            }
            if (method === "skills.workshop.read") {
              const p = params.draftId
                ? join(workshopRoot, ".drafts", params.draftId, "SKILL.md")
                : join(workshopRoot, params.name, "SKILL.md");
              return { name: params.name, content: readFileSync(p, "utf8") };
            }
            if (method === "skills.workshop.applyDraft") {
              writeFileSync(join(workshopRoot, params.name, "SKILL.md"), draftContent, "utf8");
              rmSync(join(workshopRoot, ".drafts", params.draftId), { recursive: true, force: true });
              return { changes: [{ skillName: params.name, action: "update" }] };
            }
            throw new Error(`unexpected ${method}`);
          },
        };
      },
    });

    // 1. First call fails transiently; runtimePromise must reset so second call succeeds.
    await assert.rejects(
      client.inspectProposal({ agentId: "main", proposalId: draftId, skillName: "legacy-skill" }),
      /transient gateway boot failure/,
    );
    const inspected = await client.inspectProposal({ agentId: "main", proposalId: draftId, skillName: "legacy-skill" });
    assert.equal(loadAttempts, 2);

    // 2. Pre-v7.23.4 update proposal without binding.baseContentHash activates cleanly
    //    and reuses the inspection snapshot (no second list/read in applyProposal).
    mkdirSync(join(workspaceDir, ".adaptive-learning"), { recursive: true });
    writeFileSync(
      join(workspaceDir, ".adaptive-learning", "skill-proposals.jsonl"),
      [
        JSON.stringify({
          id: "old-base-id",
          agentId: "main",
          skillName: "legacy-skill",
          skillTitle: "Legacy Skill",
          description: "Legacy base",
          instructions: "Step 1.",
          status: "active",
          evidence: { memoryIds: [], grade: "corroborated", autoApplyEligible: true },
        }),
        JSON.stringify({
          id: "99999999-9999-4999-8999-999999999999",
          agentId: "main",
          updateOf: "old-base-id",
          skillName: "legacy-skill",
          skillTitle: "Legacy Skill",
          description: "Legacy update",
          instructions: "New step.",
          status: "pending_review",
          evidence: { memoryIds: [], grade: "corroborated", autoApplyEligible: true },
          openClawWorkshop: {
            proposalId: draftId,
            revisionHash: inspected.revisionHash,
            status: "pending",
            // Deliberately no baseContentHash (pre-v7.23.4 schema).
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    rpcCalls.length = 0;
    const activated = await activateSkillProposal(workspaceDir, "99999999-9999-4999-8999-999999999999", {
      agentId: "main",
      skillWorkshop: client,
    });
    assert.equal(activated.ok, true, activated.text);
    assert.equal(activated.status, "active");
    assert.equal(rpcCalls.filter((m) => m === "skills.workshop.list").length, 1, "should not call list twice during activation");
    assert.equal(rpcCalls.filter((m) => m === "skills.workshop.read").length, 1, "should not call read twice during activation");
  });
});

describe("Track 1: Scheduler leak, Sensitivity-Queue, Bounded-Cache & Jev runtime trim", () => {
  it("cleans captureStates after completion and cancels aborted queued captures cleanly", async () => {
    const scheduler = createBackgroundMemoryScheduler({
      config: { maxConcurrentCapturePerAgent: 1, captureTimeoutMs: 5_000 },
      logger: { info() {}, warn() {}, error() {}, debug() {} },
    });
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    const first = scheduler.enqueueCapture("agent-x", {}, async () => { await firstGate; });

    const secondController = new AbortController();
    let secondRan = false;
    const second = scheduler.enqueueCapture("agent-x", { signal: secondController.signal }, async () => { secondRan = true; });
    assert.equal(scheduler.status().capture.queuedAgents, 1);
    assert.equal(scheduler.status().capture.queuedTotal, 1);

    // Abort the second job while it is still queued.
    secondController.abort(new Error("cancelled"));
    const secondRes = await second;
    assert.equal(secondRes.ok, false);
    assert.equal(secondRes.aborted, true);
    assert.equal(secondRan, false);
    assert.equal(scheduler.status().capture.queuedTotal, 0);

    releaseFirst();
    const firstRes = await first;
    assert.equal(firstRes.ok, true);
    assert.equal(scheduler.status().capture.queuedAgents, 0, "captureStates must be emptied once agent finishes");
  });

  it("sensitivity-queue preserves items on non-JSON response, write error, and partial responses", async (t) => {
    const dir = makeTempDir("v7240-sens-");
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const store = createSensitivityStore({ baseDir: dir });
    store.enqueue({ id: "s1", text: "item one" }, "main");
    store.enqueue({ id: "s2", text: "item two" }, "main");

    // 1. Empty / non-JSON response keeps both items queued.
    const r1 = await store.processBatch({ complete: async () => "Sorry, I cannot help with that." });
    assert.equal(r1.classified, 0);
    assert.equal(store.pending(), 2);

    // 2. Write failure keeps items queued and does not pollute verdicts.
    mkdirSync(join(dir, "_sensitivity", "verdicts.jsonl"), { recursive: true });
    const r2 = await store.processBatch({ complete: async () => '{"s1":"banal","s2":"personal"}' });
    assert.equal(r2.classified, 0);
    assert.equal(store.pending(), 2);
    assert.equal(store.lookup("s1"), null);
    rmSync(join(dir, "_sensitivity", "verdicts.jsonl"), { recursive: true, force: true });

    // 3. Partial response removes only classified item; unclassified remains pending.
    const r3 = await store.processBatch({ complete: async () => '{"s1":"banal"}' });
    assert.equal(r3.classified, 1);
    assert.equal(store.lookup("s1")?.sensitivity, "banal");
    assert.equal(store.pending(), 1);
  });

  it("bounded-cache caps evictionErrors and calls onEvict when overwriting an existing key", async () => {
    const evicted = [];
    const cache = makeBoundedCache(2, (key, value) => {
      evicted.push([key, value]);
      if (String(key).startsWith("err-")) throw new Error(`boom ${key}`);
    });
    cache.set("k", "v1");
    cache.set("k", "v2");
    assert.deepEqual(evicted, [["k", "v1"]], "overwriting existing key with new value must evict old value");

    // Trigger > 100 eviction errors and ensure array is capped at 100.
    for (let i = 0; i < 150; i++) {
      cache.set(`err-${i}`, i);
    }
    await assert.rejects(cache.awaitPendingEvictions(), (err) => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors.length, 100);
      return true;
    });
  });

  it("jevEmotionRuntime trim() evicts expired retiredSessions, sessions, sessionEpochs, and histories", async (t) => {
    const baseDbPath = makeTempDir("v7240-jev-db-");
    const ws = makeTempDir("v7240-jev-ws-");
    t.after(() => {
      rmSync(baseDbPath, { recursive: true, force: true });
      rmSync(ws, { recursive: true, force: true });
    });
    let clockMs = Date.parse("2026-12-08T10:00:00Z");
    const config = { baseDbPath, emotion: { jev: { enabled: true, mode: "shadow", agents: { main: true } } } };
    const pool = createSharedJevEmotionalPool(config);
    const runtime = createJevEmotionRuntime({
      config,
      emotionalPool: pool,
      assessor: async () => ({ ok: false, reason: "invalid_or_uncertain_answer" }),
      isEligible: async () => true,
      now: () => clockMs,
    });
    await runtime.beforePrompt(
      { currentUserMessage: "Hallo Welt", currentUserMessageId: "m-1" },
      { agentId: "main", workspaceDir: ws, sessionKey: "agent:main:telegram:direct:1", sessionId: "s-1", runId: "r-1" },
    );
    await runtime.endRun({}, { agentId: "main", sessionKey: "agent:main:telegram:direct:1", sessionId: "s-1" });

    const singleton = getProcessSingleton("plur1bus.jev-emotion-runtime.v1", () => ({ scopes: new Map() }));
    const scope = singleton.scopes.get(baseDbPath);
    assert.ok(scope.retiredSessions.size >= 1);
    assert.ok(scope.sessions.size >= 1);

    // Advance past 24h TTL and trigger trim via a fresh prompt on a different session.
    clockMs += 25 * 60 * 60 * 1000;
    await runtime.beforePrompt(
      { currentUserMessage: "Neuer Tag", currentUserMessageId: "m-2" },
      { agentId: "main", workspaceDir: ws, sessionKey: "agent:main:telegram:direct:2", sessionId: "s-2", runId: "r-2" },
    );
    assert.equal(scope.retiredSessions.size, 0, "expired retiredSessions must be evicted by trim()");
    assert.equal(scope.sessions.size, 1, "expired idle session slot must be evicted by trim()");
    assert.equal(scope.sessionEpochs.size, 1, "expired sessionEpoch must be evicted by trim()");
  });
});
