#!/usr/bin/env node
/** Read-only, explicit operator benchmark; never writes cards or production recall state. */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import * as lancedb from "@lancedb/lancedb";
import { hostAgentId } from "../lib/featureModels.js";
import { resolveInside, safeAgentId } from "../lib/sql-safety.js";
import { configuredWriterRoot, openclawStateDir, readHostConfigFile } from "../lib/store-location.js";
import { openExistingMemories } from "../lib/providers/dimension-guard.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { CohereRerankerProvider } from "../lib/providers/reranker-cohere.js";
import { createJevRecallFilter } from "../lib/jev-recall-filter.js";
import { resolveJevApiKey } from "../lib/jev-chunk-decider.js";
import { compareRecallSnapshot } from "../lib/recall-comparison.js";
import { withTrueDistances } from "../lib/score.js";
import { createDecisionClient } from "../lib/decision/client.js";
import { checkDecisionUrl, decisionHostHash } from "../lib/decision/url-policy.js";
import { parseScriptArgs, positiveInteger } from "./lib/cli-args.mjs";
import { describeAgents } from "./lib/installer-config.mjs";

const { values: args } = parseScriptArgs(process.argv.slice(2), Object.fromEntries([
  "state-dir", "config", "queries", "output", "decision-base-url", "decision-key-env", "decision-model", "decision-timeout-ms", "decision-min-confidence",
].map((name) => [name, { type: "string" }])));
function filePath(value) { const absolute = resolve(value); return resolveInside(dirname(absolute), basename(absolute)); }
const stateDir = resolve(args["state-dir"] ?? openclawStateDir());
const configPath = args.config;
const config = readHostConfigFile(stateDir, configPath ? filePath(configPath) : undefined, { agents: true });
if (!config) throw new Error(`No openclaw.json found for ${stateDir}`);
const queryPath = args.queries;
const outputPath = args.output;
if (!queryPath || !outputPath) throw new Error("Usage: compare-recall.mjs --queries <private.json> --output <private.json> [--state-dir <dir>] [--decision-base-url <url> --decision-key-env BENCH_<NAME> [--decision-model <id>] [--decision-timeout-ms <n>] [--decision-min-confidence <0.5..1>]]");
const queries = JSON.parse(readFileSync(filePath(queryPath), "utf8"));
if (!Array.isArray(queries) || queries.length !== 30) throw new Error("Exactly 30 benchmark questions required (10 per agent)");
const cfg = config.plugins?.entries?.["memory-lancedb-namespaced"]?.config ?? {};
const writerRoot = configuredWriterRoot(cfg, stateDir);
const workspaces = new Map(describeAgents({ stateDir, host: config }).map(({ id, workspace }) => [id, workspace]));
const embeddings = new OpenAIEmbeddingProvider({ ...cfg.embedding, embeddingCacheEnabled: false, apiKey: process.env[cfg.embedding?.apiKeyEnv || "OPENAI_API_KEY"] });
const provider = new CohereRerankerProvider({ ...cfg.reranker, apiKey: process.env[cfg.reranker?.apiKeyEnv || "COHERE_API_KEY"] });
const quietLogger = { warn() {} };
const jevFilter = createJevRecallFilter({ apiKey: resolveJevApiKey(cfg.captureChunkingJev, process.env), logger: quietLogger });
// 7.26.1 measuring hook: the decision recall filter (mode on) with an injected client. Only a BENCH_* key
// from the environment, never a gateway key; the address passes the same URL rules as the gateway.
const decisionBaseUrl = args["decision-base-url"];
let decisionClient = null;
const decisionFilterConfig = {};
if (decisionBaseUrl) {
  const keyEnv = args["decision-key-env"] ?? "";
  if (!/^BENCH_[A-Z0-9_]+$/.test(keyEnv)) throw new Error("--decision-key-env must name a BENCH_* variable");
  const checked = checkDecisionUrl(decisionBaseUrl);
  if (!checked.ok) throw new Error(`--decision-base-url refused: ${checked.reason}`);
  decisionClient = createDecisionClient({
    cfg: { decisionModel: { provider: "custom", custom: { baseUrl: decisionBaseUrl, model: args["decision-model"] ?? "jev-latest", apiKeyEnv: keyEnv, timeoutMs: positiveInteger(args["decision-timeout-ms"], "--decision-timeout-ms") ?? 1500, acknowledgeDataEgress: true, acknowledgedHostHash: decisionHostHash(checked.host) } } },
    env: { [keyEnv]: process.env[keyEnv] },
  });
  if (args["decision-min-confidence"]) {
    const minConfidence = Number(args["decision-min-confidence"]);
    if (!(minConfidence >= 0.5 && minConfidence <= 1)) throw new Error("--decision-min-confidence needs a number from 0.5 to 1");
    decisionFilterConfig.minConfidence = minConfidence;
  }
  decisionFilterConfig.reserveMs = 0;
} else if (!jevFilter) throw new Error("Jev key required to compare both strategies");
const originalFetch = globalThis.fetch;
const metered = {
  id: provider.id, lastUsage: null,
  async rerank(query, docs, topN) { this.lastUsage = null; return provider.rerank(query, docs, topN); },
};
globalThis.fetch = async (url, init) => {
  const response = await originalFetch(url, init);
  if (String(url) === "https://api.cohere.com/v2/rerank" && response.ok) {
    const body = await response.clone().json();
    metered.lastUsage = { searchUnits: body?.meta?.billed_units?.search_units ?? null };
  }
  return response;
};
const report = { observedAt: new Date().toISOString(), models: { embedding: embeddings.model, reranker: provider.model, jev: "jev-latest" },
  limits: { maxPromptMemories: 15, softBudgetMs: cfg.recall?.softBudgetMs ?? 12000, rerankerTimeoutMs: cfg.reranker?.timeoutMs ?? 2500 },
  methodology: "One frozen ANN top-100 snapshot per query; production namespace merge and budget (one private namespace), real recall pipeline and ACL; canonical-file/graph boosters excluded; anchor coverage is a lower bound, not exhaustive relevance labeling. Query embedding cost shared. No clinical validation of historical memory contents.",
  monetaryCost: null, costNote: "Measured provider usage; monetary totals require account-specific tariffs, never guessed.", cases: [] };
const stringify = (value) => JSON.stringify(value, (_key, item) => typeof item === "bigint" ? Number(item) : item, 2);
try {
  const counts = new Map();
  const agentOf = (row) => hostAgentId(safeAgentId(row.agentId));
  for (const row of queries) counts.set(agentOf(row), (counts.get(agentOf(row)) || 0) + 1);
  if (counts.size !== 3 || [...counts.values()].some((n) => n !== 10)) throw new Error("Expected 10 questions for each of three agents");
  for (const [index, item] of queries.entries()) {
    const agent = agentOf(item);
    const workspace = workspaces.get(agent) ?? resolveInside(stateDir, agent === "main" ? "workspace" : `workspace-${agent}`);
    const start = performance.now();
    const vector = await embeddings.embedQuery(item.query, { agentId: agent });
    const embeddingMs = performance.now() - start;
    const { db, table } = await openExistingMemories(resolveInside(writerRoot, agent), lancedb);
    try {
      const fields = (await table.schema()).fields.map((f) => f.name).filter((name) => name !== "vector");
      const nativeTiming = {};
      let snapshot;
      for (const k of [40, 50, 100]) {
        const before = performance.now();
        const found = await withTrueDistances(table.vectorSearch(vector), k).select([...fields, "_distance"]).limit(k).toArray();
        nativeTiming[k] = performance.now() - before;
        if (k === 100) snapshot = found;
      }
      const variants = await compareRecallSnapshot({ query: item.query, rows: snapshot, vector, agentId: agent,
        workspaceId: `workspace-dir:v1:${resolve(workspace)}`, reranker: metered, jevFilter, decisionClient, decisionFilterConfig,
        expectedIds: item.expectedIds ?? [], rerankerTimeoutMs: report.limits.rerankerTimeoutMs, softBudgetMs: report.limits.softBudgetMs, rotation: index % 4 });
      for (const variant of variants) variant.totalMs = embeddingMs + nativeTiming[variant.candidateTopK] + variant.elapsedMs;
      report.cases.push({ id: item.id, agentId: agent, type: item.type, expectedIds: item.expectedIds, embeddingMs, nativeTiming, variants });
      writeFileSync(filePath(outputPath), stringify(report), { mode: 0o600 });
      console.log(JSON.stringify({ completed: report.cases.length, agentId: agent, results: variants.map((v) => ({ variant: v.variant, hits: v.expectedHits, ms: Math.round(v.totalMs), error: v.providerError, filter: v.filter?.fallback || v.filter?.removed })) }));
    } finally { table.close(); db.close(); }
  }
} finally {
  globalThis.fetch = originalFetch;
  await provider.shutdown();
  await embeddings.shutdown();
}
