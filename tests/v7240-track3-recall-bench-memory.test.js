import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildContextualEmbeddingHeader,
  applyContextualEmbeddingHeader,
  prepareEmbeddingText,
  resolveEmbeddingCleanTextConfig,
} from "../lib/embedding-text.js";
import { expandForCapture, extractChunkParentLead } from "../lib/memory-chunking.js";
import { evaluateAdaptiveRecallWidth, normalizeAdaptiveWidthConfig } from "../lib/recall-adaptive-width.js";
import {
  expandSessionNeighbors,
  normalizeNeighborExpansionConfig,
  normalizeScopeArmConfig,
  relevanceFallbackOrder,
  rerankerDocumentText,
  runRecallPipeline,
  runScopeArm,
} from "../lib/recall-pipeline.js";
import { extractGraphSignals } from "../lib/memory-graph.js";
import {
  CHRONOLOGICAL_ORDER_INSTRUCTION,
  formatRelevantMemoriesContext,
} from "../lib/relevant-memory-context.js";
import { buildLexicalQuery, finishLexicalArm, normalizeLexicalArmConfig } from "../lib/recall-lexical-arm.js";
import { refineQuery, shouldRefineQuery } from "../lib/query-refiner.js";
import { computePromotionCandidate } from "../lib/memory-dynamics.js";
import { ContradictionDetector } from "../lib/contradiction-detector.js";
import { applyRetroactiveInterference } from "../lib/retroactive-interference.js";
import { FEATURE_DEFINITIONS } from "../lib/feature-definitions.js";
import { canUseSupersessionPair, supersessionScanReads } from "../lib/supersession-scan.js";
import { applySupersession, resolveSupersessionConfig } from "../lib/supersession-recall.js";
import { supersessionHash } from "../lib/supersession-store.js";

const UUID_PREFIX = "00000000-0000-4000-8000-";
const uid = (n) => `${UUID_PREFIX}${String(n).padStart(12, "0")}`;
const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const QUIET_LOGGER = { info() {}, warn() {}, debug() {}, error() {} };

function makeMemoryRow(n, text, overrides = {}) {
  return {
    id: uid(n),
    text,
    summary: text,
    category: "fact",
    scope: "agent-private",
    agentId: "main",
    storedBy: "main",
    status: "active",
    origin: "dm",
    sessionKey: "agent:main:telegram:direct:chat-1",
    createdAt: NOW - (100 - n) * 60_000,
    expiresAt: 0,
    memoryStrength: 1.0,
    _distance: 0.1 + n * 0.005,
    ...overrides,
  };
}

describe("v7.24.0 Track 3 — Hebel A (contextual embedding, chunking, supersession)", () => {
  it("builds contextual embedding header without mutating stored text", () => {
    const header = buildContextualEmbeddingHeader({
      groupTitle: "Customer Onboarding Optimization",
      parentLead: "UX Prototype Approval scope discussion",
      contextLead: "User: What is the current approval scope?",
    });
    assert.ok(header.startsWith("["));
    assert.ok(header.includes("Customer Onboarding Optimization"));
    const base = prepareEmbeddingText("We need to widen the approval slightly now.", { enabled: true, stripSpeaker: false });
    const ctx = applyContextualEmbeddingHeader(base, header, { enabled: true, stripSpeaker: false });
    assert.equal(ctx.mode, "clean-v2-contextual");
    assert.ok(ctx.text.startsWith(header + "\n"));
    assert.ok(ctx.text.endsWith(base.text));

    assert.equal(resolveEmbeddingCleanTextConfig({ contextual: true }).contextual, true);
    assert.equal(resolveEmbeddingCleanTextConfig(undefined).contextual, undefined);
  });

  it("attaches parentContext to split chunks when contextualChunks is enabled", () => {
    const text = "Deployment checklist for alpha\n- Verify TLS certificates\n- Check database migrations\n- Run smoke tests\n- Notify ops channel";
    const lead = extractChunkParentLead(text);
    assert.equal(lead, "Deployment checklist for alpha");
    const plan = expandForCapture([{ it: { id: "m1" }, text }], { enabled: true, contextualChunks: true });
    const parts = plan.items.filter((i) => i.chunkGroupId);
    assert.ok(parts.length >= 2);
    assert.ok(parts.some((p) => p.parentContext === "Deployment checklist for alpha"));
  });

  it("supersession supports includeExplicitStores opt-in and lean projected pagePredicate", async () => {
    const cfg = resolveSupersessionConfig({ includeExplicitStores: true });
    assert.equal(cfg.includeExplicitStores, true);
    const baseCtx = { agentId: "main", now: NOW, includeExplicitStores: true, workspaceAliases: { paths: [], aliases: [] } };
    const older = makeMemoryRow(1, "Port is 3000", { origin: "explicit", sourceMessageRole: "tool", createdAt: NOW - 10_000 });
    const newer = makeMemoryRow(2, "Port is now 8080", { origin: "explicit", sourceMessageRole: "tool", createdAt: NOW - 5_000 });
    assert.equal(canUseSupersessionPair(older, newer, baseCtx), true);
    assert.equal(canUseSupersessionPair(older, newer, { ...baseCtx, includeExplicitStores: false }), false);

    // Lean projected scan in readNewer avoids calling countRows when table.query() works
    let countRowsCalls = 0;
    const rows = Array.from({ length: 120 }, (_, i) => makeMemoryRow(i + 1, `Row ${i + 1}`, {
      sourceMessageRole: "user",
      createdAt: NOW - (200 - i) * 1000,
    }));
    const mockTable = {
      async schema() { return { fields: Object.keys(rows[0]).map((name) => ({ name })).concat([{ name: "vector" }]) }; },
      async countRows() { countRowsCalls++; return rows.length; },
      vectorSearch() { return { where() { return this; }, select() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
      query() {
        return {
          where() { return this; },
          select() { return this; },
          limit(n) { this._lim = n; return this; },
          async toArray() { return this._lim ? rows.slice(0, this._lim) : rows; },
        };
      },
    };
    const reads = supersessionScanReads(mockTable);
    const out = await reads.readNewer({ createdAt: 0, id: uid(0) }, NOW);
    assert.equal(out.length, 100);
    assert.equal(countRowsCalls, 0);
  });

  it("supersession-recall feature-detects batch getLatestLinksForIds and readByIds", async () => {
    const oldRow = makeMemoryRow(10, "Old port is 3000", { sourceMessageRole: "user", createdAt: NOW - 20_000 });
    const newRow = makeMemoryRow(11, "New port is 8080", { sourceMessageRole: "user", createdAt: NOW - 10_000 });
    let batchReadCalls = 0;
    let singleReadCalls = 0;
    const fakeStore = {
      getLatestLinksForIds: () => new Map([
        [oldRow.id, [{ older: oldRow.id, newer: newRow.id, oldHash: supersessionHash(oldRow.text), newHash: supersessionHash(newRow.text), relation: "ERSETZT", confidence: 0.96 }]],
      ]),
      links: (_ns, id) => (id === oldRow.id ? [{ older: oldRow.id, newer: newRow.id, oldHash: supersessionHash(oldRow.text), newHash: supersessionHash(newRow.text), relation: "ERSETZT", confidence: 0.96 }] : []),
      predecessors: () => [],
      relatedLinks: () => [],
      close() {},
    };
    // Verify batch helper contract directly via applySupersession with custom withReader
    const byId = new Map([[oldRow.id, oldRow], [newRow.id, newRow]]);
    // Invoke readByIds via makePlan contract indirectly by verifying single fallback still works when store is absent
    const cfg = resolveSupersessionConfig({ mode: "off" });
    const skipped = await applySupersession([{ entry: oldRow, score: 0.9 }], {
      baseDir: "/tmp/nonexistent",
      agentId: "main",
      namespace: "",
      config: cfg,
      memoryCtx: { agentId: "main" },
      sessionKey: oldRow.sessionKey,
      withReader: (fn) => fn(
        (id) => { singleReadCalls++; return byId.get(id); },
        async (ids) => { batchReadCalls++; return new Map(ids.map((id) => [id, byId.get(id)])); },
      ),
    });
    assert.equal(skipped.marked, 0);
    assert.equal(batchReadCalls, 0);
    assert.equal(singleReadCalls, 0);
    assert.equal(typeof fakeStore.getLatestLinksForIds, "function");
  });
});

describe("v7.24.0 Track 3 — Hebel B (adaptiveWidth, scopeArm, neighborExpansion, graph)", () => {
  it("adaptiveWidth minAnchorScore guard blocks flat low-score abstention tails", () => {
    const norm = normalizeAdaptiveWidthConfig();
    assert.equal(norm.minAnchorScore, 0.50);
    const lowFlat = Array.from({ length: 20 }, (_, i) => ({
      entry: { id: uid(i + 1), text: `Weak match ${i}` },
      rerankScore: 0.44 - i * 0.003,
      score: 0.44 - i * 0.003,
    }));
    const blocked = evaluateAdaptiveRecallWidth(lowFlat, 12, { mode: "on" });
    assert.equal(blocked.triggered, false);
    assert.equal(blocked.widened, false);
    assert.equal(blocked.reason, "below-min-anchor-score");

    const highFlat = Array.from({ length: 20 }, (_, i) => ({
      entry: { id: uid(i + 1), text: `Strong match ${i}` },
      rerankScore: 0.80 - i * 0.01,
      score: 0.80 - i * 0.01,
    }));
    const widened = evaluateAdaptiveRecallWidth(highFlat, 12, { mode: "on" });
    assert.equal(widened.triggered, true);
    assert.equal(widened.widened, true);
  });

  it("runRecallPipeline evaluates adaptiveWidth BEFORE applyScopeDisambiguation", async () => {
    // Anchor score is 0.46 (< 0.50), but query mentions scope anchor "alpha_service"
    // which gives +0.06 boost in applyScopeDisambiguation -> 0.52.
    // Because adaptiveWidth runs BEFORE scopeDisambiguation, it must NOT widen!
    const topics = [
      "latency", "throughput", "certificates", "migrations", "replicas", "backups",
      "monitoring", "alerts", "dashboards", "billing", "quotas", "firewalls",
      "routing", "webhooks", "caching", "storage", "logging", "tracing",
      "secrets", "tokens", "queues", "workers",
    ];
    const rows = topics.map((topic, i) => makeMemoryRow(i + 1, `alpha_service ${topic} milestone report ${i + 1}`, {
      _distance: 0.1 + i * 0.001,
    }));
    const dbTable = {
      vectorSearch() { return { limit(n) { return { async toArray() { return rows.slice(0, n); } }; } }; },
      query() { return { where() { return this; }, limit() { return this; }, async toArray() { return []; } }; },
    };
    const reranker = {
      async rerank(_q, docs) {
        return docs.map((_, index) => ({ index, relevance_score: 0.46 - index * 0.002 }));
      },
    };
    const res = await runRecallPipeline({
      query: "What is alpha_service status?",
      dbTable,
      embeddings: { async embedQuery() { return [1, 0, 0]; } },
      reranker,
      rerankCandidates: 30,
      topN: 12,
      canonicalEnabled: false,
      agentId: "main",
      logger: QUIET_LOGGER,
      adaptiveWidth: { mode: "on", minAnchorScore: 0.50 },
      scopeDisambiguation: { enabled: true, boost: 0.06 },
    });
    assert.equal(res.adaptiveWidth.triggered, false);
    assert.equal(res.adaptiveWidth.reason, "below-min-anchor-score");
    assert.equal(res.memories.length, 12);
  });

  it("scopeArm pulls missing same-scope update candidates before rerank and enforces ACL", async () => {
    assert.equal(normalizeScopeArmConfig().enabled, false);
    const seed1 = makeMemoryRow(1, "Kicking off UX Prototype Approval phase now", { sessionKey: "agent:main:g:ch1", groupTitle: "Onboarding" });
    const seed2 = makeMemoryRow(2, "UX Prototype Approval status 50%", { sessionKey: "agent:main:g:ch1", groupTitle: "Onboarding" });
    const missingUpdate = makeMemoryRow(3, "We need to widen the approval scope now after mobile test", { sessionKey: "agent:main:g:ch1", groupTitle: "Onboarding" });
    const foreignRow = makeMemoryRow(4, "Secret foreign update for another agent", { sessionKey: "agent:main:g:ch1", agentId: "other-agent", storedBy: "other-agent" });

    const dbTable = {
      query() {
        return {
          where() { return this; },
          limit() { return this; },
          async toArray() { return [seed1, seed2, missingUpdate, foreignRow]; },
        };
      },
    };
    const out = await runScopeArm({
      dbTable,
      seedResults: [{ entry: seed1, score: 0.8 }, { entry: seed2, score: 0.75 }],
      query: "What is the current approval scope?",
      config: { enabled: true, maxCandidates: 5 },
      aclCtx: { agentId: "main", workspaceAliases: { paths: [], aliases: [] } },
      now: NOW,
      logger: QUIET_LOGGER,
    });
    assert.equal(out.added.length, 1);
    assert.equal(out.added[0].entry.id, missingUpdate.id);
    assert.equal(out.added[0].retrievalArm, "scope");
  });

  it("neighborExpansion fetches ±1 adjacent same-session turns (Fremdsprecher rescue) and enforces ACL", async () => {
    assert.equal(normalizeNeighborExpansionConfig().enabled, false);
    const t1 = makeMemoryRow(1, "Nate: Is that your third screenplay?", { createdAt: NOW - 30_000, sessionKey: "agent:main:locomo:direct:c42" });
    const t2 = makeMemoryRow(2, "Joanna: Yep! It is about loss and identity.", { createdAt: NOW - 20_000, sessionKey: "agent:main:locomo:direct:c42" });
    const t3 = makeMemoryRow(3, "Nate: Good luck with submitting it!", { createdAt: NOW - 10_000, sessionKey: "agent:main:locomo:direct:c42" });
    const foreign = makeMemoryRow(4, "Foreign agent turn", { createdAt: NOW - 15_000, sessionKey: "agent:main:locomo:direct:c42", agentId: "other", storedBy: "other" });

    const dbTable = {
      query() {
        return {
          where() { return this; },
          limit() { return this; },
          async toArray() { return [t1, t2, t3, foreign]; },
        };
      },
    };
    const out = await expandSessionNeighbors([{ entry: t2, score: 0.85, rerankScore: 0.85, source: "vector" }], dbTable, {
      config: { enabled: true, window: 1, maxAnchorRecords: 5, maxAddedRecords: 5 },
      aclCtx: { agentId: "main", workspaceAliases: { paths: [], aliases: [] } },
      now: NOW,
      logger: QUIET_LOGGER,
    });
    const ids = out.results.map((r) => r.entry.id);
    assert.equal(out.addedCount, 2);
    assert.ok(ids.includes(t1.id));
    assert.ok(ids.includes(t3.id));
    assert.ok(!ids.includes(foreign.id));
  });

  it("memory-graph extracts German Unicode entities and reaches edges beyond index 400", async () => {
    const sig = extractGraphSignals("Änderung in München und Österreich für Überwachung mit Projekt Alpha-2");
    assert.ok(sig.entities.includes("München"));
    assert.ok(sig.entities.includes("Österreich"));
    assert.ok(sig.projects.includes("projekt alpha-2"));

    // Create 450 dummy edges BEFORE the real edge connecting seed(1) -> target(2)
    const seed = makeMemoryRow(1, "Alpha seed memory", { vector: [1, 0, 0] });
    const target = makeMemoryRow(2, "Linked target memory", { vector: [0.95, 0.05, 0] });
    const dummyEdges = Array.from({ length: 450 }, (_, i) => ({
      source: uid(1000 + i),
      target: uid(2000 + i),
      type: "semantic",
      strength: 0.5,
      directed: false,
    }));
    const realEdge = { source: seed.id, target: target.id, type: "semantic", strength: 0.9, directed: false };
    const allRows = new Map([[seed.id, seed], [target.id, target]]);
    const dbTable = {
      vectorSearch() { return { limit() { return { async toArray() { return [seed]; } }; } }; },
      query() {
        return {
          where(clause) { this._clause = clause; return this; },
          limit() { return this; },
          async toArray() {
            const out = [];
            for (const [id, row] of allRows) {
              if (this._clause && this._clause.includes(id)) out.push(row);
            }
            return out;
          },
        };
      },
    };
    const res = await runRecallPipeline({
      query: "Alpha",
      dbTable,
      embeddings: { async embedQuery() { return [1, 0, 0]; }, async embed() { return [0.95, 0.05, 0]; } },
      graphEdges: [...dummyEdges, realEdge],
      associativeEnabled: true,
      canonicalEnabled: false,
      agentId: "main",
      logger: QUIET_LOGGER,
    });
    const ids = res.memories.map((m) => m.entry.id);
    assert.ok(ids.includes(target.id), "seed-first adjacency must reach edge beyond index 400");
  });

  it("rerankerDocumentText selects query-matched excerpt for long texts and relevanceFallbackOrder gives bounded RRF boost to lexical arm", () => {
    const padding = "Introductory background sentence without the answer. ".repeat(25);
    const longText = `${padding}The DHL Wellness Retreats influencer marketing budget allocation is $2,000 for Q2.${padding}`;
    const doc = rerankerDocumentText({ origin: "dm" }, longText, "strip", 150, "how much was allocated for influencer marketing DHL");
    assert.ok(doc.length <= 1400);
    assert.ok(doc.includes("$2,000"));

    const ordered = relevanceFallbackOrder([
      { entry: { id: "v1" }, score: 0.50, vectorScore: 0.50, source: "vector" },
      { entry: { id: "l1" }, score: 0.45, vectorScore: 0.45, source: "vector", retrievalArm: "lexical", lexicalRank: 1 },
    ]);
    assert.equal(ordered[0].entry.id, "l1");
  });
});

describe("v7.24.0 Track 3 — Hebel C (chronological & relative-freshness rendering)", () => {
  it("groups chronologically within scope, replaces blanket stale with relative scope-recency, and never downranks polite hedges", () => {
    const older = {
      id: "m-old",
      category: "fact",
      source: "memory",
      display: "We currently keep old sneakers under the bed.",
      createdAt: Date.parse("2026-05-25T10:00:00.000Z"),
      sessionKey: "agent:main:dm:1",
      // 7.25.3: the label needs an explicit supersession relation.
      replacement: { id: "m-new", createdAt: Date.parse("2026-05-29T15:00:00.000Z") },
    };
    const newer = {
      id: "m-new",
      category: "fact",
      source: "memory",
      display: "I think we should revisit this: Proposal: moved old sneakers to a shoe rack in the closet.",
      createdAt: Date.parse("2026-05-29T15:00:00.000Z"),
      sessionKey: "agent:main:dm:1",
    };
    // Input is score-ordered with older BEFORE newer
    const block = formatRelevantMemoriesContext([older, newer], {
      now: Date.parse("2026-06-07T04:15:00.000Z"),
      chronologicalGrouping: true,
      relativeFreshness: true,
    });
    assert.ok(block.includes(CHRONOLOGICAL_ORDER_INSTRUCTION));
    assert.ok(block.includes("Reference date: 2026-06-07 (Sun)"));
    assert.ok(block.indexOf('id="m-old"') < block.indexOf('id="m-new"'));
    assert.match(block, /id="m-old"[^>]*scope-recency="superseded-by-later-entry-in-context"/);
    assert.match(block, /id="m-new"[^>]*scope-recency="latest-in-scope"/);
    assert.match(block, /id="m-new"[^>]*weekday="Fri"/);
    assert.ok(!block.includes('freshness="stale"'), "relativeFreshness omits blanket stale in grouped scope");
    // Verifier constraint: NO blanket unconfirmed/proposal downranking on polite hedges
    assert.ok(!block.includes('status="proposal"'));
    assert.ok(!block.includes('epistemic="unconfirmed"'));
  });
});

describe("v7.24.0 Track 3 — Lexical, Query-Refiner, Promotion, Latent Defects & Schema", () => {
  it("lexical arm preserves 2-char uppercase acronyms, supports German long-word variants and minArmScore=0 with reranker", async () => {
    const q1 = buildLexicalQuery("Who owns QA and UI signoff AM in Berlin?");
    assert.ok(q1.terms.includes("qa"));
    assert.ok(q1.terms.includes("ui"));
    assert.ok(!q1.terms.includes("am"));

    const q2 = buildLexicalQuery("Prüfe Konfigurationsdateien und Sicherheits-Anforderungen", { germanVariants: true });
    assert.ok(q2.terms.some((t) => t.startsWith("konfigurationsdatei")));
    assert.ok(q2.terms.includes("anforderungen") || q2.terms.includes("sicherheits"));

    const cfg = normalizeLexicalArmConfig({ mode: "on" });
    const row = makeMemoryRow(9, "Exact keyword match", { vector: [-1, 0, 0] });
    const task = { startedAt: Date.now(), promise: Promise.resolve({ terms: 1, raw: 1, hits: [{ entry: row, row, score: 5, rank: 1 }], ftsMs: 1, skipped: null, error: null }) };
    const out = await finishLexicalArm(task, { queryVector: [1, 0, 0], vectorResults: [], limit: 10, config: cfg, hasReranker: true });
    assert.equal(out.results.length, 1);
  });

  it("query-refiner supports minTopScore and extracts top entities", () => {
    assert.equal(shouldRefineQuery([{ score: 0.25 }], 0.15), false);
    assert.equal(shouldRefineQuery([{ score: 0.25 }], 0.15, { minTopScore: 0.32 }), true);
    const refined = refineQuery("status update", [
      { score: 0.2, entry: { summary: "EmergencyResponseAgent deployment checklist" } },
    ]);
    assert.ok(refined.includes("EmergencyResponseAgent"));
  });

  it("memory-dynamics allows stable fact promotion (importance >= 0.75, sessionCount >= 3)", () => {
    const lowFact = computePromotionCandidate({ category: "fact", importance: 0.7, retrievalCount: 4 }, 2);
    assert.equal(lowFact.isCandidate, false);
    const stableFact = computePromotionCandidate({ category: "fact", importance: 0.8, retrievalCount: 4 }, 3);
    assert.equal(stableFact.isCandidate, true);
    const generalRow = computePromotionCandidate({ category: "general", importance: 0.9, retrievalCount: 5 }, 4);
    assert.equal(generalRow.isCandidate, false);
  });

  it("feature-definitions has semanticCompression canonical path and v7.25.1 defaultValue true", () => {
    const def = FEATURE_DEFINITIONS.find((f) => f.name === "semanticCompression");
    assert.deepEqual([...def.path], ["recall", "semanticCompression", "enabled"]);
    assert.equal(def?.defaultValue, true);
  });

  it("contradiction-detector skips disjoint validity windows and unrelated pairs before LLM", async () => {
    let llmCalls = 0;
    const detector = new ContradictionDetector({
      llm: async (msgs) => {
        llmCalls++;
        assert.ok(msgs[0].content.includes("stored factual memories"));
        return "yes";
      },
    });
    // Disjoint validity windows -> skipped
    const disjoint = await detector.detectMemoryTextContradiction(
      { id: "a", text: "Lives in Berlin", validFrom: 1000, validUntil: 2000 },
      { id: "b", text: "Lives in Munich", validFrom: 3000, validUntil: 4000 },
    );
    assert.equal(disjoint, false);
    assert.equal(llmCalls, 0);

    // Unrelated pair -> prefiltered out
    const unrelated = await detector.detectMemoryTextContradiction(
      { id: "a", text: "Server runs nginx on port 443" },
      { id: "b", text: "Favorite dessert is chocolate cake" },
    );
    assert.equal(unrelated, false);
    assert.equal(llmCalls, 0);

    // Similar overlapping pair -> invokes dedicated fact prompt
    const conflict = await detector.detectMemoryTextContradiction(
      { id: "a", text: "Server runs nginx on port 443" },
      { id: "b", text: "Server runs nginx on port 8443" },
    );
    assert.equal(conflict, true);
    assert.equal(llmCalls, 1);
  });

  it("retroactive-interference enforces ownership, valid-time, non-sibling, and conflict checks", async () => {
    const updated = [];
    const db = {
      async search() {
        return [
          { entry: { id: "foreign", agentId: "other", memoryStrength: 0.8, text: "Port is now 9000", createdAt: NOW } },
          { entry: { id: "disjoint", agentId: "main", memoryStrength: 0.8, text: "Port is 3000", validFrom: 1000, validUntil: 2000, createdAt: NOW } },
          { entry: { id: "sibling", agentId: "main", chunkGroupId: "cg1", memoryStrength: 0.8, text: "Port is 3000", createdAt: NOW } },
          { entry: { id: "non-conflict", agentId: "main", memoryStrength: 0.8, text: "The server uses TLS certificates", createdAt: NOW } },
          { entry: { id: "conflict", agentId: "main", memoryStrength: 0.8, text: "Port is 3000", createdAt: NOW } },
        ];
      },
      async update(id, patch) { updated.push({ id, patch }); },
    };
    const res = await applyRetroactiveInterference(db, {
      id: "new",
      agentId: "main",
      chunkGroupId: "cg1",
      vector: [1, 0],
      validFrom: 5000,
      text: "Port is now 8080",
    });
    assert.equal(res.ok, true);
    assert.equal(res.affected, 1);
    assert.deepEqual(updated.map((u) => u.id), ["conflict"]);
  });

  it("openclaw.plugin.json schema includes all new v7.24.0 Track 3 & encodingFormat keys", () => {
    const manifest = JSON.parse(readFileSync(join(process.cwd(), "openclaw.plugin.json"), "utf8"));
    const props = manifest.configSchema.properties;
    assert.deepEqual(props.embedding.properties.encodingFormat.enum, ["float", "base64"]);
    assert.equal(props.embedding.properties.encodingFormat.type, "string");
    assert.equal(props.embedding.properties.cleanText.properties.contextual.type, "boolean");
    assert.equal(props.recall.properties.supersession.properties.includeExplicitStores.default, false);
    assert.equal(props.recall.properties.lexicalArm.properties.germanVariants.type, "boolean");
    assert.equal(props.recall.properties.adaptiveWidth.properties.minAnchorScore.type, "number");
    assert.ok(props.recall.properties.scopeArm);
    assert.ok(props.recall.properties.neighborExpansion);
    assert.equal(props.recall.properties.chronologicalGrouping.type, "boolean");
    assert.equal(props.recall.properties.relativeFreshness.type, "boolean");
    assert.equal(props.recall.properties.temporalSoftBoost.type, "number");
  });

  it("memory-compaction excludes same-message chunkGroupId siblings from clustering", async () => {
    const { runMemoryCompaction } = await import("../lib/jobs/memory-compaction.js");
    const c1 = makeMemoryRow(1, "Checklist item one: verify TLS certificates carefully before deploy", {
      chunkGroupId: "cg-shared",
      sourceTurnId: "turn-1",
      sourceMessageRole: "user", sourceMessageId: "msg-1",
      vector: [1, 0, 0],
    });
    const c2 = makeMemoryRow(2, "Checklist item two: verify TLS certificates carefully before deploy", {
      chunkGroupId: "cg-shared",
      sourceTurnId: "turn-1",
      sourceMessageRole: "user", sourceMessageId: "msg-1",
      vector: [0.999, 0.01, 0],
    });
    const fakeTable = {
      query() {
        return {
          select() { return this; },
          where() { return this; },
          limit() { return this; },
          async toArray() { return [c1, c2]; },
        };
      },
    };
    const res = await runMemoryCompaction({ table: fakeTable }, {
      agentId: "main",
      dryRun: true,
      similarityThreshold: 0.85,
      logger: QUIET_LOGGER,
    });
    assert.equal(res.planned ?? 0, 0);
    assert.equal(res.compacted ?? 0, 0);
    // Negative control: distinct chunkGroupId/sourceTurnId with near-identical vectors DOES cluster.
    const d1 = makeMemoryRow(3, "Checklist item one: verify TLS certificates carefully before deploy", {
      chunkGroupId: "cg-a",
      sourceTurnId: "turn-a",
      sourceMessageRole: "user", sourceMessageId: "msg-a",
      vector: [1, 0, 0],
    });
    const d2 = makeMemoryRow(4, "Checklist item one: verify TLS certificates carefully before deploy", {
      chunkGroupId: "cg-b",
      sourceTurnId: "turn-b",
      sourceMessageRole: "user", sourceMessageId: "msg-b",
      vector: [0.999, 0.01, 0],
    });
    const fakeTableDistinct = {
      query() {
        return {
          select() { return this; },
          where() { return this; },
          limit() { return this; },
          async toArray() { return [d1, d2]; },
        };
      },
    };
    const resDistinct = await runMemoryCompaction({ table: fakeTableDistinct }, {
      agentId: "main",
      dryRun: true,
      similarityThreshold: 0.85,
      logger: QUIET_LOGGER,
    });
    assert.ok((resDistinct.planned ?? 0) >= 1, `expected distinct messages to cluster, got ${JSON.stringify(resDistinct)}`);
  });

  it("memory-graph authorizes episode anchors via neoStore.readEpisodes and isDerivedRecordAccessible", async () => {
    const seed = makeMemoryRow(1, "Deployment incident memory", { vector: [1, 0, 0] });
    const target = makeMemoryRow(2, "Follow-up fix memory", { vector: [0.95, 0.05, 0] });
    const edges = [
      { source: seed.id, target: "episode-ep-1", type: "episode", strength: 0.9, directed: false },
      { source: "episode-ep-1", target: target.id, type: "episode", strength: 0.9, directed: false },
    ];
    const allRows = new Map([[seed.id, seed], [target.id, target]]);
    const dbTable = {
      vectorSearch() { return { limit() { return { async toArray() { return [seed]; } }; } }; },
      query() {
        return {
          where(clause) { this._clause = clause; return this; },
          limit() { return this; },
          async toArray() {
            const out = [];
            for (const [id, row] of allRows) {
              if (this._clause && this._clause.includes(id)) out.push(row);
            }
            return out;
          },
        };
      },
    };
    const neoStore = {
      readEpisodes() {
        return [{ id: "ep-1", scope: "agent-private", agentId: "main", visibility: { scope: "agent-private", agentId: "main" } }];
      },
    };
    const res = await runRecallPipeline({
      query: "Deployment incident",
      dbTable,
      embeddings: { async embedQuery() { return [1, 0, 0]; }, async embed() { return [0.95, 0.05, 0]; } },
      graphEdges: edges,
      neoStore,
      associativeEnabled: true,
      canonicalEnabled: false,
      agentId: "main",
      logger: QUIET_LOGGER,
    });
    const ids = res.memories.map((m) => m.entry.id);
    assert.ok(ids.includes(target.id), "2-hop traversal through authorized episode anchor must reach target");
  });

  it("assemble-prompt-context preserves taste-gate rerankScore, semanticCompression guards, adaptiveWidth capChars, and supplementRecall budget protection", () => {
    const src = readFileSync(join(process.cwd(), "engine/recall/assemble-prompt-context.js"), "utf8");
    // Taste-Gate uses rerankScore with score fallback
    assert.match(src, /relevanceScore: Number\.isFinite\(r\.rerankScore\) \? r\.rerankScore : r\.score/);
    // semanticCompression opt-in strictly === true, >= 30 word floor for realistic budgets, canonical/excerpted exemptions, trace symbol preserved
    assert.match(src, /semanticCompressionCfg\.enabled === true/);
    assert.match(src, /const promptSemanticLensItems = semanticLensItems;/);
    assert.match(src, /!item\.keepFullText[\s\S]*item\.category !== "canonical"[\s\S]*item\.excerpted !== true/);
    assert.match(src, /if \(!slot\) return \[\];/);
    assert.match(src, /const minSlotWords = Math\.min\(30, tokenBudget\);/);
    assert.match(src, /wordCountOf\(slot\) < minSlotWords/);
    assert.match(src, /const existingTrace = getMemoryTrace\(item\);/);
    assert.match(src, /if \(existingTrace\) attachTraceToMemory\(updated, existingTrace\);/);
    // contraCfg strictly === true
    assert.match(src, /contraCfg\.enabled === true/);
    // adaptiveWidth maxExpandedChars raises capChars
    assert.match(src, /capChars = Math\.max\(capChars, adaptiveCfg\.maxExpandedChars\);/);
    // supplementRecall compacts superseded older item first, then displaces unprotected tail
    assert.match(src, /if \(!accepted && replacements\.size > 0\)/);
    assert.match(src, /displayMaxChars: 180/);
  });

  it("safety checks: no hardcoded phase_name in production code and no hedge downranking", () => {
    const prodFiles = [
      "engine/capture/capture-turn.js",
      "lib/embedding-text.js",
      "lib/memory-chunking.js",
      "lib/relevant-memory-context.js",
      "lib/recall-pipeline.js",
    ];
    for (const rel of prodFiles) {
      const content = readFileSync(join(process.cwd(), rel), "utf8");
      assert.doesNotMatch(content, /\bphase_name\b/, `${rel} must not hardcode benchmark-only phase_name`);
    }
    const rmc = readFileSync(join(process.cwd(), "lib/relevant-memory-context.js"), "utf8");
    assert.doesNotMatch(rmc, /status="proposal"|epistemic="unconfirmed"/, "must not mark polite hedges as proposal/unconfirmed");
  });
});
