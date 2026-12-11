/**
 * lib/local-inference/profiles.js: embedding profiles of the shared inference instance.
 *
 * A profile fixes everything that decides the vector space: model, backend, dimension,
 * dtype, pooling, normalisation, prefixes, token cap and the SHA-256 of the model file.
 * The logical fingerprint is built from the profile only, never from a URL or a port
 * (spec 4.3, security rule 11). 7.27.0 ships no built-in profile with a hash; the
 * administrator defines one (`instance profile add`).
 */
import { embeddingFingerprintId, normalizeEmbeddingFingerprint } from "../reembedding/fingerprint.js";
import { CUSTOM_MODEL_RE } from "../decision/endpoint-policy.js";
import { isLiteRtModelName } from "./litert-model-name.js";

/** Embedding profiles shipped with the plugin. Empty on purpose: no pinned GGUF embedding model exists yet. */
export const BUILTIN_EMBEDDING_PROFILES = Object.freeze([]);

/** Profile id rule. */
export const PROFILE_ID_RE = /^[a-z][a-z0-9._-]{0,47}$/;
export const PROFILE_POOLING = Object.freeze(["mean", "cls", "last", "none", "rank"]);
export const PROFILE_NORMALIZATION = Object.freeze(["l2", "none"]);
export const PROFILE_BACKENDS = Object.freeze(["llama-server", "litert-lm", "other"]);
export const MAX_PROFILE_DIMENSIONS = 16_384;
const SHA256_RE = /^[a-f0-9]{64}$/;
const PREFIX_MAX = 256;
const REVISION_RE = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,127}$/;
const KEYS = new Set(["id", "model", "backend", "dimensions", "dtype", "pooling", "normalization", "queryPrefix",
  "passagePrefix", "tokenCap", "artifactSha256", "mrl", "canary", "revision", "media"]);
const MEDIA_MODALITY_LIST = ["image", "audio"];
const PREPROCESSING_FORMATS = { imageFormat: ["jpeg", "png"], audioFormat: ["wav"] };
const PREPROCESSING_RANGES = { imageMaxEdgePx: [64, 8192], audioSampleRate: [8000, 96000], audioChannels: [1, 2] };

const fail = (path, message) => { throw new TypeError(`${path}: ${message}`); };

/**
 * Validate one profile and return it frozen with defaults applied.
 * @param {unknown} raw Profile as configured.
 * @param {string} [path] Config path for error messages.
 * @returns {Readonly<object>} Profile {id, model, backend, dimensions, dtype, pooling, normalization, queryPrefix, passagePrefix,
 *   tokenCap|null, artifactSha256, mrl, canary: {minCosine, vector|null}, revision|undefined}.
 * @throws {TypeError} For any invalid value; the message names the path, never a secret.
 */
export function normalizeProfile(raw, path = "embeddingProfiles[]") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(path, "must be an object");
  for (const key of Object.keys(raw)) if (!KEYS.has(key)) fail(path, `unknown key ${key}`);
  if (typeof raw.id !== "string" || !PROFILE_ID_RE.test(raw.id)) fail(path, "id must match ^[a-z][a-z0-9._-]{0,47}$");
  const backend = raw.backend ?? "llama-server";
  if (!PROFILE_BACKENDS.includes(backend)) fail(path, "backend must be llama-server, litert-lm or other");
  // Only a LiteRT-LM profile may carry the backend suffix ("<id>,cpu"); it enters the fingerprint through the model name.
  const modelOk = typeof raw.model === "string" && (backend === "litert-lm" ? isLiteRtModelName(raw.model) : CUSTOM_MODEL_RE.test(raw.model.trim()));
  if (!modelOk) fail(path, "model is invalid");
  if (!Number.isSafeInteger(raw.dimensions) || raw.dimensions < 1 || raw.dimensions > MAX_PROFILE_DIMENSIONS) fail(path, "dimensions must be an integer of 1 to 16384");
  const dtype = raw.dtype ?? "float32";
  if (typeof dtype !== "string" || !/^[A-Za-z0-9._-]{1,32}$/.test(dtype)) fail(path, "dtype is invalid");
  const pooling = raw.pooling ?? "mean";
  if (!PROFILE_POOLING.includes(pooling)) fail(path, `pooling must be one of ${PROFILE_POOLING.join(", ")}`);
  const normalization = raw.normalization ?? "l2";
  if (!PROFILE_NORMALIZATION.includes(normalization)) fail(path, "normalization must be l2 or none");
  const prefix = (name) => {
    const value = raw[name] ?? "";
    if (typeof value !== "string" || value.length > PREFIX_MAX) fail(path, `${name} must be a string of at most ${PREFIX_MAX} characters`);
    return value;
  };
  const queryPrefix = prefix("queryPrefix");
  const passagePrefix = prefix("passagePrefix");
  let tokenCap = null;
  if (raw.tokenCap !== undefined && raw.tokenCap !== null) {
    if (!Number.isSafeInteger(raw.tokenCap) || raw.tokenCap < 1 || raw.tokenCap > 1_048_576) fail(path, "tokenCap must be an integer of 1 to 1048576");
    tokenCap = raw.tokenCap;
  }
  const sha = typeof raw.artifactSha256 === "string" ? raw.artifactSha256.trim().toLowerCase() : "";
  if (!SHA256_RE.test(sha)) fail(path, "artifactSha256 must be 64 hex characters");
  if (raw.mrl !== undefined && typeof raw.mrl !== "boolean") fail(path, "mrl must be a boolean");
  let revision;
  if (raw.revision !== undefined) {
    if (typeof raw.revision !== "string" || !REVISION_RE.test(raw.revision)) fail(path, "revision is invalid");
    revision = raw.revision;
  }
  const canaryRaw = raw.canary ?? {};
  if (!canaryRaw || typeof canaryRaw !== "object" || Array.isArray(canaryRaw)) fail(path, "canary must be an object");
  for (const key of Object.keys(canaryRaw)) if (key !== "minCosine" && key !== "vector") fail(path, `unknown canary key ${key}`);
  const minCosine = canaryRaw.minCosine ?? 0.98;
  if (typeof minCosine !== "number" || !Number.isFinite(minCosine) || minCosine <= 0 || minCosine > 1) fail(path, "canary.minCosine must be a number above 0 and at most 1");
  let vector = null;
  if (canaryRaw.vector !== undefined && canaryRaw.vector !== null) {
    if (!Array.isArray(canaryRaw.vector) || canaryRaw.vector.length !== raw.dimensions
      || !canaryRaw.vector.every(Number.isFinite)) fail(path, "canary.vector must hold exactly `dimensions` finite numbers");
    vector = Object.freeze([...canaryRaw.vector]);
  }
  const media = raw.media === undefined ? undefined : normalizeProfileMedia(raw.media, `${path}.media`, raw.dimensions);
  const profile = Object.freeze({
    id: raw.id, model: raw.model.trim(), backend, dimensions: raw.dimensions, dtype, pooling, normalization, queryPrefix, passagePrefix,
    tokenCap, artifactSha256: sha, mrl: raw.mrl === true, canary: Object.freeze({ minCosine, vector }), ...(revision ? { revision } : {}),
    // Only present for a media profile: text profiles keep their exact shape and fingerprint.
    ...(media ? { media } : {}),
  });
  try {
    fingerprintForProfile(profile);
  } catch (error) {
    fail(path, error?.message || "profile cannot form a fingerprint");
  }
  return profile;
}

/**
 * Validate the `media` block of an embedding profile (spec v2 3.1, 7.7): the modalities the vector space covers, the fixed
 * preprocessing that produced the vectors and the optional per-modality canary. Every key is optional except `modalities`;
 * unknown keys are refused.
 * @param {unknown} raw The block as configured.
 * @param {string} path Config path for error messages.
 * @param {number} [dimensions] Width of the profile; with it a canary vector must have exactly this length.
 * @returns {Readonly<{modalities: ReadonlyArray<"image"|"audio">, preprocessing: Readonly<object>, canary?: Readonly<object>}>}
 *   Frozen block, modalities in image, audio order. `canary` is present only when configured: {image?, audio?}, each
 *   {vector: number[]|null, minCosine: number|null}. A minCosine of null (the default, tolerance not yet measured) means the
 *   canary can never pass, so the endpoint's media vectors stay "declared+probed" and no switch between endpoints happens.
 * @throws {TypeError} For any invalid value.
 */
export function normalizeProfileMedia(raw, path = "embeddingProfiles[].media", dimensions = undefined) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(path, "must be an object");
  for (const key of Object.keys(raw)) if (key !== "modalities" && key !== "preprocessing" && key !== "canary") fail(path, `unknown key ${key}`);
  const list = raw.modalities;
  if (!Array.isArray(list) || list.length === 0 || list.some(entry => !MEDIA_MODALITY_LIST.includes(entry)) || new Set(list).size !== list.length) {
    fail(path, "modalities must be a non-empty list of image, audio without duplicates");
  }
  const pre = raw.preprocessing ?? {};
  if (!pre || typeof pre !== "object" || Array.isArray(pre)) fail(path, "preprocessing must be an object");
  const out = {};
  for (const key of Object.keys(pre)) {
    if (Object.hasOwn(PREPROCESSING_RANGES, key)) {
      const [min, max] = PREPROCESSING_RANGES[key];
      if (!Number.isSafeInteger(pre[key]) || pre[key] < min || pre[key] > max) fail(path, `preprocessing.${key} must be an integer of ${min} to ${max}`);
    } else if (Object.hasOwn(PREPROCESSING_FORMATS, key)) {
      if (!PREPROCESSING_FORMATS[key].includes(pre[key])) fail(path, `preprocessing.${key} must be one of ${PREPROCESSING_FORMATS[key].join(", ")}`);
    } else {
      fail(path, `unknown preprocessing key ${key}`);
    }
  }
  // Canonical key order, so the same settings always serialise to the same string (it later feeds the fingerprint).
  for (const key of [...Object.keys(PREPROCESSING_RANGES), ...Object.keys(PREPROCESSING_FORMATS)].sort()) if (Object.hasOwn(pre, key)) out[key] = pre[key];
  const modalities = MEDIA_MODALITY_LIST.filter(modality => list.includes(modality));
  const canary = raw.canary === undefined ? undefined : normalizeMediaCanary(raw.canary, `${path}.canary`, modalities, dimensions);
  return Object.freeze({
    modalities: Object.freeze(modalities),
    preprocessing: Object.freeze(out),
    ...(canary ? { canary } : {}),
  });
}

function normalizeMediaCanary(raw, path, modalities, dimensions) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail(path, "must be an object");
  const out = {};
  for (const key of Object.keys(raw)) {
    if (!modalities.includes(key)) fail(path, `unknown or unused modality ${key}`);
    const entry = raw[key];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) fail(`${path}.${key}`, "must be an object");
    for (const field of Object.keys(entry)) if (field !== "vector" && field !== "minCosine") fail(`${path}.${key}`, `unknown key ${field}`);
    let minCosine = null;
    if (entry.minCosine !== undefined && entry.minCosine !== null) {
      if (typeof entry.minCosine !== "number" || !Number.isFinite(entry.minCosine) || entry.minCosine <= 0 || entry.minCosine > 1) {
        fail(`${path}.${key}`, "minCosine must be a number above 0 and at most 1");
      }
      minCosine = entry.minCosine;
    }
    let vector = null;
    if (entry.vector !== undefined && entry.vector !== null) {
      if (!Array.isArray(entry.vector) || entry.vector.length === 0 || !entry.vector.every(Number.isFinite)
        || (Number.isSafeInteger(dimensions) && entry.vector.length !== dimensions)) {
        fail(`${path}.${key}`, "vector must hold exactly `dimensions` finite numbers");
      }
      vector = Object.freeze([...entry.vector]);
    }
    out[key] = Object.freeze({ vector, minCosine });
  }
  return Object.freeze(out);
}

/**
 * Find a profile by id: the administrator's profiles first, then the built-in catalogue.
 * @param {{embeddingProfiles?: ReadonlyArray<object>}|null|undefined} config Normalised localInference config.
 * @param {string} id Profile id.
 * @returns {Readonly<object>|null} Frozen profile, or null.
 */
export function resolveProfile(config, id) {
  if (typeof id !== "string") return null;
  return (config?.embeddingProfiles ?? []).find(profile => profile.id === id)
    ?? BUILTIN_EMBEDDING_PROFILES.find(profile => profile.id === id) ?? null;
}

/**
 * Logical fingerprint of a profile. No endpoint, URL or port is part of it.
 * @param {object} profile Normalised profile.
 * @returns {Readonly<object>} Canonical embedding fingerprint (provider "local-inference", artifact "model").
 */
export function fingerprintForProfile(profile) {
  return normalizeEmbeddingFingerprint({
    provider: "local-inference",
    model: profile.model,
    backend: profile.backend,
    revision: profile.revision ?? profile.id,
    dimensions: profile.dimensions,
    dtype: profile.dtype,
    pooling: profile.pooling,
    normalization: profile.normalization,
    ...(profile.queryPrefix ? { queryPrefix: profile.queryPrefix } : {}),
    ...(profile.passagePrefix ? { passagePrefix: profile.passagePrefix } : {}),
    // A media profile adds its modalities and fixed preprocessing: another preprocessing is another vector space (spec V2-10).
    // A text profile keeps its exact four-element scheme and so its fingerprint id.
    prefixScheme: JSON.stringify(profile.media
      ? [profile.queryPrefix, profile.passagePrefix, profile.pooling, profile.tokenCap ?? null,
        { media: { modalities: profile.media.modalities, preprocessing: profile.media.preprocessing } }]
      : [profile.queryPrefix, profile.passagePrefix, profile.pooling, profile.tokenCap ?? null]),
    ...(profile.tokenCap ? { tokenCap: profile.tokenCap } : {}),
  }, [{ path: "model", sha256: profile.artifactSha256 }]);
}

/**
 * Fingerprint id of a profile (`embedding:v1:sha256:...`).
 * @param {object} profile Normalised profile.
 * @returns {string} Fingerprint id.
 */
export function profileFingerprintId(profile) {
  return embeddingFingerprintId(fingerprintForProfile(profile));
}

/**
 * Apply the profile's prefix for one purpose.
 * @param {object} profile Normalised profile.
 * @param {"query"|"passage"} purpose Embedding purpose.
 * @param {string} text Raw text.
 * @returns {string} Prefixed text.
 */
export function applyProfilePrefix(profile, purpose, text) {
  return `${purpose === "query" ? profile.queryPrefix : profile.passagePrefix}${text}`;
}

/** @param {ArrayLike<number>} vector @returns {number} Euclidean norm. */
export function vectorNorm(vector) {
  let sum = 0;
  for (let i = 0; i < vector.length; i += 1) sum += vector[i] * vector[i];
  return Math.sqrt(sum);
}

/**
 * Cosine similarity of two equally long vectors.
 * @param {ArrayLike<number>} a First vector.
 * @param {ArrayLike<number>} b Second vector.
 * @returns {number} Cosine, 0 when either has no length or the sizes differ.
 */
export function cosineSimilarity(a, b) {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i];
  const denom = vectorNorm(a) * vectorNorm(b);
  return denom > 0 ? dot / denom : 0;
}

/** Tolerated deviation of a vector norm from 1 when the profile says the server normalises. */
export const NORM_TOLERANCE = Object.freeze({ min: 0.99, max: 1.01 });

/**
 * Check and conform one server vector to a profile (spec 4.4, embeddings probe).
 * Length equals profile.dimensions (with mrl the server may return more: the vector is cut and
 * renormalised), every value is finite, and with normalization "l2" the norm is within
 * [0.99, 1.01]; otherwise it is L2-normalised on the client.
 * @param {unknown} raw Server vector.
 * @param {object} profile Normalised profile.
 * @returns {{ok: true, vector: number[], clientNormalized: boolean}|{ok: false, code: "invalid-response"|"dimension-mismatch"}}
 */
export function conformEmbeddingVector(raw, profile) {
  if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return { ok: false, code: "invalid-response" };
  let vector = Array.from(raw);
  if (!vector.every(value => typeof value === "number" && Number.isFinite(value))) return { ok: false, code: "invalid-response" };
  let cut = false;
  if (vector.length !== profile.dimensions) {
    if (!(profile.mrl === true && vector.length > profile.dimensions)) return { ok: false, code: "dimension-mismatch" };
    vector = vector.slice(0, profile.dimensions);
    cut = true;
  }
  let clientNormalized = false;
  if (profile.normalization === "l2") {
    const norm = vectorNorm(vector);
    if (!(norm > 0) || !Number.isFinite(norm)) return { ok: false, code: "invalid-response" };
    if (cut || norm < NORM_TOLERANCE.min || norm > NORM_TOLERANCE.max) {
      vector = vector.map(value => value / norm);
      clientNormalized = true;
    }
  }
  return { ok: true, vector, clientNormalized };
}
