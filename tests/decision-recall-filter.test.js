import test from "node:test";
import assert from "node:assert/strict";
import { projectRecallEntry } from "../lib/recall-pipeline.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { createRecallPhaseTimer } from "../lib/recall-phase-timer.js";
import { createRecallDecisionTrace } from "../lib/recall-decision-trace.js";
import {
  buildDocumentQuestions, createDecisionRecallFilter, decisionFilterFor, isSafeIrrelevant,
  normalizeDecisionFilterConfig, planRemovals,
} from "../lib/decision-recall-filter.js";

const id = (i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
const rows = Array.from({ length: 12 }, (_, i) => ({
  id: id(i), text: `fact number ${i} about topic ${i}`, summary: `fact ${i}`, storedBy: "a", agentId: "a", scope: "agent-private",
  status: "active", _distance: 0.1 + i * 0.01, memoryStrength: 1, ...(i === 6 ? { neverForget: 1 } : {}),
}));
const table = (list) => ({ vectorSearch() { return { limit(n) { return { async toArray() { return structuredClone(list.slice(0, n)); } }; } }; } });
const choice = (value, confidence = 0.99, extra = {}) => ({
  kind: "choice", choice: value, confidence,
  probabilities: { relevant: value === "relevant" ? confidence : 0, irrelevant: value === "irrelevant" ? confidence : 0, uncertain: value === "uncertain" ? confidence : 0 },
  ...extra,
});
function fakeClient({ irrelevant = [], route = "typesafe", view = {}, ask = null, confidence = 0.99 } = {}) {
  const calls = { peek: 0, ask: 0, last: null };
  return {
    calls,
    peek(use, opts) { calls.peek++; return { available: true, route, reason: null, timeoutMs: Math.min(600, opts?.budgetMs ?? 600), estimateMs: null, ...view }; },
    async ask(request) {
      calls.ask++; calls.last = request;
      if (ask) return ask(request);
      const answers = {};
      for (const key of Object.keys(request.questions)) answers[key] = choice(irrelevant.includes(Number(key.slice(1))) ? "irrelevant" : "relevant", confidence);
      return { ok: true, route, host: null, ms: 5, answers };
    },
  };
}
const logs = () => { const lines = []; return { lines, info: (m) => lines.push(m), warn: () => {} }; };

async function recall({ filter = null, list = rows, extra = {}, timer = createRecallPhaseTimer({ softBudgetMs: 60000 }), trace = null } = {}) {
  const snapshot = list.map((row) => ({ ...projectRecallEntry(row), _distance: row._distance }));
  const logger = logs();
  const result = await runMergedNamespaceRecall(
    [{ namespace: "agent-private", sourceKind: "private", db: { table: table(snapshot) } }],
    {
      query: "what do I know", agentId: "a", embeddings: { async embedQuery() { return [1, 0]; } },
      topN: 12, budget: 12, candidateTopK: 40, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false,
      logger, ...(filter ? { decisionFilter: filter } : {}), ...extra,
    },
    trace, timer,
  );
  return { result, logger, ids: result.memories.map((m) => m.entry.id) };
}
const make = (client, cfg = { mode: "on" }, surface = "auto") => {
  const runtime = createDecisionRecallFilter({ getClient: () => client });
  return { runtime, filter: decisionFilterFor({ recallCfg: { decisionFilter: cfg }, runtime, surface }) };
};

test("config: unknown or missing means off, thresholds are clamped", () => {
  assert.equal(normalizeDecisionFilterConfig(undefined).mode, "on", "7.26.2: the default is on");
  assert.equal(normalizeDecisionFilterConfig({}).mode, "on");
  assert.deepEqual(normalizeDecisionFilterConfig(undefined).minConfidence, { typesafe: 0.7, custom: 0.7, local: 0.7 });
  assert.equal(normalizeDecisionFilterConfig({ mode: "maybe" }).mode, "off");
  assert.equal(normalizeDecisionFilterConfig({ mode: "shadow" }).mode, "shadow");
  const cfg = normalizeDecisionFilterConfig({ mode: "on", minConfidence: { local: 0.99, custom: 0.2 } });
  assert.deepEqual(cfg.minConfidence, { typesafe: 0.7, custom: 0.5, local: 0.99 });
  assert.equal(normalizeDecisionFilterConfig({ minConfidence: 0.9 }).minConfidence.typesafe, 0.9);
  assert.equal(cfg.maxDocChars, 300);
});

test("mode off and an unbound memory_recall tool build no filter; the experience level only masks", () => {
  const runtime = createDecisionRecallFilter({});
  assert.ok(decisionFilterFor({ recallCfg: {}, runtime }), "no config means on");
  assert.equal(decisionFilterFor({ recallCfg: {}, runtime: null }), null);
  assert.equal(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "off" } }, runtime }), null);
  assert.ok(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "on" } }, runtime }));
  assert.equal(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "on" } }, runtime, surface: "tool" }), null);
  assert.ok(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "shadow", tool: true } }, runtime, surface: "tool" }));
  const gate = (on) => ({ enabled: (_agent, feature) => { assert.equal(feature, "decisionFilter"); return on; } });
  assert.equal(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "on" } }, runtime, experienceGate: gate(false) }), null);
  assert.ok(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "on" } }, runtime, experienceGate: gate(true) }));
  assert.equal(decisionFilterFor({ recallCfg: { decisionFilter: { mode: "on" } }, runtime: null }), null);
});

test("off changes nothing: the result equals the recall without the setting and no client is asked", async () => {
  const client = fakeClient({ irrelevant: [4, 5, 7] });
  const { filter } = make(client, { mode: "off" });
  const base = await recall();
  const off = await recall({ filter });
  assert.equal(filter, null);
  assert.deepEqual(JSON.stringify(off.result), JSON.stringify(base.result));
  assert.equal(client.calls.peek + client.calls.ask, 0);
  assert.ok(!off.logger.lines.some((l) => l.includes("decision filter")));
});

test("shadow asks and logs but removes nothing", async () => {
  const client = fakeClient({ irrelevant: [4, 5, 7] });
  const { filter, runtime } = make(client, { mode: "shadow" });
  const base = await recall();
  const out = await recall({ filter });
  assert.deepEqual(out.ids, base.ids);
  assert.equal(client.calls.ask, 1);
  const line = out.logger.lines.find((l) => l.includes("decision filter"));
  assert.match(line, /mode=shadow route=typesafe docs=12 sent=\d+ removed=0 would=3 .* outcome=shadow/);
  assert.equal(runtime.stats().wouldRemove, 3);
  assert.equal(runtime.stats().removed, 0);
});

test("on removes only sure irrelevant hits and never the protected ones", async () => {
  const base = await recall();
  const order = base.ids;
  const pos = (k) => order[k];
  // hits at positions 0..2 are protected, 6 is never-forget, 4/5/8 may go
  const neverForgetPos = order.indexOf(id(6));
  const wanted = [0, 1, 2, neverForgetPos, 4, 5, 8].filter((v, i, a) => a.indexOf(v) === i);
  const client = fakeClient({ irrelevant: wanted });
  const { filter } = make(client);
  const out = await recall({ filter });
  const removed = order.filter((x) => !out.ids.includes(x));
  assert.deepEqual(new Set(removed), new Set([pos(4), pos(5), pos(8)].filter((x) => x !== undefined)));
  for (const k of [0, 1, 2]) assert.ok(out.ids.includes(pos(k)));
  assert.ok(out.ids.includes(id(6)));
  const sent = Object.keys(client.calls.last.questions);
  assert.ok(!sent.includes("d0") && !sent.includes("d1") && !sent.includes("d2"), "protected hits are not even sent");
  assert.ok(!sent.includes(`d${neverForgetPos}`));
  const state = JSON.parse(client.calls.last.state);
  assert.ok(state.documents.every((d) => d.text.length <= 300));
  assert.match(out.logger.lines.find((l) => l.includes("decision filter")), /removed=3 .* outcome=ok/);
});

test("uncertain answers and low confidence keep the hit", async () => {
  const client = fakeClient({ ask: async (request) => ({ ok: true, route: "typesafe", answers: Object.fromEntries(Object.keys(request.questions).map((k, i) => [k, i % 2 ? choice("uncertain") : choice("irrelevant", 0.6)])) }) });
  const { filter } = make(client);
  const base = await recall();
  const out = await recall({ filter });
  assert.deepEqual(out.ids, base.ids);
});

test("planRemovals: 60 percent rule and the minimum stock", () => {
  const answers = (list) => Object.fromEntries(list.map((i) => [`d${i}`, choice("irrelevant")]));
  const minConfidence = { typesafe: 0.95, custom: 0.95, local: 0.95 };
  // 10 hits, 7 proposed: more than 60 percent, all stay
  assert.deepEqual(planRemovals({ answers: answers([3, 4, 5, 6, 7, 8, 9]), evaluated: [3, 4, 5, 6, 7, 8, 9], total: 10, route: "typesafe", minConfidence }),
    { remove: [], proposed: 7, limited: "share" });
  // 10 hits, 5 proposed: exactly 50 percent but stock stays 5
  assert.deepEqual(planRemovals({ answers: answers([5, 6, 7, 8, 9]), evaluated: [5, 6, 7, 8, 9], total: 10, route: "typesafe", minConfidence }).remove, [5, 6, 7, 8, 9]);
  // 6 hits, 2 proposed: only 1 may go (stock 5), the lowest-ranked
  assert.deepEqual(planRemovals({ answers: answers([4, 5]), evaluated: [3, 4, 5], total: 6, route: "typesafe", minConfidence }),
    { remove: [5], proposed: 2, limited: "floor" });
  // 5 hits: nothing may go
  assert.deepEqual(planRemovals({ answers: answers([3, 4]), evaluated: [3, 4], total: 5, route: "typesafe", minConfidence }).remove, []);
});

test("custom and local need plausible probabilities, typesafe only the confidence", () => {
  const odd = choice("irrelevant", 0.97, { probabilities: { relevant: 0.99, irrelevant: 0.97, uncertain: 0 } });
  assert.equal(isSafeIrrelevant(odd, 0.95, false), true);
  assert.equal(isSafeIrrelevant(odd, 0.95, true), false);
  assert.equal(isSafeIrrelevant(choice("irrelevant", 0.97), 0.95, true), true);
  assert.equal(isSafeIrrelevant(choice("irrelevant", 0.94), 0.95, true), false);
  assert.equal(isSafeIrrelevant({ kind: "score", score: 1, confidence: 1 }, 0.95, false), false);
  assert.equal(isSafeIrrelevant(choice("irrelevant", 1.5), 0.95, false), false);
});

test("a per-route threshold applies", async () => {
  const client = fakeClient({ irrelevant: [4, 5], route: "custom", confidence: 0.96 });
  const strict = make(client, { mode: "on", minConfidence: { custom: 0.99 } });
  const base = await recall();
  assert.deepEqual((await recall({ filter: strict.filter })).ids, base.ids);
  const loose = make(client, { mode: "on", minConfidence: { custom: 0.9 } });
  assert.equal((await recall({ filter: loose.filter })).ids.length, base.ids.length - 2);
});

test("every failure keeps all hits", async () => {
  const base = await recall();
  const failures = [
    { ask: async () => ({ ok: false, fallback: "timeout", route: "typesafe" }), outcome: "timeout" },
    { ask: async () => ({ ok: false, fallback: "transport", route: "typesafe" }), outcome: "transport" },
    { ask: async () => ({ ok: false, fallback: "invalid-response", route: "typesafe" }), outcome: "invalid-response" },
    { ask: async () => { throw new Error("boom"); }, outcome: "error" },
    { ask: async () => ({ ok: true, route: "typesafe", answers: {} }), outcome: "ok" },
  ];
  for (const failure of failures) {
    const { filter, runtime } = make(fakeClient({ ask: failure.ask }));
    const out = await recall({ filter });
    assert.deepEqual(out.ids, base.ids, failure.outcome);
    assert.equal(Object.keys(runtime.stats().outcomes)[0], failure.outcome);
  }
});

test("client reasons end as skips without a request", async () => {
  const base = await recall();
  const cases = [
    [{ available: false, reason: "breaker-open" }, "breaker-open"],
    [{ available: false, reason: "egress-blocked" }, "egress-blocked"],
    [{ available: false, reason: "route-too-slow", route: "local", estimateMs: 30000 }, "skipped:route-too-slow"],
    [{ available: false, reason: "local-busy", route: "local" }, "local-busy"],
  ];
  for (const [view, outcome] of cases) {
    const client = fakeClient({ view });
    const { filter, runtime } = make(client);
    assert.deepEqual((await recall({ filter })).ids, base.ids);
    assert.equal(client.calls.ask, 0, outcome);
    assert.equal(runtime.stats().outcomes[outcome], 1);
  }
});

test("the time budget decides before any request", async () => {
  const client = fakeClient({ irrelevant: [4, 5] });
  const { filter, runtime } = make(client);
  const exceeded = createRecallPhaseTimer({ softBudgetMs: 1 });
  exceeded.start("x");
  await new Promise((r) => setTimeout(r, 10));
  await recall({ filter, timer: exceeded });
  assert.equal(client.calls.ask, 0);
  // plenty of budget in total but less than timeout + reserve left
  const tight = createRecallPhaseTimer({ softBudgetMs: 1200, softDeadlineAt: Date.now() + 1200 });
  await recall({ filter, timer: tight });
  assert.equal(client.calls.ask, 0);
  assert.equal(runtime.stats().outcomes["skipped:budget"], 2);
});

test("the keyword fallback and small lists skip the filter", async () => {
  const client = fakeClient({ irrelevant: [4] });
  const { filter, runtime } = make(client);
  await recall({ filter, list: rows.slice(0, 5) });
  assert.equal(runtime.stats().outcomes["skipped:small"], 1);
  const direct = await runtime.apply({ cfg: filter.cfg, query: "q", memories: rows.slice(0, 10).map((r) => ({ entry: r })), docText: ({ entry }) => entry.text, fallback: true });
  assert.equal(direct.outcome, "skipped:fallback");
  assert.equal(client.calls.ask, 0);
});

test("the abort signal reaches the client", async () => {
  const controller = new AbortController();
  const client = fakeClient({ ask: async ({ signal }) => { assert.equal(signal, controller.signal); return { ok: false, fallback: "aborted", route: "typesafe" }; } });
  const { filter } = make(client);
  const base = await recall();
  assert.deepEqual((await recall({ filter, extra: { signal: controller.signal } })).ids, base.ids);
});

test("the trace guard is always passed and carries no texts", async () => {
  const client = fakeClient({ irrelevant: [4, 5] });
  const { filter } = make(client);
  const trace = createRecallDecisionTrace({ query: "q" });
  await recall({ filter, trace });
  const guard = trace.guards.find((g) => g.name === "decision-filter");
  assert.equal(guard.passed, true);
  assert.doesNotMatch(guard.reason, /fact number/);
});

test("two namespaces: the filter runs once on the merged list", async () => {
  const client = fakeClient({ irrelevant: [4, 5] });
  const { filter } = make(client);
  const a = rows.slice(0, 6).map((r) => ({ ...projectRecallEntry(r), _distance: r._distance }));
  const b = rows.slice(6).map((r) => ({ ...projectRecallEntry({ ...r, scope: "agent-private" }), _distance: r._distance }));
  const logger = logs();
  const result = await runMergedNamespaceRecall([
    { namespace: "agent-private", sourceKind: "private", db: { table: table(a) } },
    { namespace: "workspace", sourceKind: "workspace", optional: true, db: { table: table(b) } },
  ], { query: "q", agentId: "a", embeddings: { async embedQuery() { return [1, 0]; } }, topN: 12, budget: 12, candidateTopK: 40, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false, logger, decisionFilter: filter }, null, createRecallPhaseTimer({ softBudgetMs: 60000 }));
  assert.equal(client.calls.ask, 1);
  assert.ok(result.memories.length <= 12);
});

test("buildDocumentQuestions skips non-strings and stays inside the state limit", () => {
  const built = buildDocumentQuestions("q", ["a", null, "b".repeat(100)], { maxStateChars: 120 });
  assert.deepEqual(built.evaluated, [0]);
  assert.deepEqual(Object.keys(built.questions), ["d0"]);
  assert.equal(JSON.parse(built.state).documents.length, 1);
});

test("stats count runs, removal rate and percentiles without texts", async () => {
  const client = fakeClient({ irrelevant: [4, 5] });
  const { filter, runtime } = make(client);
  await recall({ filter });
  await recall({ filter });
  const stats = runtime.stats();
  assert.equal(stats.runs, 2);
  assert.equal(stats.removed, 4);
  assert.ok(stats.removalRate > 0 && stats.removalRate < 1);
  assert.ok(stats.p50 != null && stats.p95 != null);
  assert.doesNotMatch(JSON.stringify(stats), /fact number/);
});

test("sent counts only requests that reached the transport", async () => {
  const refused = fakeClient({ ask: async () => ({ ok: false, fallback: "url-policy", route: "custom" }) });
  const a = make(refused);
  await recall({ filter: a.filter });
  assert.equal(a.runtime.stats().sent, 0, "a refusal before the transport sent nothing");
  const timedOut = fakeClient({ ask: async () => ({ ok: false, fallback: "timeout", route: "custom" }) });
  const b = make(timedOut);
  await recall({ filter: b.filter });
  assert.ok(b.runtime.stats().sent > 0, "a timeout happened after the request left");
});
