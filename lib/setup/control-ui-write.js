import { randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";

import {
  BGE_RERANKER_PROFILE,
  JINA_RERANKER_PROFILE,
  localEmbeddingPreparationTarget,
  pinnedLocalModelProfile,
} from "../providers/local-model-artifacts.js";
import { embeddingFingerprintId } from "../reembedding/fingerprint.js";
import { embeddingFingerprintFromNormalizedConfig } from "../reembedding/runtime-config.js";
import { isPartitionId } from "./control-ui-compaction.js";
import { validFeatureModelRequest } from "../featureModels.js";
import { validChatModelRequest } from "../chat-model.js";
import { COMPACTION_MODEL_UNSUPPORTED } from "../conversation-compaction-model.js";
import { TEMPERAMENT_DENIED, normalizeTemperamentRequest } from "../agent-temperament.js";
import { dashboardSetting, parseSettingValue } from "../dashboard-settings.js";
import { describeText } from "../log-redact.js";
import { validateInput } from "../input-limits.js";
export { createSettingMutator } from "../dashboard-settings.js";
export { createFeatureModelMutator } from "../featureModels.js";
export { createChatModelMutator } from "../chat-model.js";
export { createCompactionModelMutator, createPendingCompactionModels } from "../conversation-compaction-model.js";
export { createTemperamentMutator } from "../agent-temperament.js";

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
    detail: "Hosted reranking. Needs a key in reranker.apiKey or reranker.apiKeyEnv.",
    provider: "cohere",
    model: null,
    revision: null,
    needsKey: true,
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
  if (reranker.provider === "cohere") return "cohere";
  if (reranker.provider === "local-transformers") {
    const model = plainRecord(reranker.local) ? reranker.local.model : undefined;
    const match = RERANKER_CHOICES.find((choice) => choice.provider === "local-transformers" && choice.model === model);
    // An unset local model runs the bundled default, which is BGE.
    return match ? match.id : model === undefined ? "local-bge" : null;
  }
  return null;
}

/** Whether a key is configured for the hosted reranker; presence only, never the value. */
export function rerankerKeyConfigured(config = {}, env = {}) {
  const reranker = plainRecord(config.reranker) ? config.reranker : {};
  if (typeof reranker.apiKey === "string" && reranker.apiKey.trim()) return true;
  if (plainRecord(reranker.apiKey) && typeof reranker.apiKey.source === "string") return true;
  const envName = typeof reranker.apiKeyEnv === "string" ? reranker.apiKeyEnv.trim() : "";
  if (!envName) return false;
  return plainRecord(env) && typeof env[envName] === "string" && env[envName].trim() !== "";
}

/**
 * Build the next reranker config for one choice, preserving unrelated keys.
 * Pure, so the shape can be asserted without touching a config file.
 */
export function rerankerConfigPatch(choice, current = {}) {
  if (!choice) throw new Error("unknown reranker choice");
  const previous = plainRecord(current) ? current : {};
  const local = plainRecord(previous.local) ? previous.local : {};
  if (choice.provider === "disabled") {
    return { ...previous, provider: "disabled", enabled: false };
  }
  if (choice.provider === "cohere") {
    return { ...previous, provider: "cohere", enabled: true };
  }
  return {
    ...previous,
    provider: "local-transformers",
    enabled: true,
    local: { ...local, model: choice.model, revision: choice.revision },
  };
}

/** Create an OpenClaw config mutator for the reranking choice. */
export function createRerankerMutator({ api, pluginId = "memory-lancedb-namespaced" } = {}) {
  const mutateConfigFile = api?.runtime?.config?.mutateConfigFile;
  if (typeof mutateConfigFile !== "function") {
    throw new Error("OpenClaw mutateConfigFile capability is required for the reranker switch");
  }
  return async (choice) => mutateConfigFile({
    afterWrite: { mode: "auto" },
    mutate(draft) {
      const entry = draft?.plugins?.entries?.[pluginId];
      if (!plainRecord(entry)) throw new Error("active PLUR1BUS config entry is unavailable");
      const config = plainRecord(entry.config) ? entry.config : {};
      entry.config = { ...config, reranker: rerankerConfigPatch(choice, config.reranker) };
      return Object.freeze({ provider: choice.provider, model: choice.model });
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
  reminder_download_started: "Der Download wurde gestartet.",
  reminder_switched: "Die Reminder-Erkennung wurde umgeschaltet.",
  reminder_restart_started: "Der Modellserver wird neu gestartet.",
  reminder_restart_unchanged: "Der Neustart ist nur nach einem Ausfall des Modellservers verfügbar.",
  reminder_removed: "Das Modell wurde entfernt. Die Auswahl steht auf Automatisch.",
  reminder_not_ready: "Das Modell muss zuerst vollständig geladen und geprüft werden.",
  reminder_unsupported_platform: "Diese Plattform wird für lokale Modelle nicht unterstützt.",
  reminder_download_busy: "Es läuft bereits ein Download für das andere Modell.",
  reminder_non_commercial_license_acknowledgement_required: "Bestätige vor dem Download die LFM Open License v1.0.",
  reminder_config_write_unavailable: "Die Konfiguration kann in diesem Gateway nicht geändert werden.",
  reminder_runtime_unavailable: "Die lokale Modellverwaltung ist im Gateway derzeit nicht verfügbar.",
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
  temperament_saved: "Temperament saved to openclaw.json. OpenClaw reloads the plugin in about a minute; the agent then keeps its current mood but reacts and settles with the new temperament. An agent's own choice also sets the tone of its dreams and reply style; the \"All other agents\" row changes the mood only. Until the reload the select shows the saved choice and \"Running now\" the running temperament, marked as pending.",
  temperament_reset: "Temperament choice removed. After the plugin reload the agent uses what its row lists under \"Without a choice\".",
  temperament_unchanged: "Nothing to save: openclaw.json already holds this temperament for that agent. If the row is still marked pending, the plugin reload has not landed yet.",
  feature_model_saved: "Model selection saved to openclaw.json. The plugin reload takes about a minute; until then this page shows the running choice and marks the saved one as pending. Running jobs finish with their previous settings.",
  reranker_switched: "Reranking switched. The new provider is active for the next recall.",
  embedding_profile_switched: "Embedding target selected. Model preparation downloads and verifies it; the migration buttons appear once it is ready.",
  reembedding_planned: "Dry run complete. Review the estimate below, then start the copy.",
  reembedding_applied: "Copy finished into the isolated target generation. Nothing is switched yet.",
  reembedding_switched: "Active embedding generation switched. Recall now runs in the new vector space.",
  compaction_started: "Compaction started. The partition row shows its progress; storage numbers refresh with the next health scan.",
  denied_busy: "A compaction is already running. Let it finish first.",
  denied_partition: "Unknown partition.",
  denied_mode: "This dashboard is read-only. Set controlUi.writeActions to enable changes.",
  denied_token: "That form was stale. Reload the page and try again.",
  denied_action: "Unknown action.",
  denied_choice: "Unknown choice.",
  denied_value: "The value was refused. It is outside the allowed range, or it would archive memories that are still active.",
  denied_unknown_count: "Nothing was changed: the current memory counts are unavailable, so this cap cannot be checked against them. Wait for the next health scan and try again.",
  denied_key: "That provider needs a key first. Configure it under OpenClaw Secrets.",
  denied_not_ready: "The prepared target is not ready yet.",
  skill_approved: "Skill approved and applied through the OpenClaw Skill Workshop. New sessions of that agent load it.",
  skill_approved_partial: "Skill applied, but some evidence memories could not be marked yet. Approve once more to finish.",
  skill_rejected: "Skill declined. The Workshop draft is rejected and the name is blocked for future mining.",
  skill_retired: "Skill withdrawn: its Workshop directory was removed and the name is blocked for future mining.",
  denied_skill: "Unknown agent or proposal.",
  skill_not_found: "That proposal no longer exists in the ledger.",
  skill_not_pending: "That proposal is not pending any more. Reload the page.",
  skill_not_active: "That skill is not active, so there is nothing to withdraw.",
  skill_unbound: "That proposal has no Workshop binding (mined before the Workshop integration). It can only be declined.",
  skill_failed: "The Skill Workshop did not accept the change. The proposal is unchanged; see the gateway log.",
  failed: "The change did not go through. Nothing was altered.",
});

const SKILL_AGENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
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
  return "skill_failed";
}

/** Human-readable text for one action result code. */
export function writeResultText(code) {
  return Object.hasOwn(RESULTS, code) ? RESULTS[code] : null;
}

function allows(mode, action) {
  if (mode === "all") return true;
  if (mode === "reranker") return action === "reranker.set";
  return false;
}

/**
 * Apply one dashboard write action.
 * @param {object} options Action, submitted form, configured write mode, and runtime dependencies.
 * @returns {Promise<{code: string, ok: boolean}>} Stable result code for the banner.
 */
export async function applyControlUiWriteAction({ action, form, mode = "off", deps = {} } = {}) {
  if (!allows(mode, action)) return { ok: false, code: "denied_mode" };
  const value = (name) => {
    const raw = form?.get?.(name);
    return typeof raw === "string" ? raw.slice(0, 256) : "";
  };
  try {
    if (["reminderDecision.download", "reminderDecision.switch", "reminderDecision.remove", "reminderDecision.restart"].includes(action)) {
      if (typeof deps.reminderDecisionAction !== "function") return { ok: false, code: "denied_action" };
      const operation = action.slice("reminderDecision.".length);
      const choice = value("choice");
      const model = operation !== "switch" || choice === "local" ? value("model") : "";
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
    if (action === "capture.jevKey.save" || action === "capture.jevKey.remove") {
      const remove = action === "capture.jevKey.remove";
      const apiKey = form?.get?.("api_key") ?? "";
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
        if (error?.code === "denied_value" || error?.code === "denied_unknown_count") return { ok: false, code: error.code };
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
      // Audit line: no other record of a dashboard write exists besides the
      // host's config writer. Both values passed the closed checks above.
      deps.logger?.info?.(`memory-lancedb-namespaced: dashboard temperament.set agent=${request.agentId} temperament=${request.temperament || "(no own choice)"}`);
      return { ok: true, code: request.temperament ? "temperament_saved" : "temperament_reset" };
    }
    if (action === "reranker.set") {
      const choice = rerankerChoice(value("choice"));
      if (!choice) return { ok: false, code: "denied_choice" };
      if (choice.needsKey && !deps.rerankerKeyConfigured?.()) return { ok: false, code: "denied_key" };
      await deps.setReranker(choice);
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
      const prepared = deps.preparedTarget?.();
      if (!prepared?.profileId || !prepared?.fingerprintId) return { ok: false, code: "denied_not_ready" };
      const target = embeddingPlanTarget(prepared.profileId, prepared.fingerprintId);
      const planned = await deps.planReembedding({ id: deps.nextMigrationId(), target });
      const id = planned?.record?.id || planned?.plan?.id;
      const token = planned?.confirmation?.token;
      if (id && token) deps.confirmations.remember(id, token);
      return { ok: true, code: "reembedding_planned" };
    }
    if (action === "reembedding.apply" || action === "reembedding.switch") {
      const id = value("migration");
      const token = deps.confirmations.take(id);
      if (!token) return { ok: false, code: "denied_token" };
      if (action === "reembedding.apply") {
        await deps.applyReembedding({ id, token });
        return { ok: true, code: "reembedding_applied" };
      }
      await deps.switchReembedding({ id, token });
      deps.confirmations.forget(id);
      return { ok: true, code: "reembedding_switched" };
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
      const result = await handler({ agentId, proposalId });
      const code = skillResultCode(
        result,
        action === "skill.approve" ? "skill_approved" : action === "skill.reject" ? "skill_rejected" : "skill_retired",
      );
      if (result?.ok !== true) {
        deps.logger?.warn?.(`memory-lancedb-namespaced: dashboard ${action} for ${agentId}/${proposalId} declined: ${describeText(result?.reason || result?.text || "unknown")}`);
      }
      return { ok: result?.ok === true, code };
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
      : action?.startsWith("reminderDecision.") ? "Reminder decision update failed" : error?.message || error;
    deps.logger?.warn?.(`memory-lancedb-namespaced: control write action failed: ${detail}`);
    return { ok: false, code: "failed" };
  }
  return { ok: false, code: "denied_action" };
}
