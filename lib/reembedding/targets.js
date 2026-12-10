import {
  EMBEDDING_PREPARATION_TARGETS,
  localEmbeddingPreparationTarget,
  pinnedLocalModelProfile,
} from "../providers/local-model-artifacts.js";
import { safeDebug } from "../safe-logging.js";
import { embeddingDimensionCapability } from "../providers/dimensions.js";
import { checkEmbeddingEndpoint } from "./endpoint-policy.js";
import { embeddingFingerprintId } from "./fingerprint.js";
import { embeddingFingerprintFromNormalizedConfig, redactedEmbeddingSecretRef } from "./runtime-config.js";

/**
 * 7.27.0: re-embedding targets by name. Turns a profile id or provider/model/dimensions into the
 * `{ fingerprint, secretRef }` target the planner needs, so nobody has to write a fingerprint by hand.
 */

const ENV_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPENAI_MODELS = Object.freeze(["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002"]);
const REMOTE_PROVIDERS = new Set(["openai", "openai-compatible"]);
const TARGET_FIELDS = Object.freeze(["profile", "provider", "model", "dimensions", "apiKeyEnv", "baseUrl"]);

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function remoteCatalog() {
  return OPENAI_MODELS.map((model) => {
    const capability = embeddingDimensionCapability({ provider: "openai", model });
    return Object.freeze({
      id: `openai-${model}`,
      kind: "remote",
      provider: "openai",
      model,
      defaultDimensions: capability.defaultDimensions,
      dimensionMode: capability.mode,
      dimensionPresets: Object.freeze([...capability.presets]),
      maxDimensions: capability.maxDimensions,
      apiKeyEnv: "OPENAI_API_KEY",
    });
  });
}

function localCatalog() {
  return EMBEDDING_PREPARATION_TARGETS.map((entry) => Object.freeze({
    id: entry.id,
    kind: "local",
    provider: "local-transformers",
    model: entry.model,
    dimensions: entry.dimensions,
    artifactBytes: entry.artifactBytes,
    ...(entry.license ? { license: entry.license } : {}),
    ...(entry.commercialUse === false ? { commercialUse: false } : {}),
  }));
}

/** True when the request names a target through the new by-name fields. */
export function hasNamedTarget(request) {
  return Boolean(request) && typeof request === "object" && TARGET_FIELDS.some((key) => request[key] !== undefined);
}

/**
 * List selectable targets, marking the one that is active.
 * @param {{activeFingerprint?: object}} [options] The active fingerprint, to flag the current choice.
 * @returns {{space: string, targets: object[]}} Catalog entries (local profiles per dimension, remote models with presets).
 */
export function listReembeddingTargets({ activeFingerprint } = {}) {
  const active = activeFingerprint ? embeddingFingerprintId(activeFingerprint) : null;
  const local = localCatalog().map((entry) => {
    let current = false;
    if (active) {
      try {
        current = resolveReembeddingTarget({ profile: entry.id }).fingerprintId === active;
      } catch (error) {
        safeDebug(null, "reembedding.target-current", error);
        current = false;
      }
    }
    return { ...entry, current };
  });
  const remote = remoteCatalog().map((entry) => ({
    ...entry,
    current: Boolean(activeFingerprint)
      && activeFingerprint.provider === entry.provider
      && activeFingerprint.model === entry.model,
  }));
  return { space: "text", targets: [...local, ...remote] };
}

function localTarget(entry) {
  const profile = pinnedLocalModelProfile(entry.model);
  if (!profile) throw coded("target_unknown", "embedding preparation profile is not pinned");
  const fingerprint = embeddingFingerprintFromNormalizedConfig({
    provider: "local-transformers",
    model: entry.model,
    dimensions: entry.dimensions,
    local: {
      revision: entry.revision,
      ...(profile.queryPrefix ? { queryPrefix: profile.queryPrefix } : {}),
      ...(profile.passagePrefix ? { passagePrefix: profile.passagePrefix } : {}),
    },
  });
  return { fingerprint };
}

function checkDimensions(provider, model, dimensions) {
  const capability = embeddingDimensionCapability({ provider, model });
  if (dimensions === undefined) {
    if (!capability.defaultDimensions) throw coded("target_dimensions_required", "dimensions are required for this model");
    return capability.defaultDimensions;
  }
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0) throw coded("target_dimensions_invalid", "dimensions must be a positive integer");
  if (capability.mode === "fixed" && dimensions !== capability.defaultDimensions) {
    throw coded("target_dimensions_invalid", `${model} has fixed ${capability.defaultDimensions} dimensions`);
  }
  if (capability.mode === "selectable" && (dimensions < capability.minDimensions || dimensions > capability.maxDimensions)) {
    throw coded("target_dimensions_invalid", `${model} supports ${capability.minDimensions} to ${capability.maxDimensions} dimensions`);
  }
  return dimensions;
}

function parseDimensions(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const number = typeof value === "string" && /^\d+$/.test(value.trim()) ? Number(value) : value;
  if (!Number.isSafeInteger(number) || number <= 0) throw coded("target_dimensions_invalid", "dimensions must be a positive integer");
  return number;
}

/**
 * Resolve a by-name target request into a plan target.
 * Accepts either `{profile, dimensions?}` or `{provider, model, dimensions?, apiKeyEnv?, baseUrl?}`.
 * An own endpoint (`baseUrl`) needs `provider: "openai-compatible"`, an explicit `apiKeyEnv` (the default OpenAI key is
 * never sent to another host) and passes the endpoint policy.
 * @param {object} request Target fields.
 * @returns {{target: object, fingerprintId: string, label: string, kind: string, warnings: string[]}} `target` is `{fingerprint, secretRef?}`.
 */
export function resolveReembeddingTarget(request = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) throw coded("target_invalid", "target request must be an object");
  const warnings = [];
  const dimensionsRequest = parseDimensions(request.dimensions);
  if (request.apiKeyEnv !== undefined && request.apiKeyEnv !== null && (typeof request.apiKeyEnv !== "string" || !ENV_ID_RE.test(request.apiKeyEnv))) {
    throw coded("target_api_key_env_invalid", "apiKeyEnv must be an environment variable name");
  }
  let provider = request.provider;
  let model = request.model;
  let dimensions = dimensionsRequest;
  let profileId = null;

  if (request.profile !== undefined) {
    if (typeof request.profile !== "string") throw coded("target_unknown", "profile must be a string");
    if (request.provider !== undefined || request.model !== undefined) {
      throw coded("target_ambiguous", "use either profile or provider/model, not both");
    }
    profileId = request.profile;
    const local = localEmbeddingPreparationTarget(profileId);
    if (local) {
      if (dimensions !== undefined && dimensions !== local.dimensions) {
        throw coded("target_dimensions_invalid", `profile ${profileId} has ${local.dimensions} dimensions; pick the profile of that size`);
      }
      provider = "local-transformers";
      model = local.model;
      dimensions = local.dimensions;
    } else {
      const remote = remoteCatalog().find((entry) => entry.id === profileId);
      if (!remote) throw coded("target_unknown", `unknown re-embedding profile: ${profileId}`);
      provider = remote.provider;
      model = remote.model;
    }
  }

  if (!REMOTE_PROVIDERS.has(provider) && provider !== "local-transformers") {
    throw coded("target_provider_unsupported", "provider must be local-transformers, openai or openai-compatible");
  }
  if (typeof model !== "string" || !model.trim() || model.length > 200) throw coded("target_model_required", "model is required");
  model = model.trim();

  if (provider === "local-transformers") {
    if (request.baseUrl !== undefined || (request.apiKeyEnv !== undefined && request.apiKeyEnv !== null)) {
      throw coded("target_ambiguous", "a local model takes neither baseUrl nor apiKeyEnv");
    }
    const sizes = EMBEDDING_PREPARATION_TARGETS.filter((entry) => entry.model === model);
    if (!sizes.length) throw coded("target_unknown", `local model is not a pinned embedding profile: ${model}`);
    const wanted = dimensions ?? embeddingDimensionCapability({ provider, model }).defaultDimensions;
    const entry = sizes.find((candidate) => candidate.dimensions === wanted);
    if (!entry) throw coded("target_dimensions_invalid", `${model} is pinned at ${sizes.map((s) => s.dimensions).join(", ")} dimensions`);
    if (entry.commercialUse === false) warnings.push(`${model} is licensed ${entry.license || "non-commercially"}; the operator must have accepted it`);
    return Object.freeze({
      ...resolved(localTarget(entry)),
      label: entry.id,
      kind: "local",
      warnings,
    });
  }

  let config;
  if (provider === "openai") {
    if (request.baseUrl !== undefined) throw coded("target_ambiguous", "baseUrl needs provider openai-compatible");
    dimensions = checkDimensions(provider, model, dimensions);
    config = { provider, model, dimensions, ...(request.apiKeyEnv ? { apiKeyEnv: request.apiKeyEnv } : {}) };
  } else {
    if (request.baseUrl === undefined) throw coded("target_endpoint_required", "openai-compatible needs baseUrl");
    const endpoint = checkEmbeddingEndpoint(request.baseUrl);
    if (!endpoint.ok) throw coded(endpoint.code, endpoint.message);
    if (!request.apiKeyEnv) {
      throw coded("target_api_key_env_required", "an own endpoint needs an explicit apiKeyEnv; the default OpenAI key is never sent to another host");
    }
    if (dimensions === undefined) throw coded("target_dimensions_required", "an own endpoint needs explicit dimensions");
    config = { provider, model, dimensions, baseUrl: endpoint.url, apiKeyEnv: request.apiKeyEnv };
    if (endpoint.scheme === "http") warnings.push("endpoint uses plain http on a private network; vectors and texts are not encrypted in transit");
  }
  const fingerprint = embeddingFingerprintFromNormalizedConfig(config);
  const secretRef = redactedEmbeddingSecretRef(config);
  return Object.freeze({
    ...resolved({ fingerprint, ...(secretRef ? { secretRef } : {}) }),
    label: profileId || `${provider}:${model}:${dimensions}`,
    kind: provider === "openai" ? "remote" : "endpoint",
    warnings,
  });
}

function resolved(target) {
  return { target: Object.freeze(target), fingerprintId: embeddingFingerprintId(target.fingerprint) };
}
