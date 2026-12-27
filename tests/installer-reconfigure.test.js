/**
 * What the installer dialog does to an existing plugin entry: only the answers
 * change, and the plugin starts with the result.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createEngine } from "../engine/create-engine.js";
import { validatePluginConfig } from "../lib/setup/config-contract.js";
import { normalizeEmbeddingConfig, normalizeRerankerConfig } from "../lib/providers/config-normalize.js";
import { embeddingFingerprintFromNormalizedConfig } from "../lib/reembedding/runtime-config.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { KEEP_CREDENTIAL, comparePluginEntries, reconfigurePluginEntry } from "../scripts/lib/installer-config.mjs";
import { config, flatEmbedder, freshBaseDbPath, twoWorkspaceHost } from "./helpers/shared-workspace-engine.js";
import { prepareEngineSharedBase } from "./helpers/win32-shared-owner.js";
import { makeTempDir } from "./helpers/temp-dir.js";
import { PROFILE } from "./helpers/local-inference-fake.js";

const gemma2 = { provider: "local-transformers", local: {
  model: "google/embeddinggemma-2", revision: "daa72c51243991dfcaf9f9137d2c573d8f7790c0", dimensions: 768,
  queryPrefix: "task: search result | query: ", passagePrefix: "title: none | text: ", cacheDir: "${OPENCLAW_HOME}/models/plur1bus",
} };
const openai = (apiKey = KEEP_CREDENTIAL) => ({ provider: "openai", apiKey, model: "text-embedding-3-large", dimensions: 3072 });
const bge = { provider: "local-transformers", enabled: true, local: { model: "woxpas-ai/bge-reranker-v2-m3-onnx", cacheDir: "/models" }, candidates: 20 };

/** The entry a new installation would get. Every value that is no answer must not reach an existing one. */
const selected = (answers = {}) => ({ enabled: true, config: {
  embedding: gemma2, baseDbPath: "/fresh/store", autoCapture: true, captureMaxChars: 15000, reranker: bge,
  merging: { enabled: false }, schicht15: { enabled: false },
  obsidianBridge: { enabled: true, dryRun: true, workspaces: [{ workspaceId: "main", agentId: "main", path: "/new" }] },
  ...answers,
} });
const keepAll = ["embedding", "reranker", "obsidianBridge"];
const reconfigured = (existing, answers, keep = []) => reconfigurePluginEntry({
  existing: { enabled: true, config: existing }, selected: selected(answers), keep, storeRoot: "/found/store",
}).config;

const engines = [];
after(async () => { for (const engine of engines) await engine.close({ budgetMs: 5_000 }); });

/** Start the real engine with this embedding, as the gateway would. */
function startsWith(entryConfig) {
  validatePluginConfig(entryConfig);
  const { host } = twoWorkspaceHost(makeTempDir("reconfigure-state-"));
  const { embedding, modelPreparation, reembedding, localInference } = entryConfig;
  const cacheDir = makeTempDir("reconfigure-models-");
  const baseDbPath = freshBaseDbPath("reconfigure-");
  if (reembedding) {
    const { activeGeneration: generation, fingerprintId, dimensions } = reembedding;
    mkdirSync(join(baseDbPath, "generations", generation), { recursive: true });
    writeFileSync(join(baseDbPath, "generations", generation, "generation.json"), JSON.stringify({ schemaVersion: 1, generation, fingerprintId, dimensions, tables: {} }));
  }
  const engine = prepareEngineSharedBase(createEngine(host, {
    ...config(baseDbPath),
    embedding: embedding.local ? { ...embedding, local: { ...embedding.local, cacheDir } } : embedding,
    ...(modelPreparation ? { modelPreparation } : {}), ...(reembedding ? { reembedding } : {}), ...(localInference ? { localInference } : {}),
  }, { internals: { embeddings: flatEmbedder() } }));
  engines.push(engine);
}

describe("reconfiguring an existing plugin entry", () => {
  it("changes nothing when every answer is to keep the setting", () => {
    const existing = {
      embedding: { ...openai("secret"), requestTimeoutMs: 9000 }, baseDbPath: "~/store", captureMaxChars: 99, security: { allowedUserIds: ["1"] },
      neo: { statePath: "/neo" }, merging: { enabled: false, threshold: 0.8 }, fromTheFuture: { a: 1 },
    };
    const entry = { enabled: false, hooks: { timeouts: { agent_end: 5 } }, somethingElse: 1, config: existing };
    const result = reconfigurePluginEntry({ existing: entry, selected: selected(), keep: keepAll, storeRoot: "/found/store" });
    assert.deepEqual(result, entry);
    assert.deepEqual(comparePluginEntries(entry, result).changed, []);
  });

  it("keeps what the dialog does not ask for", () => {
    const existing = {
      embedding: openai("secret"), security: { allowedUserIds: ["1"] }, neo: { statePath: "/neo" }, captureMaxChars: 99,
      merging: { threshold: 0.8 }, schicht15: { enabled: true, maxPromotionsPerRun: 8 }, reminders: { delivery: "prompt" }, namespaces: { activeWriteNamespace: "team" },
      reranker: { provider: "cohere", apiKeyRef: "plur1bus/cohere", model: "rerank-v5.0-fast", timeoutMs: 700, maxDocChars: 900 },
      obsidianBridge: { enabled: true, watch: true, dryRun: false, vaultPath: "/old", includeGlobs: ["a/**"],
        workspaces: [{ agentId: "main", dir: "/old", ignoreGlobs: ["b/**"] }] },
    };
    const result = reconfigured(existing, {});
    for (const key of ["security", "neo", "captureMaxChars", "schicht15", "reminders", "namespaces"]) assert.deepEqual(result[key], existing[key], key);
    assert.equal(result.autoCapture, undefined);
    assert.equal(result.baseDbPath, "/found/store");
    assert.deepEqual(result.merging, { threshold: 0.8, enabled: false });
    assert.deepEqual(result.reranker, { timeoutMs: 700, maxDocChars: 900, provider: "local-transformers", enabled: true, local: { model: bge.local.model, cacheDir: "/models" } });
    assert.deepEqual(result.obsidianBridge, { enabled: true, watch: true, dryRun: false, includeGlobs: ["a/**"],
      workspaces: [{ agentId: "main", ignoreGlobs: ["b/**"], path: "/new" }] });
    startsWith(result);
  });

  describe("N65-B-3 the rules of a vault stay with the agent, however its entry spells it", () => {
    const answer = { obsidianBridge: { enabled: true, workspaces: [{ workspaceId: "eva", agentId: "eva", path: "/new" }] } };
    const bridge = (workspaces) => reconfigured({ embedding: gemma2, obsidianBridge: { enabled: true, workspaces } }, answer, ["embedding", "reranker"]).obsidianBridge.workspaces;
    const rules = { ignoreGlobs: ["private/**"], requireUserApproval: true };

    for (const [name, own] of [
      ["agentId", { workspaceId: "eva", agentId: "Eva" }], ["agent_id", { workspace_id: "eva", agent_id: "Eva" }],
      ["agent", { id: "desk", agent: "eva " }], ["only a workspace id", { workspaceId: "eva" }],
    ]) {
      it(name, () => {
        const other = { agentId: "bernd", path: "/bernd", ignoreGlobs: ["b/**"] };
        assert.deepEqual(bridge([other, { ...own, ...rules, workspaceDir: "/old" }]), [{ ...own, ...rules, path: "/new" }, other]);
      });
    }

    it("the entry of another agent lends no rules, whatever its id, and stays as it is", () => {
      for (const others of [[{ workspaceId: "eva", agentId: "bernd", path: "/bernd", ...rules }], [null, { path: "/nobody", ...rules }]]) {
        assert.deepEqual(bridge(others), [...answer.obsidianBridge.workspaces, ...others]);
      }
    });

    it("two vaults of one agent keep their own rules, and only one moves", () => {
      const first = { workspaceId: "home", agentId: "Eva", path: "/old", ...rules };
      const second = { workspaceId: "work", agent: "eva", path: "/work", includeGlobs: ["w/**"] };
      assert.deepEqual(bridge([first, second]), [{ ...first, path: "/new" }, second]);
      assert.deepEqual(bridge([first, { ...second, path: "/new" }]), [first, { ...second, path: "/new" }]);
    });

    it("two entries for the same vault move together", () => {
      const entries = [{ workspaceId: "eva", agentId: "Eva", path: "/old", ...rules }, { workspaceId: "eva", agentId: "eva", dir: "/old", label: "x" }];
      assert.deepEqual(bridge(entries), [{ ...entries[0], path: "/new" }, { workspaceId: "eva", agentId: "eva", label: "x", path: "/new" }]);
    });
  });

  it("turns the reranker and the bridge off without losing their settings", () => {
    const existing = { embedding: gemma2, reranker: { provider: "voyage", apiKey: "secret", model: "m" }, obsidianBridge: { enabled: true, workspaces: [{ id: "x", path: "/old" }] } };
    const result = reconfigured(existing, { reranker: { provider: "disabled", enabled: false }, obsidianBridge: { enabled: false, workspaces: [] } }, ["embedding"]);
    assert.deepEqual(result.reranker, { ...existing.reranker, enabled: false });
    assert.equal(normalizeRerankerConfig(result.reranker).provider, "disabled");
    assert.deepEqual(result.obsidianBridge, { ...existing.obsidianBridge, enabled: false });
  });

  it("a Cohere key typed in replaces the reference, an unchanged answer keeps it", () => {
    const apiKeyRef = "plur1bus/cohere";
    const cohere = (apiKey) => ({ reranker: { provider: "cohere", enabled: true, apiKey, model: "rerank-v3.5", candidates: 20 } });
    const existing = { embedding: gemma2, reranker: { provider: "cohere", apiKeyRef, model: "old", candidates: 7 } };
    assert.deepEqual(reconfigured(existing, cohere(KEEP_CREDENTIAL), ["embedding"]).reranker, { provider: "cohere", enabled: true, apiKeyRef, model: "rerank-v3.5", candidates: 7 });
    assert.deepEqual(reconfigured(existing, cohere("typed"), ["embedding"]).reranker, { provider: "cohere", enabled: true, apiKey: "typed", model: "rerank-v3.5", candidates: 7 });
  });

  it("choosing the same embedding again leaves its block alone", () => {
    const apiKey = { source: "env", provider: "default", id: "OPENAI_API_KEY" };
    const block = { apiKey, model: "text-embedding-3-large", encodingFormat: "float", fallback: { baseUrl: "https://second.example/v1" } };
    const result = reconfigured({ embedding: block }, { embedding: openai() });
    assert.deepEqual(result.embedding, block);
    assert.deepEqual(reconfigured({ embedding: block }, { embedding: openai("typed") }).embedding, { ...block, apiKey: "typed" });
    const local = { provider: "local-transformers", local: { model: gemma2.local.model, dimensions: 768, maxBatchSize: 4 } };
    assert.deepEqual(reconfigured({ embedding: local }, { embedding: gemma2 }).embedding, local);
    startsWith(reconfigured({ embedding: local }, { embedding: gemma2 }));
  });

  it("another embedding takes everything that described the old vectors with it", () => {
    const jina = { provider: "local-transformers", requestTimeoutMs: 9000, cleanText: {}, local: {
      model: "jinaai/jina-embeddings-v3", revision: "68ed94909d564380f954be27ae2e133214c1adc9", dimensions: 1024, queryPrefix: "", passagePrefix: "", maxTokens: 512, maxBatchSize: 4, cacheDir: "/models",
    } };
    const fromJina = { embedding: jina, modelPreparation: { profile: "jina-v3-multilingual-1024", acceptNonCommercialLicense: true }, localInference: { uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE] } };
    const toGemma = reconfigured(fromJina, { embedding: gemma2 });
    assert.deepEqual(toGemma.embedding, { requestTimeoutMs: 9000, cleanText: {}, provider: "local-transformers", local: { ...gemma2.local, cacheDir: "/models", maxBatchSize: 4 } });
    assert.equal(toGemma.modelPreparation, undefined);
    assert.deepEqual(toGemma.localInference, fromJina.localInference);
    startsWith(toGemma);

    const toOpenai = reconfigured(fromJina, { embedding: openai("typed") });
    assert.deepEqual(toOpenai.embedding, { requestTimeoutMs: 9000, cleanText: {}, ...openai("typed") });
    startsWith(toOpenai);

    const remote = { provider: "openai-compatible", apiKeyEnv: "SOME_KEY", baseUrl: "https://one.example/v1", model: "a/b", dimensions: 1024, revision: "r1", normalization: "l2",
      dtype: "float32", prefixScheme: "s", instruction: "i", encodingFormat: "float", fallback: { model: "a/b" } };
    const toLocal = reconfigured({ embedding: remote }, { embedding: gemma2 });
    assert.deepEqual(toLocal.embedding, gemma2);
    startsWith(toLocal);
    const sameServer = reconfigured({ embedding: remote }, { embedding: { provider: "openai-compatible", apiKey: KEEP_CREDENTIAL, baseUrl: "https://one.example/v1/", model: "c/d", dimensions: 1024 } });
    assert.deepEqual(sameServer.embedding, { apiKeyEnv: "SOME_KEY", encodingFormat: "float", provider: "openai-compatible", baseUrl: "https://one.example/v1/", model: "c/d", dimensions: 1024 });

    const instance = { embedding: { provider: "local-inference", instance: { profile: PROFILE.id } }, localInference: fromJina.localInference };
    const fromInstance = reconfigured(instance, { embedding: gemma2 });
    assert.deepEqual(fromInstance.embedding, gemma2);
    startsWith(fromInstance);
  });

  it("stores with a route of their own keep it, and the licence their local model needs", () => {
    const routes = [{ agentId: "eva", identity: { provider: "local-transformers" }, provider: { provider: "local-transformers", local: { model: "jinaai/jina-embeddings-v3" } } }];
    const modelPreparation = { profile: "jina-v3-multilingual-1024", acceptNonCommercialLicense: true };
    const result = reconfigured({ embedding: { ...openai("secret"), routes, rrfK: 30 }, modelPreparation }, { embedding: gemma2 });
    assert.deepEqual(result.embedding, { routes, rrfK: 30, ...gemma2 });
    assert.deepEqual(result.modelPreparation, modelPreparation);
  });

  it("an active generation of the inference instance starts after the other answers changed", () => {
    const localInference = { uses: { embeddingTarget: "gpu" }, embeddingProfiles: [PROFILE] };
    const embedding = { provider: "local-inference", instance: { profile: PROFILE.id } };
    const fingerprintId = embeddingFingerprintId(embeddingFingerprintFromNormalizedConfig(normalizeEmbeddingConfig(embedding, { localInference })));
    const existing = { embedding, localInference, reembedding: { activeGeneration: "g1", fingerprintId, dimensions: PROFILE.dimensions } };
    const result = reconfigured(existing, {}, ["embedding"]);
    for (const key of Object.keys(existing)) assert.deepEqual(result[key], existing[key], key);
    startsWith(result);
  });

  it("refuses an answer the plugin would not start with", () => {
    assert.throws(() => reconfigured({ embedding: openai("secret") }, { embedding: { ...openai(), model: "text-embedding-3-small", dimensions: 9999 } }), /dimensions/);
  });

  it("names what changes and what stays, never a value", () => {
    const before = { enabled: true, config: { embedding: openai("old-secret"), security: { allowedUserIds: ["1"] }, gc: { enabled: true } } };
    const after = { enabled: true, hooks: { allowConversationAccess: true }, config: { embedding: openai("new-secret"), security: { allowedUserIds: ["1"] }, baseDbPath: "/x" } };
    const result = comparePluginEntries(before, after);
    assert.deepEqual(result, { changed: ["baseDbPath", "embedding.apiKey", "gc", "hooks"], kept: ["enabled", "security"] });
    assert.deepEqual(comparePluginEntries(null, before).kept, []);
  });
});
