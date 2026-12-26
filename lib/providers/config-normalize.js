import {
  DEFAULT_COHERE_RERANK_MODEL,
  DEFAULT_LOCAL_E5_DIMENSIONS,
  DEFAULT_LOCAL_E5_MODEL,
  DEFAULT_LOCAL_MODEL_CACHE,
  DEFAULT_LOCAL_RERANKER_MODEL,
  FRESH_OPENAI_DEFAULT_MODEL,
  LEGACY_DEFAULT_MODEL,
  defaultDimensionForOpenAiModel,
  embeddingDimensionCapability,
  embeddingDimensionsForModel,
} from "./dimensions.js";
import { pinnedLocalModelProfile } from "./local-model-artifacts.js";
import { resolveEnvVars } from "./env.js";
import { normalizeApiKeyRef } from "../host-network.js";
import {
  RERANK_PRESETS,
  RERANK_PROTOCOLS,
  isRemoteRerankProvider,
  rerankEndpoint,
  splitRerankOwner,
} from "./reranker-remote.js";
import { normalizeCohereMaxDocChars } from "./reranker-cohere.js";
import { normalizeLocalInferenceConfig } from "../local-inference/config.js";
import { resolveProfile } from "../local-inference/profiles.js";

function stripEmpty(value) {
  return typeof value === "string" && value.trim() === "" ? undefined : value;
}

function validatedDimensions({ provider, model, configured, fallback }) {
  const dimensions = Number(configured ?? fallback);
  if (!Number.isSafeInteger(dimensions) || dimensions < 1) {
    throw new Error(`embedding dimensions for ${model} must be a positive integer`);
  }
  const capability = embeddingDimensionCapability({ provider, model });
  if (capability.mode === "fixed" && dimensions !== capability.defaultDimensions) {
    throw new Error(
      `${model} has fixed ${capability.defaultDimensions} dimensions; configured ${dimensions}`,
    );
  }
  if (
    capability.mode === "selectable"
    && (dimensions < capability.minDimensions || dimensions > capability.maxDimensions)
  ) {
    throw new Error(
      `${model} supports dimensions from ${capability.minDimensions} through ${capability.maxDimensions}; configured ${dimensions}`,
    );
  }
  if (capability.presetOnly === true && !capability.presets.includes(dimensions)) {
    throw new Error(
      `${model} supports only its declared dimensions: ${capability.presets.join(", ")}; configured ${dimensions}`,
    );
  }
  return dimensions;
}

/** Resolve the one local-model cache used for preparation, probes, and active providers.
 * @param {object} raw Raw embedding configuration, including optional local settings.
 * @returns {string} Allowlisted environment-expanded cache path.
 */
export function resolveLocalModelCacheDir(raw = {}) {
  return resolveEnvVars(raw.local?.cacheDir || raw.cacheDir || DEFAULT_LOCAL_MODEL_CACHE, {
    groups: ["localPath"],
    label: "local model cacheDir",
  });
}

/** Normalize one embedding configuration and bind explicit non-commercial acceptance.
 * @param {object} raw Raw plugin embedding configuration.
 * @param {{mode?: string, acceptNonCommercialLicense?: boolean}} [opts] Normalization context.
 * @returns {object} Closed effective embedding configuration.
 */
export const DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS = 15_000;

/**
 * Per-request timeout for remote embedding calls. The OpenAI SDK defaults to
 * ten minutes; a stalled embedding request then holds a recall until the
 * scheduler's 20-second worker timeout fires (`started=yes elapsedMs=0`).
 */
export function normalizeRequestTimeoutMs(value) {
  const n = Number(value);
  if (Number.isFinite(n) && n >= 1000) return Math.floor(n);
  return DEFAULT_EMBEDDING_REQUEST_TIMEOUT_MS;
}

/**
 * 7.27.0: embedding.routes name vector spaces of providers the engine builds itself. The shared inference instance
 * (provider "local-inference") is not one of them: it is selected through embedding.provider and a profile, never per route.
 * @param {unknown} routes Raw embedding.routes.
 * @throws {Error} With the config path of the first route that names local-inference.
 */
export function assertNoLocalInferenceRoutes(routes) {
  if (!Array.isArray(routes)) return;
  routes.forEach((route, index) => {
    const paths = [
      ["identity", "provider", route?.identity?.provider],
      ["provider", "provider", route?.provider?.provider],
      ["provider", "id", route?.provider?.id],
    ];
    for (const [a, b, value] of paths) {
      if (value === "local-inference") {
        throw new Error(
          `embedding.routes[${index}].${a}.${b}: provider "local-inference" is not supported in embedding.routes; `
          + "use embedding.provider \"local-inference\" with embedding.instance.profile, and move vectors with plur1bus-reembedding",
        );
      }
    }
  });
}

/**
 * 7.27.0: standalone maintenance scripts build their embedder without the shared inference instance. Reject
 * embedding.provider "local-inference" early with a clear message instead of failing deep inside normalization.
 * @param {object|undefined} rawEmbedding Raw plugin embedding block.
 * @param {string} scriptName Script name for the message.
 * @throws {Error} When the provider is local-inference.
 */
export function assertScriptEmbeddingSupported(rawEmbedding, scriptName) {
  if (rawEmbedding?.provider !== "local-inference") return;
  throw new Error(
    `${scriptName}: embedding.provider "local-inference" is not supported by this script, because it runs without the gateway's shared inference instance. `
    + "Move vectors to an instance profile with plur1bus-reembedding (plan/estimate/start), or let the gateway embed.",
  );
}

export function normalizeEmbeddingConfig(raw = {}, opts = {}) {
  assertNoLocalInferenceRoutes(raw.routes);
  const mode = opts.mode || "existing";
  const provider = raw.provider || (raw.baseUrl ? "openai-compatible" : raw.apiKey ? "openai-compatible" : "openai");
  if (provider === "local-inference") {
    // 7.27.0: vectors of the shared inference instance. The profile (embedding.instance.profile, an id) comes from
    // localInference.embeddingProfiles; opts.localInference is that raw block. No URL and no key belong to this provider.
    const instance = normalizeLocalInferenceConfig(opts.localInference, { embeddingProvider: provider });
    const profileId = raw.instance?.profile;
    if (typeof profileId !== "string" || !profileId) throw new Error("embedding.instance.profile is required for provider local-inference");
    const profile = resolveProfile(instance, profileId);
    if (!profile) throw new Error(`embedding.instance.profile ${JSON.stringify(profileId)} is not a local-inference embedding profile`);
    if (raw.dimensions !== undefined && raw.dimensions !== profile.dimensions) {
      throw new Error(`embedding dimensions come from profile ${profile.id} (${profile.dimensions}); configured ${raw.dimensions}`);
    }
    const cacheMaxEntries = raw.embeddingCacheMaxEntries ?? raw.cacheMaxEntries;
    const cacheTtlMs = raw.embeddingCacheTtlMs ?? raw.cacheTtlMs;
    return {
      provider,
      id: provider,
      model: profile.model,
      dimensions: profile.dimensions,
      // The resolved profile travels with the normalised block: the fingerprint is built from it, not from a URL.
      instance: { profile },
      requestTimeoutMs: normalizeRequestTimeoutMs(raw.requestTimeoutMs),
      fallback: null,
      embeddingCacheEnabled: raw.embeddingCacheEnabled,
      cacheMaxEntries,
      cacheTtlMs,
      embeddingCachePersist: raw.embeddingCachePersist,
      embeddingCachePersistDebug: raw.embeddingCachePersistDebug,
      embeddingCacheCoalesce: raw.embeddingCacheCoalesce,
      embeddingCacheMetrics: raw.embeddingCacheMetrics,
      embeddingCacheScope: raw.embeddingCacheScope,
      embeddingCacheMaxBytes: raw.embeddingCacheMaxBytes,
    };
  }
  if (provider === "local-transformers") {
    const local = raw.local || {};
    const model = stripEmpty(local.model) || DEFAULT_LOCAL_E5_MODEL;
    const dtype = stripEmpty(local.dtype);
    const profile = pinnedLocalModelProfile(model, dtype === undefined ? {} : { dtype });
    if (dtype !== undefined && !profile) {
      throw new Error(`local embedding dtype ${JSON.stringify(dtype)} is not a pinned dtype of ${model}`);
    }
    if (profile?.role && profile.role !== "embedding") {
      throw new Error(`${model} is a pinned reranker, not an embedding model`);
    }
    if (
      local.maxBatchSize !== undefined
      && (!Number.isSafeInteger(local.maxBatchSize) || local.maxBatchSize < 1 || local.maxBatchSize > 64)
    ) {
      throw new Error(`local embedding maxBatchSize must be an integer between 1 and 64, got ${local.maxBatchSize}`);
    }
    const dimensions = validatedDimensions({
      provider,
      model,
      configured: local.dimensions ?? raw.dimensions,
      fallback: embeddingDimensionsForModel(model) || DEFAULT_LOCAL_E5_DIMENSIONS,
    });
    const cacheMaxEntries = raw.embeddingCacheMaxEntries ?? raw.cacheMaxEntries;
    const cacheTtlMs = raw.embeddingCacheTtlMs ?? raw.cacheTtlMs;
    return {
      provider,
      id: provider,
      model,
      dimensions,
      local: {
        model,
        dimensions,
        revision: stripEmpty(local.revision) || profile?.revision,
        queryPrefix: local.queryPrefix ?? profile?.queryPrefix ?? "query: ",
        passagePrefix: local.passagePrefix ?? profile?.passagePrefix ?? "passage: ",
        ...(local.maxTokens !== undefined ? { maxTokens: local.maxTokens } : {}),
        ...(dtype !== undefined ? { dtype } : {}),
        ...(local.maxBatchSize !== undefined ? { maxBatchSize: local.maxBatchSize } : {}),
        cacheDir: resolveLocalModelCacheDir(raw),
        acceptNonCommercialLicense: opts.acceptNonCommercialLicense === true,
      },
      fallback: null,
      embeddingCacheEnabled: raw.embeddingCacheEnabled,
      cacheMaxEntries,
      cacheTtlMs,
      embeddingCachePersist: raw.embeddingCachePersist,
      embeddingCachePersistDebug: raw.embeddingCachePersistDebug,
      embeddingCacheCoalesce: raw.embeddingCacheCoalesce,
      embeddingCacheMetrics: raw.embeddingCacheMetrics,
      embeddingCacheScope: raw.embeddingCacheScope,
      embeddingCacheMaxBytes: raw.embeddingCacheMaxBytes,
    };
  }

  const model = stripEmpty(raw.model) || (mode === "fresh" ? FRESH_OPENAI_DEFAULT_MODEL : LEGACY_DEFAULT_MODEL);
  const dimensions = validatedDimensions({
    provider,
    model,
    configured: raw.dimensions,
    fallback: embeddingDimensionsForModel(model) || defaultDimensionForOpenAiModel(model),
  });
  const cacheMaxEntries = raw.embeddingCacheMaxEntries ?? raw.cacheMaxEntries;
  const cacheTtlMs = raw.embeddingCacheTtlMs ?? raw.cacheTtlMs;
  return {
    provider,
    id: provider,
    apiKey: raw.apiKey,
    apiKeyEnv: raw.apiKeyEnv,
    ...(normalizeApiKeyRef(raw.apiKeyRef) ? { apiKeyRef: normalizeApiKeyRef(raw.apiKeyRef) } : {}),
    model,
    baseUrl: raw.baseUrl,
    ...(raw.revision !== undefined ? { revision: raw.revision } : {}),
    ...(raw.normalization !== undefined ? { normalization: raw.normalization } : {}),
    ...(raw.dtype !== undefined ? { dtype: raw.dtype } : {}),
    ...(raw.prefixScheme !== undefined ? { prefixScheme: raw.prefixScheme } : {}),
    ...(raw.instruction !== undefined ? { instruction: raw.instruction } : {}),
    dimensions,
    requestTimeoutMs: normalizeRequestTimeoutMs(raw.requestTimeoutMs),
    fallback: raw.fallback || null,
    embeddingCacheEnabled: raw.embeddingCacheEnabled,
    cacheMaxEntries,
    cacheTtlMs,
    embeddingCachePersist: raw.embeddingCachePersist,
    embeddingCachePersistDebug: raw.embeddingCachePersistDebug,
    embeddingCacheCoalesce: raw.embeddingCacheCoalesce,
    embeddingCacheMetrics: raw.embeddingCacheMetrics,
    embeddingCacheScope: raw.embeddingCacheScope,
    embeddingCacheMaxBytes: raw.embeddingCacheMaxBytes,
  };
}

/**
 * Resolve the reranker provider and its recall settings.
 * @param {object} [raw] Reranker configuration.
 * @returns {object} Normalized settings for the selected provider.
 */
export function normalizeRerankerConfig(raw = {}) {
  if (raw.provider === "disabled" || raw.enabled === false) {
    return { provider: "disabled", enabled: false, candidates: raw.candidates ?? 20 };
  }
  // Inference without an explicit provider: a credential alone means Cohere
  // (historical default), a base URL alone means a generic remote server.
  const provider = raw.provider || ((raw.apiKey || raw.apiKeyEnv || raw.apiKeyRef)
    ? "cohere"
    : stripEmpty(raw.baseUrl) ? "remote" : "disabled");
  const timeoutMs = raw.timeoutMs ?? 5000;
  const fallbackOnError = raw.fallbackOnError !== false;
  const groupHeader = raw.groupHeader === "keep" ? "keep" : "strip";
  if (provider === "local-transformers") {
    const local = raw.local || {};
    const model = local.model || raw.model || DEFAULT_LOCAL_RERANKER_MODEL;
    const profile = pinnedLocalModelProfile(model);
    const fallbackProvider = raw.fallbackProvider ?? "disabled";
    const fallbackModel = fallbackProvider === "local-transformers"
      ? (raw.fallbackModel || DEFAULT_LOCAL_RERANKER_MODEL)
      : null;
    const fallbackProfile = pinnedLocalModelProfile(fallbackModel);
    return {
      provider,
      enabled: raw.enabled !== false,
      model,
      candidates: raw.candidates ?? 20,
      groupHeader,
      timeoutMs,
      fallbackOnError,
      fallbackProvider,
      fallbackModel,
      fallbackRevision: stripEmpty(raw.fallbackRevision) || fallbackProfile?.revision,
      fallbackCacheDir: raw.fallbackCacheDir || DEFAULT_LOCAL_MODEL_CACHE,
      local: {
        model,
        revision: stripEmpty(local.revision) || profile?.revision,
        dtype: stripEmpty(local.dtype),
        cacheDir: local.cacheDir || DEFAULT_LOCAL_MODEL_CACHE,
      },
    };
  }
  if (isRemoteRerankProvider(provider)) {
    const preset = RERANK_PRESETS[provider];
    const fallbackProvider = raw.fallbackProvider ?? "disabled";
    const fallbackModel = fallbackProvider === "local-transformers"
      ? (raw.fallbackModel || DEFAULT_LOCAL_RERANKER_MODEL)
      : null;
    const fallbackProfile = pinnedLocalModelProfile(fallbackModel);
    const apiKeyRef = normalizeApiKeyRef(raw.apiKeyRef);
    // A provider edited by hand must not send its key to the address noted for another one.
    const stored = splitRerankOwner(raw.baseUrl);
    const foreign = provider !== "remote" && stored.owner && stored.owner !== provider;
    const baseUrl = (foreign ? "" : stored.url) || preset.baseUrl;
    if (!baseUrl) throw new Error(`reranker.baseUrl is required for provider=${provider}`);
    rerankEndpoint(baseUrl);
    const protocol = stripEmpty(raw.protocol) || preset.protocol;
    if (!RERANK_PROTOCOLS.includes(protocol)) {
      throw new Error(`reranker.protocol must be one of ${RERANK_PROTOCOLS.join(", ")}`);
    }
    const hasCredential = !!(raw.apiKey || raw.apiKeyEnv || apiKeyRef);
    const model = stripEmpty(raw.model) || (provider === "cohere" ? DEFAULT_COHERE_RERANK_MODEL : preset.model) || undefined;
    return {
      provider,
      enabled: raw.enabled !== false && (!preset.requiresKey || hasCredential),
      apiKey: raw.apiKey,
      apiKeyEnv: raw.apiKeyEnv,
      ...(apiKeyRef ? { apiKeyRef } : {}),
      baseUrl,
      protocol,
      ...(model ? { model } : {}),
      ...(raw.maxDocuments !== undefined ? { maxDocuments: raw.maxDocuments } : {}),
      ...(raw.maxRequestBytes !== undefined ? { maxRequestBytes: raw.maxRequestBytes } : {}),
      ...(raw.maxResponseBytes !== undefined ? { maxResponseBytes: raw.maxResponseBytes } : {}),
      // 7.20.10: Kostenbremse, Zeichen je Dokument (siehe reranker-cohere.js).
      ...(provider === "cohere" ? { maxDocChars: normalizeCohereMaxDocChars(raw.maxDocChars) } : {}),
      candidates: raw.candidates ?? 20,
      groupHeader,
      timeoutMs,
      fallbackOnError,
      fallbackProvider,
      fallbackModel,
      fallbackRevision: stripEmpty(raw.fallbackRevision) || fallbackProfile?.revision,
      fallbackCacheDir: raw.fallbackCacheDir || DEFAULT_LOCAL_MODEL_CACHE,
    };
  }
  return { provider: "disabled", enabled: false, candidates: raw.candidates ?? 20 };
}
