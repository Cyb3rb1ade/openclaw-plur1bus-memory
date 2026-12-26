import { embeddingIdentity } from "./embedding-identity.js";
import { raceAbort, throwIfAborted } from "../abort.js";
import { defaultDimensionForOpenAiModel, supportsOpenAiCustomDimensions } from "./dimensions.js";
import { resolveEnvVars, resolveOptionalEnvVars } from "./env.js";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createEmbeddingCache } from "../embedding-cache.js";
import { ADDRESS_REFUSED, classifyProviderOutage, sanitizeProviderSdkError } from "../provider-error.js";
import { toWellFormedText } from "../text-utils.js";
import {
  SECRET_PURPOSES,
  createSecretRefCache,
  isCredentialRejection,
  normalizeApiKeyRef,
  hostFetch,
  sdkFetchOptions,
} from "../host-network.js";
import { checkDecisionUrl } from "../decision/url-policy.js";
import { createAddressGuard } from "../decision/endpoint-policy.js";

const __providerDir = dirname(fileURLToPath(import.meta.url));
const LEGACY_OPENAI_PATH = join(__providerDir, "../../../memory-lancedb-stock/node_modules/openai/index.js");
const PLUGIN_OPENAI_PATH = join(__providerDir, "../../node_modules/openai/index.js");

async function getOpenAI() {
  try {
    const m = await import("openai");
    return m.default;
  } catch (directErr) {
    // v6.2.1 — Plugin-eigenes node_modules als Fallback (P0-Fix)
    if (existsSync(PLUGIN_OPENAI_PATH)) {
      const m = await import(pathToFileURL(PLUGIN_OPENAI_PATH).href);
      return m.default;
    }
    if (existsSync(LEGACY_OPENAI_PATH)) {
      const m = await import(pathToFileURL(LEGACY_OPENAI_PATH).href);
      return m.default;
    }
    throw directErr;
  }
}

const NATIVE_OPENAI_ORIGIN = "https://api.openai.com";

function isNativeOpenAiEndpoint(baseUrl) {
  if (!baseUrl) return true;
  try {
    const parsed = new URL(String(baseUrl));
    return parsed.origin.toLowerCase() === NATIVE_OPENAI_ORIGIN;
  } catch {
    return false;
  }
}

function decodeEmbeddingPayload(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string") {
    const buf = Buffer.from(raw, "base64");
    if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) {
      throw new Error(`OpenAI base64 embedding has invalid byte length (${buf.byteLength})`);
    }
    const count = buf.byteLength / 4;
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = buf.readFloatLE(i * 4);
    return out;
  }
  return null;
}

/**
 * Decode a complete OpenAI batch in input order. Compatible providers may
 * omit every index, or only the index 0 that their serializer drops as a
 * default value. A missing index stands for the position in the list.
 * @param {object} response Provider response.
 * @param {number} count Expected number of vectors.
 * @returns {number[][]} Finite, non-empty vectors in input order.
 */
export function orderedEmbeddingVectors(response, count) {
  const rows = response?.data;
  if (!Array.isArray(rows) || rows.length !== count) throw new Error("embedding response count mismatch");
  const vectors = new Array(count);
  for (const [position, row] of rows.entries()) {
    const index = row?.index ?? position;
    if (!Number.isSafeInteger(index) || index < 0 || index >= count || vectors[index]) {
      throw new Error("invalid embedding response index");
    }
    const vector = decodeEmbeddingPayload(row?.embedding);
    if (!vector?.length || !vector.every(Number.isFinite)) throw new Error("invalid embedding payload");
    vectors[index] = vector;
  }
  return vectors;
}

export class OpenAIEmbeddingProvider {
  constructor(cfg = {}) {
    this.id = cfg.provider || "openai";
    this.model = cfg.model;
    this.baseUrl = cfg.baseUrl;
    const requestedEncodingFormat = cfg.encodingFormat === "base64" ? "base64" : "float";
    this.encodingFormat = requestedEncodingFormat === "base64" && isNativeOpenAiEndpoint(this.baseUrl)
      ? "base64"
      : "float";
    this.requestTimeoutMs = Number.isFinite(Number(cfg.requestTimeoutMs)) && Number(cfg.requestTimeoutMs) >= 1000
      ? Math.floor(Number(cfg.requestTimeoutMs))
      : 15_000;
    this.dim = cfg.dimensions || defaultDimensionForOpenAiModel(cfg.model || "");
    this.apiKeyRef = cfg.apiKey;
    this.apiKeyEnv = cfg.apiKeyEnv;
    this.credentialResolver = cfg.credentialResolver;
    // A backup may change the endpoint and its own credentials, never the
    // declared vector space. Do not inherit a backup on a re-embedding target.
    const backup = cfg.guardOwnEndpoint ? null : cfg.fallback;
    if (backup?.model && backup.model !== this.model) {
      cfg.logger?.warn?.("embedding fallback disabled: model mismatch");
    } else if (backup) {
      this._fallback = new OpenAIEmbeddingProvider({
        model: this.model, dimensions: this.dim, baseUrl: backup.baseUrl,
        apiKey: backup.apiKey, apiKeyEnv: backup.apiKey ? undefined : "OPENAI_API_KEY_FALLBACK",
        credentialResolver: this.credentialResolver && (params => this.credentialResolver({
          ...params, defaultEnv: "OPENAI_API_KEY_FALLBACK",
          path: "plugins.entries.memory-lancedb-namespaced.config.embedding.fallback.apiKey",
        })),
        requestTimeoutMs: this.requestTimeoutMs, embeddingCacheEnabled: false,
      });
    }
    // 7.27.0: an own re-embedding endpoint is confirmed per host; its requests follow no redirect and the host name's
    // resolved addresses pass the same rule as the decision client (cfg.resolveHost is a test seam).
    this._ownEndpointGuard = cfg.guardOwnEndpoint === true
      ? createAddressGuard(typeof cfg.resolveHost === "function" ? { resolveHost: cfg.resolveHost } : {})
      : null;
    // 1.15.0: `apiKeyRef` names a key in the host's secret store
    // (HostServices.secrets); it wins over apiKeyEnv/apiKey and is
    // re-resolved after SECRET_REF_TTL_MS or a 401/403 (key rotation).
    this.hostSecretRef = normalizeApiKeyRef(cfg.apiKeyRef);
    this._secretRefCache = this.hostSecretRef
      ? createSecretRefCache({ ref: this.hostSecretRef, purpose: SECRET_PURPOSES.EMBEDDING, clock: cfg.clock })
      : null;
    this._resolvedApiKey = null;
    this._apiKeyPromise = null;
    this._client = null;
    this._clientApiKey = null;
    this._detectedDim = null;
    // Vectors of the last interrupted run of single requests, at most one block; the repeated call takes them instead of paying again.
    this._deliveredSingles = new Map();
    this._shutdownPromise = null;
    this._isShutdown = false;
    // v6.2.1 — Embedding-Cache aktivieren (P0-Fix); explicit false opts out.
    this.identity = embeddingIdentity({ ...cfg, provider: this.id, model: this.model, dimensions: this.dim });
    this._cache = cfg.embeddingCacheEnabled === false ? null : createEmbeddingCache({
      maxEntries: cfg.cacheMaxEntries ?? 128,
      ttlMs: cfg.cacheTtlMs ?? 300000,
      coalesce: cfg.embeddingCacheCoalesce !== false,
      persist: cfg.embeddingCachePersist === true,
      persistDebug: cfg.embeddingCachePersistDebug === true,
      metrics: cfg.embeddingCacheMetrics === true,
      scope: cfg.embeddingCacheScope || "agent",
      maxBytes: cfg.embeddingCacheMaxBytes,
      cacheBasePath: cfg.cacheBasePath,
      provider: this.id,
      model: this.model,
      dimensions: this.dim,
      identity: this.identity,
      logger: cfg.logger,
    });
  }

  dimensions() {
    return this.dim;
  }

  async _resolveApiKey() {
    if (this._secretRefCache) return await this._secretRefCache.get();
    if (this._resolvedApiKey) return this._resolvedApiKey;
    if (!this._apiKeyPromise) {
      this._apiKeyPromise = Promise.resolve().then(async () => {
        const apiKey = typeof this.credentialResolver === "function"
          ? await this.credentialResolver({
              value: this.apiKeyRef,
              apiKeyEnv: this.apiKeyEnv,
              defaultEnv: "OPENAI_API_KEY",
              path: "plugins.entries.memory-lancedb-namespaced.config.embedding.apiKey",
            })
          : this.apiKeyEnv
            ? process.env[this.apiKeyEnv] || undefined
            : typeof this.apiKeyRef === "string"
              ? resolveEnvVars(this.apiKeyRef)
              : this.apiKeyRef == null
                ? resolveOptionalEnvVars("${OPENAI_API_KEY}")
                : undefined;
        if (typeof apiKey !== "string" || !apiKey.trim()) return undefined;
        this._resolvedApiKey = apiKey.trim();
        return this._resolvedApiKey;
      }).catch((error) => {
        this._apiKeyPromise = null;
        throw error;
      });
    }
    return this._apiKeyPromise;
  }

  async _clientForPrimary() {
    if (this._isShutdown) {
      throw new Error("memory-lancedb-namespaced: OpenAI embedding provider has been shut down");
    }
    const apiKey = await this._resolveApiKey();
    if (!apiKey) {
      throw new Error(
        "memory-lancedb-namespaced: embedding API key is not configured. " +
        "Set embedding.apiKeyRef, embedding.apiKey, embedding.apiKeyEnv, or OPENAI_API_KEY, or choose embedding.provider=local-transformers."
      );
    }
    // A rotated key (apiKeyRef re-resolved to a new value) gets a fresh client;
    // a client the provider did not build itself (_clientApiKey null) is kept.
    if (!this._client || (this._clientApiKey !== null && this._clientApiKey !== apiKey)) {
      const OpenAI = await getOpenAI();
      this._client = new OpenAI(this._clientOptions(apiKey));
      this._clientApiKey = apiKey;
    }
    return this._client;
  }

  /** Drop a host-store key the provider refused, so the next call resolves it again. */
  _noteRequestError(err) {
    if (this._secretRefCache && isCredentialRejection(err?.status)) this._secretRefCache.invalidate();
  }

  /**
   * Client options for the OpenAI SDK. The SDK's own default is a ten-minute
   * timeout with two retries; the provider retries batches itself, so the SDK
   * gets a bounded per-request timeout and no retries of its own.
   */
  _clientOptions(apiKey) {
    return {
      apiKey,
      baseURL: this.baseUrl,
      timeout: this.requestTimeoutMs,
      maxRetries: 0,
      // HostServices.fetch, when the host injected one (contract 1.15.0).
      ...sdkFetchOptions(),
      ...(this._ownEndpointGuard ? { fetch: this._guardedFetch() } : {}),
    };
  }

  /**
   * fetch for an own (acknowledged) endpoint: no redirect is followed, so texts never reach a host the operator did
   * not confirm, and the resolved addresses of the host name must pass the address rule before each request.
   * @returns {(input: string|URL|Request, init?: RequestInit) => Promise<Response>}
   */
  _guardedFetch() {
    const guard = this._ownEndpointGuard;
    return async (input, init = {}) => {
      const raw = typeof input === "string" ? input : (input instanceof URL ? input.href : input?.url);
      const parsed = URL.parse(String(raw ?? ""));
      const checked = parsed ? checkDecisionUrl(`${parsed.origin}/`) : { ok: false };
      if (!checked.ok || !(await guard.allowed({ hostname: checked.hostname, plainHttp: checked.plainHttp }, init.signal))) {
        throw Object.assign(new Error("memory-lancedb-namespaced: embedding endpoint address is not allowed (forbidden or resolves to a forbidden address)"), { code: ADDRESS_REFUSED });
      }
      return hostFetch(input, { ...init, redirect: "error" });
    };
  }

  _buildRequest(model, textOrTexts) {
    const req = { model, input: toWellFormedText(textOrTexts), encoding_format: this.encodingFormat };
    if (supportsOpenAiCustomDimensions(model) && this.dim) req.dimensions = this.dim;
    return req;
  }

  _validateDim(vec) {
    const expectedDim = this._detectedDim ?? this.dim;
    if (expectedDim && vec.length !== expectedDim) {
      throw new Error(`Embedding-Dimension-Mismatch: erwartet ${expectedDim}, bekam ${vec.length} (Modell: ${this.model}). Provider-Wechsel ohne fresh DB?`);
    }
    if (this._detectedDim === null) this._detectedDim = vec.length;
    return Array.from(vec);
  }

  async ensureDimensions(logger) {
    if (this._detectedDim !== null) return this._detectedDim;
    if (this.dim && this.dim > 0) {
      this._detectedDim = this.dim;
      return this.dim;
    }
    logger?.info?.(`memory-lancedb-namespaced: keine dimensions für '${this.model}' konfiguriert — ermittle via Test-Call…`);
    const client = await this._clientForPrimary();
    let r;
    try {
      r = await client.embeddings.create(this._buildRequest(this.model, "dim probe"));
    } catch (err) {
      this._noteRequestError(err);
      throw sanitizeProviderSdkError(err, "embedding");
    }
    const [probeVec] = orderedEmbeddingVectors(r, 1);
    this._detectedDim = probeVec.length;
    return this._detectedDim;
  }

  async _computeBatch(texts, retries = 3, signal = null) {
    const input = Array.isArray(texts) ? texts : [texts];
    if (input.length === 0) return [];

    try {
      return await this._computePrimary(input, retries, signal);
    } catch (error) {
      if (!this._fallback || this._isShutdown || signal?.aborted) throw error;
      try {
        return await this._fallback._computePrimary(input, 0, signal);
      } catch (fallbackError) {
        // The operator has to see why the primary access failed.
        if (signal?.aborted) throw fallbackError;
        if (error && typeof error === "object" && error.cause === undefined) error.cause = fallbackError;
        throw error;
      }
    }
  }

  async _computePrimary(input, retries, signal) {
    let client = await this._clientForPrimary();
    const requestOptions = signal ? { signal } : undefined;
    let lastErr;
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const response = await client.embeddings.create(this._buildRequest(this.model, input), requestOptions);
        const vectors = orderedEmbeddingVectors(response, input.length).map(vector => this._validateDim(vector));
        this._deliveredSingles.clear();
        return vectors;
      } catch (err) {
        lastErr = err;
        this._noteRequestError(err);
        if (signal?.aborted) throw err;
        if (attempt === retries) break;
        const isRateLimit = err?.status === 429 || String(err).includes("rate");
        const delay = isRateLimit ? Math.min(1000 * 2 ** attempt, 16000) : 500 * (attempt + 1);
        await raceAbort(new Promise((r) => setTimeout(r, delay)), signal, "embedding aborted");
        // A refused host-store key was just invalidated: retry with the re-resolved one.
        if (this._secretRefCache && isCredentialRejection(err?.status)) client = await this._clientForPrimary();
      }
    }

    // Fallback: einzelne Embeddings nacheinander (für Robustheit bei Providern,
    // die kein Batch-Array unterstützen, oder bei Teilausfällen).
    const delivered = this._deliveredSingles;
    const wanted = new Set(input);
    for (const text of delivered.keys()) if (!wanted.has(text)) delivered.delete(text);
    try {
      const results = new Array(input.length);
      for (let i = 0; i < input.length; i++) {
        let vector = delivered.get(input[i]);
        if (!vector) {
          const singleResponse = await client.embeddings.create(this._buildRequest(this.model, input[i]), requestOptions);
          const [decodedSingle] = orderedEmbeddingVectors(singleResponse, 1);
          vector = this._validateDim(decodedSingle);
          if (!this._isShutdown) delivered.set(input[i], vector);
        }
        results[i] = vector.slice();
      }
      delivered.clear();
      return results;
    } catch (error) {
      // The refused batch names the cause, unless the provider takes no batches and only ran out while it answered single texts.
      throw sanitizeProviderSdkError(classifyProviderOutage(error) ? error : lastErr, "embedding");
    }
  }

  async embedBatch(texts, retries = 3, options = {}) {
    throwIfAborted(options.signal, "embedding aborted");
    const input = Array.isArray(texts) ? texts : [texts];
    if (input.length === 0) return [];

    if (!this._cache) {
      // No cache to share: this call is the only consumer of the compute, so
      // the SDK-level request itself can honour the caller's signal directly.
      return this._computeBatch(input, retries, options.signal);
    }

    const cacheOptions = {
      provider: this.id,
      model: this.model,
      dimensions: this.dim,
      agentId: options.agentId,
      // false: memory tier only (the warm-only recall, E5 R26).
      persist: options.persist !== false,
    };

    // `getMany` coalesces identical in-flight cache keys into one shared
    // compute promise. Passing this caller's signal into `_computeBatch`
    // would let one caller's abort cancel the OpenAI request for every other
    // concurrent caller waiting on the same key (PR-05 fix round 1) — so the
    // signal only bounds how long *this* call waits for the shared result.
    return raceAbort(
      this._cache.getMany(input, cacheOptions, (missing) => this._computeBatch(missing, retries)),
      options.signal,
      "embedding aborted",
    );
  }

  async embedRaw(text, _purpose = "passage", retries = 3, options = {}) {
    const [vector] = await this.embedBatch([text], retries, options);
    return vector;
  }

  embedQuery(text, options) {
    return this.embedRaw(text, "query", 3, options);
  }

  embedPassage(text, options) {
    return this.embedRaw(text, "passage", 3, options);
  }

  embed(text, options) {
    return this.embedPassage(text, options);
  }

  /** Close the provider-owned embedding cache and release the API client. */
  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._isShutdown = true;
    this._shutdownPromise = (async () => {
      try {
        await this._cache?.close?.({ final: true });
        await this._fallback?.shutdown();
      } finally {
        this._client = null;
        this._clientApiKey = null;
        this._resolvedApiKey = null;
        this._apiKeyPromise = null;
        this._deliveredSingles.clear();
        this._secretRefCache?.invalidate();
      }
    })();
    return this._shutdownPromise;
  }
}
