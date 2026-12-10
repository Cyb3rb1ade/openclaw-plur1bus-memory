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
    });
  });

  it("tolerates missing timing", () => {
    assert.equal(summarizeRecallPhases(null).totalMs, 0);
    assert.match(formatRecallPhaseLine({}), /candidates=0 promptEntries=0$/);
  });

  it("formats one stable line without free text", () => {
    const line = formatRecallPhaseLine({ agentId: "bernd\nx y", origin: "cron", timing, candidates: 7, promptEntries: 5, fromCache: true });
    assert.ok(!line.includes("\n"));
    assert.match(line, /agent=bernd_x_y origin=cron queueWaitMs=12 embedMs=150 annMs=50 neoPreludeMs=90 rerankMs=20 mergeMs=410 totalMs=812 candidates=7 promptEntries=5 cache=yes$/);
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
