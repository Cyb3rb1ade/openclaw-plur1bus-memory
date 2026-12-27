/**
 * lib/providers/embedding-local-inference.js: embedding provider `local-inference` (PLUR1BUS 7.27.0).
 *
 * Vectors come from the shared inference instance (lib/local-inference). The provider holds a
 * profile, never a URL: the endpoint is resolved at call time through the process registry, so a
 * port change, a failover between hosts that serve the same profile or a restart does not change
 * the vector space. The vector space is the profile's logical fingerprint; there is never a
 * fallback to another profile (the selector offers no candidate with another identity). Without a
 * runtime or without a candidate the provider fails with EMBEDDER_UNAVAILABLE and the recall uses
 * its keyword fallback.
 *
 * The provider applies the profile's query and passage prefix itself. Texts, vectors and
 * credentials are never logged and never copied into error messages.
 */
import { raceAbort, throwIfAborted } from "../abort.js";
import { createEmbeddingCache } from "../embedding-cache.js";
import * as defaultRegistry from "../local-inference/registry.js";
import { parseEmbeddingResponse } from "../local-inference/probe-adapters.js";
import { applyProfilePrefix, conformEmbeddingVector, fingerprintForProfile, profileFingerprintId } from "../local-inference/profiles.js";
import { embeddingIdentity, identityError } from "./embedding-identity.js";

/** Largest number of texts in one request. */
export const LOCAL_INFERENCE_MAX_BATCH = 16;
/** Largest response body of one embeddings request. */
export const LOCAL_INFERENCE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;
const CLASSES = new Set(["interactive", "capture", "background"]);

/** @param {string} code Closed code of the instance runtime. @returns {Error} Error with `.code` EMBEDDER_UNAVAILABLE and `.reason`. */
function unavailable(code) {
  return Object.assign(identityError("EMBEDDER_UNAVAILABLE", `local-inference embedding unavailable: ${code}`), { reason: code });
}

/**
 * Embedding provider on the shared inference instance.
 */
export class LocalInferenceEmbeddingProvider {
  /**
   * @param {{profile: object, requestTimeoutMs?: number, cls?: "interactive"|"capture"|"background", registry?: {current: () => object|null},
   *   logger?: object, embeddingCacheEnabled?: boolean, cacheMaxEntries?: number, cacheTtlMs?: number, embeddingCachePersist?: boolean,
   *   embeddingCachePersistDebug?: boolean, embeddingCacheCoalesce?: boolean, embeddingCacheMetrics?: boolean, embeddingCacheScope?: string,
   *   embeddingCacheMaxBytes?: number, cacheBasePath?: string}} cfg
   *   profile is a normalised profile (lib/local-inference/profiles.js); cls is the default request class (a call with
   *   purpose "reembedding" always runs as background).
   */
  constructor(cfg = {}) {
    const profile = cfg.profile;
    if (!profile || typeof profile !== "object" || typeof profile.id !== "string") throw new TypeError("local-inference embedding provider needs a profile");
    this.id = "local-inference";
    this.profile = profile;
    this.model = profile.model;
    this.dim = profile.dimensions;
    this.fingerprintId = profileFingerprintId(profile);
    this.requestTimeoutMs = Number.isFinite(Number(cfg.requestTimeoutMs)) && Number(cfg.requestTimeoutMs) >= 1000
      ? Math.floor(Number(cfg.requestTimeoutMs)) : DEFAULT_TIMEOUT_MS;
    this.defaultClass = CLASSES.has(cfg.cls) ? cfg.cls : null;
    this.logger = cfg.logger;
    this._registry = cfg.registry ?? defaultRegistry;
    this._isShutdown = false;
    this._shutdownPromise = null;
    this.identity = embeddingIdentity(fingerprintForProfile(profile));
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

  /** @returns {number} Vector width of the profile. */
  dimensions() {
    return this.dim;
  }

  /** Request class of one call: reembedding is background, otherwise the configured class or the purpose's default. */
  _classFor(purpose, options) {
    if (options?.purpose === "reembedding") return "background";
    if (CLASSES.has(options?.cls)) return options.cls;
    if (this.defaultClass) return this.defaultClass;
    return purpose === "query" ? "interactive" : "capture";
  }

  /** One request of at most LOCAL_INFERENCE_MAX_BATCH texts. Vectors are checked before they leave this method. */
  async _requestBatch(texts, purpose, cls, signal) {
    throwIfAborted(signal, "embedding aborted");
    if (this._isShutdown) throw unavailable("shutdown");
    const runtime = this._registry.current?.() ?? null;
    if (!runtime || typeof runtime.requestJson !== "function") throw unavailable("no-runtime");
    const input = texts.map(text => applyProfilePrefix(this.profile, purpose, text));
    let conformed = null;
    let mismatch = false;
    // Shape, width and finiteness of every vector. Returns true, false (shape) or the closed code the instance books.
    const check = (body) => {
      conformed = null;
      const rows = parseEmbeddingResponse(body, input.length);
      if (!rows) return false;
      const vectors = [];
      for (const row of rows) {
        const checked = conformEmbeddingVector(row, this.profile);
        if (!checked.ok) {
          mismatch = true;
          return checked.code;
        }
        vectors.push(checked.vector);
      }
      conformed = vectors;
      return true;
    };
    const result = await runtime.requestJson("embeddingTarget", {
      need: "embeddings",
      fingerprintId: this.fingerprintId,
      path: "/v1/embeddings",
      body: ({ model }) => ({ ...(model ? { model } : {}), input, encoding_format: "float" }),
      timeoutMs: this.requestTimeoutMs,
      maxBytes: LOCAL_INFERENCE_MAX_RESPONSE_BYTES,
      cls,
      signal,
      // The instance books a bad vector against the endpoint (and may try the next endpoint of the same profile).
      validate: check,
    });
    // A runtime that does not run `validate` still gets the same check.
    if (result?.ok && !conformed && check(result.body) !== true) {
      throw mismatch ? identityError("EMBEDDING_IDENTITY_MISMATCH", "local-inference vector does not match the profile (dimension or non-finite value)") : unavailable("invalid-response");
    }
    if (result?.ok && conformed) return conformed;
    const code = result?.code ?? "no-candidate";
    if (code === "aborted") {
      throwIfAborted(signal, "embedding aborted");
      throw Object.assign(new Error("embedding aborted"), { name: "AbortError", code: "EMBEDDING_ABORTED" });
    }
    if (mismatch || code === "dimension-mismatch") {
      throw identityError("EMBEDDING_IDENTITY_MISMATCH", "local-inference vector does not match the profile (dimension or non-finite value)");
    }
    throw unavailable(code);
  }

  async _compute(texts, purpose, options) {
    const cls = this._classFor(purpose, options);
    const vectors = [];
    for (let start = 0; start < texts.length; start += LOCAL_INFERENCE_MAX_BATCH) {
      vectors.push(...await this._requestBatch(texts.slice(start, start + LOCAL_INFERENCE_MAX_BATCH), purpose, cls, options.signal));
    }
    return vectors;
  }

  async _embedForPurpose(texts, purpose, options = {}) {
    throwIfAborted(options.signal, "embedding aborted");
    if (this._isShutdown) throw unavailable("shutdown");
    const input = Array.isArray(texts) ? texts : [texts];
    if (input.length === 0) return [];
    if (!this._cache) return this._compute(input, purpose, options);
    // The purpose is part of the key (the prefix differs); the cache caches by raw text.
    return raceAbort(this._cache.getMany(input, {
      provider: this.id,
      model: `${this.model}:${purpose}`,
      dimensions: this.dim,
      agentId: options.agentId,
      persist: options.persist !== false,
    }, missing => this._compute(missing, purpose, { ...options, signal: undefined })), options.signal, "embedding aborted");
  }

  /**
   * Embed passages. Accepts (texts, retries, options) and (texts, options); retries are ignored (the instance fails over once itself).
   * @param {string|string[]} texts Texts.
   * @param {number|object} [retries] Ignored count, or the options.
   * @param {{signal?: AbortSignal, agentId?: string, persist?: boolean, purpose?: string, cls?: string}} [options] Call options.
   * @returns {Promise<number[][]>} One vector per text.
   */
  embedBatch(texts, retries, options) {
    const opts = retries && typeof retries === "object" ? retries : options ?? {};
    return this._embedForPurpose(texts, "passage", opts);
  }

  async embedRaw(text, purpose = "passage", _retries = 3, options = {}) {
    const [vector] = await this._embedForPurpose([text], purpose === "query" ? "query" : "passage", options);
    return vector;
  }

  /** @param {string} text Query text. @param {object} [options] Call options. @returns {Promise<number[]>} Vector. */
  embedQuery(text, options) {
    return this.embedRaw(text, "query", 3, options);
  }

  /** @param {string} text Passage text. @param {object} [options] Call options. @returns {Promise<number[]>} Vector. */
  embedPassage(text, options) {
    return this.embedRaw(text, "passage", 3, options);
  }

  /** @param {string} text Passage text. @param {object} [options] Call options. @returns {Promise<number[]>} Vector. */
  embed(text, options) {
    return this.embedPassage(text, options);
  }

  /** Close the provider-owned cache. The shared instance runtime is not the provider's and stays up. */
  async shutdown() {
    if (this._shutdownPromise) return this._shutdownPromise;
    this._isShutdown = true;
    this._shutdownPromise = (async () => {
      await this._cache?.close?.({ final: true });
    })();
    return this._shutdownPromise;
  }
}
