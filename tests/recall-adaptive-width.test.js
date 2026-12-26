/**
 * tests/recall-adaptive-width.test.js — selective adaptive recall width,
 * adaptive per-group dedup relaxation, SCOPE CHECK guardrail, and sharpened
 * memory_expand hint.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTempDir } from "./helpers/temp-dir.js";
import { planGlobalInjectBudget } from "../lib/inject-budget.js";

import {
  ADAPTIVE_WIDTH_DEFAULTS,
  DEFAULT_MAX_PER_GROUP,
  evaluateAdaptiveRecallWidth,
  normalizeAdaptiveWidthConfig,
} from "../lib/recall-adaptive-width.js";
import { dedupResults, runRecallPipeline } from "../lib/recall-pipeline.js";
import {
  ADAPTIVE_WIDTH_SCOPE_CHECK,
  formatRelevantMemoriesContext,
} from "../lib/relevant-memory-context.js";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { autoRecallParams } from "../engine/recall/recall-params.js";
import { createPromptContextAssembler } from "../engine/recall/assemble-prompt-context.js";
import { createRecallDecisionTrace } from "../lib/recall-decision-trace.js";
import { manifestConfigDefaults } from "../lib/setup/config-contract.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";

const UUID_PREFIX = "00000000-0000-4000-8000-";
const makeId = (n) => `${UUID_PREFIX}${String(n).padStart(12, "0")}`;
const NOW = Date.parse("2026-12-01T12:00:00.000Z");

function quietLogger() {
  return { info() {}, warn() {}, debug() {}, error() {} };
}

function makeRow(n, text, extra = {}) {
  return {
    id: makeId(n),
    text,
    summary: text,
    category: "fact",
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    status: "active",
    origin: "dm",
    createdAt: BigInt(NOW - n * 60_000),
    expiresAt: 0n,
    memoryStrength: 1.0,
    _distance: 0.1 + n * 0.002,
    ...extra,
  };
}

function makeTable(rows) {
  return {
    vectorSearch() {
      return {
        limit(n) {
          return {
            async toArray() {
              return rows.slice(0, n);
            },
          };
        },
      };
    },
    query() {
      return {
        where() { return this; },
        limit() { return this; },
        async toArray() { return []; },
      };
    },
  };
}

function makeReranker(scoreMap) {
  return {
    async rerank(_query, docs) {
      return docs
        .map((_, index) => ({
          index,
          relevance_score: scoreMap.get(index) ?? 0.1,
        }))
        .sort((a, b) => b.relevance_score - a.relevance_score);
    },
  };
}

function makeCandidatesFromScores(scores, extraForIndex = () => ({})) {
  return scores.map((score, i) => ({
    entry: { id: makeId(i + 1), text: `Memory item ${i + 1}`, ...extraForIndex(i) },
    rerankScore: score,
    score,
    source: "vector",
  }));
}

describe("normalizeAdaptiveWidthConfig", () => {
  it("defaults to mode off and clamps bounds", () => {
    const def = normalizeAdaptiveWidthConfig();
    assert.equal(def.mode, "off");
    assert.equal(def.active, false);
    assert.equal(def.maxExpandedMemories, ADAPTIVE_WIDTH_DEFAULTS.maxExpandedMemories);
    assert.equal(def.maxExpandedChars, ADAPTIVE_WIDTH_DEFAULTS.maxExpandedChars);
    assert.equal(def.minCandidateScore, ADAPTIVE_WIDTH_DEFAULTS.minCandidateScore);
    assert.equal(def.minTailRatio, ADAPTIVE_WIDTH_DEFAULTS.minTailRatio);
    assert.equal(def.minQualifyingTailCount, ADAPTIVE_WIDTH_DEFAULTS.minQualifyingTailCount);
    assert.equal(def.expandedMaxPerGroup, ADAPTIVE_WIDTH_DEFAULTS.expandedMaxPerGroup);

    const clamped = normalizeAdaptiveWidthConfig({
      mode: "bogus",
      maxExpandedMemories: 999,
      maxExpandedChars: 500,
      minCandidateScore: 5,
      minTailRatio: 0,
      minQualifyingTailCount: 0,
      expandedMaxPerGroup: 99,
    });
    assert.equal(clamped.mode, "off");
    assert.equal(clamped.maxExpandedMemories, 120);
    assert.equal(clamped.maxExpandedChars, 4_000);
    assert.equal(clamped.minCandidateScore, 0.99);
    assert.equal(clamped.minTailRatio, 0.1);
    assert.equal(clamped.minQualifyingTailCount, 1);
    assert.equal(clamped.expandedMaxPerGroup, 8);
  });
});

describe("evaluateAdaptiveRecallWidth", () => {
  const flatScores = [
    0.92, 0.86, 0.80, 0.76, 0.74, 0.72, 0.70, 0.68, 0.66, 0.64, 0.62, 0.60,
    0.58, 0.56, 0.54, 0.52, 0.50, 0.48, 0.46, 0.45,
    0.20, 0.18,
  ];
  const flatCandidates = makeCandidatesFromScores(flatScores);

  const steepScores = [
    0.95, 0.90, 0.85, 0.60, 0.50, 0.45, 0.40, 0.36, 0.32, 0.28, 0.24, 0.20,
    0.18, 0.15, 0.12, 0.10, 0.08, 0.07, 0.06, 0.05,
  ];
  const steepCandidates = makeCandidatesFromScores(steepScores);

  it("mode off leaves effectiveTopN and effectiveMaxPerGroup unchanged", () => {
    const res = evaluateAdaptiveRecallWidth(flatCandidates, 12, { mode: "off" });
    assert.equal(res.triggered, false);
    assert.equal(res.widened, false);
    assert.equal(res.effectiveTopN, 12);
    assert.equal(res.effectiveMaxPerGroup, DEFAULT_MAX_PER_GROUP);
    assert.equal(res.reason, "disabled");
  });

  it("mode shadow reports triggered: true on flat curve without altering effectiveTopN or effectiveMaxPerGroup", () => {
    const res = evaluateAdaptiveRecallWidth(flatCandidates, 12, { mode: "shadow" });
    assert.equal(res.mode, "shadow");
    assert.equal(res.triggered, true);
    assert.equal(res.widened, false);
    assert.equal(res.qualifyingTailCount, 8);
    assert.ok(Math.abs(res.tailRatio - 0.58 / 0.80) < 1e-9);
    assert.equal(res.proposedTopN, 20);
    assert.equal(res.proposedMaxPerGroup, 4);
    assert.equal(res.effectiveTopN, 12);
    assert.equal(res.effectiveMaxPerGroup, 2);
  });

  it("mode on scales effectiveTopN proportionally up to maxExpandedMemories and sets effectiveMaxPerGroup", () => {
    const res = evaluateAdaptiveRecallWidth(flatCandidates, 12, { mode: "on" });
    assert.equal(res.triggered, true);
    assert.equal(res.widened, true);
    assert.equal(res.qualifyingTailCount, 8);
    assert.equal(res.effectiveTopN, 20);
    assert.equal(res.effectiveMaxPerGroup, 4);
    assert.equal(res.reason, "flat-tail-distribution");

    const capped = evaluateAdaptiveRecallWidth(flatCandidates, 12, {
      mode: "on",
      maxExpandedMemories: 16,
    });
    assert.equal(capped.effectiveTopN, 16);
  });

  it("anchors tailRatio on rank 3 (s[2]) so rank-1 outliers do not suppress valid widening", () => {
    const outlierScores = [
      0.99, 0.70, 0.65, 0.63, 0.61, 0.59, 0.57, 0.55, 0.53, 0.51, 0.49, 0.47,
      0.45, 0.44, 0.43, 0.42, 0.41, 0.40, 0.39, 0.38,
    ];
    const res = evaluateAdaptiveRecallWidth(makeCandidatesFromScores(outlierScores), 12, { mode: "on" });
    assert.equal(res.triggered, true);
    assert.equal(res.widened, true);
    assert.ok(Math.abs(res.tailRatio - 0.45 / 0.65) < 1e-9);
    assert.equal(res.effectiveTopN, 20);
  });

  it("does not trigger on a steep drop after rank 3", () => {
    const res = evaluateAdaptiveRecallWidth(steepCandidates, 12, { mode: "on" });
    assert.equal(res.triggered, false);
    assert.equal(res.widened, false);
    assert.equal(res.effectiveTopN, 12);
    assert.equal(res.effectiveMaxPerGroup, 2);
  });

  it("does not trigger when maxExpandedMemories <= baseTopN", () => {
    const res = evaluateAdaptiveRecallWidth(flatCandidates, 12, {
      mode: "on",
      maxExpandedMemories: 12,
    });
    assert.equal(res.triggered, false);
    assert.equal(res.widened, false);
    assert.equal(res.effectiveTopN, 12);
    assert.equal(res.reason, "max-expanded-not-above-topn");
  });

  it("relaxes effectiveMaxPerGroup when a single source group has >2 high-scoring chunks", () => {
    const groupedScores = [
      0.90, 0.85, 0.80, 0.75, 0.40, 0.38, 0.36, 0.34, 0.30, 0.25, 0.20, 0.18,
      0.15, 0.12,
    ];
    const groupedCandidates = makeCandidatesFromScores(groupedScores, (i) => (
      i < 4 ? { chunkGroupId: "grp-long", sourceTurnId: "turn-1" } : {}
    ));
    const onRes = evaluateAdaptiveRecallWidth(groupedCandidates, 12, {
      mode: "on",
      expandedMaxPerGroup: 4,
    });
    assert.equal(onRes.triggered, false);
    assert.equal(onRes.widened, false);
    assert.equal(onRes.groupRelaxed, true);
    assert.equal(onRes.effectiveTopN, 12);
    assert.equal(onRes.effectiveMaxPerGroup, 4);
    assert.equal(onRes.reason, "high-score-group-chunks");

    const shadowRes = evaluateAdaptiveRecallWidth(groupedCandidates, 12, {
      mode: "shadow",
      expandedMaxPerGroup: 4,
    });
    assert.equal(shadowRes.effectiveMaxPerGroup, 2);
    assert.equal(shadowRes.proposedMaxPerGroup, 4);
  });
});

describe("runRecallPipeline & runMergedNamespaceRecall with recall.adaptiveWidth", () => {
  const DISTINCT_TOPICS = [
    "amber lighthouse navigation beacon harbor",
    "barium ceramic superconductor coil winding",
    "cypress timber bridge truss engineering",
    "dolomite limestone karst aquifer mapping",
    "emerald glacier moraine sediment core",
    "feldspar granite quarry seismic survey",
    "graphene oxide membrane desalination filter",
    "helium cryogenic valve pressure regulator",
    "indium tin oxide photovoltaic coating",
    "jasper basalt volcanic caldera stratigraphy",
    "krypton ion thruster propellant manifold",
    "lithium titanate anode thermal runaway",
    "magnetite iron ore flotation concentrator",
    "niobium superconducting cavity resonance test",
    "obsidian flintknapping blade edge wear",
    "palladium hydrogen diffusion catalyst bed",
    "quartz piezoelectric oscillator drift calibration",
    "rhodium exhaust catalytic converter monolith",
    "sapphire optical window laser interferometer",
    "titanium aluminide turbine blade creep",
    "uranium hexafluoride centrifuge cascade",
    "vanadium redox flow battery electrolyte",
    "wolframite tungsten carbide drill bit",
    "zirconia oxygen sensor ceramic thimble",
  ];

  function buildPipelineDataset({ flat }) {
    const rows = [];
    const scoreMap = new Map();
    for (let i = 0; i < 24; i++) {
      const isGroupedChunk = i < 4;
      rows.push(makeRow(i + 1, DISTINCT_TOPICS[i], isGroupedChunk
        ? { chunkGroupId: "long-msg", sourceTurnId: "turn-long", sourceMessageId: "msg-long" }
        : {}));
      if (flat) {
        scoreMap.set(i, Number((0.90 - i * 0.02).toFixed(2)));
      } else {
        scoreMap.set(i, i < 3 ? 0.92 - i * 0.04 : Number((0.40 - i * 0.015).toFixed(3)));
      }
    }
    return { rows, scoreMap };
  }

  function pipelineOpts(rows, scoreMap, extra = {}) {
    return {
      query: "multi-hop query across scattered notes",
      dbTable: makeTable(rows),
      embeddings: { embed: async () => [1, 0, 0], embedQuery: async () => [1, 0, 0] },
      reranker: makeReranker(scoreMap),
      rerankCandidates: 40,
      candidateTopK: 40,
      topN: 12,
      budget: 12,
      canonicalEnabled: false,
      associativeEnabled: false,
      chunkSmallToBig: false,
      agentId: "main",
      logger: quietLogger(),
      ...extra,
    };
  }

  it("mode off leaves memories and block output byte-identical to omitted config", async () => {
    const { rows, scoreMap } = buildPipelineDataset({ flat: true });
    const baseline = await runRecallPipeline(pipelineOpts(rows, scoreMap));
    const off = await runRecallPipeline(pipelineOpts(rows, scoreMap, {
      adaptiveWidth: { mode: "off" },
    }));
    assert.deepEqual(off.memories, baseline.memories);
    assert.equal(off.adaptiveWidth, undefined);

    const blockBaseline = formatRelevantMemoriesContext(
      baseline.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW },
    );
    const blockOff = formatRelevantMemoriesContext(
      off.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW, adaptiveWidth: off.adaptiveWidth },
    );
    assert.equal(blockOff, blockBaseline);
    assert.doesNotMatch(blockOff, /SCOPE CHECK:/);
  });

  it("mode shadow reports triggered: true on flat curve without changing memories or block", async () => {
    const { rows, scoreMap } = buildPipelineDataset({ flat: true });
    const baseline = await runRecallPipeline(pipelineOpts(rows, scoreMap));
    const trace = createRecallDecisionTrace({ query: "q" });
    const shadow = await runRecallPipeline(pipelineOpts(rows, scoreMap, {
      decisionTrace: trace,
      adaptiveWidth: { mode: "shadow" },
    }));
    assert.deepEqual(shadow.memories, baseline.memories);
    assert.equal(shadow.memories.length, 10);
    assert.equal(shadow.memories.filter((m) => m.entry.chunkGroupId === "long-msg").length, 2);
    assert.equal(shadow.adaptiveWidth.mode, "shadow");
    assert.equal(shadow.adaptiveWidth.triggered, true);
    assert.equal(shadow.adaptiveWidth.widened, false);
    assert.equal(shadow.adaptiveWidth.effectiveTopN, 12);
    assert.equal(shadow.adaptiveWidth.effectiveMaxPerGroup, 2);
    assert.ok(trace.guards.some((g) => g.name === "adaptive-width" && g.passed === true));

    const blockBaseline = formatRelevantMemoriesContext(
      baseline.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW },
    );
    const blockShadow = formatRelevantMemoriesContext(
      shadow.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW, adaptiveWidth: shadow.adaptiveWidth },
    );
    assert.equal(blockShadow, blockBaseline);
  });

  it("mode on widens flat curve, passes up to 4 high-scoring chunks per group, and adds SCOPE CHECK", async () => {
    const { rows, scoreMap } = buildPipelineDataset({ flat: true });
    const out = await runRecallPipeline(pipelineOpts(rows, scoreMap, {
      adaptiveWidth: { mode: "on", expandedMaxPerGroup: 4 },
    }));
    assert.equal(out.adaptiveWidth.triggered, true);
    assert.equal(out.adaptiveWidth.widened, true);
    assert.equal(out.adaptiveWidth.effectiveMaxPerGroup, 4);
    assert.ok(out.adaptiveWidth.effectiveTopN > 12);
    assert.equal(out.memories.length, out.adaptiveWidth.effectiveTopN);
    const groupedInOut = out.memories.filter((m) => m.entry.chunkGroupId === "long-msg");
    assert.equal(groupedInOut.length, 4);

    const block = formatRelevantMemoriesContext(
      out.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW, adaptiveWidth: out.adaptiveWidth },
    );
    assert.ok(block.includes(ADAPTIVE_WIDTH_SCOPE_CHECK));
  });

  it("mode on keeps standard width and omits SCOPE CHECK on steep drop after rank 3", async () => {
    const { rows, scoreMap } = buildPipelineDataset({ flat: false });
    const baseline = await runRecallPipeline(pipelineOpts(rows, scoreMap));
    const out = await runRecallPipeline(pipelineOpts(rows, scoreMap, {
      adaptiveWidth: { mode: "on" },
    }));
    assert.equal(out.adaptiveWidth.triggered, false);
    assert.equal(out.adaptiveWidth.widened, false);
    assert.equal(out.adaptiveWidth.effectiveTopN, 12);
    // Note: first 4 rows are high-scoring (>=0.35) chunks? Only rows 0..2 are >=0.35 in steep dataset, row 3 is 0.355.
    // Let's assert topN is not widened beyond 12 and SCOPE CHECK is absent.
    assert.ok(out.memories.length <= 12);
    assert.ok(baseline.memories.length <= 12);
    const block = formatRelevantMemoriesContext(
      out.memories.map((m) => ({
        id: m.entry.id, category: m.entry.category, source: m.entry.origin,
        display: m.entry.summary, fullText: m.entry.text, createdAt: Number(m.entry.createdAt),
      })),
      { now: NOW, adaptiveWidth: out.adaptiveWidth },
    );
    assert.doesNotMatch(block, /SCOPE CHECK:/);
  });

  it("runMergedNamespaceRecall widens past baseParams.budget and keeps up to expandedMaxPerGroup chunks", async () => {
    const { rows, scoreMap } = buildPipelineDataset({ flat: true });
    const dbs = [{ namespace: "private", sourceKind: "private", db: { table: makeTable(rows) } }];
    const base = pipelineOpts(rows, scoreMap);
    const mergedOff = await runMergedNamespaceRecall(dbs, { ...base, adaptiveBudget: { enabled: false } });
    const mergedShadow = await runMergedNamespaceRecall(dbs, {
      ...base,
      adaptiveBudget: { enabled: false },
      adaptiveWidth: { mode: "shadow" },
    });
    assert.deepEqual(mergedShadow.memories.map((m) => m.entry.id), mergedOff.memories.map((m) => m.entry.id));
    assert.equal(mergedShadow.adaptiveWidth.triggered, true);
    assert.equal(mergedShadow.adaptiveWidth.widened, false);

    const mergedOn = await runMergedNamespaceRecall(dbs, {
      ...base,
      adaptiveBudget: { enabled: false },
      adaptiveWidth: { mode: "on", expandedMaxPerGroup: 4 },
    });
    assert.equal(mergedOn.adaptiveWidth.widened, true);
    assert.ok(mergedOn.memories.length > 12);
    assert.equal(mergedOn.memories.filter((m) => m.entry.chunkGroupId === "long-msg").length, 4);
  });

  it("dedupResults respects custom maxPerGroup when relaxed", () => {
    const chunkTexts = [
      "alpha bravo charlie delta",
      "echo foxtrot golf hotel",
      "india juliet kilo lima",
      "mike november oscar papa",
    ];
    const items = chunkTexts.map((text, idx) => ({
      entry: { id: makeId(idx + 1), text, summary: text, chunkGroupId: "cg-1", sourceTurnId: "t-1" },
      score: 0.9 - idx * 0.05,
    }));
    assert.equal(dedupResults(items, 10).length, 2);
    assert.equal(dedupResults(items, 10, 0.78, { maxPerGroup: 4 }).length, 4);
  });
});

describe("prompt block formatting & assembler maxExpandedChars", () => {
  it("TRUNCATED RECALL mentions neighbors for thread context, decision changes, and ambiguous terms", () => {
    const items = [{ id: makeId(1), display: "Short summary", fullText: "Longer stored text with full details." }];
    const on = formatRelevantMemoriesContext(items, { expandToolEnabled: true });
    assert.match(on, /TRUNCATED RECALL: .*memory_expand with the record's id.*neighbors/);
    assert.match(on, /decision changes/);
    assert.match(on, /ambiguous terms/);

    const off = formatRelevantMemoriesContext(items, { expandToolEnabled: false });
    assert.doesNotMatch(off, /memory_expand/);
  });

  describe("prompt assembly", () => {
    const buildAssembler = (adaptiveWidthCfg, globalInjectMaxChars = 30_000, probe = null) => {
      const longMemories = Array.from({ length: 24 }, (_, i) => ({
        entry: makeRow(i + 1, `Detailed evidence record ${i + 1}: ` + "alpha beta gamma ".repeat(45)),
        score: 0.9 - i * 0.015,
        rerankScore: 0.9 - i * 0.015,
        source: "vector",
      }));
      const fakeDb = {
        init: async () => true,
        table: {
          countRows: async where => {
            if (probe) probe.queries.push(where);
            return 0;
          },
        },
        getByIds: async () => new Map(),
      };
      const emotionalPool = new Map([["main", {
        configureTimedMood() {},
        hydrateOnce() {},
        updateFromMessages() {},
        applyEmotionScore() {},
        describeMood: () => ({ dominant: "neutral" }),
        serializeState: () => ({}),
      }]]);
      emotionalPool.describe = () => ({ dominant: "neutral" });
      emotionalPool.get = () => emotionalPool.values().next().value;

      return createPromptContextAssembler({
        cfg: {
          recall: {
            maxPromptMemories: 12,
            memoriesMaxChars: 12_000,
            globalInjectMaxChars,
            adaptiveWidth: adaptiveWidthCfg,
            semanticCompression: { enabled: false },
            expandTool: { enabled: true },
          },
          continuityEngine: { enabled: false },
          personaVoice: { enabled: false },
          styleDirective: { timeOfDay: false, opinion: false, askBack: false },
          dreamEcho: { enabled: false },
          reactionNudge: { enabled: false },
          temporalContext: { enabled: false },
          recallHedging: { enabled: false },
        },
        host: {
          logger: { ...quietLogger(), warn: message => probe?.warnings?.push(message) },
          stateDir: "/tmp/nonexistent-plur1bus-state", events: { emit() {} },
        },
        pool: {
          withWriteDb: async (_agentId, fn) => fn(fakeDb),
          withReadOnlyReadDbs: async (_agentId, fn) => fn([{ namespace: null, sourceKind: "private", db: fakeDb }]),
          withReadDbs: async (_agentId, fn) => fn([{ namespace: null, sourceKind: "private", db: fakeDb }]),
        },
        sharedMemoryPool: {
          withWorkspaceReadDb: (_ctx, fn) => fn(null),
          withUserReadDb: (_ctx, fn) => fn(null),
        },
        automaticWorkspacePolicyDecision: () => ({ allowed: true }),
        workspacePolicyGuard: { automatic: () => ({ allowed: true }), decision: () => ({ allowed: true }) },
        runtimeScheduler: {
          config: { recallTimeoutMs: 5_000, recallCacheTtlMs: 0 },
          runRecall: async (meta, fn) => {
            if (probe) probe.keys.push(meta.cacheKey);
            return { ok: true, value: await fn(meta.signal, meta.phaseTimer) };
          },
        },
        checkpointStore: { getLastCompactionAt: () => null },
        resolveRuntimeRecallBudget: () => 12,
        runMergedNamespaceRecall: async (_readDbs, params) => {
          const aw = params.adaptiveWidth
            ? evaluateAdaptiveRecallWidth(longMemories, params.topN, params.adaptiveWidth)
            : undefined;
          const kept = aw?.widened ? longMemories.slice(0, aw.effectiveTopN) : longMemories.slice(0, params.topN);
          return { canonical: [], memories: kept, ...(aw ? { adaptiveWidth: aw } : {}) };
        },
        autoRecallMinScore: 0.2,
        candidateTopK: 40,
        canonicalEnabled: false,
        canonicalMaxItems: 0,
        canonicalMinScore: 0.3,
        dedupEnabled: true,
        dedupJaccard: 0.78,
        maxPromptMemories: 12,
        queryRefinerEnabled: false,
        rerankCandidates: 40,
        reranker: null,
        rerankerCfg: {},
        softBudgetFallback: false,
        softBudgetMs: 10_000,
        summaryMaxWords: 150,
        adaptiveBudgetCfg: { enabled: false },
        adaptiveWidthCfg: normalizeAdaptiveWidthConfig(adaptiveWidthCfg),
        semanticCompressionCfg: { enabled: false },
        semanticLensCfg: { enabled: false },
        qualityWeightingCfg: { enabled: false },
        volatileStateAnnotationCfg: { enabled: false },
        contextWeightingCfg: { enabled: false },
        embeddingCleanTextCfg: { enabled: false },
        embeddings: { embed: async () => [1], embedQuery: async () => [1] },
        emotionalPool,
        jevEmotionRuntime: { isEnabled: () => false, captureLegacyOwnership: () => () => false },
        getNeoStore: () => ({ readGraphEdges: () => [], readPatterns: () => [], appendRetrievalLedger() {} }),
        peekNeoStore: () => null,
        neoEnabled: false,
        neoGlobalRecall: { enabled: false },
        neoPromptRecall: { enabled: false },
        neoFormatOptions: () => ({}),
        markNeoRecallInjection() {},
        runNeoGlobalSearch: async () => [],
        namespaceLayout: { recallReadNamespaces: [] },
        memoryWorkspaceAliases: Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) }),
        gcEnabled: false,
        replyOutcomeEnabled: Boolean(probe),
        replyOutcomeDynamics: { kick() {} },
        replyOutcomeMaxMemoryIds: 10,
        replyOutcomeMaxAssistantChars: 200,
        mergingEnabled: false,
        recallQueryLlmCfg: null,
        overlayLlmCfg: null,
        memoryTextContradictionLlmCfg: null,
        personaVoiceLlmCfg: null,
        personaDirectiveMaxChars: 400,
        skillMinerEnabled: false,
        skillLedgerDirForAgent: () => null,
        schicht15Enabled: false,
        temporalContextEnabled: false,
        traceCfg: {},
        traceEnabled: false,
        traceInPrompt: false,
        baseDbPath: "/tmp/nonexistent-plur1bus-db",
        sensitivityStore: { lookup: () => null, enqueue() {} },
        makeQuerySummarizer: () => null,
        buildMaintenanceNudges: () => ({ knowledgeNudge: "", conflictNudge: "" }),
        callLlm: async () => "",
        dbg() {},
        normalizeBoundedRecallInteger: (v, f, min, max) => (Number.isFinite(v) ? Math.min(max, Math.max(min, Math.floor(v))) : f),
        normalizedLlmErrorClass: (e) => String(e),
        detectReactionsCapabilityCached: async () => false,
        resolveCommandLocaleRecall: () => ({ lang: "en", tone: "neutral" }),
        runMinimalBeforePromptMaintenance: async () => {},
        warmRecallPath: async () => {},
        MAX_PROMPT_REPLY_OUTCOME_READ_BYTES: 1024,
      });
    };

    const run = (cfg, globalCap, probe, prompt = "scattered question") => buildAssembler(cfg, globalCap, probe)(
      { prompt, messages: [] },
      { agentId: "main", sessionKey: "agent:main:telegram:default:direct:1", workspaceDir: probe?.dir },
      {
        signal: new AbortController().signal,
        agentContext: { origin: "user", background: false },
        memoryCtx: {
          agentId: "main",
          workspaceIdentity: "main",
          workspaceAliases: Object.freeze({ paths: Object.freeze([]), aliases: Object.freeze([]) }),
        },
      },
    );

    it("still reads due reminders when the activity stamp is busy", async () => {
      const probe = { keys: [], queries: [], warnings: [], dir: makeTempDir("busy-") };
      writeFileSync(join(probe.dir, "run-state.json.lock"), "busy");
      await run({ mode: "off" }, 5000, probe);
      assert.ok(probe.warnings.some(line => line.includes("code=activity_failed")));
      assert.ok(probe.queries.some(where => where.includes("remindAt")));
    });

    it("tracks only the ids that survived the final global budget", async () => {
      const probe = { keys: [], queries: [], dir: makeTempDir("outcome-") };
      const result = await run({ mode: "off" }, 4500, probe);
      const { text } = planGlobalInjectBudget({ blocks: result.blocks, maxChars: result.capChars });
      const ids = Array.from(text.matchAll(/<memory-record [^>]*\bid="([^"]+)"/g), match => match[1]);
      assert.ok(ids.length > 0 && ids.length < 10, text);
      const { pending } = JSON.parse(readFileSync(join(probe.dir, ".adaptive-learning", "reply-outcome-pending.json"), "utf8"));
      assert.deepEqual(pending[0].memoryIds, ids);
    });

    it("distinguishes questions following a shared long prompt prefix", async () => {
      const probe = { keys: [], queries: [] };
      for (const suffix of ["first", "second"]) await run({ mode: "off" }, 5000, probe, "context ".repeat(100) + suffix);
      assert.notEqual(probe.keys[0], probe.keys[1]);
    });

    it("raises the global and memory caps when adaptive width widens", async () => {
      const offRes = await run({ mode: "off" }, 30_000);
      const shadowRes = await run({ mode: "shadow" }, 30_000);
      const onRes = await run({ mode: "on", maxExpandedChars: 26_000 }, 30_000);
      const cappedRes = await run({ mode: "on", maxExpandedChars: 50_000 }, 20_000);

      const offMem = offRes.blocks.find((b) => b.name === "memories").text;
      const shadowMem = shadowRes.blocks.find((b) => b.name === "memories").text;
      const onMem = onRes.blocks.find((b) => b.name === "memories").text;
      const cappedMem = cappedRes.blocks.find((b) => b.name === "memories").text;

      assert.equal(shadowMem, offMem);
      assert.doesNotMatch(offMem, /SCOPE CHECK:/);
      assert.ok(onMem.includes(ADAPTIVE_WIDTH_SCOPE_CHECK));
      assert.ok(onMem.length > 12_000, `expected expanded block > 12000 chars, got ${onMem.length}`);
      assert.ok(onMem.length <= 26_000);
      assert.ok(cappedMem.length <= 20_000);
      assert.equal(cappedRes.capChars, 50_000);
      assert.equal(onRes.capChars, 30_000);
    });
  });
});

describe("configuration, wiring and deploy manifest", () => {
  it("autoRecallParams passes recall.adaptiveWidth only in shadow or on", () => {
    const ctx = (adaptiveWidth) => ({
      embeddingCleanTextCfg: { enabled: false },
      resolveRuntimeRecallBudget: () => 12,
      rerankerCfg: {},
      host: { logger: {} },
      cfg: { recall: adaptiveWidth === undefined ? {} : { adaptiveWidth } },
    });
    assert.equal(autoRecallParams(ctx(undefined), { query: "q" }).adaptiveWidth, null);
    assert.equal(autoRecallParams(ctx({ mode: "off" }), { query: "q" }).adaptiveWidth, null);
    assert.equal(autoRecallParams(ctx({ mode: "shadow" }), { query: "q" }).adaptiveWidth.mode, "shadow");
    assert.equal(autoRecallParams(ctx({ mode: "on", maxExpandedMemories: 40 }), { query: "q" }).adaptiveWidth.maxExpandedMemories, 40);
  });

  it("schema defines recall.adaptiveWidth without defaults so setup never writes it", () => {
    const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8"));
    const node = schema.properties.recall.properties.adaptiveWidth;
    assert.equal(node.additionalProperties, false);
    assert.deepEqual(node.properties.mode.enum, ["off", "shadow", "on"]);
    assert.ok(!JSON.stringify(node).includes('"default"'));
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    assert.deepEqual(manifest.configSchema.properties.recall.properties.adaptiveWidth.properties.mode.enum, ["off", "shadow", "on"]);
    assert.equal(manifestConfigDefaults()?.recall?.adaptiveWidth, undefined);
  });

  it("lib/recall-adaptive-width.js ships in DEPLOY_FILES", () => {
    assert.ok(DEPLOY_FILES.includes("lib/recall-adaptive-width.js"));
  });
});
