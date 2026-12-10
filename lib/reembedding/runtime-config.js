import { normalizeEmbeddingFingerprint } from "./fingerprint.js";
import { pinnedLocalModelProfile } from "../providers/local-model-artifacts.js";

const ENV_ID_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function validatedSecretRef(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid embedding SecretRef");
  if (Object.keys(value).sort().join(",") !== "id,provider,source") throw new Error("invalid embedding SecretRef fields");
  if (!["env", "store", "file", "exec"].includes(value.source)) throw new Error("invalid embedding SecretRef source");
  if (typeof value.provider !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(value.provider)) {
    throw new Error("invalid embedding SecretRef provider");
  }
  if (typeof value.id !== "string" || !value.id || value.id.length > 256) throw new Error("invalid embedding SecretRef id");
  return Object.freeze(structuredClone(value));
}

/**
 * A fingerprint stores prompts trimmed ("task: search result | query:"), the models are trained on the prompt with its separating
 * space. Hand the provider the canonical prompt of the pinned model when the stored one is that prompt without its edge spaces.
 */
function canonicalPrefix(model, key, stored) {
  if (typeof stored !== "string") return stored;
  const profile = pinnedLocalModelProfile(model);
  const canonical = key === "queryPrefix" ? profile?.queryPrefix ?? "query: " : profile?.passagePrefix ?? "passage: ";
  return stored === canonical.trim() ? canonical : stored;
}

/** Return a persistable credential reference without ever projecting literal key material. */
export function redactedEmbeddingSecretRef(config = {}) {
  if (config.provider === "local-transformers") return null;
  if (config.apiKey && typeof config.apiKey === "object") return validatedSecretRef(config.apiKey);
  if (typeof config.apiKeyEnv === "string" && ENV_ID_RE.test(config.apiKeyEnv)) {
    return Object.freeze({ source: "env", provider: "default", id: config.apiKeyEnv });
  }
  if (typeof config.apiKey === "string") {
    const match = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(config.apiKey.trim());
    return match
      ? Object.freeze({ source: "env", provider: "default", id: match[1] })
      : null;
  }
  if (config.apiKey === undefined || config.apiKey === null) {
    return Object.freeze({ source: "env", provider: "default", id: "OPENAI_API_KEY" });
  }
  return null;
}

/** Convert an effective provider config into the immutable active vector-space fingerprint. */
export function embeddingFingerprintFromNormalizedConfig(config = {}) {
  if (config.provider === "local-transformers") {
    const profile = pinnedLocalModelProfile(config.model, config.local?.dtype === undefined ? {} : { dtype: config.local.dtype });
    if (!profile) throw new Error(`local embedding model is not pinned: ${String(config.model)}`);
    if (profile.role !== "embedding") {
      throw new Error(`local model is not a pinned embedding model: ${profile.model}`);
    }
    if (config.local?.revision !== profile.revision) {
      throw new Error(`local embedding revision is not pinned for ${profile.model}`);
    }
    return normalizeEmbeddingFingerprint({
      provider: config.provider,
      model: config.model,
      revision: profile.revision,
      dimensions: config.dimensions,
      ...(config.local.queryPrefix ? { queryPrefix: config.local.queryPrefix } : {}),
      ...(config.local.passagePrefix ? { passagePrefix: config.local.passagePrefix } : {}),
      pooling: "mean",
      normalize: true,
      prefixScheme: JSON.stringify([config.local.queryPrefix ?? "", config.local.passagePrefix ?? "", "mean", config.local.maxTokens ?? null]),
      ...(config.local.maxTokens !== undefined ? { tokenCap: config.local.maxTokens } : {}),
      ...(profile.dtype ? { dtype: profile.dtype } : {}),
    }, profile.artifacts.map(({ path, sha256 }) => ({ path, sha256 })));
  }
  return normalizeEmbeddingFingerprint({
    provider: config.provider,
    model: config.model,
    dimensions: config.dimensions,
    ...(config.revision !== undefined ? { revision: config.revision } : {}),
    ...(config.normalization !== undefined ? { normalization: config.normalization } : {}),
    ...(config.dtype !== undefined ? { dtype: config.dtype } : {}),
    ...(config.prefixScheme !== undefined ? { prefixScheme: config.prefixScheme } : {}),
    ...(config.instruction !== undefined ? { instruction: config.instruction } : {}),
    ...(config.baseUrl ? { endpoint: config.baseUrl } : {}),
  }, []);
}

/** Project one validated migration selection into PLUR1BUS' closed embedding config. */
export function embeddingConfigFromSelection(selection = {}, current = {}) {
  const fingerprint = selection.fingerprint;
  if (!fingerprint || typeof fingerprint !== "object" || Array.isArray(fingerprint)) {
    throw new Error("embedding selection fingerprint is required");
  }
  const shared = {
    provider: fingerprint.provider,
    dimensions: fingerprint.dimensions,
    ...(selection.secretRef ? { apiKey: structuredClone(selection.secretRef) } : {}),
    ...(current.fallback ? { fallback: structuredClone(current.fallback) } : {}),
  };
  if (fingerprint.provider === "local-transformers") {
    return {
      ...shared,
      local: {
        model: fingerprint.model,
        dimensions: fingerprint.dimensions,
        revision: fingerprint.revision,
        ...(fingerprint.queryPrefix ? { queryPrefix: canonicalPrefix(fingerprint.model, "queryPrefix", fingerprint.queryPrefix) } : {}),
        ...(fingerprint.passagePrefix ? { passagePrefix: canonicalPrefix(fingerprint.model, "passagePrefix", fingerprint.passagePrefix) } : {}),
        // Only a dtype other than the model's pinned default is a choice worth recording.
        ...(fingerprint.dtype && fingerprint.dtype !== pinnedLocalModelProfile(fingerprint.model)?.dtype ? { dtype: fingerprint.dtype } : {}),
        ...(current.local?.cacheDir ? { cacheDir: current.local.cacheDir } : {}),
      },
    };
  }
  return {
    ...shared,
    model: fingerprint.model,
    ...(fingerprint.endpoint ? { baseUrl: fingerprint.endpoint } : {}),
  };
}

// Keys of the embedding block that identify the vector space (the selection owns them); every other key is an option
// of the operator's and survives a switch (requestTimeoutMs, encodingFormat, cleanText, routes, rrfK, fallback ...).
const IDENTITY_KEYS = Object.freeze([
  "provider", "model", "baseUrl", "dimensions", "apiKey", "apiKeyRef", "apiKeyEnv",
  "revision", "normalization", "dtype", "prefixScheme", "instruction",
]);
const LOCAL_IDENTITY_KEYS = Object.freeze(["model", "dimensions", "revision", "queryPrefix", "passagePrefix", "dtype"]);
const REMOTE_FINGERPRINT_KEYS = Object.freeze(["revision", "normalization", "dtype", "prefixScheme", "instruction"]);

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/**
 * 7.27.0: merge a selection into the current embedding block. The selection's vector-space keys replace the old ones;
 * all other options stay (and a local `cacheDir`, `maxBatchSize`, `maxTokens` stays under `local`).
 * @param {object} selection Validated migration selection (fingerprint, optional secretRef).
 * @param {object} [current] The embedding block as it is in the config file now.
 * @returns {object} The new embedding block.
 */
export function mergeEmbeddingSelection(selection = {}, current = {}) {
  const base = isRecord(current) ? current : {};
  const projected = embeddingConfigFromSelection(selection, base);
  const merged = {};
  for (const [key, value] of Object.entries(base)) {
    if (!IDENTITY_KEYS.includes(key) && key !== "local") merged[key] = structuredClone(value);
  }
  Object.assign(merged, projected);
  const fingerprint = selection.fingerprint;
  const localTarget = fingerprint.provider === "local-transformers";
  // `local.maxTokens` is part of a local vector space (the fingerprint's token cap): only the selection may set it.
  const localIdentity = localTarget ? [...LOCAL_IDENTITY_KEYS, "maxTokens"] : LOCAL_IDENTITY_KEYS;
  const keptLocal = {};
  if (isRecord(base.local)) {
    for (const [key, value] of Object.entries(base.local)) {
      if (!localIdentity.includes(key)) keptLocal[key] = structuredClone(value);
    }
  }
  if (localTarget) {
    if (fingerprint.tokenCap !== undefined) keptLocal.maxTokens = fingerprint.tokenCap;
    merged.local = { ...keptLocal, ...projected.local };
  } else {
    for (const key of REMOTE_FINGERPRINT_KEYS) {
      if (fingerprint[key] !== undefined && fingerprint[key] !== null) merged[key] = fingerprint[key];
    }
    if (Object.keys(keptLocal).length) merged.local = keptLocal;
    else delete merged.local;
  }
  return merged;
}

const READ_ABORT = Symbol("plur1bus.reembedding.configRead");

/**
 * 7.27.0: read the selection from the config FILE (not `runtime.config.current()`, which may lag behind a write). Uses the
 * official mutation API with a mutate callback that records the draft and then aborts, so nothing is written.
 * @returns {(() => Promise<{generation: string|null}|undefined>)|null} Reader; resolves `undefined` when the host never ran the callback.
 */
export function createOpenClawEmbeddingSelectionReader({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  let mutateConfigFile;
  try {
    mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  } catch {
    // A restricted registration (cli-metadata, setup-only) makes `api.runtime` throw on access: no reader there.
    return null;
  }
  if (typeof mutateConfigFile !== "function") return null;
  return async () => {
    let captured;
    try {
      await mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS reads the persisted embedding selection" },
        mutate(draft) {
          const config = draft?.plugins?.entries?.[pluginId]?.config;
          captured = { generation: isRecord(config) && isRecord(config.reembedding) ? config.reembedding.activeGeneration ?? null : null };
          throw READ_ABORT;
        },
      });
    } catch (error) {
      if (captured === undefined) throw error;
    }
    return captured;
  };
}

/** Build an official OpenClaw config mutator for an atomic embedding-generation selection. */
export function createOpenClawEmbeddingSelectionMutator({
  api,
  pluginId = "memory-lancedb-namespaced",
} = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for reembedding");
  }
  return async (selection = {}) => mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new Error("active PLUR1BUS config entry is unavailable");
      }
      const current = entry.config && typeof entry.config === "object" && !Array.isArray(entry.config)
        ? entry.config
        : {};
      const next = {
        ...current,
        embedding: mergeEmbeddingSelection(selection, current.embedding || {}),
      };
      if (selection.generation === null) {
        delete next.reembedding;
      } else {
        if (typeof selection.generation !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(selection.generation)) {
          throw new Error("invalid embedding selection generation");
        }
        if (typeof selection.fingerprintId !== "string" || !/^embedding:v1:sha256:[a-f0-9]{64}$/.test(selection.fingerprintId)) {
          throw new Error("invalid embedding selection fingerprint id");
        }
        next.reembedding = {
          activeGeneration: selection.generation,
          fingerprintId: selection.fingerprintId,
          dimensions: selection.fingerprint.dimensions,
        };
      }
      entry.config = next;
      return Object.freeze({ generation: selection.generation, fingerprintId: selection.fingerprintId });
    },
  });
}

/**
 * The constructor options of the local embedding provider that serves one migration target fingerprint: its pinned model,
 * revision, width, prompts and, for a model that pins several, the dtype variant. `null` when the fingerprint is not a pinned
 * local embedding model (the caller must refuse it).
 * @param {object} fingerprint Normalized embedding fingerprint with `provider: "local-transformers"`.
 */
export function localEmbeddingOptionsFromFingerprint(fingerprint = {}) {
  const profile = pinnedLocalModelProfile(fingerprint.model, fingerprint.dtype === undefined ? {} : { dtype: fingerprint.dtype });
  if (!profile || profile.revision !== fingerprint.revision) return null;
  const base = pinnedLocalModelProfile(fingerprint.model);
  return {
    model: fingerprint.model,
    revision: fingerprint.revision,
    dimensions: fingerprint.dimensions,
    queryPrefix: canonicalPrefix(fingerprint.model, "queryPrefix", fingerprint.queryPrefix),
    passagePrefix: canonicalPrefix(fingerprint.model, "passagePrefix", fingerprint.passagePrefix),
    ...(fingerprint.dtype && fingerprint.dtype !== base?.dtype ? { dtype: fingerprint.dtype } : {}),
  };
}
