import { randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";

import {
  BGE_RERANKER_PROFILE,
  EMBEDDING_PREPARATION_TARGETS,
  JINA_RERANKER_PROFILE,
  localEmbeddingPreparationTarget,
  pinnedLocalModelProfile,
} from "../providers/local-model-artifacts.js";
import { RERANK_PRESETS, markRerankOwner, rerankEndpoint, splitRerankOwner } from "../providers/reranker-remote.js";
import { resolveEffectiveConfig } from "./config-contract.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { resolveReembeddingTarget } from "../reembedding/targets.js";
import { embeddingFingerprintFromNormalizedConfig } from "../reembedding/runtime-config.js";
import { isPartitionId } from "./control-ui-compaction.js";
import { agentConfigKey, agentConfigValue, hostAgentId, validFeatureModelRequest } from "../featureModels.js";
import { validKnowledgeCap } from "../knowledge-update-budget.js";
import { projectChatModels, validChatModelRequest } from "../chat-model.js";
import { COMPACTION_MODEL_UNSUPPORTED } from "../conversation-compaction-model.js";
import { TEMPERAMENT_DENIED, normalizeTemperamentRequest } from "../agent-temperament.js";
import { EXPERIENCE_DENIED, EXPERIENCE_GUARDED } from "./experience-levels.js";
import { normalizeExperienceRequest } from "./experience-webui.js";
import { dashboardSetting, parseSettingValue } from "../dashboard-settings.js";
import { describeError, describeText } from "../log-redact.js";
import { validateInput } from "../input-limits.js";
export { createSettingMutator } from "../dashboard-settings.js";
export { createFeatureModelMutator } from "../featureModels.js";
export { createChatModelMutator } from "../chat-model.js";
export { createCompactionModelMutator, createPendingCompactionModels } from "../conversation-compaction-model.js";
export { createTemperamentMutator } from "../agent-temperament.js";
export { createExperienceMutator } from "./experience-levels.js";

/**
 * Write surface for the operator dashboard.
 *
 * The tab is read-only unless an operator opts in through
 * `controlUi.writeActions`, because a page that can change the running
 * configuration is a different security posture from one that cannot. The
 * modes are deliberately coarse:
 *
 * - `off` (default): no forms are rendered, the descriptor asks for read scope
 *   only, and the page behaves exactly as it did before this surface existed.
 * - `reranker`: the reranking choice becomes switchable. That is a pure runtime
 *   choice with no data migration and it is reversible in one click.
 * - `all`: additionally exposes the embedding target and the re-embedding
 *   migration steps. Those move data and are gated further below.
 *
 * Every mutating request must carry a single-use form token. The plugin-tab
 * cookie the host mints is `SameSite=None`, so a cross-site form post would
 * otherwise arrive with valid credentials.
 */
export const CONTROL_UI_WRITE_MODES = Object.freeze(["off", "reranker", "all"]);
export const CONTROL_UI_FORM_TOKEN_FIELD = "form_token";
export const CONTROL_UI_ACTION_FIELD = "action";
const MAX_FORM_BYTES = 4096;

const RERANKER_KEY_FIELDS = Object.freeze(["apiKey", "apiKeyRef", "apiKeyEnv"]);

/** Re-embedding steps: operator.admin only, on every path (RPC, form, write layer). */
export const REEMBEDDING_ACTIONS = Object.freeze([
  "reembedding.plan",
  "reembedding.apply",
  "reembedding.resume",
  "reembedding.switch",
  "reembedding.rollback",
  // 7.27.0: target by name, estimate, background copy and job control. Each needs the
  // capability behind it in `deps` and answers denied_action without it.
  "reembedding.estimate",
  "reembedding.run",
  "reembedding.pause",
  "reembedding.cancel",
  "reembedding.discard",
  "reembedding.switchback",
  // 7.27.0: Neo vector step, catch-up delta and generation cleanup (admin only, capability-gated).
  "reembedding.neorun",
  "reembedding.neopause",
  "reembedding.neoskip",
  "reembedding.catchup",
  "reembedding.cleanup",
  // 7.27.0: per-host data-egress acknowledgement for targets with their own address.
  "reembedding.egress.ack",
  "reembedding.egress.revoke",
]);

/**
 * Decision-model actions that need operator.admin: the address, key reference
 * and egress acknowledgement of the custom provider. The provider itself is
 * chosen with reminderDecision.switch (operator.write), and only among
 * providers that are already set up.
 */
export const DECISION_ADMIN_ACTIONS = Object.freeze([
  "decision.custom.set",
  "decision.custom.clear",
  "decision.egress.ack",
  "decision.egress.revoke",
]);

/**
 * Actions of the shared local inference instance (7.27.0). All of them need operator.admin: they change addresses
 * the memory texts are sent to, start and stop processes and download files. They never appear in the write tier,
 * and the dashboard sends them only when `controlUi.writeActions` is "all". Key names stay in the CLI and the file.
 */
export const INSTANCE_ADMIN_ACTIONS = Object.freeze([
  "instance.use",
  "instance.add",
  "instance.remove",
  "instance.probe",
  "instance.egress.ack",
  "instance.egress.revoke",
  "instance.install",
  "instance.cancel",
  "instance.uninstall",
  "instance.start",
  "instance.stop",
  "instance.restart",
]);

/** The closed set of reranking choices the dashboard may write. */
export const RERANKER_CHOICES = Object.freeze([
  Object.freeze({
    id: "local-bge",
    label: "Local BGE",
    detail: "Multilingual, bundled, no API key. The free default.",
    provider: "local-transformers",
    model: BGE_RERANKER_PROFILE.model,
    revision: BGE_RERANKER_PROFILE.revision,
    needsKey: false,
  }),
  Object.freeze({
    id: "local-jina",
    label: "Local JinaAI",
    detail: "Multilingual Jina reranker v2, runs locally, no API key. Downloaded and hash-checked on first use.",
    provider: "local-transformers",
    model: JINA_RERANKER_PROFILE.model,
    revision: JINA_RERANKER_PROFILE.revision,
    needsKey: false,
  }),
  Object.freeze({
    id: "cohere",
    label: "Cohere",
    detail: "Hosted Cohere reranking (default rerank-v5.0-fast). Needs COHERE_API_KEY or reranker.apiKey/apiKeyRef/apiKeyEnv.",
    provider: "cohere",
    model: null,
    defaultModel: RERANK_PRESETS.cohere.model,
    defaultEnv: RERANK_PRESETS.cohere.defaultEnv,
    revision: null,
    needsKey: true,
  }),
  Object.freeze({
    id: "jina",
    label: "Jina (Hosted)",
    detail: "Hosted Jina reranking API (jina-reranker-v2-base-multilingual). Needs JINA_API_KEY or reranker.apiKey/apiKeyRef/apiKeyEnv.",
    provider: "jina",
    model: null,
    defaultModel: RERANK_PRESETS.jina.model,
    defaultEnv: RERANK_PRESETS.jina.defaultEnv,
    revision: null,
    needsKey: true,
  }),
  Object.freeze({
    id: "voyage",
    label: "Voyage",
    detail: "Hosted Voyage AI reranking (rerank-2.5). Needs VOYAGE_API_KEY or reranker.apiKey/apiKeyRef/apiKeyEnv.",
    provider: "voyage",
    model: null,
    defaultModel: RERANK_PRESETS.voyage.model,
    defaultEnv: RERANK_PRESETS.voyage.defaultEnv,
    revision: null,
    needsKey: true,
  }),
  Object.freeze({
    id: "remote",
    label: "Custom Remote HTTP",
    detail: "Self-hosted or custom HTTP reranker (Cohere/Jina/Voyage/TEI wire protocol). Requires reranker.baseUrl; API key is optional.",
    provider: "remote",
    model: null,
    defaultModel: null,
    defaultEnv: null,
    revision: null,
    needsKey: false,
    needsBaseUrl: true,
  }),
  Object.freeze({
    id: "disabled",
    label: "Off",
    detail: "No reranking. Recall returns candidates in raw similarity order.",
    provider: "disabled",
    model: null,
    revision: null,
    needsKey: false,
  }),
]);

const RERANKER_PROTOCOLS = new Set(["cohere", "jina", "voyage", "tei"]);
const RERANKER_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,255}$/;

const EMBEDDING_FAMILY_META = Object.freeze({
  "jinaai/jina-embeddings-v5-text-nano-retrieval": Object.freeze({
    family: "jina-v5-nano",
    familyLabel: "JinaAI v5 Text Nano",
    license: "CC-BY-NC-4.0",
    recommendedDimensions: 768,
    description: "Fast multilingual retrieval model with clear hit/noise separation and low memory footprint.",
  }),
  "google/embeddinggemma-2": Object.freeze({
    family: "embeddinggemma-2",
    familyLabel: "EmbeddingGemma 2",
    license: "Apache-2.0",
    defaultForNewStoresDimensions: 768,
    description: "Commercially usable Apache-2.0 multilingual model with 8K context; default for newly created local stores.",
  }),
  "jinaai/jina-embeddings-v3": Object.freeze({
    family: "jina-v3-multilingual",
    familyLabel: "JinaAI v3 Multilingual",
    license: "CC-BY-NC-4.0",
    description: "89-language Matryoshka embedding model kept for existing stores and high-dimensional compatibility.",
  }),
  "intfloat/multilingual-e5-small": Object.freeze({
    family: "e5-multilingual",
    familyLabel: "E5 Multilingual Small",
    license: "MIT",
    description: "Compact fixed-width keyless model, commercially usable.",
  }),
});

/**
 * Complete catalog of all 18 pinned local embedding preparation targets,
 * derived directly from EMBEDDING_PREPARATION_TARGETS.
 */
export const EMBEDDING_PREPARATION_CATALOG = Object.freeze(
  EMBEDDING_PREPARATION_TARGETS.map((target) => {
    const meta = EMBEDDING_FAMILY_META[target.model] || {
      family: target.id,
      familyLabel: target.model,
      license: target.license || "Unknown",
      description: "Pinned local embedding preparation profile.",
    };
    const sizeMb = Math.round(target.artifactBytes / 1_000_000);
    const requiresLicenseAck = target.commercialUse === false;
    const recommended = meta.recommendedDimensions === target.dimensions;
    const defaultForNewStores = meta.defaultForNewStoresDimensions === target.dimensions;
    return Object.freeze({
      profile: target.id,
      id: target.id,
      family: meta.family,
      familyLabel: meta.familyLabel,
      model: target.model,
      revision: target.revision,
      label: `${meta.familyLabel}, ${target.dimensions}d`,
      dimensions: target.dimensions,
      sizeMb,
      artifactBytes: target.artifactBytes,
      license: target.license || meta.license,
      commercialUse: !requiresLicenseAck,
      requiresLicenseAck,
      recommended,
      defaultForNewStores,
      description: recommended
        ? `${meta.description} Recommended width (${target.dimensions}d).`
        : defaultForNewStores
          ? `${meta.description} Default width for new local stores (${target.dimensions}d).`
          : meta.description,
    });
  }),
);

const RERANKER_CHOICES_BY_ID = new Map(RERANKER_CHOICES.map((choice) => [choice.id, choice]));

/** Resolve one reranking choice by its closed id. */
export function rerankerChoice(id) {
  return RERANKER_CHOICES_BY_ID.get(id) || null;
}

// Die drei Speicherweisen beim Aufteilen. Die Prozentzahlen stammen aus dem
// Lauf vom 20.09.2026 ueber 100 gezielt ausgewaehlte schwere Faelle aus echten
// Daten (Abruf, Antwortmodell, Judge) und stehen wortgleich in der Schema-
// Beschreibung von captureChunkingMode.
export const CAPTURE_CHUNKING_CHOICES = Object.freeze([
  Object.freeze({
    id: "automatisch",
    label: "Automatic (Jev)",
    detail: "Jev decides per message: one coherent piece (recipe, how-to) stays whole, independent points are stored as parts, uncertain cases keep both. Sends the message to TypeSafe; needs a Jev API key, otherwise works like Both.",
    enabled: true,
    mode: "automatisch",
  }),
  Object.freeze({
    id: "beides",
    label: "Both",
    detail: "Keeps the whole message and stores its parts alongside. Best recall in the measurement: 64 %.",
    enabled: true,
    mode: "beides",
  }),
  Object.freeze({
    id: "geteilt",
    label: "Parts only",
    detail: "Stores only the parts. Saves about one row per split message, but loses the context: 49 %.",
    enabled: true,
    mode: "geteilt",
  }),
  Object.freeze({
    id: "ganz",
    label: "Whole",
    detail: "No splitting at all, the message stays as one row: 36 %.",
    enabled: false,
    mode: null,
  }),
]);

const CAPTURE_CHUNKING_BY_ID = new Map(CAPTURE_CHUNKING_CHOICES.map((choice) => [choice.id, choice]));

/** Resolve one storage mode by its closed id. */
export function captureChunkingChoice(id) {
  return CAPTURE_CHUNKING_BY_ID.get(id) || null;
}

/**
 * Name the storage mode the running config expresses.
 * Beide Schluessel fehlen in einer frischen Konfiguration; die Vorgabe ist
 * dieselbe wie im Capture-Pfad: aufteilen und die Ursprungszeile behalten.
 * @param {object} config PLUR1BUS-Konfiguration.
 * @returns {string} "ganz", "geteilt", "automatisch" oder "beides".
 */
export function activeCaptureChunkingId(config = {}) {
  if (config?.captureChunking === false) return "ganz";
  if (config?.captureChunkingMode === "automatisch") return "automatisch";
  return config?.captureChunkingMode === "geteilt" ? "geteilt" : "beides";
}

function plainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/** Name the choice the running config currently expresses, or null when it matches none. */
export function activeRerankerChoiceId(config = {}) {
  const reranker = plainRecord(config.reranker) ? config.reranker : {};
  if (reranker.provider === "disabled" || reranker.enabled === false) return "disabled";
  if (reranker.provider === "cohere" || reranker.provider === "jina" || reranker.provider === "voyage" || reranker.provider === "remote") {
    return reranker.provider;
  }
  if (reranker.provider === "local-transformers") {
    const model = plainRecord(reranker.local) ? reranker.local.model : undefined;
    const match = RERANKER_CHOICES.find((choice) => choice.provider === "local-transformers" && choice.model === model);
    // An unset local model runs the bundled default, which is BGE.
    return match ? match.id : model === undefined ? "local-bge" : null;
  }
  return null;
}

function hasEnvSecret(env, name) {
  return plainRecord(env) && typeof name === "string" && name.trim() !== ""
    && typeof env[name] === "string" && env[name].trim() !== "";
}

const HOSTED_RERANKERS = Object.freeze(Object.keys(RERANK_PRESETS).filter((name) => RERANK_PRESETS[name].defaultEnv));

function hasStoredRerankerKey(reranker) {
  return RERANKER_KEY_FIELDS.some((field) => (typeof reranker[field] === "string" ? reranker[field].trim() !== "" : plainRecord(reranker[field])));
}

/** The hosted provider a rerank model id belongs to, or null for an id of nobody known. */
function rerankerModelOwner(model) {
  if (typeof model !== "string") return null;
  if (/^jina-/.test(model)) return "jina";
  if (/^rerank-(?:v\d|english-|multilingual-)/.test(model)) return "cohere";
  return /^rerank-(?:\d|lite-)/.test(model) ? "voyage" : null;
}

/**
 * The provider the stored key, model and protocol belong to, or null when the config does not prove it.
 * Off and local keep the hosted settings in place, so there the owner mark, the variable name or the model has to tell.
 */
function storedRerankerOwner(reranker) {
  const { provider } = reranker;
  const { url, owner: marked } = splitRerankOwner(reranker.baseUrl);
  if (provider === "remote" || (marked === "remote" && !HOSTED_RERANKERS.includes(provider))) return "remote";
  const envOwner = !reranker.apiKeyRef && HOSTED_RERANKERS.find((name) => RERANK_PRESETS[name].defaultEnv === reranker.apiKeyEnv);
  if (envOwner) return envOwner;
  if (HOSTED_RERANKERS.includes(provider)) return provider;
  if (marked) return marked;
  // Without a provider the runtime reads a key alone as Cohere and an address alone as remote (normalizeRerankerConfig).
  if (!provider) return hasStoredRerankerKey(reranker) ? "cohere" : url ? "remote" : null;
  return url ? null : rerankerModelOwner(reranker.model);
}

/** The key fields that hold more than the default variable name of a provider: gone for good once deleted. */
function ownRerankerKeyFields(reranker) {
  return RERANKER_KEY_FIELDS.filter((field) => hasStoredRerankerKey({ [field]: reranker[field] })
    && !(field === "apiKeyEnv" && HOSTED_RERANKERS.some((name) => RERANK_PRESETS[name].defaultEnv === reranker.apiKeyEnv)));
}

function sameRerankEndpoint(stored, target) {
  if (!stored) return false;
  try {
    return rerankEndpoint(stored) === rerankEndpoint(target);
  } catch {
    // An address the runtime refuses never received the key.
    return false;
  }
}

/**
 * Whether a key is configured for the hosted reranker (or a specific provider preset);
 * presence only, never the value. A stored key counts only for the provider it belongs to.
 */
export function rerankerKeyConfigured(config = {}, env = {}, provider = null) {
  if (provider === "remote" || provider === "local-transformers" || provider === "disabled") return true;
  const reranker = plainRecord(config.reranker) ? config.reranker : {};
  if (provider && storedRerankerOwner(reranker) !== provider) {
    return hasEnvSecret(env, Object.hasOwn(RERANK_PRESETS, provider) ? RERANK_PRESETS[provider].defaultEnv : null);
  }
  if (typeof reranker.apiKey === "string" && reranker.apiKey.trim()) return true;
  if (plainRecord(reranker.apiKey) && typeof reranker.apiKey.source === "string") return true;
  if (typeof reranker.apiKeyRef === "string" && reranker.apiKeyRef.trim()) return true;
  const envName = typeof reranker.apiKeyEnv === "string" ? reranker.apiKeyEnv.trim() : "";
  if (envName) return hasEnvSecret(env, envName);
  const presetName = typeof provider === "string" && provider
    ? provider
    : (typeof reranker.provider === "string" ? reranker.provider : null);
  const defaultEnv = presetName && Object.hasOwn(RERANK_PRESETS, presetName)
    ? RERANK_PRESETS[presetName].defaultEnv
    : null;
  if (defaultEnv && hasEnvSecret(env, defaultEnv)) return true;
  return false;
}

/**
 * Per-provider key readiness booleans for hosted/remote rerankers (never returns secrets).
 * `storedKey` names whose key the config holds ("unclear" when it does not say) and is absent without one.
 */
export function rerankerKeyStatus(config = {}, env = {}) {
  const reranker = plainRecord(config.reranker) ? config.reranker : {};
  const storedKey = ownRerankerKeyFields(reranker).length ? storedRerankerOwner(reranker) ?? "unclear" : null;
  return Object.freeze({
    cohere: rerankerKeyConfigured(config, env, "cohere"),
    jina: rerankerKeyConfigured(config, env, "jina"),
    voyage: rerankerKeyConfigured(config, env, "voyage"),
    remote: true,
    ...(storedKey ? { storedKey } : {}),
  });
}

/**
 * Build the next reranker config for one choice, preserving unrelated keys.
 * Key, model, protocol and address belong to one provider: a switch to another one replaces them, off and local
 * park them. A key only ever goes to the address it was stored for.
 * Pure, so the shape can be asserted without touching a config file.
 */
export function rerankerConfigPatch(choice, current = {}, options = {}) {
  if (!choice) throw new Error("unknown reranker choice");
  const previous = plainRecord(current) ? current : {};
  const local = plainRecord(previous.local) ? previous.local : {};
  const owner = storedRerankerOwner(previous);
  if (choice.provider === "disabled") {
    // The provider stays readable, so switching back on still knows whose key is stored.
    const provider = previous.provider || owner || "disabled";
    return { ...previous, provider: Object.hasOwn(RERANK_PRESETS, provider) ? provider : "disabled", enabled: false };
  }
  const { url: storedUrl, owner: marked } = splitRerankOwner(previous.baseUrl);
  if (choice.provider === "local-transformers") {
    const next = {
      ...previous,
      provider: "local-transformers",
      enabled: true,
      local: { ...local, model: choice.model, revision: choice.revision },
    };
    const parked = hasStoredRerankerKey(previous) || previous.model || previous.protocol || storedUrl;
    if (owner && parked && (storedUrl || storedRerankerOwner(next) !== owner)) {
      const url = storedUrl || RERANK_PRESETS[owner].baseUrl;
      if (url) next.baseUrl = markRerankOwner(url, owner);
    }
    return next;
  }
  const next = { ...previous, provider: choice.provider, enabled: true };
  const rawBaseUrl = typeof options?.baseUrl === "string" ? options.baseUrl.trim() : "";
  if (choice.provider !== "remote") {
    // RemoteReranker reads cfg.baseUrl before the preset URL, so a stale custom
    // endpoint would receive the preset's API key.
    if (rawBaseUrl) throw new Error("invalid reranker baseUrl: only provider remote takes one");
    const ownAddress = marked
      ? marked === choice.provider && storedUrl !== RERANK_PRESETS[choice.provider].baseUrl
      : previous.provider === choice.provider || (!previous.provider && owner === choice.provider);
    if (ownAddress && storedUrl) next.baseUrl = storedUrl;
    else delete next.baseUrl;
    if (owner !== choice.provider) {
      for (const field of [...RERANKER_KEY_FIELDS, "model", "protocol"]) delete next[field];
    }
  } else {
    const hosted = HOSTED_RERANKERS.includes(owner) ? RERANK_PRESETS[owner] : null;
    // The mark of a hosted provider without an address of its own is not an endpoint somebody chose here.
    const target = rawBaseUrl || (marked && storedUrl === hosted?.baseUrl ? "" : storedUrl);
    if (!target) throw new Error("remote reranker requires reranker.baseUrl");
    rerankEndpoint(target); // validates URL syntax & rejects embedded credentials
    next.baseUrl = target;
    if (!sameRerankEndpoint(storedUrl || hosted?.baseUrl, target)) {
      // A new destination must not inherit credentials stored for another one.
      for (const field of owner === "remote" ? RERANKER_KEY_FIELDS : [...RERANKER_KEY_FIELDS, "model", "protocol"]) delete next[field];
    } else if (hosted) {
      next.protocol = previous.protocol || hosted.protocol;
      next.model = previous.model || hosted.model;
    }
  }
  // The runtime counts only a named key, not the preset's default variable.
  if (HOSTED_RERANKERS.includes(choice.provider) && !hasStoredRerankerKey(next)) {
    next.apiKeyEnv = RERANK_PRESETS[choice.provider].defaultEnv;
  }
  const rawProtocol = typeof options?.protocol === "string" ? options.protocol.trim() : "";
  if (rawProtocol) {
    if (!RERANKER_PROTOCOLS.has(rawProtocol)) throw new Error("invalid reranker protocol");
    next.protocol = rawProtocol;
  }
  const rawModel = typeof options?.model === "string" ? options.model.trim() : "";
  if (rawModel) {
    if (!RERANKER_MODEL_RE.test(rawModel)) throw new Error("invalid reranker model");
    next.model = rawModel;
  }
  return next;
}

class BudgetUnchanged extends Error {}
class BudgetDenied extends Error {}

function validBudgetRequest(agentId, tokens) {
  return typeof agentId === "string"
    && validateInput(agentId, { name: "agent", maxLength: 64, required: true, allowedPattern: /^[A-Za-z0-9_-]+$/ }).ok
    && !["__proto__", "prototype", "constructor"].includes(agentId)
    && (tokens === "inherit" || validKnowledgeCap(tokens));
}

/**
 * Write one chat agent's output limit through the host's serialized writer.
 * The callback publishes only a successful write to the live reader.
 * @param {object} options Host API, snapshot reader and overlay publisher.
 * @returns {Function} Accepts {agentId, tokens}, where "inherit" clears the override.
 */
export function createKnowledgeBudgetMutator({ api, readHost, onWritten, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function" || typeof readHost !== "function" || typeof onWritten !== "function") {
    throw new Error("Knowledge budget config mutation is unavailable");
  }
  return async ({ agentId: requested, tokens }) => {
    if (!validBudgetRequest(requested, tokens)) throw new BudgetDenied();
    const agentId = hostAgentId(requested);
    const written = tokens === "inherit" ? undefined : tokens;
    let before;
    try {
      await mutateConfigFile({
        afterWrite: { mode: "none", reason: "PLUR1BUS reads the knowledge budget on every run" },
        mutate(draft) {
          const entry = draft?.plugins?.entries?.[pluginId];
          if (!plainRecord(entry)) throw new Error("Active PLUR1BUS config entry is unavailable");
          const config = entry.config ?? {};
          if (!projectChatModels(config, draft).agents.some((agent) => agent.id === agentId)) throw new BudgetDenied();
          const schicht15 = { ...config.schicht15 };
          const agents = { ...schicht15.agents };
          const key = agentConfigKey(agents, agentId) ?? agentId;
          const row = { ...agents[key] };
          if (row.knowledgeMaxTokens === written) throw new BudgetUnchanged();
          before = agentConfigValue(readHost()?.schicht15?.agents, agentId)?.knowledgeMaxTokens;
          if (written === undefined) delete row.knowledgeMaxTokens;
          else row.knowledgeMaxTokens = written;
          if (Object.keys(row).length) agents[key] = row;
          else delete agents[key];
          if (Object.keys(agents).length) schicht15.agents = agents;
          else delete schicht15.agents;
          const next = { ...config, schicht15 };
          resolveEffectiveConfig(next);
          entry.config = next;
        },
      });
    } catch (error) {
      if (error instanceof BudgetUnchanged) return { changed: false };
      throw error;
    }
    onWritten(agentId, before, written);
    return { changed: true };
  };
}

/**
 * Create an OpenClaw config mutator for the reranking choice. A switch that would delete a stored key is refused
 * with `error.code` until the caller passes `replaceKey: true`.
 */
export function createRerankerMutator({ api, pluginId = "memory-lancedb-namespaced", validate = resolveEffectiveConfig } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for the reranker switch");
  }
  return async (choice, options = {}) => mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!plainRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
      const config = plainRecord(entry.config) ? entry.config : {};
      const previous = plainRecord(config.reranker) ? config.reranker : {};
      const next = { ...config, reranker: rerankerConfigPatch(choice, previous, options) };
      if (options?.replaceKey !== true && ownRerankerKeyFields(previous).some((field) => next.reranker[field] !== previous[field])) {
        const error = new Error("the switch would delete the stored reranker key");
        error.code = storedRerankerOwner(previous) ? "denied_key_replace" : "denied_key_unclear";
        throw error;
      }
      if (typeof validate === "function") validate(next);
      entry.config = next;
      return Object.freeze({ provider: choice.provider, model: next.reranker.model ?? choice.model ?? null });
    },
  });
}

/**
 * Create an OpenClaw config mutator for the capture storage mode.
 * Schreibt bewusst beide Schluessel: captureChunking ist der Hauptschalter,
 * captureChunkingMode waehlt zwischen den beiden geteilten Weisen. Bei "ganz"
 * bleibt der zuletzt gewaehlte Modus stehen, damit das Zurueckschalten die
 * vorige Weise wiederherstellt.
 */
export function createCaptureChunkingMutator({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for the storage mode switch");
  }
  return async (choice) => mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!plainRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
      const config = plainRecord(entry.config) ? entry.config : {};
      entry.config = {
        ...config,
        captureChunking: choice.enabled,
        ...(choice.mode ? { captureChunkingMode: choice.mode } : {}),
      };
      return Object.freeze({ mode: choice.id });
    },
  });
}

function validJevApiKey(value) {
  return typeof value === "string" && validateInput(value, {
    maxLength: 1024, name: "Jev API key", allowedPattern: /^[^\u0000-\u001f\u007f]*$/,
  }).ok;
}

/**
 * Create a config-file writer for the Jev credential without changing live config.
 * @param {object} options OpenClaw API and optional plugin id.
 * @returns {Function} Writer accepting apiKey or explicit remove; returns change status only.
 */
export function createJevApiKeyMutator({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for the Jev credential");
  }
  return async ({ apiKey = "", remove = false } = {}) => {
    if (remove !== true && !validJevApiKey(apiKey)) throw new Error("invalid Jev API key");
    if (remove !== true && !apiKey.trim()) return Object.freeze({ changed: false });
    return mutateConfigFile({
      afterWrite: { mode: "auto" },
      mutate(draft) {
        const entry = draft?.plugins?.entries?.[pluginId];
        if (!plainRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
        const config = plainRecord(entry.config) ? entry.config : {};
        const current = plainRecord(config.captureChunkingJev) ? config.captureChunkingJev : {};
        const next = { ...current };
        if (remove === true) delete next.apiKey;
        else next.apiKey = apiKey.trim();
        entry.config = { ...config, captureChunkingJev: next };
        return Object.freeze({ changed: true });
      },
    });
  };
}

/** Create an OpenClaw config mutator for the local embedding preparation profile. */
export function createEmbeddingProfileMutator({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for the embedding profile switch");
  }
  return async ({ profile, acceptNonCommercialLicense }) => mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!plainRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
      const config = plainRecord(entry.config) ? entry.config : {};
      const preparation = plainRecord(config.modelPreparation) ? config.modelPreparation : {};
      entry.config = {
        ...config,
        modelPreparation: {
          ...preparation,
          profile,
          ...(acceptNonCommercialLicense === true ? { acceptNonCommercialLicense: true } : {}),
        },
      };
      return Object.freeze({ profile });
    },
  });
}

/**
 * Build the plan target for a prepared local embedding profile.
 *
 * The fingerprint is derived from the same pinned artifact profile that model
 * preparation used, and the caller must confirm it matches the fingerprint
 * preparation actually validated. A silent mismatch would plan a migration
 * into a generation nobody verified, so it is refused instead.
 */
export function embeddingPlanTarget(profileId, expectedFingerprintId) {
  const target = localEmbeddingPreparationTarget(profileId);
  if (!target) throw new Error("unknown embedding preparation profile");
  const profile = pinnedLocalModelProfile(target.model);
  if (!profile) throw new Error("embedding preparation profile is not pinned");
  const fingerprint = embeddingFingerprintFromNormalizedConfig({
    provider: "local-transformers",
    model: target.model,
    dimensions: target.dimensions,
    local: {
      revision: target.revision,
      ...(profile.queryPrefix ? { queryPrefix: profile.queryPrefix } : {}),
      ...(profile.passagePrefix ? { passagePrefix: profile.passagePrefix } : {}),
    },
  });
  const id = embeddingFingerprintId(fingerprint);
  if (typeof expectedFingerprintId === "string" && expectedFingerprintId && id !== expectedFingerprintId) {
    throw new Error("prepared target fingerprint does not match the planned target");
  }
  return { fingerprint };
}

/**
 * Single-use form tokens, bounded in count and lifetime.
 *
 * The plugin-tab cookie is SameSite=None, so possession of a token issued by a
 * page render is what separates an operator's click from a cross-site post.
 */
export function createFormTokenStore({
  now = Date.now,
  ttlMs = 900_000,
  maxTokens = 64,
  randomBytes = nodeRandomBytes,
} = {}) {
  if (typeof now !== "function") throw new Error("form token clock is required");
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("invalid form token TTL");
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error("invalid form token capacity");
  const tokens = new Map();

  const prune = (at) => {
    for (const [token, expiresAt] of tokens) {
      if (expiresAt <= at) tokens.delete(token);
    }
    while (tokens.size >= maxTokens) {
      const oldest = tokens.keys().next().value;
      if (oldest === undefined) break;
      tokens.delete(oldest);
    }
  };

  return Object.freeze({
    issue() {
      const at = now();
      prune(at);
      const token = randomBytes(32).toString("base64url");
      tokens.set(token, at + ttlMs);
      return token;
    },
    consume(candidate) {
      if (typeof candidate !== "string" || candidate.length < 16 || candidate.length > 256) return false;
      const at = now();
      prune(at);
      // Constant-time comparison against each live token: the set is small and
      // bounded, and a length-only early exit already leaks nothing useful.
      const supplied = Buffer.from(candidate);
      for (const [token, expiresAt] of tokens) {
        const known = Buffer.from(token);
        if (known.length !== supplied.length) continue;
        if (!timingSafeEqual(known, supplied)) continue;
        tokens.delete(token);
        return expiresAt > at;
      }
      return false;
    },
    get size() {
      return tokens.size;
    },
  });
}

/**
 * Hold re-embedding confirmation tokens inside the gateway.
 *
 * `plan` mints a one-time confirmation that `apply` and `switch` must present.
 * Rendering it into the browser would turn a deliberate second factor into a
 * value on a web page, so the dashboard keeps it here and the operator's second
 * click is the confirmation.
 */
export function createConfirmationStore({ now = Date.now, ttlMs = 3_600_000, maxEntries = 8 } = {}) {
  const entries = new Map();
  const prune = (at) => {
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= at) entries.delete(id);
    }
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  };
  return Object.freeze({
    remember(id, token) {
      if (typeof id !== "string" || !id || typeof token !== "string" || !token) return;
      const at = now();
      prune(at);
      entries.set(id, { token, expiresAt: at + ttlMs });
    },
    take(id) {
      const at = now();
      prune(at);
      return entries.get(id)?.token ?? null;
    },
    has(id) {
      if (typeof id !== "string" || !id) return false;
      const at = now();
      prune(at);
      return entries.has(id);
    },
    forget(id) {
      entries.delete(id);
    },
    get size() {
      return entries.size;
    },
  });
}

/** Read one bounded urlencoded form body. */
export async function readFormBody(request, { maxBytes = MAX_FORM_BYTES } = {}) {
  const contentType = String(request?.headers?.["content-type"] || "");
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    throw new Error("unsupported form content type");
  }
  const declared = Number(request?.headers?.["content-length"]);
  if (Number.isFinite(declared) && declared > maxBytes) throw new Error("form body is too large");
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) throw new Error("form body is too large");
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

const RESULTS = Object.freeze({
  reminder_download_started: "Der Download wurde gestartet. / The download started.",
  reminder_switched: "Die Reminder-Erkennung wurde umgeschaltet. / Reminder detection was switched.",
  reminder_restart_started: "Der Modellserver wird neu gestartet. / The model server is restarting.",
  reminder_restart_unchanged: "Der Neustart ist nur nach einem Ausfall des Modellservers verfügbar. / A restart is available only after the model server failed.",
  reminder_removed: "Das Modell wurde entfernt. Die Auswahl steht auf Automatisch. / The model was removed. The selection is back on automatic.",
  reminder_removed_unused: "Das Modell wurde entfernt. Die Auswahl der Erkennung bleibt unverändert. / The model was removed. The detection choice is unchanged.",
  reminder_not_ready: "Das Modell muss zuerst vollständig geladen und geprüft werden. / The model must be fully downloaded and checked first.",
  reminder_unsupported_platform: "Diese Plattform wird für lokale Modelle nicht unterstützt. / This platform does not support local models.",
  reminder_download_busy: "Es läuft bereits ein Download für das andere Modell. / A download for the other model is already running.",
  reminder_non_commercial_license_acknowledgement_required: "Bestätige vor dem Download die LFM Open License v1.0. / Accept the LFM Open License v1.0 before the download.",
  reminder_config_write_unavailable: "Die Konfiguration kann in diesem Gateway nicht geändert werden. / This gateway cannot change the configuration.",
  decision_custom_saved: "Eigener Provider gespeichert. Er gilt sofort in der laufenden Generation; die Schlüssel stehen nur als Name oder Verweis in der Konfiguration. / Custom provider saved. It applies at once in the running generation; keys are only referenced by name.",
  decision_custom_cleared: "Eigener Provider entfernt. / Custom provider removed.",
  decision_egress_acknowledged: "Bestätigt: Erinnerungstexte, Nachrichten und Anfragen gehen an diesen Host. Die Bestätigung gilt nur für genau diesen Host. / Acknowledged for exactly this host.",
  decision_egress_revoked: "Bestätigung zurückgenommen. Externe Nutzungen ruhen, bis neu bestätigt wird. / Acknowledgement withdrawn.",
  decision_value_refused: "Die Eingabe wurde abgelehnt. https ist Pflicht; http nur für Loopback, private Netze (10.x, 172.16-31.x, 192.168.x), Tailnet (100.64.0.0/10, *.ts.net) und *.local; keine Zugangsdaten in der Adresse; Link-Local- und Metadaten-Adressen nie. Schlüssel nur als Umgebungsvariable oder Secret-Name. / Refused: https is required (http only for private networks), no credentials in the URL, no link-local or metadata addresses, keys by name only.",
  instance_added: "Endpunkt hinzugefügt und einmal geprüft. Ohne Bestätigung der Datenweitergabe bleibt er gesperrt. / Endpoint added and probed once. Without the data egress acknowledgement it stays blocked.",
  instance_updated: "Endpunkt geändert. / Endpoint updated.",
  instance_removed_audit_failed: "Endpunkt entfernt. Der Eintrag im Prüfprotokoll ist fehlgeschlagen. / Endpoint removed. Writing the audit log failed.",
  instance_removed: "Endpunkt entfernt. Zwecke, die ihn gewählt hatten, nehmen den nächsten Kandidaten. / Endpoint removed. Purposes that used it take the next candidate.",
  instance_acknowledge_egress: "Bestätigt: Erinnerungstexte und Anfragen der freigegebenen Zwecke gehen an diesen Host. Die Bestätigung gilt nur für genau diesen Host. / Acknowledged for exactly this host.",
  instance_revoke_egress: "Bestätigung zurückgenommen. Der Endpunkt ist gesperrt und wird für keinen Zweck gewählt. / Acknowledgement withdrawn. The endpoint is blocked and is chosen for no purpose.",
  instance_profile_added: "Embedding-Profil gespeichert. / Embedding profile saved.",
  instance_profile_removed: "Embedding-Profil entfernt. / Embedding profile removed.",
  instance_use_set: "Zweck umgestellt. Er gilt sofort in der laufenden Generation. / Purpose switched. It applies at once in the running generation.",
  instance_probed: "Probe abgeschlossen. Der Zustand der Endpunkte steht in der Tabelle. / Probe finished. The endpoint states are in the table.",
  instance_install_started: "Der Download wurde gestartet. Der Fortschritt steht im Bereich Lokaler Rückfall. / The download started. Progress shows under local fallback.",
  instance_install_cancelled: "Der Download wurde abgebrochen. / The download was cancelled.",
  instance_install_unchanged: "Es läuft kein Download für diesen Platz. / No download is running for this slot.",
  instance_uninstalled_audit_failed: "Modell entfernt. Der Eintrag im Prüfprotokoll ist fehlgeschlagen. / Model removed. Writing the audit log failed.",
  instance_uninstalled: "Modell entfernt und Platz gestoppt. / Model removed and slot stopped.",
  instance_started: "Platz gestartet. Der Soll-Zustand bleibt auch nach einem Neustart des Gateways. / Slot started. The target state survives a gateway restart.",
  instance_stopped: "Platz gestoppt. Der Soll-Zustand ist jetzt gestoppt. / Slot stopped. The target state is now stopped.",
  instance_restart_started: "Der Server dieses Platzes wird neu gestartet. / The server of this slot is restarting.",
  instance_restart_unchanged: "Ein Neustart ist nur nach einem Ausfall des Servers möglich. / A restart is only possible after the server failed.",
  instance_local_set: "Einstellung gespeichert. / Setting saved.",
  instance_value_refused: "Die Eingabe wurde abgelehnt. https ist Pflicht; http nur für Loopback, private Netze, Tailnet und *.local; keine Zugangsdaten in der Adresse; Link-Local- und Metadaten-Adressen nie. Schlüssel nur als Umgebungsvariable oder Secret-Name; Schlüsselnamen anderer Dienste sind gesperrt. / Refused: https is required (http only for private networks), no credentials in the URL, no link-local or metadata addresses, keys by name only, key names of other services are blocked.",
  instance_in_use: "Das geht nicht, solange diese Instanz als Embedding-Anbieter oder -Ziel dient. / Not possible while this instance serves as the embedding provider or target.",
  instance_endpoint_exists: "Einen Endpunkt mit dieser Kennung gibt es schon. / An endpoint with this id already exists.",
  instance_endpoint_unknown: "Diesen Endpunkt gibt es nicht. / No such endpoint.",
  instance_profile_exists: "Ein Profil mit dieser Kennung gibt es schon. / A profile with this id already exists.",
  instance_profile_unknown: "Dieses Embedding-Profil gibt es nicht. / No such embedding profile.",
  instance_not_ready: "Das Modell muss zuerst vollständig geladen und geprüft werden. / The model must be fully downloaded and checked first.",
  instance_capability_missing: "Der Endpunkt kann das nicht (Fähigkeit fehlt). / The endpoint lacks the capability.",
  instance_reserved: "Diese Kennung ist für den lokalen Rückfall reserviert. / This id is reserved for the local fallback.",
  instance_config_write_unavailable: "Die Konfiguration kann in diesem Gateway nicht geändert werden. / The configuration cannot be changed in this gateway.",
  instance_runtime_unavailable: "Die Instanz ist im Gateway derzeit nicht verfügbar. / The instance is not available in this gateway right now.",
  instance_invalid_model: "Dieses Modell kennt der Katalog nicht. / The catalogue does not know this model.",
  instance_unsupported_platform: "Diese Plattform wird für lokale Modelle nicht unterstützt. / This platform does not support local models.",
  instance_download_busy: "Es läuft bereits ein Download. / A download is already running.",
  instance_license_required: "Bestätige vor dem Download die Lizenz des Modells. / Accept the model's licence before the download.",
  instance_artifact_not_pinned: "Für Embedding-Modelle ist kein Download festgelegt. Eigene Datei: openclaw plur1bus instance install --file … / No embedding model download is pinned. Own file: openclaw plur1bus instance install --file …",
  instance_download_failed: "Der Download ist fehlgeschlagen. Es wurde nichts übernommen. / The download failed. Nothing was adopted.",
  instance_integrity_failed: "Die Prüfung der Datei ist fehlgeschlagen (Hash, Größe oder Weiterleitung). Es wurde nichts übernommen. / The file check failed (hash, size or redirect). Nothing was adopted.",
  decision_custom_not_configured: "Dafür ist zuerst ein eigener Provider mit gültiger Adresse nötig. / Set up a custom provider with a valid address first.",
  reminder_custom_not_configured: "Dafür ist zuerst ein eigener Provider mit gültiger Adresse nötig (nur mit operator.admin einzurichten). / Needs a custom provider with a valid address first (operator.admin).",
  reminder_runtime_unavailable: "Die lokale Modellverwaltung ist im Gateway derzeit nicht verfügbar. / Local model management is not available in this gateway right now.",
  setting_saved: "Saved to openclaw.json. OpenClaw now reloads the plugin, which takes about a minute; until then this page shows the running value and marks the saved one as pending.",
  capture_chunking_switched: "Storage mode saved. The plugin reload takes about a minute; it then applies to newly captured turns, and memories already stored stay as they are.",
  jev_key_saved: "Jev API key saved. OpenClaw reloads the plugin in about a minute; the key is never displayed here.",
  jev_key_removed: "Stored Jev API key removed. After the plugin reload, Jev uses its environment fallback if present.",
  jev_key_unchanged: "The password field was blank. The Jev API key is unchanged.",
  chat_model_saved: "Chat model saved: new sessions use it after the configuration reload (about a minute), and pinned active sessions of this agent were released so they follow it from their next turn. Heartbeat sessions keep their own model.",
  chat_model_reset: "Chat model choice removed. The agent keeps its current model until the next gateway start, when the model profile sets its default again.",
  compaction_model_saved: "Conversation compaction model saved to openclaw.json. It applies from this agent's next compaction after the configuration reload.",
  compaction_model_reset: "Conversation compaction model choice removed. This agent's sessions use the shared setting again, or their own model when none is set.",
  compaction_model_unsupported: "Nothing was changed: this OpenClaw version has no per-agent compaction model (agents.entries.<id>.compaction.model). Until the host supports it, only the shared agents.defaults.compaction.model applies.",
  knowledge_budget_saved: "KNOWLEDGE.md output limit saved. It applies on the next run.",
  knowledge_budget_reset: "Agent override removed. The next run uses the global limit or the default.",
  knowledge_budget_unchanged: "The KNOWLEDGE.md output limit is unchanged.",
  temperament_saved: "Temperament saved to openclaw.json. OpenClaw reloads the plugin in about a minute; the agent then keeps its current mood but reacts and settles with the new temperament. An agent's own choice also sets the tone of its dreams and reply style; the \"All other agents\" row changes the mood only. Until the reload the select shows the saved choice and \"Running now\" the running temperament, marked as pending.",
  temperament_reset: "Temperament choice removed. After the plugin reload the agent uses what its row lists under \"Without a choice\".",
  temperament_unchanged: "Nothing to save: openclaw.json already holds this temperament for that agent. If the row is still marked pending, the plugin reload has not landed yet.",
  experience_saved: "PLUR1BUS experience saved. It takes effect with the next turn or job; no restart and no plugin reload are needed. Single switches are not changed.",
  experience_reset: "Experience choice removed. The next turn or job follows the next row up (all other agents, then the base level), or runs as before when none is set.",
  experience_unchanged: "Nothing to save: openclaw.json already holds this experience level for that row.",
  feature_model_saved: "Model selection saved to openclaw.json. The plugin reload takes about a minute; until then this page shows the running choice and marks the saved one as pending. Running jobs finish with their previous settings.",
  reranker_switched: "Reranking switched in openclaw.json. OpenClaw reloads the plugin in about a minute; until then the running reranker stays active and the change is marked pending.",
  embedding_profile_switched: "Embedding target selected. Model preparation downloads and verifies it; the migration buttons appear once it is ready.",
  reembedding_planned: "Dry run complete. Review the estimate below, then start the copy.",
  reembedding_applied: "Copy finished and validated in the isolated target generation. Ready to switch when you confirm.",
  reembedding_batch_applied: "Copy batch saved to the checkpoint. Resume to copy the next batch into the isolated target generation.",
  reembedding_resumed: "Next copy batch completed. Resume again to finish remaining cards.",
  reembedding_ready: "All cards copied and semantic recall validation passed. Ready to switch to the target generation.",
  reembedding_switched: "Active embedding generation switched. Recall now runs in the new vector space.",
  reembedding_rollback_planned: "Manual rollback dry run planned. Review the plan and start the copy to restore the previous generation.",
  reembedding_estimated: "Estimate ready. Check size, price and time below before you plan the copy.",
  reembedding_run_started: "The copy runs in the background. Progress shows below; changes made while it runs are caught up automatically.",
  reembedding_paused: "Copy paused at the next batch boundary. Start it again to continue where it stopped.",
  reembedding_cancelled: "Migration cancelled. The active memory is untouched; the target copy stays until you discard it.",
  reembedding_discarded: "Target copy removed. The active memory was not touched.",
  reembedding_switched_back: "Switched back to the previous embedding. Memories written since the switch exist only in the newer copy.",
  reembedding_egress_acknowledged: "Bestätigt: Erinnerungstexte gehen für Re-Embedding an diesen Host. Die Bestätigung gilt nur für genau diesen Host. / Acknowledged: memory texts go to this host for re-embedding. It covers exactly this host.",
  reembedding_egress_revoked: "Bestätigung zurückgenommen. Planen, Kopieren, Prüfen und Messen mit diesem Host sind gesperrt. / Acknowledgement withdrawn. Planning, copying, validating and probing with this host are blocked.",
  denied_egress: "Dieser eigene Endpunkt ist noch nicht bestätigt: Erinnerungstexte würden an ihn gehen. Bestätige zuerst den Host (Embedding-Karte oder CLI acknowledge-egress). / This own endpoint is not acknowledged yet. Acknowledge the host first (Embedding card or CLI acknowledge-egress).",
  denied_target: "That target is not valid. Check provider, model, dimensions, key variable and endpoint.",
  denied_state: "The migration is not in a state where this is possible.",
  denied_neo_open: "The Neo step of this migration is still open. Re-embed the Neo vectors or skip them on the Embedding card, then switch again. The active memory was not touched.",
  denied_catchup_open: "A copy is still running, or changes made since the validation are not in the copy yet. Let the running copy finish or use Catch up, then switch again. The active memory was not touched.",
  denied_writes_pending: "Memories are still being written. Try again in a moment; nothing was changed.",
  denied_duplicate_ids: "Several memories share one ID, so nothing was planned and nothing was embedded. The gateway log names the table and the IDs. Repair them first (scripts/dedupe-memory-ids.mjs for agent tables), then plan again.",
  denied_deletions_open: "Deletions made since the switch could not be repeated in the previous embedding generation, so nothing was switched back and the current one stays active. The gateway log names the agent and the reason. Fix it, then try again.",
  denied_source_changed: "The active memory changed after the validation and this copy cannot follow. Use Catch up if it is offered; otherwise cancel this migration and plan a new one. The active memory was not touched.",
  denied_ack: "Confirm first that everything written or changed since the switch will be lost. Deletions are kept.",
  denied_confirm: "Confirm this step first.",
  reembedding_neo_started: "The Neo vectors are being re-embedded in the background. Progress shows below.",
  reembedding_neo_paused: "Neo re-embedding paused. Start it again to continue where it stopped.",
  reembedding_neo_skipped: "Neo vectors skipped for this migration. In the new space Neo searches by words only; a switch back restores the old vectors.",
  reembedding_catchup_started: "Catch-up started. Changes made since the validation are copied and checked again; progress shows below.",
  reembedding_cleanup_dry: "Dry run done. Nothing was deleted; the list below shows what a cleanup would remove.",
  reembedding_cleanup_applied: "Cleanup done. The list below shows what was removed.",
  compaction_started: "Compaction started. The partition row shows its progress; storage numbers refresh with the next health scan.",
  denied_busy: "A compaction is already running. Let it finish first.",
  denied_partition: "Unknown partition.",
  denied_mode: "This dashboard is read-only. Set controlUi.writeActions to enable changes.",
  denied_token: "That form was stale. Reload the page and try again.",
  denied_action: "Unknown action.",
  denied_choice: "Unknown choice.",
  denied_value: "The value was refused. It is outside the allowed range, or it would archive memories that are still active.",
  denied_batch_model: "Nothing was changed: the batch size works only while the local embedding model EmbeddingGemma 2 is active.",
  denied_no_namespaces: "Nothing was changed: openclaw.json has no namespaces block, so there is no companion namespace to read. Writing this switch alone would move the store to another layout.",
  denied_unknown_count: "Nothing was changed: the current memory counts are unavailable, so this cap cannot be checked against them. Wait for the next health scan and try again.",
  denied_key: "That provider needs a key first. Configure it under OpenClaw Secrets.",
  denied_key_replace: "Nothing was changed. The stored reranker key belongs to another provider or address, and this switch would delete it. Off and the local models keep it. Confirm the deletion to switch anyway.",
  denied_key_unclear: "Nothing was changed. The configuration does not say which provider the stored reranker key belongs to, so the key was kept. Set reranker.provider in openclaw.json once to the provider the key is for (for example cohere) and switch here afterwards, or confirm that the key may be deleted.",
  denied_not_ready: "The prepared target is not ready yet.",
  skill_approved: "Skill approved and applied through the OpenClaw Skill Workshop. New sessions of that agent load it.",
  skill_approved_partial: "Skill applied, but some evidence memories could not be marked yet. Approve once more to finish.",
  skill_rejected: "Skill declined. The Workshop draft is rejected and the name is blocked for future mining.",
  skill_retired: "Skill withdrawn: it is archived in the Workshop (restorable) and the name is blocked for future mining.",
  skill_target_archived: "The skill is archived in the OpenClaw Skill Workshop, so this extension cannot be approved. Restore the skill first (openclaw skills workshop restore <name>) or decline the proposal. Nothing was changed.",
  skill_base_changed: "The skill was changed after this draft was made, so nothing was applied. Review the proposal again.",
  skill_revision_changed: "The Workshop draft changed since you opened it, so nothing was applied. Reload the page and review it again.",
  skill_draft_missing: "The Workshop draft of this proposal no longer exists, so nothing was applied. Decline the proposal to clear it.",
  skill_already_applied: "This draft is already applied in the Workshop and the skill is in use. Approve the proposal to finish it.",
  skill_queue_full: "The Skill Workshop draft queue is full. Review the waiting drafts (/learn drafts in OpenClaw) and try again.",
  skill_sync_off: "The Skill Workshop sync is off (skillMiner.hostSync.enabled), so this action is not available.",
  skill_sync_done: "Workshop state refreshed.",
  skill_default_restart: "Saved: Skill Workshop mode propose and skill sync on. The Gateway restarts to apply it and is unreachable for a few minutes (about 2 on a small setup, up to 8 on a large one); a reply that is still running is awaited first.",
  skill_default_applied: "Saved: Skill Workshop mode propose and skill sync on.",
  skill_default_unchanged: "Nothing to change: the Skill Workshop mode and the skill sync already match, or the Workshop is switched off.",
  skill_default_conflict: "The config was changed by someone else at the same moment. Nothing was written; reload the page and try again.",
  skill_default_in_progress: "The change is already running. Wait a moment and reload the page.",
  skill_default_dismissed: "Hidden. The note stays as a line without a button.",
  skill_sync_failed: "The Skill Workshop could not be read. The last known state stays; see the gateway log.",
  skill_target_not_archived: "The skill is not archived any more (or was never), so nothing was restored. Reload the page.",
  skill_restore_approved: "Skill restored from the Workshop archive and the extension applied.",
  skill_restored_not_applied: "The skill was restored and is live again, but the extension was not applied. Approve it again or decline it.",
  skill_draft_changed: "The Workshop draft changed since you opened it, so nothing was done. Reload the page.",
  skill_draft_not_found: "That Workshop draft no longer exists. Reload the page.",
  skill_draft_unavailable: "The OpenClaw Skill Workshop could not be asked about this draft (timeout, missing permission or host unreachable). Nothing was changed; see the gateway log.",
  skill_draft_bound: "That draft belongs to a PLUR1BUS proposal. Approve or decline the proposal instead.",
  skill_draft_stale: "The skill was changed after this draft was made. Applying it would overwrite those changes; confirm the overwrite to continue.",
  skill_draft_applied: "Draft applied through the OpenClaw Skill Workshop. The previous version stays restorable there.",
  skill_draft_discarded: "Draft discarded through the OpenClaw Skill Workshop.",
  denied_skill: "Unknown agent or proposal.",
  denied_admin: "Approving, declining or withdrawing a skill needs operator.admin: the Workshop call is made with the plugin's admin client.",
  skill_not_found: "That proposal no longer exists in the ledger.",
  skill_not_pending: "That proposal is not pending any more. Reload the page.",
  skill_not_active: "That skill is not active, so there is nothing to withdraw.",
  skill_unbound: "That proposal has no Workshop binding (mined before the Workshop integration). It can only be declined.",
  skill_workshop_unavailable: "The OpenClaw Skill Workshop is not reachable from the plugin, so the skill was not withdrawn. Nothing was changed.",
  skill_failed: "The Skill Workshop did not accept the change. The proposal is unchanged; see the gateway log.",
  failed: "The change did not go through. Nothing was altered.",
});

const SKILL_AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SKILL_DRAFT_ID_RE = /^[a-z0-9][a-z0-9-]{5,120}$/;
const SKILL_REV_RE = /^[a-f0-9]{64}$/;
/** 7.27.0 admin actions of the optional Workshop sync; `skill.sync` is a plain write (it only reads the host). */
export const SKILL_SYNC_ADMIN_ACTIONS = Object.freeze(["skill.restoreApprove", "skill.draft.apply", "skill.draft.discard", "skill.default.apply"]);
/** 7.27.0 (S-5): "do not show again" for the skill-default banner; a plain write that works in every write mode. */
export const SKILL_DEFAULT_DISMISS_ACTION = "skill.default.dismiss";
const SKILL_PROPOSAL_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function skillResultCode(result, okCode) {
  if (result?.ok === true) {
    return result.partial === true || result.status === "activation_partial" ? "skill_approved_partial" : okCode;
  }
  const reason = typeof result?.reason === "string" ? result.reason : "";
  if (reason === "not_found") return "skill_not_found";
  if (reason === "not_pending" || reason === "workshop_not_pending") return "skill_not_pending";
  if (reason === "not_active") return "skill_not_active";
  if (reason === "workshop_binding_missing" || reason === "unbound") return "skill_unbound";
  if (reason === "admin_required") return "denied_admin";
  if (reason === "workshop_target_archived") return "skill_target_archived";
  if (reason === "workshop_base_changed") return "skill_base_changed";
  if (reason === "workshop_revision_changed") return "skill_revision_changed";
  if (reason === "workshop_draft_missing") return "skill_draft_missing";
  if (reason === "workshop_already_applied") return "skill_already_applied";
  if (reason === "workshop_draft_queue_full") return "skill_queue_full";
  if (reason === "workshop_unavailable") return "skill_workshop_unavailable";
  if (reason === "sync_off") return "skill_sync_off";
  if (reason === "target_not_archived") return "skill_target_not_archived";
  if (reason === "workshop_restored_not_applied") return "skill_restored_not_applied";
  if (reason === "draft_changed") return "skill_draft_changed";
  if (reason === "draft_not_found") return "skill_draft_not_found";
  if (reason === "workshop_draft_unavailable") return "skill_draft_unavailable";
  if (reason === "draft_bound") return "skill_draft_bound";
  if (reason === "draft_stale") return "skill_draft_stale";
  return "skill_failed";
}

/** Refusals of the setting mutator that carry their own text. */
const SETTING_REFUSALS = new Set(["denied_value", "denied_unknown_count", "denied_batch_model", "denied_no_namespaces"]);

/** Whether a code alone means that nothing was changed. For any other code only the `ok` of its result tells. */
export function isRefusalCode(code) {
  return code.startsWith("denied_") || code === "failed";
}

/** Human-readable text for one action result code. */
export function writeResultText(code) {
  return Object.hasOwn(RESULTS, code) ? RESULTS[code] : null;
}

function allows(mode, action) {
  if (action === SKILL_DEFAULT_DISMISS_ACTION) return true;
  if (mode === "all") return true;
  if (mode === "reranker") return action === "reranker.set";
  return false;
}

function formText(form, ...names) {
  for (const name of names) {
    const raw = form?.get?.(name);
    if (typeof raw === "string" && raw.trim()) return raw.trim().normalize("NFC").slice(0, 256);
  }
  return "";
}

/**
 * Which caller tier one dashboard action needs.
 * `admin` (operator.admin, plur1bus.control.adminAction): re-embedding steps,
 * a guarded setting, a reranker switch to the custom remote provider (the
 * only one that carries a baseUrl), the decision model's custom address, key
 * reference and egress acknowledgement (DECISION_ADMIN_ACTIONS), and skill approval/withdrawal (both change
 * the agent's active instructions; the Workshop call needs operator.admin
 * anyway) and skill rejection (the Workshop reject is an operator.admin call;
 * all skill actions are admin-tier, ledger-only proposals included). Everything
 * else is `write`. The RPCs and
 * the HTTP form path classify with this one function.
 * @param {string} action Dashboard action id.
 * @param {URLSearchParams} [form] Submitted fields.
 * @returns {"admin"|"write"}
 */
export function controlActionTier(action, form) {
  if (REEMBEDDING_ACTIONS.includes(action) || DECISION_ADMIN_ACTIONS.includes(action) || INSTANCE_ADMIN_ACTIONS.includes(action)) return "admin";
  if (action === "skill.approve" || action === "skill.reject" || action === "skill.retire" || SKILL_SYNC_ADMIN_ACTIONS.includes(action)) return "admin";
  if (action === "setting.set") {
    return dashboardSetting(formText(form, "setting"))?.guarded === true ? "admin" : "write";
  }
  if (action === "reranker.set") {
    // The custom remote provider is the only one that takes (and so keeps) an
    // endpoint. A baseUrl on any other choice is not an admin matter: the write
    // layer refuses it for every tier with denied_value.
    if (formText(form, "choice") === "remote") return "admin";
  }
  return "write";
}

/**
 * A baseUrl the dashboard may submit: https only, no embedded credentials.
 * Stricter than rerankEndpoint on purpose; stored configs keep working.
 * @param {string} baseUrl Candidate URL.
 * @returns {boolean}
 */
export function isAcceptableDashboardRerankerBaseUrl(baseUrl) {
  try {
    rerankEndpoint(baseUrl);
    return new URL(baseUrl).protocol === "https:";
  } catch {
    return false;
  }
}

function hostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// Fields that go into the audit trail per action. Never the form as a whole:
// it carries form_token and, for the Jev key, the credential itself.
function auditFields(action, form, result) {
  const field = (...names) => formText(form, ...names);
  switch (action) {
    case "setting.set":
      return { setting: field("setting"), value: field("value") };
    case "reranker.set": {
      const baseUrl = field("baseUrl", "base_url");
      return {
        choice: field("choice"),
        ...(baseUrl ? { host: hostOf(baseUrl) } : {}),
        ...(field("protocol") ? { protocol: field("protocol") } : {}),
        ...(field("model") ? { model: field("model") } : {}),
        ...(["yes", "true"].includes(field("replace_key")) ? { replaceKey: true } : {}),
      };
    }
    case "decision.custom.set": {
      const baseUrl = field("baseUrl", "base_url");
      return {
        ...(baseUrl ? { host: hostOf(baseUrl) } : {}),
        ...(field("model") ? { model: field("model") } : {}),
        ...(field("timeoutMs") ? { timeoutMs: field("timeoutMs") } : {}),
        acknowledgeEgress: ["yes", "true"].includes(field("acknowledge")),
      };
    }
    case "decision.egress.ack":
    case "decision.egress.revoke":
      return { target: field("target") };
    case "instance.use":
      return { use: field("use"), mode: field("mode") };
    case "instance.add": {
      const baseUrl = field("baseUrl", "base_url");
      return { id: field("id"), ...(baseUrl ? { host: hostOf(baseUrl) } : {}) };
    }
    case "instance.remove":
    case "instance.probe":
    case "instance.egress.ack":
    case "instance.egress.revoke":
    case "instance.install":
    case "instance.cancel":
    case "instance.uninstall":
    case "instance.start":
    case "instance.stop":
    case "instance.restart":
      // Never a key name or a key reference: only the endpoint id, or the slot where an endpoint has none.
      return { id: field("id") || field("slot") };
    case "capture.jevKey.save":
    case "capture.jevKey.remove":
      return { code: result.code };
    case "capture.chunking":
      return { choice: field("choice") };
    case "feature.model":
      return { agent: field("agent"), feature: field("feature"), model: field("model") };
    case "chat.model":
      return { agent: field("agent"), model: field("chat_model") };
    case "compaction.model":
      return { agent: field("agent"), model: field("compaction_model") };
    case "knowledge.budget":
      return { agent: field("agent"), tokens: field("tokens") };
    case "temperament.set":
      return { agent: field("agent"), temperament: field("temperament") };
    case "experience.set":
      return { scope: field("scope"), level: field("level") };
    case "embedding.profile":
      return { profile: field("profile") };
    case "compaction.start":
      return { partition: field("partition") };
    case "skill.approve":
    case "skill.reject":
    case "skill.retire":
      return { agent: field("agent"), proposal: field("proposal") };
    case "skill.restoreApprove":
      return { agent: field("agent"), proposal: field("proposal"), ack: field("ack") };
    case "skill.draft.apply":
    case "skill.draft.discard":
      return { agent: field("agent"), draft: field("draft"), rev: field("rev"), ack: field("ack") };
    case "skill.sync":
      return { agent: field("agent") };
    case "skill.default.apply":
    case "skill.default.dismiss":
      return { code: result.code };
    default:
      if (action?.startsWith("reembedding.")) {
        const baseUrl = field("base_url", "baseUrl");
        return {
          migration: field("migration"),
          ...(field("profile") ? { profile: field("profile") } : {}),
          ...(field("provider") ? { provider: field("provider") } : {}),
          ...(field("model") ? { model: field("model") } : {}),
          ...(field("dimensions") ? { dimensions: field("dimensions") } : {}),
          ...(baseUrl ? { host: hostOf(baseUrl) } : {}),
        };
      }
      if (action?.startsWith("reminderDecision.")) return { choice: field("choice"), model: field("model") };
      return {};
  }
}

function recordAudit(action, form, access, result, deps) {
  const entry = {
    event: "dashboard.write",
    action,
    access,
    code: result.code,
    ...auditFields(action, form, result),
    timestamp: new Date().toISOString(),
  };
  deps.logger?.info?.(`memory-lancedb-namespaced: dashboard write ${JSON.stringify(entry)}`);
  let written = false;
  try {
    written = typeof deps.audit === "function" ? deps.audit(entry) !== false : false;
  } catch (error) {
    deps.logger?.warn?.(`memory-lancedb-namespaced: dashboard audit write failed: ${describeText(error?.message || error)}`);
    return;
  }
  if (!written && typeof deps.audit === "function") {
    deps.logger?.warn?.("memory-lancedb-namespaced: dashboard audit log entry could not be written");
  }
}

/**
 * Apply one dashboard write action.
 * `access` is the caller's tier: "admin" for operator.admin, anything else is
 * treated as operator.write / the HTTP form path and is refused every
 * admin-tier action (see controlActionTier) with `denied_action`. Every
 * successful action is recorded through `deps.audit` and `deps.logger`.
 * @param {object} options Action, submitted form, configured write mode, caller tier, and runtime dependencies.
 * @returns {Promise<{code: string, ok: boolean}>} Stable result code for the banner.
 */
export async function applyControlUiWriteAction({ action, form, mode = "off", access = "write", deps = {} } = {}) {
  if (!allows(mode, action)) return { ok: false, code: "denied_mode" };
  const tier = access === "admin" ? "admin" : "write";
  if (tier !== "admin" && controlActionTier(action, form) === "admin") return { ok: false, code: "denied_action" };
  const result = await runControlUiWriteAction({ action, form, deps, tier });
  // A no-op (`*_unchanged`) changed nothing and leaves no entry.
  if (result.ok === true && !/_unchanged$/.test(String(result.code))) recordAudit(action, form, tier, result, deps);
  return result;
}

const STATE_REFUSALS = new Set([
  "cancel_not_allowed", "discard_not_allowed", "discard_active_generation", "discard_generation_in_use",
  "reissue_not_allowed", "rollback_not_allowed", "rollback_target_not_active", "rollback_generation_missing",
  "migration_not_found", "catchup_not_allowed",
  "neo_sidecar_state", "neo_sidecar_busy", "neo_sidecar_skipped", "neo_sidecar_adopted",
]);

// Refusals of a plan or a switch with a next step for the operator; the generic text would read like a defect.
const SWITCH_REFUSALS = new Map([
  ["neo_sidecar_pending", "denied_neo_open"], ["neo_sidecar_incomplete", "denied_neo_open"],
  ["reembedding_catchup_busy", "denied_catchup_open"], ["reembedding_catchup_too_large", "denied_catchup_open"],
  ["reembedding_catchup_timeout", "denied_catchup_open"], ["reembedding_catchup_stopped", "denied_catchup_open"],
  ["reembedding_catchup_failed", "denied_catchup_open"], ["reembedding_writes_pending", "denied_writes_pending"],
  ["reembedding_duplicate_ids", "denied_duplicate_ids"], ["rollback_deletions_failed", "denied_deletions_open"],
]);

/** Dashboard code for a refused re-embedding step, or null. A retryable source change only needs another catch-up. */
function switchRefusalCode(error) {
  if (error?.code === "reembedding_source_changed") return error.retryable === true ? "denied_catchup_open" : "denied_source_changed";
  return SWITCH_REFUSALS.get(error?.code) ?? null;
}

/** Target fields a dashboard form may carry (by name: profile or provider/model/dimensions; never a key itself). */
function namedTargetFromForm(form) {
  const out = {};
  for (const [key, names] of [
    ["profile", ["profile"]], ["provider", ["provider"]], ["model", ["model"]],
    ["dimensions", ["dimensions"]], ["apiKeyEnv", ["api_key_env", "apiKeyEnv"]], ["baseUrl", ["base_url", "baseUrl"]],
  ]) {
    const raw = formText(form, ...names);
    if (raw) out[key] = raw;
  }
  return Object.keys(out).length ? out : null;
}

const INSTANCE_OPERATIONS = Object.freeze({
  "instance.use": "set-use", "instance.add": "add", "instance.remove": "remove", "instance.probe": "probe",
  "instance.egress.ack": "acknowledge-egress", "instance.egress.revoke": "revoke-egress", "instance.install": "install",
  "instance.cancel": "cancel-install", "instance.uninstall": "uninstall", "instance.start": "start", "instance.stop": "stop",
  "instance.restart": "restart",
});
// Failures the controller reports as their own code that the dashboard shows as one refused input.
const INSTANCE_REFUSED_CODES = new Set(["invalid-url", "scheme", "credentials", "forbidden-address", "http-public", "resolved-address",
  "invalid-model", "invalid-key-env", "forbidden-key-env", "invalid-key-ref", "key-conflict", "invalid-timeout"]);
const INSTANCE_INTEGRITY_CODES = new Set(["sha256_mismatch", "size_mismatch", "unsafe_redirect", "unsafe_artifact"]);

/**
 * Build the strictly typed request of one instance action from the submitted fields. Numbers must be plain digits,
 * flags are "yes"/"true". Returns null for anything else, so no value is guessed.
 * @param {string} action One of INSTANCE_ADMIN_ACTIONS.
 * @param {(name: string) => string} value Reads one submitted field.
 * @returns {object|null} Request for the instance controller, or null when a field is malformed.
 */
function instanceRequestFromForm(action, value) {
  const operation = INSTANCE_OPERATIONS[action];
  const field = (...names) => {
    for (const name of names) {
      const raw = value(name).trim();
      if (raw) return raw;
    }
    return "";
  };
  const flag = name => ["yes", "true"].includes(value(name));
  const request = { operation };
  const text = (name, ...names) => { const raw = field(name, ...names); if (raw) request[name] = raw; };
  const count = (name, ...names) => {
    const raw = field(name, ...names);
    if (!raw) return true;
    if (!/^\d{1,9}$/.test(raw)) return false;
    request[name] = Number(raw);
    return true;
  };
  switch (operation) {
    case "set-use":
      request.use = field("use");
      request.mode = field("mode");
      return request.use && request.mode ? request : null;
    case "add":
      request.id = field("id");
      request.baseUrl = field("baseUrl", "base_url");
      if (!request.id || !request.baseUrl) return null;
      for (const name of ["label", "backend", "model", "apiKeyEnv", "apiKeyRef"]) text(name);
      text("embeddingProfile", "embedding_profile");
      text("modelSha256", "model_sha256");
      if (!count("priority") || !count("timeoutMs", "timeout_ms") || !count("maxConcurrent", "max_concurrent")) return null;
      if (flag("acknowledge")) request.acknowledgeEgress = true;
      return request;
    case "probe":
      if (field("id")) request.id = field("id");
      if (flag("deep")) request.deep = true;
      return request;
    case "install":
      request.slot = field("slot");
      if (field("model")) request.model = field("model");
      if (flag("accept_license")) request.acceptLicense = true;
      return request.slot ? request : null;
    case "cancel-install": case "uninstall": case "start": case "stop": case "restart":
      request.slot = field("slot");
      return request.slot ? request : null;
    default:
      request.id = field("id");
      return request.id ? request : null;
  }
}

/** Map the controller's answer to a result code the banner and the SPA table know. */
function instanceResult(result) {
  const code = typeof result?.code === "string" ? result.code.replace(/-/g, "_") : "";
  if (result?.ok === true) return { ok: true, code: Object.hasOwn(RESULTS, `instance_${code}`) ? `instance_${code}` : "failed" };
  const raw = typeof result?.code === "string" ? result.code : "";
  if (INSTANCE_REFUSED_CODES.has(raw) || (raw === "denied_value" && result?.reason)) return { ok: false, code: "instance_value_refused" };
  if (raw === "denied_value") return { ok: false, code: "denied_value" };
  if (INSTANCE_INTEGRITY_CODES.has(raw)) return { ok: false, code: "instance_integrity_failed" };
  if (raw === "non_commercial_license_acknowledgement_required") return { ok: false, code: "instance_license_required" };
  if (raw === "instance_in_use") return { ok: false, code: "instance_in_use" };
  return { ok: false, code: Object.hasOwn(RESULTS, `instance_${code}`) ? `instance_${code}` : "failed" };
}

// Addresses, models and key names are read up to MAX_FIELD_CHARS. A longer one is refused: cut off, it would name something else.
const MAX_FIELD_CHARS = 256;
const UNCUT_FIELDS = Object.freeze(["baseUrl", "base_url", "model", "target", "apiKeyRef", "apiKeyEnv", "api_key_env"]);

async function runControlUiWriteAction({ action, form, deps, tier = "write" }) {
  if (UNCUT_FIELDS.some((name) => String(form?.get?.(name) ?? "").trim().length > MAX_FIELD_CHARS)) return { ok: false, code: "denied_value" };
  const value = (name) => {
    const raw = form?.get?.(name);
    return typeof raw === "string" ? raw.slice(0, 256) : "";
  };
  // Runs an action with the in-memory token. Without one (gateway restart), or when it is refused (it expired before the start, or
  // the CLI issued another), a fresh one is issued: the click is the confirmation. The kept token is tried first because it stays
  // valid after the start, while none can be issued during a running copy.
  const withReembeddingToken = async (id, run) => {
    const kept = deps.confirmations.take(id);
    if (kept) {
      try {
        return { value: await run(kept) };
      } catch (error) {
        if (error?.code !== "invalid_token") throw error;
        deps.confirmations.forget(id);
      }
    }
    if (typeof deps.reissueReembeddingToken !== "function") return null;
    const issued = await deps.reissueReembeddingToken({ id });
    if (!issued?.token) return null;
    deps.confirmations.remember(id, issued.token);
    return { value: await run(issued.token) };
  };
  const resolveNamedTarget = (named) => {
    try {
      return { ok: true, value: resolveReembeddingTarget(named) };
    } catch (error) {
      if (typeof error?.code === "string" && /^target_|^endpoint_/.test(error.code)) return { ok: false, code: "denied_target" };
      throw error;
    }
  };
  try {
    if (["reminderDecision.download", "reminderDecision.switch", "reminderDecision.remove", "reminderDecision.restart"].includes(action)) {
      if (typeof deps.reminderDecisionAction !== "function") return { ok: false, code: "denied_action" };
      const operation = action.slice("reminderDecision.".length);
      const choice = value("choice");
      // "auto" also prefers the chosen local model; the other choices never use one.
      const model = operation !== "switch" || choice === "local" || choice === "auto" ? value("model") : "";
      const threads = value("threads");
      const result = await deps.reminderDecisionAction({
        operation,
        ...(model ? { model } : {}),
        ...(operation === "download" ? { acceptLicense: form.get("accept_license") === "yes" } : {}),
        ...(operation === "switch" ? {
          choice,
          ...(threads ? { threads: /^\d+$/.test(threads) ? Number(threads) : NaN } : {}),
        } : {}),
      });
      const code = "reminder_" + result.code;
      return { ok: result.ok, code: Object.hasOwn(RESULTS, code) ? code : result.code === "denied_value" ? "denied_value" : "failed" };
    }
    if (DECISION_ADMIN_ACTIONS.includes(action)) {
      if (tier !== "admin") return { ok: false, code: "denied_action" };
      if (typeof deps.decisionAdminAction !== "function") return { ok: false, code: "denied_action" };
      let request;
      if (action === "decision.custom.set") {
        const field = name => value(name).trim();
        request = {
          operation: "set-custom", baseUrl: field("baseUrl") || field("base_url"),
          ...(field("model") ? { model: field("model") } : {}),
          ...(field("apiKeyEnv") ? { apiKeyEnv: field("apiKeyEnv") } : {}),
          ...(field("apiKeyRef") ? { apiKeyRef: field("apiKeyRef") } : {}),
          ...(field("timeoutMs") ? { timeoutMs: field("timeoutMs") } : {}),
          ...(["yes", "true"].includes(value("acknowledge")) ? { acknowledgeEgress: true } : {}),
        };
      } else if (action === "decision.custom.clear") {
        request = { operation: "clear-custom" };
      } else {
        request = { operation: action === "decision.egress.ack" ? "acknowledge-egress" : "revoke-egress", target: value("target") };
      }
      const result = await deps.decisionAdminAction(request);
      if (result.ok) return { ok: true, code: { set_custom: "decision_custom_saved", clear_custom: "decision_custom_cleared",
        acknowledge_egress: "decision_egress_acknowledged", revoke_egress: "decision_egress_revoked" }[result.code] ?? "failed" };
      if (result.code === "denied_value") return { ok: false, code: result.reason ? "decision_value_refused" : "denied_value" };
      return { ok: false, code: result.code === "custom_not_configured" ? "decision_custom_not_configured" : "failed" };
    }
    if (INSTANCE_ADMIN_ACTIONS.includes(action)) {
      if (tier !== "admin") return { ok: false, code: "denied_action" };
      if (typeof deps.instanceAdminAction !== "function") return { ok: false, code: "denied_action" };
      const request = instanceRequestFromForm(action, value);
      if (!request) return { ok: false, code: "denied_value" };
      return instanceResult(await deps.instanceAdminAction(request));
    }
    if (action === "capture.jevKey.save" || action === "capture.jevKey.remove") {
      const remove = action === "capture.jevKey.remove";
      const rawKey = form?.get?.("api_key");
      const apiKey = typeof rawKey === "string" ? rawKey : (typeof form?.get?.("apiKey") === "string" ? form.get("apiKey") : "");
      if (!remove && !validJevApiKey(apiKey)) return { ok: false, code: "denied_value" };
      if (!remove && !apiKey.trim()) return { ok: true, code: "jev_key_unchanged" };
      if (typeof deps.setJevApiKey !== "function") return { ok: false, code: "denied_action" };
      await deps.setJevApiKey(remove ? { remove: true } : { apiKey });
      return { ok: true, code: remove ? "jev_key_removed" : "jev_key_saved" };
    }
    if (action === "setting.set") {
      const setting = dashboardSetting(value("setting"));
      const parsed = parseSettingValue(setting, typeof form?.get?.("value") === "string" ? form.get("value") : "");
      if (!setting || !parsed.ok) return { ok: false, code: "denied_value" };
      if (typeof deps.setSetting !== "function") return { ok: false, code: "denied_action" };
      try {
        await deps.setSetting({ id: setting.id, value: form.get("value") });
      } catch (error) {
        if (SETTING_REFUSALS.has(error?.code)) return { ok: false, code: error.code };
        throw error;
      }
      return { ok: true, code: "setting_saved" };
    }
    if (action === "capture.chunking") {
      const choice = captureChunkingChoice(value("choice"));
      if (!choice) return { ok: false, code: "denied_choice" };
      if (typeof deps.setCaptureChunking !== "function") return { ok: false, code: "denied_action" };
      await deps.setCaptureChunking(choice);
      return { ok: true, code: "capture_chunking_switched" };
    }
    if (action === "feature.model") {
      const request = { agentId: form?.get?.("agent"), feature: form?.get?.("feature"), model: form?.get?.("model") };
      if (!validFeatureModelRequest(request)) return { ok: false, code: "denied_choice" };
      if (typeof deps.setFeatureModel !== "function") return { ok: false, code: "denied_action" };
      await deps.setFeatureModel(request);
      return { ok: true, code: "feature_model_saved" };
    }
    if (action === "chat.model") {
      const request = { agentId: form?.get?.("agent"), model: form?.get?.("chat_model") };
      if (!validChatModelRequest(request)) return { ok: false, code: "denied_choice" };
      if (typeof deps.setChatModel !== "function") return { ok: false, code: "denied_action" };
      await deps.setChatModel(request);
      return { ok: true, code: request.model ? "chat_model_saved" : "chat_model_reset" };
    }
    if (action === "compaction.model") {
      const request = { agentId: form?.get?.("agent"), model: form?.get?.("compaction_model") };
      if (!validChatModelRequest(request)) return { ok: false, code: "denied_choice" };
      if (typeof deps.setCompactionModel !== "function") return { ok: false, code: "denied_action" };
      try {
        await deps.setCompactionModel(request);
      } catch (error) {
        if (error?.code !== COMPACTION_MODEL_UNSUPPORTED) throw error;
        return { ok: false, code: COMPACTION_MODEL_UNSUPPORTED };
      }
      return { ok: true, code: request.model ? "compaction_model_saved" : "compaction_model_reset" };
    }
    if (action === "knowledge.budget") {
      const agentId = form?.get?.("agent");
      const raw = form?.get?.("tokens");
      const tokens = raw === "inherit" ? raw : (/^[1-9]\d{3,5}$/.test(raw) ? Number(raw) : NaN);
      if (!validBudgetRequest(agentId, tokens)) return { ok: false, code: "denied_value" };
      if (typeof deps.setKnowledgeBudget !== "function") return { ok: false, code: "denied_action" };
      try {
        const result = await deps.setKnowledgeBudget({ agentId, tokens });
        if (result?.changed === false) return { ok: true, code: "knowledge_budget_unchanged" };
        return { ok: true, code: tokens === "inherit" ? "knowledge_budget_reset" : "knowledge_budget_saved" };
      } catch (error) {
        if (error instanceof BudgetDenied) return { ok: false, code: "denied_choice" };
        throw error;
      }
    }
    if (action === "temperament.set") {
      const request = normalizeTemperamentRequest({ agentId: form?.get?.("agent"), temperament: form?.get?.("temperament") });
      if (!request) return { ok: false, code: "denied_choice" };
      if (typeof deps.setTemperament !== "function") return { ok: false, code: "denied_action" };
      let result;
      try {
        result = await deps.setTemperament(request);
      } catch (error) {
        if (error?.code !== TEMPERAMENT_DENIED) throw error;
        return { ok: false, code: "denied_choice" };
      }
      if (result?.changed === false) return { ok: true, code: "temperament_unchanged" };
      // The audit entry comes from applyControlUiWriteAction (every successful write).
      return { ok: true, code: request.temperament ? "temperament_saved" : "temperament_reset" };
    }
    if (action === "experience.set") {
      const request = normalizeExperienceRequest({ scope: form?.get?.("scope"), level: form?.get?.("level") });
      if (!request) return { ok: false, code: "denied_choice" };
      if (typeof deps.setExperience !== "function") return { ok: false, code: "denied_action" };
      if (typeof deps.experienceScopes === "function" && !deps.experienceScopes().includes(request.scope)) {
        return { ok: false, code: "denied_choice" };
      }
      let result;
      try {
        result = await deps.setExperience({ ...request, actor: "dashboard" });
      } catch (error) {
        if (error?.code !== EXPERIENCE_DENIED && error?.code !== EXPERIENCE_GUARDED) throw error;
        return { ok: false, code: "denied_choice" };
      }
      if (result?.changed === false) return { ok: true, code: "experience_unchanged" };
      // The one audit entry per change comes from applyControlUiWriteAction.
      return { ok: true, code: request.level ? "experience_saved" : "experience_reset" };
    }
    if (action === "reranker.set") {
      const choice = rerankerChoice(value("choice"));
      if (!choice) return { ok: false, code: "denied_choice" };
      const replaceKey = ["yes", "true"].includes(value("replace_key"));
      if (choice.needsKey) {
        const keyMap = typeof deps.rerankerKeyStatus === "function" ? deps.rerankerKeyStatus() : null;
        const hasKey = keyMap && Object.hasOwn(keyMap, choice.provider)
          ? keyMap[choice.provider] === true
          : deps.rerankerKeyConfigured?.(choice.provider) === true;
        if (!hasKey) return { ok: false, code: keyMap?.storedKey === "unclear" && !replaceKey ? "denied_key_unclear" : "denied_key" };
      }
      const options = {};
      const baseUrl = value("baseUrl") || value("base_url");
      const protocol = value("protocol");
      const model = value("model");
      if (baseUrl && choice.provider !== "remote") return { ok: false, code: "denied_value" };
      if (baseUrl) options.baseUrl = baseUrl;
      if (protocol) options.protocol = protocol;
      if (model) options.model = model;
      if (Object.keys(options).length > 0) {
        try {
          if (options.baseUrl && !isAcceptableDashboardRerankerBaseUrl(options.baseUrl)) return { ok: false, code: "denied_value" };
          if (options.protocol && !RERANKER_PROTOCOLS.has(options.protocol)) return { ok: false, code: "denied_value" };
          if (options.model && !RERANKER_MODEL_RE.test(options.model)) return { ok: false, code: "denied_value" };
        } catch {
          return { ok: false, code: "denied_value" };
        }
      }
      if (replaceKey) options.replaceKey = true;
      try {
        await (Object.keys(options).length > 0 ? deps.setReranker(choice, options) : deps.setReranker(choice));
      } catch (error) {
        if (error?.code === "denied_key_replace" || error?.code === "denied_key_unclear") return { ok: false, code: error.code };
        if (/requires reranker\.baseUrl|invalid reranker/i.test(String(error?.message || ""))) {
          return { ok: false, code: "denied_value" };
        }
        throw error;
      }
      return { ok: true, code: "reranker_switched" };
    }
    if (action === "embedding.profile") {
      const profile = value("profile");
      if (!localEmbeddingPreparationTarget(profile)) return { ok: false, code: "denied_choice" };
      await deps.setEmbeddingProfile({
        profile,
        acceptNonCommercialLicense: value("accept_license") === "yes",
      });
      return { ok: true, code: "embedding_profile_switched" };
    }
    if (action === "reembedding.plan") {
      const named = namedTargetFromForm(form);
      let target;
      if (named) {
        const resolved = resolveNamedTarget(named);
        if (!resolved.ok) return resolved;
        target = resolved.value.target;
      } else {
        const prepared = deps.preparedTarget?.();
        if (!prepared?.profileId || !prepared?.fingerprintId) return { ok: false, code: "denied_not_ready" };
        target = embeddingPlanTarget(prepared.profileId, prepared.fingerprintId);
      }
      const planned = await deps.planReembedding({ id: deps.nextMigrationId(), target });
      const id = planned?.record?.id || planned?.plan?.id;
      const token = planned?.confirmation?.token;
      if (id && token) deps.confirmations.remember(id, token);
      return { ok: true, code: "reembedding_planned" };
    }
    if (action === "reembedding.egress.ack" || action === "reembedding.egress.revoke") {
      const ack = action === "reembedding.egress.ack";
      const handler = ack ? deps.acknowledgeReembeddingEgress : deps.revokeReembeddingEgress;
      if (typeof handler !== "function") return { ok: false, code: "denied_action" };
      const baseUrl = value("base_url") || value("baseUrl");
      if (!baseUrl) return { ok: false, code: "denied_target" };
      // The acknowledgement is an explicit click on the confirmation dialog; the checkbox travels as acknowledge=yes.
      if (ack && value("acknowledge") !== "yes") return { ok: false, code: "denied_confirm" };
      await handler({ baseUrl });
      return { ok: true, code: ack ? "reembedding_egress_acknowledged" : "reembedding_egress_revoked" };
    }
    if (action === "reembedding.estimate") {
      if (typeof deps.estimateReembedding !== "function") return { ok: false, code: "denied_action" };
      const named = namedTargetFromForm(form);
      if (!named) return { ok: false, code: "denied_target" };
      const resolved = resolveNamedTarget(named);
      if (!resolved.ok) return resolved;
      await deps.estimateReembedding({ resolved: resolved.value, probe: value("probe") === "yes" });
      return { ok: true, code: "reembedding_estimated" };
    }
    if (action === "reembedding.run") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      if (typeof deps.startReembedding !== "function") return { ok: false, code: "denied_action" };
      const started = await withReembeddingToken(id, (token) => deps.startReembedding({ id, token }));
      if (!started) return { ok: false, code: "denied_token" };
      return { ok: true, code: "reembedding_run_started" };
    }
    if (action === "reembedding.pause") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      if (typeof deps.pauseReembedding !== "function") return { ok: false, code: "denied_action" };
      await deps.pauseReembedding({ id });
      return { ok: true, code: "reembedding_paused" };
    }
    if (action === "reembedding.cancel" || action === "reembedding.discard") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      const handler = action === "reembedding.cancel" ? deps.cancelReembedding : deps.discardReembedding;
      if (typeof handler !== "function") return { ok: false, code: "denied_action" };
      await handler({ id });
      deps.confirmations.forget?.(id);
      return { ok: true, code: action === "reembedding.cancel" ? "reembedding_cancelled" : "reembedding_discarded" };
    }
    if (action === "reembedding.switchback") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      if (typeof deps.switchBackReembedding !== "function") return { ok: false, code: "denied_action" };
      if (value("acknowledge") !== "yes") return { ok: false, code: "denied_ack" };
      await deps.switchBackReembedding({ id, acknowledgeLostWrites: true });
      return { ok: true, code: "reembedding_switched_back" };
    }
    if (action === "reembedding.neorun" || action === "reembedding.neopause" || action === "reembedding.neoskip") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      const handler = action === "reembedding.neorun" ? deps.startNeoReembedding
        : action === "reembedding.neopause" ? deps.pauseNeoReembedding : deps.skipNeoReembedding;
      if (typeof handler !== "function") return { ok: false, code: "denied_action" };
      if (action === "reembedding.neoskip") {
        // Skipping drops the Neo vectors from the new space; the dialog's confirmation travels as acknowledge=yes.
        if (value("acknowledge") !== "yes") return { ok: false, code: "denied_confirm" };
        await handler({ id });
        return { ok: true, code: "reembedding_neo_skipped" };
      }
      if (action === "reembedding.neopause") {
        await handler({ id });
        return { ok: true, code: "reembedding_neo_paused" };
      }
      const started = await withReembeddingToken(id, (token) => handler({ id, token }));
      if (!started) return { ok: false, code: "denied_token" };
      return { ok: true, code: "reembedding_neo_started" };
    }
    if (action === "reembedding.catchup") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      if (typeof deps.catchUpReembedding !== "function") return { ok: false, code: "denied_action" };
      const started = await withReembeddingToken(id, (token) => deps.catchUpReembedding({ id, token }));
      if (!started) return { ok: false, code: "denied_token" };
      return { ok: true, code: "reembedding_catchup_started" };
    }
    if (action === "reembedding.cleanup") {
      if (typeof deps.cleanupReembedding !== "function") return { ok: false, code: "denied_action" };
      const rawGrace = value("grace_days");
      let graceDays = 14;
      if (rawGrace) {
        if (!/^\d{1,4}$/.test(rawGrace) || Number(rawGrace) > 3650) return { ok: false, code: "denied_value" };
        graceDays = Number(rawGrace);
      }
      const apply = value("apply") === "yes";
      if (apply && value("acknowledge") !== "yes") return { ok: false, code: "denied_confirm" };
      await deps.cleanupReembedding({ graceDays, apply });
      return { ok: true, code: apply ? "reembedding_cleanup_applied" : "reembedding_cleanup_dry" };
    }
    if (action === "reembedding.apply" || action === "reembedding.resume" || action === "reembedding.switch") {
      const id = value("migration");
      if (!id) return { ok: false, code: "denied_value" };
      if (action === "reembedding.apply") {
        const applied = await withReembeddingToken(id, (token) => deps.applyReembedding({ id, token }));
        if (!applied) return { ok: false, code: "denied_token" };
        return { ok: true, code: applied.value?.state === "running" ? "reembedding_batch_applied" : "reembedding_applied" };
      }
      if (action === "reembedding.resume") {
        const currentState = typeof deps.migrationState === "function" ? deps.migrationState(id) : null;
        if (currentState === "validating" && typeof deps.validateReembedding === "function") {
          const validated = await withReembeddingToken(id, (token) => deps.validateReembedding({ id, token }));
          if (!validated) return { ok: false, code: "denied_token" };
          return { ok: true, code: validated.value?.state === "ready_to_switch" ? "reembedding_ready" : "reembedding_resumed" };
        }
        if (typeof deps.resumeReembedding !== "function") return { ok: false, code: "denied_action" };
        const resumed = await withReembeddingToken(id, (token) => deps.resumeReembedding({ id, token }));
        if (!resumed) return { ok: false, code: "denied_token" };
        return { ok: true, code: resumed.value?.state === "ready_to_switch" ? "reembedding_ready" : "reembedding_resumed" };
      }
      if (typeof deps.migrationState === "function" && deps.migrationState(id) === "validating") {
        return { ok: false, code: "denied_not_ready" };
      }
      const switched = await withReembeddingToken(id, (token) => deps.switchReembedding({ id, token }));
      if (!switched) return { ok: false, code: "denied_token" };
      deps.confirmations.forget(id);
      return { ok: true, code: "reembedding_switched" };
    }
    if (action === "reembedding.rollback") {
      const completedId = value("migration");
      if (!completedId) return { ok: false, code: "denied_value" };
      if (typeof deps.rollbackReembedding !== "function" || typeof deps.nextMigrationId !== "function") {
        return { ok: false, code: "denied_action" };
      }
      const planned = await deps.rollbackReembedding({ completedId, newMigrationId: deps.nextMigrationId() });
      const id = planned?.record?.id || planned?.plan?.id;
      const token = planned?.confirmation?.token;
      if (id && token) deps.confirmations.remember(id, token);
      return { ok: true, code: "reembedding_rollback_planned" };
    }
    // 7.12.48: geminte Skills freigeben, ablehnen oder zurueckziehen. Die
    // Dependencies kapseln Ledger-Suche und Workshop-Aufruf; hier werden nur
    // die Kennungen geprueft, bevor irgendetwas angefasst wird.
    if (action === "skill.approve" || action === "skill.reject" || action === "skill.retire") {
      const agentId = value("agent");
      const proposalId = value("proposal");
      if (!SKILL_AGENT_RE.test(agentId) || !SKILL_PROPOSAL_ID_RE.test(proposalId)) return { ok: false, code: "denied_skill" };
      const handler = action === "skill.approve"
        ? deps.approveSkill
        : action === "skill.reject"
          ? deps.rejectSkill
          : deps.retireSkill;
      if (typeof handler !== "function") return { ok: false, code: "denied_action" };
      const result = await handler({ agentId, proposalId, access: tier });
      const code = skillResultCode(
        result,
        action === "skill.approve" ? "skill_approved" : action === "skill.reject" ? "skill_rejected" : "skill_retired",
      );
      if (result?.ok !== true) {
        deps.logger?.warn?.(`memory-lancedb-namespaced: dashboard ${action} for ${agentId}/${proposalId} declined: ${describeText(result?.reason || result?.text || "unknown")}`);
      }
      return { ok: result?.ok === true, code };
    }
    // 7.27.0 (option): sync read, restore-and-approve, foreign drafts. All need skillMiner.hostSync.enabled;
    // the handlers answer `sync_off` otherwise. The admin ones need a confirmation field on top of the dialog.
    if (action === "skill.default.apply") {
      if (value("ack") !== "lead-default") return { ok: false, code: "denied_confirm" };
      if (typeof deps.applySkillDefault !== "function") return { ok: false, code: "denied_action" };
      const outcome = await deps.applySkillDefault({ access: tier });
      switch (outcome?.code) {
        case "restart-announced": return { ok: true, code: "skill_default_restart" };
        case "applied": return { ok: true, code: "skill_default_applied" };
        case "nothing-to-do": return { ok: true, code: "skill_default_unchanged" };
        case "conflict": return { ok: false, code: "skill_default_conflict" };
        case "in-progress": return { ok: false, code: "skill_default_in_progress" };
        case "forbidden": return { ok: false, code: "denied_action" };
        default: return { ok: false, code: "failed" };
      }
    }
    if (action === SKILL_DEFAULT_DISMISS_ACTION) {
      if (typeof deps.dismissSkillDefault !== "function") return { ok: false, code: "denied_action" };
      const outcome = await deps.dismissSkillDefault({ access: tier });
      return outcome?.ok === true ? { ok: true, code: "skill_default_dismissed" } : { ok: false, code: "failed" };
    }
    if (action === "skill.sync") {
      const agentId = value("agent");
      if (!SKILL_AGENT_RE.test(agentId)) return { ok: false, code: "denied_skill" };
      if (typeof deps.syncSkills !== "function") return { ok: false, code: "denied_action" };
      const result = await deps.syncSkills({ agentId });
      if (result?.reason === "sync_off") return { ok: false, code: "skill_sync_off" };
      return result?.ok === true ? { ok: true, code: "skill_sync_done" } : { ok: false, code: "skill_sync_failed" };
    }
    if (action === "skill.restoreApprove") {
      const agentId = value("agent");
      const proposalId = value("proposal");
      if (!SKILL_AGENT_RE.test(agentId) || !SKILL_PROPOSAL_ID_RE.test(proposalId)) return { ok: false, code: "denied_skill" };
      if (value("ack") !== "restore-approve") return { ok: false, code: "denied_confirm" };
      if (typeof deps.restoreApproveSkill !== "function") return { ok: false, code: "denied_action" };
      const result = await deps.restoreApproveSkill({ agentId, proposalId, access: tier });
      if (result?.ok !== true) {
        deps.logger?.warn?.(`memory-lancedb-namespaced: dashboard ${action} for ${agentId}/${proposalId} declined: ${describeText(result?.reason || "unknown")}`);
      }
      return { ok: result?.ok === true, code: skillResultCode(result, "skill_restore_approved") };
    }
    if (action === "skill.draft.apply" || action === "skill.draft.discard") {
      const agentId = value("agent");
      const draftId = value("draft");
      const rev = value("rev");
      if (!SKILL_AGENT_RE.test(agentId) || !SKILL_DRAFT_ID_RE.test(draftId) || !SKILL_REV_RE.test(rev)) return { ok: false, code: "denied_skill" };
      const apply = action === "skill.draft.apply";
      const ack = value("ack");
      const overwrite = apply && ack === "apply-draft-overwrite";
      if (ack !== (apply ? "apply-draft" : "discard-draft") && !overwrite) return { ok: false, code: "denied_confirm" };
      const handler = apply ? deps.applyForeignDraft : deps.discardForeignDraft;
      if (typeof handler !== "function") return { ok: false, code: "denied_action" };
      const result = await handler({ agentId, draftId, rev, overwrite, access: tier });
      if (result?.ok !== true) {
        deps.logger?.warn?.(`memory-lancedb-namespaced: dashboard ${action} for ${agentId}/${draftId} declined: ${describeText(result?.reason || "unknown")}`);
      }
      return { ok: result?.ok === true, code: skillResultCode(result, apply ? "skill_draft_applied" : "skill_draft_discarded") };
    }
    if (action === "compaction.start") {
      if (typeof deps.startCompaction !== "function") return { ok: false, code: "denied_action" };
      const partition = value("partition");
      if (!isPartitionId(partition)) return { ok: false, code: "denied_partition" };
      const started = await deps.startCompaction({ id: partition });
      return started?.ok === true
        ? { ok: true, code: "compaction_started" }
        : { ok: false, code: typeof started?.code === "string" ? started.code : "failed" };
    }
  } catch (error) {
    // Config writer errors may include the proposed credential; never forward them.
    const detail = action === "capture.jevKey.save" || action === "capture.jevKey.remove"
      ? "Jev credential update failed"
      : action?.startsWith("reminderDecision.") ? "Reminder decision update failed" : describeError(error);
    deps.logger?.warn?.(`memory-lancedb-namespaced: control write action failed: ${detail}`);
    // Lifecycle refusals (wrong state, active generation, ...) are the operator's to read, not a defect.
    if (action?.startsWith("reembedding.") && STATE_REFUSALS.has(error?.code)) return { ok: false, code: "denied_state" };
    const refused = action?.startsWith("reembedding.") ? switchRefusalCode(error) : null;
    if (refused) return { ok: false, code: refused };
    if (action?.startsWith("reembedding.") && error?.code === "egress_unacknowledged") return { ok: false, code: "denied_egress" };
    if (action?.startsWith("reembedding.egress.") && /^egress_(url_invalid|not_required)$/.test(String(error?.code))) return { ok: false, code: "denied_target" };
    if (action === "reembedding.switchback" && error?.code === "rollback_requires_acknowledgement") return { ok: false, code: "denied_ack" };
    return { ok: false, code: "failed" };
  }
  return { ok: false, code: "denied_action" };
}
