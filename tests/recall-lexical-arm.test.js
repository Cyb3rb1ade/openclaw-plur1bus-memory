/**
 * recall.lexicalArm — lexical (BM25 full-text) candidate arm.
 *
 * Unit tests of lib/recall-lexical-arm.js and the pipeline integration with
 * a mock LanceDB table: off and shadow leave the result unchanged, on adds
 * only rows that pass lifecycle and ACL and are not already listed, a missing
 * index, a failing or a late search fail open, and the recall never builds an
 * index.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

import {
  LEXICAL_ARM_DEFAULTS,
  LEXICAL_FTS_INDEX_OPTIONS,
  buildLexicalFtsIndex,
  buildLexicalQuery,
  finishLexicalArm,
  fuseLexicalCandidates,
  lexicalArmSimilarity,
  normalizeLexicalArmConfig,
  resolveLexicalIndex,
  startLexicalArm,
} from "../lib/recall-lexical-arm.js";
import { runRecallPipeline } from "../lib/recall-pipeline.js";
import { autoRecallParams } from "../engine/recall/recall-params.js";
import { manifestConfigDefaults } from "../lib/setup/config-contract.js";
import { DEPLOY_FILES } from "../scripts/lib/deploy-integrity.mjs";

const QV = [1, 0, 0];
const embeddings = { dim: 3, embed: async () => QV, embedQuery: async () => QV };
const FTS_INDEX = { name: "text_idx", indexType: "FTS", columns: ["text"] };

function quietLogger() {
  const lines = { warn: [], info: [], debug: [] };
  return {
    lines,
    warn: (m) => lines.warn.push(String(m)),
    info: (m) => lines.info.push(String(m)),
    debug: (m) => lines.debug.push(String(m)),
  };
}

const row = (id, text, vector, extra = {}) => ({
  id, text, summary: text, vector, scope: "agent-private", agentId: "agent-a", storedBy: "agent-a", status: "active", ...extra,
});
const vrow = (id, text, distance, extra = {}) => ({ ...row(id, text, [1, 0, 0], extra), _distance: distance });

function makeTable({ vectorRows, ftsRows = [], indices = [FTS_INDEX], ftsError = null, ftsDelayMs = 0, listError = null }) {
  const calls = { listIndices: 0, fts: [], createIndex: 0 };
  const table = {
    calls,
    vectorSearch() { return { limit() { return { toArray: async () => vectorRows.map((r) => ({ ...r })) }; } }; },
    async listIndices() {
      calls.listIndices++;
      if (listError) throw listError;
      return indices;
    },
    async createIndex() { calls.createIndex++; },
    query() {
      return {
        fullTextSearch(text, opts) {
          calls.fts.push({ text, opts });
          return {
            limit(n) {
              calls.fts.at(-1).limit = n;
              return {
                async toArray() {
                  if (ftsDelayMs) await new Promise((r) => setTimeout(r, ftsDelayMs));
                  if (ftsError) throw ftsError;
                  return ftsRows.map((r, i) => ({ ...r, _score: 10 - i }));
                },
              };
            },
          };
        },
        where() { return { limit() { return { toArray: async () => [] }; }, toArray: async () => [] }; },
      };
    },
  };
  return table;
}

const VECTOR_ROWS = [
  vrow("v1", "deploy window after the go no-go call", 0.2),
  vrow("v2", "qa sign-off wednesday", 0.4),
  vrow("v3", "coffee with eva on thursday", 0.6),
];
const FTS_ROWS = [
  row("v2", "qa sign-off wednesday", [1, 0, 0]),
  row("lex-1", "rollback owner is SRE, rollback runbook", [0.6, 0.8, 0]),
  row("lex-archived", "old rollback plan", [0.6, 0.8, 0], { status: "archived" }),
  row("lex-foreign", "rollback notes of another agent", [0.6, 0.8, 0], { agentId: "agent-b", storedBy: "agent-b" }),
  row("lex-2", "SRE rotation and rollback drill", [0, 1, 0]),
];

const pipelineBase = (dbTable, extra = {}) => ({
  query: "Who owns the rollback runbook for SRE?", agentId: "agent-a", dbTable, embeddings, topN: 10, budget: 10,
  candidateTopK: 10, rerankCandidates: 10, reranker: null, canonicalEnabled: false, dedupEnabled: false, ...extra,
});
const ids = (memories) => memories.map((m) => m.entry.id);

describe("normalizeLexicalArmConfig", () => {
  it("defaults to off with the documented values", () => {
    const c = normalizeLexicalArmConfig(undefined);
    assert.equal(c.mode, "off");
    assert.equal(c.active, false);
    const { active, ...values } = c;
    assert.deepEqual(values, { ...LEXICAL_ARM_DEFAULTS });
    assert.deepEqual(
      { topK: c.topK, timeoutMs: c.timeoutMs, fusion: c.fusion, slots: c.slots },
      { topK: 30, timeoutMs: 2000, fusion: "slots", slots: 30 },
    );
  });

  it("clamps numbers, rejects unknown enums, shadow and on are active", () => {
    const c = normalizeLexicalArmConfig({ mode: "shadow", topK: 999, timeoutMs: 1, fusion: "bogus", slots: -5, maxTerms: 0 });
    assert.equal(c.active, true);
    assert.equal(c.topK, 100);
    assert.equal(c.timeoutMs, 10);
    assert.equal(c.fusion, "slots");
    assert.equal(c.slots, 0);
    assert.equal(c.maxTerms, 1);
    assert.equal(normalizeLexicalArmConfig({ mode: "ON" }).mode, "off");
    assert.equal(normalizeLexicalArmConfig({ mode: "on" }).active, true);
  });
});

describe("buildLexicalQuery", () => {
  it("takes the keyword fallback's words: no stop words, letters and digits only, longest first, capped", () => {
    const q = buildLexicalQuery("Kannst du mir bitte sagen, wer beim Projekt Nordlicht-2026 die Rollback-Verantwortung hat? Danke!", { maxTerms: 4, minTermChars: 3 });
    assert.equal(q.terms.length, 4);
    for (const t of q.terms) assert.match(t, /^[\p{L}\p{N}]+$/u);
    assert.ok(!q.terms.includes("bitte") && !q.terms.includes("kannst"), "stop words dropped");
    assert.ok(q.terms.includes("verantwortung"));
    assert.equal(q.text, q.terms.join(" "));
  });

  it("returns an empty query for stop-word-only or non-string input", () => {
    assert.equal(buildLexicalQuery("und oder aber").text, "");
    assert.equal(buildLexicalQuery(null).text, "");
  });
});

describe("lexicalArmSimilarity", () => {
  it("is distanceToScore of the squared L2 distance, also for Arrow-like vectors", () => {
    const sim = lexicalArmSimilarity([1, 0, 0], { toArray: () => Float32Array.from([0, 1, 0]) });
    assert.equal(sim.score, 1 / (1 + 2));
    assert.equal(sim.cosine, 0);
    assert.equal(lexicalArmSimilarity([1, 0], [1, 0, 0]), null);
    assert.equal(lexicalArmSimilarity([1, 0, 0], null), null);
  });
});

describe("fuseLexicalCandidates", () => {
  const items = (prefix, n) => Array.from({ length: n }, (_, i) => ({ entry: { id: `${prefix}${i}` } }));

  it("without arm rows returns the vector list cut at limit", () => {
    const vector = items("v", 5);
    const out = fuseLexicalCandidates({ vectorResults: vector, armList: [], fusion: "slots", limit: 3 });
    assert.deepEqual(ids(out.results), ["v0", "v1", "v2"]);
    assert.deepEqual(out.added, []);
  });

  it("slots: vector top, then arm rows, then the rest of the vector list; at most a third of the slots", () => {
    const vector = items("v", 9);
    const out = fuseLexicalCandidates({ vectorResults: vector, armList: items("a", 5), fusion: "slots", limit: 9, slots: 5 });
    assert.deepEqual(ids(out.results), ["v0", "v1", "v2", "v3", "v4", "v5", "a0", "a1", "a2"]);
    assert.deepEqual(out.added, ["a0", "a1", "a2"]);
    assert.deepEqual(out.displaced, ["v6", "v7", "v8"]);
    const few = fuseLexicalCandidates({ vectorResults: vector, armList: items("a", 1), fusion: "slots", limit: 9, slots: 3 });
    assert.deepEqual(ids(few.results), ["v0", "v1", "v2", "v3", "v4", "v5", "a0", "v6", "v7"], "unused slots go back to the vector list");
    assert.strictEqual(few.results[0], vector[0], "vector items stay the same objects");
  });

  it("rrf: reciprocal rank over both lists, ties keep the vector order", () => {
    const vector = items("v", 3);
    const arm = [{ entry: { id: "a0" } }, { entry: { id: "v2" } }];
    const out = fuseLexicalCandidates({ vectorResults: vector, armList: arm, fusion: "rrf", limit: 3, rrfK: 60 });
    assert.deepEqual(ids(out.results), ["v2", "v0", "a0"]);
    assert.deepEqual(out.displaced, ["v1"]);
  });
});

describe("resolveLexicalIndex", () => {
  it("finds an FTS index on text and caches it per table", async () => {
    const table = makeTable({ vectorRows: [] });
    assert.deepEqual(await resolveLexicalIndex(table), { ok: true, name: "text_idx" });
    await resolveLexicalIndex(table);
    assert.equal(table.calls.listIndices, 1);
  });

  it("without an index: skipped, one warning per table, rechecked only after ten minutes", async () => {
    const log = quietLogger();
    const table = makeTable({ vectorRows: [], indices: [{ name: "vector_idx", indexType: "IvfHnswPq", columns: ["vector"] }] });
    const t0 = 1_000_000;
    assert.equal((await resolveLexicalIndex(table, { logger: log, now: t0 })).reason, "no-index");
    assert.equal((await resolveLexicalIndex(table, { logger: log, now: t0 + 60_000 })).reason, "no-index");
    assert.equal(table.calls.listIndices, 1);
    await resolveLexicalIndex(table, { logger: log, now: t0 + 11 * 60_000 });
    assert.equal(table.calls.listIndices, 2);
    assert.equal(log.lines.warn.length, 1);
    assert.match(log.lines.warn[0], /no full-text index/);
  });

  it("N58-E-7 asks again on the next recall after a failed lookup", async () => {
    const log = quietLogger();
    const table = makeTable({ vectorRows: [] });
    const list = table.listIndices;
    table.listIndices = async () => { throw new Error("busy"); };
    assert.equal((await resolveLexicalIndex(table, { logger: log })).reason, "index-lookup-failed");
    table.listIndices = list;
    assert.deepEqual(await resolveLexicalIndex(table, { logger: log }), { ok: true, name: "text_idx" });
  });

  it("N58-E-7 a question in decomposed Unicode finds the same terms", () => {
    const query = "Wärmepumpenverträge für Köln";
    assert.deepEqual(buildLexicalQuery(query.normalize("NFD"), { germanVariants: true }), buildLexicalQuery(query, { germanVariants: true }));
  });

  it("a failing lookup or a table without listIndices fails open", async () => {
    assert.equal((await resolveLexicalIndex(makeTable({ vectorRows: [], listError: new Error("io") }))).ok, false);
    assert.equal((await resolveLexicalIndex({ query() {} })).reason, "no-list-indices");
  });
});

describe("startLexicalArm / finishLexicalArm", () => {
  const gate = (rows) => rows
    .map((r) => ({ entry: { id: r.id, text: r.text, chunkGroupId: r.chunkGroupId || "" }, row: r }))
    .filter((c) => c.row.status === "active" && c.row.agentId === "agent-a");
  const vector = [{ entry: { id: "v2", text: "qa sign-off wednesday" }, score: 0.7 }];

  it("adds only gated rows that are not listed yet, in BM25 order, scored like the vector search", async () => {
    const config = normalizeLexicalArmConfig({ mode: "on", timeoutMs: 1000 });
    const table = makeTable({ vectorRows: [], ftsRows: FTS_ROWS });
    const task = startLexicalArm({ dbTable: table, query: "rollback runbook SRE owner", config, gate });
    const { results, diagnostics } = await finishLexicalArm(task, { queryVector: QV, vectorResults: vector, limit: 9, config });
    assert.deepEqual(diagnostics.list, ["lex-1", "lex-2"]);
    assert.equal(diagnostics.overlap, 1);
    assert.equal(diagnostics.hits, 5);
    assert.equal(diagnostics.gated, 3);
    const lex1 = results.find((r) => r.entry.id === "lex-1");
    assert.equal(lex1.retrievalArm, "lexical");
    assert.equal(lex1.score, lexicalArmSimilarity(QV, [0.6, 0.8, 0]).score);
    assert.equal(lex1.vectorScore, lex1.score);
    assert.equal(table.calls.fts[0].opts.columns, "text");
    assert.equal(table.calls.fts[0].limit, Math.min(100, config.topK * 2));
  });

  it("drops a chunk of a message the vector list already holds (sameMessage)", async () => {
    const config = normalizeLexicalArmConfig({ mode: "on", timeoutMs: 1000 });
    const table = makeTable({ vectorRows: [], ftsRows: [row("m1#0", "rollback part", [0, 1, 0], { chunkGroupId: "g1" }), row("lex-1", "rollback", [0, 1, 0])] });
    const sameMessage = (a, b) => Boolean(a.chunkGroupId) && a.chunkGroupId === b.chunkGroupId;
    const task = startLexicalArm({ dbTable: table, query: "rollback", config, gate });
    const out = await finishLexicalArm(task, {
      queryVector: QV, vectorResults: [{ entry: { id: "m1#1", chunkGroupId: "g1" }, score: 0.5 }], limit: 9, config, sameMessage,
    });
    assert.deepEqual(out.diagnostics.list, ["lex-1"]);
    assert.equal(out.diagnostics.sameMessage, 1);
  });

  it("fails open: no index, a failing search, a late search and no keywords leave the list unchanged", async () => {
    // Only the late search needs the tight deadline; under a loaded test run
    // (many files in parallel) the other cases could miss 20 ms and end as
    // timedOut instead of their own outcome (7.21.10).
    const roomy = normalizeLexicalArmConfig({ mode: "on", timeoutMs: 5000 });
    const tight = normalizeLexicalArmConfig({ mode: "on", timeoutMs: 20 });
    const cases = [
      [makeTable({ vectorRows: [], ftsRows: FTS_ROWS, indices: [] }), "rollback runbook", (d) => assert.equal(d.skipped, "no-index"), roomy],
      [makeTable({ vectorRows: [], ftsRows: FTS_ROWS, ftsError: new Error("boom") }), "rollback runbook", (d) => assert.match(d.error, /boom/), roomy],
      [makeTable({ vectorRows: [], ftsRows: FTS_ROWS, ftsDelayMs: 150 }), "rollback runbook", (d) => assert.equal(d.timedOut, true), tight],
      [makeTable({ vectorRows: [], ftsRows: FTS_ROWS }), "und oder", (d) => assert.equal(d.skipped, "no-terms"), roomy],
    ];
    for (const [table, query, check, config] of cases) {
      const task = startLexicalArm({ dbTable: table, query, config, gate, logger: quietLogger() });
      const out = await finishLexicalArm(task, { queryVector: QV, vectorResults: vector, limit: 9, config });
      assert.strictEqual(out.results, vector);
      assert.deepEqual(out.diagnostics.added, []);
      check(out.diagnostics);
    }
  });
});

describe("runRecallPipeline with recall.lexicalArm", () => {
  it("off (absent, null or mode off): identical result, no FTS query, no index lookup", async () => {
    const table = makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS });
    const plain = await runRecallPipeline(pipelineBase(table, { logger: quietLogger() }));
    for (const lexicalArm of [null, { mode: "off", topK: 5 }]) {
      const out = await runRecallPipeline(pipelineBase(table, { logger: quietLogger(), lexicalArm }));
      assert.deepEqual(out.memories, plain.memories);
      assert.equal(out.lexical, undefined);
    }
    assert.equal(table.calls.fts.length, 0);
    assert.equal(table.calls.listIndices, 0);
    assert.equal(plain.lexical, undefined);
  });

  it("shadow computes the arm but returns the same memories as off", async () => {
    const off = await runRecallPipeline(pipelineBase(makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS }), { logger: quietLogger() }));
    const table = makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS });
    const log = quietLogger();
    const shadow = await runRecallPipeline(pipelineBase(table, { logger: log, lexicalArm: { mode: "shadow", timeoutMs: 1000 } }));
    assert.deepEqual(shadow.memories, off.memories);
    assert.equal(table.calls.fts.length, 1);
    assert.deepEqual(shadow.lexical.added, ["lex-1", "lex-2"]);
    assert.equal(shadow.lexical.mode, "shadow");
    assert.ok(log.lines.info.some((l) => /lexical arm mode=shadow/.test(l)));
  });

  it("on adds live, permitted rows; archived and foreign rows never pass", async () => {
    const table = makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS });
    const out = await runRecallPipeline(pipelineBase(table, { logger: quietLogger(), lexicalArm: { mode: "on", timeoutMs: 1000 } }));
    const got = ids(out.memories);
    assert.ok(got.includes("lex-1") && got.includes("lex-2"), got.join(","));
    assert.ok(!got.includes("lex-archived") && !got.includes("lex-foreign"));
    assert.ok(!out.lexical.list.includes("lex-archived") && !out.lexical.list.includes("lex-foreign"));
    for (const id of ["v1", "v2", "v3"]) assert.ok(got.includes(id), `vector row ${id} kept`);
    const lex = out.memories.find((m) => m.entry.id === "lex-1");
    assert.equal(lex.retrievalArm, "lexical");
  });

  it("on without an index: same memories as off, one warning per table, never builds an index", async () => {
    const off = await runRecallPipeline(pipelineBase(makeTable({ vectorRows: VECTOR_ROWS }), { logger: quietLogger() }));
    const table = makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS, indices: [] });
    const log = quietLogger();
    for (let i = 0; i < 2; i++) {
      const out = await runRecallPipeline(pipelineBase(table, { logger: log, lexicalArm: { mode: "on" } }));
      assert.deepEqual(out.memories, off.memories);
      assert.equal(out.lexical.skipped, "no-index");
    }
    assert.equal(log.lines.warn.filter((l) => /no full-text index/.test(l)).length, 1);
    assert.equal(table.calls.fts.length, 0);
    assert.equal(table.calls.createIndex, 0);
  });

  it("on with a failing search: same memories as off", async () => {
    const off = await runRecallPipeline(pipelineBase(makeTable({ vectorRows: VECTOR_ROWS }), { logger: quietLogger() }));
    const table = makeTable({ vectorRows: VECTOR_ROWS, ftsRows: FTS_ROWS, ftsError: new Error("lance exploded") });
    const out = await runRecallPipeline(pipelineBase(table, { logger: quietLogger(), lexicalArm: { mode: "on", timeoutMs: 1000 } }));
    assert.deepEqual(out.memories, off.memories);
    assert.match(out.lexical.error, /lance exploded/);
  });

  it("on does not add the whole message of a chunk the vector search found", async () => {
    const vectorRows = [vrow("m1#0", "alpha rollback", 0.2, { chunkGroupId: "g1", sourceTurnId: "t1" })];
    const ftsRows = [row("m1", "alpha rollback beta gamma", [0, 1, 0], { sourceTurnId: "t1" }), row("lex-1", "rollback", [0, 1, 0])];
    const out = await runRecallPipeline(pipelineBase(makeTable({ vectorRows, ftsRows }), { logger: quietLogger(), lexicalArm: { mode: "on", timeoutMs: 1000 } }));
    assert.deepEqual(out.lexical.list, ["lex-1"]);
    assert.equal(out.lexical.sameMessage, 1);
  });
});

describe("configuration, wiring and deploy manifest", () => {
  it("autoRecallParams passes recall.lexicalArm only in shadow or on", () => {
    const ctx = (lexicalArm) => ({
      embeddingCleanTextCfg: { enabled: false }, resolveRuntimeRecallBudget: () => ({}), rerankerCfg: {}, host: { logger: {} },
      cfg: { recall: lexicalArm === undefined ? {} : { lexicalArm } },
    });
    assert.equal(autoRecallParams(ctx(undefined), { query: "q" }).lexicalArm, null);
    assert.equal(autoRecallParams(ctx({ mode: "off", topK: 5 }), { query: "q" }).lexicalArm, null);
    assert.deepEqual(autoRecallParams(ctx({ mode: "shadow", topK: 5 }), { query: "q" }).lexicalArm, { mode: "shadow", topK: 5 });
    assert.deepEqual(autoRecallParams(ctx({ mode: "on" }), { query: "q" }).lexicalArm, { mode: "on" });
  });

  it("the schema knows recall.lexicalArm without defaults, so setup never writes it", () => {
    const schema = JSON.parse(readFileSync(new URL("../engine/config/engine-config.schema.json", import.meta.url), "utf8"));
    const node = schema.properties.recall.properties.lexicalArm;
    assert.equal(node.additionalProperties, false);
    assert.deepEqual(node.properties.mode.enum, ["off", "shadow", "on"]);
    assert.ok(!JSON.stringify(node).includes('"default"'));
    const manifest = JSON.parse(readFileSync(new URL("../openclaw.plugin.json", import.meta.url), "utf8"));
    assert.deepEqual(manifest.configSchema.properties.recall.properties.lexicalArm.properties.mode.enum, ["off", "shadow", "on"]);
    assert.equal(manifestConfigDefaults()?.recall?.lexicalArm, undefined);
  });

  it("the module ships in DEPLOY_FILES", () => {
    assert.ok(DEPLOY_FILES.includes("lib/recall-lexical-arm.js"));
  });
});

describe("buildLexicalFtsIndex (operators only)", () => {
  it("builds the language-neutral index on text once; an existing one is kept unless replace", async () => {
    const created = [];
    let indices = [];
    const table = {
      async listIndices() { return indices; },
      async createIndex(column, opts) { created.push({ column, opts }); indices = [FTS_INDEX]; },
    };
    const Index = { fts: (o) => ({ fts: o }) };
    const first = await buildLexicalFtsIndex(table, { Index });
    assert.equal(first.built, true);
    assert.equal(created[0].column, "text");
    assert.deepEqual(created[0].opts.config.fts, { ...LEXICAL_FTS_INDEX_OPTIONS });
    assert.equal((await buildLexicalFtsIndex(table, { Index })).built, false);
    assert.equal((await buildLexicalFtsIndex(table, { Index, replace: true })).built, true);
    assert.equal(created.length, 2);
  });

  it("the recall path never calls createIndex", () => {
    const pipeline = readFileSync(new URL("../lib/recall-pipeline.js", import.meta.url), "utf8");
    assert.doesNotMatch(pipeline, /buildLexicalFtsIndex|createIndex\(/);
  });
});
