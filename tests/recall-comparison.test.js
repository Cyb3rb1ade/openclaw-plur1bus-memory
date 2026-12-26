import test from "node:test";
import assert from "node:assert/strict";
import { compareRecallSnapshot } from "../lib/recall-comparison.js";

const rows = Array.from({ length: 110 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, text: `different fact ${i}`, summary: `fact ${i}`,
  storedBy: i === 1 ? "foreign" : "a", agentId: i === 1 ? "foreign" : "a", scope: "agent-private", status: "active", _distance: 0.1 + i * 0.001, memoryStrength: 1,
}));

test("native Arrow row wrappers are projected before freezing the comparison snapshot", async () => {
  const nativeRows = rows.slice(0, 3).map((row) => new Proxy(row, {}));
  const reranker = { async rerank(_q, docs) { return docs.map((_, index) => ({ index })); } };
  const results = await compareRecallSnapshot({ query: "q", rows: nativeRows, vector: [1, 0], agentId: "a", reranker });
  assert.ok(results[0].selectedIds.includes(rows[0].id));
  assert.ok(!results[0].selectedIds.includes(rows[1].id));
});

test("comparison uses identical immutable snapshots, bounds 40/50/100, filters ACL before both providers and caps output at 15", async () => {
  const seen = [];
  const reranker = { async rerank(_q, docs) { seen.push(docs); assert.ok(!docs.includes("fact 1")); return docs.map((_, index) => ({ index, relevance_score: 1 - index * 0.001 })); } };
  const jev = async (_q, docs) => { assert.ok(!docs.includes("fact 1")); return { indices: docs.map((_, i) => i) }; };
  const before = structuredClone(rows);
  const results = await compareRecallSnapshot({ query: "q", rows, vector: [1, 0], agentId: "a", reranker, jevFilter: jev, expectedIds: [rows[0].id] });
  assert.deepEqual(seen.map((d) => d.length), [39, 49, 99, 99]);
  assert.equal(results.length, 4);
  assert.ok(results.every((r) => r.selectedIds.length <= 15 && r.expectedHits === 1));
  assert.deepEqual(rows, before);
});

test("all-irrelevant Jev shortlist stays empty instead of silently refilling from unfiltered candidates", async () => {
  const reranker = { async rerank(_q, docs) { return docs.map((_, index) => ({ index })); } };
  const results = await compareRecallSnapshot({ query: "q", rows: rows.slice(0, 4), vector: [1, 0], agentId: "a", reranker, jevFilter: async () => ({ indices: [] }), expectedIds: [] });
  assert.equal(results[3].selectedIds.length, 0);
});

test("outer pipeline timeouts and malformed provider results are reported as benchmark failures", async (t) => {
  const controllers = [];
  const releases = [];
  const realTimeout = AbortSignal.timeout;
  const timeoutMock = t.mock.method(AbortSignal, "timeout", (ms) => {
    if (ms !== 5) return realTimeout(ms);
    const controller = new AbortController();
    controllers.push(controller);
    return controller.signal;
  });
  try {
    const slowReranker = {
      async rerank() {
        const controller = controllers.shift();
        if (!controller) return [{ index: 0 }];
        return await new Promise((resolve) => {
          releases.push(() => resolve([{ index: 0 }]));
          queueMicrotask(() => controller.abort(new DOMException("timeout", "TimeoutError")));
        });
      },
    };
    const timedOut = await compareRecallSnapshot({ query: "q", rows, vector: [1, 0], agentId: "a", reranker: slowReranker, rerankerTimeoutMs: 5 });
    for (const variant of timedOut.slice(0, 3)) assert.equal(variant.providerError, "timeout", variant.variant);
  } finally {
    timeoutMock.mock.restore();
    for (const release of releases) release();
  }
  const malformed = await compareRecallSnapshot({ query: "q", rows, vector: [1, 0], agentId: "a", reranker: { async rerank() { return [{ index: 99999 }]; } }, rerankerTimeoutMs: 5 });
  for (const variant of malformed.slice(0, 3)) assert.ok(variant.providerError, variant.variant);
});

test("an injected decision client adds the decision100 variant and nothing changes without one", async () => {
  const reranker = { async rerank(_q, docs) { return docs.map((_, index) => ({ index })); } };
  const plain = await compareRecallSnapshot({ query: "q", rows: rows.slice(0, 20), vector: [1, 0], agentId: "a", reranker });
  assert.equal(plain.length, 4);
  const asked = [];
  const decisionClient = {
    peek: () => ({ available: true, route: "custom", reason: null, timeoutMs: 1500 }),
    async ask({ questions }) {
      asked.push(Object.keys(questions).length);
      return { ok: true, route: "custom", answers: Object.fromEntries(Object.keys(questions).map((k) => [k, { kind: "choice", choice: k === "d6" ? "irrelevant" : "relevant", confidence: 0.99, probabilities: { relevant: 0.01, irrelevant: 0.99, uncertain: 0 } }])) };
    },
  };
  const results = await compareRecallSnapshot({ query: "q", rows: rows.slice(0, 20), vector: [1, 0], agentId: "a", reranker, decisionClient, rotation: 2 });
  assert.equal(results.length, 5);
  const decision = results[4];
  assert.equal(decision.variant, "decision100");
  assert.equal(decision.filter.removed, 1);
  assert.equal(decision.selectedIds.length, results[2].selectedIds.length - 1);
  assert.equal(asked.length, 1);
});

test("a custom client built from BENCH settings passes its own peek", async () => {
  const { createDecisionClient } = await import("../lib/decision/client.js");
  const { decisionHostHash } = await import("../lib/decision/url-policy.js");
  const client = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: "https://decision.example.test", model: "m", apiKeyEnv: "BENCH_KEY", acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash("decision.example.test") } } },
    env: { BENCH_KEY: "k" }, fetchers: { resolveHost: async () => ["93.184.216.34"] },
  });
  const view = client.peek("recallFilter", { budgetMs: 2000 });
  assert.equal(view.available, true, view.reason);
  assert.equal(view.route, "custom");
});
