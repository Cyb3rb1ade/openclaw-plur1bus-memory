import { embeddingIdentity, identityId } from "../lib/providers/embedding-identity.js";
/**
 * engine/create-engine.js — the one construction path (spec 3.1, owner decision A).
 *
 * Was the construction half of index.js register(), moved verbatim in M1b-1
 * Task 13b. Every object it builds is a member of one EngineInternals; the
 * OpenClaw adapter registers views over it (engine/internals.js), a harness
 * or any other host uses the Engine surface returned at the end
 * (types/engine.d.ts, contract 1.5.0).
 *
 * OpenClaw-only construction inputs arrive as `host.capabilities`
 * (registrationMode, coordinatesLocalModelGeneration, resolvePath,
 * cronDirectDispatchReady, skillWorkshop, detectReactions,
 * createEmbeddingSelectionMutator, configMutationNotice, resolveNeoHooksConfig,
 * commandRuntimeHooks, handleObsidianBridgeCommand); every one has an inert
 * default, so a stub host constructs an engine too.
 */

import { withMemoryWriteLock, storeRequestKey, withStorePreparation, insertMemoryOnce, pendingInsert } from "../lib/memory-write-lock.js";
import { acquireJobLock, releaseJobLock } from "../lib/job-lock.js";
import { writeFileAtomicSync } from "../lib/atomic-file.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statfsSync } from "node:fs";
import { publishReport } from "../lib/vault-output.js";
import { basename, dirname, join, resolve } from "node:path";
import { MEMORY_ORIGINS, MEMORY_SCOPES, categorizeMemoryWithReason } from "../lib/categorize.js";
import { computeMemoryImportance, shouldPromoteMemory } from "../lib/memory-fact-quality.js";
import { isUserBoundKnowledgeSource } from "../lib/knowledge-pending-prune.js";
import { receiptDigest, recordedRow, rowDigest } from "../lib/store-receipt.js";
import { protectedFromMerge, sameRetention, synthesisSensitivity, hasMeaningfulDifference, isAutomaticDuplicate, sameEvidence, sameStoreBinding, resolveMergePolicy, validateMergedTextPreservesFacts } from "../lib/memory-merge-safety.js";
import { hasMessageProvenance } from "../lib/source-message-id.js";
import { groupSpeakerKey } from "../lib/group-speaker-context.js";
import { configuredTemperament } from "../lib/emotional-state.js";
import { configAgentId, configuredAgentIds, featureModelOverrides, findHostAgent, isHostAgent } from "../lib/featureModels.js";
import { createWorkspacePolicyStore } from "../lib/workspace-policy.js";
import { createMemoryMaintenanceGate } from "../lib/memory-maintenance-gate.js";
import { resolveEmbeddingGenerationLayout } from "../lib/reembedding/generation-layout.js";
import { createMigrationStateStore } from "../lib/reembedding/state-store.js";
import { createEgressAckStore, createEgressGate } from "../lib/reembedding/egress-ack.js";
import { createLanceGenerationBackend } from "../lib/reembedding/lance-backend.js";
import { createReembeddingCoordinator } from "../lib/reembedding/coordinator.js";
import { createReembeddingSwitchRecovery, createReembeddingSwitchRuntime } from "../lib/reembedding/switch-runtime.js";
import { createReembeddingLifecycle } from "../lib/reembedding/lifecycle.js";
import { createCopyDriver } from "../lib/reembedding/copy-driver.js";
import { estimateReembedding } from "../lib/reembedding/estimate.js";
import { createGenerationRuntimeProbe } from "../lib/reembedding/runtime-probe.js";
import { createFailedModelPreparationCoordinator, createModelPreparationCoordinator } from "../lib/model-preparation/coordinator.js";
import { embeddingFingerprintId } from "../lib/reembedding/fingerprint.js";
import { embeddingFingerprintFromNormalizedConfig, localEmbeddingOptionsFromFingerprint, redactedEmbeddingSecretRef } from "../lib/reembedding/runtime-config.js";
import { FORBIDDEN_KEY_ENVS } from "../lib/local-inference/endpoint-policy.js";
import { createControlPlaneHealthInspector, createControlPlaneHealthScan } from "../lib/control-plane-health.js";
import { createWorkspacePolicyGuard, isSwitchedOff } from "../lib/workspace-policy-guard.js";
import { createObsidianBridgeService, discoverObsidianWorkspaces } from "../lib/obsidian-bridge.js";
import { canonicalPath, workspaceEntryAgent } from "../lib/obsidian/safe-paths.js";
import { archiveMemoryNotes, MIRROR_SOURCE_FIELDS, mirrorFilter } from "../lib/obsidian/memory-note-writer.js";
import { handleObsidianBridgeCommand } from "../lib/obsidian-control-room.js";
import { mutationAllowed } from "../lib/obsidian-mutation-policy.js";
import { isServiceVaultConfirmed, serviceVaultPolicy } from "../lib/obsidian-vault-authority.js";
import { getSharedDeferredDynamicsQueue } from "../lib/deferred-dynamics-queue.js";
import { archiveCard, resolveDefaultArchiveDir } from "../lib/telegram-commands/memory-edit.js";
import { validateMemoryText } from "../lib/input-limits.js";
import { createDbAdapter } from "../lib/db-adapter.js";
import { combineEpistemicStatusForMerge, normalizeEpistemicStatus } from "../lib/epistemic-status.js";
import { combineValidTimeForMerge, hasDisjointValidityWindows, normalizeCapturedValidityWindow, validateValidTimeInputFields } from "../lib/valid-time.js";
import { createLocalModelGenerationLifecycle } from "../lib/local-model-generation.js";
import { bindHostPaths } from "../lib/host-paths.js";
import { bindHostNetwork } from "../lib/host-network.js";
import { PLUGIN_ROOT } from "../lib/plugin-meta.js";
import { getFeatureCronsSetupHint } from "../lib/feature-crons-hint.js";
import { listAgentIds } from "../lib/jobs/gc-job.js";
import { readProposalLedgers } from "../lib/jobs/skill-miner/proposal-writer.js";
import { isDestructiveAction } from "../lib/command-origin.js";
import { collectSkillWorkshopProposals } from "../lib/setup/skill-workshop-dashboard.js";
import {
  createSkillDefaultMutator,
  readSkillDefaultDismissal,
  resolveHostSkillWorkshopState,
  skillCuratorNotice,
  workshopPluginBlocked,
} from "../lib/setup/skill-default.js";
import { pickTone, readSoulToneCached, resolveReplyLanguage, t } from "../lib/i18n.js";
import { livePluginConfig, readLiveConfigValue } from "./config/live-config.js";
import { createExperienceGate } from "../lib/setup/experience-levels.js";
import { createDecisionRecallFilter } from "../lib/decision-recall-filter.js";
import { logUnchosenOnce } from "../lib/setup/experience-onboarding.js";
import { detectPendingFeatures, isApplyBlocked, reportDormantFeature } from "../lib/setup/feature-profiles.js";
import { PLUGIN_CONFIG_PATH, resolveEffectiveConfig } from "../lib/setup/config-contract.js";
import { CRITICAL_TYPES, checkAccess, resolveOwnershipBindings } from "../lib/acl-middleware.js";
import { isCurrentMemoryRow } from "../lib/recall-pipeline.js";
import { canUseForAutomation, isConfirmedValue, isReviewMemory, isSuppressedType } from "../lib/critical-review.js";
import { buildMemoryAccountTopology, buildMemoryWorkspaceAliases, createHostIncognitoSessionClassifier, createHostRoutingLoader, describePrimaryAgentIds, describeUserPoolLabels, describeWorkspacePoolLabels, getSharedMemoryTurnRouteRegistry, normalizeWorkspaceTarget, resolveMemoryRequestContext, resolveToolMemoryRequestContext, sharedVaults, workspacePoolKey } from "../lib/memory-request-context.js";
import { appendDestructiveOpLog, readLoggedEvents, resolveInside, safeAgentId, safeUuid } from "../lib/sql-safety.js";
import { measureControlHealthStorage } from "../lib/control-plane-storage.js";
import { repeatDeletions } from "../lib/snapshot/repeat-deletions.js";
import { recoverForgetIntents, appendTombstoneToRegistry, backfillCommittedTombstone, buildTombstone, findBlockingTombstoneForCapture, listPreviousVersions, recordRemoval } from "../lib/tombstone.js";
import { decideEpistemicStatusForCapture } from "../lib/epistemic-capture.js";
import { ensureEpistemicCutoff } from "../lib/epistemic-cutoff.js";
import { addTraceStoreDecision, createRecallDecisionTrace, textPreview } from "../lib/recall-decision-trace.js";
import { NEO_DEFAULT_MAX_REFLECTIONS, buildNeoWorkspaceAliases, createNeoStore, neoSessionKeysFromContext, resolveNeoLaneMinRelevance, searchNeoCandidatesGlobal, workspaceKeyFromContext, workspaceKeyFromDirStrict, writeNeoPatiently } from "../lib/neo-arch.js";
import { resolveQualityWeightingConfig } from "../lib/recall-quality.js";
import { contextualEmbeddingStartupNotice, prepareEmbeddingText, resolveEmbeddingCleanTextConfig } from "../lib/embedding-text.js";
import { resolveVolatileStateAnnotationConfig } from "../lib/temporal-provenance.js";
import { acquireSharedNeoWorkerRuntime } from "../lib/neo-worker-runtime.js";
import { normalizeEmbeddingConfig, resolveLocalModelCacheDir } from "../lib/providers/config-normalize.js";
import { applyLegacyProviderDefaults, rememberLocalDefaults } from "../lib/providers/legacy-provider-migration.js";
import { EMBEDDING_DIMENSIONS } from "../lib/providers/dimensions.js";
import { OpenAIEmbeddingProvider } from "../lib/providers/embedding-openai.js";
import { LocalInferenceEmbeddingProvider } from "../lib/providers/embedding-local-inference.js";
import { current as currentInstanceRuntime } from "../lib/local-inference/registry.js";
import { normalizeLocalInferenceConfig } from "../lib/local-inference/config.js";
import { BUILTIN_EMBEDDING_PROFILES, fingerprintForProfile } from "../lib/local-inference/profiles.js";
import { LocalTransformersEmbeddingProvider } from "../lib/providers/embedding-local-transformers.js";
import { ReloadSafeIpcScopedEmbeddingProvider, createScopedEmbeddingIpcServer, resolveScopedEmbeddingIpcPaths } from "../lib/providers/scoped-embedding-ipc.js";
import { pinnedLocalModelProfile, validatePinnedModelArtifacts } from "../lib/providers/local-model-artifacts.js";
import { createConfiguredSecretInputResolver } from "../lib/providers/secret-input.js";
import { createBackgroundMemoryScheduler } from "../lib/runtime-scheduler.js";
import { TimeoutError } from "../lib/with-timeout.js";
import { safeDebug, safeWarn } from "../lib/safe-logging.js";
import { describeError, describeText, redactUrl, shortHash } from "../lib/log-redact.js";
import { isUniqueTmpName } from "../lib/atomic-file.js";
import { LLM_ROUTE_KINDS, isLlmRouteAvailable, resolveFeatureLlmRoute } from "../lib/llm-router.js";
import { LLM_RESULT_CACHE_PURPOSES, createLlmResultCache, withLlmCallContext, withLlmResultCacheContext } from "../lib/llm-result-cache.js";
import { createLlmFailureRecorder } from "../lib/health-watch.js";
import { createPostTurnDetacher } from "../lib/post-turn-detach.js";
import { inferEmotionalValenceAsync, setEmotionConfig } from "../lib/emotion.js";
import { createJevEmotionRuntime, createSharedJevEmotionalPool } from "../lib/jevEmotionRuntime.js";
import { applyDynamicsDefaults } from "../lib/memory-dynamics.js";
import { applyRetroactiveInterference } from "../lib/retroactive-interference.js";
import { buildRemPartitions } from "../lib/dreaming/rem-dream.js";
import { MultiNamespacePool } from "../lib/multi-namespace-pool.js";
import { SharedMemoryPool } from "../lib/shared-memory-pool.js";
import { comparableDirectoryPath } from "../lib/verified-path-directory.js";
import { resolveNamespaceLayout } from "../lib/namespace-config.js";
import { createPlur1busCommandRunner } from "./commands/plur1bus-command.js";
import { createTurnCapture } from "./capture/capture-turn.js";
import { createTurnReplayGuard, turnKeyOf } from "./capture/turn-replay-guard.js";
import { createPromptContextAssembler } from "./recall/assemble-prompt-context.js";
import { createWarmRecallPath } from "./recall/warm-recall-path.js";
import { recallResult } from "./recall/recall-result.js";
import { buildSystemSupplement } from "./recall/system-supplement.js";
import { createMemoryTools, reviewModelOperation, selectStoreMergeCandidate } from "./tools/memory-tools.js";
import { createReviewButtons } from "./commands/review-buttons.js";
import { createModelReview } from "./tools/model-review.js";
import { createChannelRegistry, memoryContextFromPrincipal } from "./identity/principal.js";
import { createCheckpointStore } from "./checkpoint/checkpoint-store.js";
import { createJobRegistry } from "./jobs/job-registry.js";
import { createStatusReporter } from "./status/status-reporter.js";
import { dbg, getPluginLogger, runSpeakerProposalPipeline, setPluginLogger } from "./runtime/debug-log.js";
import { DEFAULT_BASE_DB_PATH, DEFAULT_MODEL, EPISODED_TURN_ID_MEMORY, MAX_POSTPROCESSING_RETRIES, MAX_PROMPT_REPLY_OUTCOME_READ_BYTES } from "./runtime/constants.js";
import { setActiveEmbeddingSpace } from "../lib/embedding-space.js";
import { setNeoVectorSpace } from "../lib/neo-vector-space.js";
import { createNeoSidecar } from "../lib/reembedding/neo-sidecar.js";
import { runSemanticDiscoveryBatches, selectSemanticDiscoveryWorkspaces } from "./runtime/semantic-discovery.js";
import { callLlm, callMergeCheck } from "./runtime/llm-calls.js";
import { sessionChatRoute } from "../lib/chat-route.js";
import { neoContextWeight, resolveContextWeightingConfig } from "../lib/recall-context.js";
import { normalizeAdaptiveWidthConfig } from "../lib/recall-adaptive-width.js";
import { createSensitivityStore } from "../lib/sensitivity-queue.js";
import { classifySensitivityByRules } from "../lib/sensitivity.js";
import { generateSummary, makeQuerySummarizer, normalizedLlmErrorClass, resolveConfiguredApiKey, resolveEnvVars, summarizeForCapture } from "./runtime/env-config.js";
import { createUserLedgerMaintenance, localFeedbackKey, normalizeBoundedRecallInteger, resolveRuntimeRecallBudget, runMergedNamespaceRecall } from "./recall/namespace-recall.js";
import { waitForTimeoutSettlement } from "./store/memory-db.js";
import { AgentDbPool } from "./store/agent-db-pool.js";
import { createFragmentCompactor } from "./store/fragment-compactor.js";
import { resolveLancedbOptimizePlan } from "../lib/lancedb-optimize.js";
import { STORE_SCHEMA_VERSION, createStoreMigrator, writeStoreSchemaMarker } from "./store/schema-version.js";
import { CONTROL_HEALTH_CACHE_TTL_MS, CONTROL_HEALTH_FAILED_RETRY_MS, CONTROL_HEALTH_MAX_PARTITIONS, CONTROL_HEALTH_REFRESH_INTERVAL_MS, createControlHealthRowInspector, listControlHealthPartitions } from "./store/control-health.js";
import { KNOWLEDGE_LOCK_FILE, appendCurationLog, readKnowledgePendingSnapshot, removeKnowledgePending, trackKnowledgePending } from "./knowledge/knowledge-pending.js";
import { aggregateSkillMinerRuns, appendConflictLog, buildMaintenanceNudges, completePendingConfirmation, createSkillEvidenceAccess, findNeoRecord, formatJsonCommandResult, formatKnownValidityLabel, rememberPendingConfirmation, resolveConfirmationIdentity, summarizeNeoStore, textSuggestsGroupOrigin } from "./commands/command-helpers.js";
import { createRuntimeRerankerProvider } from "./providers/runtime-reranker.js";
import { createEmbeddingProbe, createEmbeddingServing } from "./providers/embedding-service.js";
import { createModelsService, createRerankerProbe } from "./providers/model-readiness.js";
import { ENGINE_INTERNALS } from "./internals.js";
import { createResourceCloser } from "./lifecycle/close-resources.js";
import { flushMetrics, setMetricsDebounceMs } from "../lib/metrics.js";
import { createMemoryOpsContext } from "./memory-ops/context.js";
import { createMemoryRead } from "./memory-ops/read.js";
import { createMemoryWrite } from "./memory-ops/write.js";
import { createProposalStore } from "./memory-ops/proposal-store.js";
import { createMemoryProposals } from "./memory-ops/proposals.js";
import { createMemoryImport } from "./memory-ops/import.js";
import { createMemoryRebind } from "./memory-ops/rebind.js";
import { createMemoryUnimport } from "./memory-ops/unimport.js";
import { createMemoryLink } from "./memory-ops/link.js";
import { createLinkLedger } from "./memory-ops/link-ledger.js";
import { memoryOpError } from "./memory-ops/errors.js";

/** 1.16.0: `Engine.capabilities` — additive feature flags, frozen. */
const ENGINE_CAPABILITIES = Object.freeze({ memoryLink: true });
import { createStoreAdopt } from "./stores/adopt.js";
import { createObsidianOps } from "./admin/obsidian.js";
import { sliceUtf16Safe } from "../lib/text-utils.js";

// Nothing in this file otherwise reads the plugin's own package.json version
// (grepped repo-wide before adding this); the store schema marker records it
// alongside the schema version for forensic purposes, so it is read once,
// here, at module load.
const ENGINE_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

// Routes already reported by this process; a host registers the plugin several times per start.
const respelledRouteWarnings = new Set();

/**
 * Build the engine: every store, provider, route, scheduler and command body
 * the old register() built, in the same order, with no host registration.
 *
 * @param {object} host HostServices (types/engine.d.ts, contract 1.5.0).
 * @param {object} config The plugin config (EngineConfig).
 * @param {{internals?: object, sharedMemoryMode?: "fd-capability"|"verified-path"|"unavailable"}} [testOptions] Test-only: `internals` overrides applied to EngineInternals after construction; `sharedMemoryMode` forces the SharedMemoryPool routing mode (ADR 0001) — the pool is captured by local bindings, so an `internals` override would not reach every user of it.
 * @returns {object} Engine (types/engine.d.ts), plus the adapter-only internals seam (engine/internals.js).
 */
export function createEngine(host, config, testOptions = {}) {
  // Engine.events listeners. Every engine event already goes through
  // host.events.emit (engine/events.js); wrapping it once, before anything
  // reads `host`, feeds both the engine's own listeners and the host's.
  // Object.create keeps the host's lazy getters (runtime, llm) live.
  const listeners = new Map();
  const emit = (name, payload) => {
    for (const listener of listeners.get(name) ?? []) {
      try {
        listener(payload);
      } catch (error) {
        host.logger.debug(`engine listener ${name} failed: ${describeError(error)}`);
      }
    }
  };
  const hostEvents = host.events;
  host = Object.create(host, {
    events: {
      value: Object.freeze({
        emit: (name, payload) => {
          emit(name, payload);
          hostEvents?.emit?.(name, payload);
        },
      }),
      enumerable: true,
    },
  });
  const capabilities = host.capabilities ?? {};
  const resolvePath = typeof capabilities.resolvePath === "function" ? capabilities.resolvePath : (value) => value;
  const __pluginDir = PLUGIN_ROOT;
  const {
    commandRuntimeHooks = null,
    handleObsidianBridgeCommand: registeredObsidianCommandHandler = handleObsidianBridgeCommand,
  } = capabilities;
  const emitCommandRuntimeHook = (name, value) => {
    const hook = commandRuntimeHooks?.[name];
    if (hook !== undefined && typeof hook !== "function") {
      throw new TypeError(`commandRuntimeHooks.${name} must be a function when provided`);
    }
    return hook?.(value);
  };
  const rawPluginConfig = config || {};
  const namespacesExplicit = Object.hasOwn(rawPluginConfig, "namespaces");
  let cfg = resolveEffectiveConfig(rawPluginConfig, { logger: host.logger });
  const coordinatesLocalModelGeneration = capabilities.coordinatesLocalModelGeneration === true;
  const requiresActiveSharedModelOwner = typeof capabilities.registrationMode === "string"
    && capabilities.registrationMode !== "full";
  const sharesActiveLocalModel = coordinatesLocalModelGeneration
    || requiresActiveSharedModelOwner;
  const localModelGeneration = createLocalModelGenerationLifecycle({
    enabled: coordinatesLocalModelGeneration,
  });
  const credentialResolver = createConfiguredSecretInputResolver({
    getConfig: () => host.runtime?.config?.current?.() || host.config(),
  });
  bindHostPaths(host.pathOverrides);
  // 1.15.0: every outbound request goes through host.fetch when given, and
  // apiKeyRef keys come from host.secrets. Absent: global fetch, no store.
  bindHostNetwork({ fetch: host.fetch, secrets: host.secrets });
  setPluginLogger(host.logger);
  const cronDirectDispatchReady = capabilities.cronDirectDispatchReady === true;
  const openClawSkillWorkshop = capabilities.skillWorkshop ?? null;
  const detectReactionsCapabilityCached = capabilities.detectReactions ?? (async () => false);
  const baseDbPath = resolvePath(cfg.baseDbPath || DEFAULT_BASE_DB_PATH);
  const epistemicCutoffBoot = ensureEpistemicCutoff(baseDbPath);
  if (!epistemicCutoffBoot.ok) {
    host.logger.warn(`memory-lancedb-namespaced: epistemic cutoff unavailable (${epistemicCutoffBoot.reason})`);
  }
  const configuredNamespaceLayout = resolveNamespaceLayout(baseDbPath, cfg.namespaces || {}, {
    explicit: namespacesExplicit,
    path: `${PLUGIN_CONFIG_PATH}.namespaces`,
  });
  const providerMigration = applyLegacyProviderDefaults(cfg, { baseDbPath });
  cfg = providerMigration.config;
  // 7.18.0: Fehlgeschlagene LLM-Aufrufe der letzten 24 h fuer die Health-Ansicht
  // (in-process Zaehler; das Dashboard des Adapters liest den Schnappschuss).
  const llmFailureRecorder = createLlmFailureRecorder();
  // 7.18.3: Captured here, at construction and outside any turn. Post-turn
  // work enqueued from capture runs in this context when the switch is on
  // (openclaw/openclaw#162941).
  const detachPostTurnWork = createPostTurnDetacher({ enabled: cfg.runtime?.detachPostTurnWork === true });
  setMetricsDebounceMs(cfg.runtime?.metricsDebounceMs);
  const llmResultCache = createLlmResultCache({
    enabled: cfg.runtime?.llmResultCacheEnabled !== false,
    ttlMs: cfg.runtime?.llmResultCacheTtlMs,
    maxEntries: cfg.runtime?.llmResultCacheMaxEntries ?? 256,
    persist: cfg.runtime?.llmResultCachePersist === true,
    maxBytes: cfg.runtime?.llmResultCacheMaxBytes ?? 67_108_864,
    metrics: cfg.runtime?.llmResultCacheMetrics !== false,
    baseDbPath,
    logger: host.logger,
  });
  // 7.12.58: Hintergrund-Features ohne eigenes Modell folgten dem Hauptmodell
  // des Agenten. Episodenextraktion, Traumdeutung, Gesprächsanalyse und die
  // Verdichtung bekommen hier fest `{}` übergeben, können also gar kein
  // eigenes Modell tragen — sie verbrauchten damit das Kontingent des
  // teuersten Modells für Arbeit, die nichts vom laufenden Gespräch braucht.
  // `llmRouter.defaultModel` ist der gemeinsame Boden dafür. Ein
  // feature-eigenes Modell hat weiterhin Vorrang, und Features mit eigenem
  // Transport bleiben unberührt: dort wäre ein fremdes Modell am fremden
  // Endpunkt sinnlos.
  const featureDefaultModel = typeof cfg.llmRouter?.defaultModel === "string"
    && cfg.llmRouter.defaultModel.trim()
    ? cfg.llmRouter.defaultModel.trim()
    : "";
  const createFeatureRoute = (feature, featureConfig = {}) => {
    const routeConfig = { ...featureConfig };
    const hasOwnTransport = Boolean(routeConfig.baseUrl || routeConfig.apiKey || routeConfig.apiKeyRef || routeConfig.headers);
    if (featureDefaultModel && !hasOwnTransport
      && !(typeof routeConfig.model === "string" && routeConfig.model.trim())) {
      routeConfig.model = featureDefaultModel;
    }
    let credentialUnavailable = false;
    if (typeof routeConfig.apiKey === "string" && routeConfig.apiKey.trim()) {
      try {
        const unresolvedReference = routeConfig.apiKey.replace(/\$\{[^{}]+\}/g, "");
        if (unresolvedReference.includes("${")) {
          throw new Error("Malformed environment reference");
        }
        routeConfig.apiKey = resolveEnvVars(routeConfig.apiKey);
      } catch (_) {
        credentialUnavailable = true;
        delete routeConfig.apiKey;
      }
    }
    const route = resolveFeatureLlmRoute(routeConfig, {
      feature,
      agentModels: featureModelOverrides(cfg, feature),
      runtimeLlm: host.runtime?.llm,
      logger: host.logger,
      resultCache: llmResultCache,
      credentialUnavailable,
      // 7.12.55: Nur wenn der Betreiber es einschaltet, schreibt der Router
      // die redigierte Fehlermeldung in eine eigene Datei — nie ins Log.
      diagnosticsPath: cfg.llmRouter?.errorDiagnostics === true
        ? join(baseDbPath, "llm-router-errors.log")
        : "",
      failureRecorder: llmFailureRecorder,
    });
    return isLlmRouteAvailable(route) ? route : null;
  };
  if (providerMigration.changed) {
    host.logger.info(
      `memory-lancedb-namespaced: applied implicit local provider defaults (${providerMigration.migrations.join(", ")})`
    );
  }

  const obsidianBridgeCfg = cfg.obsidianBridge || {};
  const neoWorkspaceAliases = buildNeoWorkspaceAliases({ obsidianBridge: obsidianBridgeCfg, neo: cfg.neo || {} });
  const memoryWorkspaceAliases = buildMemoryWorkspaceAliases(cfg, neoWorkspaceAliases);
  // The folder the host gives an agent, for callers that cannot wait. OpenClaw
  // answers at once. The answer of another host counts from the next call on.
  const agentFolders = new Map();
  const agentFolderOf = (agentId, onFolder = () => {}) => {
    const keep = (folder) => {
      if (typeof folder !== "string" || !folder) return void agentFolders.delete(agentId);
      agentFolders.set(agentId, folder);
      onFolder(folder);
    };
    const failed = (error) => {
      agentFolders.delete(agentId);
      safeDebug(host.logger, "agent-folder", error);
    };
    try {
      const agents = host.runtime?.agent;
      const answer = typeof agents?.resolveAgentWorkspaceDir === "function"
        ? agents.resolveAgentWorkspaceDir(host.config(), agentId) : host.workspaceDir(agentId);
      if (typeof answer?.then === "function") Promise.resolve(answer).then(keep).catch(failed);
      else keep(answer);
    } catch (error) {
      failed(error);
    }
    return agentFolders.get(agentId);
  };
  /** The workspace a chat with this agent acts in, "" when the host does not say. */
  const hostIdentityOf = (agentId) => {
    const workspaceDir = agentFolderOf(agentId);
    if (!workspaceDir) return "";
    try {
      return resolveMemoryRequestContext({ agentId, workspaceDir }, { workspaceAliases: memoryWorkspaceAliases }).workspaceIdentity;
    } catch (error) {
      safeDebug(host.logger, "agent-folder.identity", error);
      return "";
    }
  };
  // Cards, vault receipts and switches of an agent belong to its workspace id.
  // A vault that became shared no longer names one, so an agent working in it
  // would lose them without a word.
  for (const [folder, workspaceKeys] of sharedVaults(obsidianBridgeCfg.workspaces)) {
    if (memoryWorkspaceAliases.paths.some(({ path }) => path === folder)) continue;
    for (const agentId of new Set([...configuredAgentIds(host.config() ?? {}), ...obsidianBridgeCfg.workspaces.flat(Infinity).map(workspaceEntryAgent).filter(Boolean)])) {
      agentFolderOf(agentId, (agentFolder) => {
        if (canonicalPath(agentFolder) !== folder) return;
        host.logger.warn(`memory-lancedb-namespaced: agent '${agentId}' works in the vault that ${workspaceKeys.length} workspaces share (${workspaceKeys.map((key) => key.replace(/^workspace-dir:.*/s, "workspace-dir")).join(", ")}). Its workspace is now the folder itself, so workspace cards, vault confirmations and switches stored under one of these ids do not apply. To keep an id, add an entry with workspaceKey, agentId and this folder as path to neo.workspaces`);
      });
    }
  }
  const configuredObsidianWorkspaces = obsidianBridgeCfg.enabled !== false
    ? discoverObsidianWorkspaces(obsidianBridgeCfg)
    : [];
  const obsidianVaultsConfirmed = configuredObsidianWorkspaces.length > 0
    && configuredObsidianWorkspaces.every((workspace) =>
      isServiceVaultConfirmed(workspace, { baseDbPath, hostIdentity: () => hostIdentityOf(workspace.agentId) }));

  // Explicit-profile setup notices: protected receipts are the runtime truth;
  // the safety-gate config bit alone does not mean confirmation is still pending.
  const applyBlocked = isApplyBlocked(cfg, { vaultConfirmed: obsidianVaultsConfirmed, rawConfig: rawPluginConfig });
  if (applyBlocked.blocked) {
    if (applyBlocked.reason === "pending_setup") {
      const pending = detectPendingFeatures(cfg, { vaultConfirmed: obsidianVaultsConfirmed, rawConfig: rawPluginConfig });
      for (const p of pending) {
        // A feature the operator explicitly switched on and left unconfigured
        // is worth a warning. One that is merely on by default is not: with
        // opt-out that would warn every user on every start about something
        // they never asked for.
        reportDormantFeature(host.logger, {
          explicit: p.explicit,
          message: `memory-lancedb-namespaced: PENDING SETUP — ${p.feature}: ${p.reason}. Run /plur1bus start for the setup status.`,
        });
      }
    }
  }

  // Store schema version marker (E2 Task 2, contract 1.6.0): a fresh
  // baseDbPath (missing, or present but empty) starts current — there is
  // nothing on disk yet to migrate. An existing, non-empty store with no
  // marker stays at LEGACY_STORE_SCHEMA_VERSION ("0") until the owner runs
  // admin.migrate. This must run before anything else touches baseDbPath,
  // and writing a fresh marker must not change golden-prefix output (it
  // touches no LanceDB table).
  const baseDbPathIsFreshStore = !existsSync(baseDbPath)
    // Orphaned unique temp files of a crashed marker writer do not make a store
    // non-empty (otherwise it would look like a legacy "0" store forever).
    || readdirSync(baseDbPath).every((name) => isUniqueTmpName(name, "_schema.json"));
  if (baseDbPathIsFreshStore) {
    writeStoreSchemaMarker(baseDbPath, STORE_SCHEMA_VERSION, { engineVersion: ENGINE_VERSION });
  }
  const storeMigrator = createStoreMigrator({ baseDbPath, logger: host.logger, engineVersion: ENGINE_VERSION });
  rememberLocalDefaults(baseDbPath, providerMigration);

  const obsidianBridgeEnabled = obsidianBridgeCfg.enabled !== false;

  const embeddingCfg = cfg.embedding || {};
  const localModelCacheDir = resolveLocalModelCacheDir(embeddingCfg);
  const nonCommercialModelAccepted = cfg.modelPreparation?.acceptNonCommercialLicense === true;
  const normalizedEmbeddingCfg = normalizeEmbeddingConfig(embeddingCfg, {
    mode: "existing",
    acceptNonCommercialLicense: nonCommercialModelAccepted,
    localInference: cfg.localInference,
  });
  // 7.27.0: local-transformers and local-inference carry no key of their own.
  const apiKey = normalizedEmbeddingCfg.provider === "local-transformers" || normalizedEmbeddingCfg.provider === "local-inference"
    ? undefined
    : resolveConfiguredApiKey(normalizedEmbeddingCfg, "${OPENAI_API_KEY}");
  const model = normalizedEmbeddingCfg.model || DEFAULT_MODEL;
  const baseUrl = normalizedEmbeddingCfg.baseUrl;
  const dimensions = normalizedEmbeddingCfg.dimensions;
  const embeddingGenerationLayout = resolveEmbeddingGenerationLayout({
    stateRoot: baseDbPath,
    namespaceLayout: configuredNamespaceLayout,
    selection: cfg.reembedding || {},
  });
  const namespaceLayout = embeddingGenerationLayout.dataLayout;
  const fallbackEmbeddingCfg = normalizedEmbeddingCfg.fallback
    ? {
        model: normalizedEmbeddingCfg.fallback.model || model,
        baseUrl: normalizedEmbeddingCfg.fallback.baseUrl,
      }
    : null;
  // The provider refuses a backup with another model (different vectors).
  if (fallbackEmbeddingCfg?.model === model) host.logger.info(`memory-lancedb-namespaced: embedding fallback configured (${fallbackEmbeddingCfg.model} @ ${fallbackEmbeddingCfg.baseUrl ? redactUrl(fallbackEmbeddingCfg.baseUrl) : "openai"})`);
  const autoCapture = cfg.autoCapture !== false;
  const autoRecall = cfg.autoRecall !== false;

  // v1.8.0 — Recall-Quality knobs (declared early because runtime scheduler consumes eventLoopLagSnapshot)
  const recallCfg = cfg.recall || {};
  // Seit 19.09.2026 nur noch zur Config-Validierung aufgelöst — die Pipeline
  // liest diesen Wert nicht mehr, darum wird er an keinen
  // runRecallPipeline/runMergedNamespaceRecall-Aufruf mehr weitergereicht.
  const importanceBoost  = recallCfg.importanceBoost  ?? 0.3;
  const dedupEnabled     = recallCfg.dedup            !== false; // default on
  const dedupJaccard     = recallCfg.dedupJaccard     ?? 0.78;
  const canonicalEnabled = recallCfg.canonicalFirst   !== false; // default on
  const canonicalMinScore = recallCfg.canonicalMinScore ?? 0.30;
  const canonicalMaxItems = recallCfg.canonicalMaxItems ?? 5;
  const maxPromptMemories = normalizeBoundedRecallInteger(recallCfg.maxPromptMemories, 12, 1, 100);
  const candidateTopK     = normalizeBoundedRecallInteger(recallCfg.candidateTopK, 40, 1, 100);
  const queryRefinerEnabled = recallCfg.queryRefinement?.enabled !== false;
  const adaptiveBudgetCfg = recallCfg.adaptiveBudget || {};
  const adaptiveWidthCfg = normalizeAdaptiveWidthConfig(recallCfg.adaptiveWidth);
  const semanticCompressionCfg = recallCfg.semanticCompression || {};
  const halfLifeOverrides = recallCfg.halfLifeDaysMap   || {};
  const softBudgetMs      = recallCfg.softBudgetMs      ?? 35_000;
  const softBudgetFallback = recallCfg.softBudgetFallback !== false;
  const recallEventLoopLagSnapshot = recallCfg.eventLoopLagSnapshot !== false;
  const runtimeScheduler = createBackgroundMemoryScheduler({
    config: { ...(cfg.runtime || {}), eventLoopLagSnapshot: recallEventLoopLagSnapshot },
    logger: host.logger,
  });
  const checkpointStore = createCheckpointStore({ clock: host.clock });

  // Configurable thresholds
  const recallMinScore     = cfg.recallMinScore     ?? 0.15;
  const autoRecallMinScore = cfg.autoRecallMinScore ?? 0.2;
  const duplicateThreshold = cfg.duplicateThreshold ?? 0.95;
  const forgetThreshold    = cfg.forgetThreshold    ?? 0.3;
  const summaryMaxWords    = cfg.summaryMaxWords    ?? 150;
  const semanticLensCfg   = cfg.semanticLens || recallCfg.semanticLens || {};

  // Reply-based Outcome Tracking config (default ON — additive, append-only feedback loop)
  const replyOutcomeCfg = cfg.replyOutcomeTracking || {};
  const replyOutcomeEnabled = replyOutcomeCfg.enabled !== false;
  const replyOutcomeMaxAgeMs = replyOutcomeCfg.maxAgeMs;
  const replyOutcomeMaxMemoryIds = replyOutcomeCfg.maxMemoryIds;
  const replyOutcomeMaxReplyChars = replyOutcomeCfg.maxReplyChars;
  const replyOutcomeMaxAssistantChars = replyOutcomeCfg.maxAssistantChars;
  const replyOutcomeMaxOutcomeLogEntries = replyOutcomeCfg.maxOutcomeLogEntries;
  const replyOutcomeMaxFeedbackLogEntries = replyOutcomeCfg.maxFeedbackLogEntries;
  // 7.12.30: Die Memory-Dynamik des Reply-Outcome-Trackings (LanceDB-Updates
  // je erinnerter Erinnerung) laeuft nicht mehr im Prompt-Hook, sondern
  // seriell je Agent, angestossen nach dem Recall des Turns.
  const replyOutcomeDynamics = getSharedDeferredDynamicsQueue({
    logger: host.logger,
    maxBacklog: Math.max(1, Number(replyOutcomeCfg.dynamicsMaxBacklog) || 20),
    fallbackDelayMs: Math.max(0, Number(replyOutcomeCfg.dynamicsFallbackDelayMs ?? 10_000)),
  });
  const REPLY_OUTCOME_SYNC_LOG_MS = 1000;

  // Temporal continuity context config
  const temporalContextCfg = cfg.temporalContext || {};
  const temporalContextEnabled = temporalContextCfg.enabled !== false;

  // P2 Recall Decision Trace config
  const traceCfg = cfg.recall?.decisionTrace || {};
  const traceEnabled = traceCfg.enabled !== false;
  const traceInPrompt = traceEnabled && traceCfg.includeInPrompt === true;

  const riCfg = cfg.retroactiveInterference ?? {};

  // GC config
  const gcCfg = cfg.gc || {};
  const gcEnabled = gcCfg.enabled !== false; // default true

  // TTL presets
  const TTL_MAP = { session: 86_400_000, short: 14 * 86_400_000 };

  // Merging config
  const mergingCfg = cfg.merging || {};
  const mergingEnabled = mergingCfg.enabled !== false;
  const mergePolicy = resolveMergePolicy(mergingCfg);
  // Only the former policy lets a model replace originals while storing.
  const mergingAutoApply = mergePolicy === "semantic" && mergingCfg.autoApply === true;
  const mergingThreshold = mergingCfg.threshold ?? 0.70;
  const mergingLlmCfg = mergingEnabled
    ? createFeatureRoute("merging", mergingCfg)
    : null;
  if (mergingEnabled && mergingLlmCfg) {
    host.logger.info(`memory-lancedb-namespaced: merging enabled (threshold: ${mergingThreshold}, route: ${mergingLlmCfg.kind}, policy: ${mergePolicy})`);
  }

  // Dreaming-Narrative config: menschenähnliche, stimmungsgefärbte Träume
  // als additive Schicht über Light/REM Dream. Default an, aber effektiv
  // nur aktiv wenn mergingLlmCfg existiert (gleiche Vorbedingung wie die
  // Traum-Engines selbst).
  const dreamNarrativeRawCfg = cfg.dreaming?.narrative || {};
  const dreamNarrativeCfg = {
    enabled: dreamNarrativeRawCfg.enabled !== false,
    temperature: dreamNarrativeRawCfg.temperature ?? 0.9,
    storeAsMemory: dreamNarrativeRawCfg.storeAsMemory !== false,
    importanceMax: dreamNarrativeRawCfg.importanceMax ?? 0.45,
    // The narrative also goes into the agent's DREAMS.md, which is what the
    // host's Dreams page shows. Off only on explicit request.
    diary: dreamNarrativeRawCfg.diary !== false,
    // 7.18.15: Light-Traeume aus dem Chat mit einem identifizierten Nutzer
    // tragen den Bereich "user" und bleiben sonst aus DREAMS.md heraus.
    // Nur fuer Agenten mit genau einem Besitzer einschalten.
    diaryFromUserChats: dreamNarrativeRawCfg.diaryFromUserChats === true,
    timezone: typeof cfg.timezone === "string" && cfg.timezone.trim() ? cfg.timezone.trim() : null,
  };
  const resolveTemperamentName = (forAgentId) =>
    configuredTemperament(cfg.emotion?.temperaments, forAgentId)?.preset || null;

  // Schicht 1.5 config
  const schicht15Cfg = cfg.schicht15 || {};
  const schicht15Enabled = schicht15Cfg.enabled !== false;
  const schicht15MinImportance = schicht15Cfg.minImportance ?? 0.7;
  const schicht15MaxPromotions = schicht15Cfg.maxPromotionsPerRun ?? 3;
  const schicht15LlmCfg = schicht15Enabled
    ? createFeatureRoute("schicht15", schicht15Cfg)
    : null;
  if (schicht15LlmCfg) {
    host.logger.info(`memory-lancedb-namespaced: schicht15 enabled (minImportance: ${schicht15MinImportance}, route: ${schicht15LlmCfg.kind})`);
  }

  // Skill Miner config
  const skillMinerCfg = cfg.skillMiner || {};
  const skillMinerEnabled = skillMinerCfg.enabled !== false;
  const skillMinerLlmCfg = skillMinerEnabled
    ? createFeatureRoute("skillMiner", skillMinerCfg)
    : null;
  if (skillMinerLlmCfg) {
    host.logger.info(`memory-lancedb-namespaced: skillMiner enabled (route: ${skillMinerLlmCfg.kind})`);
  }
  // 7.12.48 + 7.23.2 + 7.23.4: Auto-Apply geminter Skills. "host" folgt dem Selbstlern-Modus
  // des Hosts (plugins.entries["skill-workshop"].config.autonomous.mode, Legacy-Fallback
  // skills.workshop.autonomous.mode); fehlt der Wert oder ist er unbekannt,
  // greift fail-closed "propose" (Entwuerfe warten auf Freigabe statt sofortiger Installation).
  // 7.27.0 (S-5): Dieser Rueckfall weicht ABSICHTLICH von der Regel des Hosts ab (ohne Eintrag laeuft der Host
  // im Modus auto) und dient nur dieser einen Entscheidung. Die Anzeige und die Hinweise lesen
  // hostSkillWorkshopState() / hostSkillWorkshopEffectiveMode() (ohne Legacy-Fallback).
  const hostSkillWorkshopMode = () => {
    const hostCfg = host.runtime?.config?.current?.() || host.config();
    const workshopEntry = hostCfg?.plugins?.entries?.["skill-workshop"];
    if (workshopEntry?.enabled === false) return "off";
    const mode = workshopEntry?.config?.autonomous?.mode
      ?? hostCfg?.skills?.workshop?.autonomous?.mode;
    return mode === "auto" || mode === "off" || mode === "propose" ? mode : "propose";
  };
  const hostConfigHandle = () => {
    try {
      return host.runtime?.config?.current?.() || host.config() || null;
    } catch (error) {
      host.logger.debug?.(`memory-lancedb-namespaced: host config unreadable for the Skill Workshop mode: ${describeError(error)}`);
      return null;
    }
  };
  /** What the host really runs, with its source; `unknown` without a readable host config. */
  const hostSkillWorkshopState = () => resolveHostSkillWorkshopState(hostConfigHandle());
  const hostSkillWorkshopEffectiveMode = () => hostSkillWorkshopState().mode;
  const skillMinerAutoApplyMode = skillMinerCfg.autoApply === "on" || skillMinerCfg.autoApply === "off"
    ? skillMinerCfg.autoApply
    : "host";
  const skillMinerAutoApplyEvidence = skillMinerCfg.autoApplyEvidence === "direct-repeated"
    ? "direct-repeated"
    : "reviewed";
  // Optional confidence floor for unattended auto-apply (default off). Anything that is not a
  // finite number in [0, 1] means off, with a warning, so a typo never loosens or tightens silently.
  const skillMinerAutoApplyMinConfidence = (() => {
    const raw = skillMinerCfg.autoApplyMinConfidence;
    if (raw === undefined || raw === null) return null;
    if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
    host.logger.warn(`memory-lancedb-namespaced: skillMiner.autoApplyMinConfidence ignored (expected a number from 0 to 1, got ${typeof raw})`);
    return null;
  })();
  // Optional Skill Workshop sync (default off). The one place the option is read; without it the
  // sync module is not even imported.
  const skillMinerHostSyncEnabled = skillMinerCfg.hostSync?.enabled === true;
  const skillMinerHostSyncMinRefreshMs = (() => {
    const seconds = skillMinerCfg.hostSync?.minRefreshSeconds;
    return (Number.isFinite(seconds) && seconds >= 30 && seconds <= 3600 ? seconds : 300) * 1000;
  })();
  const skillMinerAutoApplyEffective = () => skillMinerAutoApplyMode === "on"
    || (skillMinerAutoApplyMode === "host" && hostSkillWorkshopMode() === "auto");

  // Generic enhancement routes remain behind their existing feature gates,
  // but each prompt owns its model-selection descriptor.
  const captureSummaryLlmCfg = createFeatureRoute("capture-summary", {});
  const recallQueryLlmCfg = createFeatureRoute("recall-query-summary", {});
  const memoryCompactionLlmCfg = createFeatureRoute("memory-compaction", {});
  const conflictResolutionLlmCfg = createFeatureRoute("conflict-resolution", {});
  const remPatternLlmCfg = createFeatureRoute("rem-pattern-analysis", {});
  const conversationInsightsLlmCfg = createFeatureRoute("conversation-insights", {});
  const dreamNarrativeLlmCfg = createFeatureRoute("dream-narrative", {});
  const dreamEchoLlmCfg = createFeatureRoute("dream-echo", {});
  const episodeExtractionLlmCfg = createFeatureRoute("episode-extraction", {});
  const afterthoughtLlmCfg = createFeatureRoute("afterthought", { maxTokens: 8192, ...(cfg.afterthought || {}) });
  const personaVoiceLlmCfg = createFeatureRoute("persona-voice", cfg.personaVoice || {});
  // 7.12.38: Obergrenze des verwalteten Blocks (Seed + Gelerntes, Default 24)
  // und daraus abgeleiteter Deckel der injizierten Stimm-Direktive
  // (Formel wie directiveCharsForBullets in lib/persona-voice.js, das lazy
  // geladen wird: Zeilen x 130 + 80). Bremsen der taeglichen Evolution:
  // fruehestens alle N Tage und nur mit N neuen echten Outcomes.
  const personaMaxBullets = Number.isFinite(Number(cfg.personaVoice?.maxBullets)) && Number(cfg.personaVoice.maxBullets) >= 6
    ? Math.floor(Number(cfg.personaVoice.maxBullets))
    : 24;
  const personaDirectiveMaxChars = Number.isFinite(Number(cfg.personaVoice?.maxDirectiveChars)) && Number(cfg.personaVoice.maxDirectiveChars) >= 200
    ? Math.floor(Number(cfg.personaVoice.maxDirectiveChars))
    : personaMaxBullets * 130 + 80;
  const personaEvolveMinDaysBetween = Number.isFinite(Number(cfg.personaVoice?.minDaysBetween)) && Number(cfg.personaVoice.minDaysBetween) >= 0
    ? Number(cfg.personaVoice.minDaysBetween)
    : 2;
  const personaEvolveMinOutcomes = Number.isFinite(Number(cfg.personaVoice?.minOutcomes)) && Number(cfg.personaVoice.minOutcomes) >= 1
    ? Math.floor(Number(cfg.personaVoice.minOutcomes))
    : 10;
  const wikiLlmCfg = createFeatureRoute("wiki", {});
  const overlayLlmCfg = createFeatureRoute("continuity-overlay", cfg.continuityEngine?.overlays || {});
  const overlayAuditLlmCfg = createFeatureRoute("overlay-audit-contradiction", {});
  const memoryTextContradictionLlmCfg = createFeatureRoute("memory-text-contradiction", {});

  // Emotion Tier Config
  const emotionCfg = cfg.emotion || {};
  const emotionTier = emotionCfg.tier || "auto";
  const emotionT2Enabled = emotionCfg.t2?.enabled !== false;
  // Tier 3: enabled if wanted AND its feature-local route is available.
  // onlyWhenProviderAvailable (default: true) makes T3 soft-skip instead of error when no provider.
  const emotionT3WantsEnabled = emotionCfg.t3?.enabled !== false;
  // Abschluss-Review, Important 6: die Route wird jetzt IMMER aufgelöst,
  // unabhängig von emotionT3WantsEnabled — sonst friert eine Abschaltung
  // von emotion.t3 (oder ein Provider-Ausfall bei der Registrierung) auch
  // die Importance-Klärung im emotion-refine-Cron für immer ein, obwohl der
  // Encoding-Call (lib/encoding-llm.js) davon konzeptionell unabhängig ist.
  // emotionT3WantsEnabled bleibt das alleinige Tor für die eigentliche
  // Tier-3-Emotionsklassifikation (setEmotionConfig, Capture-Pfad unten).
  const emotionT3LlmCfg = createFeatureRoute("emotionT3", emotionCfg.t3 || {});
  const emotionT3HasProvider = Boolean(
    emotionT3LlmCfg
    && (emotionT3LlmCfg.kind === LLM_ROUTE_KINDS.DIRECT_OVERRIDE
      || typeof host.runtime?.llm?.complete === "function"),
  );
  const emotionT3OnlyWhenProviderAvailable = emotionCfg.t3?.onlyWhenProviderAvailable !== false;
  const emotionT3Enabled = emotionT3WantsEnabled && (emotionT3HasProvider || !emotionT3OnlyWhenProviderAvailable);
  const emotionT3CallLlm = (emotionT3Enabled && emotionT3LlmCfg)
    ? /**
       * Call the emotion provider with optional agent-scoped cache context.
       * @param {Array<object>} messages
       * @param {{agentId?: string, runtimeLlm?: object, signal?: AbortSignal}} [context]
       * @returns {Promise<string|null>}
       */
      (messages, context = {}) => {
        const emotionLlmCfg = withLlmCallContext(
          {
            ...emotionT3LlmCfg,
            maxTokens: 450,
            // No temperature: some providers (Kimi coding) reject anything
            // but one exact value per thinking mode and answer HTTP 400.
            // Letting the provider default apply keeps the call portable.
            disableThinking: true,
          },
          context.agentId,
          LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
          { runtimeLlm: context.runtimeLlm, signal: context.signal },
        );
        return context.agentId
          ? callLlm(messages, withLlmCallContext(
              withLlmResultCacheContext(
                { ...emotionLlmCfg },
                context.agentId,
                LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
              ),
              context.agentId,
              LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
              { runtimeLlm: context.runtimeLlm, signal: context.signal },
            ))
          : callLlm(messages, emotionLlmCfg);
      }
    : null;
  if (emotionT3Enabled && emotionT3LlmCfg) {
    host.logger.info(`memory-lancedb-namespaced: emotion tier-3 enabled (route: ${emotionT3LlmCfg.kind})`);
  } else if (emotionT3WantsEnabled && !emotionT3HasProvider) {
    host.logger.info("memory-lancedb-namespaced: emotion tier-3 deferred — no LLM provider configured (onlyWhenProviderAvailable)");
  }
  // Abschluss-Review, Important 6: eigene Call-Funktion für den
  // emotion-refine-Cron (lib/encoding-llm.js), unabhängig von
  // emotionT3Enabled — verfügbar, sobald irgendein Provider existiert,
  // selbst wenn der Operator emotion.t3 selbst abgeschaltet hat. Sonst
  // friert eine Abschaltung von emotion.t3 (oder ein Provider-Ausfall bei
  // der Registrierung) auch die Importance-Klärung für immer ein, obwohl
  // der Encoding-Call davon konzeptionell unabhängig ist. Gleicher Aufbau
  // wie emotionT3CallLlm oben, bewusst nicht als gemeinsame Hilfsfunktion
  // extrahiert, damit dessen bestehende Scoping-Verträge unangetastet
  // bleiben.
  const encodingLlmCfg = createFeatureRoute("emotion-encoding", emotionCfg.t3 || {});
  const encodingHasProvider = Boolean(encodingLlmCfg && (encodingLlmCfg.kind === LLM_ROUTE_KINDS.DIRECT_OVERRIDE
    || typeof host.runtime?.llm?.complete === "function"));
  const encodingCallLlm = encodingHasProvider
    ? (messages, context = {}) => {
        const emotionLlmCfg = withLlmCallContext(
          {
            ...encodingLlmCfg,
            // Messung + Begründung bei der Konstante
            // EMOTION_REFINE_ENCODING_MAX_TOKENS weiter unten (voller
            // Vorwärtsverweis: diese Funktion wird erst vom
            // emotion-refine-Cron aufgerufen, lange nachdem die
            // Konstante beim Registrieren initialisiert wurde).
            maxTokens: EMOTION_REFINE_ENCODING_MAX_TOKENS,
            disableThinking: true,
          },
          context.agentId,
          LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
          { runtimeLlm: context.runtimeLlm, signal: context.signal },
        );
        return context.agentId
          ? callLlm(messages, withLlmCallContext(
              withLlmResultCacheContext(
                { ...emotionLlmCfg },
                context.agentId,
                LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
              ),
              context.agentId,
              LLM_RESULT_CACHE_PURPOSES.EMOTION_CLASSIFICATION,
              { runtimeLlm: context.runtimeLlm, signal: context.signal },
            ))
          : callLlm(messages, emotionLlmCfg);
      }
    : null;
  // Emotionale Dynamik (Spec 2026-07-01): aggressive T3-Eskalation,
  // Timeout-Schutz, Recall-Gewicht und Decay-Kopplung.
  const emotionT3EscalationConfidence = emotionCfg.t3?.escalationConfidence ?? 0.85;
  const emotionT3TimeoutMs = emotionCfg.t3?.timeoutMs ?? 4000;
  const emotionMoodInfluence = emotionCfg.moodInfluence ?? 0.3;
  const emotionIntensityHalfLifeFactor = emotionCfg.intensityHalfLifeFactor ?? 1.0;
  // R16 (Abschluss-Review 19.09.2026, Critical 1): Blitzlicht-Kodierung ist
  // erst für Phase 3 vorgesehen, nach einem Pilotlauf, der die
  // 0,70-Schwelle an einer echten Importance-Verteilung kalibriert. Default
  // aus hält sowohl den Capture-Pfad (90-Tage-Boden, memory-dynamics.js)
  // als auch den neuen Refine-Pfad (kein Blitzlicht, encoding-llm.js) exakt
  // auf dem Verhalten von vor diesem Branch.
  const memoryDynamicsCfg = cfg.memoryDynamics || {};
  const flashbulbEncodingEnabled = memoryDynamicsCfg.flashbulbEncoding === true;
  setEmotionConfig({
    tier: emotionTier,
    t2: { enabled: emotionT2Enabled },
    t3: { enabled: emotionT3Enabled, callLlm: emotionT3CallLlm, apiKey: null, baseUrl: undefined, timeoutMs: emotionT3TimeoutMs },
    escalationConfidence: emotionT3EscalationConfidence,
  });
  if (emotionTier !== "auto") {
    host.logger.info(`memory-lancedb-namespaced: emotion tier locked to ${emotionTier}`);
  }
  // 7.12.22: Tier 3 fuer neue Erinnerungen laeuft nicht mehr im Turn. Die
  // LLM-Klassifikation je gespeicherter Erinnerung (4–16 s, mehrere je
  // Turn) dominierte das agent_end-Budget. Im Modus "deferred" (Default)
  // bewertet der Capture-Pfad nur lexikalisch (Tier 1/2), speichert das
  // Ergebnis vorlaeufig und markiert Zeilen unter der Eskalationsschwelle
  // als emotionStatus=pending_t3; der Feature-Cron `emotion-refine` holt
  // Tier 3 nach. Die Stimmungszeile der Antwort ist davon unberuehrt, sie
  // entsteht im Recall aus der aktuellen Nachricht. Ein fest verdrahteter
  // Tier (emotion.tier != auto) und captureMode "inline" behalten das alte
  // Verhalten.
  const emotionT3CaptureMode = emotionCfg.t3?.captureMode === "inline" ? "inline" : "deferred";
  const emotionDeferredCapture = emotionT3CaptureMode === "deferred" && emotionT3Enabled && emotionTier === "auto";
  // 7.12.23: Kern-Erinnerungen (importance ab dieser Schwelle) bekommen im
  // Cron immer Tier 3, auch wenn Tier 1/2 sicher "neutral" sagt — dort
  // wirkt die emotionale Intensitaet auf Recall-Gewicht und Zerfall, und
  // das Lexikon uebersieht Ironie oder Sorge im Sachton. Werte > 1 schalten
  // die Regel ab. Default im Normalizer, nicht im Schema.
  const emotionT3RefineImportanceMinRaw = Number(emotionCfg.t3?.refineImportanceMin);
  const emotionT3RefineImportanceMin = Number.isFinite(emotionT3RefineImportanceMinRaw) && emotionT3RefineImportanceMinRaw >= 0
    ? emotionT3RefineImportanceMinRaw
    : 0.9;
  if (emotionT3Enabled) {
    host.logger.info(`memory-lancedb-namespaced: emotion tier-3 capture mode ${emotionDeferredCapture ? "deferred (emotion-refine cron)" : "inline"}`);
  }
  // 7.26.0: PLUR1BUS-Erlebnis. experience.* wird zur Laufzeit neu gelesen
  // (HOST_REREAD_PATHS, kleiner TTL-Cache); ohne Stufe gibt jedes Gate den
  // Wert der Aufrufstelle unveraendert zurueck.
  // Massgeblich ist nur eine Host-Quelle, die ihre Config zur Laufzeit neu liefert
  // (runtime.config.current); sonst gilt die Konstruktions-Config, ausser die Quelle
  // traegt selbst einen experience-Block (Harness-Host, dessen config() die Engine-Config ist).
  const experienceGate = createExperienceGate({
    cfg,
    readRaw: () => {
      const live = livePluginConfig(host);
      if (typeof host?.runtime?.config?.current === "function") return live;
      return live && typeof live === "object" && Object.hasOwn(live, "experience") ? live : null;
    },
  });
  // Bestand ohne Stufe: ein Hinweis im Log, nie ein Schreibzugriff.
  logUnchosenOnce(host.logger, experienceGate);
  // 7.26.2: Recall-Filter des Decision-Modells (recall.decisionFilter, Standard an). Der
  // Decision-Client entsteht erst bei der Registrierung; der Adapter bindet ihn danach.
  const decisionFilter = createDecisionRecallFilter({ logger: host.logger });
  /**
   * Emotionsbewertung fuer eine neu zu speichernde Erinnerung.
   * @param {string} text
   * @param {{agentId?: string, signal?: AbortSignal, importance?: number}} [context]
   * @returns {Promise<{emotion: object, emotionStatus: "final"|"pending_t3"}>}
   */
  const classifyEmotionForStore = async (text, context = {}) => {
    // 7.26.0: Stufen unter "active" lesen keine Stimmungen per LLM (Tier 3).
    if (!experienceGate.enabled(context.agentId, "emotionTier3", true)) {
      const { importance: _importance, ...engineContext } = context;
      const emotion = await inferEmotionalValenceAsync(text, "user", null, { ...engineContext, skipTier3: true });
      return { emotion, emotionStatus: "final" };
    }
    if (!emotionDeferredCapture) {
      const emotion = await inferEmotionalValenceAsync(text, "user", null, context);
      return { emotion, emotionStatus: "final" };
    }
    // Gleiche Tier-1/2-Route wie sonst, nur ohne den Tier-3-Sprung; der
    // Cron greift genau dort, wo der Router eskaliert haette.
    const { importance, ...engineContext } = context;
    const emotion = await inferEmotionalValenceAsync(text, "user", null, { ...engineContext, skipTier3: true });
    // Fehlende Konfidenz (synchroner Tier-1-Fallback) zaehlt als unsicher.
    const confident = Number.isFinite(emotion?.confidence) && emotion.confidence >= emotionT3EscalationConfidence;
    const coreMemory = Number.isFinite(Number(importance)) && Number(importance) >= emotionT3RefineImportanceMin;
    return { emotion, emotionStatus: confident && !coreMemory ? "final" : "pending_t3" };
  };

  // Base DB path — früh auflösen, damit Meta-Cognition-State-Read (und
  // spätere Initialisierung) denselben Pfad verwenden.
  // Meta-Cognition Config
  const metaCognitionCfg = cfg.metaCognition || {};
  const metaCognitionEnabled = metaCognitionCfg.enabled !== false;
  const metaCognitionSessionThreshold = metaCognitionCfg.sessionThreshold ?? 50;
  const metaCognitionIntervalMs = (metaCognitionCfg.intervalDays ?? 7) * 24 * 60 * 60 * 1000;
  const metaCognitionLlmReport = metaCognitionCfg.llmReport === true;

  // Reminder-Extraktion aus Auto-Capture (reminders.autoExtract: false schaltet ab)
  const reminderAutoExtract = (cfg.reminders || {}).autoExtract !== false;
  // Shared mutable state: the capture hook rebinds these at turn time
  // (index.js:10857-10858), so they must survive being passed into a module.
  const metaReflectionState = { sessionCount: 0, lastAt: 0 };
  try {
    const metaStatePath = join(baseDbPath, "_meta-cognition-state.json");
    if (existsSync(metaStatePath)) {
      const metaState = JSON.parse(readFileSync(metaStatePath, "utf8"));
      metaReflectionState.sessionCount = metaState.sessionCountSinceReflection || 0;
      metaReflectionState.lastAt = metaState.lastReflectionAt || 0;
    }
  } catch (_) {
    // ignore corrupt state
  }

  // v2.1.1: hard-fail wenn Provider-Modell ohne dimensions konfiguriert ist.
  // OpenAI-Modelle: aus EMBEDDING_DIMENSIONS-Map fallback.
  // Nicht-OpenAI-Modelle (OpenRouter, custom baseUrl, etc.): MÜSSEN explizit
  // dimensions in der Config haben, sonst weiß die LanceDB nicht welche
  // Vektor-Dim erwartet wird → Schema-Mismatch beim ersten store.
  let vectorDim = dimensions;
  if (!vectorDim) {
    vectorDim = EMBEDDING_DIMENSIONS[model];
    if (!vectorDim) {
      const isOpenAi = !model.includes("/") || model.startsWith("openai/") || model.startsWith("text-embedding-");
      if (isOpenAi) {
        // Unbekanntes OpenAI-Modell — defensive default, mit Warnung
        vectorDim = 1536;
        host.logger.warn(`memory-lancedb-namespaced: unbekanntes OpenAI-Modell '${model}' — fallback auf 1536 dimensions. Empfohlen: 'dimensions' explizit setzen.`);
      } else {
        // Provider-Modell (OpenRouter, etc.) ohne dimensions — hart fail
        throw new Error(
          `memory-lancedb-namespaced: Modell '${model}' (Provider: ${baseUrl ? redactUrl(baseUrl) : "?"}) hat keine konfigurierten 'dimensions'. ` +
          `Setze plugins.entries.memory-lancedb-namespaced.config.embedding.dimensions explizit ` +
          `(z.B. 1024 für BAAI/Mistral, 2048 für NVIDIA-Nemotron, 3072 für Gemini). ` +
          `Test-Call: curl -H "Authorization: Bearer KEY" -d '{"model":"${model}","input":"test","encoding_format":"float"}' <embedding.baseUrl>/embeddings ` +
          `→ data[0].embedding.length lesen.`
        );
      }
    }
  }
  const activeEmbeddingFingerprint = embeddingFingerprintFromNormalizedConfig({
    ...normalizedEmbeddingCfg,
    dimensions: vectorDim,
  });
  const activeEmbeddingFingerprintId = embeddingFingerprintId(activeEmbeddingFingerprint);
  const legacyFingerprint = { ...activeEmbeddingFingerprint };
  delete legacyFingerprint.prefixScheme;
  delete legacyFingerprint.tokenCap;
  const legacyFingerprintId = embeddingFingerprintId(legacyFingerprint);
  const legacyGenerationSelection = cfg.reembedding?.fingerprintId === legacyFingerprintId && legacyFingerprintId !== activeEmbeddingFingerprintId;
  if (legacyGenerationSelection) host.logger.warn("embedding.identity.legacy: generation uses an older fingerprint; full store identity verification requires migration");
  if (cfg.reembedding && (
    (cfg.reembedding.fingerprintId !== activeEmbeddingFingerprintId && !legacyGenerationSelection)
    || cfg.reembedding.dimensions !== vectorDim
  )) {
    throw new Error(
      "memory-lancedb-namespaced: active reembedding selection does not match the configured embedding fingerprint",
    );
  }
  const reembeddingStateStore = createMigrationStateStore({ stateRoot: baseDbPath, logger: host.logger });
  const memoryMaintenanceGate = createMemoryMaintenanceGate({
    externalStatus: () => {
      const switching = reembeddingStateStore.list().find((record) => record.state === "switching" || record.state === "rolling_back");
      return switching
        ? {
            active: true,
            reason: switching.state === "rolling_back" ? "reembedding_rollback" : "reembedding_switch",
            since: Date.parse(switching.updatedAt),
          }
        : { active: false };
    },
  });
  const reembeddingConfigRevision = createHash("sha256")
    .update(JSON.stringify({
      fingerprintId: activeEmbeddingFingerprintId,
      selection: embeddingGenerationLayout.selection,
      namespaceMode: configuredNamespaceLayout.mode,
      activeWriteNamespace: configuredNamespaceLayout.activeWriteNamespace || null,
    }))
    .digest("hex");
  const reembeddingBackend = createLanceGenerationBackend({
    stateRoot: baseDbPath,
    activeRoot: embeddingGenerationLayout.activeRoot,
    activeSharedBaseDir: embeddingGenerationLayout.sharedBaseDir,
    recallReadNamespaces: configuredNamespaceLayout.recallReadNamespaces,
    activeNamespace: configuredNamespaceLayout.mode === "named"
      ? configuredNamespaceLayout.activeWriteNamespace
      : null,
    activeGeneration: embeddingGenerationLayout.selection.mode === "generation"
      ? embeddingGenerationLayout.selection.generation
      : "legacy-active",
    activeSelection: embeddingGenerationLayout.selection,
    activeFingerprint: activeEmbeddingFingerprint,
    activeSecretRef: redactedEmbeddingSecretRef(normalizedEmbeddingCfg),
    configRevision: reembeddingConfigRevision,
  });
  const neoCfg = cfg.neo || {};
  const neoEnabled = neoCfg.enabled !== false; // 3.0 default: additive cognitive layer on
  const neoRoot = resolvePath(neoCfg.statePath || join(baseDbPath, "_neo"));
  // 7.27.0: the embedding space this engine queries with. Derived indexes and the Neo vector sidecar compare
  // their marker with it; without a marker (every install before a re-embedding switch) nothing changes.
  // Registered only when a generation is active or a migration has reached the switch stage (any later state);
  // an engine that never took part in a re-embedding keeps the exact 7.26.1 behavior: no stamps, no marker lookups.
  const reembeddingSwitchHistory = (() => {
    const SWITCH_STAGE = new Set(["ready_to_switch", "switching", "completed", "failed", "rollback_planned", "rolling_back", "rolled_back"]);
    try { return reembeddingStateStore.list().some((record) => SWITCH_STAGE.has(record.state)); } catch (error) {
      safeWarn(host.logger, "reembedding.space-history", error);
      return true;
    }
  })();
  const reembeddingSpaceActive = embeddingGenerationLayout.selection.mode === "generation" || reembeddingSwitchHistory;
  setActiveEmbeddingSpace(reembeddingSpaceActive
    ? { space: activeEmbeddingFingerprintId, switched: embeddingGenerationLayout.selection.mode === "generation" }
    : null);
  setNeoVectorSpace(neoRoot, reembeddingSpaceActive ? activeEmbeddingFingerprintId : null);
  const neoMode = neoCfg.mode || "augment";
  const neoEmbeddingDrainCfg = neoCfg.embeddingDrain || {};
  const neoEmbeddingAutoDrainEnabled = neoEmbeddingDrainCfg.enabled !== false;
  const neoEmbeddingDrainImpact = neoEmbeddingDrainCfg.impact || "low";
  const neoEmbeddingDrainMaxItems = Math.max(1, Number(neoEmbeddingDrainCfg.maxItems || 250));
  // Teilbudget fuer den agent_end-Worker. Er lief bisher auf dem vollen
  // Capture-Signal: beim ersten Turn nach einer Ruhephase ist der Neo-Store
  // kalt (bernhardine: 250-625 MB) und der Worker brauchte am 09.09.2026
  // 56 der 60 Sekunden — die Erfassung danach lief in den Abbruch und
  // speicherte nichts. Zwei Minuten spaeter, warm, dauerte dieselbe Arbeit
  // 1 s. Ueberzieht er das Teilbudget, bricht nur er ab; die Erfassung
  // behaelt den Rest und Neo holt beim naechsten Turn warm auf.
  const neoAgentEndBudgetMs = Math.max(1000, Number(neoCfg.agentEndBudgetMs || 20000));
  // 7.12.27: Suche ueber alle Kandidaten (nicht nur das 500er-Fenster).
  // Defaults hier, nicht im Schema (Installer-Profile).
  const neoGlobalRecallCfg = neoCfg.recall?.global || {};
  const neoGlobalRecall = {
    enabled: neoGlobalRecallCfg.enabled !== false,
    topK: Math.max(1, Math.min(200, Number(neoGlobalRecallCfg.topK) || 30)),
    minSimilarity: Number.isFinite(Number(neoGlobalRecallCfg.minSimilarity)) ? Math.max(0, Math.min(1, Number(neoGlobalRecallCfg.minSimilarity))) : 0.35,
    halfLifeDays: Number(neoGlobalRecallCfg.halfLifeDays) > 0 ? Number(neoGlobalRecallCfg.halfLifeDays) : 30,
    maxCandidates: Math.max(100, Number(neoGlobalRecallCfg.maxCandidates) || 20000),
    dedupeThreshold: Number.isFinite(Number(neoGlobalRecallCfg.dedupeThreshold)) ? Math.max(0, Math.min(1, Number(neoGlobalRecallCfg.dedupeThreshold))) : 0.8,
    // 7.12.30: Budget fuer die Anfrage-Einbettung im Prompt-Recall; danach
    // laeuft der Neo-Pfad ohne Vektor weiter (Lanes lexikalisch).
    embedTimeoutMs: Math.max(500, Number(neoGlobalRecallCfg.embedTimeoutMs) || 4000),
  };
  // 7.20.10: Lane-Regeln des Auto-Recalls. maxReflections begrenzt die
  // Assistant-Einträge (agent_private_reflections), laneMinRelevance ist ein
  // Mindestwert für den Textbezug (max(Kosinus, Jaccard)) und standardmäßig aus.
  const neoPromptRecallCfg = neoCfg.recall || {};
  const neoMaxReflectionsRaw = Number(neoPromptRecallCfg.maxReflections);
  const neoPromptRecall = {
    maxReflections: Number.isFinite(neoMaxReflectionsRaw) && neoMaxReflectionsRaw >= 0
      ? Math.min(20, Math.floor(neoMaxReflectionsRaw))
      : NEO_DEFAULT_MAX_REFLECTIONS,
    laneMinRelevance: resolveNeoLaneMinRelevance(neoPromptRecallCfg.laneMinRelevance),
  };
  // 7.20.10: Zustandsangaben im Recall-Block datieren ("[Stand TT.MM.JJJJ]"),
  // recall.volatileStateAnnotation; der gespeicherte Text bleibt unverändert.
  const volatileStateAnnotationCfg = resolveVolatileStateAnnotationConfig(cfg.recall?.volatileStateAnnotation);
  // 7.20.10: Qualitätsgewicht im Auto-Recall (recall.qualityWeighting,
  // Default an, Untergrenze 0,35). memory_recall/memory_search bleiben ungewichtet.
  const qualityWeightingCfg = resolveQualityWeightingConfig(cfg.recall?.qualityWeighting);
  // 7.21.2: Herkunftsgewichtung und Vertraulichkeit im Auto-Recall
  // (recall.contextWeighting, lib/recall-context.js). LLM-Urteile über die
  // Vertraulichkeit fremder Einträge liegen im Sidecar `_sensitivity`, die
  // Warteschlange wird im Hintergrund gebündelt eingestuft.
  const contextWeightingCfg = resolveContextWeightingConfig(cfg.recall?.contextWeighting);
  const sensitivityStore = createSensitivityStore({ baseDir: baseDbPath, logger: host.logger });
  const sensitivityLlmCfg = contextWeightingCfg.enabled
    ? (createFeatureRoute("criticalPush", cfg.criticalPush || {}) || createFeatureRoute("merging", cfg.merging || {}))
    : null;
  const SENSITIVITY_INTERVAL_MS = Math.max(30_000, Number(cfg.recall?.contextWeighting?.classifier?.intervalMs) || 120_000);
  const sensitivityTimer = sensitivityLlmCfg && cfg.recall?.contextWeighting?.classifier?.enabled !== false
    ? setInterval(() => {
      if (sensitivityStore.pending() === 0) return;
      sensitivityStore.processBatch({
        batchSize: cfg.recall?.contextWeighting?.classifier?.batchSize,
        complete: (messages, agentId) => callLlm(messages, {
          ...sensitivityLlmCfg,
          maxTokens: 800,
          callContext: { agentId: agentId || "main", purpose: "sensitivity-classification" },
        }),
      }).catch((error) => host.logger.warn?.(`plur1bus-sensitivity: batch failed: ${describeError(error)}`));
    }, SENSITIVITY_INTERVAL_MS)
    : null;
  sensitivityTimer?.unref?.();
  // 7.20.10: roh speichern, bereinigt einbetten (embedding.cleanText,
  // Default an, Sprecherpräfix bleibt). Spalte embeddingTextMode.
  const embeddingCleanTextCfg = resolveEmbeddingCleanTextConfig(cfg.embedding?.cleanText);
  {
    const contextualNotice = contextualEmbeddingStartupNotice(embeddingCleanTextCfg, cfg);
    // Einmal pro Prozess (Hot-Reload erzeugt weitere Engines), nur ein Hinweis.
    if (contextualNotice && !globalThis.__plur1busContextualNoticeLogged) {
      globalThis.__plur1busContextualNoticeLogged = true;
      host.logger.info?.(`memory-lancedb-namespaced: ${contextualNotice}`);
    }
  }
  const neoFormatOptions = (idempotencyKey) => ({
    idempotencyKey: idempotencyKey || undefined,
    volatileStateAnnotation: volatileStateAnnotationCfg,
    onError: (error) => host.logger.debug(`plur1bus-neo: state date falls back to UTC: ${describeError(error)}`),
  });
  const NEO_RECALL_PRELUDE_LOG_MS = 2000;
  const runNeoGlobalSearch = (store, neoItems, queryVector, requester, contextPolicy = null) => {
    if (!neoGlobalRecall.enabled || !Array.isArray(queryVector) || queryVector.length === 0) return null;
    const excludeIds = new Set(neoItems.map((item) => (item?.id ? String(item.id) : "")).filter(Boolean));
    const global = searchNeoCandidatesGlobal(store, {
      queryVector, requester, excludeIds, ...neoGlobalRecall,
      ...(contextPolicy?.config?.enabled ? {
        contextWeight: (item) => neoContextWeight(item, contextPolicy),
        maxForeign: contextPolicy.config.maxForeignPerBlock,
      } : {}),
    });
    for (const hit of global.hits) neoItems.push(hit.item);
    const top = global.hits[0];
    host.logger.info(`plur1bus-neo: global candidate search scanned=${global.scanned} unique=${global.unique} eligible=${global.eligible} withVector=${global.withVector} hits=${global.hits.length}${top ? ` topSim=${top.similarity.toFixed(3)} topAgeDays=${top.ageDays.toFixed(1)}` : ""} index=${global.index}${global.indexLines ? `/${global.indexLines}` : ""} ms=${global.ms}`);
    const cache = global.vectorCache;
    if (cache) host.logger.debug(cache.disabled ? "plur1bus-neo: global vector cache disabled" : `plur1bus-neo: global vector cache hits=${cache.hits} misses=${cache.misses} loaded=${cache.loaded} uncached=${cache.uncached} overflow=${cache.overflow} evicted=${cache.evicted} refaults=${cache.refaults} verified=${cache.verified} verifyFailed=${cache.verifyFailed} coldReads=${cache.coldReads} coldBytes=${cache.coldBytes}`);
    const capacity = cache?.capacityWarning;
    if (capacity) host.logger.warn(`plur1bus-neo: global vector cache limit ${Math.round(capacity.maxBytes / 1048576)} MiB is smaller than the working set (wanted=${capacity.wanted} uncached=${capacity.overflow} refaults=${capacity.refaults}); vectors beyond the limit are read from disk on every recall. Raise PLUR1BUS_NEO_VECTOR_CACHE_MAX_BYTES (logged once per process).`);
    return new Set(global.hits.map((hit) => String(hit.item.id)));
  };
  // Der Wartungslauf nimmt sich die Warteschlange am Stueck vor. Die Frist
  // liegt bewusst unter dem RPC-Timeout des Feature-Cron-Pfads (540s), damit
  // der Aufrufer ein Ergebnis mit Restzahl bekommt statt eines Abbruchs.
  const NEO_MANUAL_DRAIN_MAX_ITEMS = 100000;
  const NEO_MANUAL_DRAIN_DEADLINE_MS = 480000;
  // emotion-refine (7.12.22): je Lauf hoechstens so viele pending_t3-Zeilen
  // mit Tier 3 nachbessern; die Frist bleibt deutlich unter dem RPC-Timeout.
  const EMOTION_REFINE_MAX_ROWS = 100;
  const EMOTION_REFINE_DEADLINE_MS = 240000;
  const EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES = 3;
  // 27.11.2026: Zeilen, deren Aufruf leer zurückkam (Claude-5.x-Verweigerung
  // löst OpenClaw als text "" auf, nicht als Wurf), je Agent im Prozess
  // gemerkt. Eine schon einmal gescheiterte Zeile löst den Breaker nicht mehr
  // aus und wartet diese Frist ab, bevor sie erneut versucht wird.
  const EMOTION_REFINE_ROW_RETRY_MS = 6 * 60 * 60 * 1000;
  const emotionRefineRowFailures = new Map();
  // EMOTION_REFINE_ENCODING_MAX_TOKENS (19.09.2026): encodingCallLlm oben
  // (lib/encoding-llm.js) fragt seit der Acht-Dimensionen-Emotions-Label-
  // Map + Freitext-Grund eine deutlich längere Antwort ab als vorher — die
  // alten 300 Tokens reichten dafür nicht mehr. Gemessen an einem echten
  // Provider mit einem echten deutschen Erinnerungstext:
  //   max_tokens  400 -> 400 Tokens verbraucht, finish_reason "length"
  //                      (abgeschnittenes JSON, der Parser verwirft es)
  //   max_tokens  800 -> 800 Tokens verbraucht, finish_reason "length" (dito)
  //   max_tokens 1500 -> nur 345 Tokens verbraucht, finish_reason "stop"
  //                      (parst sauber)
  // Der Fehler blieb dabei stumm: HTTP 200, plausibel aussehendes JSON,
  // aber keine schließende Klammer — die Zeile bleibt unbewertet, ohne
  // dass irgendetwas außer einem Zähler das meldet. Der
  // Tier-3-Emotionsaufruf (emotionT3CallLlm oben) bekommt kein längeres
  // Antwortformat; seit 7.18.23 450 statt 300 maxTokens (Tokenizer von
  // Haiku 5.5 zählt denselben Text rund 30 % länger).
  const EMOTION_REFINE_ENCODING_MAX_TOKENS_DEFAULT = 1500;
  const emotionT3EncodingMaxTokensRaw = Number(emotionCfg.t3?.encodingMaxTokens);
  // Untergrenze VOR dem Runden prüfen (>= 1, nicht > 0): sonst würde ein
  // Wert wie 0,5 die Prüfung noch bestehen und erst Math.floor() ihn auf 0
  // bringen — ein maxTokens von 0 darf aber nie beim Provider ankommen.
  const EMOTION_REFINE_ENCODING_MAX_TOKENS = Number.isFinite(emotionT3EncodingMaxTokensRaw) && emotionT3EncodingMaxTokensRaw >= 1
    ? Math.floor(emotionT3EncodingMaxTokensRaw)
    : EMOTION_REFINE_ENCODING_MAX_TOKENS_DEFAULT;
  // Hook-Drain: Marge fuer den laufenden Embed-Aufruf (die 7 s zwischen
  // Worker-Abbruch und Rueckkehr waren genau der) und Mindestrest, unter
  // dem sich ein Start nicht lohnt.
  const NEO_HOOK_DRAIN_MARGIN_MS = 10000;
  const NEO_HOOK_DRAIN_MIN_MS = 3000;
  const missingWorkspaces = memoryWorkspaceAliases.paths.filter((entry) => entry.unavailable);
  if (missingWorkspaces.length > 0) {
    host.logger.warn(`memory-lancedb-namespaced: ${missingWorkspaces.length} configured workspace directories unavailable (${missingWorkspaces.map((entry) => entry.workspaceKey.replace(/^workspace-dir:.*/s, "workspace-dir")).join(", ")}); only their agents are affected until the directories are back`);
    const agentless = missingWorkspaces.filter((entry) => entry.agentless);
    if (agentless.length > 0) {
      host.logger.warn(`memory-lancedb-namespaced: ${agentless.length} unavailable workspace entries name no agent of their own (${agentless.map((entry) => entry.workspaceKey.replace(/^workspace-dir:.*/s, "workspace-dir")).join(", ")}); agents in a directory without an entry get no memory until then. Set agentId on these entries to limit this to their agent`);
    }
  }
  let hostMemoryConfig = {};
  try {
    hostMemoryConfig = typeof host.runtime?.config?.current === "function" ? host.runtime.config.current() : (host.runtime?.config || {});
  } catch (error) {
    host.logger.warn(`memory-lancedb-namespaced: account topology snapshot unavailable: ${describeError(error)}`);
  }
  const memoryAccountTopology = buildMemoryAccountTopology(hostMemoryConfig);
  const hostRoutingLoader = createHostRoutingLoader({ logger: host.logger, importRouting: host.routing });
  const classifyHostIncognitoSession = createHostIncognitoSessionClassifier({ logger: host.logger, importRouting: host.routing });
  const needsTurnRoutes = autoRecall || neoEnabled || schicht15Enabled || gcEnabled;
  const turnRouteState = needsTurnRoutes ? { initPromise: null, registry: null } : null;
  // 7.26.0: the registry is shared by every registration in the process, this
  // registration only owns the tickets it observed or claimed (see
  // createMemoryTurnRouteRegistry). The token is unique per createEngine().
  const turnRouteOwner = Symbol("plur1bus.turnRouteOwner");
  const getMemoryTurnRoutes = needsTurnRoutes ? async () => {
    if (turnRouteState.registry) return turnRouteState.registry;
    if (!turnRouteState.initPromise) {
      turnRouteState.initPromise = (async () => {
        try {
          const routingCapability = await hostRoutingLoader();
          // 7.12.36: prozessweit geteilt — siehe lib/process-singleton.js.
          const sharedTurnRoutes = getSharedMemoryTurnRouteRegistry({ routingCapability, logger: host.logger });
          turnRouteState.registry = typeof sharedTurnRoutes.forOwner === "function"
            ? sharedTurnRoutes.forOwner(turnRouteOwner)
            : sharedTurnRoutes;
          return turnRouteState.registry;
        } catch (error) {
          host.logger.warn(`memory-lancedb-namespaced: turn route registry unavailable: ${describeError(error)}`);
          return null;
        }
      })();
    }
    return turnRouteState.initPromise;
  } : null;
  // Process-wide reset: only for a policy change, which invalidates every
  // route in the process on purpose.
  const invalidateAllTurnRoutes = needsTurnRoutes ? async () => {
    if (!turnRouteState.initPromise) return;
    const turnRoutes = await turnRouteState.initPromise;
    turnRoutes?.clear();
  } : null;
  // Close path: give up this registration's tickets only. A retiring
  // registration (host double registration, hot reload, per-run instances)
  // must not drop the routes of the registration that keeps serving turns.
  const clearInitializedTurnRoutes = needsTurnRoutes ? async () => {
    if (!turnRouteState.initPromise) return;
    const turnRoutes = await turnRouteState.initPromise;
    if (typeof turnRoutes?.release === "function") turnRoutes.release();
  } : null;
  const workspacePolicyStore = createWorkspacePolicyStore({
    stateRoot: baseDbPath,
    logger: host.logger,
  });
  const workspacePolicyGuard = createWorkspacePolicyGuard({
    store: workspacePolicyStore,
    maintenanceGate: memoryMaintenanceGate,
    invalidate: async () => {
      await invalidateAllTurnRoutes?.();
    },
  });
  // Capture and recall skip these turns, which must not go unnoticed. One line per agent and outage.
  const workspaceOutages = new Set();
  const automaticWorkspacePolicyDecision = (event = {}, ctx = {}) => {
    const outageAgent = String(ctx?.agentId ?? event?.agentId ?? "");
    try {
      const workspaceDir = ctx?.workspaceDir ?? event?.workspaceDir;
      const memoryCtx = resolveMemoryRequestContext({
        agentId: ctx?.agentId ?? event?.agentId,
        workspaceDir,
        ...(workspaceDir
          ? {}
          : {
              workspaceKey: ctx?.workspaceKey ?? event?.workspaceKey,
              workspaceId: ctx?.workspaceId ?? event?.workspaceId,
            }),
        sessionKey: ctx?.sessionKey ?? event?.sessionKey,
        sessionId: ctx?.sessionId ?? event?.sessionId,
      }, { workspaceAliases: memoryWorkspaceAliases });
      if (workspaceDir) workspaceOutages.delete(outageAgent);
      return workspacePolicyGuard.automatic(memoryCtx);
    } catch (error) {
      if (error?.code === "workspace_unavailable" && !workspaceOutages.has(outageAgent)) {
        workspaceOutages.add(outageAgent);
        host.logger.warn(`memory-lancedb-namespaced: agent ${outageAgent}: workspace directory unavailable, turns are neither captured nor recalled until it is back`);
      }
      host.logger.debug(`memory-lancedb-namespaced: workspace policy context unavailable: ${describeError(error)}`);
      return { allowed: false, reason: "workspace_identity_required" };
    }
  };
  // E5 Task 5: a lease on the process-wide worker; close() releases it, and
  // the last release terminates the worker so the host process can exit.
  const neoWorkerLease = neoEnabled
    ? acquireSharedNeoWorkerRuntime({ logger: host.logger })
    : null;
  const neoWorkerRuntime = neoWorkerLease?.healingRuntime ?? null;
  // 7.12.30: Sentinel fuer das Embedding-Budget im Prompt-Recall.
  const NEO_EMBED_TIMEOUT = Symbol("plur1bus.neo.embedTimeout");
  if (neoEnabled && neoMode === "slot") {
    host.logger.warn("memory-lancedb-namespaced: neo mode=slot requested but this branch keeps memory-core as default slot owner; no memory capability registration call will be made.");
  }
  // Versteckte Kopplung sichtbar machen: Light/REM-Dreaming und
  // Episoden-Extraktion brauchen eine aktive Merging-Route. Ohne sie laufen
  // diese Features still als No-op, obwohl sie "aktiv" wirken.
  if (neoEnabled && !mergingLlmCfg) {
    reportDormantFeature(host.logger, {
      explicit: cfg.neo?.enabled === true,
      message: "memory-lancedb-namespaced: light/REM dreaming and episode extraction require merging.enabled and an available LLM route. They will no-op until that route is available.",
    });
  }
  const sessionWorkspaceKeys = new Map();
  // The one place the neo workspace key is derived: getNeoStore (which then
  // remembers the session) and peekNeoStore (which does not) must agree.
  const neoWorkspaceKeyOf = (ctx = {}, event = {}) => workspaceKeyFromContext(ctx, {
    event,
    defaultWorkspaceKey: neoCfg.corpusDefaultWorkspaceKey,
    rootDir: neoRoot,
    runtime: host.runtime ?? undefined,
    sessionWorkspaceKeys,
    workspaceAliases: neoWorkspaceAliases,
  });
  const rememberNeoWorkspace = (ctx = {}, event = {}) => {
    const workspaceKey = neoWorkspaceKeyOf(ctx, event);
    for (const sessionKey of neoSessionKeysFromContext(ctx, event)) {
      sessionWorkspaceKeys.set(sessionKey, workspaceKey);
    }
    if (sessionWorkspaceKeys.size > 1000) {
      for (const key of sessionWorkspaceKeys.keys()) {
        sessionWorkspaceKeys.delete(key);
        if (sessionWorkspaceKeys.size <= 800) break;
      }
    }
    return workspaceKey;
  };
  const getNeoStore = (ctx = {}, event = {}, purpose = "general") => {
    const workspaceKey = rememberNeoWorkspace(ctx, event);
    emitCommandRuntimeHook("onNeoStore", { purpose, workspaceKey });
    return createNeoStore(neoRoot, workspaceKey, { hookAgentId: ctx.agentId || event.agentId || "default" });
  };
  // The warm-only recall's neo store (E5 Task 9): the same workspace key as
  // getNeoStore, but the session map is only read (never updated), no
  // onNeoStore host hook runs and opening the store skips its stale
  // temp-file cleanup. Only the store's read methods may be called on it.
  const peekNeoStore = (ctx = {}, event = {}) => createNeoStore(neoRoot, neoWorkspaceKeyOf(ctx, event), { readOnly: true });
  // 7.12.45: Der Vergleich folgt dem Partitionsschluessel (ownerStorageKey):
  // agent-private kennt nur den Agenten, workspace nur die Workspace-
  // Identitaet, user Agent + Owner. Bis dahin verglich er workspaceIdentity
  // und ownerUserId fuer ALLE Scopes — Altzeilen (Juli 2026) mit gesetztem
  // workspaceKey in agent-private-Zeilen (main 7 von 9385, bernhardine 21
  // von 12034) liessen den Guard werfen, die ganze Seite fiel weg, der
  // naechtliche Decay blieb bei main/bernhardine seit Tagen bei 0.
  const sameOwnerPartition = (left, right) => {
    if (!left || !right || left.scope !== right.scope) return false;
    if (left.scope === "workspace") return left.workspaceIdentity === right.workspaceIdentity;
    if (left.scope === "user") return left.agentId === right.agentId && left.ownerUserId === right.ownerUserId;
    return left.agentId === right.agentId;
  };
  // A row may name its workspace by an alias, the partition never does.
  const rowPartition = (row, requestContext, fallback = {}) => {
    const { agentId, workspaceIdentity, ownerUserId } = resolveOwnershipBindings(row, requestContext.workspaceAliases);
    return {
      scope: row.scope || "agent-private",
      agentId: agentId || fallback.agentId || "",
      workspaceIdentity: workspaceIdentity || fallback.workspaceIdentity || "",
      ownerUserId: ownerUserId || fallback.ownerUserId || "",
    };
  };
  const ownerStorageKey = (partition) => partition.scope === "workspace"
    ? partition.workspaceIdentity
    : `acl-owner-v1:${partition.scope}:${partition.agentId}:${partition.key}`;
  const userReceipts = owner => createNeoStore(join(neoRoot, ".retrieval-receipts"), digest(owner));
  const createOwnerBoundNeoStore = (partition) => Object.freeze({
    ...createNeoStore(neoRoot, ownerStorageKey(partition)),
    aclBindings: partition,
  });
  const privateRetrievalStore = agentId => createOwnerBoundNeoStore(
    buildRemPartitions({ agentId }).find(partition => partition.scope === "agent-private"),
  );
  const createOwnerBoundTarget = (partition, store, kind, outputRoot) => Object.freeze({
    aclBindings: partition,
    kind,
    workspaceDir: outputRoot,
    writeFile: ({ path, content }) => {
      const targetPath = resolveInside(outputRoot, path);
      mkdirSync(dirname(targetPath), { recursive: true });
      return { written: true, path: publishReport(targetPath, content) };
    },
  });
  // 7.12.29: ACL-Ablehnungen tragen Code und Kontext. Aufrufer koennen sie
  // damit von Query-Fehlern unterscheiden (memory-compaction fiel bisher bei
  // einem ACL-Wurf auf eine Suche OHNE Where zurueck und scheiterte dann an
  // alten Fremd-Scope-Zeilen), und der Grund steht im Log — bis 7.12.28 war
  // aus "ACL denied for query" nicht ablesbar, welche Zeile gemeint war
  // (consolidate-daily[bernhardine], 10.09.2026 04:15).
  const aclDeniedError = (operation, row, reason, partition, kind = "denied") => {
    const id = row?.id ? String(row.id).slice(0, 64) : "";
    const scope = row?.scope || "agent-private";
    const error = new Error(`ACL ${kind === "denied" ? "denied" : "partition mismatch"} for ${operation}`);
    error.code = "PLUR1BUS_ACL_DENIED";
    error.aclReason = reason || kind;
    error.rowId = id;
    const rawWorkspace = row?.workspaceId || row?.workspaceKey || "";
    const workspaceLabel = rawWorkspace ? shortHash(rawWorkspace) : "";
    const owner = partition?.agentId
      ? partition.agentId
      : partition?.workspaceIdentity
        ? shortHash(partition.workspaceIdentity)
        : partition?.ownerUserId
          ? shortHash(partition.ownerUserId)
          : "?";
    getPluginLogger()?.warn?.(`memory-lancedb-namespaced: ACL ${kind} for ${operation}: id=${id || "?"} scope=${scope} agent=${row?.agentId || row?.storedBy || "?"} workspace=${workspaceLabel} reason=${reason || kind} partition=${partition?.scope || "?"}:${owner}`);
    return error;
  };
  const createOwnerBoundMemoryStore = (db, partition, requestContext) => {
    const assertRecord = (record, operation) => {
      const access = record ? checkAccess(requestContext, record) : { allowed: false, reason: "acl.no_memory" };
      if (!access.allowed) {
        throw aclDeniedError(operation, record, access.reason, partition);
      }
      if (!sameOwnerPartition(rowPartition(record, requestContext, partition), partition)) {
        throw aclDeniedError(operation, record, "acl.partition_mismatch", partition, "mismatch");
      }
      return record;
    };
    const withOwnershipDefaults = (entry) => ({
      ...entry,
      scope: partition.scope,
      agentId: partition.agentId,
      storedBy: entry?.storedBy || partition.agentId,
      workspaceId: partition.workspaceIdentity,
      workspaceKey: partition.workspaceIdentity,
      ownerUserId: partition.ownerUserId,
    });
    return Object.freeze({
      aclBindings: partition,
      async getById(id) {
        const record = await db.getById(id);
        return record ? assertRecord(record, "getById") : null;
      },
      async store(entry, options) {
        const bound = withOwnershipDefaults(entry);
        assertRecord(bound, "store");
        return db.store(bound, options);
      },
      async update(id, patch, options) {
        const record = await db.getById(id);
        assertRecord(record, "update");
        options?.signal?.throwIfAborted();
        return db.update(id, patch, options);
      },
      async delete(id) {
        const record = await db.getById(id);
        assertRecord(record, "delete");
        return db.delete(id);
      },
      async tombstone(id, values) {
        const record = await db.getById(id);
        assertRecord(record, "tombstone");
        return db.tombstone(id, values);
      },
    });
  };
  const createPartitionScopedDb = (db, partition, requestContext) => {
    const memoryStore = createOwnerBoundMemoryStore(db, partition, requestContext);
    const assertRows = (rows, operation) => {
      for (const row of rows || []) {
        const access = checkAccess(requestContext, row);
        if (!access.allowed) throw aclDeniedError(operation, row, access.reason, partition);
        if (!sameOwnerPartition(rowPartition(row, requestContext), partition)) throw aclDeniedError(operation, row, "acl.partition_mismatch", partition, "mismatch");
      }
    };
    const guardedBuilder = (builder) => new Proxy(builder, {
      get(target, property) {
        if (property === "toArray") {
          return async (...args) => {
            const rows = await target.toArray(...args);
            assertRows(rows, "query");
            return rows;
          };
        }
        const value = target[property];
        if (typeof value !== "function") return value;
        if (property === "execute") {
          return async function* (...args) {
            for await (const batch of value.apply(target, args)) {
              assertRows(batch.toArray(), "query");
              yield batch;
            }
          };
        }
        return (...args) => {
          const next = value.apply(target, args);
          return next && typeof next === "object" && typeof next.toArray === "function"
            ? guardedBuilder(next)
            : next;
        };
      },
    });
    const rawTable = db.table;
    const ACL_ROW_COLUMNS = ["id", "scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "ownerUserId", "status"];
    const readAclRows = async (where, extraColumns = []) => {
      let query = rawTable.query().where(where);
      try {
        const schema = typeof rawTable.schema === "function" ? await rawTable.schema() : null;
        const names = new Set((schema?.fields || []).map((f) => f.name));
        const columns = [...new Set([...ACL_ROW_COLUMNS, ...extraColumns])].filter((c) => names.has(c));
        if (columns.length > 0 && typeof query.select === "function") query = query.select(columns);
      } catch (_) { /* volle Zeilen lesen */ }
      return typeof query.limit === "function" ? query.limit(1_000_000).toArray() : query.toArray();
    };
    // Scoped batch writes bypass MemoryDB.update. Serialize their final
    // mutation with the collector's last inventory check on the same DB.
    const mutateTable = (operation, run, signal, removed) => {
      const commit = () => {
        db._assertWritable?.(operation);
        if (signal?.aborted) throw signal.reason ?? new Error("table update aborted");
        return run();
      };
      return db._inventoryWrite ? db._inventoryWrite(commit, removed) : commit();
    };
    const table = rawTable ? {
      schema: (...args) => rawTable.schema(...args),
      query: (...args) => guardedBuilder(rawTable.query(...args)),
      vectorSearch: (...args) => guardedBuilder(rawTable.vectorSearch(...args)),
      async add(entries) {
        db._assertWritable?.("add");
        assertRows(entries, "add");
        return mutateTable("add", () => rawTable.add(entries));
      },
      // 7.12.47: Der Guard braucht fuer die Pruefung nur die ACL-Spalten —
      // bisher las er jede betroffene Zeile komplett (Text + 3072-dim
      // Vektor); beim Batch-Decay ueber ~9000 Zeilen waeren das >100 MB.
      async update(options, { signal } = {}) {
        db._assertWritable?.("update");
        const rows = await readAclRows(options.where);
        assertRows(rows, "update");
        const status = options.values?.status;
        return mutateTable("update", () => rawTable.update(options), signal, status && status !== "active" ? rows.map(row => row.id) : undefined);
      },
      async delete(where) {
        db._assertWritable?.("delete");
        const rows = await readAclRows(where, ["text", ...MIRROR_SOURCE_FIELDS]);
        assertRows(rows, "delete");
        return mutateTable("delete", () => rawTable.delete(where), undefined, rows);
      },
    } : null;
    return {
      ...db,
      table, sensitivityStore, writeKey: db.writeKey?.bind(db),
      async getById(id) { return memoryStore.getById(id); },
      async store(entry, options) { return memoryStore.store(entry, options); },
      async update(id, patch, options) { return memoryStore.update(id, patch, options); },
      async delete(id) { return memoryStore.delete(id); },
      async tombstone(id, values) { return memoryStore.tombstone(id, values); },
      // Expiry is a global destructive operation on MemoryDB; the partition
      // compaction API owns scoped mutations, so never expose the raw purge.
      async purgeExpired() { return 0; },
    };
  };
  const neoRequester = (ctx = {}, event = {}) => ({
    requesterAgentId: [ctx?.agentId, event?.agentId].find(value => typeof value === "string" && value.trim()) || "",
    // ACL binding may not inherit routing defaults; an omitted trusted binding fails closed.
    // 7.21.2: The host's hooks carry no workspaceKey, so workspace_shared
    // records were invisible even to their own main agent. Without an
    // explicit key the requester's key comes from its workspace directory,
    // through configured paths/aliases only (workspaceKeyFromDirStrict).
    requesterWorkspaceKey: [ctx?.workspaceKey, event?.workspaceKey, ctx?.workspaceId, event?.workspaceId]
      .find(value => typeof value === "string" && value.trim())
      || workspaceKeyFromDirStrict([ctx?.workspaceDir, event?.workspaceDir].find(value => typeof value === "string" && value.trim()) || "", { workspaceAliases: neoWorkspaceAliases, rootDir: neoRoot })
      || "",
    requesterOwnerId: [ctx?.ownerId, event?.ownerId, ctx?.userId, event?.userId].find(value => typeof value === "string" && value.trim()) || "",
  });
  const snapshotNeoContent = (content) => {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
      .filter(block => block && typeof block === "object")
      .map(block => {
        if (block.type === "text" && typeof block.text === "string") {
          return { type: "text", text: block.text };
        }
        return {
          type: typeof block.type === "string" ? block.type : "unknown",
          name: typeof block.name === "string" ? block.name : undefined,
          fileName: typeof block.fileName === "string" ? block.fileName : undefined,
          filename: typeof block.filename === "string" ? block.filename : undefined,
          mediaType: typeof block.mediaType === "string" ? block.mediaType : undefined,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : undefined,
          mime_type: typeof block.mime_type === "string" ? block.mime_type : undefined,
        };
      });
  };
  const snapshotNeoString = (value) => typeof value === "string" ? value : "";
  // 7.20.10: Herkunft je Nachricht (nur kind/sourceRole) für die
  // Kennzeichnung inter_session/subagent im Neo-Capture.
  const snapshotNeoProvenance = (value) => (value && typeof value === "object"
    ? { kind: snapshotNeoString(value.kind), sourceRole: snapshotNeoString(value.sourceRole) }
    : undefined);
  const snapshotNeoMessages = (messages = [], addressing) => Array.isArray(messages)
    ? messages
        .filter(msg => msg && typeof msg === "object")
        .map(msg => ({
          role: msg.role,
          content: snapshotNeoContent(msg.content),
          tool_call_id: msg.tool_call_id,
          timestamp: msg.timestamp,
          addressedToAgent: addressing?.get(msg),
          provenance: snapshotNeoProvenance(msg.provenance || msg.inputProvenance),
        }))
    : [];
  const recallInjectionKeys = new Set();
  const markNeoRecallInjection = (event = {}, ctx = {}) => {
    const key = [
      event.runId || ctx.runId || event.turnId || "",
      event.agentSessionKey || ctx.agentSessionKey || event.sessionKey || ctx.sessionKey || event.sessionId || ctx.sessionId || "",
      ctx.agentId || event.agentId || "",
      String(event.prompt || "").slice(0, 120),
    ].filter(Boolean).join("|");
    if (!key) return "";
    if (recallInjectionKeys.has(key)) return null;
    recallInjectionKeys.add(key);
    if (recallInjectionKeys.size > 1000) {
      for (const oldKey of recallInjectionKeys) {
        recallInjectionKeys.delete(oldKey);
        if (recallInjectionKeys.size <= 800) break;
      }
    }
    return `plur1bus:${key}`;
  };

  // MemoryDB.search() resolves a row's missing halfLifeDays against the
  // configured recall.halfLifeDaysMap; every pool this engine opens carries it.
  const defaultIdentity = embeddingIdentity(activeEmbeddingFingerprint);
  const identityRoutes = (embeddingCfg.routes ?? []).map(route => {
    if (!route || typeof route !== "object") throw new TypeError("invalid embedding route");
    return { ...route, identity: embeddingIdentity(route.identity) };
  });
  // Up to 7.29.3 a route matched only the exact spelling of the host id. A route that matches since then
  // changes the identity of stores that already exist, and those are refused until they are re-embedded.
  identityRoutes.forEach(({ agentId }, index) => {
    const hostId = configAgentId(agentId);
    if (!agentId || hostId === agentId) return;
    const key = `${baseDbPath}\n${index}\n${hostId}`;
    if (respelledRouteWarnings.has(key)) return;
    respelledRouteWarnings.add(key);
    host.logger.warn?.(`embedding.routes[${index}] applies to agent ${hostId} only through its normalized name. A store of this agent created without the route is refused as EMBEDDING_IDENTITY_MISMATCH; re-embed it or remove the route.`);
  });
  const identityForStore = ({ basePath, agentId }) => {
    const match = identityRoutes.find(route =>
      (!route.agentId || isHostAgent(route.agentId, agentId)) &&
      (!route.namespace || basePath.split(/[\\/]/).at(-1) === route.namespace) &&
      (!route.scope || basePath.split(/[\\/]/).at(-1) === (route.scope === "workspace" ? "workspaces" : "users")));
    return match?.identity ?? defaultIdentity;
  };
  const tombstoneRoute = {
    generation: embeddingGenerationLayout.selection.generation || "",
    namespace: namespaceLayout.activeWriteNamespace || "",
  };
  const recoverWrites = (db, agentId) =>
    recoverForgetIntents(baseDbPath, agentId, db, () => host.workspaceDir(agentId), async (route, id) => {
      const parts = [route.generation, route.namespace].filter(Boolean);
      if (parts.some(part => !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(part))) return null;
      const root = resolveInside(route.generation ? baseDbPath : configuredNamespaceLayout.baseDir, ...(route.generation ? ["generations"] : []), ...parts);
      if (!existsSync(root)) return null;
      if (resolve(db.dbPath || "") === resolveInside(root, safeAgentId(agentId))) return db.getById(id);
      // Read the original generation's own identity, without recursively
      // recovering writes or imposing the active generation's dimensions.
      const old = new EngineAgentDbPool(root, vectorDim, host.logger, {
        readOnly: true, identityForStore: null, recoverWrites: null,
      });
      try {
        return await old.withDb(agentId, async reader => await reader.init() ? reader.getById(id) : null);
      } finally {
        await old.shutdown();
      }
    });
  const EngineAgentDbPool = AgentDbPool.withOptions({ halfLifeOverrides, identityForStore, registryRoot: baseDbPath,
    recoverWrites, sensitivityStore,
    writeGate: memoryMaintenanceGate.assertWritable,
    // Only the active private tables are compacted here; other namespaces and shared pools lie below other roots.
    onTableWrite: (dbPath) => {
      if (comparableDirectoryPath(dirname(dbPath)) === comparableDirectoryPath(embeddingGenerationLayout.activeRoot)) noteTableWrite(basename(dbPath));
    } });
  const pool = new MultiNamespacePool(namespaceLayout, vectorDim, EngineAgentDbPool, host.logger);
  const sharedMemoryPool = new SharedMemoryPool(
    embeddingGenerationLayout.sharedBaseDir,
    vectorDim,
    EngineAgentDbPool,
    host.logger,
    testOptions.sharedMemoryMode ? { mode: testOptions.sharedMemoryMode } : {},
  );
  // The control surface gets its own bounded, read-only view. It must never
  // reuse a write pool: a status request is not allowed to create a Lance
  // table, directory, or card as a side effect.
  const controlHealthWorkspaceIdentityByKey = new Map();
  const controlHealthUserLabelByKey = new Map();
  let controlHealthPrimaryAgentIds = [];
  const controlHealthNamespaceRoots = namespaceLayout.mode === "named"
    ? namespaceLayout.recallReadNamespaces.map((id) => ({
        id,
        path: resolve(namespaceLayout.baseDir, id),
        dimensions: vectorDim,
      }))
    : [{ id: "legacy-flat", path: namespaceLayout.baseDbPath, dimensions: vectorDim }];
  const controlHealthScan = createControlPlaneHealthScan({
    namespaceRoots: controlHealthNamespaceRoots,
    sharedRoots: {
      workspace: {
        path: resolve(embeddingGenerationLayout.sharedBaseDir, ".plur1bus-shared", "workspaces"),
        dimensions: vectorDim,
      },
      user: {
        path: resolve(embeddingGenerationLayout.sharedBaseDir, ".plur1bus-shared", "users"),
        dimensions: vectorDim,
      },
    },
    listPartitions: ({ basePath }) => listControlHealthPartitions(basePath),
    inspectRows: createControlHealthRowInspector(vectorDim, host.logger),
    measureStorage: () => measureControlHealthStorage(baseDbPath),
    workspaceIdentityForKey: (key) => controlHealthWorkspaceIdentityByKey.get(key) ?? null,
    userIdentityForKey: (key) => controlHealthUserLabelByKey.get(key) ?? null,
    primaryAgentIds: () => controlHealthPrimaryAgentIds,
    maxPartitions: CONTROL_HEALTH_MAX_PARTITIONS,
  });
  // The workspace identities are refreshed inside the scan, not by the page
  // request: the warm-up at gateway start and the background refresh never
  // go through a request, and without this they would count shared
  // workspace cards under raw pool keys.
  // Pool keys are hashes; the page needs names. Durable policy records name
  // their workspace identity, the alias snapshot names every aliased
  // workspace (`main`) and its pre-alias directory identity (`main.dir`).
  // A bare `workspace:v1:<id>` identity is shown as `<id>`.
  const shortWorkspaceLabel = (identity) => (
    typeof identity === "string" && identity.startsWith("workspace:v1:") && identity.length > "workspace:v1:".length
      ? identity.slice("workspace:v1:".length)
      : identity
  );
  const syncControlHealthWorkspaceIdentities = () => {
    controlHealthWorkspaceIdentityByKey.clear();
    for (const record of workspacePolicyStore.list()) {
      controlHealthWorkspaceIdentityByKey.set(
        workspacePoolKey(record.workspaceIdentity),
        shortWorkspaceLabel(record.workspaceIdentity),
      );
    }
    for (const entry of describeWorkspacePoolLabels(memoryWorkspaceAliases)) {
      if (!controlHealthWorkspaceIdentityByKey.has(entry.poolKey)) {
        controlHealthWorkspaceIdentityByKey.set(entry.poolKey, entry.label);
      }
    }
    // User pools are named after the agent, channel and account whose
    // allowed direct-message user owns them; the user id stays off the page.
    controlHealthUserLabelByKey.clear();
    let liveHostConfig = hostMemoryConfig;
    try {
      const current = host.runtime?.config?.current;
      if (typeof current === "function") liveHostConfig = current() || hostMemoryConfig;
    } catch {
      liveHostConfig = hostMemoryConfig;
    }
    for (const entry of describeUserPoolLabels(liveHostConfig)) {
      controlHealthUserLabelByKey.set(entry.poolKey, entry.label);
    }
    controlHealthPrimaryAgentIds = describePrimaryAgentIds(liveHostConfig);
  };
  const controlHealth = createControlPlaneHealthInspector({
    scan: async () => {
      try {
        syncControlHealthWorkspaceIdentities();
      } catch (error) {
        host.logger.warn(`memory-lancedb-namespaced: control health workspace identities unavailable: ${describeError(error)}`);
      }
      return controlHealthScan();
    },
    ttlMs: CONTROL_HEALTH_CACHE_TTL_MS,
    staleWhileRevalidate: true,
    refreshIntervalMs: CONTROL_HEALTH_REFRESH_INTERVAL_MS,
    failedRetryMs: CONTROL_HEALTH_FAILED_RETRY_MS,
    onRefresh: ({ status, failed, durationMs }) => {
      const line = `memory-lancedb-namespaced: control health snapshot ${failed ? "failed" : "refreshed"} in ${Math.round(durationMs / 100) / 10}s (${status})`;
      if (failed) host.logger.warn(line);
      else host.logger.info(line);
    },
  });
  const legacyMigrationShutdown = new AbortController();
  if (commandRuntimeHooks) {
    const withDb = pool.withDb.bind(pool);
    pool.withDb = async (agentId, operation, ...args) => withDb(agentId, async (db, ...operationArgs) => {
      emitCommandRuntimeHook("onPoolAcquire", { agentId });
      const init = db.init?.bind(db);
      if (init) {
        db.init = async (...initArgs) => {
          emitCommandRuntimeHook("onDbInit", { agentId });
          return init(...initArgs);
        };
      }
      try {
        return await operation(db, ...operationArgs);
      } finally {
        if (init) db.init = init;
      }
    }, ...args);
  }
  // 7.19.0: one process-wide pool shared by recall and the independent Jev
  // mood owner (lib/jevEmotionRuntime.js). The host registers the runtime's
  // hooks (OpenClaw: adapter/openclaw/plugin.js, `jevEmotionRuntime.hooks`).
  const jevRuntimeConfig = { ...cfg, baseDbPath };
  const emotionalPool = createSharedJevEmotionalPool(jevRuntimeConfig);
  const jevEmotionRuntime = createJevEmotionRuntime({
    config: jevRuntimeConfig,
    emotionalPool,
    logger: host.logger,
    experienceGate,
    isEligible: async (event, ctx) => {
      if (!automaticWorkspacePolicyDecision(event, ctx).allowed) return false;
      const sessionKey = ctx?.sessionKey;
      if (typeof sessionKey !== "string" || !sessionKey.trim()) return false;
      return !(await classifyHostIncognitoSession(sessionKey));
    },
  });
  // One embedder for the whole engine: a test-only testOptions.internals
  // embedder replaces the provider here, at its construction site, so every
  // consumer built below (the DB adapter, the store helper, the command
  // runner, the scoped IPC server, the resource closer) and the registration
  // views use the same object. No real provider is constructed then.
  const embeddingCacheOptions = config => ({
    embeddingCacheEnabled: cfg.runtime?.embeddingCacheEnabled ?? config.embeddingCacheEnabled,
    cacheMaxEntries: cfg.runtime?.embeddingCacheMaxEntries ?? config.cacheMaxEntries,
    cacheTtlMs: cfg.runtime?.embeddingCacheTtlMs ?? config.cacheTtlMs,
    embeddingCachePersist: cfg.runtime?.embeddingCachePersist ?? config.embeddingCachePersist,
    embeddingCachePersistDebug: cfg.runtime?.embeddingCachePersistDebug ?? config.embeddingCachePersistDebug,
    embeddingCacheCoalesce: cfg.runtime?.embeddingCacheCoalesce ?? config.embeddingCacheCoalesce,
    embeddingCacheMetrics: cfg.runtime?.embeddingCacheMetrics ?? config.embeddingCacheMetrics,
    embeddingCacheScope: cfg.runtime?.embeddingCacheScope ?? config.embeddingCacheScope,
    embeddingCacheMaxBytes: cfg.runtime?.embeddingCacheMaxBytes ?? config.embeddingCacheMaxBytes,
    cacheBasePath: baseDbPath,
  });
  const defaultEmbeddings = testOptions.internals?.embeddings ?? (normalizedEmbeddingCfg.provider === "local-inference"
    // 7.27.0: the shared inference instance; the endpoint is resolved per call, never at construction.
    ? new LocalInferenceEmbeddingProvider({
        profile: normalizedEmbeddingCfg.instance.profile,
        requestTimeoutMs: normalizedEmbeddingCfg.requestTimeoutMs,
        ...embeddingCacheOptions(normalizedEmbeddingCfg),
        logger: host.logger,
      })
    : normalizedEmbeddingCfg.provider === "local-transformers"
    ? (requiresActiveSharedModelOwner
        ? new ReloadSafeIpcScopedEmbeddingProvider({
            stateRoot: baseDbPath,
            model: normalizedEmbeddingCfg.local.model,
            dimensions: dimensions || vectorDim,
            fingerprintId: activeEmbeddingFingerprintId,
          })
        : new LocalTransformersEmbeddingProvider({
        ...normalizedEmbeddingCfg.local,
        cacheDir: localModelCacheDir,
        acceptNonCommercialLicense: nonCommercialModelAccepted,
        dimensions: dimensions || vectorDim,
        ...embeddingCacheOptions(normalizedEmbeddingCfg),
        logger: host.logger,
        localModelGeneration,
        sharedModelPool: sharesActiveLocalModel,
        sharedModelOwner: coordinatesLocalModelGeneration,
        sharedModelRequireOwner: requiresActiveSharedModelOwner,
        sharedModelActivationManaged: coordinatesLocalModelGeneration,
      }))
    : new OpenAIEmbeddingProvider({
        ...normalizedEmbeddingCfg,
        ...(embeddingCfg.encodingFormat ? { encodingFormat: embeddingCfg.encodingFormat } : {}),
        apiKey: normalizedEmbeddingCfg.apiKey,
        apiKeyEnv: normalizedEmbeddingCfg.apiKeyEnv,
        credentialResolver,
        fallback: embeddingCfg.fallback,
        dimensions: dimensions || vectorDim,
        ...embeddingCacheOptions(normalizedEmbeddingCfg),
        logger: host.logger,
      }));
  const identityProviders = new Map([[identityId(defaultIdentity), defaultEmbeddings]]);
  for (const route of identityRoutes) {
    const id = identityId(route.identity);
    if (identityProviders.has(id)) continue;
    const injected = testOptions.internals?.identityProviders?.get(id);
    if (injected) { identityProviders.set(id, injected); continue; }
    if (!route.provider) continue; // Missing provider becomes a typed recall/share degradation.
    const config = normalizeEmbeddingConfig(route.provider, { mode: "existing", acceptNonCommercialLicense: nonCommercialModelAccepted });
    if (identityId(embeddingIdentity(embeddingFingerprintFromNormalizedConfig(config))) !== id) throw new Error("route provider does not match declared identity");
    identityProviders.set(id, config.provider === "local-transformers"
      ? new LocalTransformersEmbeddingProvider({ ...config.local, ...embeddingCacheOptions(config), dimensions: route.identity.dimension, cacheDir: resolveLocalModelCacheDir(route.provider), acceptNonCommercialLicense: nonCommercialModelAccepted, logger: host.logger })
      : new OpenAIEmbeddingProvider({ ...config, ...embeddingCacheOptions(config), credentialResolver, logger: host.logger }));
  }
  const embeddings = identityRoutes.length ? new Proxy(defaultEmbeddings, {
    get(target, key) {
      if (key === "identity") return defaultIdentity;
      if (key === "identityProviders") return identityProviders;
      if (key === "shutdown") return async () => { await Promise.all([...new Set(identityProviders.values())].map(provider => provider.shutdown?.())); };
      const value = Reflect.get(target, key);
      if (["embed", "embedQuery", "embedPassage", "embedBatch"].includes(key) && typeof value === "function") return (text, ...rest) => {
        // embedBatch is called as (texts, retries, options) or (texts, options); the
        // options object (agentId, signal, persist) is the last plain-object argument.
        // The other methods take (text, options). Arguments reach the provider as given.
        const last = rest[rest.length - 1];
        const options = last && typeof last === "object" && !Array.isArray(last) ? last : {};
        const identity = identityForStore({ basePath: namespaceLayout.mode === "named" ? `${namespaceLayout.baseDir}/${namespaceLayout.activeWriteNamespace}` : namespaceLayout.baseDbPath, agentId: options.agentId });
        const provider = identityProviders.get(identityId(identity));
        if (!provider) throw Object.assign(new Error("no embedder for store identity"), { code: "EMBEDDER_UNAVAILABLE" });
        if (typeof provider[key] === "function") return provider[key](text, ...rest);
        return provider.embed(text, options);
      };
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) : defaultEmbeddings;
  Object.defineProperties(defaultEmbeddings, { identity: { value: defaultIdentity, configurable: true }, identityProviders: { value: identityProviders, configurable: true }, rrfK: { value: embeddingCfg.rrfK ?? 60, configurable: true } });
  sharedMemoryPool.identityForScope = (scope, ctx) => identityForStore({ basePath: `${embeddingGenerationLayout.sharedBaseDir}/${scope === "workspace" ? "workspaces" : "users"}`, agentId: ctx.agentId });
  const scopedEmbeddingServer = coordinatesLocalModelGeneration
    && normalizedEmbeddingCfg.provider === "local-transformers"
    ? createScopedEmbeddingIpcServer({
        stateRoot: baseDbPath,
        embeddings: defaultEmbeddings,
        fingerprintId: activeEmbeddingFingerprintId,
        logger: host.logger,
      })
    : null;
  // EmbeddingService.serve() (E3 Task 4): the engine as the in-process IPC
  // owner on an explicit address. Built here so the resource closer below can
  // stop it; its callbacks read late-bound state (internals, closing) and
  // only run after createEngine returned.
  const embeddingServing = createEmbeddingServing({
    stateRoot: baseDbPath,
    getEmbeddings: () => defaultEmbeddings,
    fingerprintId: activeEmbeddingFingerprintId,
    defaultAddress: () => host.platform.ipcAddress(resolveScopedEmbeddingIpcPaths(baseDbPath).directory),
    hostOwned: scopedEmbeddingServer !== null,
    isClient: () => defaultEmbeddings instanceof ReloadSafeIpcScopedEmbeddingProvider,
    isClosed: () => closing !== null,
    isUnsafeLink: host.platform.isUnsafeLink,
    logger: host.logger,
  });
  if (commandRuntimeHooks) {
    for (const method of ["embed", "embedQuery", "embedPassage", "embedBatch"]) {
      if (typeof embeddings[method] !== "function") continue;
      const original = embeddings[method].bind(embeddings);
      embeddings[method] = async (...args) => {
        emitCommandRuntimeHook("onEmbed", { method });
        return original(...args);
      };
    }
  }

  // This adapter also owns plugin-lifecycle resources, so it must exist even
  // on hosts without the optional chat-command registration capability.
  const memoryDbAdapter = createDbAdapter({
    basePath: embeddingGenerationLayout.activeRoot,
    timeZone: cfg.timezone,
    registryRoot: baseDbPath, recoverWrites, tombstoneRoute, sensitivityStore,
    writeGate: memoryMaintenanceGate.assertWritable,
    onReviewChange: runtimeScheduler.invalidateRecallCache,
    onTableWrite: (agentId) => noteTableWrite(agentId),
    // 7.25.3: advisory cross-process optimize lock; runtime.lancedbCompaction.crossProcessLock: false switches it off.
    ...(cfg.runtime?.lancedbCompaction?.crossProcessLock === false ? { optimizeFileLock: false } : {}),
    getEmbedding: async (text) => {
      try {
        return await embeddings.embed(text);
      } catch (error) {
        safeDebug(host.logger, "memory-adapter.embedding-fallback", error);
        return null;
      }
    },
    embedder: {
      embed: async (text) => embeddings.embed(text),
    },
    logger: host.logger,
  });

  // Bounded LanceDB fragment compaction between consolidate-daily runs
  // (E5 Task 6). The table handles report every write through noteTableWrite; the
  // compactor optimizes an agent's table once it reaches the fragment
  // threshold. On by default for every host; runtime.lancedbCompaction
  // .enabled: false is the only off switch. The optimize closure reads the
  // adapter method at call time, so a test can wrap it.
  const fragmentCompactor = createFragmentCompactor({
    config: cfg.runtime?.lancedbCompaction,
    fragmentCount: (agentId) => memoryDbAdapter.fragmentCount(agentId),
    optimize: (agentId, opts) => memoryDbAdapter.optimizeTable(agentId, opts),
    keepVersionsHours: resolveLancedbOptimizePlan(cfg.dailyConsolidation?.lancedbOptimize).keepVersionsHours,
    listAgents: () => listAgentIds(embeddingGenerationLayout.activeRoot, host.logger, []) ?? [],
    logger: host.logger,
  });
  // Read through internals, so a testOptions.internals.fragmentCompactor
  // override also receives these writes.
  const noteTableWrite = (agentId) => internals.fragmentCompactor?.noteWrite?.(agentId);

  // Typed MemoryOps (contract 1.5.0, E1). One context instance is shared by
  // every MemoryOps member; it is also exposed on internals as memoryOpsContext.
  // isClosed reads the engine's `closing` flag (set by closeEngine below) so a
  // MemoryOp that started before close() still refuses before it mutates.
  const memoryOpsContext = createMemoryOpsContext({
    host,
    logger: host.logger,
    getWorkspaceAliases: () => internals.memoryWorkspaceAliases ?? memoryWorkspaceAliases,
    isClosed: () => closing != null,
  });
  const memoryImport = createMemoryImport({
    opsContext: memoryOpsContext,
    pool,
    embeddings,
    baseDbPath,
    logger: host.logger,
    clock: () => (typeof host.clock === "function" ? host.clock() : Date.now()),
    halfLifeOverrides,
    flashbulbEncodingEnabled,
    summaryMaxWords,
  });
  const memoryRebind = createMemoryRebind({
    opsContext: memoryOpsContext,
    pool,
    baseDbPath,
    logger: host.logger,
    clock: () => (typeof host.clock === "function" ? host.clock() : Date.now()),
  });
  // 1.15.0: what unimport pulls along with the cards it undoes — their graph
  // edges (canonical neo journal, one locked rewrite) and their Obsidian
  // mirror notes (moved into the archive, never deleted outright; only in
  // vaults of this agent that allow vault_write). Best-effort: a failure is
  // counted and logged, never undoes the unimport.
  const unimportDerivedCleanup = ({ agentId, memoryCtx, workspaceDir, archiveDir, ids, sourceSummaries }) => {
    const out = { graphEdgesRemoved: 0, mirrorsArchived: 0, cleanupErrors: 0 };
    if (!Array.isArray(ids) || ids.length === 0) return out;
    try {
      const neoStore = getNeoStore({ agentId, workspaceDir }, {}, "unimport");
      if (typeof neoStore?.removeGraphEdgesTouching === "function") {
        out.graphEdgesRemoved = Number(neoStore.removeGraphEdgesTouching(ids, memoryCtx)?.removed) || 0;
      }
    } catch (err) {
      out.cleanupErrors += 1;
      host.logger?.warn?.(`memory-ops.unimport: graph edge cleanup failed for agent '${agentId}': ${err?.code || err?.name || "error"}`);
    }
    for (const workspace of configuredObsidianWorkspaces) {
      if (workspace?.agentId !== agentId) continue;
      try {
        const vaultCfg = {
          ...obsidianBridgeCfg,
          vaultPath: workspace.path,
          reviewRoot: obsidianBridgeCfg.reviewRoot || "plur1bus",
          agentId: workspace.agentId,
          workspaceKey: workspace.workspaceId,
        };
        const moved = archiveMemoryNotes(vaultCfg, ids, {
          archiveDir, sourceSummaries,
          mutationPolicy: obsidianServiceMutationPolicy(workspace),
          logger: host.logger,
        });
        out.mirrorsArchived += moved.archived;
        out.cleanupErrors += moved.errors;
      } catch (err) {
        out.cleanupErrors += 1;
        host.logger?.warn?.(`memory-ops.unimport: mirror cleanup failed for agent '${agentId}': ${err?.code || err?.name || "error"}`);
      }
    }
    return out;
  };
  // 1.16.0: one link ledger shared by link, unimport (unlink by run) and show/list.
  const memoryLinkLedger = createLinkLedger({ baseDbPath, logger: host.logger });
  const memoryLink = createMemoryLink({
    opsContext: memoryOpsContext,
    pool,
    sharedMemoryPool,
    baseDbPath,
    logger: host.logger,
    clock: () => (typeof host.clock === "function" ? host.clock() : Date.now()),
    importLedger: memoryImport.ledger,
    linkLedger: memoryLinkLedger,
  });
  const memoryUnimport = createMemoryUnimport({
    opsContext: memoryOpsContext,
    pool,
    sharedMemoryPool,
    baseDbPath,
    jobsRoot: join(baseDbPath, "_jobs"),
    logger: host.logger,
    clock: () => (typeof host.clock === "function" ? host.clock() : Date.now()),
    importLedger: memoryImport.ledger,
    derivedCleanup: unimportDerivedCleanup,
    linkLedger: memoryLinkLedger,
  });
  const memoryRead = createMemoryRead({
    opsContext: memoryOpsContext,
    pool,
    sharedMemoryPool,
    embeddings,
    memoryDbAdapter,
    baseDbPath,
    logger: host.logger,
    importLedger: memoryImport.ledger,
    linkLedger: memoryLinkLedger,
  });
  const memoryWrite = createMemoryWrite({
    privateRetrievalStore,
    localCorrectionTarget(db, memoryCtx, scope, store) {
      const partition = buildRemPartitions(memoryCtx).find(p => p.scope === scope);
      if (!partition) throw new Error("Missing correction partition");
      return {
        db: createPartitionScopedDb(db, partition, memoryCtx),
        workspaceKey: localFeedbackKey(store, partition),
      };
    },
    opsContext: memoryOpsContext,
    memoryDbAdapter,
    baseDbPath,
    pool,
    sharedMemoryPool,
    embeddings,
    // E1 Task 8: correct writes through safeUpdate with the Neo store, as /correct always did.
    getNeoStore,
    logger: host.logger,
    // 7.27.0: media hard delete behind `/forget`; `mediaSpaceHandle` is null (and nothing is imported) unless `mediaSpace.enabled` is true.
    getMediaLifecycle: () => mediaSpaceHandle?.lifecycle() ?? null,
    mediaSnapshots: () => (host.stateDir ? { stateDir: host.stateDir } : null),
  });

  // Change proposals (E2 Task 5, D31): a reader of a shared copy who is not
  // its sharer files a proposal here instead of correcting it directly; the
  // sharer accepts/rejects it later (Task 6). The store is one JSON file per
  // proposal, keyed off baseDbPath (engine/memory-ops/proposal-store.js).
  const proposalStore = createProposalStore({ baseDbPath, logger: host.logger });
  const memoryProposals = createMemoryProposals({
    opsContext: memoryOpsContext,
    sharedOps: memoryWrite.shared,
    store: proposalStore,
    memoryDbAdapter,
    host,
    logger: host.logger,
    sharedMemoryPool,
  });

  // 7.12.48: Das Skill-Ledger liegt je ACL-Partition unter dem Neo-Store.
  // Chat-Befehle und Nudge lasen bis 7.12.47 den Agenten-Workspace, wo nie
  // ein Ledger lag — kein Vorschlag wurde je angezeigt. Diese Helfer leiten
  // die Verzeichnisse genauso ab wie der Miner selbst.
  const skillLedgerDirsFor = (memoryCtx) => {
    const dirs = [];
    for (const partition of buildRemPartitions(memoryCtx)) {
      try { dirs.push(createOwnerBoundNeoStore(partition).paths.workspaceDir); } catch { /* Partition nicht baubar */ }
      // The miner files workspace proposals in the agent's workspace itself.
      if (partition.scope === "workspace" && memoryCtx.workspaceDir) dirs.push(memoryCtx.workspaceDir);
    }
    return [...new Set(dirs)];
  };
  // Request context for surfaces without a turn (dashboard, Workshop sync). They are synchronous, as is
  // the host's resolver; without a usable workspace only the agent-private partition is left.
  const skillContextForAgent = (agentId) => {
    const options = { workspaceAliases: memoryWorkspaceAliases };
    try {
      const workspaceDir = host.runtime?.agent?.resolveAgentWorkspaceDir?.(host.config(), agentId);
      if (typeof workspaceDir === "string" && workspaceDir) return resolveMemoryRequestContext({ agentId, workspaceDir }, options);
    } catch (error) {
      host.logger.warn(`memory-lancedb-namespaced: skill ledger workspace[${agentId}] unresolved (${describeError(error)})`);
    }
    return resolveMemoryRequestContext({ agentId }, options);
  };
  const skillLedgerDirForAgent = (agentId) => {
    try {
      return skillLedgerDirsFor(resolveMemoryRequestContext({ agentId }, { workspaceAliases: memoryWorkspaceAliases }))[0] || null;
    } catch {
      return null;
    }
  };
  // Gemeinsame Aktivierungs-Abhaengigkeiten fuer Miner-Auto-Apply,
  // Dashboard und Chat: inspect → hash-gebundenes apply → Evidenz-Promotion.
  const skillActivationDeps = (agentId, { actor, actorTier, reason, memoryCtx, lang, tone } = {}) => ({
    agentId,
    lang,
    tone,
    logger: host.logger,
    skillWorkshop: openClawSkillWorkshop,
    hostSyncEnabled: skillMinerHostSyncEnabled,
    // 7.12.52: Mit welcher Stufe die Belege gehoben werden. Die
    // Workshop-Stufe darf nur nach corroborated; die Aktivierung überspringt
    // dann alles andere, statt an einem illegalen Übergang zu scheitern.
    evidenceActorTier: actorTier,
    // 7.12.51: Wo der Host einen angewandten Skill ablegt. Nur benutzt, wenn
    // der Workshop den Vorschlag schon angewandt hat und keinen Zielpfad
    // mitliefert.
    workshopSkillPath: (skillName) => join(
      host.stateDir,
      "agents",
      agentId,
      "agent",
      "workshop-skills",
      skillName,
      "SKILL.md",
    ),
    memoryCtx,
    ...createSkillEvidenceAccess({
      pool, sharedMemoryPool, logger: host.logger, agentId, memoryCtx, actor, actorTier,
      workspaceDir: memoryCtx?.workspaceDir || baseDbPath, reason,
    }),
  });
  const dashboardSkillAction = async (agentId, proposalId, run) => {
    let memoryCtx;
    try {
      memoryCtx = skillContextForAgent(agentId);
    } catch {
      return { ok: false, reason: "not_found" };
    }
    const found = readProposalLedgers(skillLedgerDirsFor(memoryCtx), { agentId, logger: host.logger })
      .find((entry) => entry.id === proposalId);
    if (!found) return { ok: false, reason: "not_found" };
    const { ledgerDir, ...proposal } = found;
    return run({ ledgerDir, memoryCtx, proposal });
  };
  const skillAgentEntries = () => {
    const hostConfig = host.runtime?.config?.current?.() || host.config();
    return configuredAgentIds(hostConfig).map((agentId) => [agentId, findHostAgent(hostConfig, agentId)]);
  };
  // Optional Skill Workshop sync (skillMiner.hostSync.enabled, default off). Without the option this
  // handle is inert and the sync module is never imported; with it, the module loads on first use.
  const skillWorkshopSync = (() => {
    if (!skillMinerHostSyncEnabled) {
      return { enabled: false, load: async () => null, read: () => null, reconcile: () => null, refreshAll: async () => [] };
    }
    let instance = null;
    let loading = null;
    const load = () => {
      loading ??= import("../lib/setup/skill-workshop-sync.js").then((module) => {
        instance = module.createSkillWorkshopSync({
          client: openClawSkillWorkshop,
          resolveLedgerDir: skillLedgerDirForAgent,
          readLedger: (_dir, agentId) => readProposalLedgers(skillLedgerDirsFor(skillContextForAgent(agentId)), { agentId }),
          listAgents: () => skillAgentEntries().map(([agentId]) => agentId).filter((agentId) => skillLedgerDirForAgent(agentId)),
          enabled: true,
          minRefreshMs: skillMinerHostSyncMinRefreshMs,
          logger: host.logger,
        });
        return instance;
      }).catch((error) => {
        loading = null;
        host.logger.warn(`memory-lancedb-namespaced: skill workshop sync unavailable (${describeError(error)})`);
        return null;
      });
      return loading;
    };
    return {
      enabled: true,
      load,
      read: (agentId) => instance?.read(agentId) ?? null,
      reconcile: (agentId, proposals) => instance?.reconcile(agentId, proposals) ?? null,
      refreshAll: async (options) => (await load())?.refreshAll(options) ?? [],
    };
  })();
  const collectSkillWorkshopDashboard = () => {
    const agents = [];
    for (const [agentId, entry] of skillAgentEntries()) {
      if (!skillLedgerDirForAgent(agentId)) continue;
      const hostView = skillWorkshopSync.read(agentId);
      agents.push({ agentId, workspace: entry?.workspace, ledgerDirs: skillLedgerDirsFor(skillContextForAgent(agentId)), ...(hostView ? { host: hostView } : {}) });
    }
    const collected = collectSkillWorkshopProposals({
      agents,
      ...(skillWorkshopSync.enabled ? { reconcile: (agentId, proposals) => skillWorkshopSync.reconcile(agentId, proposals) } : {}),
    });
    // 7.27.0 (S-5): the displayed mode is what the host reports through the sync (observed), else what the config says
    // (no entry means auto, as in the host); never the fail-closed auto-apply fallback.
    const configState = hostSkillWorkshopState();
    const observedModes = agents
      .map((entry) => entry.host)
      .filter((view) => view && ["auto", "off", "propose"].includes(view.hostMode))
      .sort((left, right) => (Number(right.lastOkAt) || 0) - (Number(left.lastOkAt) || 0));
    const observedMode = observedModes[0]?.hostMode || "";
    const diverges = Boolean(observedMode) && configState.mode !== "unknown" && observedMode !== configState.mode;
    const displayedMode = observedMode || configState.mode;
    const notice = skillCuratorNotice({
      mode: displayedMode,
      source: diverges ? "config" : configState.source,
      minerEnabled: skillMinerEnabled,
      hostSync: skillMinerHostSyncEnabled,
      blocked: workshopPluginBlocked(hostConfigHandle()),
      dismissed: Boolean(readSkillDefaultDismissal(baseDbPath)),
    });
    return {
      ...collected,
      available: Boolean(openClawSkillWorkshop),
      mode: skillMinerAutoApplyMode,
      hostMode: displayedMode,
      hostModeSource: configState.source,
      ...(diverges ? { hostModeConfig: configState.mode, hostModeObserved: observedMode } : {}),
      ...(configState.legacyIgnored ? { legacyIgnored: configState.legacyIgnored } : {}),
      autoApply: skillMinerAutoApplyEffective(),
      skillDefault: { notice: notice?.code ?? null, offer: notice?.offer === true, dismissed: Boolean(readSkillDefaultDismissal(baseDbPath)) },
      ...(skillWorkshopSync.enabled ? { hostSync: { enabled: true } } : {}),
    };
  };

  // 7.27.0 (S-5): the one writer of the skill default (mode propose + skill sync). Built once, so the single-flight guard
  // holds across dashboard and chat. Without mutateConfigFile there is no write path and nothing to offer.
  const skillDefaultMutator = typeof host.runtime?.config?.mutateConfigFile === "function"
    ? createSkillDefaultMutator({
        mutateConfigFile: (params) => host.runtime.config.mutateConfigFile(params),
        validate: resolveEffectiveConfig,
        audit: (entry) => {
          if (!appendDestructiveOpLog(baseDbPath, entry)) host.logger.warn("memory-lancedb-namespaced: skill default audit entry could not be written");
        },
        logger: host.logger,
      })
    : null;

  // 7.27.0: per-host data-egress acknowledgement for re-embedding targets with their own address (admin action only).
  const reembeddingEgress = createEgressAckStore({
    stateRoot: baseDbPath,
    appendAudit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
    logger: host.logger,
  });
  const reembeddingEgressGate = createEgressGate(reembeddingEgress);
  const createTargetEmbeddingProvider = async ({ fingerprint, secretRef } = {}) => {
    if (!fingerprint || typeof fingerprint !== "object") {
      throw new Error("reembedding target fingerprint is required");
    }
    // Last line of defence: every provider a re-embedding target creates (plan probe, copy, validation, switch probe,
    // estimate probe) passes here. The up-front checks in the coordinator, the driver and the estimate fail earlier.
    reembeddingEgressGate.assert(fingerprint, "the provider call");
    // An own address gets only the key the operator named for it: a plan written by hand without a secretRef would fall
    // back to the default OpenAI key, and a key that belongs to another address is never sent here (same rule as targets.js).
    if (fingerprint.provider === "openai-compatible" && typeof fingerprint.endpoint === "string" && fingerprint.endpoint) {
      if (!secretRef) {
        throw new Error("reembedding target with an own address needs its own secretRef (apiKeyEnv); the default OpenAI key is never sent to another host");
      }
      if (secretRef.source === "env" && FORBIDDEN_KEY_ENVS.some((name) => name.toUpperCase() === String(secretRef.id).toUpperCase())) {
        throw new Error(`reembedding target key ${secretRef.id} belongs to another address and is never sent to an own endpoint`);
      }
    }
    // Test-only, like testOptions.internals.embeddings: a stub target provider, so a migration runs without a model load.
    const injectedTargetProvider = testOptions.internals?.reembeddingTargetProvider;
    if (typeof injectedTargetProvider === "function") return injectedTargetProvider({ fingerprint, secretRef });
    if (fingerprint.provider === "local-inference") {
      // 7.27.0: the profile is found by its logical fingerprint: the live instance's profiles first (a profile added since the
      // start is only there), then the configuration's. A target never reaches an endpoint of another vector space.
      const wanted = embeddingFingerprintId(fingerprint);
      const known = [
        ...(currentInstanceRuntime()?.profiles?.() ?? []),
        ...normalizeLocalInferenceConfig(cfg.localInference).embeddingProfiles,
        ...BUILTIN_EMBEDDING_PROFILES,
      ];
      const profile = known.find((candidate) => embeddingFingerprintId(fingerprintForProfile(candidate)) === wanted);
      if (!profile) throw new Error("reembedding target profile is unknown");
      return new LocalInferenceEmbeddingProvider({ profile, embeddingCacheEnabled: false, logger: host.logger, cls: "background" });
    }
    if (fingerprint.provider === "local-transformers") {
      // The pinned model, revision, width, canonical prompts and (for a model that pins several) the dtype variant.
      const localOptions = localEmbeddingOptionsFromFingerprint(fingerprint);
      const profile = localOptions && pinnedLocalModelProfile(fingerprint.model, { dtype: fingerprint.dtype });
      if (!localOptions || !profile || profile.revision !== fingerprint.revision) {
        throw new Error(`reembedding local model is not pinned: ${String(fingerprint.model)}`);
      }
      if (profile.role !== "embedding") {
        throw new Error(`reembedding local model is not an embedding model: ${profile.model}`);
      }
      return new LocalTransformersEmbeddingProvider({
        ...localOptions,
        cacheDir: localModelCacheDir,
        acceptNonCommercialLicense: nonCommercialModelAccepted,
        embeddingCacheEnabled: false,
        logger: host.logger,
        localModelGeneration,
        sharedModelPool: requiresActiveSharedModelOwner,
        sharedModelOwner: false,
        sharedModelRequireOwner: requiresActiveSharedModelOwner,
      });
    }
    return new OpenAIEmbeddingProvider({
      provider: fingerprint.provider,
      model: fingerprint.model,
      baseUrl: fingerprint.endpoint,
      dimensions: fingerprint.dimensions,
      ...(secretRef ? { apiKey: secretRef } : {}),
      credentialResolver,
      embeddingCacheEnabled: false,
      // An own address: no redirect and a check of the resolved addresses, like the decision client.
      guardOwnEndpoint: typeof fingerprint.endpoint === "string" && fingerprint.endpoint.length > 0,
      logger: host.logger,
    });
  };
  const embedWithTargetProvider = async (provider, text, purpose) => {
    if (purpose === "query" && typeof provider.embedQuery === "function") {
      return provider.embedQuery(text, { purpose: "reembedding" });
    }
    if (typeof provider.embedPassage === "function") {
      return provider.embedPassage(text, { purpose: "reembedding" });
    }
    return provider.embed(text, { purpose: "reembedding" });
  };
  const shutdownTargetProvider = async (provider, operationError = null) => {
    try {
      await provider?.shutdown?.();
    } catch (shutdownError) {
      if (operationError) {
        throw new AggregateError([operationError, shutdownError], "reembedding provider operation and shutdown failed");
      }
      throw shutdownError;
    }
    if (operationError) throw operationError;
  };
  const targetGenerationDataRoot = (generation) => {
    if (generation === null) {
      return configuredNamespaceLayout.mode === "named"
        ? resolveInside(configuredNamespaceLayout.baseDir, configuredNamespaceLayout.activeWriteNamespace)
        : configuredNamespaceLayout.baseDbPath;
    }
    const root = resolveInside(baseDbPath, "generations", generation);
    return configuredNamespaceLayout.mode === "named"
      ? resolveInside(root, configuredNamespaceLayout.activeWriteNamespace)
      : root;
  };
  const withTargetGenerationDb = async ({ generation, agentId, dimensions: targetDimensions }, operation) => {
    // EngineAgentDbPool, not AgentDbPool: re-embedding reads rank with the
    // same recall.halfLifeDaysMap as every other pool the engine opens.
    // 7.27.0: generation === null is the legacy store (probe after a switch back to it): it has no generation
    // manifest and keeps the pool's configured identity routing.
    const generationIdentity = generation === null
      ? null
      : (await reembeddingBackend.describeGeneration(generation)).identity ?? null;
    const targetPool = new EngineAgentDbPool(
      targetGenerationDataRoot(generation),
      targetDimensions,
      host.logger,
      // The target generation is written by the copy driver and the probes while the gate is held: no write gate here.
      generation === null ? { writeGate: null } : { identityForStore: null, identity: generationIdentity, writeGate: null },
    );
    let operationError = null;
    let result;
    try {
      result = await targetPool.withDb(agentId, operation);
    } catch (error) {
      operationError = error;
    }
    try {
      await targetPool.shutdown();
    } catch (shutdownError) {
      if (operationError) {
        throw new AggregateError([operationError, shutdownError], "reembedding target DB operation and shutdown failed");
      }
      throw shutdownError;
    }
    if (operationError) throw operationError;
    return result;
  };
  const readConfiguredReembeddingSelection = () =>
    Object.freeze({ generation: readLiveConfigValue(host, "reembedding.activeGeneration") ?? null });
  // 7.27.0: the completion probe and the recovery read the persisted config file, not runtime.config.current()
  // (which can still show the old selection right after a write). Hosts without the capability keep the live read.
  const readEmbeddingSelectionFromFile = capabilities.readEmbeddingSelectionFromFile?.() ?? null;
  const readPersistedReembeddingSelection = async () => {
    if (readEmbeddingSelectionFromFile) {
      try {
        const persisted = await readEmbeddingSelectionFromFile();
        if (persisted) return Object.freeze(persisted);
      } catch (error) {
        safeWarn(host.logger, "reembedding.persisted-selection-read", error);
      }
    }
    return readConfiguredReembeddingSelection();
  };
  // Lifecycle protection (cancel/discard/cleanup) and the switch must not fall back to the live config when the file cannot be read:
  // right after a config write with afterWrite none the live value can lag and show the active generation as unused.
  const readPersistedReembeddingSelectionStrict = async () => {
    if (!readEmbeddingSelectionFromFile) return readConfiguredReembeddingSelection();
    const persisted = await readEmbeddingSelectionFromFile();
    return persisted ? Object.freeze(persisted) : readConfiguredReembeddingSelection();
  };
  const runTargetGenerationRuntimeProbe = async (input) => {
    const provider = await createTargetEmbeddingProvider(input);
    const probe = createGenerationRuntimeProbe({
      readActiveSelection: readPersistedReembeddingSelection,
      embedTarget: ({ text, purpose }) => embedWithTargetProvider(provider, text, purpose),
      withTargetDb: withTargetGenerationDb,
      appendAudit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
    });
    let operationError = null;
    let result;
    try {
      result = await probe(input);
    } catch (error) {
      operationError = error;
    }
    await shutdownTargetProvider(provider, operationError);
    return result;
  };
  const readReembeddingDiskStatus = async () => {
    const disk = statfsSync(baseDbPath);
    const freeBytes = Math.floor(Number(disk.bavail) * Number(disk.bsize));
    return { freeBytes: Math.min(Number.MAX_SAFE_INTEGER, freeBytes) };
  };
  const reembeddingValidationProbes = async ({ record, backend, provider }) => {
    const table = record.source.tables.find((candidate) => candidate.rowCount > 0);
    // A source without memories (an agent's table that exists but is empty) has nothing to recall: the generation
    // check before this probe is the whole validation. Rows written since the plan are source drift, refused earlier.
    if (!table) return { semanticRecall: true, validationMemoryId: null, validationTable: null };
    const [sourceRow] = await backend.readSourceBatch(table.tableId, { offset: 0, limit: 1 });
    if (!sourceRow || typeof sourceRow.text !== "string" || !sourceRow.text.trim()) {
      throw new Error("reembedding semantic validation source memory is invalid");
    }
    const queryVector = await embedWithTargetProvider(provider, sourceRow.text, "query");
    const recalled = await backend.searchTarget(record.target.generation, table.tableId, queryVector, { limit: 5 });
    if (!recalled.some((candidate) => candidate.id === sourceRow.id)) {
      throw new Error("reembedding target generation did not recall the source validation memory");
    }
    return { semanticRecall: true, validationMemoryId: sourceRow.id, validationTable: table.tableId };
  };
  const reembeddingCoordinator = createReembeddingCoordinator({
    stateStore: reembeddingStateStore,
    backend: reembeddingBackend,
    createTargetProvider: createTargetEmbeddingProvider,
    plannerDependencies: {
      statDisk: readReembeddingDiskStatus,
      inspectTargetArtifacts: async ({ fingerprint }) => {
        const profile = pinnedLocalModelProfile(fingerprint.model, fingerprint.dtype === undefined ? {} : { dtype: fingerprint.dtype });
        if (!profile || profile.revision !== fingerprint.revision) {
          return { ready: false, verified: false };
        }
        const provider = await createTargetEmbeddingProvider({ fingerprint });
        let operationError = null;
        let inspected;
        try {
          inspected = provider.cacheDir
            ? await validatePinnedModelArtifacts(profile, provider.cacheDir)
            : { ok: false, artifacts: [] };
        } catch (error) {
          operationError = error;
        }
        await shutdownTargetProvider(provider, operationError);
        return { ready: inspected.ok, verified: inspected.ok };
      },
      probeTargetProvider: async ({ target, purpose }) => {
        const provider = await createTargetEmbeddingProvider(target);
        let operationError = null;
        let vector;
        try {
          vector = await embedWithTargetProvider(
            provider,
            `PLUR1BUS ${purpose} provider probe`,
            "passage",
          );
        } catch (error) {
          operationError = error;
        }
        await shutdownTargetProvider(provider, operationError);
        return vector;
      },
    },
    readPolicySnapshot: async () => workspacePolicyStore.list(),
    runValidationProbes: reembeddingValidationProbes,
    egressGate: reembeddingEgressGate,
  });
  let modelPreparationCoordinator = null;
  if (cfg.modelPreparation) {
    try {
      modelPreparationCoordinator = createModelPreparationCoordinator({
        stateRoot: baseDbPath,
        cacheDir: localModelCacheDir,
        config: cfg.modelPreparation,
        activeFingerprint: activeEmbeddingFingerprint,
        inventoryActiveGeneration: reembeddingBackend.inventoryActiveGeneration,
        statDisk: readReembeddingDiskStatus,
        logger: host.logger,
      });
    } catch (error) {
      safeWarn(host.logger, "model-preparation.initialize", error);
      modelPreparationCoordinator = createFailedModelPreparationCoordinator({
        config: cfg.modelPreparation,
        activeFingerprint: activeEmbeddingFingerprint,
      });
    }
  }
  // 7.27.0: the background copy driver. Creating it starts nothing; a job runs only after an explicit start().
  const reembeddingDriver = createCopyDriver({
    coordinator: reembeddingCoordinator,
    stateStore: reembeddingStateStore,
    backend: reembeddingBackend,
    maintenanceGate: memoryMaintenanceGate,
    runValidationProbes: reembeddingValidationProbes,
    egressGate: reembeddingEgressGate,
    logger: host.logger,
  });
  // 7.27.0: cost/size estimate. Reads only; a provider is called only for an explicit timing probe.
  const reembeddingEstimate = async ({ target, probe = false } = {}) => {
    const [inventory] = await reembeddingBackend.inventoryActiveGeneration();
    return estimateReembedding({
      inventory,
      target,
      backend: reembeddingBackend,
      statDisk: readReembeddingDiskStatus,
      probe,
      egressGate: reembeddingEgressGate,
      ...(probe
        ? {
            embedProbe: async ({ target: probeTarget, texts }) => {
              const provider = await createTargetEmbeddingProvider(probeTarget);
              let operationError = null;
              try {
                if (typeof provider.embedBatch === "function") await provider.embedBatch(texts, 3, { purpose: "reembedding" });
                else for (const text of texts) await embedWithTargetProvider(provider, text, "passage");
              } catch (error) {
                operationError = error;
              }
              await shutdownTargetProvider(provider, operationError);
              if (operationError) throw operationError;
            },
          }
        : {}),
    });
  };
  // 7.27.0: Neo candidate vectors per generation. Creating it starts nothing.
  const reembeddingNeoSidecar = createNeoSidecar({
    neoRoot,
    stateStore: reembeddingStateStore,
    generationPath: (generation) => reembeddingBackend.generationPath(generation),
    getProvider: (record) => reembeddingCoordinator.driverKit.targetProvider(record),
    logger: host.logger,
  });
  reembeddingCoordinator.driverKit.onShutdown(() => reembeddingNeoSidecar.stop());
  const reembeddingConfigMutationAvailable = typeof host.runtime?.config?.mutateConfigFile === "function";
  const reembeddingSelectionMutator = reembeddingConfigMutationAvailable
    ? (capabilities.createEmbeddingSelectionMutator?.() ?? null)
    : null;
  /** Deletions reach only the active generation; repeat them in the one a rollback returns to. */
  const reapplyDeletionsIn = async ({ generation, fingerprintId, fingerprint }) => {
    const { dataLayout, sharedBaseDir } = resolveEmbeddingGenerationLayout({
      stateRoot: baseDbPath,
      namespaceLayout: configuredNamespaceLayout,
      selection: generation === null ? {} : { activeGeneration: generation, fingerprintId, dimensions: fingerprint.dimensions },
    });
    const roots = dataLayout.mode === "named"
      ? [...new Set([dataLayout.activeWriteNamespace, ...dataLayout.activeRecallNamespaces, ...dataLayout.legacyReadOnlyNamespaces])]
        .map(namespace => resolveInside(dataLayout.baseDir, namespace))
      : [dataLayout.baseDbPath];
    // The media space has its own generations, its deletions reach all of them.
    const { ok, report } = await repeatDeletions({
      baseDbPath, locate: () => ({ roots, shared: [sharedBaseDir] }), apply: true, repairTornTail: true,
    });
    if (report.unverified.length) host.logger?.warn?.(`memory-lancedb-namespaced: rollback repeated ${report.unverified.length} unfinished deletion(s) whose outcome could not be read`);
    if (ok) {
      host.logger?.info?.(`memory-lancedb-namespaced: rollback repeated ${report.applied.length} deletion(s) in the previous generation`);
      return;
    }
    const problems = [...report.registryErrors, ...report.errors, ...report.activeAfterReapply.map(entry => ({ ...entry, error: `memory ${entry.memoryId} is still active` }))];
    throw Object.assign(
      new Error(`deletions could not be repeated in the previous generation, nothing was switched back: ${problems.slice(0, 5).map(({ agent, error }) => `${agent}: ${error}`).join("; ")}`),
      { code: "rollback_deletions_failed", retryable: true },
    );
  };
  const reembeddingSwitchRuntime = reembeddingConfigMutationAvailable
    ? createReembeddingSwitchRuntime({
        stateStore: reembeddingStateStore,
        maintenanceGate: memoryMaintenanceGate,
        mutateSelection: reembeddingSelectionMutator,
        // Strict: after a failed config write a stale live value must not pass for the content of the file.
        readActiveSelection: readPersistedReembeddingSelectionStrict,
        verifySourceUnchanged: reembeddingDriver.verifySourceUnchanged,
        catchUpSource: reembeddingDriver.catchUpForSwitch,
        prepareNeoSidecar: reembeddingNeoSidecar.prepareSwitch,
        revertNeoSidecar: reembeddingNeoSidecar.revertSwitch,
        generationExists: async (generation) => {
          try { return Boolean(await reembeddingBackend.describeGeneration(generation)); } catch { return false; }
        },
        reapplyDeletions: reapplyDeletionsIn,
      })
    : Object.freeze({
        async switchGeneration() {
          throw new Error("OpenClaw mutateConfigFile capability is required for reembedding switch");
        },
        async planManualRollback() {
          throw new Error("OpenClaw mutateConfigFile capability is required for reembedding rollback");
        },
      });
  const reembeddingSwitchRecovery = reembeddingConfigMutationAvailable
    ? createReembeddingSwitchRecovery({
        stateStore: reembeddingStateStore,
        readActiveSelection: readPersistedReembeddingSelection,
        mutateSelection: reembeddingSelectionMutator,
        probeRuntime: runTargetGenerationRuntimeProbe,
        revertNeoSidecar: reembeddingNeoSidecar.revertSwitch,
        appendAudit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
        logger: host.logger,
      })
    : null;
  const reembeddingLifecycle = createReembeddingLifecycle({
    stateStore: reembeddingStateStore,
    backend: reembeddingBackend,
    driver: reembeddingDriver,
    readActiveSelection: readPersistedReembeddingSelectionStrict,
    activeGeneration: () => (embeddingGenerationLayout.selection.mode === "generation" ? embeddingGenerationLayout.selection.generation : null),
    neoSidecar: reembeddingNeoSidecar,
    appendAudit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
  });
  const configMutationNotice = capabilities.configMutationNotice ?? null;
  if (configMutationNotice) {
    host.logger?.[configMutationNotice.level]?.(configMutationNotice.message);
  }

  // Reranker (optional — provider-aware since v3.1)
  // Cohere reranker — lokaler Fallback nur wenn fallbackProvider="local-transformers" explizit gesetzt
  const { reranker, rerankerCfg } = createRuntimeRerankerProvider(
    cfg.reranker || {},
    host.logger,
    { credentialResolver, localModelGeneration },
  );
  // Wie viele Kandidaten vor dem Re-Ranking holen (dann auf limit/top_n reduzieren)
  // Provider normalization supplies its own default; only explicit caps should
  // override the candidate pool selected for recall (7.18.28).
  const rerankCandidates = rawPluginConfig.reranker?.candidates == null
    ? candidateTopK
    : rerankerCfg.candidates;

  if (reranker) {
    const experimental = rerankerCfg.provider === "local-transformers" ? " experimental" : "";
    const modelName = reranker.model || reranker.id || "unknown";
    host.logger.info(`memory-lancedb-namespaced: reranker enabled (${rerankerCfg.provider}${experimental}, model: ${modelName})`);
  }

  // 7.26.0: name the host's registration mode (full, tool-discovery, discovery,
  // setup-runtime, ...). OpenClaw 2026.12 registers the plugin more than once
  // per start; without the mode the log cannot tell a live registration from a
  // request-scoped one.
  const registeredMode = typeof capabilities.registrationMode === "string" && capabilities.registrationMode
    ? `, mode: ${capabilities.registrationMode.slice(0, 40)}`
    : "";
  host.logger.info(`memory-lancedb-namespaced: registered (baseDbPath: ${baseDbPath}${registeredMode})`);

  function resolveStoreScopeAccess(memoryCtx, rawScope) {
    const scope = MEMORY_SCOPES.includes(rawScope) ? rawScope : "agent-private";
    if (!memoryCtx?.agentId) return { ok: false, error: "memory context requires an agent" };
    if (scope === "user" && !memoryCtx.userPrincipal) {
      return { ok: false, error: "user scope requires an authenticated user" };
    }
    if (scope === "workspace" && !memoryCtx.workspaceIdentity) {
      return { ok: false, error: "workspace scope requires a bound workspace" };
    }
    const workspaceIdentity = scope === "workspace" ? memoryCtx.workspaceIdentity : "";
    return {
      ok: true,
      scope,
      ownerUserId: scope === "user" ? memoryCtx.userPrincipal : "",
      ownershipFields: Object.freeze({
        agentId: memoryCtx.agentId,
        storedBy: memoryCtx.agentId,
        sessionKey: memoryCtx.sessionKey || "",
        workspaceId: workspaceIdentity,
        workspaceKey: workspaceIdentity,
        ownerUserId: scope === "user" ? memoryCtx.userPrincipal : "",
      }),
    };
  }

  function compatibleStoreBinding(entry, target, ctx) {
    return sameStoreBinding(entry, target, ctx.workspaceAliases);
  }

  function ordinaryStoreRow(row) {
    return (!row?.memoryKind || row.memoryKind === "memory") && !isSuppressedType(row?.type, cfg.criticalPush?.hideTypes);
  }

  function candidateVisibleForStore(candidate, accessCtx, merge = false) {
    const entry = candidate?.entry;
    if (!isCurrentMemoryRow(entry) || !ordinaryStoreRow(entry) || !canUseForAutomation(entry) || hasMessageProvenance(entry)
        || groupSpeakerKey(entry) || !checkAccess(accessCtx, entry).allowed) return false;
    const target = accessCtx.storeTarget;
    if (target && (!compatibleStoreBinding(entry, target, accessCtx)
        || (protectedFromMerge(target) && !protectedFromMerge(entry))
        || (merge && (protectedFromMerge(entry) || protectedFromMerge(target))))) return false;

    // A write must not reveal or replace a card from another session, even
    // when recall weighting is off. Only headless imports can match unbound rows.
    const key = accessCtx.sessionKey || "";
    if ((entry.sessionKey || "") !== key) return false;
    if (!key) {
      return !accessCtx.channel && !accessCtx.userId && !accessCtx.chatId
        && !accessCtx.userPrincipal && !accessCtx.conversationPrincipal
        && (!accessCtx.chatKind || accessCtx.chatKind === "unknown");
    }
    const chat = sessionChatRoute(key);
    if (!chat.chatKey) return false;
    if (chat.kind !== "direct") return accessCtx.chatKind !== "private";
    return Boolean(accessCtx.userPrincipal)
      && !["group", "channel"].includes(accessCtx.chatKind)
      && accessCtx.channel?.toLowerCase() === chat.provider
      && (!chat.accountId || accessCtx.accountId?.toLowerCase() === chat.accountId)
      && accessCtx.userId?.toLowerCase() === chat.peerId;
  }

  function findSafeDuplicateForValidity(candidates, text, target) {
    const { sensitivity } = classifySensitivityByRules(text);
    return candidates.find((candidate) => (
      !groupSpeakerKey(candidate.entry)
      && isAutomaticDuplicate(candidate.entry.text, text, mergePolicy)
      && stableValidTimeValue(candidate.entry.validFrom) === stableValidTimeValue(target.validFrom)
      && stableValidTimeValue(candidate.entry.validUntil) === stableValidTimeValue(target.validUntil)
      && (mergePolicy === "semantic" || sameEvidence(candidate.entry, { ...target, sensitivity }, (...args) => sensitivityStore.lookup(...args)))
    ));
  }

  const durableMergeQueues = new Map();

  function stableValidTimeValue(value) {
    const numeric = Number(value || 0);
    return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
  }

  function hasEquivalentEpistemicMetadata(left, right, { includeUpdatedAt = true } = {}) {
    const stringFields = [
      "epistemicStatus",
      "epistemicStatusActor",
      "epistemicStatusReason",
      "previousEpistemicStatus",
    ];
    if (stringFields.some((field) => String(left?.[field] ?? "") !== String(right?.[field] ?? ""))) {
      return false;
    }
    return !includeUpdatedAt
      || stableValidTimeValue(left?.epistemicStatusUpdatedAt) === stableValidTimeValue(right?.epistemicStatusUpdatedAt);
  }

  function durableMergeEpistemicMetadata(candidate) {
    return {
      epistemicStatus: combineEpistemicStatusForMerge(candidate.epistemicStatus, undefined),
      previousEpistemicStatus: normalizeEpistemicStatus(candidate.epistemicStatus),
      epistemicStatusActor: "system:merge",
      epistemicStatusReason: `memory_store merge with ${candidate.id}`,
      epistemicStatusUpdatedAt: Date.now(),
    };
  }

  function durableMergeWriteKey({
    workspaceKey,
    text,
    category,
    origin,
    importance,
    ttl,
    sourceUrl,
    evidenceQuote,
    scope,
    ownerUserId,
    validFrom,
    validUntil,
  }) {
    return JSON.stringify([
      workspaceKey,
      text,
      category,
      origin,
      importance,
      ttl,
      sourceUrl,
      evidenceQuote,
      scope,
      ownerUserId,
      stableValidTimeValue(validFrom),
      stableValidTimeValue(validUntil),
    ]);
  }

  function durableMergeIdentity(agentId, candidateId, writeKey) {
    const digest = createHash("sha256")
      .update(JSON.stringify(["memory_store_merge", agentId, candidateId, String(writeKey || "")]))
      .digest("hex");
    return {
      idempotencyKey: `sha256:${digest}`,
      replacementId: `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`,
    };
  }

  function destructiveDeleteIdempotencyKey(source, agentId, memoryId, via) {
    const digest = createHash("sha256")
      .update(JSON.stringify(["memory.deleted", source, agentId, memoryId, via]))
      .digest("hex");
    return `sha256:${digest}`;
  }

  async function deleteWithAuditContinuation({
    db,
    memoryId,
    workspaceDir,
    logEntry,
    onLateFailure, onCommit,
  }) {
    const idempotencyKey = logEntry.idempotencyKey
      || destructiveDeleteIdempotencyKey(logEntry.source, logEntry.agentId, memoryId, logEntry.via);
    let deletionLogged = false;
    const appendDeletionLog = () => {
      if (deletionLogged) return;
      if (!appendDestructiveOpLog(workspaceDir, { ...logEntry, memoryId, idempotencyKey })) {
        throw new Error("Merge deletion audit unavailable");
      }
      deletionLogged = true;
      onCommit?.();
    };

    try {
      await db.delete(memoryId);
    } catch (deleteErr) {
      if (deleteErr instanceof TimeoutError && deleteErr.settlement) {
        const rawDeleteSettlement = deleteErr.settlement;
        deleteErr.settlement = rawDeleteSettlement.then(
          (value) => {
            appendDeletionLog();
            return value;
          },
          (lateDeleteError) => {
            onLateFailure?.(lateDeleteError);
            throw lateDeleteError;
          },
        );
      }
      throw deleteErr;
    }

    appendDeletionLog();
  }

  /** The deletion stands, only its audit line is missing. */
  const tombstoneAuditError = (late = "") => Object.assign(new Error(`tombstone audit write failed${late}`), { committed: true });

  async function tombstoneMemoryWithAudit({
    db,
    card,
    agentId,
    workspaceDir,
    baseDbPath,
    source,
    via,
    archivePath,
    actor = "memory_forget",
    actorType = "tool",
    actorPrincipal = "",
    chatKind = "",
    reason = "memory_forget tool",
    blockRecapture = false,
  }) {
    const memoryId = String(card?.id || "");
    // 7.16.10+: Vergessen durch das Modell blendet die Karte aus (Status
    // deleted, Archiv, Audit), schreibt aber keinen Fingerabdruck ins
    // Tombstone-Register. Der Fingerabdruck sperrt denselben Inhalt dauerhaft
    // gegen erneutes Speichern; diese Sperre bleibt einer Entscheidung des
    // Menschen vorbehalten (/forget, lib/telegram-commands/memory-edit.js).
    // Ein Missverständnis oder eine eingeschleuste Anweisung soll nichts
    // Unwiderrufliches auslösen. Ein Vermerk ohne Sperre hält die Löschung
    // trotzdem fest, damit eine Wiederherstellung die Karte nicht zurückbringt.
    const registryDir = blockRecapture ? baseDbPath : null;
    const previousVersions = await listPreviousVersions(previous => db.getById(previous), memoryId, host.logger);
    const noteRemoval = (restored = false) => {
      // Ein gescheiterter zweiter Versuch nimmt den Vermerk des ersten nicht zurück.
      if (restored && String(card?.status || "") === "deleted") return;
      if (!registryDir && baseDbPath) recordRemoval(baseDbPath, agentId, { memoryId, source, previousVersions, restored });
    };
    const tombstone = buildTombstone({
      card,
      agentId,
      actor,
      actorType,
      reason,
      sourceOp: source,
      archiveRef: archivePath,
      previousVersion: String(card?.previousVersion || ""),
      previousVersions,
    });

    let committed = false;
    const commitTombstone = (already) => {
      if (committed) return true;
      // A late write settlement can also hide a previously cached card.
      // Invalidate even if recording its audit subsequently fails.
      runtimeScheduler.invalidateRecallCache();
      // In-Memory-Commit-Flag erst NACH erfolgreicher Persistierung setzen,
      // damit ein fehlgeschlagener Append keinen falschen "committed"-Zustand
      // vortäuscht und ein erneuter Forget nachtragen kann.
      if (registryDir && !already) {
        appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "committed" });
      }
      const auditOk = appendDestructiveOpLog(workspaceDir, {
        event: "memory.deleted",
        source,
        agentId,
        memoryId,
        canonicalOriginId: tombstone.canonicalOriginId,
        via,
        archivePath,
        tombstoneId: tombstone.tombstoneId,
        ...(actorPrincipal ? { actorPrincipal } : {}),
        ...(chatKind ? { chatKind } : {}),
        result: already ? "already_tombstoned" : "committed",
        timestamp: new Date().toISOString(),
      });
      committed = auditOk;
      return auditOk;
    };
    const failTombstone = (errorClass, uncertain = false) => {
      if (registryDir) {
        appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "failed" });
      } else if (!uncertain) {
        noteRemoval(true);
      }
      appendDestructiveOpLog(workspaceDir, {
        event: "memory.deleted",
        source,
        agentId,
        memoryId,
        via,
        archivePath,
        tombstoneId: tombstone.tombstoneId,
        ...(actorPrincipal ? { actorPrincipal } : {}),
        ...(chatKind ? { chatKind } : {}),
        result: "failed",
        errorClass: errorClass || "Error",
        timestamp: new Date().toISOString(),
      });
    };

    // Phase 1: attempted (vor der Mutation).
    if (registryDir) {
      appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "attempted" });
    }
    noteRemoval();
    let result;
    try {
      result = await db.tombstone(memoryId);
    } catch (err) {
      // LanceDB-Schreib-Timeout: die Mutation kann trotzdem "spät" committen.
      // Keine sofortige failed-Audit — das Ergebnis steht erst bei Settlement fest.
      if (err instanceof TimeoutError && err.settlement) {
        const rawSettlement = err.settlement;
        const derived = rawSettlement.then(
          (value) => {
            // Audit-Fehler beim Late-Settlement muss das Settlement ablehnen.
            if (value?.ok !== true || value.id !== memoryId) {
              failTombstone("Unverified", true);
              throw new Error("Unverified tombstone settlement");
            }
            if (!commitTombstone(value.alreadyTombstoned === true)) {
              throw tombstoneAuditError(" (late settlement)");
            }
            return value;
          },
          (lateErr) => {
            failTombstone(lateErr?.name || "Error", lateErr?.uncertain === true);
            throw lateErr;
          },
        );
        // Rejection beobachten, damit ein Late-Audit-Fehler nicht als
        // unhandled rejection den Prozess beendet; das Settlement bleibt abgelehnt.
        derived.catch((lateErr) => {
          host.logger.warn(`memory-lancedb-namespaced: memory_forget late settlement audit failed for agent=${agentId} memory=${memoryId}: ${describeError(lateErr)}`);
        });
        err.settlement = derived;
        err.tombstoneSettlement = derived;
        throw err;
      }
      failTombstone(err?.name || "Error", err?.uncertain === true);
      throw err;
    }
    if (result?.notFound) {
      if (registryDir) {
        appendTombstoneToRegistry(baseDbPath, agentId, { ...tombstone, status: "failed" });
      }
      noteRemoval(true);
      return { ok: false, notFound: true };
    }
    if (result?.alreadyTombstoned) {
      // Crash-Recovery: Zeile bereits deleted — fehlenden committed Tombstone
      // und Audit nachtragen. Fehlschlag des Backfills ist ein Fehler (fail-closed),
      // kein stilles ok:true.
      if (!registryDir) {
        // Ohne Register nur das Audit nachtragen (fail-closed).
        if (!commitTombstone(true)) {
          throw tombstoneAuditError();
        }
      } else {
        const backfill = backfillCommittedTombstone(registryDir, card, {
          agentId,
          actor,
          actorType,
          reason,
          sourceOp: source,
          archiveRef: archivePath,
          previousVersion: String(card?.previousVersion || ""),
          previousVersions,
        });
        // Audit IMMER schreiben (auch bei alreadyCommitted), damit ein zuvor
        // verschluckter Audit-Schreibfehler nicht dauerhaft unerfasst bleibt.
        const backfillAuditOk = appendDestructiveOpLog(workspaceDir, {
          event: "memory.deleted",
          source,
          agentId,
          memoryId,
          canonicalOriginId: backfill.tombstone.canonicalOriginId,
          via,
          archivePath,
          tombstoneId: backfill.tombstone.tombstoneId,
          result: backfill.alreadyCommitted ? "already_tombstoned" : "committed",
          timestamp: new Date().toISOString(),
        });
        if (!backfillAuditOk) {
          throw tombstoneAuditError();
        }
      }
      return { ok: true, alreadyTombstoned: true };
    }
    // Phase 2: committed erst nach bestätigter Mutation.
    if (!commitTombstone(Boolean(result?.alreadyTombstoned))) {
      throw tombstoneAuditError();
    }
    return { ok: true, alreadyTombstoned: Boolean(result?.alreadyTombstoned) };
  }

  function durableMergeLineage(candidate) {
    return [
      candidate.id,
      `valid-time:${stableValidTimeValue(candidate.validFrom)}:${stableValidTimeValue(candidate.validUntil)}`,
    ];
  }

  // settled: the original is already gone, nothing is left to mutate. Settings
  // which hide a type today do not undo a merge that has happened.
  function isExpectedMergeReplacement(entry, replacementId, candidateId, expectedEntry, expectedCandidate, { settled = false } = {}) {
    if (!settled && !(automaticStoreRow(entry) && ordinaryStoreRow(expectedCandidate))) return false;
    if (!isCurrentMemoryRow(entry) || !isReviewMemory(entry) || !sameRetention(entry, expectedEntry) || entry.id !== replacementId || entry.text !== expectedEntry.text || hasMessageProvenance(entry)) return false;
    if ((entry.type || "memory") !== (expectedEntry.type || "memory")) return false;
    if (isConfirmedValue(entry.confirmed) !== isConfirmedValue(expectedEntry.confirmed)) return false;
    if (entry.sensitivity !== expectedEntry.sensitivity || entry.sensitivitySource !== expectedEntry.sensitivitySource) return false;
    if ((entry.sessionKey || "") !== (expectedEntry.sessionKey || "")) return false;
    const stableFields = [
      "agentId",
      "storedBy",
      "workspaceId",
      "workspaceKey",
      "scope",
      "ownerUserId",
      "sourceUrl",
      "evidenceQuote",
    ];
    if (stableFields.some((field) => entry[field] !== expectedEntry[field])) return false;
    if (!hasEquivalentEpistemicMetadata(entry, expectedEntry, { includeUpdatedAt: false })) return false;
    if (Number(entry.validFrom || 0) !== Number(expectedEntry.validFrom || 0)) return false;
    if (Number(entry.validUntil || 0) !== Number(expectedEntry.validUntil || 0)) return false;
    try {
      const lineage = JSON.parse(entry.mergedFrom || "[]");
      if (!Array.isArray(lineage)) {
        host.logger.debug(`memory-lancedb-namespaced: invalid mergedFrom shape for replacement=${replacementId}`);
        return false;
      }
      return durableMergeLineage(expectedCandidate).every((marker) => lineage.includes(marker));
    } catch (error) {
      host.logger.debug(`memory-lancedb-namespaced: invalid mergedFrom for replacement=${replacementId}: ${describeError(error)}`);
      return false;
    }
  }

  function isExpectedMergeCandidate(entry, expectedEntry, candidateId, accessCtx) {
    if (!entry || entry.id !== candidateId || entry.text !== expectedEntry.text
        || protectedFromMerge(entry) || !sameRetention(entry, expectedEntry)) return false;
    if ((entry.type || "memory") !== (expectedEntry.type || "memory")) return false;
    if (isConfirmedValue(entry.confirmed) !== isConfirmedValue(expectedEntry.confirmed)) return false;
    if ((entry.sourceMessageId || "") !== (expectedEntry.sourceMessageId || "")) return false;
    if (groupSpeakerKey(entry)) return false;
    if (entry.status && entry.status !== "active") return false;
    if (!hasEquivalentEpistemicMetadata(entry, expectedEntry)) return false;
    if (stableValidTimeValue(entry.validFrom) !== stableValidTimeValue(expectedEntry.validFrom)) return false;
    if (stableValidTimeValue(entry.validUntil) !== stableValidTimeValue(expectedEntry.validUntil)) return false;
    return candidateVisibleForStore({ entry }, accessCtx, true);
  }

  function runDurableMergeQueued(queueKey, operation) {
    const predecessor = durableMergeQueues.get(queueKey) || Promise.resolve();
    const operationPromise = predecessor
      .catch((predecessorErr) => {
        // The predecessor already delivered its own failure. Keep the key
        // usable for the next independent attempt and make the continuation
        // visible without propagating the old rejection into the new work.
        host.logger.debug(`memory-lancedb-namespaced: durable merge predecessor failed for ${queueKey}`);
      })
      .then(operation);
    const settlementTail = operationPromise.catch(async (error) => {
      const settlement = await waitForTimeoutSettlement(error);
      if (settlement.status === "rejected") {
        host.logger.debug(
          `memory-lancedb-namespaced: durable merge late settlement failed for ${queueKey}`,
        );
      }
    });
    durableMergeQueues.set(queueKey, settlementTail);
    settlementTail.then(
      () => {
        if (durableMergeQueues.get(queueKey) === settlementTail) durableMergeQueues.delete(queueKey);
      },
      (trackingError) => {
        host.logger.warn(`memory-lancedb-namespaced: durable merge settlement tracking failed for ${queueKey}`);
        if (durableMergeQueues.get(queueKey) === settlementTail) durableMergeQueues.delete(queueKey);
      },
    );
    return operationPromise;
  }

  // Keep exactly the comparison inputs, without vectors or Arrow/BigInt values.
  function reviewMergeSnapshot(row) {
    const fields = ["id", "text", "type", "memoryKind", "sourceMessageId", "sessionKey", "agentId", "storedBy", "workspaceId",
      "workspaceKey", "scope", "ownerUserId", "sourceUrl", "evidenceQuote", "epistemicStatus", "sensitivity", "sensitivitySource",
      "epistemicStatusActor", "epistemicStatusReason", "previousEpistemicStatus"];
    const snapshot = Object.fromEntries(fields.map(key => [key, row[key]]));
    snapshot.confirmed = isConfirmedValue(row.confirmed);
    for (const key of ["epistemicStatusUpdatedAt", "validFrom", "validUntil", "expiresAt"]) snapshot[key] = stableValidTimeValue(row[key]);
    return snapshot;
  }

  // An interrupted synthesis follows today's policy before its original goes.
  // Comparing both texts is not enough: the approved input may differ from both.
  const mayReplaceOriginal = mergePolicy === "semantic";

  const digest = receiptDigest;
  const storeRoute = agentId => digest(pool.authoritativeRouteDescriptor(agentId));
  const automaticStoreRow = row => ordinaryStoreRow(row) && canUseForAutomation(row);

  // Three independent answers: does the receipt prove this row, is the row
  // still valid for this requester, and may automation continue with it?
  function receiptState(row, proof, memoryCtx, target) {
    const recorded = recordedRow(row, proof);
    const current = !!row && !row.hardDeleted && (!row.memoryKind || row.memoryKind === "memory") && isCurrentMemoryRow(row)
      && checkAccess(memoryCtx, row).allowed && compatibleStoreBinding(row, target, memoryCtx);
    return { recorded, current, automatic: current && automaticStoreRow(row) };
  }

  function archiveDigest(path, id) {
    const body = readFileSync(resolveInside(dirname(path), path), "utf8");
    if (JSON.parse(body).id !== id) throw new Error("Merge archive mismatch");
    return digest(body);
  }

  function mergeAudit(workspaceDir, candidateId, key) {
    const file = resolveInside(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
    if (!existsSync(file)) return {};
    const events = readLoggedEvents(file, key, host.logger);
    return {
      done: events.some(op => op.source === "memory_store_merge" && op.event === "memory.deleted"
        && op.memoryId === candidateId && op.idempotencyKey === key),
      intent: events.findLast(op => op.source === "memory_store_merge_intent" && op.event === "memory.delete_pending"
        && op.candidateId === candidateId && op.idempotencyKey === key),
    };
  }

  function repairMergeAudit(dir, agentId, row, merge) {
    const { idempotencyKey, archivePath, original } = merge;
    const candidateId = safeUuid(original.id);
    const { done, intent } = mergeAudit(dir, candidateId, idempotencyKey);
    if (done) return;
    if (!intent || intent.agentId !== agentId || intent.route !== storeRoute(agentId)
        || intent.replacementId !== row.id || !recordedRow(row, { hash: intent.replacementHash, merge: candidateId })
        || intent.archiveHash !== archiveDigest(archivePath, candidateId)
        || !appendDestructiveOpLog(dir, { event: "memory.deleted", source: "memory_store_merge",
          agentId, memoryId: candidateId, replacementId: row.id, idempotencyKey, recovered: 1, timestamp: Date.now() })) {
      throw new Error("Review merge audit missing");
    }
  }

  function mergeCurationRecorded(dir, row, intent) {
    const file = resolveInside(dir, ".adaptive-learning", "curation-log.jsonl");
    return existsSync(file) && readLoggedEvents(file, row.id, host.logger)
      .some(op => op.event === "memory.merged" && op.memoryId === row.id && op.relatedId === intent.candidateId);
  }

  function finishOrdinaryMerge(dir, agentId, row, intent, workspaceKey) {
    if (!dir || intent.ordinary !== 1 || mergeCurationRecorded(dir, row, intent)) return;
    if (intent.promote === 1 && automaticStoreRow(row) && !isUserBoundKnowledgeSource(row)) {
      trackKnowledgePending(dir, { sourceAgent: agentId, memoryId: row.id, category: row.category, importance: row.importance }, row, workspaceKey);
    }
    appendCurationLog(dir, agentId, {
      event: "memory.merged", timestamp: new Date().toISOString(), agentId, memoryId: row.id, relatedId: intent.candidateId,
    });
  }

  // An ordinary tool merge has no bundle. A subsequent duplicate hit on
  // its replacement can close an interrupted audit using the same evidence.
  async function recoverDuplicateAudit(db, dir, agentId, row, workspaceKey) {
    if (!dir || !row.mergedFrom || row.mergedFrom === "[]") return;
    const file = resolveInside(dir, ".adaptive-learning", "destructive-ops.jsonl");
    if (!existsSync(file)) return;
    const op = readLoggedEvents(file, row.id, host.logger).findLast(event => event.source === "memory_store_merge_intent"
        && event.agentId === agentId && event.replacementId === row.id && event.route === storeRoute(agentId));
    if (!op) return;
    const candidateId = safeUuid(op.candidateId);
    const { done } = mergeAudit(dir, candidateId, op.idempotencyKey);
    if (done && (op.ordinary !== 1 || mergeCurationRecorded(dir, row, op))) return;
    await withMemoryWriteLock([candidateId, row.id].map(id => db.writeKey(id)), async () => {
      if (await db.getById(candidateId)) return;
      const saved = await db.getById(row.id);
      if (!recordedRow(saved, { hash: op.replacementHash, merge: candidateId }) || !ordinaryStoreRow(saved) || !isCurrentMemoryRow(saved)) throw new Error("Merge audit mismatch");
      if (done) return finishOrdinaryMerge(dir, agentId, saved, op, workspaceKey);
      const archives = resolveInside(resolveDefaultArchiveDir(), safeAgentId(agentId));
      const name = readdirSync(archives).find(name => name.endsWith("-" + candidateId + ".json")
        && archiveDigest(resolveInside(archives, name), candidateId) === op.archiveHash);
      if (!name) throw new Error("Merge archive missing");
      repairMergeAudit(dir, agentId, saved, {
        original: { id: candidateId }, archivePath: resolveInside(archives, name), idempotencyKey: op.idempotencyKey,
      });
      finishOrdinaryMerge(dir, agentId, saved, op, workspaceKey);
    });
  }

  function preservesUserBinding(entry, ownerUserId) {
    return !entry || !isUserBoundKnowledgeSource(entry) || (ownerUserId && entry.ownerUserId === ownerUserId);
  }

  function verifyAndDeleteMergeOriginal(options) {
    const { db, authoritativeCandidate, mergedEntry } = options;
    return withMemoryWriteLock([authoritativeCandidate.id, mergedEntry.id].map(id => db.writeKey?.(id) || id),
      () => finishLockedMerge(options));
  }

  async function finishLockedMerge({
    db, agentId, accessCtx, workspaceDir, authoritativeCandidate, mergedEntry, archivePath, idempotencyKey, replacementOwnerUserId,
    privateReview = false, onCommit, promote, workspaceKey,
  }) {
    const candidateId = safeUuid(authoritativeCandidate.id);
    const replacementId = safeUuid(mergedEntry.id);
    if (!mayReplaceOriginal) throw new Error("Merge policy keeps both memories");
    let verifiedReplacement;
    try {
      verifiedReplacement = await db.getById(replacementId);
    } catch (verificationErr) {
      host.logger.warn(`memory-lancedb-namespaced: durable merge verification read failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
      throw verificationErr;
    }
    if (!isExpectedMergeReplacement(verifiedReplacement, replacementId, candidateId, mergedEntry, authoritativeCandidate)) {
      const verificationErr = new Error(`merge replacement verification failed for ${replacementId}`);
      host.logger.warn(`memory-lancedb-namespaced: durable merge verification failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}: reason=verification-failed`);
      throw verificationErr;
    }

    let candidateBeforeDelete;
    try {
      candidateBeforeDelete = await db.getById(candidateId);
    } catch (revalidationErr) {
      host.logger.warn(`memory-lancedb-namespaced: durable merge pre-delete revalidation read failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
      throw revalidationErr;
    }
    const target = { ...mergedEntry, workspaceIdentity: mergedEntry.workspaceId || mergedEntry.workspaceKey || "" };
    if (!candidateBeforeDelete || rowDigest(candidateBeforeDelete) !== rowDigest(authoritativeCandidate)
        || !compatibleStoreBinding(candidateBeforeDelete, target, accessCtx)
        || !preservesUserBinding(candidateBeforeDelete, replacementOwnerUserId)
        || !isExpectedMergeCandidate(candidateBeforeDelete, authoritativeCandidate, candidateId, accessCtx)) {
      const staleErr = new Error("stale merge candidate changed before original deletion");
      host.logger.warn(`memory-lancedb-namespaced: durable merge pre-delete revalidation failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}: reason=stale-candidate-pre-delete`);
      throw staleErr;
    }

    // Re-read the replacement after the last asynchronous source check.
    // Other engine/command mutations of either ID share the lock above.
    const finalRow = await db.getById(replacementId);
    if (!isExpectedMergeReplacement(finalRow, replacementId, candidateId, mergedEntry, authoritativeCandidate)
        || !isCurrentMemoryRow(candidateBeforeDelete)
        || synthesisSensitivity([candidateBeforeDelete, mergedEntry], mergedEntry.text, sensitivityStore).sensitivity !== mergedEntry.sensitivity) {
      throw new Error("Merge replacement verification failed before deletion");
    }
    const intent = {
      event: "memory.delete_pending", source: "memory_store_merge_intent", agentId,
      candidateId, replacementId, idempotencyKey, route: storeRoute(agentId),
      ordinary: Number(!privateReview), promote: Number(!!promote),
      archiveHash: archiveDigest(archivePath, candidateId), replacementHash: rowDigest(finalRow), timestamp: Date.now(),
    };
    if (!appendDestructiveOpLog(workspaceDir, intent)) throw new Error("Merge deletion audit unavailable");
    try {
      await deleteWithAuditContinuation({
        db,
        memoryId: candidateId,
        workspaceDir,
        logEntry: {
          event: "memory.deleted",
          source: "memory_store_merge",
          agentId,
          via: "merge",
          ...(privateReview ? { replacementId } : { archivePath }),
          idempotencyKey,
          timestamp: new Date().toISOString(),
        },
        onCommit: () => {
          finishOrdinaryMerge(workspaceDir, agentId, finalRow, intent, workspaceKey);
          onCommit?.();
        },
        onLateFailure: () => {
          host.logger.warn(`memory-lancedb-namespaced: durable merge late delete failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
        },
      });
    } catch (deleteErr) {
      host.logger.warn(`memory-lancedb-namespaced: durable merge delete failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
      throw deleteErr;
    }
  }

  function importPath(key) {
    if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid review import key");
    return resolveInside(baseDbPath, ".plur1bus-authority", "imports", key + ".json");
  }

  function readImport(path, key) {
    if (!path) return null;
    let record;
    try {
      record = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw new Error("Cannot read review import");
    }
    if (record.key !== key || !record.hash || !safeUuid(record.id)) throw new Error("Invalid review import");
    return record;
  }

  function saveImport(path, record, status) {
    writeFileAtomicSync(path, JSON.stringify({ ...record, status }));
  }

  function ownsImport(item, record) {
    const proof = item.pendingWrite;
    return record && record.transaction === proof.transaction && record.id === item.pendingMemoryId
      && record.hash === proof.hash && record.route === proof.route;
  }

  async function recoverReviewWrite(item, memoryCtx, policy, workspaceKey, keepBoth) {
    if (!mutationAllowed(policy, "review_write")) throw new Error("Review recovery suspended");
    const proof = item.pendingWrite;
    const path = proof?.key && importPath(proof.key);
    const lock = path && acquireJobLock(path + ".lock");
    try {
      const prior = path && readImport(path, proof.key);
      const owns = ownsImport(item, prior);
      let state = await inspectReviewWrite(item, memoryCtx);
      if (typeof state !== "string") {
        if (!mutationAllowed(policy, "memory_write") || !mutationAllowed(policy, "knowledge_write")) return "repair";
        const { dir, row, merge, promotion } = state;
        if (merge) repairMergeAudit(dir, memoryCtx.agentId, row, merge);
        if (promotion && automaticStoreRow(row)) trackKnowledgePending(dir, promotion, row, workspaceKey);
        state = "applied";
      }
      if (state === "conflict" && keepBoth) {
        if (path && !owns) throw new Error("Review import changed");
        keepBoth();
        if (owns) saveImport(path, prior, "kept_both");
      } else if (owns && prior.status === "pending") {
        // Absence permits another package to take over. A retry must reclaim
        // the exact reservation before it can insert its prepared row.
        if (state === "applied") saveImport(path, prior, "complete");
        else if (["missing", "prepared", "blocked"].includes(state)) saveImport(path, prior, "absent");
      }
      return state;
    } catch (err) {
      await waitForTimeoutSettlement(err);
      throw err;
    } finally { releaseJobLock(lock); }
  }

  async function inspectReviewWrite(item, memoryCtx) {
    const agentId = memoryCtx.agentId;
    const proof = item.pendingWrite;
    if (proof && proof.route !== storeRoute(agentId)) throw new Error("Review storage route changed");
    return pool.withAuthoritativeReadDb(agentId, async db => {
      const id = safeUuid(item.pendingMemoryId);
      const row = await db.getById(id);
      const merge = item.pendingMerge;
      if (!row) {
        if (!proof) throw new Error("Review storage route unknown");
        return merge ? "prepared" : "missing";
      }
      if (!checkAccess(memoryCtx, row).allowed) throw new Error("Review write is inaccessible");
      if (row.hardDeleted || !isCurrentMemoryRow(row)) return "blocked";
      // The service only inspects evidence. Keep any repair bound to the
      // original workspace and leave the receipt pending until apply.
      const dir = proof?.workspaceDir || memoryCtx.workspaceDir || await host.workspaceDir(agentId);
      if (merge || proof?.promotion) {
        const owner = resolveMemoryRequestContext({ agentId, workspaceDir: dir }, { workspaceAliases: memoryWorkspaceAliases });
        if (!dir || owner.workspaceDir !== dir || owner.workspaceIdentity !== memoryCtx.workspaceIdentity) {
          throw new Error("Review workspace changed");
        }
      }
      if (!merge) {
        if (!proof && row.mergedFrom && row.mergedFrom !== "[]") throw new Error("Missing review merge receipt");
        if (proof && !recordedRow(row, proof)) throw new Error("Review write changed");
        if (!automaticStoreRow(row)) return "applied";
      } else {
        const candidateId = safeUuid(merge.original.id);
        const original = await db.getById(candidateId);
        const verified = proof ? recordedRow(row, { hash: proof.hash, merge: candidateId }) : row;
        if (!verified || merge.replacement.id !== id || !isExpectedMergeReplacement(verified, id, candidateId, merge.replacement, merge.original, { settled: !original })) {
          throw new Error("Review merge verification failed");
        }
        if (original) {
          if (!checkAccess(memoryCtx, original).allowed) throw new Error("Review source is inaccessible");
          if (verified !== row || !mayReplaceOriginal || !isCurrentMemoryRow(original) || !ordinaryStoreRow(original) || protectedFromMerge(original)
              || rowDigest(original) !== rowDigest(merge.original)
              || !hasEquivalentEpistemicMetadata(original, merge.original)
              || synthesisSensitivity([original, row], row.text, sensitivityStore).sensitivity !== row.sensitivity) return "conflict";
          return "merge";
        }
        const { done, intent } = mergeAudit(dir, candidateId, merge.idempotencyKey);
        if ((!done || verified !== row) && (!intent || intent.agentId !== agentId || intent.route !== storeRoute(agentId)
            || intent.replacementId !== id || intent.replacementHash !== rowDigest(verified)
            || (!done && intent.archiveHash !== archiveDigest(merge.archivePath, candidateId)))) return "conflict";
      }
      if (merge || proof?.promotion) return { dir, row, merge, promotion: proof?.promotion };
      return "applied";
    });
  }

  function insertMerge(db, source, replacement, accessCtx, inputText, onBeforeStore = null) {
    const keys = [source.id, replacement.id].map(id => db.writeKey?.(id) || id);
    return withMemoryWriteLock(keys, async () => {
      const current = await db.getById(source.id);
      const target = { ...replacement, workspaceIdentity: replacement.workspaceId || replacement.workspaceKey || "" };
      if (!isExpectedMergeCandidate(current, source, source.id, accessCtx) || rowDigest(current) !== rowDigest(source)
          || !compatibleStoreBinding(current, target, accessCtx)) {
        throw Object.assign(new Error("stale merge candidate"), { stalePrepared: true });
      }
      const beforeInsert = () => {
        if (!isCurrentMemoryRow(current) || synthesisSensitivity([current, replacement], replacement.text, sensitivityStore)
            .sensitivity !== replacement.sensitivity) {
          throw Object.assign(new Error("stale merge candidate sensitivity"), { stalePrepared: true });
        }
        for (const text of [inputText, replacement.text]) {
          if (findBlockingTombstoneForCapture(baseDbPath, { ...target, text })) {
            throw Object.assign(new Error("tombstone_blocked"), { action: "tombstone_blocked" });
          }
        }
      };
      beforeInsert();
      // Keep onBeforeStore() ahead of db.store so custom/mocked store overrides
      // that fail mid-write preserve pending recovery; real MemoryDB.store tags
      // every pre-insert failure with `err.preInsert = true` for rollback.
      if (typeof onBeforeStore === "function") onBeforeStore();
      return db.store(replacement, { beforeInsert });
    });
  }

  async function withDurableMerge({
    db,
    agentId,
    selectedCandidate,
    accessCtx,
    replacementOwnerUserId,
    workspaceDir,
    writeKey,
    prepareReplacement,
    reviewWrite, inputText, onCommit, promote, workspaceKey,
  }) {
    const candidateId = safeUuid(selectedCandidate?.entry?.id);
    const selectedText = selectedCandidate?.entry?.text;
    const queueKey = JSON.stringify([agentId, candidateId]);
    return runDurableMergeQueued(queueKey, async () => {
      const authoritativeCandidate = await db.getById(candidateId);
      if (!preservesUserBinding(authoritativeCandidate, replacementOwnerUserId)) return null;
      if (!isExpectedMergeCandidate(authoritativeCandidate, selectedCandidate.entry, candidateId, accessCtx)) {
        const staleErr = new Error("merge candidate is stale, no longer active, or no longer authorized");
        host.logger.warn(`memory-lancedb-namespaced: durable merge revalidation failed for agent=${agentId} candidate=${candidateId}: reason=stale-candidate`);
        throw staleErr;
      }

      const { idempotencyKey, replacementId } = durableMergeIdentity(agentId, candidateId, writeKey || selectedText);

      const preparedResult = await prepareReplacement(authoritativeCandidate, replacementId);
      if (!preparedResult) return null;

      let candidateAfterPreparation;
      try {
        candidateAfterPreparation = await db.getById(candidateId);
      } catch (revalidationErr) {
        host.logger.warn(`memory-lancedb-namespaced: durable merge post-prepare revalidation read failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
        throw revalidationErr;
      }
      if (!preservesUserBinding(candidateAfterPreparation, replacementOwnerUserId)
          || !isExpectedMergeCandidate(candidateAfterPreparation, authoritativeCandidate, candidateId, accessCtx)) {
        const staleErr = new Error("stale merge candidate changed during replacement preparation");
        host.logger.warn(`memory-lancedb-namespaced: durable merge post-prepare revalidation failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}: reason=stale-candidate-post-prepare`);
        throw staleErr;
      }

      const mergedEntry = { ...preparedResult.mergedEntry, id: safeUuid(replacementId), sourceMessageId: "" };
      const prepared = { ...preparedResult, mergedEntry };
      let archivePath = "";
      try {
        archivePath = archiveCard(authoritativeCandidate, agentId);
      } catch (archiveErr) {
        host.logger.warn(`memory-lancedb-namespaced: durable merge archive failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
        throw archiveErr;
      }

      const finishDurableMerge = async () => {
        await verifyAndDeleteMergeOriginal({
          db, agentId, accessCtx, workspaceDir, authoritativeCandidate, mergedEntry, archivePath, idempotencyKey,
          replacementOwnerUserId, privateReview: Boolean(reviewWrite), workspaceKey, promote: promote?.(mergedEntry),
          onCommit: () => onCommit?.({ ...prepared, authoritativeCandidate }),
        });
        return { ...prepared, authoritativeCandidate, archivePath, idempotencyKey };
      };

      let existingReplacement;
      try {
        existingReplacement = await db.getById(replacementId);
      } catch (idempotencyReadError) {
        host.logger.warn(`memory-lancedb-namespaced: durable merge idempotency read failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
        throw idempotencyReadError;
      }
      if (existingReplacement && !isExpectedMergeReplacement(existingReplacement, replacementId, candidateId, mergedEntry, authoritativeCandidate)) {
        throw new Error(`durable merge idempotency collision for ${replacementId}`);
      }
      reviewWrite?.prepare(mergedEntry.id, {
        kind: "merge", original: reviewMergeSnapshot(authoritativeCandidate),
        replacement: reviewMergeSnapshot(mergedEntry), archivePath, idempotencyKey,
        prepared: { ...mergedEntry, vector: undefined },
      }, mergedEntry);
      if (existingReplacement) {
        reviewWrite?.markWriteAttempted?.();
        return finishDurableMerge();
      }

      try {
        await insertMerge(db, authoritativeCandidate, mergedEntry, accessCtx, inputText, () => reviewWrite?.markWriteAttempted?.());
      } catch (storeErr) {
        if (storeErr instanceof TimeoutError && storeErr.settlement && storeErr.label.startsWith("MemoryDB.store")) {
          const rawStoreSettlement = storeErr.settlement;
          storeErr.settlement = rawStoreSettlement.then(
            () => finishDurableMerge(),
            (lateStoreError) => {
              host.logger.warn(`memory-lancedb-namespaced: durable merge late store failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
              throw lateStoreError;
            },
          );
        }
        host.logger.warn(`memory-lancedb-namespaced: durable merge store failed for agent=${agentId} candidate=${candidateId} replacement=${replacementId}`);
        throw storeErr;
      }

      return finishDurableMerge();
    });
  }

  async function storeMemoryFromToolParams(storeCtx = {}, params = {}) {
    const memoryCtx = storeCtx.memoryCtx || resolveToolMemoryRequestContext({
      agentId: storeCtx.agentId,
      workspaceDir: storeCtx.workspaceDir,
      sessionKey: storeCtx.sessionKey,
      messageChannel: storeCtx.messageChannel,
      agentAccountId: storeCtx.agentAccountId,
      requesterSenderId: storeCtx.requesterSenderId,
      chatId: storeCtx.chatId,
      chatKind: storeCtx.chatKind,
      deliveryContext: storeCtx.deliveryContext,
    }, { workspaceAliases: memoryWorkspaceAliases });
    const storeAgentId = memoryCtx.agentId;
    const scopeAccess = resolveStoreScopeAccess(memoryCtx, params.scope);
    if (!scopeAccess.ok) return { error: scopeAccess.error };
    const { scope, ownerUserId, ownershipFields } = scopeAccess;
    const storeWorkspaceKey = ownershipFields.workspaceKey;
    // v6.2.1 — Input-Validierung für Memory-Text (P0-Fix)
    const textValidation = validateMemoryText(params.text);
    if (!textValidation.ok) {
      return { error: textValidation.error };
    }
    const validTimeValidation = validateValidTimeInputFields(params, ["validFrom", "validUntil"]);
    if (!validTimeValidation.ok) return { error: validTimeValidation.error };
    const trace = createRecallDecisionTrace({
      query: textPreview(params.text, traceCfg.maxTextPreviewChars ?? 160),
      mode: "store",
      maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
      maxCandidates: traceCfg.maxCandidates ?? 50,
    });
    const receipt = storeCtx.privateReview ? storeCtx.reviewWrite : null;
    // The protected binding is stable across packages, including :main
    // sessions which cannot prove a chat for ordinary candidate selection.
    const key = receipt && digest([storeAgentId, memoryCtx.workspaceIdentity, memoryCtx.userPrincipal,
      memoryCtx.conversationPrincipal, memoryCtx.sessionKey, scope, ownerUserId, params.approvedPayloadHash, params.text]);
    const binding = key && importPath(key);
    const transaction = receipt?.transaction;
    let importLock, late, reservedId, writeAttempted = false;
    try {
      if (binding) importLock = acquireJobLock(binding + ".lock");
      return await pool.withWriteDb(storeAgentId, async (storeDb) => {
      const route = receipt && storeRoute(storeAgentId);
      const record = readImport(binding, key);
      // A new transaction may take over an authoritatively absent insert.
      // An existing receipt still has to prove its own route and ID.
      const prior = record?.status === "absent" && !receipt?.pendingId && !receipt?.resumeMerge ? null : record;
      const closed = ["complete", "kept_both"].includes(prior?.status);
      if (prior && prior.route !== route && !closed) throw new Error("Review storage route changed");
      if (receipt?.proof?.key && receipt.proof.key !== key) throw new Error("Review import changed");
      if (prior?.status === "pending" && prior.transaction !== transaction && prior.merge) {
        throw new Error("Review merge pending");
      }
      function completeImport(id) {
        if (!binding) return;
        const record = readImport(binding, key);
        if (record?.id !== id || record.transaction !== transaction) throw new Error("Review import changed");
        saveImport(binding, record, "complete");
      }
      const requestKey = !receipt && storeRequestKey(baseDbPath, pool.authoritativeRouteDescriptor?.(storeAgentId), memoryCtx, ownershipFields, { ...params, scope });
      return withStorePreparation(requestKey, async () => {
      const reviewWrite = receipt && {
        ...receipt,
        markWriteAttempted() {
          writeAttempted = true;
        },
        prepare(id, merge, entry) {
          const proof = { key, transaction, route, hash: rowDigest(entry),
            promotion: promotionFor(entry) };
          receipt.prepare(id, merge, { ...proof, workspaceDir: memoryCtx.workspaceDir });
          saveImport(binding, { id, ...proof, merge: !!merge }, "pending");
          reservedId = id;
          if (!merge) writeAttempted = true;
        },
      };
      // A different package may have completed after absence was proven.
      // In that case only the verified duplicate path below is allowed.
      const takenOver = receipt?.resumeMerge && closed && prior.id !== receipt.pendingId;
      if (receipt?.resumeMerge && !takenOver) {
        const { original, replacement, archivePath, idempotencyKey, prepared } = receipt.resumeMerge;
        if (prior && (prior.id !== replacement.id || prior.hash !== rowDigest(replacement)
            || (prior.transaction && prior.transaction !== transaction) || !prior.merge || closed)) {
          throw new Error("Review import changed");
        }
        if (!prior && !receipt.proof) throw new Error("Review merge reservation missing");
        const candidateId = safeUuid(original.id);
        let stalePrepared = false;
        const releaseStalePreparedImport = () => {
          const currentImport = readImport(binding, key);
          if (currentImport?.id === replacement.id && currentImport.transaction === transaction && currentImport.status === "pending") {
            saveImport(binding, currentImport, "absent");
          }
          stalePrepared = true;
        };
        const resume = async () => {
          const existing = await storeDb.getById(replacement.id);
          if (!existing) {
            const current = await storeDb.getById(candidateId);
            const target = prepared && { ...prepared, workspaceIdentity: ownershipFields.workspaceId };
            if (!mayReplaceOriginal || !prepared || prepared.id !== replacement.id || rowDigest(prepared) !== rowDigest(replacement)
                || !isExpectedMergeCandidate(current, original, candidateId, memoryCtx)
                || rowDigest(current) !== rowDigest(original)
                || !compatibleStoreBinding(current, target, memoryCtx)
                || synthesisSensitivity([current, prepared], prepared.text, sensitivityStore).sensitivity !== prepared.sensitivity) {
              releaseStalePreparedImport();
              return;
            }
          }
          saveImport(binding, { ...receipt.proof, key, transaction, id: replacement.id, merge: true }, "pending");
          reservedId = replacement.id;
          if (!existing) {
            const input = prepareEmbeddingText(prepared.text, embeddingCleanTextCfg);
            const vector = await embeddings.embed(input.text, { agentId: storeAgentId });
            try {
              await insertMerge(
                storeDb,
                original,
                { ...prepared, vector, embeddingTextMode: input.mode },
                memoryCtx,
                params.text,
                () => { writeAttempted = true; },
              );
              writeAttempted = true;
            } catch (mergeErr) {
              if (mergeErr?.stalePrepared) {
                releaseStalePreparedImport();
                return;
              }
              throw mergeErr;
            }
          } else {
            writeAttempted = true;
          }
          await verifyAndDeleteMergeOriginal({
            db: storeDb, agentId: storeAgentId, accessCtx: memoryCtx, workspaceDir: storeCtx.workspaceDir,
            authoritativeCandidate: original, mergedEntry: replacement, archivePath, idempotencyKey,
            replacementOwnerUserId: ownerUserId, privateReview: true,
          });
        };
        await runDurableMergeQueued(JSON.stringify([storeAgentId, candidateId]), resume);
        if (stalePrepared) return { details: { action: "prepared_merge_stale" } };
        completeImport(replacement.id);
        if (receipt.proof?.promotion) trackKnowledgePending(storeCtx.workspaceDir, receipt.proof.promotion, prepared || replacement, storeCtx.workspaceKey);
        return { details: { action: "merged", id: replacement.id } };
      }
      // 7.20.10: bereinigt einbetten, wörtlich speichern (lib/embedding-text.js).
      const concurrent = pendingInsert(requestKey);
      if (concurrent) return { details: { action: "duplicate", id: await concurrent }, content: [{ type: "text", text: "Similar memory already exists." }] };
      const storeEmbedInput = prepareEmbeddingText(params.text, embeddingCleanTextCfg);
      const vector = await embeddings.embed(storeEmbedInput.text, { agentId: storeAgentId });
      const categoryResult = params.category
        ? { category: params.category, reason: "caller-provided" }
        : categorizeMemoryWithReason(params.text);
      const category = categoryResult.category;
      const categoryReason = categoryResult.reason;
      const origin = MEMORY_ORIGINS.includes(params.origin) ? params.origin : "dm";
      const importanceResult = computeMemoryImportance({
        text: params.text,
        category,
        categoryReason,
        explicitImportance: params.importance,
        origin,
      });
      const importance = importanceResult.importance;
      function promotionFor(row) {
        if (!storeCtx.workspaceDir || Number(row.expiresAt) > 0 || isUserBoundKnowledgeSource(row)
            || !shouldPromoteMemory(category, row.importance, importanceResult.factQuality, schicht15MinImportance)) return null;
        return { sourceAgent: storeAgentId, memoryId: row.id, category, importance: row.importance };
      }
      addTraceStoreDecision(trace, {
        action: "importance_assessed",
        memoryId: null,
        reason: `category=${category} (${categoryReason}); importance=${importance.toFixed(2)}; ${importanceResult.importanceReason}`,
      });
      const expiresAt = params.ttl && TTL_MAP[params.ttl] ? Date.now() + TTL_MAP[params.ttl] : 0;
      const sourceUrl = typeof params.sourceUrl === "string" ? params.sourceUrl.slice(0, 500) : "";
      const evidenceQuote = typeof params.evidenceQuote === "string" ? sliceUtf16Safe(params.evidenceQuote, 0, 200) : "";
      // Phase 2 — Bi-Temporal Memory (§7): caller-supplied only, never
      // guessed/extracted from text. Unparseable/absent -> 0 (unknown).
      const { validFrom: capturedValidFrom, validUntil: capturedValidUntil } = normalizeCapturedValidityWindow(params, { logger: host.logger });

      const storeTarget = { scope, agentId: storeAgentId, ownerUserId, workspaceIdentity: ownershipFields.workspaceId,
        expiresAt, importance, origin, sourceUrl, evidenceQuote, validFrom: capturedValidFrom, validUntil: capturedValidUntil };
      const storeAccessCtx = { ...memoryCtx, storeTarget };
      const duplicateAllowed = hit => candidateVisibleForStore(hit, storeAccessCtx)
        && !!findSafeDuplicateForValidity([hit], params.text, storeTarget);
      const page = {};
      // 0. Tombstone-Block: eine gleichlautende, zuvor gelöschte Erinnerung im
      // selben autorisierten Scope darf nicht still reaktiviert werden.
      const blockingTombstone = findBlockingTombstoneForCapture(baseDbPath, {
        agentId: storeAgentId,
        text: params.text,
        scope,
        workspaceIdentity: ownershipFields.workspaceId || ownershipFields.workspaceKey,
        ownerUserId,
      });
      if (blockingTombstone) {
        if (blockingTombstone._blockReason) {
          host.logger.warn(`memory-lancedb-namespaced: tombstone registry ${blockingTombstone._blockReason} for agent=${storeAgentId}: ${blockingTombstone._diagnostic || ""} — blocking capture fail-closed`);
        }
        addTraceStoreDecision(trace, {
          action: "tombstone_blocked",
          memoryId: blockingTombstone.memoryId,
          reason: blockingTombstone._blockReason || `forgotten memory fingerprint match (scope=${scope})`,
        });
        return {
          content: [{ type: "text", text: "This information was previously forgotten and cannot be silently re-stored." }],
          details: { action: "tombstone_blocked", id: blockingTombstone.memoryId, decisionTrace: trace },
        };
      }

      if (prior) {
        const saved = await storeDb.getById(safeUuid(prior.id));
        const { recorded, current, automatic } = receiptState(saved, { hash: prior.hash, merge: !!prior.merge }, memoryCtx, storeTarget);
        // A closed receipt can follow its verified row across generations.
        // An open merge still needs its unchanged replacement.
        if (current && recorded && (closed || !prior.merge || recorded === saved)) {
          if (prior.merge && !closed) {
            const original = JSON.parse(saved.mergedFrom)[0];
            if (await storeDb.getById(safeUuid(original))) throw new Error("Review merge pending");
          }
          if (prior.route !== route || !closed) saveImport(binding, { ...prior, route }, closed ? prior.status : "complete");
          if (automatic && prior.promotion) trackKnowledgePending(storeCtx.workspaceDir, prior.promotion, saved, storeCtx.workspaceKey);
          return { details: { action: "duplicate", id: saved.id } };
        }
        // The approved row was withdrawn or replaced since. Another package
        // must not write its former content again.
        if (saved && (saved.hardDeleted || !isCurrentMemoryRow({ ...saved, expiresAt: 0 }))) {
          return { details: { action: "tombstone_blocked", id: saved.id } };
        }
        if (takenOver || prior.route !== route || (prior.status === "pending" && prior.transaction !== transaction)) {
          throw new Error("Review import unresolved");
        }
      }
      // 1. Duplicate check
      const existing = (await storeDb.findSimilar(vector, params.text, duplicateThreshold, duplicateAllowed, page))
        .filter((candidate) => candidateVisibleForStore(candidate, storeAccessCtx));
      if (existing.length > 0) {
        const safeDuplicate = findSafeDuplicateForValidity(
          existing,
          params.text,
          storeTarget,
        );
        if (!safeDuplicate) {
          // Nothing went wrong here: a near-duplicate was found, merging was refused
          // because the validity windows differ, and the memory was stored separately.
          // That is the conservative outcome, and the decision is already durable in the
          // trace as unsafe_duplicate_rejected. Reporting a safe refusal at warn turned a
          // routine store into an operator alarm -- 192 of them in one seeded run.
          host.logger.info(`[memory-merge-safety] high similarity but no safe duplicate; storing separately: ${describeText(params.text)}`);
          addTraceStoreDecision(trace, { action: "unsafe_duplicate_rejected", memoryId: existing[0].entry.id, reason: "high similarity but no safe duplicate" });
        } else {
          await recoverDuplicateAudit(storeDb, storeCtx.workspaceDir, storeAgentId, safeDuplicate.entry, storeCtx.workspaceKey);
          if (storeCtx.workspaceDir && !storeCtx.privateReview) appendCurationLog(storeCtx.workspaceDir, storeAgentId, { event: "memory.rejected_duplicate", timestamp: new Date().toISOString(), agentId: storeAgentId, memoryId: safeDuplicate.entry.id, textLength: params.text.length, category, origin, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}`, relatedId: safeDuplicate.entry.id });
          addTraceStoreDecision(trace, { action: "safe_duplicate", memoryId: safeDuplicate.entry.id, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}` });
          return { content: [{ type: "text", text: "Similar memory already exists." }], details: { action: "duplicate", id: safeDuplicate.entry.id, decisionTrace: trace } };
        }
      }

      // Keep 7.29.3 decision conflict detection independent of the review
      // curation log when morning cards are disabled.
      const checkDecisionConflict = category === "decision" && storeCtx.workspaceDir
        && (!storeCtx.privateReview || cfg.review?.morningButtons === false);
      // 2. Merge check (+ conflict detection for decision category)
      if (!reviewWrite?.pendingId && (experienceGate ? experienceGate.enabled(storeAgentId, "merging", mergingEnabled) : mergingEnabled) && mergingLlmCfg && mergingAutoApply) {
        const mergeCandidate = await selectStoreMergeCandidate(storeDb, vector, mergingThreshold, duplicateThreshold,
          page, candidateVisibleForStore, storeAccessCtx, params.text, trace, host.logger);
        if (mergeCandidate) {
          addTraceStoreDecision(trace, { action: "merge_candidate", memoryId: mergeCandidate.entry.id, reason: `merge_score:${mergeCandidate.score.toFixed(3)}` });
          const durableMerge = await withDurableMerge({
            reviewWrite,
            db: storeDb,
            agentId: storeAgentId,
            inputText: params.text,
            workspaceKey: storeCtx.workspaceKey,
            promote: row => !!promotionFor(row),
            onCommit({ mergedEntry }) {
              completeImport(mergedEntry.id);
              if (storeCtx.privateReview && promotionFor(mergedEntry)) {
                trackKnowledgePending(storeCtx.workspaceDir, promotionFor(mergedEntry), mergedEntry, storeCtx.workspaceKey);
              }
            },
            selectedCandidate: mergeCandidate,
            accessCtx: storeAccessCtx,
            replacementOwnerUserId: ownerUserId,
            workspaceDir: storeCtx?.workspaceDir,
            writeKey: durableMergeWriteKey({
              workspaceKey: storeWorkspaceKey,
              text: params.text,
              category,
              origin,
              importance,
              ttl: params.ttl && TTL_MAP[params.ttl] ? params.ttl : "",
              sourceUrl,
              evidenceQuote,
              scope,
              ownerUserId,
              validFrom: capturedValidFrom,
              validUntil: capturedValidUntil,
            }),
            prepareReplacement: async (authoritativeCandidate, replacementId) => {
              let mergeResult = null;
              if (hasMeaningfulDifference(authoritativeCandidate.text, params.text)) {
                host.logger.warn(`[memory-merge-safety] merge candidate has meaningful difference; storing separately: new ${describeText(params.text)} vs existing ${describeText(authoritativeCandidate.text)}`);
                addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "meaningful difference" });
              } else {
                try {
                  mergeResult = await Promise.race([
                    callMergeCheck(
                      authoritativeCandidate.text,
                      params.text,
                      mergingLlmCfg,
                      storeAgentId,
                      storeCtx.callContext,
                    ),
                    new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 30000)),
                  ]);
                } catch (mergeErr) {
                  host.logger.warn("memory-lancedb-namespaced: merge check skipped", {
                    errorClass: normalizedLlmErrorClass(mergeErr),
                  });
                }
              }
              if (checkDecisionConflict && authoritativeCandidate.storedBy && authoritativeCandidate.storedBy !== storeAgentId) {
                const mergeDecision = mergeResult?.merge === true ? "merged" : "stored_separately";
                appendConflictLog(storeCtx.workspaceDir, { schemaVersion: 2, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: storeAgentId, newText: params.text, existingMemoryId: authoritativeCandidate.id, existingAgentId: authoritativeCandidate.storedBy, existingText: authoritativeCandidate.text, score: mergeCandidate.score, category, mergeDecision });
              }
              const minLen = Math.min(authoritativeCandidate.text.length, params.text.length);
              if (!(mergeResult?.merge === true && mergeResult.mergedText && mergeResult.mergedText.length > minLen)) {
                return null;
              }
              if (!validateMergedTextPreservesFacts(authoritativeCandidate.text, params.text, mergeResult.mergedText)) {
                host.logger.warn(`[memory-merge-safety] LLM mergedText loses facts; aborting merge and storing separately: merged ${describeText(mergeResult.mergedText)}`);
                addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "LLM mergedText loses facts" });
                return null;
              }
              if (hasDisjointValidityWindows(authoritativeCandidate, { validFrom: capturedValidFrom, validUntil: capturedValidUntil })) {
                host.logger.warn(`[memory-merge-safety] disjoint validity windows; aborting merge and storing separately`);
                addTraceStoreDecision(trace, { action: "merge_aborted", memoryId: authoritativeCandidate.id, reason: "disjoint validity windows" });
                return null;
              }
              const mergedImportance = Math.max(importance, authoritativeCandidate.importance ?? 0.5);
              const mergedEmbedInput = prepareEmbeddingText(mergeResult.mergedText, embeddingCleanTextCfg);
              const mergedVector = await embeddings.embed(mergedEmbedInput.text, { agentId: storeAgentId });
              const mergedValidTime = combineValidTimeForMerge(authoritativeCandidate, { validFrom: capturedValidFrom, validUntil: capturedValidUntil });
              const criticalTypePatch = CRITICAL_TYPES.includes(authoritativeCandidate.type)
                ? { type: authoritativeCandidate.type, confirmed: isConfirmedValue(authoritativeCandidate.confirmed) }
                : {};
              const mergedEntry = applyDynamicsDefaults({ id: replacementId, text: mergeResult.mergedText, summary: generateSummary(mergeResult.mergedText, summaryMaxWords), origin, vector: mergedVector, importance: mergedImportance, category, createdAt: Date.now(), mergedFrom: JSON.stringify(durableMergeLineage(authoritativeCandidate)), expiresAt, ...ownershipFields, ...durableMergeEpistemicMetadata(authoritativeCandidate), ...criticalTypePatch, sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope, validFrom: mergedValidTime.validFrom, validUntil: mergedValidTime.validUntil, embeddingTextMode: mergedEmbedInput.mode, ...synthesisSensitivity([authoritativeCandidate, { sensitivity: classifySensitivityByRules(params.text).sensitivity }], mergeResult.mergedText, sensitivityStore) }, Date.now(), halfLifeOverrides, { flashbulbEncodingEnabled });
              return { mergedEntry, mergeResult, mergedImportance };
            },
          });
          if (durableMerge) {
            const { mergedEntry, authoritativeCandidate } = durableMerge;
            addTraceStoreDecision(trace, { action: "merge_allowed", memoryId: mergedEntry.id, reason: `merged_with:${authoritativeCandidate.id}` });
            return { content: [{ type: "text", text: `Memory merged [${category}|${origin}] (ID: ${mergedEntry.id})` }], details: { action: "merged", id: mergedEntry.id, decisionTrace: trace } };
          }
        }
      } else if (checkDecisionConflict) {
        try {
          const conflictCandidateRaw = await storeDb.findMergeCandidate(vector, mergingThreshold, duplicateThreshold);
          const conflictCandidate = candidateVisibleForStore(conflictCandidateRaw, memoryCtx) ? conflictCandidateRaw : null;
          if (conflictCandidate && conflictCandidate.entry.storedBy && conflictCandidate.entry.storedBy !== storeAgentId) {
            appendConflictLog(storeCtx.workspaceDir, { schemaVersion: 2, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: storeAgentId, newText: params.text, existingMemoryId: conflictCandidate.entry.id, existingAgentId: conflictCandidate.entry.storedBy, existingText: conflictCandidate.entry.text, score: conflictCandidate.score, category, mergeDecision: "no_merge_llm_call" });
          }
        } catch (_e) { await waitForTimeoutSettlement(_e); dbg(_e); }
      }

      // 3. Normal store
      const summary = generateSummary(params.text, summaryMaxWords);
      const entry = applyDynamicsDefaults({ id: reviewWrite?.pendingId || randomUUID(), text: params.text, summary, origin, vector, importance, category, createdAt: Date.now(), mergedFrom: "[]", expiresAt, ...ownershipFields, sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope, validFrom: capturedValidFrom, validUntil: capturedValidUntil, embeddingTextMode: storeEmbedInput.mode, sensitivity: classifySensitivityByRules(params.text).sensitivity, sensitivitySource: "rules", epistemicStatus: decideEpistemicStatusForCapture({ text: params.text, sourceMessageRole: "", origin, cutoffFailed: !epistemicCutoffBoot.ok }) }, Date.now(), halfLifeOverrides, { flashbulbEncodingEnabled });
      reviewWrite?.prepare(entry.id, null, entry);
      const storedId = await insertMemoryOnce(requestKey, storeDb, entry, () => {
        completeImport(entry.id);
        if (riCfg.enabled) {
          setImmediate(() => {
            const maintenance = pool.withWriteDb(storeAgentId, (maintenanceDb) =>
              applyRetroactiveInterference(maintenanceDb, entry, {
                threshold: riCfg.threshold ?? 0.65,
                multiplier: riCfg.multiplier ?? 0.9,
                maxAffected: riCfg.maxAffected ?? 5,
              }));
            return maintenance.catch((err) => {
              host.logger.warn(`[retroactive-interference] failed ${describeError(err)}`);
            });
          });
        }
        if (storeCtx.workspaceDir && !storeCtx.privateReview) appendCurationLog(storeCtx.workspaceDir, storeAgentId, { event: "memory.stored", timestamp: new Date().toISOString(), agentId: storeAgentId, memoryId: entry.id, textLength: params.text.length, category, origin, reason: "stored", relatedId: null });
        if (storeCtx.workspaceDir && !isUserBoundKnowledgeSource(entry)
            && shouldPromoteMemory(category, importance, importanceResult.factQuality, schicht15MinImportance)) {
          trackKnowledgePending(storeCtx.workspaceDir, { sourceAgent: storeAgentId, memoryId: entry.id, category, importance }, entry, storeCtx.workspaceKey);
        }
      });
      if (storedId !== entry.id) return { details: { action: "duplicate", id: storedId }, content: [{ type: "text", text: "Similar memory already exists." }] };
      addTraceStoreDecision(trace, { action: "stored_separately", memoryId: entry.id, reason: "stored" });
      return { content: [{ type: "text", text: `Memory stored [${category}|${origin}]: ${summary} (ID: ${entry.id})` }], details: { action: "stored", id: entry.id, decisionTrace: trace } };
      });
      });
    } catch (err) {
      if (receipt && err?.settlement) {
        late = waitForTimeoutSettlement(err);
        receipt.hold(late);
      }
      const isTombstone = err?.action === "tombstone_blocked" || err?.reason === "tombstone_blocked";
      const isPreInsertAbort = isTombstone || err?.preInsert === true || err?.stalePrepared === true || err?.code === "migration_switching";
      if (reservedId && !late && (!writeAttempted || isPreInsertAbort)) {
        const prior = readImport(binding, key);
        if (prior?.id === reservedId && prior.transaction === transaction && prior.status === "pending") {
          saveImport(binding, prior, "absent");
        }
      }
      if (storeCtx.privateReview && isTombstone) {
        return { details: { action: "tombstone_blocked" } };
      }
      return { content: [{ type: "text", text: `Memory store failed: ${String(err)}` }] };
    } finally {
      if (late) late.then(() => releaseJobLock(importLock), () => releaseJobLock(importLock));
      else releaseJobLock(importLock);
    }
  }

  // The cron handler used to call the discoverer without any policy, which
  // the policy layer rightly reads as "blocked", so scheduled discovery
  // never wrote a single link.
  const obsidianServiceMutationPolicy = (workspace, options = {}) =>
    serviceVaultPolicy(workspace, { ...options, baseDbPath, bridge: obsidianBridgeCfg, hostIdentity: () => hostIdentityOf(workspace.agentId) });

  // Chats switch the id of the agent's folder, which a vault entry need not share.
  const isVaultWorkspaceOff = ({ agentId, workspaceId }) => [workspaceId, hostIdentityOf(agentId)]
    .some((workspaceIdentity) => workspaceIdentity && isSwitchedOff(workspacePolicyGuard.automatic({ agentId, workspaceIdentity })));

  // Which of these memories are no longer active, with their row if it still exists.
  const findRemovedMemories = (agentId, ids) => pool.withAuthoritativeReadDb(agentId, (db) => db.findRemoved(ids));

  // One rule for every path that puts memories into a vault.
  const vaultFilter = ({ agentId, workspaceId }) => mirrorFilter({ agentId, workspaceId, workspaceAliases: memoryWorkspaceAliases });
  const findWithheldMemories = (workspace, ids) => pool.withAuthoritativeReadDb(workspace.agentId, (db) => db.findWithheld(ids, vaultFilter(workspace)));

  const bridgeService = obsidianBridgeEnabled
    ? createObsidianBridgeService(obsidianBridgeCfg, {
        baseDbPath,
        logger: host.logger,
        mirrorFilter: vaultFilter,
        loadLanceDbRecords: ({ workspace }) => pool.withAuthoritativeReadDb(safeAgentId(workspace.agentId), async (mirrorDb) => {
          const initialized = await mirrorDb.init();
          if (initialized === false) return [];
          const records = await mirrorDb.scanActive();
          if (!Array.isArray(records)) {
            throw new TypeError("Obsidian memory mirror scan must return an array");
          }
          return records;
        }),
        findRemovedMemories,
        mirrorArchiveDir: memoryOpsContext.archiveDir,
        mutationPolicyForWorkspace: obsidianServiceMutationPolicy,
        isWorkspaceOff: isVaultWorkspaceOff,
        canExpireReview: policy => workspacePolicyGuard.automatic(policy).allowed
          && !isVaultWorkspaceOff({ agentId: policy.agentId, workspaceId: policy.workspaceIdentity }),
        reviewAgentIds: () => {
          const config = host.runtime?.config?.current?.() || host.config();
          return config ? configuredAgentIds(config) : [];
        },
        reviewWorkspaceIdentity: async workspace => {
          const workspaceDir = (await host.workspaceDir(workspace.agentId)) ?? workspace.path;
          const { workspaceIdentity } = resolveMemoryRequestContext({
            agentId: workspace.agentId, workspaceDir,
          }, { workspaceAliases: memoryWorkspaceAliases, requireWorkspace: true });
          return { workspaceIdentity, workspaceDir };
        },
        inspectReviewWrite: async (item, policy) => {
          const evidence = await inspectReviewWrite(item, {
            agentId: policy.agentId, workspaceIdentity: policy.workspaceIdentity, workspaceAliases: memoryWorkspaceAliases,
          });
          if (typeof evidence !== "string") return "repair";
          // Expiry cannot release a reservation. Keep its owner's receipt
          // available for a command even if the prepared row is absent.
          const key = item.pendingWrite?.key;
          const prior = key && readImport(importPath(key), key);
          if (prior?.status === "pending" && ownsImport(item, prior)) return "repair";
          return evidence;
        },
        memoryStore: async ({ workspace, payload }) => {
          const memoryCtx = resolveMemoryRequestContext({
            agentId: workspace.agentId,
            workspaceDir: workspace.path,
          }, { workspaceAliases: memoryWorkspaceAliases });
          const result = await storeMemoryFromToolParams({ memoryCtx, workspaceDir: memoryCtx.workspaceDir }, payload);
          const text = result?.content?.[0]?.text || "";
          if (result?.error || text.startsWith("Memory store failed")) return { error: "store_failed" };
          return result;
        },
      })
    : null;

  const jobs = createJobRegistry({ host, jobsRoot: join(baseDbPath, "_jobs") });

  // `cfg.language` is always filled; only the raw value tells whether the operator chose one.
  const replyLanguage = (commandCtx) => resolveReplyLanguage(commandCtx, rawPluginConfig.language);
  const replyLocale = (commandCtx, memoryCtx) => {
    // A host command carries no workspaceDir; the resolved memory context does.
    const workspaceDir = memoryCtx?.workspaceDir || commandCtx?.workspaceDir;
    return { lang: replyLanguage(commandCtx), tone: pickTone(workspaceDir ? readSoulToneCached(workspaceDir) : null) };
  };
  const resolveCommandLocale = (commandCtx, memoryCtx) => {
    emitCommandRuntimeHook("onLocale", { commandCtx });
    return replyLocale(commandCtx, memoryCtx);
  };

  const parsePlur1busArgs = (commandCtx) => commandCtx.args?.trim().split(/\s+/).filter(Boolean) || [];
  const plur1busHelp = (mode = "quick", opts = {}) => ({
    text: mode === "advanced" ? t("plur1bus.help_advanced", opts) : t("plur1bus.help_quick", opts),
  });
  const obsidianActionNames = new Set([
    "conflicts",
    "cron",
    "dashboards",
    "evening",
    "evening-review",
    "morning",
    "morning-review",
    "review",
  ]);
  const resolveCronMemoryContext = async (commandCtx) => {
    const agentId = safeAgentId(commandCtx?.agentId || "default");
    // The OpenClaw runtime's resolver when the host has one (unchanged path);
    // otherwise the contract's HostServices.workspaceDir, so internal jobs run
    // on a host without an OpenClaw runtime (the harness scheduler, M1b-3).
    const resolver = host.runtime?.agent?.resolveAgentWorkspaceDir;
    const workspaceDir = typeof resolver === "function"
      ? await resolver(commandCtx?.config, agentId)
      : await host.workspaceDir(agentId);
    return resolveMemoryRequestContext({
      agentId,
      workspaceDir,
      channel: "cron",
      accountId: "cron",
    }, { workspaceAliases: memoryWorkspaceAliases });
  };
  // Chat command dispatch is deliberately deny-by-classification: a new
  // action must be added to one of these predicates before it may acquire
  // a store or other memory-bearing dependency.
  const SENSITIVE_READ_ACTIONS = new Set([
    "behavior", "curation", "doctor", "dreaming", "embeddings", "memory",
    "origin", "persona", "recall", "reminder", "reminders", "skills", "start",
    "state", "status", "temperament",
  ]);
  const isSensitiveChatRead = (actionKey, subKey) => {
    if (actionKey === "neo") return subKey === "workspaces";
    if (actionKey === "critical") return ["", "list"].includes(subKey);
    if (!SENSITIVE_READ_ACTIONS.has(actionKey)) return false;
    if (actionKey === "skills") return ["review", "list", "show", "host"].includes(subKey);
    if (actionKey === "reminder" || actionKey === "reminders") return ["", "list", "show", "help"].includes(subKey);
    if (actionKey === "memory") return !["promote", "demote", "prune", "tombstone", "disable-overlay", "supersede-overlay"].includes(subKey);
    if (actionKey === "behavior") return !["promote", "demote", "prune"].includes(subKey);
    return true;
  };
  const knownPlur1busActions = new Set([
    ...SENSITIVE_READ_ACTIONS, "setup", "enable", "disable", "forget", "correct",
    "internal", "migrate-legacy-shared", "neo", "critical", "level", "review-op",
  ]);
  // Pending-confirmation state, shared by the /plur1bus dispatcher and by
  // the user-facing command handlers registered further down. Both hold
  // the *same* two Map objects — a copy would split the nonce index from
  // the record store and silently break every confirmation round-trip.
  // They are declared here, above the first reader, rather than next to
  // the handlers: PR-03f evaluates the dispatcher's context object at
  // this point, and a `const` declared later is in its temporal dead zone.
  const confirmationStore = new Map();
  const confirmationIndex = new Map();
  const modelReview = createModelReview({
    cfg, baseDbPath, activeRoot: embeddingGenerationLayout.activeRoot, logger: host.logger,
    review: (...args) => reviewModelOperation(internals.toolContext, ...args),
  });
  const reviewButtons = createReviewButtons({
    cfg, baseDbPath, neoRoot, host, modelReview, pool, sharedMemoryPool, workspacePolicyGuard,
    // This private option is never populated by command text or Engine.runCommand.
    runMorningAction: (memoryCtx, morningAction, lang) => runPlur1busCommandWithIdentity(
      { ...memoryCtx, lang, senderId: memoryCtx.userId, args: "" },
      ["obsidian", "review", "quickapply", morningAction.bundleId],
      { morningAction, memoryCtx },
    ),
    createOwnerBoundNeoStore, createPartitionScopedDb, embeddings, runtimeScheduler, sensitivityStore,
  });
  const callCommandLlm = async (messages, llmCfg) => {
    emitCommandRuntimeHook("onLlmCallContext", llmCfg?.callContext);
    return callLlm(messages, llmCfg);
  };
  // The ten command bodies and auth/locale helpers the runner thunks live
  // in one shared object: adapter/openclaw/plugin.js fills it from
  // registerChatCommands()'s return value after this engine is built, and
  // the thunks below read it at command time (EngineInternals.commandBodies).
  const commandBodies = {};
  // The ten thunked keys below are filled in *after* this point (the
  // user-facing command bodies and their auth/locale helpers). The
  // runner only calls them at command time, so a lazy `(...args) =>`
  // wrapper keeps this object literal out of their temporal dead zone.
  // `resolveNeoHooksConfig` arrives as a host capability: the engine module
  // never sees the OpenClaw plugin handle.
  let canDispatchReminder;
  const runPlur1busCommandWithIdentity = createPlur1busCommandRunner({
    canDispatchReminder: (agentId, row) => canDispatchReminder?.(agentId, row),
    __pluginDir,
    contextWeightingCfg,
    sensitivityStore,
    modelReview,
    reviewButtons,
    experienceGate,
    afterthoughtLlmCfg,
    aggregateSkillMinerRuns,
    baseDbPath,
    sharedBaseDir: embeddingGenerationLayout.sharedBaseDir,
    memoryMaintenanceGate,
    callCommandLlm,
    callLlm,
    cfg,
    checkArgsLength: (...args) => commandBodies.checkArgsLength(...args),
    checkAuth: (...args) => commandBodies.checkAuth(...args),
    completePendingConfirmation,
    confirmationIndex,
    confirmationStore,
    conflictResolutionLlmCfg,
    conversationInsightsLlmCfg,
    createFeatureRoute,
    createOwnerBoundMemoryStore,
    createOwnerBoundNeoStore,
    createOwnerBoundTarget,
    createPartitionScopedDb,
    userReceipts,
    dbg,
    dreamEchoLlmCfg,
    dreamNarrativeCfg,
    dreamNarrativeLlmCfg,
    embeddings,
    emotionalPool,
    EMOTION_REFINE_DEADLINE_MS,
    EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES,
    EMOTION_REFINE_MAX_ROWS,
    EMOTION_REFINE_ROW_RETRY_MS,
    emotionRefineRowFailures,
    encodingCallLlm,
    episodeExtractionLlmCfg,
    findNeoRecord,
    flashbulbEncodingEnabled,
    formatJsonCommandResult,
    getFeatureCronsSetupHint,
    getNeoStore,
    host,
    isDestructiveAction,
    isSensitiveChatRead,
    jobs,
    // 7.27.0: the `/plur1bus media` branch reaches the media worker through this thunk (null without `mediaSpace.enabled`).
    getMediaWorker: () => mediaSpaceHandle?.worker?.() ?? null,
    knownPlur1busActions,
    legacyMigrationShutdown,
    memoryCompactionLlmCfg,
    memoryDbAdapter,
    memoryWorkspaceAliases,
    mergingEnabled,
    metaCognitionLlmReport,
    NEO_MANUAL_DRAIN_DEADLINE_MS,
    NEO_MANUAL_DRAIN_MAX_ITEMS,
    neoCfg,
    neoEmbeddingDrainImpact,
    neoEnabled,
    neoGlobalRecall,
    neoRequester,
    neoRoot,
    neoWorkspaceAliases,
    normalizedEmbeddingCfg,
    obsidianActionNames,
    obsidianBridgeCfg,
    obsidianServiceMutationPolicy,
    openClawSkillWorkshop,
    overlayAuditLlmCfg,
    parsePlur1busArgs,
    personaEvolveMinDaysBetween,
    personaEvolveMinOutcomes,
    personaMaxBullets,
    personaVoiceLlmCfg,
    plur1busHelp,
    pool,
    registeredObsidianCommandHandler,
    rememberNeoWorkspace,
    rememberPendingConfirmation,
    remPatternLlmCfg,
    resolveCommandLocale,
    resolveConfirmationIdentity,
    resolveCronMemoryContext,
    resolveDenialLocale: (...args) => commandBodies.resolveDenialLocale(...args),
    resolveEnvVars,
    resolveNeoHooksConfig: capabilities.resolveNeoHooksConfig ?? (() => ({})),
    resolveRegisteredMemoryContext: (...args) => commandBodies.resolveRegisteredMemoryContext(...args),
    resolveTemperamentName,
    runCorrectCommand: (...args) => commandBodies.runCorrectCommand(...args),
    runCriticalCommand: (...args) => commandBodies.runCriticalCommand(...args),
    runFeatureToggle: (...args) => commandBodies.runFeatureToggle(...args),
    runLevelCommand: (...args) => commandBodies.runLevelCommand(...args),
    runForgetCommand: (...args) => commandBodies.runForgetCommand(...args),
    runMemoryCommand: (...args) => commandBodies.runMemoryCommand(...args),
    runSemanticDiscoveryBatches,
    runStatusCommand: (...args) => commandBodies.runStatusCommand(...args),
    runtimeScheduler,
    selectSemanticDiscoveryWorkspaces,
    sharedMemoryPool,
    skillActivationDeps,
    skillLedgerDirsFor,
    skillMinerAutoApplyEffective,
    skillMinerAutoApplyEvidence,
    skillMinerAutoApplyMinConfidence,
    skillWorkshopSync,
    skillDefaultMutator,
    hostSkillWorkshopState,
    skillMinerCfg,
    skillMinerHostSyncEnabled,
    skillMinerHostSyncMinRefreshMs,
    skillMinerEnabled,
    skillMinerLlmCfg,
    storeMemoryFromToolParams,
    recoverReviewWrite,
    findRemovedMemories,
    findWithheldMemories,
    vaultFilter,
    archiveRemovedMirrors: (agentId) => bridgeService?.archiveRemovedMirrors({ agentId }),
    expireStaleReviews: bridgeService ? (agentId) => bridgeService.expireStaleReviews({ agentId }) : null,
    summarizeNeoStore,
    vectorDim,
    workspacePolicyGuard,
  });

  // ========================================================================
  // Auto-Recall: Memories before prompt build injecten
  // ========================================================================

  const resolveCommandLocaleRecall = replyLocale;

  // P0-1: Minimaler Maintenance-Pfad für interne/background Turns (Cron,
  // Heartbeat, Dreaming, Magic Messages). Führt Neo-Hook-Tracking und
  // GC-Purge durch, erzeugt aber KEINEN Recall-Context.
  function runMinimalBeforePromptMaintenance(event, ctx, { neoEnabled, gcEnabled }) {
    const agentId = ctx?.agentId;
    if (neoEnabled) {
      try {
        const neoStore = getNeoStore(ctx, event);
        writeNeoPatiently(neoStore, "recordHook", "before_prompt_build", {
          agentId: ctx?.agentId || "default",
          promptLength: event?.prompt?.length || 0,
          runner: event?.runner || event?.provider || "",
          skipped: true,
        }).catch((hookErr) => host.logger.debug?.(`plur1bus-neo: before_prompt_build hook record skipped: ${describeError(hookErr)}`));
      } catch (neoErr) {
        host.logger.warn(`plur1bus-neo: before_prompt_build maintenance tracking failed: ${describeError(neoErr)}`);
      }
    }
    // GC: purge expired memories (non-blocking, throttled on hot path)
    if (gcEnabled) {
      pool.withDb(agentId, (db) => db.purgeExpiredThrottled(host.logger)).catch((gcErr) => {
        host.logger.warn(`memory-lancedb-namespaced: GC purge on internal turn failed: ${describeError(gcErr)}`);
      });
    }
    return undefined;
  }

  // 7.27.0 media space (option): the module is imported on first use and only when `mediaSpace.enabled` is true in the raw config; an absent
  // block, an empty one or `enabled: false` import nothing and leave `internals` as it was. The media embedding identity comes from
  // `testOptions.mediaIdentityResolver` or the host capability `mediaEmbeddingIdentity`; without one every store access fails closed.
  let mediaSpacePromise = null;
  let mediaLifecyclePromise = null;
  let mediaWorker = null;
  // B1-13: once a media generation was switched the store is sealed for the writers of the worker and of the re-embedding until the next start
  // (Variant A). The state lives in this closure: `sealed()` and `builtEpoch()` never create the space, so they import nothing.
  let mediaSealedReason = null;
  let mediaSpaceInstance = null;
  const mediaShutdownHooks = [];
  const mediaSpaceHandle = cfg.mediaSpace?.enabled === true
    ? Object.freeze({
        /** @returns {Promise<object>} The media space of this engine (created on first call). */
        space: () => {
          mediaSpacePromise ??= import("../lib/media/space.js")
            .then(({ createMediaSpace }) => createMediaSpace({
              config: cfg.mediaSpace,
              baseDbPath,
              resolveIdentity: testOptions.mediaIdentityResolver ?? capabilities.mediaEmbeddingIdentity ?? (() => null),
              writeGate: (operation) => memoryMaintenanceGate.assertWritable(operation),
              logger: host.logger,
              PoolClass: EngineAgentDbPool,
              isSealed: () => mediaSealedReason,
            }))
            .then((created) => { mediaSpaceInstance = created; return created; })
            .catch((error) => { mediaSpacePromise = null; throw error; });
          return mediaSpacePromise;
        },
        /** @returns {Promise<object>} The media lifecycle (hard delete, retention, archive pruning; `lib/media/delete.js`), created on first call. */
        lifecycle: () => {
          mediaLifecyclePromise ??= import("../lib/media/delete.js")
            .then(({ createMediaLifecycle }) => createMediaLifecycle({
              getSpace: () => mediaSpaceHandle.space(), baseDbPath, logger: host.logger, textMemories: memoryWrite.textMemories,
              // A hard delete rewrites the media table: the media worker (B1-7) pauses for that agent meanwhile.
              withWorkerPaused: (agentId, fn) => (mediaWorker?.withPaused ? mediaWorker.withPaused(agentId, fn) : fn()),
            }))
            .catch((error) => { mediaLifecyclePromise = null; throw error; });
          return mediaLifecyclePromise;
        },
        /**
         * Gate of the media worker's write path only (throws `migration_switching` while a re-embedding holds the gate or the store is sealed).
         * Hard deletes and checks do not call it: they keep working on a sealed store.
         */
        assertWritable: (operation) => {
          memoryMaintenanceGate.assertWritable(operation);
          if (mediaSealedReason) {
            throw Object.assign(new Error(`PLUR1BUS media write "${String(operation).slice(0, 40)}" refused: the media store is sealed until the next start`), { code: "migration_switching", retryable: true });
          }
        },
        /** @param {string} [reason] Seal writing (worker, re-embedding) until the next start. Reads and hard deletes stay open. */
        seal: (reason = "sealed") => {
          mediaSealedReason = typeof reason === "string" && reason ? reason : "sealed";
          mediaSpaceInstance?.seal(mediaSealedReason);
        },
        /** @returns {boolean} Whether the media store is sealed. Does not create the space. */
        sealed: () => mediaSealedReason !== null,
        /** @returns {number|null} Epoch of the media room register this engine's store was built with; null before the space exists. Does not create the space. */
        builtEpoch: () => mediaSpaceInstance?.builtEpoch?.() ?? null,
        /** @returns {string|null} Key of the room this engine's store was built with; null before the space exists. Does not create the space. */
        builtRoom: () => mediaSpaceInstance?.builtRoom?.() ?? null,
        /** @returns {Promise<boolean>} True when the register names another room than the one this store was built with (the next start applies it). Does not create the space. */
        restartRequired: async () => {
          const built = mediaSpaceInstance?.builtEpoch?.() ?? null;
          if (built === null) return false;
          try {
            const { readRegister, roomKey } = await import("../lib/media/generation-register.js");
            const register = readRegister({ baseDbPath });
            // A discard bumps the epoch without changing what is served: compare the room (register present, generation, fingerprint), the epoch only where it is unknown.
            const room = mediaSpaceInstance?.builtRoom?.() ?? null;
            return room !== null ? roomKey(register) !== room : register.epoch !== built;
          } catch (error) {
            safeWarn(host.logger, "media.register.epoch", error);
            return false;
          }
        },
        /** The maintenance gate itself, for the media re-embedding's freeze (`lib/media/reembed-runtime.js`). */
        maintenanceGate: memoryMaintenanceGate,
        /** @param {() => Promise<unknown>} hook Runs first at shutdown (the media re-embedding runtime stops its job here). */
        addShutdownHook: (hook) => { if (typeof hook === "function") mediaShutdownHooks.push(hook); },
        /** @param {object|null} worker The media worker of the adapter (`engine/jobs/media-embed.js`); null unbinds it. */
        bindWorker: (worker) => { mediaWorker = worker ?? null; },
        /** @returns {object|null} The bound media worker, or null before it started. */
        worker: () => mediaWorker,
        /** Close the media space when it was created; nothing to do otherwise. */
        shutdown: async () => {
          mediaLifecyclePromise = null;
          for (const hook of mediaShutdownHooks.splice(0)) {
            try { await hook(); } catch (error) { safeWarn(host.logger, "media.shutdown-hook", error); }
          }
          // The worker writes through the pools below: it stops first (a no-op when the adapter handed it to a successor).
          const worker = mediaWorker;
          mediaWorker = null;
          await worker?.stop?.();
          const pending = mediaSpacePromise;
          if (!pending) return;
          mediaSpacePromise = null;
          mediaSpaceInstance = null;
          await (await pending).shutdown();
        },
      })
    : null;

  // The engine's close path. The OpenClaw adapter registers the same closer as
  // the host's runtime-lifecycle cleanup and gateway_stop handler
  // (registerGatewayShutdownServices), so every caller shares one promise.
  const closeResources = createResourceCloser({
    logger: host.logger,
    memoryDbAdapter,
    pool: {
      shutdown: async () => {
        legacyMigrationShutdown.abort();
        await pool.shutdown();
        await mediaSpaceHandle?.shutdown();
      },
    },
    sharedMemoryPool,
    clearTurnRoutes: clearInitializedTurnRoutes,
    flushMetrics,
    llmResultCache,
    scopedEmbeddingServer,
    embeddingServer: embeddingServing,
    embeddings,
    reranker,
    modelPreparationCoordinator,
    reembeddingCoordinator,
    localModelGeneration,
    neoWorker: neoWorkerLease,
    fragmentCompactor,
  });
  let closing = null;
  const closeEngine = (budgetMs) => {
    if (closing) return closing;
    modelReview.close();
    const budget = Number.isFinite(budgetMs) && budgetMs > 0 ? budgetMs : 30_000;
    // close() never rejects (final review m4): a resource that fails to
    // close is logged, and the engine is closed either way. The closer is
    // read from internals so a testOptions.internals override reaches it.
    // Operations already running are awaited first (E2 Task 3); new ones are
    // refused because `closing` is set synchronously below. Both steps stay
    // inside the budget race.
    if (sensitivityTimer) clearInterval(sensitivityTimer);
    let budgetTimer;
    closing = Promise.race([
      Promise.resolve()
        .then(() => memoryOpsContext.drain())
        .then(() => internals.closeResources())
        .catch((error) => { host.logger.warn(`plur1bus engine: close failed; the engine is closed anyway: ${describeError(error)}`); }),
      new Promise((resolve) => {
        budgetTimer = setTimeout(() => {
          host.logger.warn(`plur1bus engine: close exceeded ${budget} ms; resources still closing in the background`);
          resolve();
        }, budget);
        budgetTimer.unref?.();
      }),
    ]).finally(() => clearTimeout(budgetTimer));
    return closing;
  };

  // EngineInternals: the union of what the nine register-* contexts, the
  // memory capability and the skill-proposal listener read (derived with
  // tools/free-identifiers.mjs), plus the Engine surface's own members.
  const internals = {
    privateRetrievalStore,
    bindReminderDispatch(check) { canDispatchReminder = check; },
    decisionFilter,
    NEO_EMBED_TIMEOUT,
    NEO_HOOK_DRAIN_MARGIN_MS,
    NEO_HOOK_DRAIN_MIN_MS,
    NEO_RECALL_PRELUDE_LOG_MS,
    REPLY_OUTCOME_SYNC_LOG_MS,
    TTL_MAP,
    activeEmbeddingFingerprintId,
    adaptiveBudgetCfg,
    adaptiveWidthCfg,
    autoCapture,
    autoRecall,
    autoRecallMinScore,
    automaticWorkspacePolicyDecision,
    baseDbPath,
    bridgeService,
    candidateTopK,
    candidateVisibleForStore,
    canonicalEnabled,
    canonicalMaxItems,
    canonicalMinScore,
    captureSummaryLlmCfg,
    cfg,
    checkpointStore,
    classifyEmotionForStore,
    classifyHostIncognitoSession,
    closeEngine,
    closeResources,
    collectSkillWorkshopDashboard,
    commandBodies,
    reviewButtons,
    configuredObsidianWorkspaces,
    confirmationIndex,
    confirmationStore,
    controlHealth,
    conversationInsightsLlmCfg,
    coordinatesLocalModelGeneration,
    cronDirectDispatchReady,
    dashboardSkillAction,
    dedupEnabled,
    dedupJaccard,
    detachPostTurnWork,
    detectReactionsCapabilityCached,
    dimensions,
    dreamEchoLlmCfg,
    dreamNarrativeCfg,
    dreamNarrativeLlmCfg,
    duplicateThreshold,
    durableMergeEpistemicMetadata,
    durableMergeLineage,
    durableMergeWriteKey,
    embeddings,
    emitCommandRuntimeHook,
    emotionIntensityHalfLifeFactor,
    emotionalPool,
    experienceGate,
    jevEmotionRuntime,
    episodeExtractionLlmCfg,
    epistemicCutoffBoot,
    findSafeDuplicateForValidity,
    flashbulbEncodingEnabled,
    forgetThreshold,
    fragmentCompactor,
    gcEnabled,
    getMemoryTurnRoutes,
    getNeoStore,
    peekNeoStore,
    halfLifeOverrides,
    host,
    hostRoutingLoader,
    jobs,
    llmFailureRecorder,
    llmResultCache,
    markNeoRecallInjection,
    maxPromptMemories,
    memoryAccountTopology,
    memoryDbAdapter,
    memoryMaintenanceGate,
    createPartitionScopedDb,
    memoryOpsContext,
    memoryProposals,
    memoryImport,
    memoryRebind,
    memoryUnimport,
    memoryLink,
    memoryRead,
    memoryWrite,
    memoryTextContradictionLlmCfg,
    memoryWorkspaceAliases,
    mergingAutoApply,
    mergingEnabled,
    mergingLlmCfg,
    mergingThreshold,
    metaCognitionEnabled,
    metaCognitionIntervalMs,
    metaCognitionLlmReport,
    metaCognitionSessionThreshold,
    metaReflectionState,
    model,
    modelPreparationCoordinator,
    namespaceLayout,
    neoAgentEndBudgetMs,
    neoCfg,
    neoEmbeddingAutoDrainEnabled,
    neoEmbeddingDrainImpact,
    neoEmbeddingDrainMaxItems,
    neoEnabled,
    neoFormatOptions,
    neoGlobalRecall,
    neoPromptRecall,
    neoRequester,
    neoRoot,
    neoWorkerRuntime,
    neoWorkspaceAliases,
    normalizedEmbeddingCfg,
    obsidianBridgeCfg,
    obsidianBridgeEnabled,
    obsidianVaultsConfirmed,
    openClawSkillWorkshop,
    overlayLlmCfg,
    personaDirectiveMaxChars,
    personaVoiceLlmCfg,
    pool,
    queryRefinerEnabled,
    recallMinScore,
    recallQueryLlmCfg,
    reembeddingConfigMutationAvailable,
    reembeddingActiveFingerprint: () => activeEmbeddingFingerprint,
    reembeddingCoordinator,
    reembeddingDriver,
    reembeddingEgress,
    reembeddingEstimate,
    reembeddingLifecycle,
    reembeddingNeoSidecar,
    reembeddingStateStore,
    reembeddingSwitchRecovery,
    reembeddingSwitchRuntime,
    rememberNeoWorkspace,
    reminderAutoExtract,
    replyOutcomeDynamics,
    replyOutcomeEnabled,
    replyOutcomeMaxAgeMs,
    replyOutcomeMaxAssistantChars,
    replyOutcomeMaxFeedbackLogEntries,
    replyOutcomeMaxMemoryIds,
    replyOutcomeMaxOutcomeLogEntries,
    replyOutcomeMaxReplyChars,
    requiresActiveSharedModelOwner,
    rerankCandidates,
    reranker,
    rerankerCfg,
    resolveCommandLocale,
    resolveCommandLocaleRecall,
    resolveStoreScopeAccess,
    resolveTemperamentName,
    runMinimalBeforePromptMaintenance,
    runNeoGlobalSearch,
    runtimeScheduler,
    schicht15Enabled,
    schicht15LlmCfg,
    schicht15MaxPromotions,
    schicht15MinImportance,
    scopedEmbeddingServer,
    semanticCompressionCfg,
    semanticLensCfg,
    sessionWorkspaceKeys,
    sharedMemoryPool,
    skillActivationDeps,
    skillMinerHostSyncEnabled,
    skillWorkshopSync,
    skillDefaultMutator,
    hostSkillWorkshopState,
    hostSkillWorkshopEffectiveMode,
    skillLedgerDirForAgent,
    skillMinerEnabled,
    snapshotNeoMessages,
    snapshotNeoString,
    softBudgetFallback,
    softBudgetMs,
    summaryMaxWords,
    temporalContextEnabled,
    tombstoneMemoryWithAudit,
    traceCfg,
    traceEnabled,
    traceInPrompt,
    turnRouteState,
    vectorDim,
    wikiLlmCfg,
    withDurableMerge,
    recoverDuplicateAudit,
    storeMemoryFromToolParams,
    workspacePolicyGuard,
    workspacePolicyStore,
    runPlur1busCommand: runPlur1busCommandWithIdentity,
    // A member (not a captureContext extra) so a test can stand in for the
    // first post-store capture step (E4.1).
    runSpeakerProposalPipeline,
    ...(testOptions.internals ?? {}),
    embeddings,
    // 7.20.10: Auto-Recall-Regeln, Zustandsdatum, bereinigte Einbettung.
    embeddingCleanTextCfg,
    qualityWeightingCfg,
    volatileStateAnnotationCfg,
    // 7.21.2: Herkunftsgewichtung, Vertraulichkeit.
    contextWeightingCfg,
    sensitivityStore,
  };

  // Registration views (spec 3.1: views over EngineInternals are built once,
  // not per call). Each is the context the OpenClaw adapter used to assemble
  // inline for registerRecallHook / registerCaptureHook / registerMemoryTools;
  // the adapter now spreads these with its host handle, and the Engine
  // surface below builds its recall assembler, capture handler and tool
  // factory from the same objects. Members are read from `internals`, not
  // the local bindings, so testOptions.internals overrides reach both paths.
  const viewOf = (names, extra) => {
    const view = {};
    for (const name of names) {
      if (!Object.hasOwn(internals, name)) throw new Error(`EngineInternals has no ${name}`);
      view[name] = internals[name];
    }
    return Object.freeze({ ...view, ...extra });
  };
  const recallContextNames = [
    "NEO_EMBED_TIMEOUT",
    "NEO_RECALL_PRELUDE_LOG_MS",
    "adaptiveBudgetCfg",
    "adaptiveWidthCfg",
    "autoRecallMinScore",
    "automaticWorkspacePolicyDecision",
    "candidateTopK",
    "canonicalEnabled",
    "canonicalMaxItems",
    "canonicalMinScore",
    "cfg",
    "checkpointStore",
    "dedupEnabled",
    "dedupJaccard",
    "detectReactionsCapabilityCached",
    "embeddings",
    "emotionalPool",
    "decisionFilter",
    "experienceGate",
    "jevEmotionRuntime",
    "gcEnabled",
    "getMemoryTurnRoutes",
    "getNeoStore",
    "host",
    "hostRoutingLoader",
    "markNeoRecallInjection",
    "maxPromptMemories",
    "memoryAccountTopology",
    "memoryTextContradictionLlmCfg",
    "memoryWorkspaceAliases",
    "mergingEnabled",
    "namespaceLayout",
    "neoEnabled",
    "neoFormatOptions",
    "neoGlobalRecall",
    "neoPromptRecall",
    "neoRequester",
    "neoWorkerRuntime",
    "overlayLlmCfg",
    "peekNeoStore",
    "personaDirectiveMaxChars",
    "personaVoiceLlmCfg",
    "pool",
    "queryRefinerEnabled",
    "recallQueryLlmCfg",
    "replyOutcomeDynamics",
    "replyOutcomeEnabled",
    "replyOutcomeMaxAssistantChars",
    "replyOutcomeMaxMemoryIds",
    "rerankCandidates",
    "reranker",
    "rerankerCfg",
    "resolveCommandLocaleRecall",
    "runMinimalBeforePromptMaintenance",
    "runNeoGlobalSearch",
    "runtimeScheduler",
    "schicht15Enabled",
    "semanticCompressionCfg",
    "semanticLensCfg",
    "baseDbPath",
    "sharedMemoryPool",
    "skillLedgerDirForAgent",
    "skillMinerEnabled",
    "softBudgetFallback",
    "softBudgetMs",
    "summaryMaxWords",
    "temporalContextEnabled",
    "traceCfg",
    "traceEnabled",
    "traceInPrompt",
    "workspacePolicyGuard",
    "embeddingCleanTextCfg",
    "qualityWeightingCfg",
    "volatileStateAnnotationCfg",
    "contextWeightingCfg",
    "sensitivityStore",
  ];
  const scheduleUserLedger = createUserLedgerMaintenance({
    userReceipts,
    runtimeScheduler, workspacePolicyGuard, sharedMemoryPool, pool, createPartitionScopedDb, detachPostTurnWork, logger: host.logger,
  });
  const recallContextExtras = {
    scheduleUserLedger,
    createOwnerBoundNeoStore,
    MAX_PROMPT_REPLY_OUTCOME_READ_BYTES,
    buildMaintenanceNudges,
    callLlm,
    dbg,
    makeQuerySummarizer,
    normalizeBoundedRecallInteger,
    normalizedLlmErrorClass,
    resolveRuntimeRecallBudget,
    runMergedNamespaceRecall,
  };
  // The warm-only path (E5 Task 9) is built from the same members as the
  // assembler, which reaches it as recallContext.warmRecallPath.
  internals.warmRecallPath ??= createWarmRecallPath(viewOf(recallContextNames, recallContextExtras));
  internals.recallContext ??= viewOf([...recallContextNames, "warmRecallPath"], recallContextExtras);
  internals.captureContext ??= viewOf([
    "NEO_HOOK_DRAIN_MARGIN_MS",
    "NEO_HOOK_DRAIN_MIN_MS",
    "baseDbPath",
    "captureSummaryLlmCfg",
    "cfg",
    "checkpointStore",
    "classifyEmotionForStore",
    "classifyHostIncognitoSession",
    "conversationInsightsLlmCfg",
    "detachPostTurnWork",
    "dreamEchoLlmCfg",
    "dreamNarrativeCfg",
    "dreamNarrativeLlmCfg",
    "duplicateThreshold",
    "embeddings",
    "emotionIntensityHalfLifeFactor",
    "embeddingCleanTextCfg",
    "emotionalPool",
    "episodeExtractionLlmCfg",
    "epistemicCutoffBoot",
    "experienceGate",
    "flashbulbEncodingEnabled",
    "getNeoStore",
    "halfLifeOverrides",
    "host",
    "jobs",
    "memoryWorkspaceAliases",
    "mergingEnabled",
    "metaCognitionEnabled",
    "metaCognitionIntervalMs",
    "metaCognitionLlmReport",
    "metaCognitionSessionThreshold",
    "metaReflectionState",
    "neoAgentEndBudgetMs",
    "neoCfg",
    "neoEmbeddingAutoDrainEnabled",
    "neoEmbeddingDrainImpact",
    "neoEmbeddingDrainMaxItems",
    "neoEnabled",
    "neoRoot",
    "neoWorkerRuntime",
    "neoWorkspaceAliases",
    "personaVoiceLlmCfg",
    "pool",
    "rememberNeoWorkspace",
    "reminderAutoExtract",
    "resolveTemperamentName",
    "runSpeakerProposalPipeline",
    "runtimeScheduler",
    "skillMinerEnabled",
    "snapshotNeoMessages",
    "snapshotNeoString",
    "summaryMaxWords",
    "vectorDim",
    "workspacePolicyGuard",
  ], {
    retrievalStoresFor: ctx => buildRemPartitions(ctx).map(createOwnerBoundNeoStore),
    EPISODED_TURN_ID_MEMORY,
    MAX_POSTPROCESSING_RETRIES,
    callLlm,
    generateSummary,
    summarizeForCapture,
    textSuggestsGroupOrigin,
    waitForTimeoutSettlement,
    // Keep per-row commit ordering when a test injects a per-row classifyEmotionForStore fault hook (E4.3).
    useStoreBatch: typeof testOptions.internals?.classifyEmotionForStore !== "function",
  });
  internals.toolContext ??= viewOf([
    "TTL_MAP",
    "decisionFilter",
    "experienceGate",
    "adaptiveBudgetCfg",
    "adaptiveWidthCfg",
    "baseDbPath",
    "candidateTopK",
    "candidateVisibleForStore",
    "canonicalEnabled",
    "canonicalMaxItems",
    "canonicalMinScore",
    "cfg",
    "classifyEmotionForStore",
    "dedupEnabled",
    "dedupJaccard",
    "duplicateThreshold",
    "durableMergeEpistemicMetadata",
    "durableMergeLineage",
    "durableMergeWriteKey",
    "embeddingCleanTextCfg",
    "embeddings",
    "emotionIntensityHalfLifeFactor",
    "emotionalPool",
    "epistemicCutoffBoot",
    "findSafeDuplicateForValidity",
    "flashbulbEncodingEnabled",
    "forgetThreshold",
    "getNeoStore",
    "halfLifeOverrides",
    "host",
    "maxPromptMemories",
    "memoryWorkspaceAliases",
    "mergingAutoApply",
    "mergingEnabled",
    "mergingLlmCfg",
    "mergingThreshold",
    "namespaceLayout",
    "pool",
    "queryRefinerEnabled",
    "recallMinScore",
    "recallQueryLlmCfg",
    "rerankCandidates",
    "reranker",
    "rerankerCfg",
    "resolveStoreScopeAccess",
    "runtimeScheduler",
    "schicht15Enabled",
    "schicht15LlmCfg",
    "schicht15MaxPromotions",
    "schicht15MinImportance",
    "sharedMemoryPool",
    "softBudgetFallback",
    "softBudgetMs",
    "summaryMaxWords",
    "tombstoneMemoryWithAudit",
    "traceCfg",
    "traceEnabled",
    "withDurableMerge",
    "recoverDuplicateAudit",
    "workspacePolicyGuard",
    "contextWeightingCfg",
    "sensitivityStore",
  ], {
    forgetLinkedMedia: internals.memoryWrite.forgetLinkedMedia,
    previewLinkedMedia: internals.memoryWrite.previewLinkedMedia,
    KNOWLEDGE_LOCK_FILE,
    scheduleUserLedger,
    createOwnerBoundNeoStore,
    modelReview,
    reviewButtons,
    appendConflictLog,
    appendCurationLog,
    callLlm,
    callMergeCheck,
    dbg,
    formatKnownValidityLabel,
    generateSummary,
    makeQuerySummarizer,
    normalizeBoundedRecallInteger,
    normalizedLlmErrorClass,
    readKnowledgePendingSnapshot,
    removeKnowledgePending,
    resolveRuntimeRecallBudget,
    runMergedNamespaceRecall,
    trackKnowledgePending,
  });
  // The capture handler is built at most once: createTurnCapture binds the
  // light-dream job owner when it runs, and a second call would throw. It is
  // built lazily — by the adapter's registerCaptureHook (only when autoCapture
  // is on, as before) or by the first Engine.capture() — so an engine that
  // never captures leaves light-dream unowned exactly as before. The recall
  // assembler and the tool factory have no construction-time side effect;
  // they are lazy only so an adapter-only engine never builds them.
  let captureTurnHandler = null;
  let engineRecallTurn = null;
  let memoryToolFactory = null;
  internals.getCaptureTurn ??= () => (captureTurnHandler ??= createTurnCapture(internals.captureContext));
  internals.getToolFactory ??= () => (memoryToolFactory ??= createMemoryTools(internals.toolContext));
  // Engine.recall always passes its memoryCtx, so its assembler needs no turn
  // resolver; the adapter builds its own with the host's (register-recall-hook.js).
  const getRecallTurn = (rerankerMode) => {
    if (rerankerMode !== "off") return (engineRecallTurn ??= createPromptContextAssembler(internals.recallContext));
    // Own immutable context: neither the configured provider nor the scheduler is replaced.
    // Timeout fallback caches must not cross between configured and bypassed ranking.
    const scheduler = internals.recallContext.runtimeScheduler;
    const context = { ...internals.recallContext, reranker: null, runtimeScheduler: {
      ...scheduler,
      runRecall: (request, work) => scheduler.runRecall({ ...request, cacheKey: request.cacheKey ? JSON.stringify(["reranker-off", request.cacheKey]) : "" }, work),
    } };
    context.warmRecallPath = createWarmRecallPath(context);
    return createPromptContextAssembler(context);
  };

  const clock = () => (typeof host.clock === "function" ? host.clock() : Date.now());
  // Results reach callers and hosts: no raw message (paths, ids, memory text).
  // Fixed internal codes stay readable; anything else is class + length + hash.
  const detailOf = (error) => describeError(error);
  const notInM1b1 = (name) => async () => {
    throw new Error(`${name} is not available in M1b-1`);
  };
  const openedAgents = new Set();
  // Q3 (E4 Task 5): a journal replay of a turn already captured answers
  // `duplicate-turn` before the capture pipeline runs (no second summary,
  // row or meta-reflection session count), across restarts too.
  const replayGuard = createTurnReplayGuard({ root: join(baseDbPath, "_capture-turns"), clock, logger: host.logger });
  const channels = createChannelRegistry();
  let toolSpecs = null;

  // EmbeddingService over the engine's provider and reranker.
  const embeddingProbe = createEmbeddingProbe({
    getEmbeddings: () => defaultEmbeddings,
    getIdentity: () => embeddingService.identities()[0],
    logger: host.logger,
    clock,
  });
  internals.embeddingProbe = embeddingProbe;
  internals.embeddingServing = embeddingServing;
  const embeddingService = Object.freeze({
    async embed(texts, o = {}) {
      const requestedId = o.identity?.space ? identityId(o.identity.space) : o.identity?.fingerprintId;
      const provider = !requestedId || requestedId === internals.activeEmbeddingFingerprintId || (legacyGenerationSelection && requestedId === legacyFingerprintId)
        ? defaultEmbeddings : identityProviders.get(requestedId);
      if (!provider) throw Object.assign(new Error("no embedder for requested identity"), { code: "EMBEDDER_UNAVAILABLE" });
      const method = o.kind === "query" ? "embedQuery" : "embedPassage";
      const vectors = await Promise.all(texts.map((text) => provider[method](text, { signal: o.signal })));
      return vectors.map((vector) => Float32Array.from(vector));
    },
    rerank: (query, docs, o = {}) => (internals.reranker
      ? internals.reranker.rerank(query, docs, o.topN, { signal: o.signal })
      : Promise.resolve([])),
    probe: async (opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => embeddingProbe.probe(opts)); },
    identities: () => [Object.freeze({
      fingerprintId: internals.activeEmbeddingFingerprintId,
      provider: internals.normalizedEmbeddingCfg.provider,
      model: internals.normalizedEmbeddingCfg.model || internals.model,
      dimensions: internals.vectorDim,
      space: defaultIdentity,
    }), ...identityRoutes.filter((route, index, all) => identityId(route.identity) !== identityId(defaultIdentity) && all.findIndex(item => identityId(item.identity) === identityId(route.identity)) === index).map(route => Object.freeze({
      fingerprintId: identityId(route.identity), provider: route.identity.provider, model: route.identity.model, dimensions: route.identity.dimension, space: route.identity,
    }))],
    // Not tracked: embeddingServing.shutdown() (run by close) waits for the serve chain.
    serve: async (address) => { assertMemoryOpen(); return embeddingServing.serve(address); },
  });

  // ModelsService (1.8.0, E4 Task 3): embedder and reranker readiness, and
  // Engine.models.warm() as the warm-up entry point.
  const getReranker = () => internals.reranker ?? null;
  const getRerankerProvider = () => (internals.reranker ? (internals.rerankerCfg?.provider ?? null) : null);
  const rerankerProbe = createRerankerProbe({ getReranker, logger: host.logger, clock });
  const modelsService = createModelsService({
    embeddingProbe,
    rerankerProbe,
    getIdentity: () => embeddingService.identities()[0],
    getReranker,
    getRerankerProvider,
  });
  internals.rerankerProbe = rerankerProbe;
  internals.modelsService = modelsService;
  if (mediaSpaceHandle) internals.mediaSpace = mediaSpaceHandle;

  // StatusReporter (1.8.0, E4 Task 4): Engine.status() delegates to it —
  // ledger-derived job health, model readiness, an optional host journal
  // backlog, and shared-memory support, never rejecting.
  const statusReporter = createStatusReporter({
    jobs: internals.jobs,
    models: modelsService,
    getIdentity: () => embeddingService.identities()[0],
    sharedMemoryPool: internals.sharedMemoryPool,
    storeMigrator,
    expectedSchema: STORE_SCHEMA_VERSION,
    openedAgents,
    host,
    contract: "1.19.0",
  });
  internals.statusReporter = statusReporter;

  // AdminOps.obsidian (1.6.0, E2 Task 7): host-neutral vault detect/prepare/confirm,
  // explicit paths only, no host runtime. Reuses the same MemoryOps opsContext
  // (fail-closed principal/agent resolution) and the engine's existing
  // confirmationStore Map (the one the /plur1bus dispatcher and its command
  // handlers already share) — no second confirmation mechanism.
  const obsidianOps = createObsidianOps({
    opsContext: memoryOpsContext,
    baseDbPath,
    confirmationStore,
    getObsidianBridgeConfig: () => cfg.obsidianBridge || {},
    logger: host.logger,
  });

  // AdminOps: the existing coordinators behind the contract's method names;
  // an operation with no engine-side implementation yet rejects.
  // share/forget (1.6.0, deprecated) are aliases of Engine.memory.share/forget —
  // same code path as engine.memory below, not a second implementation.
  const adminOps = Object.freeze({
    share: async (id, target, p, a, opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryWrite.share(id, target, p, a, opts)); },
    forget: async (id, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryWrite.forget(id, p, a)); },
    reembedding: Object.freeze({
      plan: (...args) => internals.reembeddingCoordinator.plan(...args),
      apply: (...args) => internals.reembeddingCoordinator.apply(...args),
      resume: (...args) => internals.reembeddingCoordinator.resume(...args),
      // 1.17.0: validating → ready_to_switch (generation check and semantic recall probe); the switch stays the host's.
      validate: (...args) => internals.reembeddingCoordinator.validate(...args),
      status: (...args) => internals.reembeddingCoordinator.status(...args),
      rollback: (...args) => (internals.reembeddingSwitchRuntime
        ? internals.reembeddingSwitchRuntime.planManualRollback(...args)
        : notInM1b1("admin.reembedding.rollback without host config mutation")()),
      switch: (...args) => (internals.reembeddingSwitchRuntime
        ? internals.reembeddingSwitchRuntime.switchGeneration(...args)
        : notInM1b1("admin.reembedding.switch without host config mutation")()),
      // 1.18.0 (7.27.0): background copy driver, lifecycle, estimate, Neo sidecar and switch rollback. All explicit admin
      // calls; nothing here starts on its own.
      driver: Object.freeze({
        start: (...args) => internals.reembeddingDriver.start(...args),
        pause: (...args) => internals.reembeddingDriver.pause(...args),
        status: (...args) => internals.reembeddingDriver.status(...args),
      }),
      cancel: (...args) => internals.reembeddingLifecycle.cancel(...args),
      discard: (...args) => internals.reembeddingLifecycle.discard(...args),
      cleanup: (...args) => internals.reembeddingLifecycle.cleanup(...args),
      reissueToken: (...args) => internals.reembeddingLifecycle.reissueToken(...args),
      rollbackSwitch: (...args) => (internals.reembeddingSwitchRuntime?.rollbackSwitch
        ? internals.reembeddingSwitchRuntime.rollbackSwitch(...args)
        : notInM1b1("admin.reembedding.rollbackSwitch without host config mutation")()),
      estimate: (...args) => internals.reembeddingEstimate(...args),
      neo: Object.freeze({
        scan: (...args) => internals.reembeddingNeoSidecar.scan(...args),
        start: (...args) => internals.reembeddingNeoSidecar.start(...args),
        pause: (...args) => internals.reembeddingNeoSidecar.pause(...args),
        skip: (...args) => internals.reembeddingNeoSidecar.skip(...args),
        status: (...args) => internals.reembeddingNeoSidecar.status(...args),
      }),
    }),
    workspacePolicy: Object.freeze({
      get: async (...args) => internals.workspacePolicyStore.get(...args),
      list: async (...args) => internals.workspacePolicyStore.list(...args),
      set: async (...args) => internals.workspacePolicyStore.set(...args),
    }),
    obsidian: Object.freeze({
      detect: async (...args) => { assertMemoryOpen(); return memoryOpsContext.track(() => obsidianOps.detect(...args)); },
      prepare: async (...args) => { assertMemoryOpen(); return memoryOpsContext.track(() => obsidianOps.prepare(...args)); },
      confirm: async (...args) => { assertMemoryOpen(); return memoryOpsContext.track(() => obsidianOps.confirm(...args)); },
    }),
    migrate: async (from, to) => { assertMemoryOpen(); return memoryOpsContext.track(() => storeMigrator.migrate(from, to)); },
  });
  internals.embeddingService = embeddingService;
  internals.adminOps = adminOps;

  // What recall/capture answer once close() was called (final review m4).
  const ENGINE_CLOSED = Object.freeze({ reason: "engine-closed", detail: "engine closed" });
  const assertMemoryOpen = () => {
    if (closing) throw memoryOpError("storage", "engine is closed");
  };

  // The Engine (types/engine.d.ts, contract 1.19.0).
  const storeAdopt = createStoreAdopt({
    baseDbPath,
    pool,
    embeddings,
    getIdentity: () => embeddingService.identities()[0],
    vectorDim,
    host,
    logger: host.logger,
    expectedSchema: STORE_SCHEMA_VERSION,
    AgentDbPool: EngineAgentDbPool,
  });
  internals.storeAdopt = storeAdopt;
  const engine = {
    contract: "1.19.0",
    // 1.16.0: feature flags a harness can test instead of parsing the contract version.
    capabilities: ENGINE_CAPABILITIES,
    async open(agentId) {
      const id = safeAgentId(agentId);
      await internals.pool.withDb(id, (db) => db.init());
      openedAgents.add(id);
      return { agentId: id, close: async () => { openedAgents.delete(id); } };
    },
    close: ({ budgetMs } = {}) => internals.closeEngine(budgetMs),
    status: () => statusReporter.status(),
    systemSupplement: () => buildSystemSupplement({ neoEnabled: internals.neoEnabled }),
    /**
     * Recall with an optional call-local reranker override; omission preserves configured behavior.
     * @param {object} q Existing RecallQuery.
     * @param {{reranker?: "on"|"off"}} [opts]
     * @returns {Promise<object>} RecallResult.
     */
    async recall(q, opts) {
      const rerankerMode = opts?.reranker;
      // The recall clock starts here (E5 Task 8): timing.totalMs and the soft
      // budget count from the call, not from the store read.
      const startedAt = Date.now();
      if (closing) return recallResult({ degraded: { ...ENGINE_CLOSED, capability: "recall" } });
      if (!(q?.signal instanceof AbortSignal)) {
        return recallResult({ degraded: { reason: "invalid-query", capability: "recall", detail: "signal is required" } });
      }
      try {
        const agentId = safeAgentId(q.principal?.agentId);
        const workspaceDir = await host.workspaceDir(agentId);
        const memoryCtx = memoryContextFromPrincipal(q.principal, { workspaceDir, workspaceAliases: internals.memoryWorkspaceAliases, logger: host.logger });
        const query = String(q.query ?? "");
        const event = { prompt: query, messages: [{ role: "user", content: query }], ...(q.compactedAt ? { compactedAt: q.compactedAt } : {}) };
        // The assembler itself emits `recall.completed` (with `timing`) once
        // per scheduled recall — do not emit it again here, or every
        // `Engine.recall` call would double the event the adapter's own
        // registered hook already produces through the same assembler.
        // warmOnly (E5 Task 9): the read-only heavy path, see
        // engine/recall/warm-recall-path.js.
        const result = (await getRecallTurn(rerankerMode)(event, { agentId, workspaceDir }, { signal: q.signal, memoryCtx, agentContext: q.agent, startedAt, warmOnly: q.warmOnly === true })) ?? recallResult();
        return rerankerMode === "on" && !internals.recallContext.reranker
          ? { ...result, diagnostics: [{ feature: "reranker", reason: "reranker-not-configured", fallback: "unreranked" }] }
          : result;
      } catch (error) {
        // An abort that lands before the assembler runs (e.g. during
        // host.workspaceDir) is still an abort, not a bad query.
        return recallResult({ degraded: { reason: q.signal.aborted ? "aborted" : "invalid-query", capability: "recall", detail: detailOf(error) } });
      }
    },
    /**
     * Return a non-blocking capture handle with snapshotted call-local post-turn scheduling options.
     * @param {object} t Existing TurnRecord.
     * @param {{deferPostTurnLlm?: boolean}} [opts]
     * @returns {object} Immediate CaptureHandle.
     */
    capture(t, opts) {
      const deferPostTurnLlm = opts?.deferPostTurnLlm;
      const deferFallback = deferPostTurnLlm === true && host.capabilities?.postTurnRefineScheduled !== true;
      const controller = new AbortController();
      const signal = t?.signal instanceof AbortSignal ? AbortSignal.any([t.signal, controller.signal]) : controller.signal;
      const acceptedAt = clock();
      const work = (async () => {
        if (closing) return { stored: 0, skipped: 1, reason: ENGINE_CLOSED.reason };
        if (t?.incognito !== false) return { stored: 0, skipped: 1, reason: "incognito" };
        const agentId = safeAgentId(t.agentId);
        // The turn's agent and its principal's agent must agree: the queue is
        // keyed by one and the stores are scoped by the other.
        if (t.principal?.agentId !== agentId) return { stored: 0, skipped: 1, reason: "principal-agent-mismatch" };
        // Recorded once the pipeline's rows settled cleanly (onRowsSettled,
        // E4.1), or else when the result carries no `reason`. The pipeline
        // announces its row ids before the first write and removes the rows
        // of an earlier, never-settled capture of this turn (E4.3).
        return replayGuard.run(agentId, turnKeyOf(t), async (onRowsSettled, { staleRowIds, onRowsPlanned, onRowsKept }) => {
          const workspaceDir = await host.workspaceDir(agentId);
          const memoryCtx = memoryContextFromPrincipal(t.principal, { workspaceDir, sessionKey: t.sessionKey, workspaceAliases: internals.memoryWorkspaceAliases, logger: host.logger });
          // TurnRecord.incognito === false is the host's own classification:
          // the host routing classifier is not consulted again (a host without
          // routing would otherwise store nothing for a keyed session).
          const report = { stored: 0, skipped: 0 };
          const outcome = await internals.getCaptureTurn()(
            { messages: t.messages, success: true, runId: t.runId, sessionKey: t.sessionKey },
            { agentId, workspaceDir, sessionKey: t.sessionKey },
            { memoryCtx, agentContext: t.agent, signal, incognitoClassified: true, ...(typeof deferPostTurnLlm === "boolean" ? { deferPostTurnLlm } : {}), report, onRowsSettled, staleRowIds, onRowsPlanned, onRowsKept },
          );
          if (outcome?.ok) {
            // The scheduler reports ok once the worker settled; the pipeline
            // itself swallows an abort or a failed item and says so in
            // `report.incomplete` — such a capture carries a reason, so it is
            // not recorded and its replay is captured.
            if (report.incomplete) {
              return { stored: report.stored, skipped: report.stored > 0 ? report.skipped : Math.max(1, report.skipped), reason: report.incomplete };
            }
            return { stored: report.stored, skipped: report.skipped };
          }
          return { stored: 0, skipped: 1, reason: outcome?.reason ?? (outcome?.aborted ? "aborted" : "not_captured") };
        }, { signal });
      })().catch((error) => ({ stored: 0, skipped: 1, reason: detailOf(error) }));
      const done = deferFallback ? (async () => ({ ...await work, diagnostics: [{ feature: "postTurnLlm", reason: "post-turn-refine-unscheduled", fallback: "inline" }] }))() : work;
      return { id: randomUUID(), acceptedAt, done, abort: (reason) => controller.abort(reason) };
    },
    async checkpoint(agentId, reason) {
      return internals.checkpointStore.checkpoint(safeAgentId(agentId), reason);
    },
    get tools() {
      // The five specs do not depend on who asks: they are read once from a
      // describe-only tool context (the engine's own state directory as the
      // workspace), and nothing built here is ever executed.
      toolSpecs ??= Object.freeze(internals.getToolFactory()({ agentId: "default", workspaceDir: host.stateDir })
        .map(({ name, description, parameters }) => Object.freeze({ name, description, parameters })));
      return toolSpecs;
    },
    commands: Object.freeze([Object.freeze({ name: "plur1bus", description: "PLUR1BUS memory commands", acceptsArgs: true })]),
    async runCommand(name, args, principalIn, agentIn) {
      if (name !== "plur1bus") {
        return { text: `command not available on this host: ${String(name).slice(0, 64)}`, details: { reason: "unknown-command" } };
      }
      // The six user-facing command bodies and their auth/locale helpers are
      // still built by the OpenClaw adapter (register-commands.js) and handed
      // over through commandBodies; on a host without that surface the
      // dispatcher's first call would be a TypeError.
      if (typeof internals.commandBodies.checkArgsLength !== "function") {
        return {
          text: "PLUR1BUS commands are not available on this host.",
          details: { reason: "commands-unavailable", capability: "commands" },
        };
      }
      try {
        const agentId = safeAgentId(principalIn?.agentId);
        const workspaceDir = await host.workspaceDir(agentId);
        const memoryCtx = memoryContextFromPrincipal(principalIn, { workspaceDir, workspaceAliases: internals.memoryWorkspaceAliases, logger: host.logger });
        return await internals.runPlur1busCommand(
          { agentId, args: String(args ?? ""), channel: principalIn.channel, accountId: principalIn.accountId, chatId: principalIn.chat?.id, workspaceDir, config: host.config() },
          [],
          // A host that names no AgentContext is not a person typing: fail closed
          // so a behaviour-changing action is refused instead of defaulting to "user".
          { agentContext: agentIn ?? { origin: "system", background: true }, memoryCtx },
        );
      } catch (error) {
        return { text: "PLUR1BUS command failed.", details: { reason: "command-failed", detail: detailOf(error) } };
      }
    },
    jobs: Object.freeze({
      list: () => internals.jobs.list(),
      // Only the contract's options reach the registry: a host cannot inject
      // the registry-internal `input`/`preSkip`. `signal` is observed before
      // start only; `dryRun` comes back skipped/dry_run_unsupported.
      run: async (name, agentId, opts = {}) => {
        if (closing) throw new Error("engine closed");
        return internals.jobs.run(name, agentId, {
          trigger: opts?.trigger ?? "harness",
          ...(opts?.signal instanceof AbortSignal ? { signal: opts.signal } : {}),
          ...(opts?.dryRun === true ? { dryRun: true } : {}),
        });
      },
      history: (agentId, opts = {}) => internals.jobs.history(agentId, opts),
    }),
    embedding: embeddingService,
    models: Object.freeze({
      status: () => modelsService.status(),
      warm: async (opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => modelsService.warm(opts)); },
    }),
    admin: adminOps,
    stores: Object.freeze({
      adopt: async (req) => { assertMemoryOpen(); return memoryOpsContext.track(() => storeAdopt.adopt(req)); },
    }),
    // Typed MemoryOps surface (contract 1.5.0, E1). After close() every member
    // rejects with MemoryOpError "storage" before it touches a store, so a
    // late call can neither reopen LanceDB nor write an archive or tombstone.
    // A call already running is tracked, and close() drains it first (E2 Task 3).
    memory: Object.freeze({
      list: async (q, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryRead.list(q, p, a)); },
      show: async (id, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryRead.show(id, p, a)); },
      forget: async (id, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryWrite.forget(id, p, a)); },
      correct: async (id, newText, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryWrite.correct(id, newText, p, a)); },
      share: async (id, target, p, a, opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryWrite.share(id, target, p, a, opts)); },
      state: async (p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryRead.state(p, a)); },
      // Change proposals (E2 Tasks 5 and 6, D31): tracked like every other member.
      propose: async (sharedId, newText, p, a, opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryProposals.propose(sharedId, newText, p, a, opts)); },
      import: async (req, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryImport.importCards(req, p, a)); },
      rebind: async (req, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryRebind.rebind(req, p, a)); },
      unbind: async (req, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryRebind.unbind(req, p, a)); },
      unimport: async (req, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryUnimport.unimport(req, p, a)); },
      // 1.16.0: attach an imported duplicate to an existing card (sidecar link, card row untouched).
      link: async (id, req, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryLink.link(id, req, p, a)); },
      proposals: Object.freeze({
        list: async (q, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryProposals.list(q, p, a)); },
        accept: async (proposalId, p, a) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryProposals.accept(proposalId, p, a)); },
        reject: async (proposalId, p, a, opts) => { assertMemoryOpen(); return memoryOpsContext.track(() => internals.memoryProposals.reject(proposalId, p, a, opts)); },
      }),
    }),
    events: Object.freeze({
      on(name, handler) {
        if (!listeners.has(name)) listeners.set(name, new Set());
        listeners.get(name).add(handler);
        return { dispose: () => { listeners.get(name)?.delete(handler); } };
      },
    }),
    channels,
  };
  Object.defineProperty(engine, ENGINE_INTERNALS, { value: internals, enumerable: false });
  return engine;
}
