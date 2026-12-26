import { orderedEmbeddingVectors } from "./embedding-openai.js";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  DEFAULT_LOCAL_E5_DIMENSIONS,
  DEFAULT_LOCAL_E5_MODEL,
  DEFAULT_LOCAL_EMBEDDINGGEMMA2_DIMENSIONS,
  DEFAULT_LOCAL_EMBEDDINGGEMMA2_MODEL,
  EMBEDDING_DIMENSIONS,
  LOCAL_EMBEDDINGGEMMA2_MATRYOSHKA_DIMENSIONS,
  defaultDimensionForOpenAiModel,
  embeddingDimensionsForModel,
  supportsOpenAiCustomDimensions,
} from "./dimensions.js";
import { resolveEnvVars } from "./env.js";
import { fetchWithTimeout } from "../fetch-with-timeout.js";
import { LocalTransformersEmbeddingProvider } from "./embedding-local-transformers.js";
import { ReloadSafeIpcScopedEmbeddingProvider } from "./scoped-embedding-ipc.js";
import { createProviderHttpError } from "../provider-error.js";
import { sliceUtf16Safe, toWellFormedText } from "../text-utils.js";

export const OPENCLAW_MEMORY_EMBEDDING_PROVIDER_IDS = [
  "plur1bus-embeddinggemma-2",
  "plur1bus-openai",
  "plur1bus-openai-compatible",
  "plur1bus-e5-small",
];

const OPENAI_BASE_URL = "https://api.openai.com/v1";
const OPENAI_DEFAULT_MODEL = "text-embedding-3-large";
const DEFAULT_INLINE_QUERY_TIMEOUT_MS = 60_000;
const DEFAULT_INLINE_BATCH_TIMEOUT_MS = 120_000;
const MAX_EMBED_CHARS = 10_000; // Hard cap per text to avoid cost explosion

function sanitizeHeaderValue(value) {
  return String(value).replace(/[\r\n\t\x00-\x08\x0b\x0c\x0e-\x1f]/g, "").trim();
}

function maybeString(value) {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function resolveSecretInputString(value, label) {
  if (typeof value === "string") return resolveEnvVars(value, { groups: ["openai"], label });
  if (value && typeof value === "object") {
    throw new Error(
      `memory-lancedb-namespaced: ${label} is an unresolved SecretInput reference. ` +
      "Resolve it through OpenClaw memorySearch.remote before creating the provider."
    );
  }
  return undefined;
}

function resolveHeaders(headers = {}) {
  const out = {};
  for (const [key, value] of Object.entries(headers || {})) {
    const resolved = resolveSecretInputString(value, `remote.headers.${key}`);
    if (resolved) out[key] = sanitizeHeaderValue(resolved);
  }
  return out;
}

function resolveOpenClawHome() {
  return process.env.OPENCLAW_HOME || join(homedir(), ".openclaw");
}

function resolveLocalCacheDir(options, pluginConfig) {
  return (
    maybeString(options.local?.modelCacheDir) ||
    maybeString(pluginConfig.embedding?.local?.cacheDir) ||
    join(resolveOpenClawHome(), "models", "plur1bus")
  );
}

function resolveModel(options, fallbackModel) {
  return maybeString(options.model) || fallbackModel;
}

function requestedDimension(options) {
  const requested = Number(options.dimensions || options.outputDimensionality || 0);
  return requested > 0 ? requested : undefined;
}

function resolveDimension(options, model, fallbackDim) {
  const requested = requestedDimension(options);
  if (requested) return requested;
  return embeddingDimensionsForModel(model) || fallbackDim || defaultDimensionForOpenAiModel(model);
}

function normalizeBaseUrl(baseUrl) {
  return baseUrl ? baseUrl.replace(/\/+$/, "") : "";
}

function extractTextEmbeddingInputs(inputs) {
  return inputs.map((input, index) => {
    if (typeof input === "string") return input;
    if (!input || typeof input !== "object") {
      throw new Error(`EmbeddingInput at index ${index} is neither text nor a structured input`);
    }
    if (Array.isArray(input.parts) && input.parts.some((part) => part?.type !== "text")) {
      throw new Error(
        "memory-lancedb-namespaced: structured non-text EmbeddingInput parts are not supported by PLUR1BUS adapters"
      );
    }
    if (Array.isArray(input.parts) && input.parts.length > 0) {
      return input.parts.map((part) => part.text || "").join("\n");
    }
    return String(input.text || "");
  });
}

function vectorFromOpenAiResponse(data, expectedCount, expectedDim) {
  return orderedEmbeddingVectors(data, expectedCount).map(vector => {
    if (expectedDim && vector.length !== expectedDim) {
      throw new Error(
        `memory-lancedb-namespaced: embedding dimension mismatch: expected ${expectedDim}, got ${vector.length}`
      );
    }
    return vector;
  });
}

function createRemoteProvider({ id, model, dim, requestedDim, baseUrl, apiKey, headers }) {
  // An explicit width of the host goes out for every shortenable model.
  // ada-002 is fixed and rejects the field.
  const requestDimensions = supportsOpenAiCustomDimensions(model) ? dim || undefined
    : /(?:^|\/)text-embedding-ada-002$/.test(model) ? undefined : requestedDim;
  async function embedBatch(texts) {
    if (!apiKey) {
      throw new Error(
        `memory-lancedb-namespaced: ${id} API key is not configured. ` +
        "Set agents.defaults.memorySearch.remote.apiKey or the PLUR1BUS embedding.apiKey."
      );
    }
    if (!baseUrl) {
      throw new Error(
        `memory-lancedb-namespaced: ${id} base URL is not configured. ` +
        "Set agents.defaults.memorySearch.remote.baseUrl or the PLUR1BUS embedding.baseUrl."
      );
    }
    const cappedTexts = texts.map((t) =>
      typeof t === "string" && t.length > MAX_EMBED_CHARS ? sliceUtf16Safe(t, 0, MAX_EMBED_CHARS) : t
    );
    const body = {
      model,
      input: toWellFormedText(cappedTexts),
      encoding_format: "float",
      ...(requestDimensions ? { dimensions: requestDimensions } : {}),
    };
    return fetchWithTimeout(`${normalizeBaseUrl(baseUrl)}/embeddings`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        Accept: "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
    }, DEFAULT_INLINE_QUERY_TIMEOUT_MS, {
      returnHttpErrors: true,
      readResponse: async response => {
        if (!response.ok) {
          const text = await response.text().catch(() => "");
          throw createProviderHttpError(`memory-lancedb-namespaced: ${id} embedding request failed`, response.status, text);
        }
        return vectorFromOpenAiResponse(await response.json(), texts.length, dim);
      },
    });
  }

  return {
    id,
    model,
    dimensions: dim,
    maxInputTokens: 8192,
    embed: async (input) => (await embedBatch(extractTextEmbeddingInputs([input])))[0],
    embedBatch: async (inputs) => embedBatch(extractTextEmbeddingInputs(inputs)),
  };
}

function createLocalE5Provider({
  model,
  dim,
  cacheDir,
  acceptNonCommercialLicense,
  scopedEmbeddingIpc,
}) {
  const local = scopedEmbeddingIpc?.stateRoot
    ? new ReloadSafeIpcScopedEmbeddingProvider({
        stateRoot: scopedEmbeddingIpc.stateRoot,
        model,
        dimensions: dim,
        fingerprintId: scopedEmbeddingIpc.fingerprintId,
      })
    : new LocalTransformersEmbeddingProvider({
        model,
        dimensions: dim,
        cacheDir,
        acceptNonCommercialLicense,
        embeddingCacheEnabled: false,
        sharedModelPool: true,
        sharedModelOwner: false,
        sharedModelRequireOwner: true,
      });
  return {
    id: "plur1bus-e5-small",
    model,
    dimensions: dim,
    maxInputTokens: 512,
    embed: (input, options = {}) => {
      const text = extractTextEmbeddingInputs([input])[0];
      return options.inputType === "query" ? local.embedQuery(text) : local.embedPassage(text);
    },
    embedBatch: (inputs, options = {}) => {
      const texts = extractTextEmbeddingInputs(inputs);
      return options.inputType === "query"
        ? Promise.all(texts.map((text) => local.embedQuery(text)))
        : local.embedBatch(texts);
    },
    close: () => local.shutdown(),
  };
}

function createLocalEmbeddingGemma2Provider({
  model,
  dim,
  dtype,
  cacheDir,
  scopedEmbeddingIpc,
}) {
  const local = scopedEmbeddingIpc?.stateRoot
    ? new ReloadSafeIpcScopedEmbeddingProvider({
        stateRoot: scopedEmbeddingIpc.stateRoot,
        model,
        dimensions: dim,
        fingerprintId: scopedEmbeddingIpc.fingerprintId,
      })
    : new LocalTransformersEmbeddingProvider({
        model,
        dimensions: dim,
        dtype,
        cacheDir,
        acceptNonCommercialLicense: true,
        embeddingCacheEnabled: false,
        sharedModelPool: true,
        sharedModelOwner: false,
        sharedModelRequireOwner: true,
      });
  return {
    id: "plur1bus-embeddinggemma-2",
    model,
    dimensions: dim,
    maxInputTokens: 8192,
    embed: (input, options = {}) => {
      const text = extractTextEmbeddingInputs([input])[0];
      return options.inputType === "query" ? local.embedQuery(text) : local.embedPassage(text);
    },
    embedBatch: (inputs, options = {}) => {
      const texts = extractTextEmbeddingInputs(inputs);
      return options.inputType === "query"
        ? Promise.all(texts.map((text) => local.embedQuery(text)))
        : local.embedBatch(texts);
    },
    close: () => local.shutdown(),
  };
}

function remoteResult({ id, model, dim, requestedDim, baseUrl, apiKey, headers }) {
  return {
    provider: createRemoteProvider({ id, model, dim, requestedDim, baseUrl, apiKey, headers }),
    runtime: {
      id,
      inlineQueryTimeoutMs: DEFAULT_INLINE_QUERY_TIMEOUT_MS,
      inlineBatchTimeoutMs: DEFAULT_INLINE_BATCH_TIMEOUT_MS,
      cacheKeyData: { provider: id, model, dimensions: dim },
    },
  };
}

/**
 * Build embedding adapters whose provider instances are owned by OpenClaw.
 * @param {object} [pluginConfig] PLUR1BUS plugin configuration.
 * @param {{scopedEmbeddingIpc?: {stateRoot: string, fingerprintId: string}}} [runtime] Optional request-scoped IPC bridge.
 * @returns {object[]} OpenClaw embedding-provider adapters.
 */
export function createOpenClawMemoryEmbeddingProviderAdapters(pluginConfig = {}, runtime = {}) {
  const embeddingCfg = pluginConfig.embedding || {};
  return [
    {
      id: "plur1bus-embeddinggemma-2",
      defaultModel: DEFAULT_LOCAL_EMBEDDINGGEMMA2_MODEL,
      transport: "local",
      create: async (options = {}) => {
        const model = resolveModel(options, DEFAULT_LOCAL_EMBEDDINGGEMMA2_MODEL);
        const dim = requestedDimension(options) ?? DEFAULT_LOCAL_EMBEDDINGGEMMA2_DIMENSIONS;
        if (!LOCAL_EMBEDDINGGEMMA2_MATRYOSHKA_DIMENSIONS.includes(dim)) {
          throw new Error(
            `${model} supports only its declared dimensions: ${LOCAL_EMBEDDINGGEMMA2_MATRYOSHKA_DIMENSIONS.join(", ")}; configured ${dim}`
          );
        }
        const dtype = maybeString(options.local?.dtype) || maybeString(embeddingCfg.local?.dtype) || "q8";
        if (runtime.scopedEmbeddingIpc?.stateRoot && dtype !== (embeddingCfg.local?.dtype || "q8")) {
          throw new Error("requested embedding dtype does not match the scoped owner");
        }
        if (!["q8", "q4", "fp32"].includes(dtype)) {
          throw new Error(`local embedding dtype ${JSON.stringify(dtype)} is not a pinned dtype of ${model}`);
        }
        return {
          provider: createLocalEmbeddingGemma2Provider({
            model,
            dim,
            dtype,
            cacheDir: resolveLocalCacheDir(options, pluginConfig),
            scopedEmbeddingIpc: runtime.scopedEmbeddingIpc,
          }),
          runtime: {
            id: "plur1bus-embeddinggemma-2",
            inlineQueryTimeoutMs: 5 * 60_000,
            inlineBatchTimeoutMs: 10 * 60_000,
            cacheKeyData: { provider: "plur1bus-embeddinggemma-2", model, dimensions: dim, dtype },
          },
        };
      },
      formatSetupError: (err) => err?.message || String(err),
      shouldContinueAutoSelection: () => false,
    },
    {
      id: "plur1bus-openai",
      defaultModel: OPENAI_DEFAULT_MODEL,
      transport: "remote",
      authProviderId: "openai",
      create: async (options) => {
        const model = resolveModel(options, OPENAI_DEFAULT_MODEL);
        const dim = resolveDimension(options, model, EMBEDDING_DIMENSIONS[model]);
        const apiKey = resolveSecretInputString(options.remote?.apiKey, "remote.apiKey") ||
          resolveSecretInputString(embeddingCfg.apiKey, "embedding.apiKey");
        return remoteResult({
          id: "plur1bus-openai",
          model,
          dim,
          requestedDim: requestedDimension(options),
          baseUrl: normalizeBaseUrl(options.remote?.baseUrl || embeddingCfg.baseUrl || OPENAI_BASE_URL),
          apiKey,
          headers: resolveHeaders(options.remote?.headers),
        });
      },
      formatSetupError: (err) => err?.message || String(err),
      shouldContinueAutoSelection: () => false,
    },
    {
      id: "plur1bus-openai-compatible",
      transport: "remote",
      create: async (options) => {
        const model = resolveModel(options, embeddingCfg.model || OPENAI_DEFAULT_MODEL);
        const dim = resolveDimension(options, model, Number(embeddingCfg.dimensions || 0) || undefined);
        const apiKey = resolveSecretInputString(options.remote?.apiKey, "remote.apiKey") ||
          resolveSecretInputString(embeddingCfg.apiKey, "embedding.apiKey");
        const baseUrl = normalizeBaseUrl(options.remote?.baseUrl || embeddingCfg.baseUrl);
        return remoteResult({
          id: "plur1bus-openai-compatible",
          model,
          dim,
          requestedDim: requestedDimension(options),
          baseUrl,
          apiKey,
          headers: resolveHeaders(options.remote?.headers),
        });
      },
      formatSetupError: (err) => err?.message || String(err),
      shouldContinueAutoSelection: () => false,
    },
    {
      id: "plur1bus-e5-small",
      defaultModel: DEFAULT_LOCAL_E5_MODEL,
      transport: "local",
      create: async (options) => {
        const model = resolveModel(options, DEFAULT_LOCAL_E5_MODEL);
        const dim = EMBEDDING_DIMENSIONS[model] || DEFAULT_LOCAL_E5_DIMENSIONS;
        return {
          provider: createLocalE5Provider({
            model,
            dim,
            cacheDir: resolveLocalCacheDir(options, pluginConfig),
            acceptNonCommercialLicense: pluginConfig.modelPreparation?.acceptNonCommercialLicense === true,
            scopedEmbeddingIpc: runtime.scopedEmbeddingIpc,
          }),
          runtime: {
            id: "plur1bus-e5-small",
            inlineQueryTimeoutMs: 5 * 60_000,
            inlineBatchTimeoutMs: 10 * 60_000,
            cacheKeyData: { provider: "plur1bus-e5-small", model, dimensions: dim },
          },
        };
      },
      formatSetupError: (err) => err?.message || String(err),
      shouldContinueAutoSelection: () => false,
    },
  ];
}

/**
 * Register PLUR1BUS embedding providers with OpenClaw when the capability exists.
 * @param {object} api OpenClaw plugin API.
 * @param {object} [pluginConfig] PLUR1BUS plugin configuration.
 * @param {{scopedEmbeddingIpc?: {stateRoot: string, fingerprintId: string}}} [runtime] Optional request-scoped IPC bridge.
 * @returns {object[]} Registered adapters.
 */
export function registerOpenClawMemoryEmbeddingProviders(api, pluginConfig = {}, runtime = {}) {
  if (typeof api.registerEmbeddingProvider !== "function") {
    api.logger?.info?.(
      "memory-lancedb-namespaced: optional OpenClaw registerEmbeddingProvider API unavailable; PLUR1BUS continues with its configured embedding provider."
    );
    return [];
  }
  const adapters = createOpenClawMemoryEmbeddingProviderAdapters(pluginConfig, runtime);
  for (const adapter of adapters) api.registerEmbeddingProvider(adapter);
  return adapters;
}
