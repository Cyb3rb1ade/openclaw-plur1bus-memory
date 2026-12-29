/**
 * adapter/openclaw/register-commands.js
 *
 * Every PLUR1BUS chat command the plugin registers with OpenClaw: the 15
 * `plur1bus_*` aliases, the three top-level commands (/state, /enable,
 * /disable), the speaker, share and control-room surfaces, and — for M1a —
 * the six user-facing command bodies themselves (`runStatusCommand`,
 * `runFeatureToggle`, `runMemoryCommand`, `runForgetCommand`,
 * `runCorrectCommand`, `runCriticalCommand`) plus the four auth/locale
 * helpers they share. PR-04 splits the bodies out behind
 * `Engine.commands`/`Engine.runCommand`; until then they travel with their
 * registration rather than being cut apart by a second dependency pass
 * (engine-extraction.md §c, PR-03 "Out of scope").
 *
 * This is the adapter, so `api.` is allowed here; `engine/**` never sees it.
 */

import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { supersessionMetrics, supersessionRecallSummary, resolveSupersessionConfig } from "../../lib/supersession-recall.js";
import { buildControlPlaneProjection } from "../../lib/control-plane-projection.js";
import { buildCriticalReplyCommand, extractCriticalRefs } from "../../lib/critical-reply-intent.js";
import { CRITICAL_BUTTON_NAMESPACE, criticalDecisionLine, parseCriticalButtonPayload } from "../../lib/critical-buttons.js";
import { assignShortRefs, buildPreview, criticalPushRef, isReviewMemory, normalizeShortRef, resolveShortRef, translateType } from "../../lib/critical-review.js";
import { readLatestGcReport } from "../../lib/dashboard-operations.js";
import { GUARDED_SETTING_IDS, largestKnownAgentCount, readPluginConfigFile } from "../../lib/dashboard-settings.js";
import { experienceScopeIds } from "../../lib/setup/experience-webui.js";
import { emotionEmoji } from "../../lib/emotion.js";
import { EPISTEMIC_STATUSES, isLegalEpistemicTransition, normalizeEpistemicStatus } from "../../lib/epistemic-status.js";
import { explainResults, renderExplanation } from "../../lib/explainability.js";
import { agentConfigIds, catalogModelIds, configuredAgentIds, grantModelPermission } from "../../lib/featureModels.js";
import { recordFeedback } from "../../lib/feedback-log.js";
import { codeBlock, inlineText, inputErrorText, pickTone, resolveReplyLanguage, t } from "../../lib/i18n.js";
import { sendTelegramVerbatim } from "../../lib/critical-button-delivery.js";
import { INPUT_LIMITS, validateCommandArgs, validateCorrectionText, validateSemanticCommandArgs } from "../../lib/input-limits.js";
import { replaceOutsideEmoji, sliceUtf16Safe } from "../../lib/text-utils.js";
import { resolveHostCommandMemoryContext, resolveMemoryRequestContext, resolveSessionOwnerMemoryContext } from "../../lib/memory-request-context.js";
import { embeddingDimensionProfiles } from "../../lib/providers/dimensions.js";
import { checkRuntimePressure } from "../../lib/runtime-pressure-gate.js";
import { createConfirmation, isAuthorized } from "../../lib/security.js";
import { normalizeCommandInput } from "../../lib/semantic-input.js";
import { resolveEffectiveConfig } from "../../lib/setup/config-contract.js";
import { REVIEW_NAMESPACE } from "../../engine/commands/review-buttons.js";
import { createReviewQuestions, provedReviewPeer } from "./review-questions.js";
import { boundTelegramAccountId, telegramAccountId, telegramDirectInlineButtonsEnabled, telegramReviewOwner } from "../../lib/setup/feature-cron-plan.js";
import { parseDeliveryRoute } from "../../lib/chat-route.js";
import { createCompactionRunner, isPartitionId } from "../../lib/setup/control-ui-compaction.js";
import { registerControlUiRuntime } from "../../lib/setup/control-ui-plugin-runtime.js";
import { renderDecisionLine } from "../../lib/decision/describe.js";
import { renderExperienceLine } from "../../lib/setup/experience-onboarding.js";
import { applyControlUiWriteAction, createCaptureChunkingMutator, createCompactionModelMutator, createPendingCompactionModels, createJevApiKeyMutator, createConfirmationStore, createEmbeddingProfileMutator, createFeatureModelMutator, createChatModelMutator, createFormTokenStore, createRerankerMutator, RERANKER_CHOICES, createExperienceMutator as createControlUiExperienceMutator, createSettingMutator, createKnowledgeBudgetMutator, createTemperamentMutator, rerankerKeyConfigured, rerankerKeyStatus } from "../../lib/setup/control-ui-write.js";
import { registerFeatureCronNativeDispatch, loadOpenClawPluginSdkRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";
import { hostWorkspaceDir } from "../../lib/setup/memory-host-runtime.js";
import { describeVaultCandidates, registerObsidianVaultRuntime } from "../../lib/setup/obsidian-vault-plugin-runtime.js";
import { registerReembeddingRuntime } from "../../lib/setup/reembedding-plugin-runtime.js";
import { describeReembeddingForDashboard } from "../../lib/setup/reembedding-dashboard.js";
import { registerDecisionCli } from "./register-local-decision.js";
import { registerInstanceApi, registerInstanceCli } from "./register-instance-api.js";
import { registerMediaApi, registerMediaCli } from "./register-media-api.js";
import { pickMediaProfile } from "./register-media-worker.js";
import { describeInstance, renderInstanceLine } from "../../lib/local-inference/view.js";
import { registerSelftestRuntime } from "../../lib/setup/selftest-plugin-runtime.js";
import { registerWorkspacePolicyRuntime } from "../../lib/setup/workspace-policy-plugin-runtime.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { appendDestructiveOpLog, hasOpenAudit, isSafeUuid, safeUuid } from "../../lib/sql-safety.js";
import { FEATURE_WHITELIST, listFeatures, renderFeatureList, renderToggleResult, toggleFeature } from "../../lib/telegram-commands/feature-toggle.js";
import { confirmsSplit, leadingId, linkedMediaNote, linkedMediaPreviewNote, namesCard, parseCorrection, quotesCard, renderCandidateChoice, resolveCandidates, shareFailureCode } from "../../lib/telegram-commands/memory-edit.js";
import { formatResults as formatMemoryResults, parseMemoryFeedback, parseQuery as parseMemoryQuery, findMemoryAcrossAccessPools, findOwnSharedCopies, queryMemoryAcrossAccessPools, sharedCopiesNote, withheldNote } from "../../lib/telegram-commands/memory-query.js";
import { PLUGIN_VERSION } from "../../lib/plugin-meta.js";
import { readHostSyncEnabled, resolveHostSkillWorkshopState, skillDefaultStatusLine, writeSkillDefaultDismissal } from "../../lib/setup/skill-default.js";
import { applyForeignDraftAction, discardForeignDraftAction, restoreAndApproveSkillProposal } from "../../lib/setup/skill-workshop-host-actions.js";
import { activateSkillProposal, rejectSkillProposal, rejectSkillProposalWithWorkshop, retireActiveSkill } from "../../lib/telegram-commands/skill-commands.js";
import { runSpeakerClearCommand, runSpeakerConfirmCommand, runSpeakerListCommand, runSpeakerNameCommand, runSpeakerProposalsCommand, runSpeakerRejectCommand } from "../../lib/telegram-commands/speaker-mapping.js";
import { collectStatusData } from "../../lib/telegram-commands/status-data.js";
import { renderStatus } from "../../lib/telegram-commands/status.js";
import { safeDebug, safeWarn } from "../../lib/safe-logging.js";
import { refreshSkillWorkshopForDashboard } from "../../lib/setup/skill-workshop-host-actions.js";
import { createGatewayLogWatch, resolveGatewayLogFiles, scanGatewayLog } from "../../lib/health-watch.js";
import { registerVoiceModeSwitch } from "./register-voice-mode.js";
import { applyEpistemicStatusToLanceDb } from "../../engine/store/memory-db.js";
import { principalFromMemoryContext } from "../../engine/identity/principal.js";
import { isMemoryOpError } from "../../engine/memory-ops/errors.js";
import { countPrivateLiveCards } from "../../engine/memory-ops/read.js";
import { isLive, isSharer } from "../../engine/memory-ops/shared.js";
import { agentContextFromCommand } from "./turn-principal.js";
import { liveKnowledgeBudget, livePluginConfig, publishKnowledgeBudget } from "../../engine/config/live-config.js";
import { createExperienceMutator } from "../../lib/setup/experience-levels.js";
import { decidedByOf, isHumanTurn, isOperatorCommand } from "../../lib/command-origin.js";
import { applyExperienceOverlay } from "../../lib/setup/experience-overlay.js";
import {
  LEVEL_BUTTON_NAMESPACE, parseLevelArgs, parseLevelButtonPayload, renderLevelOverview, renderLevelPreview,
  resolveLevelTarget, storedLevel, describeLevelScope, featureLevelNote, levelButtonChannelData,
} from "../../lib/telegram-commands/experience-level.js";
import { workspaceUnavailableReply } from "../../engine/commands/command-helpers.js";
import { describeError } from "../../lib/log-redact.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { chatContextFromSessionKey, createCommandOriginGate } from "../../lib/recall-context.js";
import { isCurrentMemoryRow, projectRecallEntry } from "../../lib/recall-pipeline.js";

/**
 * The commands on the maintenance root `openclaw plur1bus`: the decision model and the shared inference instance.
 * @param {object} root The `plur1bus` command.
 * @param {object} [deps] Injection points of the two CLIs (tests).
 */
export function registerMaintenanceCli(root, deps) {
  registerDecisionCli(root, deps);
  registerInstanceCli(root, deps);
  registerMediaCli(root, deps);
}

/**
 * Register every PLUR1BUS chat command on the OpenClaw plugin api.
 *
 * @param {Record<string, any>} ctx Registration context: the engine context
 *   plus `api`, `host` and the `registerPluginCommand` wrapper.
 * @returns {Record<string, Function>} The ten command bodies and helpers that
 *   adapter/openclaw/plugin.js copies into the engine's shared `commandBodies`
 *   object (engine/create-engine.js); PR-03f's thunks read them at command time.
 */
export function registerChatCommands(ctx) {
  const {
    CORRECTION_PREVIEW_CHARS,
    activeEmbeddingFingerprintId,
    api,
    applyEpistemicStatusToLanceDb,
    baseDbPath,
    cfg,
    collectSkillWorkshopDashboard,
    completePendingConfirmation,
    configuredObsidianWorkspaces,
    contextWeightingCfg,
    confirmationIndex,
    confirmationStore,
    controlHealth,
    criticalButtonState,
    reviewTransport,
    reviewButtons,
    legacyReminderHandler,
    cronDirectDispatchReady,
    dashboardSkillAction,
    dimensions,
    embeddings,
    emitCommandRuntimeHook,
    emotionalPool,
    engineMemory,
    experienceGate = null,
    host,
    hostRoutingLoader,
    llmFailureRecorder,
    llmResultCache,
    makeQuerySummarizer,
    memoryDbAdapter,
    memoryWorkspaceAliases,
    mergingEnabled,
    modelPreparationCoordinator,
    reminderDecisionRuntime,
    localInferenceRuntime = null,
    mediaWorker = null,
    mediaSpaceHandle = null,
    previewLinkedMedia = null,
    memoriesOfMessage = null,
    namespaceLayout,
    normalizedEmbeddingCfg,
    obsidianVaultsConfirmed,
    openClawSkillWorkshop,
    parseConfirmationCommand,
    pool,
    recallQueryLlmCfg,
    reembeddingConfigMutationAvailable,
    reembeddingActiveFingerprint,
    reembeddingCoordinator,
    reembeddingDriver,
    reembeddingEgress,
    reembeddingEstimate,
    reembeddingLifecycle,
    reembeddingNeoSidecar,
    reembeddingStateStore,
    reembeddingSwitchRuntime,
    registerPluginCommand,
    registeredShareCard,
    rememberPendingConfirmation,
    reranker,
    rerankerCfg,
    resolveCommandLocale,
    resolveConfirmationIdentity,
    runOperatorCommand,
    runPlur1busCommand,
    sensitivityStore,
    sharedMemoryPool,
    skillActivationDeps,
    skillDefaultMutator = null,
    skillLedgerDirForAgent,
    skillWorkshopSync,
    vectorDim,
    workspacePolicyGuard,
    workspacePolicyStore,
  } = ctx;

  // `openclaw plur1bus selftest` (HM1-R5) runs in the CLI process without a
  // Gateway, so it only needs registerCli — on every registration mode.
  if (typeof api.registerCli === "function") {
    // 7.27.0: the decision and the shared inference instance share the maintenance root.
    registerSelftestRuntime({ api, registerMaintenanceCommands: registerMaintenanceCli });
  }

  // 7.27.0: status (operator.read) and admin (operator.admin) of the shared inference instance; full registration only.
  if (localInferenceRuntime) registerInstanceApi({ api, instance: localInferenceRuntime, logger: host.logger });

  const memoryArchiveRoot = () => {
    const fromHost = typeof host.capabilities?.memoryArchiveDir === "function" ? host.capabilities.memoryArchiveDir() : "";
    return typeof fromHost === "string" && fromHost ? fromHost : join(host.stateDir ?? "", "memory", "_archive");
  };

  // 7.27.0 media re-embedding (B1-9): assembled on the first `media reembed` call, behind `mediaSpace.enabled` only (a dynamic import,
  // nothing is loaded or created otherwise). An explicit admin action; nothing starts by itself.
  let mediaReembedPromise = null;
  const mediaReembedRuntime = () => {
    if (cfg.mediaSpace?.enabled !== true || !mediaSpaceHandle) return Promise.resolve(null);
    mediaReembedPromise ??= (async () => {
      const [{ createMediaReembedRuntime }, { createMediaEmbeddingProvider }, { normalizeLocalInferenceConfig }, { resolveProfile }, { resolveActiveMediaProfile }, { readRegister }] = await Promise.all([
        import("../../lib/media/reembed-runtime.js"),
        import("../../lib/providers/embedding-media-inference.js"),
        import("../../lib/local-inference/config.js"),
        import("../../lib/local-inference/profiles.js"),
        import("../../lib/media/active-profile.js"),
        import("../../lib/media/generation-register.js"),
      ]);
      const localConfig = () => normalizeLocalInferenceConfig(cfg.localInference, { embeddingProvider: cfg.embedding?.provider });
      const runtime = createMediaReembedRuntime({
        baseDbPath, getSpace: () => mediaSpaceHandle.space(), maintenanceGate: mediaSpaceHandle.maintenanceGate,
        pauseWorker: (agentId, fn) => {
          const worker = mediaWorker?.worker?.();
          if (worker?.withPaused) return worker.withPaused(agentId, fn);
          host.logger?.warn?.(`plur1bus: media worker is not running, it was not paused for the re-embedding of ${agentId}`);
          return fn();
        },
        // The register wins over the configuration once a generation was switched; a damaged register throws its code (never a guessed source).
        currentProfile: () => resolveActiveMediaProfile({ local: localConfig(), register: readRegister({ baseDbPath }), resolveProfile, pickMediaProfile }).profile,
        profiles: () => localConfig().embeddingProfiles.filter((profile) => profile.media),
        createProvider: (profile) => createMediaEmbeddingProvider({ profile, registry: { current: () => localInferenceRuntime?.runtime?.() ?? null }, logger: host.logger, cls: "background" }),
        logger: host.logger,
        // B1-13b: the actions after the copy (switch, switch back, discard) hard-delete through the lifecycle of the space and audit into the workspace.
        lifecycle: () => mediaSpaceHandle.lifecycle(), seal: (reason) => mediaSpaceHandle.seal?.(reason),
        workspaceDirOf: (agentId) => host.workspaceDir(agentId),
        archiveDir: memoryArchiveRoot,
        snapshots: () => (host.stateDir ? { stateDir: host.stateDir } : null),
      });
      mediaSpaceHandle.addShutdownHook(() => runtime.shutdown());
      return runtime;
    })().catch((error) => { mediaReembedPromise = null; throw error; });
    return mediaReembedPromise;
  };

  /** Id of the running media copy job; does not create the runtime (without one nothing runs). */
  const mediaReembedRunningId = async () => (mediaReembedPromise ? (await mediaReembedPromise)?.runningId() ?? null : null);

  // B1-13b: a crash between the commit of a media switch and its probe is decided at gateway start (only behind `mediaSpace.enabled`; the import happens then).
  mediaWorker?.setRecover?.(async () => {
    const { hasUnresolvedMigration } = await import("../../lib/media/generation-register.js");
    return hasUnresolvedMigration({ baseDbPath }) ? (await mediaReembedRuntime())?.recover() : null;
  });

  // 7.27.0 media space (B1-10): status (operator.read) and admin (operator.admin). Registered without a block as well; the logic is a dynamic import.
  registerMediaApi({
    api, cfg, logger: host.logger,
    deps: {
      baseDbPath, worker: () => mediaWorker?.worker?.() ?? null, instance: () => localInferenceRuntime, reembed: mediaReembedRuntime,
      lifecycle: () => mediaSpaceHandle?.lifecycle?.() ?? Promise.resolve(null),
      restartRequired: () => mediaSpaceHandle?.restartRequired?.() ?? false,
      builtEpoch: () => mediaSpaceHandle?.builtEpoch?.() ?? null, builtRoom: () => mediaSpaceHandle?.builtRoom?.() ?? null, sealed: () => mediaSpaceHandle?.sealed?.() === true,
      profileState: () => mediaWorker?.profileState?.() ?? null,
      reembedRunningId: mediaReembedRunningId,
      reembedTargets: async () => {
        if (cfg.mediaSpace?.enabled !== true) return [];
        const [{ normalizeLocalInferenceConfig }] = await Promise.all([import("../../lib/local-inference/config.js")]);
        return normalizeLocalInferenceConfig(cfg.localInference, { embeddingProvider: cfg.embedding?.provider }).embeddingProfiles.filter((profile) => profile.media).map((profile) => profile.id);
      },
      workspaceDirOf: (agentId) => host.workspaceDir(agentId),
      archiveDir: memoryArchiveRoot,
      snapshots: () => (host.stateDir ? { stateDir: host.stateDir } : null),
      findLinkedText: async ({ agentId, sourceMessageId }) => (await memoriesOfMessage?.(agentId, sourceMessageId) ?? []).map((row) => row.id),
      forgetText: ({ agentId, id }) => engineMemory.forget(id, { agentId }, { origin: "user", background: false }),
    },
  });

  if (typeof api.registerGatewayMethod === "function" && typeof api.registerCli === "function") {
    let warnedDiscordScope = false;
    registerFeatureCronNativeDispatch({
      api,
      runFeatureCommand: (commandCtx) => runPlur1busCommand(commandCtx),
      runOperatorCommand,
      pluginConfig: cfg,
      morning: {
        enabled: cfg.review?.morningButtons !== false,
        session: () => host.runtime?.agent?.session,
        routing: hostRoutingLoader,
        prove(agent, channel, account, peer) {
          const proved = provedReviewPeer(api.config, cfg, agent, channel, account, peer);
          if (proved && channel === "discord" && !warnedDiscordScope
              && !["per-channel-peer", "per-account-channel-peer"].includes(api.config.session?.dmScope)) {
            warnedDiscordScope = true;
            host.logger.warn("PLUR1BUS Discord morning cards require session.dmScope per-channel-peer or per-account-channel-peer");
          }
          return proved;
        },
        async prepareApp(agentId, { accountId, to }) {
          // Only prepare the bundle. Webchat has no device-only reply path.
          const appMorning = resolveMemoryRequestContext({
            agentId, channel: "webchat", accountId, userId: to, chatId: to, chatKind: "private",
            workspaceDir: await host.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId),
          }, { workspaceAliases: memoryWorkspaceAliases, requireUser: true, requireWorkspace: true });
          return runPlur1busCommand({ ...appMorning, origin: "cron", lang: cfg.language, config: api.config },
            ["obsidian", "morning-review"], { appMorning, agentContext: { origin: "cron", background: true } });
        },
      },
    });
  }

  const plur1busCommands = [
    { name: "plur1bus", description: "Show PLUR1BUS memory commands.", acceptsArgs: true, prefixTokens: [] },
    { name: "plur1bus_start", description: "Show PLUR1BUS status and onboarding guidance.", acceptsArgs: false, prefixTokens: ["start"] },
    { name: "plur1bus_temperament", description: "Show or set the agent's emotional temperament.", acceptsArgs: true, prefixTokens: ["temperament"] },
    { name: "plur1bus_persona", description: "Show or (re)generate the agent's persona voice profile.", acceptsArgs: true, prefixTokens: ["persona"] },
    { name: "plur1bus_status", description: "Show PLUR1BUS memory status.", acceptsArgs: true, prefixTokens: ["status"] },
    { name: "plur1bus_doctor", description: "Run PLUR1BUS diagnostics.", acceptsArgs: true, prefixTokens: ["doctor"] },
    { name: "plur1bus_state", description: "Show PLUR1BUS system state.", acceptsArgs: false, prefixTokens: ["state"] },
    { name: "level", description: "PLUR1BUS experience level — overview, or /level <aware|accurate|active|alive>.", acceptsArgs: true, prefixTokens: ["level"] },
    { name: "plur1bus_level", description: "Show or set the PLUR1BUS experience level (aware, accurate, active, alive).", acceptsArgs: true, prefixTokens: ["level"] },
    { name: "plur1bus_enable", description: "Enable a PLUR1BUS feature.", acceptsArgs: true, prefixTokens: ["enable"] },
    { name: "plur1bus_disable", description: "Disable a PLUR1BUS feature.", acceptsArgs: true, prefixTokens: ["disable"] },
    { name: "plur1bus_memory", description: "Recall memories via PLUR1BUS.", acceptsArgs: true, prefixTokens: ["memory"] },
    { name: "plur1bus_forget", description: "Forget a memory via PLUR1BUS.", acceptsArgs: true, prefixTokens: ["forget"] },
    { name: "plur1bus_correct", description: "Correct a memory via PLUR1BUS.", acceptsArgs: true, prefixTokens: ["correct"] },
    { name: "plur1bus_critical", description: "Review PLUR1BUS critical memories.", acceptsArgs: true, prefixTokens: ["critical"] },
    { name: "plur1bus_dashboards", description: "Build PLUR1BUS dashboards.", acceptsArgs: true, prefixTokens: ["obsidian", "dashboards", "build"] },
    { name: "plur1bus_conflicts", description: "Build PLUR1BUS conflict reports.", acceptsArgs: true, prefixTokens: ["obsidian", "conflicts", "build"] },
  ];
  for (const command of plur1busCommands) {
    registerPluginCommand({
      name: command.name,
      description: command.description,
      acceptsArgs: command.acceptsArgs ?? false,
      channels: ["telegram", "discord", "slack", "mattermost", "cron"],
      handler: (commandCtx) => {
        if (command.name === "plur1bus_memory") return runMemoryCommand(commandCtx);
        if (command.name === "plur1bus_forget") return runForgetCommand(commandCtx);
        if (command.name === "plur1bus_correct") return runCorrectCommand(commandCtx);
        if (command.name === "plur1bus_critical") return runCriticalCommand(commandCtx);
        return runPlur1busCommand(commandCtx, command.prefixTokens);
      },
    });
  }

  // Store errors carry host paths and filter values, and these commands answer
  // in groups too. Log and reply share the hash, so a report can be traced.
  const commandFailure = (command, err, locale) => {
    const error = describeError(err);
    if (err?.code !== "workspace_disabled") host.logger.warn(`memory-lancedb-namespaced: ${command} command failed: ${error}`);
    return workspaceUnavailableReply(err, locale) || { text: t(`plur1bus.${command}_failed`, { ...locale, vars: { error } }) };
  };

  // 7.26.0: PLUR1BUS-Erlebnis. Roh-Config zur Laufzeit (nicht die beim Start
  // abgeleitete), damit Anzeige und Vorschau den letzten Wechsel sehen.
  const levelRawConfig = () => applyExperienceOverlay(livePluginConfig(host), cfg) ?? cfg;
  const levelEffectiveConfig = (raw) => {
    try {
      return resolveEffectiveConfig(raw);
    } catch (error) {
      safeDebug(host.logger, "level.effective-config", error);
      return cfg;
    }
  };
  // ── /status, /enable, /disable (Top-Level, user-facing) ──
  // Diese Commands lesen die vollqualifizierte openclaw.json (mit
  // ".config." Schicht) und sind bewusst von den /plur1bus_*
  // Wartungs-Commands getrennt.
  const decisionStatusLine = (lang) => {
    let line = "";
    try {
      line = renderDecisionLine(reminderDecisionRuntime?.snapshot()?.decision, lang);
    } catch (error) {
      host.logger.debug(`memory-lancedb-namespaced: status decision line unavailable: ${describeError(error)}`);
    }
    // 7.27.0: one more line, only with a `localInference` block (an empty string otherwise).
    try {
      const instanceLine = renderInstanceLine(localInferenceRuntime?.snapshot(), lang);
      if (instanceLine) line = line ? `${line}\n${instanceLine}` : instanceLine;
    } catch (error) {
      host.logger.debug(`memory-lancedb-namespaced: status instance line unavailable: ${describeError(error)}`);
    }
    // 7.27.0 media worker: one more line, only while `mediaSpace.enabled` and the worker runs (counters, never content).
    try {
      const status = cfg.mediaSpace?.enabled === true ? mediaWorker?.worker()?.status() : null;
      if (status) {
        const sum = (key) => status.agents.reduce((total, agent) => total + (agent[key] ?? 0), 0);
        const mediaLine = t("media.status.line", {
          lang, vars: { capture: status.capture, queued: sum("queued"), embedded: status.counters.embedded ?? 0, rejected: status.counters.rejected ?? 0, deferred: status.counters.deferred ?? 0 },
        });
        line = line ? `${line}\n${mediaLine}` : mediaLine;
      }
    } catch (error) {
      host.logger.debug(`memory-lancedb-namespaced: status media line unavailable: ${describeError(error)}`);
    }
    return line;
  };
  const runStatusCommand = async (commandCtx, suppliedMemoryCtx = null) => {
    try {
      const memoryCtx = suppliedMemoryCtx || await resolveRegisteredMemoryContext(commandCtx);
      const denied = await checkAuth(memoryCtx, { chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const agentId = memoryCtx.agentId;
      const mood = emotionalPool.describe(agentId);
      const cardCount = await countPrivateLiveCards(pool, agentId, Date.now(), host.logger);
      const { mode, backfill } = resolveSupersessionConfig(cfg.recall?.supersession);
      const workspace = memoryCtx.workspaceIdentity ? workspacePolicyGuard.decision(memoryCtx) : null;
      const data = collectStatusData({
        disabledWorkspace: workspace?.policy?.enabled === false ? workspace.policy : null,
        // An empty table counts 0; null means that the count failed.
        storeState: workspace?.reason === "migration_switching" ? "switching" : cardCount === null ? "unreadable" : null,
        supersession: mode === "off" ? { mode } : {
          mode, ...supersessionMetrics(baseDbPath, agentId, host.logger, {
            namespace: namespaceLayout?.activeWriteNamespace ?? "", enabled: backfill.enabled,
          }),
        },
        memoryStats: { cardCount, lastUpdateMinutes: null },
        vaultSync: { enabled: cfg.obsidianBridge?.enabled !== false, vaults: configuredObsidianWorkspaces.length },
        lang,
        emotional: mood ? { emoji: emotionEmoji(mood.dominant), label: t(`emotion.${mood.dominant}`, { lang, tone }), intensity: t(`status.mood_${mood.intensity}`, { lang, tone }) } : null,
        llmResultCache: llmResultCache.getMetrics(agentId),
        // Command-Handler kennen nur commandCtx — ein Hook-`ctx` existiert
        // in diesem Scope nicht (ReferenceError "ctx is not defined").
        workspaceDir: memoryCtx.workspaceDir,
        // 7.26.0: Erlebnis-Stufe dieses Agenten; ohne Stufe der Hinweis "Ungewaehlt".
        ...(experienceGate ? { experienceLine: renderExperienceLine(experienceGate.state(agentId), lang) } : {}),
        // 7.26.2: Route, Host und Nutzungen des Decision-Modells (nie Schluessel oder Texte).
        decisionLine: decisionStatusLine(lang),
        // 7.27.0 (S-5): Skill-Workshop-Modus mit Quelle und Skill-Gleichlauf, eine Zeile.
        skillDefaultLine: skillDefaultStatusLine(resolveHostSkillWorkshopState(host.runtime?.config?.current?.() || host.config() || null), readHostSyncEnabled(host.runtime?.config?.current?.() || host.config() || null), lang),
      });
      return { text: renderStatus(data, { lang, tone }) };
    } catch (err) {
      return commandFailure("status", err, resolveDenialLocale(commandCtx));
    }
  };

  const parseFeatureArg = (commandCtx) => {
    const raw = (commandCtx.args || "").trim();
    if (!raw) return "";
    return raw.split(/\s+/)[0];
  };

  // Operator opt-out for config-mutating chat commands. Host route facts
  // are resolved separately below; this switch remains an additional
  // deployment-level block for shared channels.
  const chatConfigCommandsBlocked = () => (cfg.security?.allowChatConfigCommands === false);

  const resolveDenialLocale = (commandCtx) => ({
    lang: resolveReplyLanguage(commandCtx, api.pluginConfig?.language),
    tone: pickTone(null),
  });
  const checkMemoryAuth = (memoryCtx, commandCtx, opts = {}) => {
    const auth = isAuthorized(memoryCtx, cfg, { ...opts, chatKind: memoryCtx.chatKind });
    if (!auth.authorized) {
      return { text: t(`plur1bus.${auth.reason || "unauthorized"}`, resolveDenialLocale(commandCtx)) };
    }
    return null;
  };

  const checkAuth = async (memoryCtx, opts = {}, localeCtx = null) => {
    return checkMemoryAuth(memoryCtx, localeCtx, opts);
  };

  const checkArgsLength = (commandCtx) => {
    const v = validateCommandArgs(commandCtx.args);
    if (!v.ok) return { text: `❌ ${inputErrorText(v, resolveDenialLocale(commandCtx))}` };
    return null;
  };

  const checkSemanticArgsLength = (commandCtx) => {
    const v = validateSemanticCommandArgs(commandCtx.args);
    if (!v.ok) return { text: `❌ ${inputErrorText(v, resolveDenialLocale(commandCtx))}` };
    return null;
  };

  // ── E1 Task 8: the final effect of /forget, /correct and /share runs
  // through Engine.memory (contract 1.5.0). Parsing, input normalisation,
  // candidate disambiguation, the nonce confirmation store, locale,
  // rendering and checkAuth stay here; only the mutation moved.
  //
  // The Principal a command's effect runs under. A context
  // resolveRegisteredMemoryContext built carries no `trust` field: it comes
  // from resolveHostCommandMemoryContext, which cross-checks the host's route
  // facts, session key and conversation binding and throws on any
  // disagreement instead of degrading — the host-authenticated identity this
  // adapter has always used for destructive commands and user-pool shares, so
  // it is "proved". A context that does carry `trust` (Engine.runCommand
  // builds one with memoryContextFromPrincipal) keeps exactly that value; an
  // "inferred" one is never promoted.
  const commandPrincipal = (memoryCtx) => principalFromMemoryContext(
    memoryCtx,
    memoryCtx?.trust === undefined || memoryCtx.trust === "proved" ? "proved" : "inferred",
  );
  // A slash command a person typed is { origin: "user", background: false };
  // a cron-channel command stays { origin: "cron", background: true } and the
  // engine refuses the destructive op (fail-closed). A body reached through
  // the /plur1bus router (Engine.runCommand included) gets the router's own
  // AgentContext instead of re-deriving one from the command context
  // (E1-R12 M2): a subagent's runCommand must not become a "user" forget.
  const commandAgentContext = (commandCtx, suppliedAgentContext = null) => suppliedAgentContext ?? agentContextFromCommand(commandCtx);
  /** Runs one Engine.memory call; a MemoryOpError becomes `{ ok: false, code, error }`, anything else rethrows. */
  const runMemoryOp = async (op) => {
    try {
      return { ok: true, value: await op() };
    } catch (err) {
      if (isMemoryOpError(err)) return { ok: false, code: err.code, error: err.message, reason: err.detail?.reason, committed: err.detail?.committed === "true" };
      throw err;
    }
  };
  /**
   * The localized reply for a refused forget/correct: not-found → the
   * command's `*_not_found` key, every other code → the command's `*_failed`
   * key with the cause in the language of the reply. A `denied` here arrives after checkAuth already passed (the
   * principal round trip, e.g. a conflicting workspace identity after a
   * config reload, or a non-user origin), so it is not answered with the
   * whitelist hint of plur1bus.unauthorized; the reason goes to the log
   * (E1-R12 M1).
   */
  const memoryOpFailureReply = (command, outcome, { lang, tone, query }) => {
    if (outcome.code === "not-found") return { text: t(`plur1bus.${command}_not_found`, { lang, tone, vars: { query: inlineText(query) } }) };
    if (outcome.code === "denied") host.logger.warn(`memory-lancedb-namespaced: /${command} refused by Engine.memory after checkAuth: ${outcome.error}`);
    if (outcome.reason === "original-not-live") return { text: t("plur1bus.shared_copy_orphan", { lang, tone, vars: { id: query } }) };
    const cause = outcome.committed ? (command === "forget" ? "committed_forget" : "committed") : ["storage", "conflict", "denied"].includes(outcome.code) ? outcome.code : "other";
    return { text: t(`plur1bus.${command}_failed`, { lang, tone, vars: { error: t(`plur1bus.memory_op.${cause}`, { lang, tone }) } }) };
  };

  const runFeatureToggle = async (commandCtx, enable, suppliedMemoryCtx = null) => {
    const deniedLen = checkArgsLength(commandCtx);
    if (deniedLen) return deniedLen;
    const memoryCtx = suppliedMemoryCtx || await resolveRegisteredMemoryContext(commandCtx);
    const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
    if (denied) return denied;
    const { lang, tone } = resolveCommandLocale(commandCtx);
    if (chatConfigCommandsBlocked()) return { text: t("plur1bus.config_blocked", { lang, tone }) };
    const featureName = parseFeatureArg(commandCtx);
    if (!featureName) return { text: renderFeatureList({ lang, tone }) };
    try {
      const result = toggleFeature(featureName, enable, { lang, tone, logger: host.logger });
      let text = renderToggleResult(result, { lang, tone });
      if (result?.ok) {
        try {
          const note = featureLevelNote({
            raw: levelRawConfig(),
            agentId: memoryCtx.agentId,
            configPath: FEATURE_WHITELIST[featureName]?.configPath,
            enable,
            lang,
          });
          if (note) text = `${text}\n${note}`;
        } catch (error) {
          safeDebug(host.logger, "level.toggle-note", error);
        }
      }
      return { text };
    } catch (err) {
      host.logger.warn(`memory-lancedb-namespaced: feature toggle failed: ${describeError(err)}`);
      return { text: t("plur1bus.toggle_failed", { lang, tone, vars: { error: describeError(err) } }) };
    }
  };

  // ── 7.26.0: /plur1bus level — PLUR1BUS-Erlebnis (Stufe je Agent) ──
  // Schreiben nur ueber den validierenden Mutator (experience.*, nie ein
  // Einzelschalter, nie ein geschuetzter Schalter). Ablauf wie /enable plus
  // Herkunftspruefung: nur ein von einer Person getippter Zug, nur im privaten
  // Chat, Vorschau, Bestaetigung an userId+chatId+Nonce.
  let levelMutator = null;
  const getLevelMutator = () => {
    if (levelMutator) return levelMutator;
    levelMutator = createExperienceMutator({
      api,
      validate: resolveEffectiveConfig,
      guarded: GUARDED_SETTING_IDS,
      audit: (entry) => {
        if (!appendDestructiveOpLog(baseDbPath, { ...entry, via: "chat" })) {
          host.logger.warn("memory-lancedb-namespaced: experience level audit entry could not be written");
        }
      },
      readHost: () => livePluginConfig(host),
      onWritten: () => experienceGate?.invalidate?.(),
    });
    return levelMutator;
  };
  const knownLevelAgents = () => {
    try {
      return configuredAgentIds(host.runtime?.config?.current?.() ?? api.config ?? {});
    } catch (error) {
      safeDebug(host.logger, "level.known-agents", error);
      return [];
    }
  };
  /** Pruefungen fuer jede Aenderung; null = erlaubt. */
  const levelChangeGuard = async (commandCtx, memoryCtx, agentContext, locale) => {
    if (!isHumanTurn(agentContext) || commandCtx?.channel === "cron" || commandCtx?.origin === "cron") {
      return { text: t("plur1bus.level.origin_not_user", locale) };
    }
    if (memoryCtx.chatKind !== "private") return { text: t("plur1bus.level.group_denied", locale) };
    const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
    if (denied) return denied;
    if (chatConfigCommandsBlocked()) return { text: t("plur1bus.config_blocked", locale) };
    return null;
  };
  /** Lokalen Reranker erst nach bestaetigter Stufe schreiben; mit Audit-Eintrag. */
  const applyLocalRerankerAfterLevel = async (commandCtx, memoryCtx, locale) => {
    try {
      const outcome = await createRerankerMutator({ api })(RERANKER_CHOICES.find((c) => c.id === "local-bge"));
      if (!appendDestructiveOpLog(baseDbPath, {
        op: "experience.localReranker",
        actor: decidedByOf(commandCtx, `${commandCtx?.channel || "chat"}:${memoryCtx.userId || commandCtx?.senderId || "unknown"}`),
        provider: outcome?.provider ?? "local-transformers",
        via: "chat",
      })) {
        host.logger.warn("memory-lancedb-namespaced: local reranker audit entry could not be written");
      }
      return locale.lang === "de"
        ? "Lokaler Reranker eingerichtet. Das Modell wird beim ersten Einsatz einmalig geladen."
        : "Local reranker set up. The model is downloaded once on first use.";
    } catch (error) {
      safeWarn(host.logger, "level.local-reranker-failed", error);
      return locale.lang === "de" ? "Lokaler Reranker nicht eingerichtet." : "Local reranker not set up.";
    }
  };
  /** Bestaetigen (accept) oder Abbrechen einer Vorschau; Text und Knoepfe teilen diesen Weg. */
  const completeLevelChange = async ({ commandCtx, memoryCtx, agentContext, nonce, accept, locale }) => {
    const guard = await levelChangeGuard(commandCtx, memoryCtx, agentContext, locale);
    if (guard) return guard;
    const { pending, error } = completePendingConfirmation({
      confirmationStore,
      confirmationIndex,
      expectedCommand: "level",
      memoryCtx,
      nonce,
    });
    if (error) return { text: t("plur1bus.confirm_failed", { ...locale, vars: { reason: error } }) };
    if (!accept) return { text: t("plur1bus.level.cancelled", locale) };
    const change = pending.payload ?? {};
    const scopeText = describeLevelScope({ scope: change.scope, type: change.type, agentId: change.agentId }, locale.lang);
    let mutate;
    try {
      mutate = getLevelMutator();
    } catch (mutatorError) {
      safeWarn(host.logger, "level.mutator-unavailable", mutatorError);
      return { text: t("plur1bus.level.unavailable", locale) };
    }
    try {
      const result = await mutate({
        scope: change.scope,
        level: change.level,
        actor: decidedByOf(commandCtx, `${commandCtx?.channel || "chat"}:${memoryCtx.userId || commandCtx?.senderId || "unknown"}`),
      });
      let text = result.changed
        ? t(change.level ? "plur1bus.level.done_set" : "plur1bus.level.done_reset", { ...locale, vars: { scope: scopeText, level: change.level } })
        : t("plur1bus.level.done_unchanged", locale);
      if (change.localReranker) text = `${text}\n${await applyLocalRerankerAfterLevel(commandCtx, memoryCtx, locale)}`;
      return { text };
    } catch (writeError) {
      safeWarn(host.logger, "level.write-failed", writeError);
      return { text: t("plur1bus.level.failed", locale) };
    }
  };
  const runLevelCommand = async (commandCtx, suppliedMemoryCtx = null, suppliedAgentContext = null) => {
    try {
      const deniedLen = checkArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = suppliedMemoryCtx || await resolveRegisteredMemoryContext(commandCtx);
      const locale = resolveCommandLocale(commandCtx);
      const agentContext = commandAgentContext(commandCtx, suppliedAgentContext);
      const parsed = parseLevelArgs((commandCtx.args || "").trim().split(/\s+/).filter(Boolean));
      if (parsed.kind === "help") return { text: t("plur1bus.level.usage", locale) };
      if (parsed.kind === "invalid") {
        if (parsed.reason === "agent") return { text: t("plur1bus.level.reserved_agent", { ...locale, vars: { id: parsed.id ?? "" } }) };
        return { text: t("plur1bus.level.usage", locale) };
      }
      if (parsed.kind === "overview") {
        const denied = await checkAuth(memoryCtx, { chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const raw = levelRawConfig();
        const groupView = memoryCtx.chatKind !== "private";
        const rowAgents = agentConfigIds(raw?.experience?.agents).filter((id) => id !== "default");
        return {
          text: renderLevelOverview({
            raw,
            effective: levelEffectiveConfig(raw),
            agentId: memoryCtx.agentId,
            agents: groupView ? [] : [...knownLevelAgents(), ...rowAgents],
            groupView,
            lang: locale.lang,
          }),
        };
      }
      if (parsed.kind === "confirm" || parsed.kind === "cancel") {
        return await completeLevelChange({ commandCtx, memoryCtx, agentContext, nonce: parsed.nonce, accept: parsed.kind === "confirm", locale });
      }
      // set | reset: Vorschau, dann Bestaetigung
      const guard = await levelChangeGuard(commandCtx, memoryCtx, agentContext, locale);
      if (guard) return guard;
      const target = resolveLevelTarget(parsed.scope, memoryCtx.agentId);
      if (target.error) return { text: t("plur1bus.level.reserved_agent", { ...locale, vars: { id: target.id } }) };
      const raw = levelRawConfig();
      const before = storedLevel(raw, target.scope);
      if (target.type === "agent" && target.agentId !== memoryCtx.agentId && !before) {
        const known = knownLevelAgents();
        if (known.length && !known.includes(target.agentId)) {
          return { text: t("plur1bus.level.unknown_agent", { ...locale, vars: { id: target.agentId, known: known.join(", ") } }) };
        }
      }
      const scopeText = describeLevelScope(target, locale.lang);
      const level = parsed.kind === "set" ? parsed.level : "";
      if (parsed.kind === "set" && before === level) {
        return { text: t("plur1bus.level.no_change", { ...locale, vars: { scope: scopeText, level } }) };
      }
      if (parsed.kind === "reset" && !before) {
        return { text: t("plur1bus.level.reset_none", { ...locale, vars: { scope: scopeText } }) };
      }
      const preview = renderLevelPreview({
        raw,
        effective: levelEffectiveConfig(raw),
        target,
        level,
        agentId: memoryCtx.agentId,
        lang: locale.lang,
      });
      const identity = resolveConfirmationIdentity(memoryCtx);
      const confirm = createConfirmation({
        userId: identity.userId,
        chatId: identity.chatId,
        command: "level",
        targetId: randomUUID(),
      });
      const boundAccount = boundTelegramAccountId(memoryCtx.agentId, api.config);
      const normalizedAccount = telegramAccountId(memoryCtx.accountId);
      // Command authorization already reconciled all supplied route facts.
      const chatThreadId = memoryCtx.threadId || "";
      confirm.payload = {
        scope: target.scope,
        type: target.type,
        agentId: target.agentId,
        level,
        chatAgentId: memoryCtx.agentId,
        chatChannel: memoryCtx.channel || "",
        chatSessionKey: memoryCtx.sessionKey || "",
        chatAccountId: normalizedAccount || "",
        chatPeerId: String(memoryCtx.chatId || ""),
        chatThreadId,
        ...(commandCtx?.levelOptions?.localReranker && level ? { localReranker: true } : {}),
      };
      rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
      const text = [
        preview,
        "",
        t("plur1bus.level.confirm_line", { ...locale, vars: { nonce: confirm.nonce } }),
        t("plur1bus.level.cancel_line", { ...locale, vars: { nonce: confirm.nonce } }),
      ].join("\n");
      const allowLevelButtons = commandCtx?.channel === "telegram"
        && Boolean(boundAccount && normalizedAccount && boundAccount === normalizedAccount)
        && telegramDirectInlineButtonsEnabled(api.config, normalizedAccount);
      const channelData = allowLevelButtons ? levelButtonChannelData(confirm.nonce, { lang: locale.lang }) : undefined;
      return channelData ? { text, channelData } : { text };
    } catch (err) {
      const locale = resolveDenialLocale(commandCtx);
      safeWarn(host.logger, "level.command-failed", err);
      return workspaceUnavailableReply(err, locale) || { text: t("plur1bus.level.failed", locale) };
    }
  };

  registerPluginCommand({
    name: "state",
    description: "PLUR1BUS — system state (vault sync, sanity checks, ...). '/status' is reserved by OpenClaw.",

    acceptsArgs: false,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: runStatusCommand,
  });
  const featureToggleHandler = (enable) => async (commandCtx) => {
    try {
      return await runFeatureToggle(commandCtx, enable);
    } catch (err) {
      return commandFailure("toggle", err, resolveDenialLocale(commandCtx));
    }
  };
  registerPluginCommand({
    name: "enable",
    description: `PLUR1BUS — Feature enable. Known: ${listFeatures().join(", ")}`,
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: featureToggleHandler(true),
  });
  registerPluginCommand({
    name: "disable",
    description: `PLUR1BUS — Feature disable. Known: ${listFeatures().join(", ")}`,
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: featureToggleHandler(false),
  });

  registerPluginCommand({
    name: "speaker",
    description: "PLUR1BUS — Speaker naming. /speaker list | name <label> <name> | proposals | confirm <label> | reject <label> | clear <label>",
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: async (commandCtx) => {
      try {
        return await runSpeakerCommand(commandCtx);
      } catch (err) {
        return commandFailure("speaker", err, resolveDenialLocale(commandCtx));
      }
    },
  });
  const runSpeakerCommand = async (commandCtx) => {
    const deniedLen = checkArgsLength(commandCtx);
    if (deniedLen) return deniedLen;
    const memoryCtx = await resolveRegisteredMemoryContext(commandCtx);
    const denied = await checkAuth(memoryCtx, { chatKind: memoryCtx.chatKind }, commandCtx);
    if (denied) return denied;
    const { lang } = resolveCommandLocale(commandCtx);
    const agentId = memoryCtx.agentId;
    const sub = (commandCtx.args || "").trim().split(/\s+/)[0]?.toLowerCase() || "list";
    const rest = (commandCtx.args || "").trim().slice(sub.length).trim();
    const subCtx = { ...commandCtx, args: rest };
    let speakerAuth = () => null;
    if (["name", "confirm", "reject", "clear"].includes(sub)) {
      const denied = checkMemoryAuth(memoryCtx, commandCtx, { destructive: true });
      if (denied) return denied;
      speakerAuth = (ctx, opts) => checkMemoryAuth(memoryCtx, ctx, opts);
    }
    switch (sub) {
      case "name":
        return runSpeakerNameCommand(subCtx, agentId, speakerAuth, { lang });
      case "proposals":
        return runSpeakerProposalsCommand(agentId, { lang });
      case "confirm":
        return runSpeakerConfirmCommand(subCtx, agentId, speakerAuth, { lang });
      case "reject":
        return runSpeakerRejectCommand(subCtx, agentId, speakerAuth, { lang });
      case "clear":
        return runSpeakerClearCommand(subCtx, agentId, speakerAuth, { lang });
      case "list":
      default:
        return runSpeakerListCommand(agentId, { lang });
    }
  };

  const resolveRegisteredMemoryContext = (commandCtx, options = {}) => resolveHostCommandMemoryContext(commandCtx, {
    resolveAgentWorkspaceDir: (config, agentId) => host.runtime.agent.resolveAgentWorkspaceDir(config, agentId),
    workspaceAliases: memoryWorkspaceAliases,
    routingLoader: hostRoutingLoader,
    requireConversation: options.requireConversation !== false,
    requireWorkspace: options.requireWorkspace === true,
    requireUser: options.requireUser === true,
    // Bind conversation identity to the persisted session, not to the id
    // the host minted for this one call (see resolveHostCommandMemoryContext).
    resolveSessionEntry: async ({ agentId, sessionKey }) => {
      const sessionApi = host.runtime?.agent?.session;
      const readSessionEntry = typeof sessionApi?.getSessionEntryAsync === "function"
        ? (params) => sessionApi.getSessionEntryAsync(params)
        : (typeof sessionApi?.getSessionEntry === "function"
          ? (params) => sessionApi.getSessionEntry(params)
          : null);
      if (!readSessionEntry) return { available: false };
      try {
        return { available: true, entry: (await readSessionEntry({ agentId, sessionKey, readConsistency: "latest" })) ?? null };
      } catch {
        // A lookup that throws is not evidence of anything; keep today's binding.
        return { available: false };
      }
    },
  });

  // A disabled workspace reads and writes no memory, whether a command, a
  // button or a quoted reply asks. Status and policy commands do not call this.
  const requireEnabledWorkspace = (memoryCtx) => {
    try {
      workspacePolicyGuard.requireEnabled(memoryCtx);
    } catch (error) {
      // Without a workspace there is no policy that could disable it.
      if (error?.code !== "workspace_identity_required") throw error;
    }
    return memoryCtx;
  };
  const resolveEnabledMemoryContext = async (commandCtx, options = {}) =>
    requireEnabledWorkspace(await resolveRegisteredMemoryContext(commandCtx, options));

  /** What this command may show in this chat; null when nothing is withheld. */
  const commandOriginGate = (commandCtx, memoryCtx) => createCommandOriginGate({
    memoryCtx,
    operator: isOperatorCommand(commandCtx),
    contextWeightingCfg,
    sensitivityStore,
    owners: cfg.recall?.contextWeighting?.owners,
    hostConfig: host.config?.(),
  });

  // An operator names a session; a direct chat session resolves to the
  // same identity-bound context its chat commands get (user, channel,
  // account, conversation principal), so the vault confirmation can be
  // driven from the CLI for that conversation. Other session kinds keep
  // the plain agent/workspace context.
  const resolveSessionPolicyMemoryContext = async ({ sessionKey, agentId: suppliedAgentId }) => {
    const sessionEntryFor = async (agentId) => {
      const sessionApi = host.runtime?.agent?.session;
      if (typeof sessionApi?.getSessionEntryAsync === "function") {
        return await sessionApi.getSessionEntryAsync({
          agentId,
          sessionKey,
          readConsistency: "latest",
        });
      }
      return await sessionApi.getSessionEntry({
        agentId,
        sessionKey,
        readConsistency: "latest",
      });
    };
    return resolveSessionOwnerMemoryContext({
      sessionKey,
      agentId: suppliedAgentId,
      config: api.config,
      routingLoader: hostRoutingLoader,
      workspaceAliases: memoryWorkspaceAliases,
      requireWorkspace: true,
      resolveAgentWorkspaceDir: async (_config, agentId) => {
        const sessionEntry = await sessionEntryFor(agentId);
        return sessionEntry?.spawnedCwd
          || sessionEntry?.spawnedWorkspaceDir
          || sessionEntry?.worktree?.canonicalWorkspaceDir
          || await host.runtime.agent.resolveAgentWorkspaceDir(api.config, agentId);
      },
      resolveSessionEntry: async ({ agentId }) => ({ available: true, entry: await sessionEntryFor(agentId) }),
    });
  };

  // One-time vault confirmations live for the lifetime of the plugin
  // instance; a restart simply invalidates anything not yet redeemed.
  const obsidianVaultConfirmationStore = new Map();

  if (typeof api.registerGatewayMethod === "function" && typeof api.registerCli === "function") {
    registerWorkspacePolicyRuntime({
      api,
      store: workspacePolicyStore,
      guard: workspacePolicyGuard,
      resolveSessionMemoryContext: resolveSessionPolicyMemoryContext,
    });
    registerReembeddingRuntime({
      api,
      coordinator: reembeddingCoordinator,
      switchRuntime: reembeddingSwitchRuntime,
      driver: reembeddingDriver,
      lifecycle: reembeddingLifecycle,
      neoSidecar: reembeddingNeoSidecar,
      estimate: reembeddingEstimate,
      stateStore: reembeddingStateStore,
      activeFingerprint: reembeddingActiveFingerprint,
      egress: reembeddingEgress,
    });
    // The vault confirmation flow existed but had no caller, so every
    // install stayed pending with no way to finish setup.
    registerObsidianVaultRuntime({
      api,
      baseDbPath,
      confirmationStore: obsidianVaultConfirmationStore,
      resolveSessionMemoryContext: resolveSessionPolicyMemoryContext,
      getObsidianBridgeConfig: () => cfg.obsidianBridge || {},
    });
  } else {
    host.logger.warn(
      "memory-lancedb-namespaced: OpenClaw Gateway/CLI capabilities unavailable; workspace and reembedding runtime controls are disabled",
    );
  }

  // Dashboard write surface. Off by default: a page that can change the
  // running configuration is a different security posture from one that
  // cannot, so an operator has to ask for it. Without the host's config
  // mutation capability it stays off regardless.
  // The last dashboard estimate (in memory only; an estimate is advice, not state).
  const reembeddingDashboardEstimate = { value: null };
  // The last cleanup report (dry run or applied), likewise in memory only.
  const reembeddingDashboardCleanup = { value: null };
  const controlUiWriteMode = reembeddingConfigMutationAvailable
    ? (cfg.controlUi?.writeActions === "reranker" || cfg.controlUi?.writeActions === "all"
        ? cfg.controlUi.writeActions
        : "off")
    : "off";
  if (cfg.controlUi?.writeActions && cfg.controlUi.writeActions !== "off" && controlUiWriteMode === "off") {
    host.logger.warn(
      "memory-lancedb-namespaced: controlUi.writeActions is set but OpenClaw config mutation is unavailable; the dashboard stays read-only",
    );
  }
  // 7.26.0: the plugin's raw config as the host holds it now. The experience
  // card reads it (not the construction config, which never sees a level change).
  const liveExperienceRaw = () => applyExperienceOverlay(livePluginConfig(host), api.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : null) ?? (api.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : null);
  // 7.20.1: a saved compaction model the host has not yet reloaded stays visible.
  const pendingCompactionModels = createPendingCompactionModels();
  const controlUiWriteSurface = controlUiWriteMode === "off" ? null : (() => {
    const confirmations = createConfirmationStore();
    const setFeatureModel = createFeatureModelMutator({ api });
    const setChatModel = createChatModelMutator({
      api,
      getHostConfig: () => host.runtime?.config?.current?.() ?? api.config ?? {},
      loadModelSession: () => loadOpenClawPluginSdkRuntime("model-session-runtime"),
    });
    const setCompactionModel = createCompactionModelMutator({ api, pending: pendingCompactionModels });
    const setKnowledgeBudget = createKnowledgeBudgetMutator({
      api,
      readHost: () => livePluginConfig(host) ?? api.pluginConfig,
      onWritten: publishKnowledgeBudget,
    });
    // Same key as /plur1bus temperament; a plugin-config write, so the
    // saved-vs-running marker covers the reload lag (no overlay needed).
    const setTemperament = createTemperamentMutator({ api, validate: resolveEffectiveConfig });
    // 7.26.0: PLUR1BUS experience. Writes only experience.*, validated first,
    // and takes effect on the next turn or job (no plugin reload). The write
    // action records the one audit entry, so the mutator gets no audit sink.
    const setExperience = createControlUiExperienceMutator({
      api,
      validate: resolveEffectiveConfig,
      guarded: GUARDED_SETTING_IDS,
      readHost: () => livePluginConfig(host),
      onWritten: () => experienceGate?.invalidate?.(),
    });
    const experienceScopes = () => experienceScopeIds(liveExperienceRaw(), host.runtime?.config?.current?.() ?? api.config ?? {});
    const setCaptureChunking = createCaptureChunkingMutator({ api });
    const setJevApiKey = createJevApiKeyMutator({ api });
    const setSetting = createSettingMutator({
      api,
      validate: resolveEffectiveConfig,
      // The gc cap may never drop below what an agent currently holds;
      // the health snapshot is the same count the dashboard shows.
      maxAgentCards: async () => {
        const snapshot = await controlHealth.snapshot();
        return largestKnownAgentCount(snapshot);
      },
      modelCatalog: catalogModelIds,
      grantModel: grantModelPermission,
    });
    const setReranker = createRerankerMutator({ api });
    const setEmbeddingProfile = createEmbeddingProfileMutator({ api });
    const keyConfigured = (provider = null) => rerankerKeyConfigured(cfg, process.env, provider);
    const keyStatus = () => rerankerKeyStatus(cfg, process.env);
    // LanceDB fragment compaction per private partition, one at a time.
    // Only ids the health scan listed are accepted. The db-adapter owns
    // optimizeTable (the pool leases raw MemoryDB instances, which do
    // not have it); it resolves the partition's table itself and reports
    // `no-table` for a directory without one.
    const compaction = createCompactionRunner({
      logger: host.logger,
      knownPartitions: async () => {
        const snapshot = await controlHealth.snapshot();
        return (Array.isArray(snapshot?.cards?.byAgent) ? snapshot.cards.byAgent : [])
          .map((entry) => entry?.id)
          .filter((id) => isPartitionId(id));
      },
      optimize: async (partitionId) => (
        typeof memoryDbAdapter?.optimizeTable === "function"
          ? memoryDbAdapter.optimizeTable(partitionId, {})
          : { ok: false, reason: "optimize unavailable on this adapter" }
      ),
      onFinished: () => controlHealth.invalidate(),
    });
    return {
      mode: controlUiWriteMode,
      tokens: createFormTokenStore(),
      rerankerKeyConfigured: keyConfigured,
      rerankerKeyStatus: keyStatus,
      hasReembeddingConfirmation: (migrationId) => confirmations.has(migrationId),
      reembeddingUi: (migrationId) => describeReembeddingForDashboard({
        migrationId,
        driver: reembeddingDriver,
        lifecycle: reembeddingLifecycle,
        estimate: reembeddingEstimate,
        switchRuntime: reembeddingSwitchRuntime,
        stateStore: reembeddingStateStore,
        activeFingerprint: reembeddingActiveFingerprint,
        lastEstimate: reembeddingDashboardEstimate.value,
        egress: reembeddingEgress,
        neoSidecar: reembeddingNeoSidecar,
        lastCleanup: reembeddingDashboardCleanup.value,
      }),
      compactionStatus: () => compaction.status(),
      applyAction: ({ action, form, mode, access }) => applyControlUiWriteAction({
        action,
        form,
        mode,
        access: access === "admin" ? "admin" : "write",
        deps: {
          logger: host.logger,
          // Host-wide trail for dashboard writes; dot-directory, so the agent
          // discovery (which needs a memories table) never lists it.
          audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
          confirmations,
          setReranker,
          setFeatureModel,
          setChatModel,
          setCompactionModel,
          setTemperament,
          setKnowledgeBudget,
          setExperience,
          experienceScopes,
          setCaptureChunking,
          setJevApiKey,
          reminderDecisionAction: reminderDecisionRuntime?.apply,
          decisionAdminAction: reminderDecisionRuntime?.applyAdmin,
          instanceAdminAction: localInferenceRuntime?.apply,
          setSetting,
          setEmbeddingProfile,
          rerankerKeyConfigured: keyConfigured,
          rerankerKeyStatus: keyStatus,
          preparedTarget: () => {
            const snapshot = modelPreparationCoordinator?.snapshot() || null;
            return snapshot?.state === "ready"
              ? { profileId: snapshot.profileId, fingerprintId: snapshot.targetFingerprintId }
              : null;
          },
          nextMigrationId: () => `ui-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`,
          migrationState: (id) => reembeddingStateStore.get(id)?.state ?? null,
          planReembedding: (request) => reembeddingCoordinator.plan(request),
          applyReembedding: async (request) => {
            const migration = await reembeddingCoordinator.apply(request);
            return migration?.state === "validating"
              ? reembeddingCoordinator.validate({ id: request.id })
              : migration;
          },
          resumeReembedding: async (request) => {
            const migration = await reembeddingCoordinator.resume(request);
            return migration?.state === "validating"
              ? reembeddingCoordinator.validate({ id: request.id })
              : migration;
          },
          validateReembedding: async (request) => {
            // 7.27.0: a copy-driver migration that died in validating resumes through the driver (progress kept).
            const record = await reembeddingCoordinator.status(request?.id);
            if (record?.state === "validating" && record.receipts?.copy && typeof reembeddingDriver?.start === "function" && request.token) {
              return reembeddingDriver.start({ id: request.id, token: request.token });
            }
            return reembeddingCoordinator.validate({ id: request.id });
          },
          // 7.27.0: each exists only where its capability does; without it the action answers denied_action.
          estimateReembedding: typeof reembeddingEstimate === "function"
            ? async ({ resolved, probe }) => {
                const result = await reembeddingEstimate({ target: resolved.target, probe });
                reembeddingDashboardEstimate.value = { label: resolved.label, kind: resolved.kind, fingerprintId: resolved.fingerprintId, warnings: resolved.warnings, at: Date.now(), result };
                return result;
              }
            : undefined,
          // 7.27.0: per-host egress acknowledgement of own re-embedding addresses (admin tier, see controlActionTier).
          acknowledgeReembeddingEgress: reembeddingEgress ? ({ baseUrl }) => reembeddingEgress.acknowledge(baseUrl) : undefined,
          revokeReembeddingEgress: reembeddingEgress ? ({ baseUrl }) => reembeddingEgress.revoke(baseUrl) : undefined,
          startReembedding: typeof reembeddingDriver?.start === "function" ? (request) => reembeddingDriver.start(request) : undefined,
          pauseReembedding: typeof reembeddingDriver?.pause === "function" ? (request) => reembeddingDriver.pause(request) : undefined,
          cancelReembedding: typeof reembeddingLifecycle?.cancel === "function" ? (request) => reembeddingLifecycle.cancel(request) : undefined,
          discardReembedding: typeof reembeddingLifecycle?.discard === "function" ? (request) => reembeddingLifecycle.discard(request) : undefined,
          reissueReembeddingToken: typeof reembeddingLifecycle?.reissueToken === "function" ? (request) => reembeddingLifecycle.reissueToken(request) : undefined,
          // 7.27.0 Neo step, catch-up and cleanup; same capability gating (denied_action without it).
          startNeoReembedding: typeof reembeddingNeoSidecar?.start === "function" ? (request) => reembeddingNeoSidecar.start(request) : undefined,
          pauseNeoReembedding: typeof reembeddingNeoSidecar?.pause === "function" ? (request) => reembeddingNeoSidecar.pause(request) : undefined,
          skipNeoReembedding: typeof reembeddingNeoSidecar?.skip === "function" ? (request) => reembeddingNeoSidecar.skip(request) : undefined,
          catchUpReembedding: typeof reembeddingDriver?.catchUp === "function"
            ? async ({ id, token }) => {
                const record = await reembeddingCoordinator.status(id);
                if (!record) throw Object.assign(new Error("reembedding migration not found"), { code: "migration_not_found" });
                // Same rule as `validate [--catch-up]` of the CLI.
                if (record.state === "validating" && record.receipts?.copy) return reembeddingDriver.start({ id, token });
                if (record.state === "validating") return reembeddingCoordinator.validate({ id });
                if (record.state === "ready_to_switch") return reembeddingDriver.catchUp({ id, token });
                throw Object.assign(new Error(`nothing to catch up in state ${record.state}`), { code: "catchup_not_allowed" });
              }
            : undefined,
          cleanupReembedding: typeof reembeddingLifecycle?.cleanup === "function"
            ? async (request) => {
                const result = await reembeddingLifecycle.cleanup(request);
                reembeddingDashboardCleanup.value = { at: Date.now(), result };
                return result;
              }
            : undefined,
          switchBackReembedding: typeof reembeddingSwitchRuntime?.rollbackSwitch === "function" ? (request) => reembeddingSwitchRuntime.rollbackSwitch(request) : undefined,
          switchReembedding: (request) => reembeddingSwitchRuntime.switchGeneration(request),
          rollbackReembedding: async (request) => (
            reembeddingCoordinator.plan(await reembeddingSwitchRuntime.planManualRollback(request))
          ),
          startCompaction: (request) => compaction.start(request),
          // 7.12.48: geminte Skills aus dem Dashboard freigeben,
          // ablehnen oder zurueckziehen.
          approveSkill: ({ agentId, proposalId }) => dashboardSkillAction(agentId, proposalId, ({ ledgerDir, memoryCtx, proposal }) => {
            if (!proposal) return { ok: false, reason: "not_found" };
            if (proposal.status === "pending_review" && !proposal.openClawWorkshop?.proposalId) return { ok: false, reason: "unbound" };
            return activateSkillProposal(ledgerDir, proposalId, skillActivationDeps(agentId, {
              actor: "operator-dashboard",
              actorTier: "human",
              reason: "skill-approve",
              memoryCtx,
            }));
          }),
          rejectSkill: ({ agentId, proposalId, access }) => dashboardSkillAction(agentId, proposalId, ({ ledgerDir, proposal }) => {
            if (!proposal) return { ok: false, reason: "not_found" };
            if (proposal.status !== "pending_review") return { ok: false, reason: "not_pending" };
            // Every skill action is admin-tier (the Workshop reject runs on the
            // plugin's operator.admin client); ledger-only proposals included.
            if (access !== "admin") return { ok: false, reason: "admin_required" };
            return proposal.openClawWorkshop?.proposalId
              ? rejectSkillProposalWithWorkshop(ledgerDir, proposalId, { agentId, logger: host.logger, skillWorkshop: openClawSkillWorkshop })
              : rejectSkillProposal(ledgerDir, proposalId);
          }),
          // 7.27.0 (S-5): the one skill-default writer (admin tier) and the dismissal of its banner (no config write).
          ...(skillDefaultMutator
            ? { applySkillDefault: ({ access }) => skillDefaultMutator({ action: "apply", authorized: access === "admin", actor: "dashboard:operator", via: "dashboard" }) }
            : {}),
          dismissSkillDefault: async () => {
            await writeSkillDefaultDismissal(baseDbPath, { by: "dashboard:operator", version: PLUGIN_VERSION });
            return { ok: true };
          },
          // 7.27.0 (option skillMiner.hostSync.enabled): everything below answers `sync_off` without it.
          syncSkills: async ({ agentId }) => {
            if (!skillWorkshopSync?.enabled) return { ok: false, reason: "sync_off" };
            const instance = await skillWorkshopSync.load();
            if (!instance) return { ok: false, reason: "sync_off" };
            const result = await instance.refresh(agentId, { force: true, timeoutMs: 8000, reason: "dashboard-action" });
            return { ok: result?.ok === true };
          },
          restoreApproveSkill: ({ agentId, proposalId, access }) => dashboardSkillAction(agentId, proposalId, async ({ ledgerDir, memoryCtx }) => {
            if (!skillWorkshopSync?.enabled) return { ok: false, reason: "sync_off" };
            if (access !== "admin") return { ok: false, reason: "admin_required" };
            const instance = await skillWorkshopSync.load();
            if (!instance) return { ok: false, reason: "sync_off" };
            return restoreAndApproveSkillProposal(ledgerDir, proposalId, {
              agentId,
              skillWorkshop: openClawSkillWorkshop,
              sync: instance,
              logger: host.logger,
              audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
              activate: (dir, id) => activateSkillProposal(dir, id, skillActivationDeps(agentId, {
                actor: "operator-dashboard",
                actorTier: "human",
                reason: "skill-restore-approve",
                memoryCtx,
              })),
            });
          }),
          applyForeignDraft: async ({ agentId, draftId, rev, overwrite, access }) => {
            if (!skillWorkshopSync?.enabled) return { ok: false, reason: "sync_off" };
            if (access !== "admin") return { ok: false, reason: "admin_required" };
            const instance = await skillWorkshopSync.load();
            const ledgerDir = skillLedgerDirForAgent(agentId);
            if (!instance || !ledgerDir) return { ok: false, reason: "sync_off" };
            return applyForeignDraftAction(ledgerDir, { draftId, rev, overwrite }, {
              agentId, skillWorkshop: openClawSkillWorkshop, sync: instance, logger: host.logger,
              audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
            });
          },
          discardForeignDraft: async ({ agentId, draftId, rev, access }) => {
            if (!skillWorkshopSync?.enabled) return { ok: false, reason: "sync_off" };
            if (access !== "admin") return { ok: false, reason: "admin_required" };
            const instance = await skillWorkshopSync.load();
            const ledgerDir = skillLedgerDirForAgent(agentId);
            if (!instance || !ledgerDir) return { ok: false, reason: "sync_off" };
            return discardForeignDraftAction(ledgerDir, { draftId, rev }, {
              agentId, skillWorkshop: openClawSkillWorkshop, sync: instance, logger: host.logger,
              audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
            });
          },
          retireSkill: ({ agentId, proposalId }) => dashboardSkillAction(agentId, proposalId, ({ ledgerDir }) => (
            retireActiveSkill(ledgerDir, proposalId, {
              logger: host.logger,
              agentId,
              skillWorkshop: openClawSkillWorkshop,
              audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
            })
          )),
        },
      }),
    };
  })();
  if (typeof api.registerGatewayMethod === "function") {
    // 7.18.0: Gateway-Log-Signale (verlorene Antworten, Agent-DB-Blockade,
    // Ingress-Stau, Speicherdruck). Nur beim Oeffnen des Dashboards, max.
    // einmal pro Minute, nur das Ende von heute/gestern.
    const gatewayLogWatch = createGatewayLogWatch({
      scan: () => {
        const nowMs = Date.now();
        const { dir, files } = resolveGatewayLogFiles({
          gatewayLogDir: cfg.healthWatch?.gatewayLogDir,
          loggingFile: api.config?.logging?.file,
          nowMs,
        });
        return scanGatewayLog({ dir, files, nowMs, logger: host.logger });
      },
    });
    registerControlUiRuntime({
      api,
      write: controlUiWriteSurface,
      // 7.27.0 (S-5): the banner dismissal works with writeActions off (it writes no config).
      dismissSkillNotice: async () => {
        await writeSkillDefaultDismissal(baseDbPath, { by: "dashboard:operator", version: PLUGIN_VERSION });
        return { ok: true };
      },
      getProjection: async () => {
        const workspacePolicies = workspacePolicyStore.list();
        const migrations = reembeddingStateStore.list();
        const currentMigration = migrations.at(-1) || null;
        const sourceTables = Array.isArray(currentMigration?.source?.tables)
          ? currentMigration.source.tables
          : [];
        const totalRows = sourceTables.reduce((sum, table) => (
          Number.isSafeInteger(table?.rowCount) && table.rowCount >= 0
            ? sum + table.rowCount
            : Number.MAX_SAFE_INTEGER
        ), 0);
        const sourceBytes = sourceTables.reduce((sum, table) => (
          Number.isSafeInteger(table?.estimatedBytes) && table.estimatedBytes >= 0
            ? sum + table.estimatedBytes
            : Number.MAX_SAFE_INTEGER
        ), 0);
        const targetDimensions = currentMigration?.target?.fingerprint?.dimensions;
        const targetVectorBytes = Number.isSafeInteger(totalRows)
          && Number.isSafeInteger(targetDimensions)
          && targetDimensions > 0
          && totalRows <= Math.floor(Number.MAX_SAFE_INTEGER / (targetDimensions * 4))
          ? totalRows * targetDimensions * 4
          : null;
        const estimatedBytes = Number.isSafeInteger(sourceBytes)
          && targetVectorBytes !== null
          && sourceBytes <= Number.MAX_SAFE_INTEGER - targetVectorBytes
          ? sourceBytes + targetVectorBytes
          : null;
        // Path-free by design; describeVaultCandidates only yields a count here.
        const obsidianCandidates = (() => {
          try { return describeVaultCandidates(cfg.obsidianBridge || {}).vaultPaths.length; }
          catch { return 0; }
        })();
        const supersession = resolveSupersessionConfig(cfg.recall?.supersession);
        // 7.27.0: read-only media space summary; null (no key) without a `mediaSpace` block, nothing is imported then.
        const mediaReembed = cfg.mediaSpace?.enabled === true && mediaSpaceHandle ? await (async () => {
          try {
            const { readReembedStatus } = await import("../../lib/media/reembed-status.js");
            return readReembedStatus({ baseDbPath, builtEpoch: mediaSpaceHandle.builtEpoch?.() ?? null, builtRoom: mediaSpaceHandle.builtRoom?.() ?? null, sealed: mediaSpaceHandle.sealed?.() === true, runningId: await mediaReembedRunningId() });
          } catch (error) {
            safeDebug(host.logger, "media.projection.reembed", error);
            return null;
          }
        })() : null;
        const mediaSpace = cfg.mediaSpace === undefined || cfg.mediaSpace === null ? null : await (await import("../../lib/media/view.js")).describeMediaSpace({
          raw: cfg.mediaSpace, worker: mediaWorker?.worker?.() ?? null, instanceSnapshot: localInferenceRuntime?.snapshot(), logger: host.logger,
          reembed: mediaReembed, restartRequired: (await mediaSpaceHandle?.restartRequired?.()) === true,
        });
        return buildControlPlaneProjection({
          config: cfg,
          experienceRaw: liveExperienceRaw(),
          knowledgeBudgetFor: (agentId) => liveKnowledgeBudget(host, agentId, api.pluginConfig?.schicht15),
          hostConfig: api.config,
          liveHostConfig: pendingCompactionModels.overlay(host.runtime?.config?.current?.() ?? null),
          supersessionRecall: supersession.mode === "off"
            ? null : supersessionRecallSummary(baseDbPath, configuredAgentIds(api.config), {
              namespace: namespaceLayout?.activeWriteNamespace ?? "", enabled: supersession.backfill.enabled, logger: host.logger,
            }),
          obsidianVault: {
            configured: configuredObsidianWorkspaces.length > 0,
            configuredCount: configuredObsidianWorkspaces.length,
            confirmed: obsidianVaultsConfirmed === true,
            confirmationRequired: (cfg.obsidianBridge || {}).requireVaultPathConfirmation !== false,
            candidates: obsidianCandidates,
          },
          hooks: api.config?.plugins?.entries?.["memory-lancedb-namespaced"]?.hooks || {},
          capabilities: {
            skillWorkshop: Boolean(openClawSkillWorkshop),
            cronDispatch: cronDirectDispatchReady,
            reranker: Boolean(reranker),
          },
          providers: {
            embedding: {
              provider: normalizedEmbeddingCfg.provider,
              model: normalizedEmbeddingCfg.model,
              revision: normalizedEmbeddingCfg.local?.revision,
              dimensions: dimensions || vectorDim,
              fingerprint: activeEmbeddingFingerprintId,
            },
            reranker: reranker
              ? {
                  provider: rerankerCfg.provider,
                  model: reranker.model || rerankerCfg.model,
                  revision: rerankerCfg.local?.revision || rerankerCfg.fallbackRevision,
                }
              : null,
          },
          embeddingDimensionProfiles: embeddingDimensionProfiles({
            provider: normalizedEmbeddingCfg.provider,
            model: normalizedEmbeddingCfg.model,
            dimensions: dimensions || vectorDim,
          }),
          modelPreparation: modelPreparationCoordinator?.snapshot() || null,
          reminderDecision: reminderDecisionRuntime?.snapshot(),
          // 7.27.0: only with a `localInference` block; the projection adds no key otherwise.
          localInference: describeInstance(localInferenceRuntime?.snapshot()),
          mediaSpace,
          namespaces: namespaceLayout.mode === "named"
            ? namespaceLayout.recallReadNamespaces.map((id) => ({ id, dimensions: vectorDim }))
            : [{ id: "legacy-flat", dimensions: vectorDim }],
          migration: currentMigration
            ? {
                id: currentMigration.id,
                state: currentMigration.state,
                processed: currentMigration.cursor?.completedRows ?? 0,
                total: totalRows,
                ...(estimatedBytes !== null ? { estimatedBytes } : {}),
                targetFingerprint: currentMigration.target?.fingerprintId,
                targetDimensions,
                targetProbeStatus: currentMigration.target?.probeStatus,
                checkpointBytes: currentMigration.cursor?.bytes ?? 0,
                failureCode: currentMigration.error?.code ?? null,
              }
            : null,
          workspacePolicies,
          skillWorkshop: await (async () => {
            await refreshSkillWorkshopForDashboard(skillWorkshopSync, { logger: host.logger });
            return collectSkillWorkshopDashboard();
          })(),
          health: await controlHealth.snapshot(),
          gcReport: readLatestGcReport(await Promise.all(["main", ...configuredAgentIds(api.config)].map((id) => hostWorkspaceDir(host, api.config, id)))),
          pressure: checkRuntimePressure(cfg.runtime || {}),
          healthWatch: {
            llmFailures: llmFailureRecorder?.snapshot() ?? null,
            logScan: cfg.healthWatch?.gatewayLog === false
              ? null
              : await gatewayLogWatch.snapshot().catch((err) => {
                  safeDebug(host.logger, "health-watch", err, { component: "gateway-log" });
                  return null;
                }),
          },
          // Saved-vs-running marker: the file may be ahead of this plugin instance.
          fileConfig: readPluginConfigFile({ env: process.env }),
          env: process.env,
        });
      },
    });
    // Warm the health snapshot once the gateway is up and keep it warm,
    // so opening the tab never waits for a scan. Only the gateway does
    // this: a CLI process must not start a 20 s scan on its way out.
    if (typeof api.on === "function") {
      api.on("gateway_start", () => { controlHealth.start(); }, { timeoutMs: 5_000 });
      api.on("gateway_stop", () => { controlHealth.stop(); }, { timeoutMs: 5_000 });
    }
  } else {
    host.logger.warn(
      "memory-lancedb-namespaced: OpenClaw control status Gateway capability unavailable",
    );
  }

  // 7.26.0: der LLM-Zusatzaufruf der Abfrage-Zusammenfassung gehoert zur Funktion
  // "merging" und folgt der Stufe des Agenten. Ohne Stufe gilt mergingEnabled.
  const mergingFor = (agentId) => (experienceGate ? experienceGate.enabled(agentId, "merging", mergingEnabled) : mergingEnabled);

  const runMemoryCommand = async (commandCtx, suppliedMemoryCtx = null) => {
    try {
      const deniedLen = checkSemanticArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = suppliedMemoryCtx ? requireEnabledWorkspace(suppliedMemoryCtx) : await resolveEnabledMemoryContext(commandCtx);
      const denied = await checkAuth(memoryCtx, { chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const input = (commandCtx.args || "").trim();
      if (!input) return { text: formatMemoryResults([], parseMemoryQuery(input, lang), { lang, tone }) };
      const agentId = memoryCtx.agentId;
      const summarizer = makeQuerySummarizer(mergingFor(agentId) ? recallQueryLlmCfg : null, host.logger, agentId, {
        runtimeLlm: commandCtx?.runtimeContext?.llm,
      });
      const normalized = await normalizeCommandInput({ kind: "recall-query", text: input, summarizer, logger: host.logger, lang, tone });
      if (normalized.error) return { text: `❌ ${normalized.error}` };
      const parsed = parseMemoryQuery(normalized.canonicalText, lang);
      // Deliberately not Engine.memory.list (E1 Task 8): /memory needs
      // `--explain` and the filter syntax parseMemoryQuery understands, which
      // MemoryListQuery does not model. It reads through the same ACL-filtered
      // access pools list() uses.
      const originGate = commandOriginGate(commandCtx, memoryCtx);
      const items = await queryMemoryAcrossAccessPools({
        privatePool: pool,
        sharedPool: sharedMemoryPool,
        embeddings,
        agent: agentId,
        parsed,
        ctx: { ...memoryCtx, logger: host.logger },
        timeZone: cfg.timezone,
        originGate,
      });
      if (parsed.explain) {
        const explanations = explainResults(items.map((r) => ({ entry: r, score: r.score ?? 0 })), parsed.topic);
        items.forEach((item, i) => {
          item.explanation = renderExplanation(explanations[i], lang);
        });
      }
      const withheld = withheldNote(originGate?.withheld() ?? 0, { lang, tone });
      const shown = items.length > 0 || !withheld ? formatMemoryResults(items, parsed, { lang, tone, showIds: true }) : "";
      return { text: [shown, withheld].filter(Boolean).join("\n\n") };
    } catch (err) {
      return commandFailure("memory", err, resolveDenialLocale(commandCtx));
    }
  };

  /**
   * The memory /forget and /correct act on. A full ID, as /memory shows it,
   * names exactly one; anything else is a search.
   */
  const resolveEditTarget = async (commandCtx, memoryCtx, query, { command, includeShared = true, asTyped = query }) => {
    const { agentId } = memoryCtx;
    // More text behind the ID would make it a search, which finds another memory.
    if (leadingId(asTyped)?.rest) return { idWithText: true };
    const originGate = commandOriginGate(commandCtx, memoryCtx);
    const maySee = (row) => !originGate || (row !== null && originGate.admits(projectRecallEntry(row)));
    const byId = async (id) => {
      const card = await memoryDbAdapter.getCard(agentId, id, { ctx: memoryCtx });
      if (card) {
        // A deletion whose audit line is missing may be repeated; the engine then adds the line.
        const auditMissing = command === "forget" && card.status === "deleted" && hasOpenAudit(memoryArchiveRoot(), "telegram_forget", id);
        // A card carries no origin and no level.
        return (auditMissing || (isReviewMemory(card) && isCurrentMemoryRow(card)))
          && (!originGate || maySee(await memoryDbAdapter.getCardRaw(agentId, id))) ? { card, auditMissing } : null;
      }
      const shared = includeShared ? await findMemoryAcrossAccessPools({
        privatePool: pool, sharedPool: sharedMemoryPool, agent: agentId, id,
        ctx: { ...memoryCtx, logger: host.logger }, sourceKinds: ["workspace", "user"], strict: true,
      }) : null;
      if (shared && maySee(shared.card)) {
        if (!isSharer(shared.card, agentId)) return { foreignCopy: true };
        return command === "correct" && !await hasOriginal(memoryCtx, shared.card) ? { orphanCopy: id } : { card: shared.card, shared: true };
      }
      if (shared) return null;
      // Last, because a media store that is not ready refuses the read.
      let row = null;
      if (command === "forget" && mediaSpaceHandle) {
        try {
          row = await (await mediaSpaceHandle.space()).store.getRow(agentId, id);
        } catch (error) {
          host.logger.warn(`memory-lancedb-namespaced: forget could not check media id=${id}: ${describeError(error)}`);
          return { mediaUnchecked: true };
        }
      }
      return row && checkAccess(memoryCtx, row).allowed && maySee(row)
        ? { card: { id, title: sliceUtf16Safe(row.summary || row.text || "", 0, 80) }, media: true } : null;
    };
    const id = leadingId(query)?.id;
    let found;
    if (id) {
      const target = await byId(id);
      found = target?.card ? { ...target, unique: true } : { ...target, none: true };
    } else {
      found = await resolveCandidates(memoryDbAdapter, agentId, query, { ctx: memoryCtx, originGate });
      if (includeShared) found = { ...found, ...await sharedMatches(commandCtx, memoryCtx, query, found, command) };
    }
    return { ...found, withheld: Math.max(originGate?.withheld() ?? 0, found.withheld ?? 0) };
  };
  /** Whether a correction of the agent's own shared copy still has the memory it was made from to work on. */
  const hasOriginal = async (memoryCtx, copy) => {
    if (!isSafeUuid(copy.sourceMemoryId)) return false;
    const original = await memoryDbAdapter.getCard(memoryCtx.agentId, copy.sourceMemoryId, { ctx: memoryCtx });
    // Repeating a correction whose audit line is missing starts from the superseded original.
    return Boolean(original) && (isLive(original)
      || (original.status === "superseded" && hasOpenAudit(memoryArchiveRoot(), "telegram_correct", original.id)));
  };
  /**
   * Own shared copies that a search text means although no memory of the own table does. The own
   * table is all a search covers, while /memory lists the copies too. Never stops the command.
   */
  const sharedMatches = async (commandCtx, memoryCtx, query, found, command) => {
    const named = (card) => quotesCard(card, query) || namesCard(card, query);
    if ((found.unique ? [found.card] : found.candidates).some(named)) return {};
    const originGate = commandOriginGate(commandCtx, memoryCtx);
    let unchecked = false;
    try {
      const cards = (await queryMemoryAcrossAccessPools({
        privatePool: pool, sharedPool: sharedMemoryPool, embeddings, agent: memoryCtx.agentId,
        parsed: { mode: "topic", topic: query, filters: {} }, ctx: { ...memoryCtx, logger: host.logger }, originGate,
        onOptionalFailure: () => { unchecked = true; },
      })).filter((card) => card.sourceAgentId && (found.none || named(card)));
      const copies = cards.filter((card) => isSharer(card, memoryCtx.agentId)).slice(0, 3);
      // Without a current original /correct refuses the copy, so the reply must not offer it.
      const orphans = new Set();
      if (command === "correct") for (const copy of copies) if (!await hasOriginal(memoryCtx, copy)) orphans.add(copy.id);
      return {
        // Then the nearest memory of the own table is only one of the choices.
        ...(copies.length ? { copies, orphans, unique: false } : { copiesUnchecked: unchecked }), withheld: found.none ? originGate?.withheld() ?? 0 : 0,
        ...(found.none && copies.length === 0 && cards.some(named) ? { foreignCopy: true } : {}),
      };
    } catch (error) {
      host.logger.warn(`memory-lancedb-namespaced: shared copies not searched agent=${memoryCtx.agentId}: ${describeError(error)}`);
      return { copiesUnchecked: true };
    }
  };
  /** The part of a reply that names shared copies found by a search. */
  const sharedMatchesNote = (found, command, { lang, tone }) => {
    if (found.copiesUnchecked && found.none) return t("plur1bus.shared_copies.search_unchecked", { lang, tone });
    if (!found.copies?.length) return "";
    return [t("plur1bus.shared_copies.found", { lang, tone }), ...found.copies.map((card) =>
      `• ${inlineText(card.title)}\n  ${found.orphans.has(card.id) ? t("plur1bus.shared_copies.orphan", { lang, tone, vars: { id: card.id } }) : `\`${command === "correct" ? `/correct ${card.id} -> …` : `/forget ${card.id}`}\``}`)].join("\n");
  };
  /** What a reply says about the live shared copies of a private memory. Never stops the command. */
  const ownCopiesNote = async (memoryCtx, id, kind, { lang, tone }) => {
    let copies = null;
    try {
      copies = await findOwnSharedCopies({
        sharedPool: sharedMemoryPool, agent: memoryCtx.agentId, id, ctx: { ...memoryCtx, logger: host.logger },
        readRow: (previous) => memoryDbAdapter.getCardRaw(memoryCtx.agentId, previous),
      });
    } catch (error) {
      host.logger.warn(`memory-lancedb-namespaced: shared copies not checked agent=${memoryCtx.agentId} memory=${id}: ${describeError(error)}`);
    }
    return sharedCopiesNote(copies, kind, { lang, tone });
  };
  const joinParts = (...parts) => parts.filter(Boolean).join("\n\n");
  /** Answer to a search that did not lead to exactly one memory, or null. */
  const editTargetMiss = (found, { command, query, byId, lang, tone }) => {
    if (found.unique) return null;
    const note = withheldNote(found.withheld, { lang, tone });
    if (found.idWithText) return { text: t("plur1bus.id_with_text", { lang, tone, vars: { command: byId } }) };
    if (found.foreignCopy) return { text: t("plur1bus.shared_copy_foreign", { lang, tone }) };
    if (found.orphanCopy) return { text: t("plur1bus.shared_copy_orphan", { lang, tone, vars: { id: found.orphanCopy } }) };
    const copies = sharedMatchesNote(found, command, { lang, tone });
    if (found.none && found.copies?.length) return { text: joinParts(copies, note) };
    if (found.none) return { text: joinParts(note || t(`plur1bus.${command}_${found.mediaUnchecked ? "media_unchecked" : "not_found"}`, { lang, tone, vars: { query: inlineText(query) } }), copies) };
    const choice = renderCandidateChoice(found.candidates, command, { lang, tone });
    return { text: [choice.text, t("plur1bus.refine_hint", { lang, tone, vars: { command: byId } }), copies, note].filter(Boolean).join("\n\n") };
  };

  const runForgetCommand = async (commandCtx, suppliedMemoryCtx = null, suppliedAgentContext = null) => {
    try {
      const deniedLen = checkSemanticArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = suppliedMemoryCtx ? requireEnabledWorkspace(suppliedMemoryCtx) : await resolveEnabledMemoryContext(commandCtx);
      const denied = checkMemoryAuth(memoryCtx, commandCtx, { destructive: true });
      if (denied) return denied;
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const args = (commandCtx.args || "").trim();
      const agentId = memoryCtx.agentId;
      const summarizer = makeQuerySummarizer(mergingFor(agentId) ? recallQueryLlmCfg : null, host.logger, agentId, {
        runtimeLlm: commandCtx?.runtimeContext?.llm,
      });

      // Completion: /forget confirm <token>
      const confirmation = parseConfirmationCommand(args);
      if (confirmation.requested) {
        if (!confirmation.nonce) {
          return { text: t("plur1bus.confirm_failed", { lang, tone, vars: { reason: confirmation.error || "invalid_format" } }) };
        }
        const { pending, error } = completePendingConfirmation({
          confirmationStore,
          confirmationIndex,
          expectedCommand: "forget",
          memoryCtx,
          nonce: confirmation.nonce,
        });
        if (error) return { text: t("plur1bus.confirm_failed", { lang, tone, vars: { reason: error } }) };
        const outcome = await runMemoryOp(() => engineMemory.forget(pending.targetId, commandPrincipal(memoryCtx), commandAgentContext(commandCtx, suppliedAgentContext)));
        if (!outcome.ok) return memoryOpFailureReply("forget", outcome, { lang, tone, query: pending.targetId });
        return { text: joinParts(
          t("plur1bus.forget_done", { lang, tone, vars: { id: pending.targetId } }),
          linkedMediaNote(outcome.value.media, { lang, tone }),
          await ownCopiesNote(memoryCtx, pending.targetId, "forget", { lang, tone }),
        ) };
      }

      // Initiation
      if (!args) return { text: t("plur1bus.forget_usage", { lang, tone }) };
      const normalized = await normalizeCommandInput({ kind: "forget-intent", text: args, summarizer, logger: host.logger, lang, tone });
      if (normalized.error) return { text: `❌ ${normalized.error}` };
      const found = await resolveEditTarget(commandCtx, memoryCtx, normalized.canonicalText, { command: "forget", asTyped: args });
      const miss = editTargetMiss(found, { command: "forget", query: normalized.canonicalText, byId: "/forget <ID>", lang, tone });
      if (miss) return miss;
      const card = found.card;
      const confirmationIdentity = resolveConfirmationIdentity(memoryCtx);
      const confirm = createConfirmation({
        userId: confirmationIdentity.userId,
        chatId: confirmationIdentity.chatId,
        command: "forget",
        targetId: card.id,
      });
      rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
      return { text: joinParts(
        t(found.auditMissing ? "plur1bus.forget_audit_confirm_text" : found.media ? "plur1bus.forget_media_confirm_text" : "plur1bus.forget_confirm_text", { lang, tone, vars: { title: inlineText(card.title || card.id), token: confirm.nonce } }),
        // Retracting a copy leaves the media alone.
        found.media || found.shared ? "" : linkedMediaPreviewNote(await previewLinkedMedia?.({ card, agentId }), { lang, tone }),
        found.media ? "" : await ownCopiesNote(memoryCtx, card.id, "forget", { lang, tone }),
      ) };
    } catch (err) {
      return commandFailure("forget", err, resolveDenialLocale(commandCtx));
    }
  };

  // Controls and bidi marks could show the reviewer a different text.
  const correctionPreview = value => {
    const text = replaceOutsideEmoji(String(value),
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029]|(?![\ufe00-\ufe0f])\p{Default_Ignorable_Code_Point}/gu, () => " ");
    const shown = sliceUtf16Safe(text, 0, CORRECTION_PREVIEW_CHARS);
    return codeBlock(shown === text ? text : shown + "…");
  };

  const runCorrectCommand = async (commandCtx, suppliedMemoryCtx = null, suppliedAgentContext = null) => {
    try {
      const deniedLen = checkSemanticArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = suppliedMemoryCtx ? requireEnabledWorkspace(suppliedMemoryCtx) : await resolveEnabledMemoryContext(commandCtx);
      const denied = checkMemoryAuth(memoryCtx, commandCtx, { destructive: true });
      if (denied) return denied;
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const args = (commandCtx.args || "").trim();
      const agentId = memoryCtx.agentId;
      const summarizer = makeQuerySummarizer(mergingFor(agentId) ? recallQueryLlmCfg : null, host.logger, agentId, {
        runtimeLlm: commandCtx?.runtimeContext?.llm,
      });

      // Completion: /correct confirm <token>
      const confirmation = parseConfirmationCommand(args);
      if (confirmation.requested) {
        if (!confirmation.nonce) {
          return { text: t("plur1bus.confirm_failed", { lang, tone, vars: { reason: confirmation.error || "invalid_format" } }) };
        }
        const { pending, error } = completePendingConfirmation({
          confirmationStore,
          confirmationIndex,
          expectedCommand: "correct",
          memoryCtx,
          nonce: confirmation.nonce,
        });
        if (error) return { text: t("plur1bus.confirm_failed", { lang, tone, vars: { reason: error } }) };

        // Step 12 (plan) — explicit trust-status transition surface,
        // folded into /correct's existing confirmation flow rather
        // than a new command. Same nonce machinery, same
        // checkMemoryAuth(destructive: true) gate already passed
        // above — no new authorization surface.
        if (pending.payload?.trustStatus) {
          const targetStatus = pending.payload.trustStatus;
          try {
            const result = await pool.withDb(agentId, async (rawDb) => {
              await rawDb.init();
              return applyEpistemicStatusToLanceDb(rawDb, pending.targetId, targetStatus, {
                expectedStatus: pending.payload.oldStatus,
                ctx: memoryCtx,
                actor: decidedByOf(commandCtx, memoryCtx?.userPrincipal || memoryCtx?.userId || "telegram:/correct"),
                // The tier only picks the legal transitions; an operator has the owner's.
                actorTier: "human",
                reason: isOperatorCommand(commandCtx) ? "operator review via /correct trust" : "human review via /correct trust",
                // Authorized by reaching this point at all: destructive-op
                // auth already checked above, and the nonce-confirmation
                // round-trip (same UX as content correction) already
                // completed — the same security bar transitionEpistemicStatus()
                // requires for "trusted"/"invalidated" targets.
                authorized: true,
                workspaceDir: memoryCtx.workspaceDir,
              });
            });
            if (!result.ok) return { text: t("plur1bus.correct_trust_failed", { lang, tone, vars: { error: result.reason || "unknown" } }) };
            return { text: t("plur1bus.correct_trust_done", { lang, tone, vars: { id: pending.targetId, status: targetStatus } }) };
          } catch (err) {
            return commandFailure("correct_trust", err, { lang, tone });
          }
        }

        const newText = pending.payload?.newText || "";
        if (!newText) return { text: t("plur1bus.confirm_failed", { lang, tone, vars: { reason: "missing_payload" } }) };
        const validated = validateCorrectionText(newText);
        if (!validated.ok) return { text: `❌ ${inputErrorText(validated, { lang, tone })}` };
        // Engine.memory.correct writes the new version through the same
        // safeUpdate path this command always used (fresh summary, evidence
        // line, Neo reconsolidation, reinforcement; engine/memory-ops/write.js).
        const outcome = await runMemoryOp(() => engineMemory.correct(pending.targetId, newText, commandPrincipal(memoryCtx), commandAgentContext(commandCtx, suppliedAgentContext)));
        if (!outcome.ok) return memoryOpFailureReply("correct", outcome, { lang, tone, query: pending.targetId });
        return { text: joinParts(
          t("plur1bus.correct_done", { lang, tone, vars: { id: outcome.value.id } }),
          await ownCopiesNote(memoryCtx, outcome.value.id, "corrected", { lang, tone }),
        ) };
      }

      // Initiation
      if (!args) return { text: t("plur1bus.correct_usage", { lang, tone }) };

      // Trust-status initiation: "/correct trust <status> <query>".
      // Deliberately a distinct, unambiguous prefix so it can never be
      // confused with parseCorrection's "<old> zu <new>" / "<old> -> <new>"
      // content-correction grammar.
      const trustMatch = args.match(/^trust\s+(\S+)\s+(.+)$/i);
      if (trustMatch) {
        const requestedStatus = trustMatch[1].toLowerCase();
        const trustQuery = trustMatch[2].trim();
        if (!EPISTEMIC_STATUSES.includes(requestedStatus)) {
          return { text: t("plur1bus.correct_trust_invalid_status", { lang, tone, vars: { status: trustMatch[1], valid: EPISTEMIC_STATUSES.join(", ") } }) };
        }
        // The status is written to the agent's own table only.
        const trustFound = await resolveEditTarget(commandCtx, memoryCtx, trustQuery, { command: "correct", includeShared: false });
        const trustMiss = editTargetMiss(trustFound, { command: "correct", query: trustQuery, byId: `/correct trust ${requestedStatus} <ID>`, lang, tone });
        if (trustMiss) return trustMiss;
        const trustCard = trustFound.card;
        const currentStatus = normalizeEpistemicStatus(trustCard.epistemicStatus);
        if (!isLegalEpistemicTransition(currentStatus, requestedStatus, "human")) {
          return { text: t("plur1bus.correct_trust_illegal_transition", { lang, tone, vars: { from: currentStatus, to: requestedStatus } }) };
        }
        const trustConfirmationIdentity = resolveConfirmationIdentity(memoryCtx);
        const trustConfirm = createConfirmation({
          userId: trustConfirmationIdentity.userId,
          chatId: trustConfirmationIdentity.chatId,
          command: "correct",
          targetId: trustCard.id,
        });
        trustConfirm.payload = { trustStatus: requestedStatus, oldStatus: currentStatus };
        rememberPendingConfirmation(confirmationStore, confirmationIndex, trustConfirm);
        return { text: t("plur1bus.correct_trust_confirm_text", { lang, tone, vars: {
          title: inlineText(trustCard.title || trustCard.id),
          from: currentStatus,
          to: requestedStatus,
          token: trustConfirm.nonce,
        } }) };
      }

      const parsed = parseCorrection(args);
      if (!parsed) {
        return { text: t("plur1bus.correct_no_separator", { lang, tone }) };
      }
      const [oldNorm, newNorm] = await Promise.all([
        normalizeCommandInput({ kind: "correction-old", text: parsed.old, summarizer, logger: host.logger, lang, tone }),
        normalizeCommandInput({
          kind: "correction-new",
          text: parsed.new,
          summarizer,
          maxDirectChars: INPUT_LIMITS.CORRECTION_TEXT,
          logger: host.logger,
          lang,
          tone,
        }),
      ]);
      if (oldNorm.error) return { text: `❌ ${oldNorm.error}` };
      if (newNorm.error) return { text: `❌ ${newNorm.error}` };
      const validatedCanonicalCorrection = validateCorrectionText(newNorm.canonicalText);
      if (!validatedCanonicalCorrection.ok) return { text: `❌ ${inputErrorText(validatedCanonicalCorrection, { lang, tone })}` };
      const found = await resolveEditTarget(commandCtx, memoryCtx, oldNorm.canonicalText, { command: "correct", asTyped: parsed.old });
      const miss = editTargetMiss(found, { command: "correct", query: oldNorm.canonicalText, byId: "/correct <ID> -> …", lang, tone });
      if (miss) return miss;
      const card = found.card;
      if (parsed.ambiguous && !confirmsSplit(card, parsed)) return { text: t("plur1bus.correct_ambiguous", { lang, tone }) };
      const confirmationIdentity = resolveConfirmationIdentity(memoryCtx);
      const confirm = createConfirmation({
        userId: confirmationIdentity.userId,
        chatId: confirmationIdentity.chatId,
        command: "correct",
        targetId: card.id,
      });
      // `oldText` ist der tatsächlich gespeicherte Inhalt, NICHT der
      // Suchbegriff des Nutzers. Der Suchbegriff findet die Karte nur
      // unscharf (resolveCandidates ohne Mindestscore), also muss der
      // Nutzer vor dem Bestätigen sehen, was er wirklich überschreibt —
      // ein 80-Zeichen-Titel reicht dafür nicht. Gleichzeitig protokolliert
      // `updateEvidence` damit den echten Vorher-Zustand statt der Suchanfrage.
      confirm.payload = { newText: newNorm.canonicalText, oldText: card.text || card.summary || "" };
      rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
      return { text: joinParts(t("plur1bus.correct_confirm_text", { lang, tone, vars: {
        title: inlineText(card.title || card.id),
        oldText: correctionPreview(confirm.payload.oldText),
        newText: correctionPreview(newNorm.canonicalText),
        token: confirm.nonce,
      } }), await ownCopiesNote(memoryCtx, card.id, "correct", { lang, tone })) };
    } catch (err) {
      return commandFailure("correct", err, resolveDenialLocale(commandCtx));
    }
  };

  /**
   * Critical-Memory-Review: Listenansicht und die Aktionen accept /
   * reject / edit über Kurzreferenzen (oder vollständige UUID als
   * Kompatibilitätsfallback). Accept/Reject/Edit teilen denselben
   * Resolver. Reject ist nicht-destruktiv (verwirft nur die besondere
   * Kennzeichnung). Löschen/Archivieren bleibt die getrennte, bestätigte
   * /forget-Aktion.
   */
  const runCriticalCommand = async (commandCtx, suppliedMemoryCtx = null, { privateOnly = false } = {}) => {
    try {
      const deniedLen = checkSemanticArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = suppliedMemoryCtx || await resolveRegisteredMemoryContext(commandCtx);
      if (privateOnly && memoryCtx.chatKind !== "private") return undefined;
      requireEnabledWorkspace(memoryCtx);
      const agentId = memoryCtx.agentId;
      let tokens = (commandCtx.args || "").trim().split(/\s+/).filter(Boolean);
      if ((tokens[0] || "").toLowerCase() === "critical") tokens = tokens.slice(1);
      const subKey = (tokens[0] || "").toLowerCase();
      const ref = tokens[1] || "";

      const isList = !subKey || subKey === "list";
      const isAction = ["accept", "reject", "edit", "show"].includes(subKey);
      if (!isList && !isAction) {
        return { text: t("critical.usage", resolveDenialLocale(commandCtx)) };
      }

      // Authorize before locale I/O and LanceDB scans. Showing pending evidence
      // requires the same human authority as editing it.
      const denied = await checkAuth(memoryCtx, isAction ? { destructive: true, chatKind: memoryCtx.chatKind } : { chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;

      const { lang, tone } = resolveCommandLocale(commandCtx);
      if (isAction && !ref) return { text: t("critical.usage", { lang, tone }) };

      let pending = [];
      try {
        // ctx erzwingt die Per-Karten-ACL. Der Filter läuft VOR
        // assignShortRefs, damit eine fremde Karte gar keine Kurzreferenz
        // bekommt — Liste, accept, reject und edit sind damit gleichzeitig
        // abgedeckt (edit gab zuvor card.title aus, also echten Inhalt).
        pending = await memoryDbAdapter.findPendingCriticalReviews(agentId, { ctx: memoryCtx, forReferences: true });
      } catch (err) {
        host.logger.warn(`plur1bus critical[${agentId}]: findPendingCriticalReviews failed: ${describeError(err)}`);
        return { text: t("critical.read_failed", { lang, tone }), outcome: "retry" };
      }
      const refMap = assignShortRefs((pending || []).map((c) => c.id));

      // Listenansicht. `list` ist in isSensitiveChatRead bereits
      // autorisiert und muss denselben Pfad nehmen wie der leere subKey —
      // sonst landet es im Usage-Zweig.
      if (!subKey || subKey === "list") {
        if (!pending || pending.length === 0) {
          return { text: t("critical.list_empty", { lang, tone }) };
        }
        const lines = [t("critical.list_headline", { lang, tone })];
        pending.slice(0, 500).forEach((card, index) => {
          lines.push(t("critical.list_item", {
            lang, tone,
            vars: { index: index + 1, ref: refMap.get(card.id) || "", type: translateType(card.type, lang) },
          }));
        });
        lines.push("", t("critical.usage", { lang, tone }));
        return { text: lines.join("\n") };
      }

      // Bulk: `accept all`, `reject all`, or several references at once.
      // Each reference resolves against the same authorized pending set;
      // unknown or ambiguous ones are reported, the rest is applied.
      const refs = tokens.slice(1);
      const wantsAll = refs.length === 1 && refs[0].toLowerCase() === "all";
      const pendingById = new Map(pending.map((card) => [card.id, card]));
      const decide = async (id) => {
        try {
          const type = pendingById.get(id).type;
          return subKey === "accept"
            ? await memoryDbAdapter.markCriticalAccepted(agentId, id, type)
            : await memoryDbAdapter.markCriticalRejected(agentId, id, type);
        } catch (error) {
          safeWarn(host.logger, "critical.command-failed", error);
          return { ok: false };
        }
      };
      if (["accept", "reject"].includes(subKey) && (wantsAll || refs.length > 1)) {
        if (!pending || pending.length === 0) return { text: t("critical.list_empty", { lang, tone }) };
        const targets = [];
        const skipped = [];
        if (wantsAll) {
          for (const card of pending.slice(0, 500)) targets.push(card.id);
        } else {
          for (const candidate of refs) {
            const one = resolveShortRef(candidate, pending);
            if (one.ok && !targets.includes(one.id)) targets.push(one.id);
            else if (!one.ok) skipped.push(candidate);
          }
        }
        if (targets.length === 0) return { text: t("critical.not_found", { lang, tone, vars: { ref: refs.join(", ") } }) };
        let done = 0;
        const failed = [];
        for (const id of targets) {
          const result = await decide(id);
          if (result?.ok) done += 1;
          else failed.push(refMap.get(id) || id.slice(-5));
        }
        const lines = [t(subKey === "accept" ? "critical.bulk_accepted" : "critical.bulk_rejected", { lang, tone, vars: { count: done } })];
        if (skipped.length > 0) lines.push(t("critical.bulk_skipped", { lang, tone, vars: { refs: skipped.join(", ") } }));
        if (failed.length > 0) lines.push(t("critical.failed", { lang, tone, vars: { error: failed.join(", ") } }));
        return { text: lines.join("\n") };
      }

      const resolved = resolveShortRef(ref, pending || []);
      if (!resolved.ok) {
        if (resolved.error === "ambiguous") {
          const suggestions = (resolved.suggestions || []).join(t("critical.or", { lang, tone }));
          return { text: t("critical.ambiguous", { lang, tone, vars: { ref, suggestions } }) };
        }
        if (resolved.error === "invalid_format") {
          return { text: t("critical.invalid_ref", { lang, tone }) };
        }
        return { text: t("critical.not_found", { lang, tone, vars: { ref } }) };
      }
      const fullId = resolved.id;
      const card = pendingById.get(fullId);
      if (!card) return { text: t("critical.not_found", { lang, tone, vars: { ref } }) };

      if (subKey === "accept") {
        const result = await decide(fullId);
        if (result?.error === "not_pending") return { text: t("critical.already_handled", { lang, tone }) };
        if (!result?.ok) return { text: t("critical.write_failed", { lang, tone }), outcome: "retry" };
        return { text: t("critical.accepted", { lang, tone }), outcome: "accepted" };
      }
      if (subKey === "reject") {
        const result = await decide(fullId);
        if (result?.error === "not_pending") return { text: t("critical.already_handled", { lang, tone }) };
        if (!result?.ok) return { text: t("critical.write_failed", { lang, tone }), outcome: "retry" };
        return { text: t("critical.rejected", { lang, tone }), outcome: "rejected" };
      }
      const originGate = commandOriginGate(commandCtx, memoryCtx);
      if (originGate) {
        const row = await memoryDbAdapter.getCardRaw(agentId, fullId);
        if (!row) return { text: t("critical.not_found", { lang, tone, vars: { ref } }) };
        if (!originGate.admits(projectRecallEntry(row))) return { text: withheldNote(originGate.withheld(), { lang, tone }) };
      }
      const preview = buildPreview(card, { lang, hideTypes: cfg.criticalPush?.hideTypes });
      if (subKey === "show") {
        return { text: [`[${refMap.get(fullId)}] ${translateType(card.type, lang)}`, inlineText(preview.exact) || preview.reason, t("critical.usage", { lang, tone })].join("\n") };
      }
      // Never reveal a suppressed credential in a correction hint.
      const title = sliceUtf16Safe(preview.exact, 0, 80);
      const command = `/plur1bus correct ${title || t("critical.edit_description", { lang, tone })} -> ${t("critical.edit_text", { lang, tone })}`;
      return { text: t("critical.edit_hint", { lang, tone, vars: { command: inlineText(command) } }) };
    } catch (err) {
      if (privateOnly && !["workspace_disabled", "migration_switching"].includes(err?.code)) {
        host.logger.warn(`plur1bus critical: private_command_failed: ${describeError(err)}`);
        return undefined;
      }
      const { lang, tone } = resolveDenialLocale(commandCtx);
      if (err?.code !== "workspace_disabled") safeWarn(host.logger, "critical.command-failed", err);
      return { text: t("critical.write_failed", { lang, tone }), ...workspaceUnavailableReply(err, { lang, tone }), outcome: "retry" };
    }
  };

  // A quoted reply to a Critical Push ("bitte alle akzeptieren" under a
  // quoted push) is answered here, before the agent: the references come
  // out of the quote the host hands over, the decision out of the reply,
  // and the same authorized critical command does the work. Anything
  // less than an unambiguous decision falls through to the agent.
  // The host fires `before_dispatch` for a chat message (with the quoted
  // text as replyToBody) and `before_agent_reply` on the agent-runner
  // path; both are claiming hooks, so the same handler serves both and
  // whichever fires first with a quoted push answers.
  if (typeof api.on === "function" && cfg.criticalPush?.enabled !== false) {
    const answerQuotedCriticalReply = async (event, context) => {
      try {
        if (event?.isGroup === true || context?.isGroup === true) return undefined;
        const command = buildCriticalReplyCommand({
          body: typeof event?.body === "string" ? event.body : event?.content,
          replyToBody: event?.replyToBody,
        });
        if (!command) return undefined;
        const sessionKey = String(context?.sessionKey || event?.sessionKey || "");
        const sessionChat = chatContextFromSessionKey(sessionKey);
        if (sessionChat.kind === "group" || sessionChat.kind === "channel") return undefined;
        const agentId = /^agent:([^:]+):/.exec(sessionKey)?.[1];
        const channel = String(context?.channelId || event?.channel || "");
        const senderId = String(context?.senderId ?? event?.senderId ?? "");
        const conversationId = String(context?.conversationId ?? "");
        if (!agentId || !channel || !senderId || !conversationId) return undefined;
        const rawChatType = String(
          event?.chatType || context?.chatType || context?.channelContext?.chatType || event?.channelContext?.chatType || "",
        ).trim().toLowerCase();
        if (rawChatType && !["direct", "dm", "private"].includes(rawChatType)) return undefined;
        const lowerChannel = channel.toLowerCase();
        // Telegram private DMs always have conversationId === senderId, positive
        // numeric IDs, and no :topic:/:direct-topic: suffix. OpenClaw leaves
        // event.isGroup false for broadcast channels and untitled groups.
        const conversation = parseDeliveryRoute(conversationId, { provider: lowerChannel, source: "callback" });
        if (lowerChannel === "telegram") {
          if (conversation?.peerId !== senderId || conversation.threadId) return undefined;
        } else {
          if (/^(?:channel|group|room|guild|thread|supergroup):/i.test(conversationId)) return undefined;
          // Non-Telegram chats under session.groupScope="main" have an unknown
          // session kind; require positive direct-chat proof before routing.
          if (sessionChat.kind !== "direct" && !(conversation && event?.isGroup === false)) {
            return undefined;
          }
        }
        const target = lowerChannel === "discord" && /^user:/i.test(conversationId)
          ? conversationId
          : `${channel}:${conversationId}`;
        const result = await runCriticalCommand({
          args: command.args,
          lang: command.lang,
          agentId,
          sessionKey,
          channel,
          accountId: context?.accountId,
          senderId,
          from: target,
          to: target,
          config: api.config,
          getCurrentConversationBinding: () => null,
          message: { from: { id: senderId }, chat: { id: conversationId } },
        }, null, { privateOnly: true });
        const text = typeof result?.text === "string" ? result.text : "";
        if (!text) return undefined;
        host.logger.info(`plur1bus critical[${agentId}]: quoted-reply ${command.action} for ${command.refs.length} reference(s)`);
        return { handled: true, text, reply: { text } };
      } catch {
        host.logger.warn("plur1bus critical: quoted_reply_failed");
        return undefined;
      }
    };
    // 7.16.10: Klick auf „Annehmen“/„Ablehnen“ unter einer Push-Karte.
    // Derselbe autorisierte Critical-Befehl wie beim Tippen oder
    // Zitieren erledigt die Arbeit; der Host prüft den Absender vorher
    // gegen die Telegram-Allowlist.
    if (cfg.criticalPush?.buttons !== false && typeof api.registerInteractiveHandler === "function") {
      const cardLang = cfg.language === "en" ? "en" : "de";
      const handleCriticalButton = async (ctx) => {
        const decision = parseCriticalButtonPayload(ctx?.callback?.payload);
        if (!decision) return { handled: false };
        const refuse = () => ({ handled: true });
        if (ctx.isGroup !== false || ctx.auth?.isAuthorizedSender !== true) return refuse();
        const senderId = String(ctx.senderId ?? "");
        const conversationId = String(ctx.conversationId ?? ctx.callback?.chatId ?? "");
        const callbackChatId = ctx.callback?.chatId != null ? String(ctx.callback.chatId) : "";
        if (!senderId || !conversationId) return refuse();
        // Die Karte gehört dem Agenten aus den Callback-Daten; ein Klick
        // zählt nur über dessen eigenen Telegram-Bot und im Direktchat
        // mit dem Absender selbst.
        const conversation = parseDeliveryRoute(conversationId, { provider: "telegram", source: "callback" });
        if (conversation?.peerId !== senderId || conversation.threadId
          || (callbackChatId && callbackChatId !== conversationId)) return refuse();
        const accountId = telegramAccountId(ctx.accountId);
        if (!accountId || boundTelegramAccountId(decision.agentId, api.config) !== accountId) return refuse();
        const target = `telegram:${conversationId}`;
        let outcome = "failed";
        try {
          const result = await runCriticalCommand({
            args: `critical ${decision.action} ${decision.ref}`,
            lang: cardLang,
            agentId: decision.agentId,
            sessionKey: `agent:${decision.agentId}:telegram:${accountId}:direct:${conversationId}`,
            channel: "telegram",
            accountId,
            senderId,
            from: target,
            to: target,
            config: api.config,
            getCurrentConversationBinding: () => null,
            message: { from: { id: senderId }, chat: { id: conversationId, type: "private" } },
          });
          if (result?.outcome === "retry") {
            await ctx.respond.reply({ text: result.text });
            return refuse();
          }
          if (result?.outcome === "accepted" || result?.outcome === "rejected") outcome = result.outcome;
          host.logger.info(`plur1bus critical[${decision.agentId}]: button ${decision.action} ${decision.ref} -> ${outcome}`);
        } catch {
          host.logger.warn(`plur1bus critical[${decision.agentId}]: button_action_failed ref=${decision.ref}`);
          return refuse();
        }
        const base = typeof ctx.callback?.messageText === "string" ? ctx.callback.messageText : "";
        const original = extractCriticalRefs(base, { bound: true }).find(ref => normalizeShortRef(ref).value === decision.ref);
        const displayRef = original?.split(".")[0] ?? criticalPushRef({ id: decision.ref, shortRef: decision.ref.slice(-5) });
        const line = criticalDecisionLine(displayRef, outcome, { lang: cardLang });
        try {
          if (base) await ctx.respond.editMessage({ text: `${base}\n\n${line}` });
          else {
            await ctx.respond.clearButtons();
            await ctx.respond.reply({ text: line });
          }
        } catch {
          host.logger.warn(`plur1bus critical[${decision.agentId}]: button_update_failed ref=${decision.ref}`);
        }
        return { handled: true };
      };
      try {
        api.registerInteractiveHandler({
          channel: "telegram",
          namespace: CRITICAL_BUTTON_NAMESPACE,
          handler: handleCriticalButton,
        });
        criticalButtonState.ready = true;
      } catch (error) {
        host.logger.warn(`memory-lancedb-namespaced: could not register critical buttons: ${describeError(error)}`);
      }
    }
    for (const hookName of ["before_dispatch", "before_agent_reply"]) {
      try {
        api.on(hookName, answerQuotedCriticalReply);
      } catch (error) {
        host.logger.warn(`memory-lancedb-namespaced: could not listen on ${hookName}: ${describeError(error)}`);
      }
    }
  }

  const reviewsEnabled = reviewButtons && reviewTransport && (
    cfg.review?.mergePush !== false || cfg.review?.modelButtons !== false || cfg.review?.morningButtons !== false
  );
  if (reviewsEnabled) {
    Object.assign(reviewTransport, createReviewQuestions({
      api, host, cfg, reviewButtons, memoryWorkspaceAliases, resolveRegisteredMemoryContext,
    }));
  }

  // Bind the owner again on each tap. An inbound allowlist is never a
  // delivery address. Reject group/topic syntax even if it normalizes to
  // what looks like a positive numeric peer.
  if ((reviewsEnabled || legacyReminderHandler) && typeof api.registerInteractiveHandler === "function") {
    const resolveOwner = async (agentId, originalSession) => {
      const delivery = telegramReviewOwner(agentId, api.config, cfg);
      if (!delivery) return null;
      const { to, accountId } = delivery;
      const sessionKey = originalSession || `agent:${agentId}:telegram:${accountId}:direct:${to}`;
      const memoryCtx = await resolveRegisteredMemoryContext({
        agentId, sessionKey, channel: "telegram", accountId, senderId: to, config: api.config,
        from: "telegram:direct:" + to, to: "telegram:direct:" + to,
        getCurrentConversationBinding: () => null,
        message: { from: { id: to }, chat: { id: to, type: "private" } },
      }, { requireWorkspace: true, requireUser: true });
      if (memoryCtx.accountId !== accountId || memoryCtx.chatId !== to || memoryCtx.userId !== to) return null;
      return {
        memoryCtx,
        async send({ text, buttons, verbatim }) {
          const adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
          // Telegram must not fetch an address from a private note for a link preview.
          const telegram = { buttons, ...(verbatim && { linkPreview: false }) };
          const message = { cfg: api.config, accountId, to, payload: { text, channelData: { telegram } } };
          const sent = await (verbatim ? sendTelegramVerbatim(adapter, message) : adapter.sendPayload({ ...message, text }));
          if (!sent || sent.ok === false || sent.outcome === "not_sent") throw new Error("review delivery failed");
          return sent;
        },
      };
    };
    try {
      api.registerInteractiveHandler({
        channel: "telegram", namespace: REVIEW_NAMESPACE,
        async handler(event) {
          const payload = event?.callback?.payload;
          // Through 7.29.1 Telegram reminders also used plurr. Forward only
          // their action codes to the original parser and authorization checks.
          if (typeof payload !== "string") return { handled: false };
          if (legacyReminderHandler && /^[ynht]:/.test(payload)) return legacyReminderHandler(event);
          if (!reviewsEnabled || !/^[pr]:m?[a-f0-9]{48}$/.test(payload)
              || (cfg.review?.morningButtons === false && payload[2] === "m")) return { handled: false };
          const senderId = String(event.senderId ?? "");
          const chatId = String(event.conversationId ?? event.callback.chatId ?? "");
          const handled = { handled: true };
          if (event.isGroup !== false || event.auth?.isAuthorizedSender !== true || !senderId || senderId !== chatId
            || String(event.callback.chatId ?? chatId) !== chatId || !event.accountId) return handled;
          try {
            const result = await reviewButtons.click({ payload, senderId, chatId, accountId: telegramAccountId(event.accountId) });
            if (!result) return handled;
            if (result.retry) await event.respond.reply({ text: result.text });
            else if (!result.text) await event.respond.clearButtons();
            else {
              try { await event.respond.editMessage({ text: result.text }); }
              catch { await event.respond.reply({ text: result.text }); }
            }
          } catch {
            host.logger.warn("plur1bus review: interactive handling failed");
          }
          return handled;
        },
      });
      if (reviewsEnabled) reviewTransport.owner = resolveOwner;
    } catch {
      host.logger.warn("plur1bus review: interactive handler unavailable");
    }
  }

  // 7.26.0: Knoepfe unter der Stufen-Vorschau. Derselbe Bestaetigungsweg wie
  // `/plur1bus level confirm <nonce>`; der Host prueft den Absender vorher
  // gegen die Telegram-Allowlist, nur Direktchat, nur der gebundene Bot.
  if (typeof api.registerInteractiveHandler === "function") {
    const parseLevelCallbackChat = (ctx) => {
      const senderId = String(ctx.senderId ?? "");
      const rawConversation = String(ctx.conversationId ?? ctx.callback?.chatId ?? "");
      const route = parseDeliveryRoute(rawConversation, { provider: "telegram", source: "callback" });
      if (!route) return null;
      const { peerId: chatFromConversation, threadId: topicFromConversation } = route;
      const parentChat = ctx.parentConversationId != null ? String(ctx.parentConversationId) : "";
      const callbackChatId = ctx.callback?.chatId != null ? String(ctx.callback.chatId) : "";
      const chatId = parentChat || chatFromConversation;
      if (!senderId || !chatId || !/^[1-9]\d*$/.test(chatId) || chatId !== senderId || chatFromConversation !== chatId) return null;
      if (callbackChatId && callbackChatId !== chatId) return null;
      const explicitThreadId = ctx.threadId != null && String(ctx.threadId) !== "" ? String(ctx.threadId) : "";
      if (explicitThreadId && topicFromConversation && explicitThreadId !== topicFromConversation) return null;
      return { senderId, chatId, threadId: explicitThreadId || topicFromConversation };
    };
    const handleLevelButton = async (ctx) => {
      const decision = parseLevelButtonPayload(ctx?.callback?.payload);
      if (!decision) return { handled: false };
      const refuse = () => ({ handled: true });
      if (ctx.isGroup !== false || ctx.auth?.isAuthorizedSender !== true) return refuse();
      const chatInfo = parseLevelCallbackChat(ctx);
      if (!chatInfo) return refuse();
      const pendingKey = confirmationIndex.get(decision.nonce);
      const pending = pendingKey ? confirmationStore.get(pendingKey) : null;
      const agentId = pending?.command === "level" ? pending.payload?.chatAgentId : null;
      if (!agentId) {
        try {
          await ctx.respond.clearButtons();
        } catch (error) {
          safeDebug(host.logger, "level.button-clear", error);
        }
        return refuse();
      }
      const normalizedAccount = telegramAccountId(ctx.accountId);
      if (!normalizedAccount || boundTelegramAccountId(agentId, api.config) !== normalizedAccount) return refuse();
      if (pending.payload?.chatChannel !== "telegram") return refuse();
      if (!pending.payload?.chatAccountId || pending.payload.chatAccountId !== normalizedAccount) return refuse();
      if (!pending.payload?.chatPeerId || pending.payload.chatPeerId !== chatInfo.chatId) return refuse();
      if (String(pending.payload?.chatThreadId ?? "") !== chatInfo.threadId) return refuse();
      const sessionKey = typeof pending.payload?.chatSessionKey === "string" && pending.payload.chatSessionKey
        ? pending.payload.chatSessionKey
        : `agent:${agentId}:telegram:${normalizedAccount}:direct:${chatInfo.chatId}`;
      const target = `telegram:${chatInfo.chatId}`;
      const commandCtx = {
        args: "",
        agentId,
        sessionKey,
        channel: "telegram",
        accountId: normalizedAccount,
        senderId: chatInfo.senderId,
        from: target,
        to: target,
        ...(chatInfo.threadId ? { messageThreadId: chatInfo.threadId } : {}),
        config: api.config,
        getCurrentConversationBinding: () => null,
        message: { from: { id: chatInfo.senderId }, chat: { id: chatInfo.chatId, type: "private" } },
      };
      let line;
      try {
        const memoryCtx = await resolveEnabledMemoryContext(commandCtx);
        const reply = await completeLevelChange({
          commandCtx,
          memoryCtx,
          // Ein Klick ist eine Handlung der Person selbst, kein Hintergrundlauf.
          agentContext: { origin: "user", background: false },
          nonce: decision.nonce,
          accept: decision.accept,
          locale: resolveCommandLocale(commandCtx),
        });
        line = reply.text;
      } catch (error) {
        safeWarn(host.logger, "level.button-failed", error);
        const locale = resolveDenialLocale(commandCtx);
        line = workspaceUnavailableReply(error, locale)?.text ?? t("plur1bus.level.failed", locale);
      }
      try {
        const base = typeof ctx.callback?.messageText === "string" ? ctx.callback.messageText : "";
        if (base) await ctx.respond.editMessage({ text: `${base}\n\n${line}` });
        else {
          await ctx.respond.clearButtons();
          await ctx.respond.reply({ text: line });
        }
      } catch (error) {
        safeWarn(host.logger, "level.button-reply", error);
      }
      return { handled: true };
    };
    try {
      api.registerInteractiveHandler({ channel: "telegram", namespace: LEVEL_BUTTON_NAMESPACE, handler: handleLevelButton });
    } catch (error) {
      host.logger.warn(`memory-lancedb-namespaced: could not register level buttons: ${describeError(error)}`);
    }
  }

  // 7.17.0/7.17.1: /modus und die plurv-Knöpfe schalten Persona/Light der
  // Discord-Sprachräume, nur für den Besitzer (register-voice-mode.js).
  registerVoiceModeSwitch({ api, host, baseDbPath, lang: cfg.language === "en" ? "en" : "de" });

  /** Share a private memory into the bound workspace or user pool. */
  const runShareCommand = async (commandCtx) => {
    const { lang, tone } = resolveCommandLocale(commandCtx);
    const fail = (key, vars = {}) => ({ text: t(key, { lang, tone, vars }) });
    // Moved into lib/telegram-commands/memory-edit.js as shareFailureCode (E1
    // Task 6), which the typed MemoryOps `share` reuses for its own
    // "not-found" mapping; behaviour here is unchanged.
    const sourceDenied = shareFailureCode;
    // E1 Task 8: the share itself runs through Engine.memory.share. The
    // registration seam `shareCard` (plugin.js) stays only because
    // tests/b13-share-runtime.test.js drives the whole command against its
    // own in-memory stores through it; when a test injects one, the command
    // uses that primitive as before, and plugin.js hands over null otherwise.
    // Both branches answer the same shape, so the replies below are shared:
    // not-found and conflict (the source changed while sharing — the old
    // `sourceDenied` bucket) → share_not_found, approval-required → the
    // confirmation flow, anything else → share_failed. A `denied` arrives
    // after checkAuth passed, so it is logged and answered share_failed, not
    // with the whitelist hint (E1-R12 M1).
    const runShare = async (memoryCtx, sourceId, targetScope, allowSensitive) => {
      if (registeredShareCard) {
        const result = await registeredShareCard(pool, sharedMemoryPool, embeddings, memoryCtx.agentId, sourceId, {
          targetScope, ...(allowSensitive ? { allowSensitiveShare: true } : {}), ctx: memoryCtx, logger: host.logger,
        });
        if (result.ok) return { ok: true, sharedId: result.sharedId };
        return {
          ok: false,
          approvalRequired: Boolean(result.error?.startsWith("share.explicit approval required")),
          notFound: sourceDenied(result.error),
          denied: false,
        };
      }
      const outcome = await runMemoryOp(() => engineMemory.share(
        sourceId, targetScope, commandPrincipal(memoryCtx), commandAgentContext(commandCtx), { allowSensitive },
      ));
      if (outcome.ok) return { ok: true, sharedId: outcome.value.sharedId };
      return {
        ok: false,
        approvalRequired: outcome.code === "approval-required",
        // A visible shared copy is refused as "denied" by Engine.memory; /share keeps
        // its pre-E1 reply for it (share_not_found), like other non-owned sources (N1).
        notFound: outcome.code === "not-found" || outcome.code === "conflict"
          || outcome.reason === "shared-copy",
        denied: outcome.code === "denied",
        unsupported: outcome.code === "unsupported",
        // A verified-path pool that failed a safety check (unsafe-root,
        // acl-tool-unavailable, identity-changed) is not "not available on
        // this system": it needs a fix and a restart (E4.2).
        unsupportedAfterCheck: outcome.code === "unsupported" && outcome.reason !== undefined && outcome.reason !== "platform",
        error: outcome.error,
      };
    };
    const shareFailure = (result) => {
      if (result.denied && !result.notFound) host.logger.warn(`memory-lancedb-namespaced: /share refused by Engine.memory after checkAuth: ${result.error}`);
      if (result.unsupportedAfterCheck) return fail("plur1bus.share_safety_check_failed");
      if (result.unsupported) return fail("plur1bus.share_unsupported");
      return fail(result.notFound ? "plur1bus.share_not_found" : "plur1bus.share_failed");
    };
    try {
      const deniedLen = checkArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const raw = String(commandCtx?.args || "").trim();
      // Share deliberately accepts only its documented space-separated form;
      // other commands retain their existing confirmation grammar.
      const requestedConfirmation = /^confirm(?:\s|:|$)/i.test(raw);
      const confirmationMatch = raw.match(/^confirm\s+([0-9a-fA-F-]+)$/i);
      let confirmation = { requested: requestedConfirmation, nonce: "", error: "invalid_format" };
      if (confirmationMatch) {
        try { confirmation = { requested: true, nonce: safeUuid(confirmationMatch[1]) }; } catch {}
      }
      if (confirmation.requested) {
        if (!confirmation.nonce) return fail("plur1bus.confirm_failed", { reason: confirmation.error || "invalid_format" });
        // First bind the redeeming request to its host-authenticated context.
        let memoryCtx = await resolveEnabledMemoryContext(commandCtx);
        let denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const confirmationIdentity = resolveConfirmationIdentity(memoryCtx);
        emitCommandRuntimeHook("onShareConfirmationIdentity", {
          phase: "complete",
          identity: confirmationIdentity,
          rawChatId: memoryCtx.chatId,
        });
        const completed = completePendingConfirmation({
          confirmationStore, confirmationIndex, expectedCommand: "share", memoryCtx, nonce: confirmation.nonce,
        });
        if (completed.error) return fail("plur1bus.confirm_failed", { reason: completed.error });
        const targetScope = completed.pending.payload?.targetScope;
        const sourceId = completed.pending.payload?.sourceId;
        if (!['workspace', 'user'].includes(targetScope) || !safeUuid(sourceId)) return fail("plur1bus.confirm_failed", { reason: "invalid_payload" });
        // Re-resolve and re-authorize after redemption before touching the source writer.
        memoryCtx = await resolveEnabledMemoryContext(commandCtx, {
          requireWorkspace: targetScope === "workspace", requireUser: targetScope === "user",
        });
        denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const result = await runShare(memoryCtx, sourceId, targetScope, true);
        if (!result.ok) return shareFailure(result);
        return fail("plur1bus.share_done", { id: result.sharedId });
      }

      const parts = raw.split(/\s+/).filter(Boolean);
      if (parts.length < 1 || parts.length > 2 || (parts.length === 2 && parts[1] !== "--user")) return fail("plur1bus.share_usage");
      let sourceId;
      try { sourceId = safeUuid(parts[0]); } catch { return fail("plur1bus.share_usage"); }
      const targetScope = parts[1] === "--user" ? "user" : "workspace";
      const memoryCtx = await resolveEnabledMemoryContext(commandCtx, {
        requireWorkspace: targetScope === "workspace", requireUser: targetScope === "user",
      });
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      const result = await runShare(memoryCtx, sourceId, targetScope, false);
      if (result.ok) return fail("plur1bus.share_done", { id: result.sharedId });
      if (result.approvalRequired) {
        const identity = resolveConfirmationIdentity(memoryCtx);
        if (!identity.userId) return fail("plur1bus.share_user_required");
        emitCommandRuntimeHook("onShareConfirmationIdentity", {
          phase: "create",
          identity,
          rawChatId: memoryCtx.chatId,
        });
        const pending = createConfirmation({ userId: identity.userId, chatId: identity.chatId, command: "share", targetId: sourceId });
        // Never retain source content in a command confirmation.
        pending.payload = { targetScope, sourceId };
        rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
        return fail("plur1bus.share_confirm_text", { token: pending.nonce });
      }
      return shareFailure(result);
    } catch (error) {
      if (error?.code !== "workspace_disabled") safeWarn(host.logger, "share.command-failed", error);
      return workspaceUnavailableReply(error, resolveDenialLocale(commandCtx)) || fail("plur1bus.share_failed");
    }
  };

  const runMemoryFeedbackCommand = async (commandCtx) => {
    try {
      const deniedLen = checkArgsLength(commandCtx);
      if (deniedLen) return deniedLen;
      const memoryCtx = await resolveEnabledMemoryContext(commandCtx);
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const args = (commandCtx.args || "").trim();
      const parsed = parseMemoryFeedback(args);
      if (!parsed) {
        return { text: t("plur1bus.mf_usage", { lang, tone }) };
      }
      const workspaceDir = memoryCtx.workspaceDir || null;
      if (!workspaceDir) {
        return { text: t("plur1bus.mf_no_workspace", { lang, tone }) };
      }
      // Feedback nur fuer eine Erinnerung, die es gibt: bis 09.09.2026
      // nahm /mf jede wohlgeformte UUID an und schrieb sie ins
      // Feedback-Log, wo der Bericht sie dann als Top-Treffer zaehlte.
      // Geloeschte Karten bekommen dieselbe Meldung wie unbekannte —
      // kein Existenz-Orakel fuer Tombstones.
      // Shared copies too: the rating is only an entry in this agent's own log.
      const findTarget = async () => await memoryDbAdapter.getCard(memoryCtx.agentId, parsed.memoryId, { ctx: memoryCtx })
        || (await findMemoryAcrossAccessPools({
          privatePool: pool, sharedPool: sharedMemoryPool, agent: memoryCtx.agentId, id: parsed.memoryId,
          ctx: { ...memoryCtx, logger: host.logger }, strict: true,
        }))?.card;
      const target = await findTarget()
        .catch(async (err) => {
          // A failed read is not evidence that the memory does not exist.
          await waitForTimeoutSettlement(err);
          throw err;
        });
      if (!target || String(target.status || "") === "deleted") {
        return { text: t("plur1bus.mf_not_found", { lang, tone, vars: { id: parsed.memoryId } }) };
      }
      recordFeedback(workspaceDir, "", parsed.memoryId, parsed.feedback, {}, { agentId: memoryCtx.agentId });
      return { text: t("plur1bus.mf_done", { lang, tone, vars: { id: parsed.memoryId, feedback: parsed.feedback } }) };
    } catch (err) {
      return commandFailure("mf", err, resolveDenialLocale(commandCtx));
    }
  };

  registerPluginCommand({
    name: "memory",
    description: "PLUR1BUS — recall memories (e.g. /memory this week, /memory about Eva)",
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: runMemoryCommand,
  });
  registerPluginCommand({
    name: "mf",
    description: "PLUR1BUS — give feedback on a memory. Syntax: /mf <id> + (or -, ~)",
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: runMemoryFeedbackCommand,
  });
  registerPluginCommand({
    name: "forget",
    description: "PLUR1BUS — delete a memory (archive-first)",
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: runForgetCommand,
  });
  registerPluginCommand({
    name: "correct",
    description: "PLUR1BUS — edit a memory. Syntax: /correct <old> -> <new>",
    acceptsArgs: true,
    channels: ["telegram", "discord", "slack", "mattermost"],
    handler: runCorrectCommand,
  });
  for (const name of ["share", "teile"]) {
    registerPluginCommand({
      name,
      description: "PLUR1BUS — share a memory to the workspace or authenticated user pool",
      acceptsArgs: true,
      channels: ["telegram", "discord", "slack", "mattermost"],
      handler: runShareCommand,
    });
  }

  return {
    runMemoryCommand,
    runForgetCommand,
    runCorrectCommand,
    runCriticalCommand,
    runStatusCommand,
    runFeatureToggle,
    runLevelCommand,
    checkArgsLength,
    checkAuth,
    resolveDenialLocale,
    resolveRegisteredMemoryContext,
    resolveEnabledMemoryContext,
    commandOriginGate,
  };
}
