import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import { createRecallPhaseTimer, minProcessingFromRatio } from "../lib/recall-phase-timer.js";
import { createBackgroundMemoryScheduler } from "../lib/runtime-scheduler.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const vec = () => [0.1, 0.1, 0.1, 0.1];
const embeddings = { dim: 4, async embed() { return vec(); }, async embedQuery() { return vec(); } };

function row(id, distance) {
  return {
    id, text: `text ${id}`, summary: `summary ${id}`, category: "fact", origin: "dm", status: "active",
    importance: 0.5, memoryStrength: 1, _distance: distance, scope: "agent-private", agentId: "agent-a",
    storedBy: "agent-a", workspaceId: "", workspaceKey: "", ownerUserId: "",
  };
}

function table(rows) {
  return {
    vectorSearch() { return { limit() { return { async toArray() { return rows; } }; } }; },
    query() { return { where() { return { limit() { return { async toArray() { return []; } }; } }; } }; },
  };
}

async function runWith(phaseTimer) {
  let rerankCalls = 0;
  const reranker = {
    async rerank(_q, docs) { rerankCalls++; return docs.map((_, i) => ({ index: docs.length - 1 - i })); },
  };
  const result = await runRecallPipeline({
    agentId: "agent-a",
    query: "alpha",
    dbTable: table([row("a", 0.1), row("b", 0.2)]),
    embeddings,
    workspaceDir: null,
    topN: 2,
    recallMinScore: 0.1,
    importanceBoost: 0,
    canonicalEnabled: false,
    reranker,
    rerankCandidates: 10,
    rerankerTimeoutMs: 1000,
    phaseTimer,
    softBudgetFallback: true,
    decisionTrace: true,
  });
  return { result, rerankCalls };
}

describe("soft budget: queue wait must not prevent reranking", () => {
  it("minProcessingFromRatio: 0 or invalid switches the guarantee off", () => {
    assert.equal(minProcessingFromRatio(8000, 0.5), 4000);
    assert.equal(minProcessingFromRatio(8000, 0), 0);
    assert.equal(minProcessingFromRatio(8000, -1), 0);
    assert.equal(minProcessingFromRatio(8000, Number.NaN), 0);
    assert.equal(minProcessingFromRatio(8000, 5), 8000);
  });

  it("a recall that waited past the soft budget in the queue is still reranked", async () => {
    const now = Date.now();
    const timer = createRecallPhaseTimer({
      softBudgetMs: 8000, hardTimeoutMs: 20000, startedAt: now - 9000, minProcessingMs: 4000,
    });
    timer.markProcessingStart(now);
    assert.equal(timer.isSoftBudgetExceeded(), false);
    const { result, rerankCalls } = await runWith(timer);
    assert.equal(rerankCalls, 1);
    assert.ok(!result.trace.guards.some((g) => g.name === "soft-budget"));
  });

  it("without the guarantee the same recall falls back (v7.25.2 behaviour)", async () => {
    const now = Date.now();
    const timer = createRecallPhaseTimer({ softBudgetMs: 8000, hardTimeoutMs: 20000, startedAt: now - 9000 });
    timer.markProcessingStart(now);
    assert.equal(timer.isSoftBudgetExceeded(), true);
    const { result, rerankCalls } = await runWith(timer);
    assert.equal(rerankCalls, 0);
    assert.ok(result.trace.guards.some((g) => g.name === "soft-budget"));
    assert.equal(timer.summary().softBudgetFallback, undefined);
  });

  it("the hard timeout minus safety margin caps the extended deadline", () => {
    const now = Date.now();
    // soft 8 s, hard 15 s, 14 s already in the queue: the slot grace (+4 s)
    // would end at 18 s; the cap is 15 - 2 = 13 s (already past).
    const timer = createRecallPhaseTimer({
      softBudgetMs: 8000, hardTimeoutMs: 15000, startedAt: now - 14000, minProcessingMs: 4000,
    });
    timer.markProcessingStart(now);
    assert.equal(timer.softDeadlineAt(), now - 14000 + 13000, "cut to hard timeout minus margin, past already");
    assert.ok(timer.softDeadlineAt() >= now - 14000 + 8000, "never below the old soft deadline");
    assert.equal(timer.isSoftBudgetExceeded(), true);
    // 5 s in the queue: grace (+4 s -> 9 s) is below the cap (13 s).
    const t2 = createRecallPhaseTimer({
      softBudgetMs: 8000, hardTimeoutMs: 15000, startedAt: now - 5000, minProcessingMs: 4000,
    });
    t2.markProcessingStart(now);
    assert.equal(t2.softDeadlineAt(), now + 4000);
    // 11 s in queue: grace (+4 s -> 15 s) is cut to the cap 13 s.
    const t3 = createRecallPhaseTimer({
      softBudgetMs: 8000, hardTimeoutMs: 15000, startedAt: now - 11000, minProcessingMs: 4000,
    });
    t3.markProcessingStart(now);
    assert.equal(t3.softDeadlineAt(), now - 11000 + 13000);
  });

  it("without queue wait the deadline and the timing are unchanged", () => {
    const now = Date.now();
    const plain = createRecallPhaseTimer({ softBudgetMs: 8000, hardTimeoutMs: 15000, startedAt: now });
    const graced = createRecallPhaseTimer({ softBudgetMs: 8000, hardTimeoutMs: 15000, startedAt: now, minProcessingMs: 4000 });
    graced.markProcessingStart(now + 2);
    assert.equal(graced.softDeadlineAt(), now + 8000);
    assert.equal(plain.softDeadlineAt(), now + 8000);
    const s = plain.summary();
    assert.deepEqual(Object.keys(s).sort(), ["activePhase", "completed", "elapsedMs", "errors", "exceededBudget", "hardTimeoutMs", "softBudgetMs"].sort());
  });

  it("a fallback is noted once with its reason and reported on the summary", () => {
    const now = Date.now();
    const seen = [];
    const queued = createRecallPhaseTimer({
      softBudgetMs: 100, hardTimeoutMs: 100000, startedAt: now - 150, minProcessingMs: 50,
      onSoftBudgetFallback: (info) => seen.push(info),
    });
    queued.markProcessingStart(now - 100); // 50 ms queue wait, grace to now - 50 -> base wins? no: slot+50 = now-50 < base(now-50)
    // base = now - 50; slot + 50 = now - 50: equal, no extension -> processing
    queued.noteSoftBudgetFallback();
    queued.noteSoftBudgetFallback();
    assert.equal(seen.length, 1);
    assert.equal(seen[0].reason, "processing");

    const seen2 = [];
    const t = createRecallPhaseTimer({
      softBudgetMs: 100, hardTimeoutMs: 100000, startedAt: now - 300, minProcessingMs: 250,
      onSoftBudgetFallback: (info) => seen2.push(info),
    });
    t.markProcessingStart(now - 100); // 200 ms queue, deadline = now + 150 > base
    t.noteSoftBudgetFallback();
    assert.equal(seen2[0].reason, "queue");
    assert.equal(t.summary().softBudgetFallback.reason, "queue");
    assert.ok(seen2[0].queueWaitMs >= 200);
  });
});

describe("soft budget grace through the scheduler", () => {
  function makeScheduler(overrides = {}) {
    const lines = [];
    const scheduler = createBackgroundMemoryScheduler({
      config: { maxConcurrentRecall: 1, recallTimeoutMs: 3000, eventLoopLagSnapshot: false, pressureGateEnabled: false, ...overrides },
      logger: { info() {}, warn(m) { lines.push(String(m)); }, error() {}, debug() {} },
    });
    return { scheduler, lines };
  }

  it("a waiting recall gets processing time from its slot on, the hard timeout still holds", async () => {
    const { scheduler } = makeScheduler();
    let release;
    const gate = new Promise((r) => { release = r; });
    const first = scheduler.runRecall({ timeoutMs: 3000 }, () => gate);
    const startedAt = Date.now();
    const timer = createRecallPhaseTimer({
      softBudgetMs: 150, hardTimeoutMs: 3000, startedAt, minProcessingMs: 400, safetyMarginMs: 100,
    });
    let exceededAtStart;
    const second = scheduler.runRecall({ timeoutMs: 3000, phaseTimer: timer }, async () => {
      exceededAtStart = timer.isSoftBudgetExceeded();
      return "ok";
    });
    await sleep(250); // queue wait beyond the soft budget
    release("done");
    await first;
    const res = await second;
    assert.equal(res.ok, true);
    assert.equal(exceededAtStart, false);
    assert.ok(timer.summary().queueWaitMs >= 200);
    assert.ok(timer.elapsedMs() >= 250, "total time stays honest");
  });

  it("the hard timeout is still enforced for a recall stuck in the queue", async () => {
    const { scheduler } = makeScheduler({ recallTimeoutMs: 120 });
    let release;
    const first = scheduler.runRecall({ timeoutMs: 5000 }, () => new Promise((r) => { release = r; }));
    const timer = createRecallPhaseTimer({ softBudgetMs: 50, hardTimeoutMs: 120, startedAt: Date.now(), minProcessingMs: 5000 });
    const res = await scheduler.runRecall({ timeoutMs: 120, phaseTimer: timer }, async () => "late");
    assert.equal(res.timedOut, true);
    release();
    await first;
  });

  it("noteSoftBudgetFallback counts per reason, logs it and shows it in status", () => {
    const { scheduler, lines } = makeScheduler();
    scheduler.noteSoftBudgetFallback({ reason: "queue", queueWaitMs: 9000, processingMs: 4000, deadlineMs: 13000 });
    scheduler.noteSoftBudgetFallback({ reason: "processing", queueWaitMs: 0, processingMs: 8000, deadlineMs: 8000 });
    scheduler.noteSoftBudgetFallback({ reason: "processing" });
    assert.deepEqual(scheduler.status().recall.softBudgetFallback, { queue: 1, processing: 2 });
    assert.ok(lines.some((l) => l.includes("soft budget fallback reason=queue") && l.includes("queueWaitMs=9000")));
  });
});
