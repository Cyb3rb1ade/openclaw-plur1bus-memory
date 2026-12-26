import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { processRetrievalLedger } from "../lib/jobs/memory-dynamics-maintenance.js";
import { createNeoStore } from "../lib/neo-arch.js";
import { completePendingReplyOutcomes, recordPendingReplyOutcome } from "../lib/reply-outcome-tracking.js";
import { resolveMemoryRequestContext } from "../lib/memory-request-context.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { createUserLedgerMaintenance, logSelectedRetrievals, scheduleReplyFeedback } from "../engine/recall/namespace-recall.js";

const id = "11111111-1111-4111-8111-111111111111";
const logger = { info() {}, warn() {}, error() {} };
for (const scope of ["agent-private", "user", "workspace"]) for (const local of scope === "agent-private" ? [false] : [false, true]) {
  test("A8-6 scoped response after interrupted retrieval " + scope + " local=" + local, async () => {
    const root = makeTempDir("owner-");
    const agentId = "main", sessionKey = "agent:main:telegram:one:direct:alice";
    const memoryCtx = resolveMemoryRequestContext({ workspaceDir: root, agentId, channel: "telegram",
      accountId: "one", userId: "alice", chatKind: "private", sessionKey });
    const partition = buildRemPartitions(memoryCtx).find(item => item.scope === scope);
    assert.ok(partition);
    const stores = p => createNeoStore(root, p.key);
    const row = { id, retrievalOperationId: null, memoryStrength: 0.4, retrievalCount: 4, scope,
      agentId: !local && scope === "user" ? "other" : agentId };
    const db = { init() {}, writeKey: () => root + id, getById: async () => ({ ...row }),
      update: async (_, patch) => Object.assign(row, patch) };
    const poolName = local || scope === "agent-private" ? "withWriteDb" : scope === "workspace" ? "withWorkspaceDb" : "withUserDb";
    const pool = { [poolName]: (_, fn) => fn(db) };
    let allowed = true, checks = 0;
    const deps = {
      logger, pool, sharedMemoryPool: pool, createOwnerBoundNeoStore: stores,
      createPartitionScopedDb(raw, p, ctx) {
        assert.equal(p.scope, scope);
        assert.equal(p.agentId, row.agentId);
        assert.equal(ctx, memoryCtx);
        assert.ok(allowed);
        checks++;
        return raw;
      },
      detachPostTurnWork: fn => fn,
      runtimeScheduler: { enqueueCapture: (_, meta, fn) => fn(new AbortController().signal) },
      workspacePolicyGuard: { automatic: () => ({ allowed }) },
      userReceipts: () => createNeoStore(join(root, "receipt"), "owner"),
    };
    deps.scheduleUserLedger = createUserLedgerMaintenance(deps);
    const targets = new Map();
    const namespace = local || scope === "agent-private" ? "private" : "shared-" + scope;
    logSelectedRetrievals({ agentId, memoryCtx, createOwnerBoundNeoStore: stores, feedbackTargets: targets },
      [{ entry: row, namespace: "synthetic" }], new Map([[id, namespace]]));
    await new Promise(resolve => setImmediate(resolve));
    const journal = stores(local ? buildRemPartitions(memoryCtx)[0] : partition);
    const [retrieval] = journal.readRetrievalLedger();
    let saves = 0;
    await assert.rejects(processRetrievalLedger(db, { ...journal, updateRunState(fn) {
      if (++saves === 2) throw new Error("interrupted");
      return journal.updateRunState(fn);
    } }, { agentId, workspaceKey: retrieval.workspaceKey, logger,
      receipts: scope === "user" && !local ? deps.userReceipts() : undefined }), /interrupted/);
    const input = { agentId, sessionKey, userPrompt: "Welche Aufgabe?", assistantText: "Die erste.",
      memoryIds: [id], feedbackTargets: targets, id: "original" };
    const pending = recordPendingReplyOutcome(root, input);
    assert.ok(pending.feedbackTargets?.length);
    const jobs = [];
    const submit = (ctx = memoryCtx) => completePendingReplyOutcomes(root, {
      agentId, sessionKey, replyText: "Danke, passt.", applyDynamics: true,
      prepareReplyFeedback: (item, feedback) => scheduleReplyFeedback(deps, ctx, item, feedback, fn => jobs.push(fn)),
    });
    await submit();
    assert.equal(row.retrievalCount, 5);
    assert.equal(jobs.length, 1);
    allowed = false;
    await jobs.shift()();
    assert.equal(row.retrievalCount, 5);
    allowed = true;
    recordPendingReplyOutcome(root, input);
    await submit();
    for (const job of jobs.splice(0)) await job();
    assert.ok(checks > 0);
    assert.equal(row.retrievalCount, 6);
    assert.ok(row.retrievalOperationId);
    recordPendingReplyOutcome(root, input);
    await submit();
    for (const job of jobs.splice(0)) await job();
    assert.equal(row.retrievalCount, 6);
    if (scope !== "agent-private") {
      recordPendingReplyOutcome(root, { ...input, id: "mismatch" });
      await submit({ ...memoryCtx, userPrincipal: "other", workspaceIdentity: "other" });
      assert.equal(jobs.length, 0);
    }
  });
}
