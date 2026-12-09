/**
 * tests/rerank-input-7253.test.js — reranker input stays bounded with
 * recall.adaptiveWidth, excerpts follow the provider's effective document
 * limit, and every recall reports what it sent to the reranker.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { runRecallPipeline, rerankerDocumentText, selectRerankInput } from "../lib/recall-pipeline.js";
import { CohereRerankerProvider } from "../lib/providers/reranker-cohere.js";
import { RemoteRerankerProvider } from "../lib/providers/reranker-remote.js";
import { ChainedRerankerProvider } from "../lib/providers/reranker-chained.js";
import { createRecallDecisionTrace } from "../lib/recall-decision-trace.js";
import { createRecallPhaseTimer } from "../lib/recall-phase-timer.js";

const UUID_PREFIX = "00000000-0000-4000-8000-";
const makeId = (n) => `${UUID_PREFIX}${String(n).padStart(12, "0")}`;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

const TOPICS = Array.from({ length: 60 }, (_, i) => `topic${i} alpha${i} beta${i} gamma${i} delta${i}`);

function makeRow(n, text, extra = {}) {
  return {
    id: makeId(n), text, summary: text, category: "fact", scope: "agent-private",
    agentId: "main", storedBy: "main", status: "active", origin: "dm",
    createdAt: BigInt(NOW - n * 60_000), expiresAt: 0n, memoryStrength: 1.0,
    _distance: 0.1 + n * 0.002, ...extra,
  };
}

function makeTable(rows) {
  return {
    vectorSearch() {
      return { limit(n) { return { async toArray() { return rows.slice(0, n); } }; } };
    },
    query() {
      return { where() { return this; }, limit() { return this; }, async toArray() { return []; } };
    },
  };
}

function logger(lines = []) {
  const push = (level) => (msg) => lines.push(`${level}: ${msg}`);
  return { info: push("info"), warn: push("warn"), debug: push("debug"), error: push("error"), lines };
}

/** Scores are looked up by the doc's first token ("topicN"), so they survive slicing. */
function scoringReranker(scoreOfIndexInRows, calls, { failCall = -1, extra = {} } = {}) {
  return {
    ...extra,
    async rerank(_query, docs) {
      calls.push(docs.slice());
      if (calls.length - 1 === failCall) throw new Error("boom");
      return docs
        .map((doc, index) => ({ index, relevance_score: scoreOfIndexInRows(Number(/^topic(\d+)/.exec(doc)?.[1] ?? -1)) }))
        .sort((a, b) => b.relevance_score - a.relevance_score);
    },
  };
}

const flat = (i) => Number((0.90 - i * 0.01).toFixed(3));
const steep = (i) => (i < 3 ? 0.92 - i * 0.04 : Number((0.40 - i * 0.004).toFixed(3)));

function opts(rows, reranker, extra = {}) {
  return {
    query: "scattered notes across topics",
    dbTable: makeTable(rows),
    embeddings: { embed: async () => [1, 0, 0], embedQuery: async () => [1, 0, 0] },
    reranker,
    rerankCandidates: 20,
    candidateTopK: 40,
    topN: 12,
    budget: 12,
    canonicalEnabled: false,
    associativeEnabled: false,
    chunkSmallToBig: false,
    agentId: "main",
    logger: logger(),
    ...extra,
  };
}

const rows30 = () => Array.from({ length: 30 }, (_, i) => makeRow(i + 1, TOPICS[i]));

describe("adaptiveWidth bounds the reranker input", () => {
  it("on + steep curve: only rerankCap documents are sent (one call)", async () => {
    const calls = [];
    const out = await runRecallPipeline(opts(rows30(), scoringReranker(steep, calls), { adaptiveWidth: { mode: "on" } }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 20);
    assert.equal(out.adaptiveWidth.widened, false);
  });

  it("on + flat curve: the tail is reranked in a second call and the widening still works", async () => {
    const calls = [];
    const out = await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls), { adaptiveWidth: { mode: "on" } }));
    assert.equal(calls.length, 2);
    assert.equal(calls[0].length, 20);
    assert.equal(calls[1].length, 10);
    assert.equal(out.adaptiveWidth.triggered, true);
    assert.equal(out.adaptiveWidth.widened, true);
    assert.ok(out.adaptiveWidth.effectiveTopN > 20, `effectiveTopN ${out.adaptiveWidth.effectiveTopN}`);
    assert.equal(out.memories.length, out.adaptiveWidth.effectiveTopN);
  });

  it("on: a tail document that outscores the head is merged by score", async () => {
    const calls = [];
    const score = (i) => (i === 25 ? 0.99 : flat(i));
    const out = await runRecallPipeline(opts(rows30(), scoringReranker(score, calls), { adaptiveWidth: { mode: "on" } }));
    assert.equal(calls.length, 2);
    assert.equal(out.memories[0].entry.id, makeId(26));
  });

  it("on: a failing tail call keeps the first-stage ranking instead of the relevance fallback", async () => {
    const calls = [];
    const lg = logger();
    const out = await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls, { failCall: 1 }), {
      adaptiveWidth: { mode: "on" }, logger: lg,
    }));
    assert.equal(calls.length, 2);
    assert.ok(out.memories.length > 0);
    assert.ok(out.memories.every((m) => Number.isFinite(m.rerankScore)));
    assert.ok(lg.lines.some((l) => l.startsWith("warn:") && /tail rerank/.test(l)));
    assert.ok(!lg.lines.some((l) => /falling back to relevance order/.test(l)));
  });

  it("on + steep curve + autoRecallPolicy: the tail is still reranked (policy may drop echoes after the rerank)", async () => {
    const calls = [];
    await runRecallPipeline(opts(rows30(), scoringReranker(steep, calls), {
      adaptiveWidth: { mode: "on" }, autoRecallPolicy: { query: "unrelated words" },
    }));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].length, 10);
  });

  it("on + flat curve: tail without provider scores is appended, not interleaved by positional scores", async () => {
    const calls = [];
    const mixed = {
      async rerank(_q, docs) {
        calls.push(docs.slice());
        if (calls.length === 1) {
          return docs.map((doc, index) => ({ index, relevance_score: flat(Number(/^topic(\d+)/.exec(doc)[1])) }));
        }
        return docs.map((_, index) => ({ index }));
      },
    };
    const out = await runRecallPipeline(opts(rows30(), mixed, { adaptiveWidth: { mode: "on" } }));
    assert.equal(calls.length, 2);
    const nums = out.memories.map((m) => Number(m.entry.id.slice(-12)));
    assert.ok(nums.length > 20, `memories ${nums.length}`);
    const firstTail = nums.findIndex((n) => n > 20);
    assert.ok(firstTail === -1 || firstTail >= 20, `tail interleaved at ${firstTail}: ${nums.join(",")}`);
  });

  it("on + flat curve: the second call is skipped when the first used over half of the timeout budget", async () => {
    const calls = [];
    const lg = logger();
    const slow = {
      async rerank(_q, docs) {
        calls.push(docs.slice());
        await new Promise((r) => setTimeout(r, 120));
        return docs.map((doc, index) => ({ index, relevance_score: flat(Number(/^topic(\d+)/.exec(doc)[1])) }));
      },
    };
    await runRecallPipeline(opts(rows30(), slow, { adaptiveWidth: { mode: "on" }, rerankerTimeoutMs: 200, logger: lg }));
    assert.equal(calls.length, 1);
    assert.ok(lg.lines.some((l) => /rerank input .*tail=skipped:timeout-budget/.test(l)), lg.lines.join("\n"));
  });

  it("a failing first call is still reported (failed=true)", async () => {
    const calls = [];
    const lg = logger();
    const trace = createRecallDecisionTrace({ query: "q" });
    await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls, { failCall: 0 }), {
      adaptiveWidth: { mode: "on" }, logger: lg, decisionTrace: trace,
    }));
    const lines = lg.lines.filter((l) => /recall-pipeline: rerank input/.test(l));
    assert.equal(lines.length, 1);
    assert.match(lines[0], /failed=true/);
    assert.match(lines[0], /documents=20/);
    assert.ok(trace.guards.some((g) => g.name === "rerank-input"));
  });

  it("a failing tail call is reported as tail=failed with calls=2", async () => {
    const lg = logger();
    await runRecallPipeline(opts(rows30(), scoringReranker(flat, [], { failCall: 1 }), { adaptiveWidth: { mode: "on" }, logger: lg }));
    assert.ok(lg.lines.some((l) => /rerank input .*calls=2 tail=failed/.test(l)), lg.lines.join("\n"));
  });

  for (const mode of ["off", "shadow"]) {
    it(`${mode}: one call with rerankCap documents, same memories as without config`, async () => {
      const callsBase = [];
      const base = await runRecallPipeline(opts(rows30(), scoringReranker(flat, callsBase)));
      const calls = [];
      const out = await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls), { adaptiveWidth: { mode } }));
      assert.equal(calls.length, 1);
      assert.equal(calls[0].length, 20);
      assert.deepEqual(calls, callsBase);
      assert.deepEqual(out.memories, base.memories);
    });
  }

  it("rerankCandidates=0 (no cap) is unchanged: everything in one call", async () => {
    const calls = [];
    await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls), { rerankCandidates: 0, adaptiveWidth: { mode: "on" } }));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].length, 30);
  });
});

describe("excerpt length follows the provider's effective document limit", () => {
  const sentences = Array.from({ length: 40 }, (_, i) => `Filler sentence number ${i} says nothing of interest here.`);
  sentences[30] = "The lighthouse beacon guides every harbor navigation at night.";
  const LONG = sentences.join(" ");

  it("rerankerDocumentText bounds the excerpt by the given limit", () => {
    const entry = { id: "x", text: LONG, summary: "short", origin: "dm" };
    const q = "lighthouse beacon harbor navigation";
    assert.ok(rerankerDocumentText(entry, LONG, "strip", undefined, q).length <= 1400);
    assert.ok(rerankerDocumentText(entry, LONG, "strip", undefined, q).length > 600);
    const bounded = rerankerDocumentText(entry, LONG, "strip", undefined, q, 500);
    assert.ok(bounded.length <= 500, `len ${bounded.length}`);
    assert.match(bounded, /lighthouse/);
  });

  it("the pipeline builds excerpts no longer than the provider limit", async () => {
    const rows = [makeRow(1, LONG, { summary: "short summary" }), makeRow(2, LONG + " two", { summary: "short two" })];
    const sent = async (extra) => {
      const calls = [];
      await runRecallPipeline(opts(rows, scoringReranker(() => 0.5, calls, { extra }), { query: "lighthouse beacon harbor navigation" }));
      return calls[0];
    };
    const unlimited = await sent({});
    const limited = await sent({ docCharLimit: () => 500 });
    assert.ok(Math.max(...unlimited.map((d) => d.length)) > 1000);
    assert.ok(Math.max(...limited.map((d) => d.length)) <= 500);
  });

  it("Cohere reports maxDocChars (minus long-query overshoot), Remote none, Chained delegates to the primary", () => {
    const cohere = new CohereRerankerProvider({ credentialResolver: async () => "k", maxDocChars: 900 });
    assert.equal(cohere.docCharLimit("kurz"), 900);
    assert.equal(cohere.docCharLimit("q".repeat(700)), 600);
    assert.equal(new CohereRerankerProvider({ credentialResolver: async () => "k", maxDocChars: 0 }).docCharLimit("x"), 0);
    const remote = new RemoteRerankerProvider({ provider: "remote", baseUrl: "http://127.0.0.1:1/v1" });
    assert.equal(remote.docCharLimit("x"), 0);
    const chained = new ChainedRerankerProvider(cohere, null, null);
    assert.equal(chained.docCharLimit("kurz"), 900);
    assert.equal(new ChainedRerankerProvider({ id: "p", rerank: async () => [] }, null, null).docCharLimit("x"), 0);
  });
});

describe("provider limit at or above the excerpt cap changes nothing", () => {
  it("documents are identical with a limit-free and a 2000-char provider", async () => {
    const a = []; const b = [];
    const rows = Array.from({ length: 30 }, (_, i) => makeRow(i + 1, `${TOPICS[i]} ${"lorem ipsum dolor ".repeat(150)}`, { summary: TOPICS[i] }));
    await runRecallPipeline(opts(rows, scoringReranker(flat, a)));
    await runRecallPipeline(opts(rows, scoringReranker(flat, b, { extra: { docCharLimit: () => 2000 } })));
    assert.deepEqual(a, b);
  });
});

describe("the reranker input is observable per recall", () => {
  it("logs, traces and annotates documents and characters", async () => {
    const calls = [];
    const lg = logger();
    const trace = createRecallDecisionTrace({ query: "q" });
    const timer = createRecallPhaseTimer();
    await runRecallPipeline(opts(rows30(), scoringReranker(flat, calls), {
      adaptiveWidth: { mode: "on" }, logger: lg, decisionTrace: trace, phaseTimer: timer,
    }));
    const chars = calls.flat().reduce((n, d) => n + d.length, 0);
    const line = lg.lines.find((l) => l.startsWith("info:") && /recall-pipeline: rerank input/.test(l));
    assert.ok(line, lg.lines.join("\n"));
    assert.match(line, /documents=30/);
    assert.match(line, new RegExp(`chars=${chars}\\b`));
    assert.match(line, /calls=2/);
    const guard = trace.guards.find((g) => g.name === "rerank-input");
    assert.ok(guard);
    assert.match(guard.reason, /documents=30/);
    assert.match(guard.reason, new RegExp(`chars=${chars}\\b`));
    const note = timer.summary().annotations?.rerankInput;
    assert.deepEqual({ documents: note.documents, chars: note.chars, calls: note.calls }, { documents: 30, chars, calls: 2 });
  });

  it("timer summaries without annotations keep their old shape", () => {
    assert.equal(Object.hasOwn(createRecallPhaseTimer().summary(), "annotations"), false);
  });
});

describe("selectRerankInput protects lexical-arm entries", () => {
  it("never displaces a lexical entry for a waiting scope candidate", () => {
    const cands = Array.from({ length: 6 }, (_, i) => ({ id: `c${i}` }));
    cands[3].retrievalArm = "lexical";
    cands[4].retrievalArm = "lexical";
    cands[5].retrievalArm = "scope";
    const out = selectRerankInput(cands, 5, 1);
    assert.equal(out.length, 5);
    assert.ok(out.includes(cands[3]) && out.includes(cands[4]));
    assert.ok(out.includes(cands[5]));
    assert.ok(!out.includes(cands[2]));
  });
});

describe("the adaptive tail rerank respects the recall soft budget", () => {
  function budgetedTimer({ exceededAfterFirstCall, deadlineMs, state }) {
    const inner = createRecallPhaseTimer();
    return Object.assign(Object.create(inner), {
      start: (p) => inner.start(p), end: (p) => inner.end(p), summary: () => inner.summary(),
      isSoftBudgetExceeded: () => exceededAfterFirstCall && state.calls > 0,
      softDeadlineAt: () => (deadlineMs ? state.firstCallAt + deadlineMs : 0),
    });
  }

  it("skips the tail call when the soft budget is spent after stage one", async () => {
    const calls = [];
    const state = { calls: 0 };
    const reranker = scoringReranker(flat, calls);
    const inner = reranker.rerank;
    reranker.rerank = async (...args) => { const r = await inner.apply(reranker, args); state.calls++; return r; };
    const out = await runRecallPipeline(opts(rows30(), reranker, {
      adaptiveWidth: { mode: "on" }, phaseTimer: budgetedTimer({ exceededAfterFirstCall: true, state }),
    }));
    assert.equal(calls.length, 1);
    assert.ok(out.memories.length > 0);
  });

  it("limits the tail call's timeout to the time left until the soft deadline", async () => {
    const calls = [];
    const state = { calls: 0, firstCallAt: Date.now() };
    let tailSignal = null;
    const reranker = {
      async rerank(_q, docs, _limit, o) {
        calls.push(docs.slice());
        if (calls.length === 2) tailSignal = o?.signal ?? null;
        state.calls++;
        state.firstCallAt = Date.now();
        return docs.map((doc, index) => ({ index, relevance_score: flat(Number(/^topic(\d+)/.exec(doc)?.[1] ?? -1)) }))
          .sort((a, b) => b.relevance_score - a.relevance_score);
      },
    };
    const timer = budgetedTimer({ exceededAfterFirstCall: false, deadlineMs: 400, state });
    await runRecallPipeline(opts(rows30(), reranker, {
      adaptiveWidth: { mode: "on" }, phaseTimer: timer, rerankerTimeoutMs: 60_000,
    }));
    assert.equal(calls.length, 2);
    assert.ok(tailSignal, "tail call received a signal");
    // 60 s without the cap; with it the signal aborts within the remaining soft time.
    const t0 = Date.now();
    await Promise.race([
      new Promise((resolve) => { if (tailSignal.aborted) resolve(); else tailSignal.addEventListener("abort", resolve, { once: true }); }),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    assert.ok(tailSignal.aborted, `not aborted after ${Date.now() - t0} ms`);
  });
});
