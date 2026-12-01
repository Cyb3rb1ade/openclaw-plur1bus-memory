import assert from "node:assert/strict";
import { test } from "node:test";
import { runMergedNamespaceRecall } from "../engine/recall/namespace-recall.js";
import { autoRecallParams } from "../engine/recall/recall-params.js";
import { groupQuoteMarks } from "../lib/group-safety.js";
import { normalizeRerankerConfig } from "../lib/providers/config-normalize.js";
import { identityId } from "../lib/providers/embedding-identity.js";
import { CohereRerankerProvider } from "../lib/providers/reranker-cohere.js";
import { rerankerDocumentText, runRecallPipeline } from "../lib/recall-pipeline.js";
import { formatRelevantMemoriesContext } from "../lib/relevant-memory-context.js";
import { manifestConfigDefaults, validatePluginConfig } from "../lib/setup/config-contract.js";
import { applyFeatureProfile, recommendedProfile, safeProfile } from "../lib/setup/feature-profiles.js";
import { makeEmbeddings, makeRow, mockTable } from "./helpers/golden-recall-harness.js";

const HEADER = "Ada in „Build team“: ";
const BODY = "Die Staging-Umgebung zieht am Montag um.";
const GROUP = { origin: "group", speakerName: "Ada", groupTitle: "Build team", speakerId: "42" };
const DM = makeRow({ id: "dm", text: HEADER + "Der Dienst ist erreichbar.", agentId: "test", distance: 0.1 });
const BASE = {
  query: "Was ist zum Staging bekannt?",
  embeddings: makeEmbeddings(),
  agentId: "test",
  canonicalEnabled: false,
  associativeEnabled: false,
  dedupEnabled: false,
  rerankerFallbackOnError: false,
};

function groupRow(extra = {}) {
  return { ...makeRow({ id: "group", text: HEADER + BODY, agentId: "test" }), ...GROUP, ...extra };
}

function recordingReranker(calls) {
  return {
    async rerank(_query, docs) {
      calls.push(docs);
      return docs.map((_, index) => ({ index, relevance_score: 1 - index / docs.length }));
    },
  };
}

test("the pipeline strips the generated header from the summary and retains it in the prompt block", async () => {
  const row = groupRow({ summary: HEADER + "Staging zieht um." });
  const calls = [];
  const result = await runRecallPipeline({
    ...BASE, dbTable: mockTable([row, DM]), reranker: recordingReranker(calls),
  });
  assert.deepEqual(calls, [["Staging zieht um.", DM.text]]);
  const { entry, source } = result.memories[0];
  assert.equal(entry.text, row.text);
  assert.equal(entry.summary, row.summary);
  const block = formatRelevantMemoriesContext([{
    ...entry, source, display: entry.summary, fullText: entry.text, ...groupQuoteMarks(entry, new Set(["owner"])),
  }]);
  assert.ok(block.includes(row.summary));
  assert.match(block, /said-by="participant"/);
});

test("the pipeline preserves summaries and text that lack a metadata-derived header", async () => {
  const unattributed = {
    ...makeRow({ id: "old-group", text: HEADER + "Ein Zitat.", origin: "group", agentId: "test", distance: 0.2 }),
    embeddingTextMode: "raw-group",
  };
  const mismatched = groupRow({ id: "mismatched", text: "Bob in „Build team“: Ein Beispiel.", _distance: 0.3 });
  const summarized = groupRow({ summary: "Plan für den Umzug." });
  const calls = [];
  await runRecallPipeline({
    ...BASE, dbTable: mockTable([summarized, DM, unattributed, mismatched]), reranker: recordingReranker(calls),
  });
  assert.deepEqual(calls, [[summarized.summary, DM.text, unattributed.text, mismatched.text]]);
});

test("header-only reranker documents retain their original text", async () => {
  assert.equal(rerankerDocumentText(groupRow(), HEADER), HEADER);
  for (const summary of [HEADER, ""]) {
    const row = groupRow({ text: HEADER, summary });
    const calls = [];
    await runRecallPipeline({
      ...BASE, dbTable: mockTable([row, { ...DM, summary: DM.text }]), reranker: recordingReranker(calls), summaryMaxWords: 2,
    });
    assert.deepEqual(calls, [[HEADER, DM.text]]);
  }
});

test("the summary word limit applies after stripping the text header", async () => {
  const calls = [];
  await runRecallPipeline({
    ...BASE, dbTable: mockTable([groupRow(), DM]), reranker: recordingReranker(calls), summaryMaxWords: 2,
  });
  assert.equal(calls[0][0], "Die Staging-Umgebung…");
});

test("keep reaches the automatic recall pipeline and preserves the previous document text", async () => {
  const calls = [];
  const row = groupRow({ summary: HEADER + BODY });
  const params = autoRecallParams({
    ...BASE,
    host: { logger: {} },
    maxPromptMemories: 2,
    resolveRuntimeRecallBudget: () => 2,
    reranker: recordingReranker(calls),
    rerankerCfg: normalizeRerankerConfig({ provider: "local-transformers", groupHeader: "keep" }),
  }, { query: BASE.query, agentId: BASE.agentId });
  await runRecallPipeline({ ...params, dbTable: mockTable([row, DM]) });
  assert.deepEqual(calls, [[row.summary, DM.text]]);
});

test("the cross-identity reranker applies the same switch to full texts", async () => {
  const row = groupRow({ summary: HEADER + "Staging zieht um." });
  const identities = ["first", "second"].map(model => ({
    provider: "test", model, dimension: 2, normalization: "l2", dtype: "float32",
  }));
  const identityProviders = new Map(identities.map(identity => [identityId(identity), makeEmbeddings({ dim: 2 })]));
  const rows = [row, DM];
  const readDbs = identities.map((identity, index) => ({
    namespace: `n${index}`, sourceKind: "private", db: { identity, table: mockTable([rows[index]]) },
  }));
  for (const [mode, text, expected] of [["strip", row.text, BODY], ["keep", row.text, row.text], ["strip", HEADER, HEADER]]) {
    row.text = text;
    const calls = [];
    const result = await runMergedNamespaceRecall(readDbs, {
      ...BASE, identityProviders, reranker: recordingReranker(calls), rerankerGroupHeader: mode,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(calls[0].sort(), [expected, DM.text].sort());
    assert.equal(result.memories.find(item => item.entry.id === row.id)?.entry.text, row.text);
  }
});

test("Cohere uses maxDocChars on the document body", async (t) => {
  const body = "x".repeat(150);
  const row = groupRow({ text: HEADER + body, summary: HEADER + body });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const { documents } = JSON.parse(init.body);
    calls.push(documents);
    return new Response(JSON.stringify({ results: documents.map((_, index) => ({ index, relevance_score: 1 })) }));
  });
  await runRecallPipeline({
    ...BASE, dbTable: mockTable([row, DM]),
    reranker: new CohereRerankerProvider({ credentialResolver: async () => "test-key", maxDocChars: 100 }),
  });
  assert.deepEqual(calls, [["x".repeat(100), DM.text]]);
});

test("groupHeader is validated and stays out of setup defaults", () => {
  for (const provider of ["cohere", "local-transformers"]) {
    assert.equal(normalizeRerankerConfig({ provider }).groupHeader, "strip");
    assert.equal(normalizeRerankerConfig({ provider, groupHeader: "keep" }).groupHeader, "keep");
  }
  for (const groupHeader of ["strip", "keep"]) {
    assert.equal(validatePluginConfig({ reranker: { groupHeader } }).reranker.groupHeader, groupHeader);
  }
  assert.throws(() => validatePluginConfig({ reranker: { groupHeader: "other" } }), /reranker\.groupHeader/);
  assert.equal(Object.hasOwn(manifestConfigDefaults().reranker, "groupHeader"), false);
  for (const profile of [recommendedProfile(), safeProfile()]) {
    const { reranker } = applyFeatureProfile({}, profile).plugins.entries["memory-lancedb-namespaced"].config;
    assert.equal(Object.hasOwn(reranker, "groupHeader"), false);
  }
});
