import { createHash } from "node:crypto";
import { featureModelOverrides, knowledgeFallbackModels, projectFeatureModels } from "./featureModels.js";
import { knowledgeBodyCapacityChars, resolveKnowledgeBudget } from "./knowledge-update-budget.js";
import { projectChatModels, projectSubagentModels } from "./chat-model.js";
import { projectCompactionModels } from "./conversation-compaction-model.js";
import { projectAgentTemperaments } from "./agent-temperament.js";
import { projectExperienceCard } from "./setup/experience-webui.js";
import { activeCaptureChunkingId } from "./setup/control-ui-write.js";
import { resolveJevApiKey } from "./jev-chunk-decider.js";
import { canonicalFeatureSpec, projectDashboardSettings, projectPendingChanges } from "./dashboard-settings.js";
import { projectOperations } from "./dashboard-operations.js";
import { RERANK_PRESETS } from "./providers/reranker-remote.js";
import { normalizeDecisionConfig } from "./decision/config.js";

import { FEATURE_DEFINITIONS } from "./feature-definitions.js";
import { projectHealthWatch } from "./health-watch.js";
import { sliceUtf16Safe } from "./text-utils.js";
export { FEATURE_DEFINITIONS };

export const FEATURE_CARD_DEFINITIONS = Object.freeze([
  { id: "capture", feature: "autoCapture", category: "core", label: "Capture", dependencies: ["conversation_access"], purpose: "Stores each finished turn as memory." },
  { id: "recall", feature: "autoRecall", category: "recall", label: "Recall", dependencies: [], purpose: "Injects relevant memories into the prompt." },
  { id: "skill-miner", feature: "skillMiner", category: "core", label: "Skill Miner", dependencies: ["skill_workshop"], purpose: "Derives reusable skills from past conversations." },
  { id: "feature-cron", feature: "featureCronSetup", category: "core", label: "Feature Cron", dependencies: ["cron_dispatch"], purpose: "Registers the scheduled jobs the other features need." },
  { id: "rem", feature: "neo", category: "consolidation", label: "REM", dependencies: ["merging_route"], purpose: "Background consolidation of memories into patterns." },
  { id: "obsidian", feature: "obsidianBridge", category: "obsidian", label: "Obsidian Bridge", dependencies: [], purpose: "Mirrors memories into your Obsidian notes." },
  { id: "reranker", feature: "reranker", category: "recall", label: "Reranker", dependencies: ["reranker_runtime"], purpose: "Re-orders recall candidates for relevance." },
  { id: "merging", feature: "merging", category: "consolidation", label: "Merging", dependencies: [], purpose: "Decides whether two similar memories describe the same fact." },
  { id: "daily-consolidation", feature: "dailyConsolidation", category: "consolidation", label: "Daily Consolidation", dependencies: [], purpose: "Condenses each day's memories into a compact summary." },
  { id: "gc", feature: "garbageCollection", category: "consolidation", label: "Garbage Collection", dependencies: [], purpose: "Removes memories a retention policy no longer keeps. Inert without a policy." },
  { id: "emotion-t3", feature: "emotionTier3", category: "emotion", label: "Emotion Engine (T3)", dependencies: [], purpose: "Deep affective analysis of a turn. Stays inert without a provider." },
  { id: "knowledge-promotion", feature: "knowledgePromotion", category: "consolidation", label: "Knowledge Promotion", dependencies: [], purpose: "Promotes recurring findings into long-term knowledge." },
  { id: "critical-push", feature: "criticalPush", category: "core", label: "Critical Push", dependencies: [], purpose: "Sends urgent memory findings to the operator." },
  { id: "afterthought", feature: "afterthought", category: "core", label: "Afterthought", dependencies: [], purpose: "Revisits a finished turn for what was missed. Needs skill miner or merging." },
  { id: "persona-voice", feature: "personaVoice", category: "emotion", label: "Persona Voice", dependencies: [], purpose: "Evolves the agent's voice from observed conversations. Needs the skill miner." },
  { id: "dream-echo", feature: "dreamEcho", category: "consolidation", label: "Dream Echo", dependencies: [], purpose: "Surfaces material that dreaming consolidated." },
  { id: "continuity", feature: "continuityEngine", category: "recall", label: "Continuity Engine", dependencies: [], purpose: "Carries themes across sessions; also gates pattern surfacing and the taste gate." },
  { id: "reply-outcome", feature: "replyOutcomeTracking", category: "recall", label: "Reply Outcome Tracking", dependencies: [], purpose: "Records how replies landed, to learn from them." },
  { id: "contradiction", feature: "contradictionDisclosure", category: "recall", label: "Contradiction Disclosure", dependencies: [], purpose: "Points out when a recalled memory conflicts with the current turn." },
  { id: "semantic-lens", feature: "semanticLens", category: "recall", label: "Semantic Lens", dependencies: [], purpose: "Projects memories onto a semantic index for sharper recall." },
  { id: "query-refinement", feature: "queryRefinement", category: "recall", label: "Query Refinement", dependencies: [], purpose: "Rewrites a recall query before searching." },
  { id: "decision-trace", feature: "decisionTrace", category: "recall", label: "Decision Trace", dependencies: [], purpose: "Records why a memory was recalled. Injecting it into the prompt stays a separate opt-in." },
  { id: "semantic-compression", feature: "semanticCompression", category: "recall", label: "Semantic Compression", dependencies: [], purpose: "Condenses recalled material before it reaches the prompt." },
  { id: "neo", feature: "neo", category: "consolidation", label: "Neo Layer", dependencies: [], purpose: "Additive cognitive layer over the memory store." },
  { id: "meta-cognition", feature: "metaCognition", category: "recall", label: "Meta Cognition", dependencies: [], purpose: "Observes the agent's own recall quality." },
  { id: "temporal-context", feature: "temporalContext", category: "recall", label: "Temporal Context", dependencies: [], purpose: "Adds time-awareness to recall ranking." },
  { id: "reactivation", feature: "conversationReactivationRecall", category: "recall", label: "Reactivation Recall", dependencies: [], purpose: "Brings open threads back after a long pause." },
  { id: "reaction-nudge", feature: "reactionNudge", category: "emotion", label: "Reaction Nudge", dependencies: [], purpose: "Suggests a reaction emoji where the channel supports it." },
  { id: "morning-review", feature: "morningReview", category: "obsidian", label: "Morning Review", dependencies: [], purpose: "Reviews eligible vault notes in order of recent changes." },
  { id: "evening-review", feature: "eveningReview", category: "obsidian", label: "Evening Review", dependencies: [], purpose: "Checks outstanding items in all open review bundles and analyzes vault records." },
  // Settings-only cards: no single feature switch of their own.
  { id: "style-directive", feature: null, category: "emotion", label: "Style Directive", dependencies: [], purpose: "Shapes how a reply reads: time of day, opinion, asking back." },
  { id: "embedding", feature: null, category: "core", label: "Embedding", dependencies: [], purpose: "Controls text cleaning and local ONNX execution for vector embeddings." },
  { id: "reminders", feature: null, category: "core", label: "Reminders", dependencies: [], purpose: "Controls how due reminders are delivered, asked about, and learned." },
  { id: "runtime", feature: null, category: "runtime", label: "Runtime & Caches", dependencies: [], purpose: "Controls language, startup prewarm, caches, compaction, timeouts, and log watch." },
]);

const PAUSED_WORKSPACE_HOOKS = Object.freeze([
  "automatic_capture",
  "automatic_recall",
  "embedding",
  "reranking",
  "skill_miner",
  "workspace_cron",
  "workspace_obsidian",
  "workspace_maintenance",
]);

// Command templates, not rendered paths: the operator fills in their own.
const OBSIDIAN_SETUP_COMMANDS = Object.freeze([
  { id: "detect", command: "plur1bus-obsidian detect --session <key>", purpose: "List the Obsidian targets found on this machine." },
  { id: "use", command: "plur1bus-obsidian use --session <key> --path <target>", purpose: "Adopt an existing target and receive a one-time token." },
  { id: "create", command: "plur1bus-obsidian create --session <key> --path <target>", purpose: "Create a new target and receive a one-time token." },
  { id: "confirm", command: "plur1bus-obsidian confirm --session <key> --path <target> --token <token>", purpose: "Redeem the token; only this step writes the receipt." },
]);

const SAFE_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SAFE_PUBLIC_ID_RE = /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/;
const SAFE_ERROR_CODE_RE = /^[a-z][a-z0-9_:-]{0,63}$/;
const SAFE_MIGRATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const SAFE_FINGERPRINT_RE = /^embedding:v1:sha256:[a-f0-9]{64}$/;
const SAFE_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const DIMENSION_MODES = new Set(["fixed", "selectable", "probe_required"]);
const PUBLIC_MODEL_LICENSES = new Set(["CC-BY-NC-4.0", "Apache-2.0"]);
const REEMBEDDING_STATES = new Set([
  "planned",
  "confirmed",
  "running",
  "validating",
  "ready_to_switch",
  "switching",
  "completed",
  "failed",
  "rollback_planned",
  "rolling_back",
  "rolled_back",
  "cancelled",
]);
const MODEL_PREPARATION_STATES = new Set([
  "blocked",
  "downloading",
  "validating",
  "ready",
  "failed",
  "interrupted",
]);
const MODEL_PREPARATION_SUGGESTION_STATES = new Set([
  "not_required",
  "recommended",
  "empty_source",
  "blocked_insufficient_disk",
]);
const MODEL_PREPARATION_NEXT_ACTIONS = new Set([
  "none",
  "plan_with_explicit_confirmation",
  "confirm_empty_generation_switch",
]);

// Each capability lists every place its key may legitimately live. `apiKey`
// holds a literal or a SecretRef, `apiKeyEnv` names an environment variable
// instead. Reading only `apiKey` reported "missing" for a working Cohere
// reranker configured through `apiKeyEnv`, so both are checked.
//
// The rest mirrors the runtime's own resolution, because the table is only
// useful if it agrees with what actually runs:
// - `envDefault`: the variable the runtime falls back to when neither config
//   path is set (`resolveConfiguredApiKey(cfg, "${OPENAI_API_KEY}")`). A
//   default install with the key in the environment used to read "missing"
//   while embeddings were demonstrably working.
// - `keyless`: providers that never need a key (local models, disabled).
// - `optional`: a capability that is simply not switched on, as opposed to one
//   that is switched on and lacks its key.
// - `hostRouted`: falls back to OpenClaw's own model route when it has no key.
const CREDENTIAL_DEFINITIONS = Object.freeze([
  ["embedding", Object.freeze({
    paths: [["embedding", "apiKey"], ["embedding", "apiKeyEnv"]],
    envDefault: "OPENAI_API_KEY",
    keyless: (config) => ["local-transformers", "local-inference"].includes(getPath(config, ["embedding", "provider"])),
  })],
  ["embeddingFallback", Object.freeze({
    paths: [["embedding", "fallback", "apiKey"], ["embedding", "fallback", "apiKeyEnv"]],
    envDefault: "OPENAI_API_KEY_FALLBACK",
    optional: (config) => !isPlainRecord(getPath(config, ["embedding", "fallback"])),
  })],
  ["reranker", Object.freeze({
    paths: [["reranker", "apiKey"], ["reranker", "apiKeyRef"], ["reranker", "apiKeyEnv"]],
    // normalizeRerankerConfig counts only a key named in the config, so the variable alone leaves the reranker off.
    envDefaultUnused: true,
    envDefault: (config) => RERANK_PRESETS[getPath(config, ["reranker", "provider"])]?.defaultEnv ?? null,
    keyless: (config) => {
      const provider = getPath(config, ["reranker", "provider"]);
      if (provider === "local-transformers" || provider === "disabled" || getPath(config, ["reranker", "enabled"]) === false) {
        return true;
      }
      if (provider === "remote") {
        const hasExplicit = [
          getPath(config, ["reranker", "apiKey"]),
          getPath(config, ["reranker", "apiKeyRef"]),
          getPath(config, ["reranker", "apiKeyEnv"]),
        ].some((value) => (typeof value === "string" && value.trim() !== "") || (isPlainRecord(value) && typeof value.source === "string"));
        return !hasExplicit;
      }
      return false;
    },
  })],
  ["merging", Object.freeze({ paths: [["merging", "apiKey"], ["merging", "apiKeyRef"], ["merging", "apiKeyEnv"]], hostRouted: true })],
  ["knowledgePromotion", Object.freeze({ paths: [["schicht15", "apiKey"], ["schicht15", "apiKeyRef"], ["schicht15", "apiKeyEnv"]], hostRouted: true })],
  ["skillMiner", Object.freeze({ paths: [["skillMiner", "apiKey"], ["skillMiner", "apiKeyRef"], ["skillMiner", "apiKeyEnv"]], hostRouted: true })],
  ["criticalPush", Object.freeze({ paths: [["criticalPush", "apiKey"], ["criticalPush", "apiKeyRef"], ["criticalPush", "apiKeyEnv"]], hostRouted: true })],
  ["emotionTier3", Object.freeze({ paths: [["emotion", "t3", "apiKey"], ["emotion", "t3", "apiKeyRef"], ["emotion", "t3", "apiKeyEnv"]], hostRouted: true })],
  ["remindersJev", Object.freeze({
    paths: [["reminders", "jev", "apiKey"], ["reminders", "jev", "apiKeyEnv"]],
    envDefault: "TYPESAFE_API_KEY",
    optional: (config, env) => (
      normalizeDecisionConfig(config).provider !== "jev"
      && !getPath(config, ["reminders", "jev", "apiKey"])
      && !getPath(config, ["reminders", "jev", "apiKeyEnv"])
      && !envHasValue(env, "TYPESAFE_API_KEY")
    ),
  })],
  ["captureChunkingJev", Object.freeze({
    paths: [["captureChunkingJev", "apiKey"], ["captureChunkingJev", "apiKeyEnv"]],
    envDefault: "TYPESAFE_API_KEY",
    optional: (config, env) => (
      config?.captureChunkingMode !== "automatisch"
      && !getPath(config, ["captureChunkingJev", "apiKey"])
      && !getPath(config, ["captureChunkingJev", "apiKeyEnv"])
      && !envHasValue(env, "TYPESAFE_API_KEY")
    ),
  })],
]);

function isPlainRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Presence only. The value itself is never read into the projection.
function envHasValue(env, name) {
  return isPlainRecord(env) && typeof env[name] === "string" && env[name].trim() !== "";
}

function getPath(value, path) {
  let current = value;
  for (const segment of path) {
    if (!current || typeof current !== "object" || !Object.hasOwn(current, segment)) return undefined;
    current = current[segment];
  }
  return current;
}

function configuredCredential(value, kind = "plaintext") {
  if (value === undefined || value === null || value === "") return { status: "missing", source: null };
  if (typeof value === "string") {
    if (!value.trim()) return { status: "missing", source: null };
    return { status: "configured", source: kind };
  }
  if (value && typeof value === "object" && ["env", "store", "file", "exec"].includes(value.source)) {
    return { status: "configured", source: value.source };
  }
  return { status: "invalid", source: null };
}

// Takes the first path that carries a value, so a capability configured through
// `apiKeyEnv` or `apiKeyRef` is not reported as missing just because `apiKey`
// is unset. The resolved path travels with the result: the dashboard used to
// print a fixed `<section>.apiKey` label even when the key actually sat in
// `apiKeyEnv`, which pointed the reader at the wrong config line.
function resolveCredential(config, definition, env) {
  const { paths } = definition;
  const defaultPath = paths[0].join(".");
  if (definition.keyless?.(config)) return { status: "not_required", source: null, path: defaultPath };
  if (definition.optional?.(config, env)) return { status: "optional", source: null, path: defaultPath };
  for (const path of paths) {
    const leaf = path.at(-1);
    const kind = leaf === "apiKeyEnv" ? "env" : leaf === "apiKeyRef" ? "store" : "plaintext";
    const resolved = configuredCredential(getPath(config, path), kind);
    if (resolved.status !== "missing") return { ...resolved, path: path.join(".") };
  }
  const envDefault = typeof definition.envDefault === "function" ? definition.envDefault(config) : definition.envDefault;
  if (envDefault && envHasValue(env, envDefault)) {
    if (definition.envDefaultUnused) return { status: "missing", source: "env_unused", path: [...paths[0].slice(0, -1), "apiKeyEnv"].join(".") };
    return { status: "configured", source: "env_default", path: envDefault };
  }
  return { status: "missing", source: definition.hostRouted ? "host_route" : null, path: defaultPath };
}

function featureReason(definition, config, hooks, policy, capabilities) {
  if (policy?.enabled === false) return "workspace_disabled";
  if (definition.dependency === "conversationAccess" && hooks?.allowConversationAccess !== true) {
    return "conversation_access_disabled";
  }
  if (definition.dependency === "skillWorkshop" && capabilities?.skillWorkshop !== true) {
    return "skill_workshop_unavailable";
  }
  if (definition.dependency === "cronDispatch" && capabilities?.cronDispatch !== true) {
    return "cron_dispatch_unavailable";
  }
  if (definition.dependency === "rerankerRuntime" && capabilities?.reranker !== true) {
    return "reranker_unavailable";
  }
  return null;
}

function projectProvider(value) {
  if (!value || typeof value !== "object") return null;
  const output = {};
  for (const key of ["provider", "model", "revision", "dimensions", "fingerprint"]) {
    const item = value[key];
    if ((typeof item === "string" && item) || (key === "dimensions" && Number.isInteger(item) && item > 0)) {
      output[key] = item;
    }
  }
  return Object.keys(output).length > 0 ? output : null;
}

function projectEmbeddingDimensionProfile(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.id !== "string" || !SAFE_PUBLIC_ID_RE.test(value.id)) return null;
  if (typeof value.provider !== "string" || !SAFE_PUBLIC_ID_RE.test(value.provider)) return null;
  if (typeof value.model !== "string" || !SAFE_MODEL_RE.test(value.model)) return null;
  if (!DIMENSION_MODES.has(value.mode) || value.verification !== "runtime_vector") return null;
  const dimensions = [value.defaultDimensions, value.minDimensions, value.maxDimensions];
  if (value.mode === "probe_required") {
    if (dimensions.some((entry) => entry !== null) || !Array.isArray(value.presets) || value.presets.length !== 0) {
      return null;
    }
  } else if (dimensions.some((entry) => !Number.isSafeInteger(entry) || entry < 1)) {
    return null;
  }
  if (!Array.isArray(value.presets) || value.presets.length > 32) return null;
  const presets = [...new Set(value.presets)];
  if (
    presets.length !== value.presets.length
    || presets.some((entry) => !Number.isSafeInteger(entry) || entry < 1)
    || presets.some((entry, index) => index > 0 && entry <= presets[index - 1])
  ) return null;
  const output = {
    id: value.id,
    provider: value.provider,
    model: value.model,
    mode: value.mode,
    defaultDimensions: value.defaultDimensions,
    minDimensions: value.minDimensions,
    maxDimensions: value.maxDimensions,
    presets,
    current: value.current === true,
    verification: "runtime_vector",
  };
  if (value.presetOnly === true) output.presetOnly = true;
  if (PUBLIC_MODEL_LICENSES.has(value.license)) output.license = value.license;
  if (value.commercialUse === false) output.commercialUse = false;
  if (Number.isSafeInteger(value.selectedDimensions) && value.selectedDimensions > 0) {
    output.selectedDimensions = value.selectedDimensions;
  }
  return output;
}

function projectNamespace(value) {
  if (!value || typeof value !== "object") return null;
  const output = {};
  if (typeof value.id === "string" && SAFE_PUBLIC_ID_RE.test(value.id)) output.id = value.id;
  if (Number.isInteger(value.dimensions) && value.dimensions > 0) output.dimensions = value.dimensions;
  if (Number.isInteger(value.rows) && value.rows >= 0) output.rows = value.rows;
  return Object.hasOwn(output, "id") ? output : null;
}

function projectMigration(value) {
  if (!value || typeof value !== "object") return null;
  const output = {};
  if (typeof value.id === "string" && SAFE_MIGRATION_ID_RE.test(value.id)) output.id = value.id;
  if (typeof value.state === "string" && REEMBEDDING_STATES.has(value.state)) output.state = value.state;
  if (value.failureCode === null || (typeof value.failureCode === "string" && SAFE_ERROR_CODE_RE.test(value.failureCode))) {
    // The lifecycle notes the operator's own cancel as error "cancelled"; that is no failure to report.
    output.failureCode = value.state === "cancelled" ? null : value.failureCode;
  }
  for (const key of ["processed", "total", "estimatedBytes", "targetDimensions", "checkpointBytes"]) {
    if (Number.isInteger(value[key]) && value[key] >= 0) output[key] = value[key];
  }
  if (typeof value.targetFingerprint === "string" && SAFE_FINGERPRINT_RE.test(value.targetFingerprint)) {
    output.targetFingerprint = value.targetFingerprint;
  }
  if (["passed", "probe_deferred_local_artifact"].includes(value.targetProbeStatus)) {
    output.targetProbeStatus = value.targetProbeStatus;
  }
  return Object.keys(output).length > 0 ? output : null;
}

function projectModelPreparationSuggestion(value) {
  if (value === null || value === undefined) return null;
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (
    typeof value.required !== "boolean"
    || !MODEL_PREPARATION_SUGGESTION_STATES.has(value.status)
    || !MODEL_PREPARATION_NEXT_ACTIONS.has(value.nextAction)
  ) return null;
  for (const key of ["rows", "targetBytes", "requiredFreeBytes"]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) return null;
  }
  if (value.freeBytes !== null && (!Number.isSafeInteger(value.freeBytes) || value.freeBytes < 0)) return null;
  return {
    required: value.required,
    status: value.status,
    rows: value.rows,
    targetBytes: value.targetBytes,
    requiredFreeBytes: value.requiredFreeBytes,
    freeBytes: value.freeBytes,
    nextAction: value.nextAction,
  };
}

function projectModelPreparation(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if (!MODEL_PREPARATION_STATES.has(value.state)) return null;
  if (typeof value.profileId !== "string" || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(value.profileId)) return null;
  if (typeof value.model !== "string" || !SAFE_MODEL_RE.test(value.model)) return null;
  const revision = value.modelRevision ?? value.revision;
  if (typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision)) return null;
  if (!Number.isSafeInteger(value.dimensions) || value.dimensions < 1) return null;
  for (const key of ["bytesCompleted", "bytesTotal", "artifactsCompleted", "artifactsTotal"]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < 0) return null;
  }
  if (value.bytesCompleted > value.bytesTotal || value.artifactsCompleted > value.artifactsTotal) return null;
  const targetFingerprintId = value.targetFingerprintId === null
    ? null
    : typeof value.targetFingerprintId === "string" && SAFE_FINGERPRINT_RE.test(value.targetFingerprintId)
      ? value.targetFingerprintId
      : undefined;
  if (targetFingerprintId === undefined) return null;
  const errorCode = value.errorCode === null
    ? null
    : typeof value.errorCode === "string" && SAFE_ERROR_CODE_RE.test(value.errorCode)
      ? value.errorCode
      : undefined;
  if (errorCode === undefined) return null;
  const license = PUBLIC_MODEL_LICENSES.has(value.license) ? value.license : null;
  return {
    state: value.state,
    profileId: value.profileId,
    model: value.model,
    revision,
    dimensions: value.dimensions,
    license,
    commercialUse: value.commercialUse !== false,
    bytesCompleted: value.bytesCompleted,
    bytesTotal: value.bytesTotal,
    artifactsCompleted: value.artifactsCompleted,
    artifactsTotal: value.artifactsTotal,
    targetFingerprintId,
    reembedding: projectModelPreparationSuggestion(value.reembedding),
    errorCode,
  };
}

function opaqueWorkspaceReference(value) {
  const digest = createHash("sha256").update(value, "utf8").digest("hex").slice(0, 62);
  return `workspace-ref:w-${digest}`;
}

function projectWorkspaceIdentity(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 1024) return null;
  return SAFE_PUBLIC_ID_RE.test(value) ? value : opaqueWorkspaceReference(value);
}

function projectWorkspaceOverride(value) {
  if (!value || typeof value !== "object") return null;
  if (typeof value.agentId !== "string" || !SAFE_AGENT_ID_RE.test(value.agentId)) return null;
  const workspace = projectWorkspaceIdentity(value.workspaceIdentity);
  if (!workspace || typeof value.enabled !== "boolean" || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    return null;
  }
  return {
    agentId: value.agentId,
    workspace,
    enabled: value.enabled,
    revision: value.revision,
  };
}

function projectWorkspaceMatrix(values) {
  const overrides = Array.isArray(values)
    ? values.map(projectWorkspaceOverride).filter(Boolean)
    : [];
  overrides.sort((left, right) => (
    left.agentId.localeCompare(right.agentId) || left.workspace.localeCompare(right.workspace)
  ));
  return {
    defaultEnabled: true,
    overrides,
    disabledWorkspaceEffects: [...PAUSED_WORKSPACE_HOOKS],
  };
}

function projectFeatureCards(features) {
  return FEATURE_CARD_DEFINITIONS.map((definition) => {
    const feature = definition.feature === null
      ? { configured: true, effective: true, reason: null } // a settings-only card is always "on"
      : features[definition.feature] || { configured: false, effective: false, reason: "feature_unavailable" };
    return {
      id: definition.id,
      category: definition.category || "core",
      label: definition.label,
      configured: feature.configured === true,
      effective: feature.effective === true,
      reason: feature.reason ?? null,
      dependencies: [...definition.dependencies],
      purpose: definition.purpose ?? null,
      configurationSurface: "/config",
      credentialSurface: "/secrets",
      audit: "openclaw_config_audit",
    };
  });
}

function unavailableMemoryHealth() {
  return {
    status: "unavailable",
    namespaces: [],
    cards: { largestAgentCards: null, byAgent: [], byWorkspace: [], byUser: [], byPrimaryAgent: [] },
    storage: { bytes: null, complete: false },
    lastError: { component: "health", code: "health_unavailable" },
    observedAt: 0,
  };
}

function projectHealthCounts(value, name, { allowUnknown = false } = {}) {
  if (!Array.isArray(value)) throw new Error(`invalid ${name} health count group`);
  const seen = new Set();
  const counts = value.map((entry) => {
    if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || !SAFE_PUBLIC_ID_RE.test(entry.id)) {
      throw new Error(`invalid ${name} health count id`);
    }
    const validCount = (allowUnknown && entry.cards === null)
      || (Number.isSafeInteger(entry.cards) && entry.cards >= 0);
    if (!validCount || seen.has(entry.id)) {
      throw new Error(`invalid ${name} health count`);
    }
    seen.add(entry.id);
    // Rows the gc cap applies to; anything unusable stays unknown.
    return entry.gcCards === undefined ? { id: entry.id, cards: entry.cards } : {
      id: entry.id,
      cards: entry.cards,
      gcCards: Number.isSafeInteger(entry.gcCards) && entry.gcCards >= 0 ? entry.gcCards : null,
    };
  });
  return counts.toSorted((left, right) => left.id.localeCompare(right.id));
}

function projectMemoryHealth(value) {
  if (!value || typeof value !== "object" || !["ready", "degraded", "unavailable"].includes(value.status)) {
    return unavailableMemoryHealth();
  }
  try {
    if (!Array.isArray(value.namespaces) || !value.cards || typeof value.cards !== "object") {
      throw new Error("invalid health payload");
    }
    if (!value.storage || typeof value.storage !== "object" || typeof value.storage.complete !== "boolean") {
      throw new Error("invalid health storage");
    }
    const namespaces = value.namespaces.map(projectNamespace).filter(Boolean);
    if (namespaces.length !== value.namespaces.length) throw new Error("invalid health namespace");
    const bytes = value.storage.bytes;
    if (bytes !== null && (!Number.isSafeInteger(bytes) || bytes < 0)) throw new Error("invalid health storage bytes");
    let lastError = null;
    if (value.lastError !== null && value.lastError !== undefined) {
      if (
        !value.lastError || typeof value.lastError !== "object"
        || typeof value.lastError.component !== "string" || !SAFE_ERROR_CODE_RE.test(value.lastError.component)
        || typeof value.lastError.code !== "string" || !SAFE_ERROR_CODE_RE.test(value.lastError.code)
      ) throw new Error("invalid health error");
      lastError = { component: value.lastError.component, code: value.lastError.code };
    }
    return {
      status: value.status,
      namespaces,
      cards: {
        // Fail closed, like the health module's own normalizer.
        largestAgentCards: Number.isSafeInteger(value.cards.largestAgentCards) && value.cards.largestAgentCards >= 0
          ? value.cards.largestAgentCards
          : null,
        byAgent: projectHealthCounts(value.cards.byAgent, "agent"),
        byWorkspace: projectHealthCounts(value.cards.byWorkspace, "workspace"),
        byUser: projectHealthCounts(value.cards.byUser, "user"),
        byPrimaryAgent: projectHealthCounts(value.cards.byPrimaryAgent ?? [], "primary agent", { allowUnknown: true }),
      },
      storage: { bytes, complete: value.storage.complete },
      lastError,
      observedAt: Number.isSafeInteger(value.observedAt) && value.observedAt >= 0 ? value.observedAt : 0,
    };
  } catch {
    return unavailableMemoryHealth();
  }
}

function stateForReembeddingStep(state, step) {
  // Idle: nothing runs. "next" names the first step to take; "current" read
  // as "in progress" right above the line "No active re-embedding migration".
  if (!state) return step === "dry-run" ? "next" : "pending";
  if (["planned", "confirmed"].includes(state)) {
    return ["dry-run", "estimate", "target-fingerprint"].includes(step) ? "complete" : "pending";
  }
  if (state === "running") {
    if (["dry-run", "estimate", "target-fingerprint"].includes(step)) return "complete";
    return step === "checkpoint" ? "current" : "pending";
  }
  if (state === "validating") {
    if (["dry-run", "estimate", "target-fingerprint", "checkpoint"].includes(step)) return "complete";
    return step === "validation" ? "current" : "pending";
  }
  if (["ready_to_switch", "switching"].includes(state)) {
    if (["dry-run", "estimate", "target-fingerprint", "checkpoint", "validation"].includes(step)) return "complete";
    return step === "switch" ? "current" : "pending";
  }
  if (state === "completed") {
    if (step === "rollback") return "ready";
    return "complete";
  }
  if (["rollback_planned", "rolling_back"].includes(state)) {
    if (step === "rollback") return "current";
    return "complete";
  }
  if (state === "rolled_back") return "complete";
  // Only the operator cancels, and only a run that started can fail. Both have a plan behind them.
  if (["dry-run", "estimate", "target-fingerprint"].includes(step)) return "complete";
  return step === "checkpoint" ? state : "pending";
}

/**
 * Obsidian target readiness. Deliberately path-free: this projection omits
 * filesystem paths everywhere else, and a screenshot of the tab should not
 * leak a home directory. The operator gets the exact commands instead, and
 * `plur1bus-obsidian detect` prints the candidate paths locally.
 */
// 7.12.48: geminte Skills fuer das Dashboard. Alles auf den Karten ist
// LLM-Ausgabe aus Gedaechtnis-Auszuegen: Whitelist fuer Status, feste
// Laengen fuer Text, Zahlen nur als endliche Werte.
const SKILL_PROPOSAL_STATUS = new Set(["pending_review", "activation_partial", "active"]);
const SKILL_WORKSHOP_MODES = new Set(["host", "on", "off"]);
const SKILL_WORKSHOP_HOST_MODES = new Set(["auto", "propose", "off"]);
const SKILL_WORKSHOP_DISPLAY_MODES = new Set([...SKILL_WORKSHOP_HOST_MODES, "unknown"]);
const SKILL_WORKSHOP_MODE_SOURCES = new Set(["config", "default", "invalid", "disabled", "unknown"]);
const SKILL_DEFAULT_NOTICE_CODES = new Set(["skill-curator-auto", "skill-sync-off"]);

function boundedText(value, max) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  return text.length > max ? `${sliceUtf16Safe(text, 0, max - 1)}…` : text;
}

function finiteOrNull(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function projectSupersessionFailures(value) {
  if (!value || typeof value !== "object") return null;
  return Object.fromEntries(["timeout", "provider", "invalid"].map(key => {
    const n = value[key];
    return [key, Number.isSafeInteger(n) && n >= 0 ? n : 0];
  }));
}

function projectSupersessionBackfill(value) {
  if (!value || typeof value !== "object") return null;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const failures = projectSupersessionFailures(value.failures);
  return {
    ...(failures && { failures }),
    enabled: value.enabled === true,
    checkedRows: count(value.checkedRows),
    eligibleRows: count(value.eligibleRows),
    openFailures: count(value.openFailures),
    finalFailures: count(value.finalFailures),
    callsToday: count(value.callsToday),
    cursorAt: Number.isSafeInteger(value.cursorAt) && value.cursorAt > 0 && value.cursorAt <= 1e15 ? value.cursorAt : null,
    done: value.done === true,
  };
}

function projectSupersessionRecall(summary, mode) {
  if ((mode !== "shadow" && mode !== "on") || !summary?.total || !Array.isArray(summary.byAgent)) return null;
  const keys = ["recalls", "marked", "inserted", "plannedMarked", "plannedInserted", "timeouts", "ms", "maxMs", "avgMs", "timeoutRate"];
  const counts = (row) => Object.fromEntries(keys.map((key) => {
    const value = row[key];
    return [key, Number.isFinite(value) && value >= 0 ? value : 0];
  }));
  return {
    byAgent: summary.byAgent
      .filter((row) => typeof row?.agentId === "string" && SAFE_AGENT_ID_RE.test(row.agentId))
      .map((row) => {
        const backfill = projectSupersessionBackfill(row.backfill);
        const scanFailures = projectSupersessionFailures(row.scanFailures);
        return { agentId: row.agentId, ...counts(row), ...(scanFailures && { scanFailures }), ...(backfill && { backfill }) };
      }),
    total: counts(summary.total),
  };
}

function projectSkillProposal(value) {
  if (!value || typeof value !== "object") return null;
  const id = typeof value.id === "string" && /^[0-9a-f-]{36}$/i.test(value.id) ? value.id : "";
  if (!id || !SKILL_PROPOSAL_STATUS.has(value.status)) return null;
  const evidence = value.evidence && typeof value.evidence === "object" ? value.evidence : {};
  const memories = Array.isArray(evidence.memoryIds) ? evidence.memoryIds.length : 0;
  const skillPath = typeof value.activation?.skillPath === "string" ? value.activation.skillPath : "";
  const discoveredAt = typeof value.proposedAt === "string" && !Number.isNaN(Date.parse(value.proposedAt))
    ? new Date(value.proposedAt).toISOString()
    : "";
  const hostState = SKILL_HOST_STATES.has(value.hostState) ? value.hostState : "";
  const isUpdate = value.openClawWorkshop?.operation === "update" || Boolean(value.updateOf);
  return {
    id,
    skillName: boundedText(value.skillName, 80),
    title: boundedText(value.skillTitle, 160) || boundedText(value.skillName, 80) || id,
    status: value.status,
    bound: typeof value.openClawWorkshop?.proposalId === "string" && value.openClawWorkshop.proposalId.length > 0,
    location: /[\\/]workshop-skills[\\/]/.test(skillPath) ? "workshop" : skillPath ? "workspace" : "",
    category: boundedText(value.category, 40),
    grade: boundedText(evidence.grade, 80),
    confidence: finiteOrNull(evidence.llmConfidence),
    score: finiteOrNull(evidence.score),
    memories,
    discoveredAt,
    description: boundedText(value.description, 600),
    benefit: boundedText(value.benefit, 400),
    instructions: boundedText(value.instructions, 4000),
    examples: (Array.isArray(value.examples) ? value.examples : [])
      .map((example) => boundedText(example, 300))
      .filter(Boolean)
      .slice(0, 8),
    // Optional additions: absent unless the Workshop sync or the confidence floor produced them.
    ...(hostState ? { hostState, targetArchived: hostState === "archived" && isUpdate && value.status === "pending_review", restorable: hostState === "archived" } : {}),
    ...(evidence.autoApplyHold === "low_confidence_for_auto_apply"
      ? { autoApplyHold: "low_confidence_for_auto_apply", autoApplyMinConfidence: finiteOrNull(evidence.autoApplyMinConfidence) }
      : {}),
  };
}

const SKILL_HOST_STATES = new Set(["live", "archived", "missing", "unknown", "n/a"]);
const SKILL_HOST_ORIGINS = new Set(["curator", "review", "agent", "user", "plur1bus"]);
const SKILL_HOST_ERROR_CODES = new Set(["host_unreachable", "scope_missing", "sync_unavailable", "bad_response"]);
const SKILL_DRAFT_KINDS = new Set(["plur1bus", "foreign", "orphan"]);

/** Allowlisted view of one agent's Workshop sidecar. Host text is bounded; enums are closed. */
function projectSkillHostView(value) {
  if (!value || typeof value !== "object") return null;
  const skills = value.skills && typeof value.skills === "object" ? value.skills : {};
  const archived = Object.entries(skills).filter(([, entry]) => entry?.state === "archived");
  const drafts = (Array.isArray(value.drafts) ? value.drafts : [])
    .filter((draft) => draft && typeof draft.id === "string" && /^[a-z0-9][a-z0-9-]{5,120}$/.test(draft.id))
    .map((draft) => ({
      id: draft.id,
      skillName: boundedText(draft.skillName, 80),
      summary: boundedText(draft.summary, 300),
      createdAtMs: finiteOrNull(draft.createdAtMs),
      kind: SKILL_DRAFT_KINDS.has(draft.kind) ? draft.kind : "foreign",
      ...(typeof draft.rev === "string" && /^[a-f0-9]{64}$/.test(draft.rev) ? { rev: draft.rev } : {}),
      ...(Number.isSafeInteger(draft.bytes) ? { bytes: draft.bytes } : {}),
      ...(typeof draft.excerpt === "string" ? { excerpt: boundedText(draft.excerpt, 1200) } : {}),
      staleAgainstLive: draft.staleAgainstLive === true,
    }));
  return {
    lastSyncAt: finiteOrNull(value.lastSyncAt),
    lastOkAt: finiteOrNull(value.lastOkAt),
    lastError: value.lastError && SKILL_HOST_ERROR_CODES.has(value.lastError.code)
      ? { code: value.lastError.code, at: finiteOrNull(value.lastError.at) }
      : null,
    hostMode: SKILL_WORKSHOP_HOST_MODES.has(value.hostMode) ? value.hostMode : "",
    hostDraftCount: Number.isSafeInteger(value.hostDraftCount) ? value.hostDraftCount : 0,
    gap: value.gap && (value.gap.kind === "gap" || value.gap.kind === "feed_reset")
      ? { kind: value.gap.kind, at: finiteOrNull(value.gap.at) }
      : null,
    counts: {
      archived: archived.length,
      curatorArchived: archived.filter(([, entry]) => entry.archivedBy === "curator").length,
      foreignDrafts: drafts.filter((draft) => draft.kind !== "plur1bus").length,
    },
    events: (Array.isArray(value.events) ? value.events : []).slice(0, 50).map((event) => ({
      id: boundedText(event?.id, 120),
      skillName: boundedText(event?.skillName, 80),
      action: boundedText(event?.action, 40),
      actor: boundedText(event?.actor, 40),
      origin: SKILL_HOST_ORIGINS.has(event?.origin) ? event.origin : "user",
      summary: boundedText(event?.summary, 300),
      createdAtMs: finiteOrNull(event?.createdAtMs),
    })),
    drafts: drafts.slice(0, 20),
    archived: archived.slice(0, 100).map(([name]) => boundedText(name, 80)),
  };
}

export function projectSkillWorkshop(value) {
  const source = value && typeof value === "object" ? value : {};
  const counts = { pending: 0, active: 0, rejected: 0 };
  const workspaces = [];
  for (const workspace of Array.isArray(source.workspaces) ? source.workspaces : []) {
    const id = boundedText(workspace?.id, 120) || "default";
    const agents = [];
    for (const agent of Array.isArray(workspace?.agents) ? workspace.agents : []) {
      const agentId = typeof agent?.agentId === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(agent.agentId) ? agent.agentId : "";
      if (!agentId) continue;
      const proposals = [];
      for (const raw of Array.isArray(agent.proposals) ? agent.proposals : []) {
        if (raw?.status === "rejected") { counts.rejected += 1; continue; }
        const proposal = projectSkillProposal(raw);
        if (!proposal) continue;
        if (proposal.status === "active") counts.active += 1; else counts.pending += 1;
        proposals.push(proposal);
      }
      // Offene zuerst, dann aktive; innerhalb der Gruppe die neuesten oben.
      proposals.sort((left, right) => (
        (left.status === "active") - (right.status === "active")
        || right.discoveredAt.localeCompare(left.discoveredAt)
      ));
      const hostView = projectSkillHostView(agent.host);
      agents.push({ agentId, proposals, ...(hostView ? { host: hostView } : {}) });
    }
    if (agents.length > 0) workspaces.push({ id, agents });
  }
  return {
    available: source.available === true,
    mode: SKILL_WORKSHOP_MODES.has(source.mode) ? source.mode : "host",
    // 7.27.0 (S-5): a missing or foreign value is "unknown", never read as auto or propose.
    hostMode: SKILL_WORKSHOP_DISPLAY_MODES.has(source.hostMode) ? source.hostMode : "unknown",
    hostModeSource: SKILL_WORKSHOP_MODE_SOURCES.has(source.hostModeSource) ? source.hostModeSource : "unknown",
    ...(SKILL_WORKSHOP_HOST_MODES.has(source.hostModeConfig) && SKILL_WORKSHOP_HOST_MODES.has(source.hostModeObserved) && source.hostModeConfig !== source.hostModeObserved
      ? { hostModeConfig: source.hostModeConfig, hostModeObserved: source.hostModeObserved }
      : {}),
    ...(typeof source.legacyIgnored === "string" && source.legacyIgnored
      ? { legacyIgnored: SKILL_WORKSHOP_HOST_MODES.has(source.legacyIgnored) ? source.legacyIgnored : "invalid" }
      : {}),
    skillDefault: {
      notice: SKILL_DEFAULT_NOTICE_CODES.has(source.skillDefault?.notice) ? source.skillDefault.notice : null,
      offer: source.skillDefault?.offer === true && SKILL_DEFAULT_NOTICE_CODES.has(source.skillDefault?.notice),
      dismissed: source.skillDefault?.dismissed === true,
    },
    autoApply: source.autoApply === true,
    ...(source.hostSync?.enabled === true ? { hostSync: { enabled: true } } : {}),
    counts,
    workspaces,
  };
}

function projectObsidianVault(value) {
  if (!value || typeof value !== "object") {
    return {
      configured: false,
      configuredCount: 0,
      confirmed: false,
      confirmationRequired: true,
      candidates: 0,
      mutationSurface: "operator_cli",
      commands: OBSIDIAN_SETUP_COMMANDS,
    };
  }
  const candidates = Number.isSafeInteger(value.candidates) && value.candidates >= 0 ? value.candidates : 0;
  const configuredCount = Number.isSafeInteger(value.configuredCount) && value.configuredCount >= 0
    ? value.configuredCount
    : (value.configured === true ? 1 : 0);
  return {
    configured: value.configured === true,
    configuredCount,
    confirmed: value.confirmed === true,
    // `requireVaultPathConfirmation: false` means the bridge acts without a
    // receipt; the page must not call such a target "not yet confirmed".
    confirmationRequired: value.confirmationRequired !== false,
    candidates,
    mutationSurface: "operator_cli",
    commands: OBSIDIAN_SETUP_COMMANDS,
  };
}

function projectReembeddingWorkflow(migration) {
  const steps = [
    ["dry-run", "Dry run"],
    ["estimate", "Size and cost estimate"],
    ["target-fingerprint", "Target fingerprint validation"],
    ["checkpoint", "Copy progress and checkpoint"],
    ["validation", "Readback and recall validation"],
    ["switch", "Controlled switch"],
    ["rollback", "Rollback plan"],
  ].map(([id, label]) => ({ id, label, state: stateForReembeddingStep(migration?.state, id) }));
  if (migration?.targetProbeStatus === "probe_deferred_local_artifact") {
    const targetStep = steps.find((step) => step.id === "target-fingerprint");
    targetStep.state = "attention";
  }
  return {
    mutationSurface: "operator_admin",
    noImplicitDimensionChange: true,
    migration,
    steps,
  };
}

/**
 * Build the closed, recursively secret-free status view used by PLUR1BUS read surfaces.
 * @param {object} options Runtime configuration and aggregate observations.
 * @returns {object} Operator view; unknown primary-agent card counts remain null.
 */
export function buildControlPlaneProjection({
  config = {},
  hostConfig = {},
  hooks,
  policy = null,
  capabilities = {},
  providers = {},
  namespaces = [],
  migration = null,
  workspacePolicies = [],
  health = null,
  embeddingDimensionProfiles = [],
  modelPreparation = null,
  reminderDecision = null,
  // 7.27.0: summary of the shared inference instance (lib/local-inference/view.js); null without a `localInference` block.
  localInference = null,
  // 7.27.0: read-only media space summary (lib/media/view.js); null without a `mediaSpace` block, then the projection has no key.
  mediaSpace = null,
  obsidianVault = null,
  skillWorkshop = null,
  // Read by the runtime and handed in as plain values: the gc job's report
  // (main agent's workspace) and one process-pressure reading.
  gcReport = null,
  pressure = null,
  // Process-local snapshot from supersessionRecallSummary.
  supersessionRecall = null,
  // 7.18.0: LLM-Fehlschlaege (in-process) und Gateway-Log-Signale, siehe lib/health-watch.js.
  healthWatch = null,
  // OpenClaw's config as it runs now. `hostConfig` is the snapshot from this
  // plugin's load; a write that leaves the plugin's own entry alone does not
  // reload the plugin, so the snapshot would keep showing the previous value.
  liveHostConfig = null,
  // The plugin's config subtree as it stands in openclaw.json (read by the
  // runtime), so the page can mark what is saved but not yet running.
  fileConfig = null,
  // Environment for the runtime's default key variables. Injected, and empty
  // by default, so the projection stays pure: the runtime passes process.env.
  env = {},
  // 7.26.0: the plugin's raw config as the host holds it now (no schema
  // defaults), for the experience card. Without it the running config is used.
  experienceRaw = null,
  knowledgeBudgetFor = (id) => resolveKnowledgeBudget(config.schicht15, id),
} = {}) {
  const effectiveHooks = hooks ?? config?.hooks ?? {};
  const effectiveHostConfig = liveHostConfig ?? hostConfig;
  const chatModels = projectChatModels(config, effectiveHostConfig);
  const knowledgeModels = featureModelOverrides(config, "schicht15");
  for (const agent of chatModels.agents) {
    const { cap, source, fallbackModels = knowledgeFallbackModels(config.schicht15, agent.id) } = knowledgeBudgetFor(agent.id);
    const primary = knowledgeModels[agent.id] || config.schicht15?.model || config.llmRouter?.defaultModel;
    agent.knowledgeBudget = {
      cap, source, capacityChars: knowledgeBodyCapacityChars(cap),
      fallbackModels: fallbackModels.filter((model) => model !== primary),
    };
  }
  const features = {};
  for (const definition of FEATURE_DEFINITIONS) {
    const spec = canonicalFeatureSpec(definition);
    let raw = getPath(config, spec.path);
    if (raw === undefined && Array.isArray(spec.fallbackPath)) {
      raw = getPath(config, spec.fallbackPath);
    }
    // Opt-out, matching the runtime: only an explicit `false` turns a
    // feature off, so the tab never claims a state the plugin disagrees with.
    const configured = raw === undefined ? spec.defaultValue : raw !== false;
    const reason = configured ? featureReason(definition, config, effectiveHooks, policy, capabilities) : null;
    features[definition.name] = { configured, effective: configured && reason === null, reason };
  }

  const credentials = {};
  for (const [name, definition] of CREDENTIAL_DEFINITIONS) {
    credentials[name] = resolveCredential(config, definition, env);
  }

  const projectedMigration = projectMigration(migration);
  const projectedWorkspace = policy && typeof policy === "object"
    ? {
        agentId: typeof policy.agentId === "string" && SAFE_AGENT_ID_RE.test(policy.agentId)
          ? policy.agentId
          : null,
        identity: projectWorkspaceIdentity(policy.workspaceIdentity),
        enabled: policy.enabled !== false,
        revision: Number.isInteger(policy.revision) && policy.revision >= 0 ? policy.revision : 0,
      }
    : null;
  const language = config?.language === "de" || config?.language === "en" ? config.language : null;

  return {
    schemaVersion: 2,
    language,
    workspace: projectedWorkspace,
    features,
    featureCards: projectFeatureCards(features),
    featureModels: projectFeatureModels(config, effectiveHostConfig),
    chatModels,
    subagentModels: projectSubagentModels(config, effectiveHostConfig),
    compactionModels: projectCompactionModels(effectiveHostConfig),
    // Rows and "Running now" from the running config; the select shows the
    // saved file's choice when the file is readable (the pending marker below
    // flags the difference), so an untouched Save during the reload lag cannot
    // write the old running value back.
    temperaments: projectAgentTemperaments(config, effectiveHostConfig, fileConfig?.status === "ok" ? fileConfig.config : null),
    experience: projectExperienceCard({
      rawConfig: experienceRaw,
      config,
      hostConfig: effectiveHostConfig,
      capabilities: { skillWorkshop: capabilities?.skillWorkshop, reranker: capabilities?.reranker },
    }),
    captureChunking: {
      mode: activeCaptureChunkingId(config),
      // Presence and source only; never project the credential or its reference.
      jevKey: Boolean(resolveJevApiKey(config?.captureChunkingJev, env)),
      jevKeySource: typeof config?.captureChunkingJev?.apiKey === "string" && config.captureChunkingJev.apiKey.trim()
        ? "config"
        : resolveJevApiKey(config?.captureChunkingJev, env) ? "environment" : "missing",
    },
    settings: projectDashboardSettings(config),
    supersessionRecall: projectSupersessionRecall(supersessionRecall, config?.recall?.supersession?.mode),
    pending: projectPendingChanges(config, fileConfig),
    operations: projectOperations({ config, health: projectMemoryHealth(health), gcReport, pressure }),
    credentials,
    providers: {
      embedding: projectProvider(providers.embedding),
      reranker: projectProvider(providers.reranker),
    },
    embeddingDimensionProfiles: Array.isArray(embeddingDimensionProfiles)
      ? embeddingDimensionProfiles.map(projectEmbeddingDimensionProfile).filter(Boolean)
      : [],
    modelPreparation: projectModelPreparation(modelPreparation),
    ...(reminderDecision ? { reminderDecision } : {}),
    ...(localInference ? { localInference } : {}),
    ...(mediaSpace ? { mediaSpace } : {}),
    namespaces: Array.isArray(namespaces) ? namespaces.map(projectNamespace).filter(Boolean) : [],
    migration: projectedMigration,
    memoryHealth: projectMemoryHealth(health),
    healthWatch: projectHealthWatch({
      llmFailures: healthWatch?.llmFailures,
      logScan: healthWatch?.logScan ?? null,
    }),
    obsidianVault: projectObsidianVault(obsidianVault),
    workspaceMatrix: projectWorkspaceMatrix(workspacePolicies),
    reembeddingWorkflow: projectReembeddingWorkflow(projectedMigration),
    skillWorkshop: projectSkillWorkshop(skillWorkshop),
  };
}
