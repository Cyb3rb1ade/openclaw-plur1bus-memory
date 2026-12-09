/**
 * 7.25.3: Verdrahtung des Soft-Budget-Mindestzeit-Garantie durch den
 * Namespace-Recall (Kind-Timer teilen Frist und Slotzeit des aeusseren
 * Timers, Rueckfall wird einmal gemeldet) und der Grund im decisionTrace.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { createRecallPhaseTimer } from "../lib/recall-phase-timer.js";

const DIM = 4;
const vektor = () => Array(DIM).fill(0.1);
const embeddings = { dim: DIM, async embed() { return vektor(); }, async embedQuery() { return vektor(); } };
const zeile = (id, abstand) => ({
  id, text: `Erinnerung ${id}`, summary: "", category: "fact", origin: "dm", status: "active",
  importance: 0.5, memoryStrength: 1.0, _distance: abstand,
  scope: "agent-private", agentId: "a", storedBy: "a", workspaceId: "", workspaceKey: "", ownerUserId: "",
});
const tabelle = (rows) => ({
  vectorSearch: () => ({ limit: () => ({ async toArray() { return rows; } }) }),
  query: () => ({ where: () => ({ limit: () => ({ async toArray() { return []; } }) }) }),
});
const basis = {
  query: "frage", embeddings, agentId: "a", topN: 5, budget: 5, candidateTopK: 20, rerankCandidates: 20,
  recallMinScore: 0.01, importanceBoost: 0, canonicalEnabled: false, associativeEnabled: false, dedupEnabled: false,
  softBudgetFallback: true, decisionTrace: true,
};

function zaehlenderReranker() {
  const state = { calls: 0 };
  return {
    state,
    async rerank(_q, docs) { state.calls++; return docs.map((_, i) => ({ index: docs.length - 1 - i, relevance_score: 1 - i / docs.length })); },
  };
}

function dbs(n) {
  return Array.from({ length: n }, (_, i) => ({
    namespace: `n${i}`, sourceKind: "private",
    db: { table: tabelle([zeile(`m${i}a`, 0.01), zeile(`m${i}b`, 0.02)]) },
  }));
}

describe("Soft-Budget-Garantie ueber den Namespace-Recall", () => {
  it("wartender Recall (9 s Warteschlange, 8 s Budget) wird gererankt, sobald der Slot markiert ist", async () => {
    const now = Date.now();
    const timer = createRecallPhaseTimer({
      softBudgetMs: 8000, hardTimeoutMs: 45000, startedAt: now - 9000, minProcessingMs: 4000,
    });
    timer.markProcessingStart(now);
    const reranker = zaehlenderReranker();
    const result = await runMergedNamespaceRecall(dbs(1), { ...basis, reranker }, undefined, timer);
    assert.ok(reranker.state.calls >= 1, "Reranker muss laufen");
    assert.ok(result.memories.length > 0);
  });

  it("ohne Garantie (Schalter aus) bleibt es beim Rueckfall wie in 7.25.2", async () => {
    const now = Date.now();
    const timer = createRecallPhaseTimer({ softBudgetMs: 8000, hardTimeoutMs: 45000, startedAt: now - 9000 });
    timer.markProcessingStart(now);
    const reranker = zaehlenderReranker();
    await runMergedNamespaceRecall(dbs(1), { ...basis, reranker }, undefined, timer);
    assert.equal(reranker.state.calls, 0);
    assert.equal(timer.summary().softBudgetFallback, undefined, "Schalter aus: keine Zusatzfelder");
  });

  it("Rueckfall bei zwei Namespaces wird einmal gezaehlt, mit Grund 'queue' im Trace", async () => {
    const now = Date.now();
    const seen = [];
    const timer = createRecallPhaseTimer({
      softBudgetMs: 100, hardTimeoutMs: 100000, startedAt: now - 1000, minProcessingMs: 50,
      onSoftBudgetFallback: (info) => seen.push(info),
    });
    timer.markProcessingStart(now - 900);
    const trace = (await import("../lib/recall-decision-trace.js")).createRecallDecisionTrace({ query: "frage" });
    const reranker = zaehlenderReranker();
    const result = await runMergedNamespaceRecall(dbs(2), { ...basis, reranker }, trace, timer);
    assert.equal(reranker.state.calls, 0);
    assert.equal(seen.length, 1, "genau eine Meldung trotz zwei Namespaces");
    assert.equal(seen[0].reason, "queue");
    const reasons = [...(trace.guards ?? []), ...(result.trace?.guards ?? [])]
      .filter((g) => g.name === "soft-budget").map((g) => g.reason);
    assert.ok(reasons.length > 0);
    assert.ok(reasons.every((r) => r === "soft_budget_fallback:queue"), JSON.stringify(reasons));
  });

  it("Schalter aus: Trace-Grund bleibt 'soft_budget_fallback'", async () => {
    const now = Date.now();
    const timer = createRecallPhaseTimer({ softBudgetMs: 100, hardTimeoutMs: 100000, startedAt: now - 1000 });
    const trace = (await import("../lib/recall-decision-trace.js")).createRecallDecisionTrace({ query: "frage" });
    const result = await runMergedNamespaceRecall(dbs(1), { ...basis, reranker: zaehlenderReranker() }, trace, timer);
    const reasons = [...(trace.guards ?? []), ...(result.trace?.guards ?? [])]
      .filter((g) => g.name === "soft-budget").map((g) => g.reason);
    assert.ok(reasons.length > 0);
    assert.ok(reasons.every((r) => r === "soft_budget_fallback"));
  });
});
