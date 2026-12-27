/**
 * lib/providers/embedding-media-inference.js: media embeddings on the shared inference instance (PLUR1BUS 7.27.0, spec v2 7.2).
 *
 * Sibling of embedding-local-inference.js, which stays text-only. This provider holds a media profile (a profile with a `media`
 * block), never a URL: the endpoint is resolved at call time through the process registry, so a failover between hosts that
 * serve the same media space does not change the vector space. The space is the profile's media fingerprint; there is never a
 * fallback to another space.
 *
 * - `embedMedia` sends exactly one medium per request (batch 1; a medium is large and the endpoint is serial) in the wire format of
 *   media-probe.js and returns a checked vector.
 * - `embedText` puts a text into the same space (the query vector of a media arm).
 * - `probeMedia` embeds the fixed probe sample past the cache: whether the endpoint works for a modality right now.
 * - A byte-hash cache (in memory, bounded, LRU) avoids embedding the same bytes twice; identical in-flight requests share one
 *   call; errors and invalid vectors are never cached.
 *
 * It never throws for an unavailable endpoint: every call returns {ok: true, vector, cached} or {ok: false, code} with a code of
 * the closed set of the instance runtime (plus `unsupported-format`, `too-large`, `invalid-input`, `no-runtime`, `shutdown`).
 * Bytes, texts, vectors and credentials are never logged and never copied into a result.
 *
 * Only loaded behind the media gate; nothing imports it from a 7.26.2 path.
 */
import { createHash } from "node:crypto";
import {
  MEDIA_AUDIO_FORMATS, MEDIA_EMBEDDINGS_PATH, MEDIA_IMAGE_MIME, MEDIA_MAX_REQUEST_BYTES, mediaEmbeddingBody, mediaProbeInput, mediaTextBody, readMediaVector,
} from "../local-inference/media-probe.js";
import * as defaultRegistry from "../local-inference/registry.js";
import { applyProfilePrefix, profileFingerprintId } from "../local-inference/profiles.js";
import { safeDebug } from "../safe-logging.js";

/** Largest response body of one embeddings request. */
export const MEDIA_INFERENCE_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
/** Default and largest number of cached vectors. */
export const MEDIA_CACHE_DEFAULT_ENTRIES = 64;
export const MEDIA_CACHE_MAX_ENTRIES = 1000;
const DEFAULT_TIMEOUT_MS = 60_000;
const CLASSES = new Set(["interactive", "capture", "background"]);
const MODALITIES = ["image", "audio"];

const sha256 = value => createHash("sha256").update(value).digest("hex");

/**
 * Create the media embedding provider.
 * @param {{profile: object, registry?: {current: () => object|null}, logger?: object, requestTimeoutMs?: number,
 *   cacheMaxEntries?: number, cls?: "interactive"|"capture"|"background"}} cfg profile is a normalised profile with a `media`
 *   block (lib/local-inference/profiles.js). cacheMaxEntries is clamped to 0..1000 (0 turns the cache off). cls is the default
 *   request class (capture, background and interactive as in the instance queue).
 * @returns {{id: "local-inference-media", profile: object, model: string, fingerprintId: string, dimensions: () => number,
 *   modalities: () => string[], embedMedia: Function, probeMedia: Function, embedText: Function, stats: () => object, clear: () => void,
 *   shutdown: () => Promise<void>}}
 * @throws {TypeError} Without a media profile.
 */
export function createMediaEmbeddingProvider(cfg = {}) {
  const profile = cfg.profile;
  if (!profile || typeof profile !== "object" || typeof profile.id !== "string" || !profile.media) {
    throw new TypeError("media embedding provider needs a profile with a media block");
  }
  const registry = cfg.registry ?? defaultRegistry;
  const fingerprintId = profileFingerprintId(profile);
  const timeoutMs = Number.isFinite(Number(cfg.requestTimeoutMs)) && Number(cfg.requestTimeoutMs) >= 1000 ? Math.floor(Number(cfg.requestTimeoutMs)) : DEFAULT_TIMEOUT_MS;
  const requested = Number(cfg.cacheMaxEntries ?? MEDIA_CACHE_DEFAULT_ENTRIES);
  const maxEntries = Number.isFinite(requested) ? Math.max(0, Math.min(MEDIA_CACHE_MAX_ENTRIES, Math.floor(requested))) : MEDIA_CACHE_DEFAULT_ENTRIES;
  const defaultClass = CLASSES.has(cfg.cls) ? cfg.cls : "capture";
  const cache = new Map();
  const inflight = new Map();
  const counters = { hits: 0, misses: 0, coalesced: 0, requests: 0, failures: 0 };
  let closed = false;

  function remember(key, vector) {
    if (maxEntries === 0) return;
    cache.delete(key);
    cache.set(key, vector);
    while (cache.size > maxEntries) cache.delete(cache.keys().next().value);
  }

  /** One request to the instance; the vector is checked before it leaves. */
  async function request({ modality, body, cls, signal, failureKey }) {
    const runtime = registry.current?.() ?? null;
    if (!runtime || typeof runtime.requestJson !== "function") return { ok: false, code: "no-runtime" };
    let vector = null;
    let rejection = null;
    const check = (response) => {
      vector = null;
      const read = readMediaVector(response, profile);
      if (!read.ok) {
        rejection = read.code;
        // A closed code the instance books against the endpoint; false would mean a generic shape error.
        return read.code === "dimension-mismatch" ? "dimension-mismatch" : false;
      }
      vector = read.vector;
      return true;
    };
    counters.requests += 1;
    const result = await runtime.requestJson("mediaEmbedding", {
      need: "mediaEmbeddings", modality, fingerprintId, path: MEDIA_EMBEDDINGS_PATH, body, timeoutMs, maxBytes: MEDIA_INFERENCE_MAX_RESPONSE_BYTES,
      cls, signal, validate: check, failureKey,
    });
    // A runtime that does not run `validate` still gets the same check.
    if (result?.ok && !vector && check(result.body) !== true) return { ok: false, code: rejection ?? "invalid-response" };
    if (result?.ok && vector) return { ok: true, vector, endpointId: result.endpointId };
    counters.failures += 1;
    return { ok: false, code: result?.code ?? "no-candidate" };
  }

  /** Cache, coalescing and the call itself under one key. */
  async function cached(key, compute) {
    if (closed) return { ok: false, code: "shutdown" };
    const hit = cache.get(key);
    if (hit) {
      cache.delete(key);
      cache.set(key, hit);
      counters.hits += 1;
      return { ok: true, vector: [...hit], cached: true };
    }
    const running = inflight.get(key);
    if (running) {
      counters.coalesced += 1;
      const shared = await running;
      return shared.ok ? { ok: true, vector: [...shared.vector], cached: false, coalesced: true } : shared;
    }
    counters.misses += 1;
    const job = (async () => {
      const result = await compute();
      if (result.ok) remember(key, Object.freeze([...result.vector]));
      return result;
    })();
    inflight.set(key, job);
    try {
      const result = await job;
      return result.ok ? { ok: true, vector: result.vector, cached: false, endpointId: result.endpointId } : result;
    } catch (error) {
      // The compute path returns codes; an unexpected throw is booked as a transport failure and never cached.
      safeDebug(cfg.logger, "media-embedding", error, { scope: "embed" });
      return { ok: false, code: "transport" };
    } finally {
      inflight.delete(key);
    }
  }

  return {
    id: "local-inference-media",
    profile,
    model: profile.model,
    fingerprintId,
    /** @returns {number} Vector width of the profile. */
    dimensions: () => profile.dimensions,
    /** @returns {string[]} Modalities of the media space. */
    modalities: () => [...profile.media.modalities],
    /**
     * Embed one medium.
     * @param {{modality: "image"|"audio", bytes: Uint8Array|Buffer, mime?: string, format?: string,
     *   cls?: "interactive"|"capture"|"background", signal?: AbortSignal}} input mime for an image (image/jpeg or image/png),
     *   format for audio (wav, mp3 or flac; never ogg or opus, which the endpoint refuses and which need the ffmpeg switch).
     * @returns {Promise<{ok: true, vector: number[], cached: boolean, endpointId?: string}|{ok: false, code: string}>}
     */
    async embedMedia({ modality, bytes, mime = "image/jpeg", format = "wav", cls, signal } = {}) {
      if (!profile.media.modalities.includes(modality) || !MODALITIES.includes(modality)) return { ok: false, code: "invalid-input" };
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) return { ok: false, code: "invalid-input" };
      if (modality === "image" ? !MEDIA_IMAGE_MIME.includes(mime) : !MEDIA_AUDIO_FORMATS.includes(format)) return { ok: false, code: "unsupported-format" };
      // Base64 grows the body by a third; the cap is on what is sent.
      if (Math.ceil(bytes.byteLength / 3) * 4 > MEDIA_MAX_REQUEST_BYTES) return { ok: false, code: "too-large" };
      if (signal?.aborted) return { ok: false, code: "aborted" };
      const key = `${modality}|${modality === "image" ? mime : format}|${sha256(bytes)}`;
      return cached(key, () => request({
        modality, cls: CLASSES.has(cls) ? cls : defaultClass, signal, failureKey: sha256(key).slice(0, 32),
        body: ({ model }) => mediaEmbeddingBody({ model, modality, bytes, mime, format }),
      }));
    },
    /**
     * Embed the fixed probe sample of a modality, always with a request of its own. Tells a medium the endpoint cannot process from an
     * endpoint that is down or overloaded.
     * @param {{modality: "image"|"audio", cls?: "interactive"|"capture"|"background", signal?: AbortSignal}} input
     * @returns {Promise<{ok: true}|{ok: false, code: string}>}
     */
    async probeMedia({ modality, cls, signal } = {}) {
      if (!profile.media.modalities.includes(modality)) return { ok: false, code: "invalid-input" };
      if (closed) return { ok: false, code: "shutdown" };
      const result = await request({
        modality, cls: CLASSES.has(cls) ? cls : defaultClass, signal, failureKey: `probe:${modality}`,
        body: ({ model }) => mediaEmbeddingBody({ model, ...mediaProbeInput(modality) }),
      });
      return result.ok ? { ok: true } : result;
    },
    /**
     * Embed a text into the media space (the query vector of the media arm).
     * @param {string} text Raw text; the profile's prefix for the purpose is applied here.
     * @param {{purpose?: "query"|"passage", modality?: "image"|"audio", cls?: string, signal?: AbortSignal}} [options]
     *   modality names which candidate serves it (default: the first modality of the profile).
     * @returns {Promise<{ok: true, vector: number[], cached: boolean, endpointId?: string}|{ok: false, code: string}>}
     */
    async embedText(text, { purpose = "query", modality, cls, signal } = {}) {
      if (typeof text !== "string" || text.trim() === "") return { ok: false, code: "invalid-input" };
      const served = modality ?? profile.media.modalities[0];
      if (!profile.media.modalities.includes(served)) return { ok: false, code: "invalid-input" };
      if (signal?.aborted) return { ok: false, code: "aborted" };
      const input = applyProfilePrefix(profile, purpose === "passage" ? "passage" : "query", text);
      return cached(`text|${purpose}|${sha256(input)}`, () => request({
        modality: served, cls: CLASSES.has(cls) ? cls : "interactive", signal, failureKey: sha256(`text|${purpose}|${sha256(input)}`).slice(0, 32), body: ({ model }) => mediaTextBody({ model, text: input }),
      }));
    },
    /** @returns {{hits: number, misses: number, coalesced: number, requests: number, failures: number, entries: number}} Counters; no content. */
    stats: () => ({ ...counters, entries: cache.size }),
    /** Drop every cached vector. */
    clear: () => cache.clear(),
    /** Stop accepting calls and drop the cache. The shared instance runtime is not the provider's and stays up. */
    async shutdown() {
      closed = true;
      cache.clear();
    },
  };
}
