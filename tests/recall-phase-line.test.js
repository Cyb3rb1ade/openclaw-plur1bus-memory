import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { classifyRecallOrigin, formatRecallPhaseLine, summarizeRecallPhases } from "../lib/recall-phase-line.js";

const timing = {
  totalMs: 812.4,
  phases: { completed: [
    { phase: "queue", ms: 12 }, { phase: "prelude", ms: 90 }, { phase: "namespace-recall", ms: 600 },
  ] },
  namespacePhases: [
    { namespace: "a", phase: "embedding", ms: 100 }, { namespace: "a", phase: "vector_search", ms: 50 }, { namespace: "a", phase: "rerank", ms: 20 },
    { namespace: "b", phase: "embedding", ms: 150 }, { namespace: "b", phase: "vector_search", ms: 40 },
  ],
};

describe("recall phase line", () => {
  it("takes the slowest namespace for parallel phases and derives merge time", () => {
    assert.deepEqual(summarizeRecallPhases(timing), {
      queueWaitMs: 12, embedMs: 150, annMs: 50, neoPreludeMs: 90, rerankMs: 20, mergeMs: 410, totalMs: 812,
      setupMs: 0, emotionMs: 0, refineMs: 0, lexicalMs: 0, scopeMs: 0, graphMs: 0, neighborMs: 0, smallToBigMs: 0, finishMs: 0, otherMs: 110,
    });
  });

  it("names the phases that used to vanish in the total and leaves only the rest in otherMs", () => {
    const outer = [["entry", 3], ["queue", 10], ["prelude", 100], ["setup", 40], ["emotion", 25], ["setup", 60], ["namespace-recall", 700], ["finish", 55]];
    const inner = [["vector_search", 200], ["query_refinement", 11], ["lexical_arm", 12], ["scope_arm", 30], ["temporal", 7], ["graph", 90], ["graph_hydration", 5],
      ["rerank", 150], ["small_to_big", 45], ["neighbor_expansion", 80], ["finalize", 6]];
    const p = summarizeRecallPhases({
      totalMs: 1_000,
      phases: { completed: outer.map(([phase, ms]) => ({ phase, ms })) },
      namespacePhases: [...inner.map(([phase, ms]) => ({ namespace: "a", phase, ms })), { namespace: "b", phase: "finalize", ms: 9 }],
    });
    assert.equal(p.mergeMs, 109, "small_to_big still counts into mergeMs, as before it had a name");
    assert.deepEqual([p.setupMs, p.emotionMs, p.refineMs, p.lexicalMs, p.scopeMs, p.graphMs, p.neighborMs, p.smallToBigMs, p.finishMs],
      [100, 25, 11, 12, 30, 95, 80, 45, 55]);
    assert.equal(p.otherMs, 1_000 - 10 - 100 - 100 - 25 - 700 - 55 + 7 + 6);
    const named = Object.entries(p).filter(([key]) => !["totalMs", "smallToBigMs"].includes(key));
    assert.equal(named.reduce((sum, [, ms]) => sum + ms, 0), 1_000, "the fields add up to the total");
  });

  it("tolerates missing timing", () => {
    assert.equal(summarizeRecallPhases(null).totalMs, 0);
    assert.match(formatRecallPhaseLine({}), /candidates=0 promptEntries=0 setupMs=0 .* otherMs=0$/);
  });

  it("formats one stable line without free text", () => {
    const line = formatRecallPhaseLine({ agentId: "bernd\nx y", origin: "cron", timing, candidates: 7, promptEntries: 5, fromCache: true });
    assert.ok(!line.includes("\n"));
    assert.match(line, /agent=bernd_x_y origin=cron queueWaitMs=12 embedMs=150 annMs=50 neoPreludeMs=90 rerankMs=20 mergeMs=410 totalMs=812 candidates=7 promptEntries=5 cache=yes setupMs=0 emotionMs=0 refineMs=0 lexicalMs=0 scopeMs=0 graphMs=0 neighborMs=0 smallToBigMs=0 finishMs=0 otherMs=110$/);
  });

  it("classifies the origin", () => {
    assert.equal(classifyRecallOrigin({}), "user");
    assert.equal(classifyRecallOrigin({ agentContext: { origin: "user" } }), "user");
    assert.equal(classifyRecallOrigin({ agentContext: { origin: "heartbeat" } }), "heartbeat");
    assert.equal(classifyRecallOrigin({ agentContext: { origin: "cron" } }), "cron");
    assert.equal(classifyRecallOrigin({ agentContext: { origin: "subagent" } }), "background");
    assert.equal(classifyRecallOrigin({ hookCtx: { sessionKey: "agent:main:cron:123" }, background: true }), "cron");
    assert.equal(classifyRecallOrigin({ hookCtx: { sessionKey: "agent:main:heartbeat" }, background: true }), "heartbeat");
    assert.equal(classifyRecallOrigin({ background: true }), "background");
  });
});
