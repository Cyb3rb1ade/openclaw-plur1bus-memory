/**
 * adapter/openclaw/plugin.js — the OpenClaw plugin's register().
 *
 * createHostServices(api) -> createEngine(host, config) -> the nine
 * register-*.js modules, in the order index.js called them. Registration
 * order per host event list is a contract (adapter/openclaw/README.md): the
 * control-health gateway_start/gateway_stop pair (inside registerChatCommands)
 * stays between the Obsidian bridge pair and the Neo service pair, the recall
 * before_prompt_build handler is the last one registered, agent_end runs
 * capture -> reply-outcome -> turn-route cleanup, and
 * registerGatewayShutdownServices(...) is the last registration.
 *
 * Every OpenClaw-only construction input reaches the engine as
 * host.capabilities (built here); every registration below reads the engine's
 * objects through internalsOf(engine), the transitional seam PR-14 removes.
 * The registration statements are the old index.js register() statements,
 * moved verbatim in M1b-1 Task 13b. The recall, capture and tool contexts
 * are the engine's registration views (internals.recallContext,
 * captureContext, toolContext), spread here with `api`.
 */

import { handleObsidianBridgeCommand } from "../../lib/obsidian-control-room.js";
import { resolveDefaultArchiveDir, shareCard } from "../../lib/telegram-commands/memory-edit.js";
import { ownerPeerId } from "../../lib/recall-context.js";
import { setHostSdkLoader } from "../../lib/host-sdk-loader.js";
import { loadOpenClawPluginSdkRuntime } from "../../lib/setup/feature-cron-plugin-runtime.js";
import { reconcileUnsafeDirectCronsWithService, runDeferredFeatureCronBootstrap, inspectCronNativeCapabilities, makeReactionsCapabilityChecker, resolveNeoHooksConfig } from "./host-probes.js";
import { resolveReplyLanguage, t } from "../../lib/i18n.js";
import { checkWikiAuth, parseWikiCommandInput, runWikiCommand } from "../../lib/wiki-command.js";
import { describeDirectSessionRoute as describeOperatorDirectSession } from "../../lib/memory-request-context.js";
import { safeAgentId } from "../../lib/sql-safety.js";
import { registerOpenClawMemoryEmbeddingProviders } from "../../lib/providers/openclaw-memory-embedding-adapters.js";
import { isBackgroundTurn, shouldSkipAutoRecallForInternalTurn } from "../../lib/runtime-scheduler.js";
import { withLlmCallContext } from "../../lib/llm-result-cache.js";
import { completePendingReplyOutcomes, lastMessageText, recordAgentReplyForOutcome, sessionKeyFrom } from "../../lib/reply-outcome-tracking.js";
import { createGroupAddressFacts, registerGroupAddressObserver, registerTurnRouteHooks } from "./register-turn-route.js";
import { registerMaintenanceHook } from "./register-maintenance-hook.js";
import { scheduleReplyFeedback } from "../../engine/recall/namespace-recall.js";
import { createTurnPrincipalResolver } from "./turn-principal.js";
import { registerRecallHook } from "./register-recall-hook.js";
import { agentContextFromCommand } from "./turn-principal.js";
import { registerCaptureHook } from "./register-capture-hook.js";
import { registerChatCommands } from "./register-commands.js";
import { registerPromptSupplements } from "./register-prompt-supplements.js";
import { createLightVoicePromptContext, registerVoiceModelOverride } from "./register-voice-mode.js";
import { registerMemoryTools, registerMemoryCapability } from "./register-tools.js";
import { registerDeferredFeatureCronBootstrap, registerUnsafeDirectCronGuard } from "./register-cron.js";
import { registerGatewayShutdownServices, registerNeoServiceLifecycle, registerNeoWorkerWarmUp, registerObsidianBridgeLifecycle } from "./register-gateway.js";
import { registerRecallPrewarm } from "./register-recall-prewarm.js";
import { registerLocalDecision } from "./register-local-decision.js";
import { registerLocalInference } from "./register-local-inference.js";
import { createMediaWorkerBridge, createSessionOwnerProof, registerMediaWorker } from "./register-media-worker.js";
import { registerReminderDelivery } from "./register-reminder-delivery.js";
import { registerReminderQuestions } from "./register-reminder-questions.js";
import { createProvedTurnPrincipals } from "./proved-turn-principals.js";
import { CORRECTION_PREVIEW_CHARS } from "../../engine/runtime/constants.js";
import { callLlm } from "../../engine/runtime/llm-calls.js";
import { makeQuerySummarizer } from "../../engine/runtime/env-config.js";
import { applyEpistemicStatusToLanceDb } from "../../engine/store/memory-db.js";
import { buildMaintenanceNudges, completePendingConfirmation, findNeoRecord, guardUnsafeDirectCronTurn, parseConfirmationCommand, rememberPendingConfirmation, resolveConfirmationIdentity, workspaceUnavailableReply } from "../../engine/commands/command-helpers.js";
import { createEngine } from "../../engine/create-engine.js";
import { internalsOf } from "../../engine/internals.js";
import { createHostServices } from "../../lib/host-services.js";
import { shouldCoordinateLocalModelGeneration, configMutationLogNotice } from "../../lib/runtime-shutdown.js";
import { registerAfterthoughtActivityHooks } from "./afterthought-hooks.js";
import { observeAfterthoughtActivity } from "../../lib/afterthought-reflection.js";
import { createAfterthoughtHost } from "./afterthought-host.js";
import { createOpenClawSkillWorkshopClient } from "../../lib/setup/skill-workshop-plugin-runtime.js";
import { createOpenClawEmbeddingSelectionMutator, createOpenClawEmbeddingSelectionReader } from "../../lib/reembedding/runtime-config.js";
import { isSwitchedOff } from "../../lib/workspace-policy-guard.js";
import { deliverCriticalButtonPush } from "../../lib/critical-button-delivery.js";
import { boundTelegramAccountId } from "../../lib/setup/feature-cron-plan.js";
import { warnIfStoreInsideHarnessHome } from "../../lib/setup/harness-coexistence.js";
import { formatRegistrationTrace, recordRegistration } from "../../lib/register-trace.js";
import { createGroupReasoningFilter, collectHumanSenderIds } from "../../lib/group-reasoning-filter.js";
import {
  buildWorkspaceReviewCronJobs,
  printMorningReviewCronCommand,
} from "./obsidian-review-cron-commands.js";
import { describeError } from "../../lib/log-redact.js";

/**
 * The OpenClaw plugin's register(): validate the test-injection dependencies,
 * build HostServices and the engine, then register every host surface.
 *
 * @param {object} api OpenClaw plugin API.
 * @param {object} [registrationDependencies] Test-injection dependencies
 *   (importRouting, commandRuntimeHooks, hostEvents, skillWorkshop,
 *   handleObsidianBridgeCommand, shareCard) — the contract register() always had —
 *   plus `engineInternals`, test-only: forwarded as createEngine's
 *   `testOptions.internals` (e.g. a stub embedder), so it reaches every
 *   registration that reads the engine's objects.
 * @returns {void}
 */
export function registerPlur1bus(api, registrationDependencies = {}) {
  if (!registrationDependencies || typeof registrationDependencies !== "object" || Array.isArray(registrationDependencies)) {
    throw new TypeError("plugin registration dependencies must be an object");
  }
  const {
    importRouting,
    commandRuntimeHooks = null,
    hostEvents,
    skillWorkshop: registeredSkillWorkshop,
    handleObsidianBridgeCommand: registeredObsidianCommandHandler = handleObsidianBridgeCommand,
    shareCard: registeredShareCard = shareCard,
    engineInternals,
  } = registrationDependencies;
  if (importRouting !== undefined && typeof importRouting !== "function") {
    throw new TypeError("importRouting must be a function");
  }
  if (commandRuntimeHooks !== null && (typeof commandRuntimeHooks !== "object" || Array.isArray(commandRuntimeHooks))) {
    throw new TypeError("commandRuntimeHooks must be an object when provided");
  }
  if (hostEvents !== undefined && (hostEvents === null || typeof hostEvents.emit !== "function")) {
    throw new TypeError("hostEvents must expose emit(name, payload) when provided");
  }
  if (registeredObsidianCommandHandler !== handleObsidianBridgeCommand && typeof registeredObsidianCommandHandler !== "function") {
    throw new TypeError("handleObsidianBridgeCommand must be a function when provided");
  }
  if (typeof registeredShareCard !== "function") {
    throw new TypeError("shareCard must be a function when provided");
  }
  if (engineInternals !== undefined && (engineInternals === null || typeof engineInternals !== "object" || Array.isArray(engineInternals))) {
    throw new TypeError("engineInternals must be an object when provided");
  }
  if (
    registeredSkillWorkshop !== undefined
    && registeredSkillWorkshop !== null
    && (typeof registeredSkillWorkshop !== "object" || Array.isArray(registeredSkillWorkshop))
  ) {
    throw new TypeError("skillWorkshop must be an object when provided");
  }
  setHostSdkLoader(loadOpenClawPluginSdkRuntime);
  // 7.16.10: Der Critical Push kommt nur dann mit Telegram-Knöpfen, wenn der
  // Klick-Handler beim Host registriert ist (registerChatCommands setzt
  // ready); sonst bleibt es beim Text.
  const reviewTransport = {};
  const criticalButtonState = { ready: false };
  // The capabilities below are built — inspectCronNativeCapabilities runs,
  // the skill-workshop client and the reactions checker are constructed —
  // before createEngine resolves and validates the plugin config. The old
  // register() ran them after its first config reads; an invalid config now
  // still probes once, then throws with zero registrations (a Task 13b
  // deviation, recorded in Task 13c).
  const rawPluginConfig = api.pluginConfig && typeof api.pluginConfig === "object" ? api.pluginConfig : {};
  const pluginConfig = {
    ...rawPluginConfig,
    runtime: {
      ...rawPluginConfig.runtime,
      ...(rawPluginConfig.runtime?.deferPostTurnLlm === undefined ? { deferPostTurnLlm: true } : {}),
    },
  };
  const postTurnRefineScheduled = pluginConfig.neo?.enabled !== false
    && pluginConfig.runtime.deferPostTurnLlm !== false;
  const handleObsidianBridgeCommandWithNativeCron = (tokens, context) => registeredObsidianCommandHandler(tokens, {
    ...context,
    printMorningReviewCronCommand,
    buildWorkspaceReviewCronJobs,
  });
  // 7.27.0: the media worker hands the media embedding identity to the engine through this bridge (null until it started).
  const mediaWorkerBridge = createMediaWorkerBridge();
  const host = createHostServices(api, {
    events: hostEvents,
    ...(importRouting ? { routing: importRouting } : {}),
    capabilities: {
      reviewTransport,
      mediaEmbeddingIdentity: () => mediaWorkerBridge.resolveIdentity(),
      registrationMode: api.registrationMode,
      coordinatesLocalModelGeneration: shouldCoordinateLocalModelGeneration(api),
      resolvePath: (value) => api.resolvePath(value),
      cronDirectDispatchReady: process.env.NODE_TEST_CONTEXT
        ? true
        : inspectCronNativeCapabilities(api),
      skillWorkshop: registeredSkillWorkshop !== undefined
        ? registeredSkillWorkshop
        : (
            typeof api.registerGatewayMethod === "function" && typeof api.registerCli === "function"
              // The provenance prefix in a draft's .reason is written only with the Workshop sync on.
              ? createOpenClawSkillWorkshopClient(pluginConfig.skillMiner?.hostSync?.enabled === true
                ? { provenancePrefix: "PLUR1BUS skill miner: " }
                : {})
              : null
          ),
      detectReactions: makeReactionsCapabilityChecker(api),
      createEmbeddingSelectionMutator: () => createOpenClawEmbeddingSelectionMutator({ api }),
      readEmbeddingSelectionFromFile: () => createOpenClawEmbeddingSelectionReader({ api }),
      configMutationNotice: configMutationLogNotice(api),
      resolveNeoHooksConfig: (commandConfig) => resolveNeoHooksConfig(api, commandConfig),
      commandRuntimeHooks,
      postTurnRefineScheduled,
      handleObsidianBridgeCommand: handleObsidianBridgeCommandWithNativeCron,
      // 7.18.25: Nachgedanken nach Gesprächsruhe lesen und beliefern die
      // Originalsitzung über die öffentlichen Session-Laufzeiten des Hosts
      // (engine/jobs/internal-job-bodies.js, Job "afterthought").
      ...(typeof api.callApi === "function" ? { callApi: api.callApi.bind(api) } : {}),
      createAfterthoughtHost: ({ agentId, workspaceDir }) => createAfterthoughtHost({ api, agentId, workspaceDir }),
      // MemoryOps archive-first backups stay where /forget and /correct have
      // always put them (~/.openclaw/memory/_archive, or under OPENCLAW_HOME).
      memoryArchiveDir: resolveDefaultArchiveDir,
      // 7.16.10: classify-recent (engine/jobs/internal-job-bodies.js) sendet
      // den Critical Push hierüber als eine Telegram-Nachricht je Karte mit
      // Annehmen/Ablehnen. Ziel ist das Zustellziel des eigenen Crons
      // (commandCtx.resolveCronDelivery, Cron-Dienst im Gateway-Kontext), das
      // Bot-Konto die eindeutige Telegram-Bindung des Agenten. null, solange
      // der Klick-Handler nicht registriert ist.
      pushCriticalButtons: async ({ agentId, result, commandCtx, warning }) => {
        if (!criticalButtonState.ready) return null;
        const cronDelivery = typeof commandCtx?.resolveCronDelivery === "function"
          ? await commandCtx.resolveCronDelivery()
          : null;
        const accountId = boundTelegramAccountId(agentId, api.config);
        return deliverCriticalButtonPush({
          agentId,
          result,
          config: api.config,
          delivery: cronDelivery && accountId && (!cronDelivery.accountId || cronDelivery.accountId === accountId)
            ? { ...cronDelivery, accountId }
            : null,
          loadAdapter: (channel) => api.runtime?.channel?.outbound?.loadAdapter?.(channel),
          warning,
          lang: rawPluginConfig.language === "en" ? "en" : "de",
          logger: host.logger,
        });
      },
    },
  });
  const engine = createEngine(host, pluginConfig, engineInternals ? { internals: engineInternals } : {});
  const internals = internalsOf(engine);
  // HM4 T7: warn on a store inside a Harness home. Do not throw — an existing
  // violating config must keep serving so the operator can move baseDbPath.
  warnIfStoreInsideHarnessHome({
    storePath: internals.baseDbPath,
    logger: host.logger,
  });
  const {
    REPLY_OUTCOME_SYNC_LOG_MS,
    activeEmbeddingFingerprintId,
    autoCapture,
    autoRecall,
    automaticWorkspacePolicyDecision,
    baseDbPath,
    bridgeService,
    cfg,
    experienceGate,
    collectSkillWorkshopDashboard,
    commandBodies,
    configuredObsidianWorkspaces,
    confirmationIndex,
    confirmationStore,
    controlHealth,
    coordinatesLocalModelGeneration,
    cronDirectDispatchReady,
    dashboardSkillAction,
    dimensions,
    embeddings,
    emitCommandRuntimeHook,
    emotionalPool,
    gcEnabled,
    getMemoryTurnRoutes,
    llmFailureRecorder,
    getNeoStore,
    hostRoutingLoader,
    llmResultCache,
    memoryDbAdapter,
    memoryWorkspaceAliases,
    mergingEnabled,
    modelPreparationCoordinator,
    namespaceLayout,
    neoCfg,
    neoEnabled,
    neoRequester,
    neoRoot,
    neoWorkerRuntime,
    neoWorkspaceAliases,
    normalizedEmbeddingCfg,
    obsidianBridgeCfg,
    obsidianBridgeEnabled,
    obsidianVaultsConfirmed,
    openClawSkillWorkshop,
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
    reembeddingSwitchRecovery,
    reembeddingSwitchRuntime,
    replyOutcomeDynamics,
    replyOutcomeEnabled,
    replyOutcomeMaxAgeMs,
    replyOutcomeMaxAssistantChars,
    replyOutcomeMaxFeedbackLogEntries,
    replyOutcomeMaxMemoryIds,
    replyOutcomeMaxOutcomeLogEntries,
    replyOutcomeMaxReplyChars,
    requiresActiveSharedModelOwner,
    reranker,
    rerankerCfg,
    resolveCommandLocale,
    resolveCommandLocaleRecall,
    runNeoGlobalSearch,
    schicht15Enabled,
    scopedEmbeddingServer,
    sessionWorkspaceKeys,
    sharedMemoryPool,
    skillActivationDeps,
    skillDefaultMutator,
    skillLedgerDirForAgent,
    skillWorkshopSync,
    temporalContextEnabled,
    turnRouteState,
    vectorDim,
    wikiLlmCfg,
    workspacePolicyGuard,
    workspacePolicyStore,
    runPlur1busCommand: runPlur1busCommandWithIdentity,
  } = internals;

  // 1. The memory-slot runtime (first registration, as before).
  registerMemoryCapability(internals, api);
  // 2. The unsafe direct feature-cron guard.
  registerUnsafeDirectCronGuard({ api, cronDirectDispatchReady, guardUnsafeDirectCronTurn });
  // 3. OpenClaw memory embedding providers.
  registerOpenClawMemoryEmbeddingProviders(api, cfg, requiresActiveSharedModelOwner
    ? { scopedEmbeddingIpc: { stateRoot: baseDbPath, fingerprintId: activeEmbeddingFingerprintId } }
    : {});
  // 4. Neo worker warm-up (lone gateway_start).
  registerNeoWorkerWarmUp({ api, host, neoWorkerRuntime });
  // 4b. 7.21.1: read-only warm recall per chat agent shortly after the start.
  registerRecallPrewarm({ api, host, engine, cfg });
  // 7.27.0: the shared inference instance is created first so the decision registration can reach it; it stays dormant without `localInference`.
  const localInferenceRuntime = registerLocalInference({ api, cfg, stateRoot: baseDbPath, logger: host.logger });
  // 7.27.0 media space (option; anchor for the capture hook and the worker): null unless `mediaSpace.enabled` is true, and nothing is imported here.
  const mediaSpaceHandle = internals.mediaSpace ?? null;
  // The media worker (option): null unless `mediaSpace.enabled` and a fully registered gateway; its lifecycle is registered with the others.
  const mediaWorker = registerMediaWorker({
    api, cfg, host, stateRoot: baseDbPath, mediaSpaceHandle, localInference: localInferenceRuntime, bridge: mediaWorkerBridge, logger: host.logger,
    provePrincipal: createSessionOwnerProof({ owners: () => cfg.recall?.contextWeighting?.owners, hostConfig: () => host.config?.() ?? null }),
    // The maintenance gate is the worker's own.
    isWorkspaceOff: (job) => isSwitchedOff(automaticWorkspacePolicyDecision({}, job)),
  });
  const reminderDecisionRuntime = registerLocalDecision({
    api, cfg, stateRoot: baseDbPath, logger: host.logger, instance: () => localInferenceRuntime?.runtime() ?? null,
  });
  // 7.26.2: the recall filter asks the same decision client as the other uses.
  internals.decisionFilter?.bindClient?.(() => reminderDecisionRuntime?.decisionClient?.() ?? null);
  // The emotion use follows the same live client, so a revoked acknowledgement applies at once.
  internals.jevEmotionRuntime?.bindDecisionClient?.(() => reminderDecisionRuntime?.decisionClient?.() ?? null);
  const reminderDelivery = registerReminderDelivery({
    api, host, cfg, pool, baseDbPath, automaticWorkspacePolicyDecision,
  });
  internals.bindReminderDispatch?.(reminderDelivery.canDispatch);
  let legacyReminderHandler;
  const askReminderQuestion = registerReminderQuestions({
    api, host, cfg, pool, baseDbPath, reminderDelivery,
    onLegacyHandler(handler) { legacyReminderHandler = handler; },
  });
  // 7.21.1: recall → capture hand-over of proved user principals per turn.
  const provedTurnPrincipals = createProvedTurnPrincipals();
  // 4a. 7.19.0: the independent Jev mood owner (lib/jevEmotionRuntime.js),
  // registered at the release line's position — after the warm-up, ahead of
  // every other before_prompt_build/agent_end/gateway_stop handler.
  if (typeof api.on === "function") {
    for (const [hookName, handler, options] of internals.jevEmotionRuntime.hooks) {
      if (options) api.on(hookName, handler, options); else api.on(hookName, handler);
    }
  }
  // 5. (removed in v7.24.0: OpenClaw dropped the `skill_proposal_changed` host hook).
  // 6. Obsidian bridge lifecycle.
  if (obsidianBridgeEnabled) {
    registerObsidianBridgeLifecycle({ api, bridgeService, host, obsidianBridgeCfg });
  }
  // 7. Deferred feature-cron bootstrap.
  registerDeferredFeatureCronBootstrap({
    api,
    baseDbPath,
    cfg,
    cronDirectDispatchReady,
    host,
    reconcileUnsafeDirectCronsWithService,
    runDeferredFeatureCronBootstrap,
  });
  // 8. Prompt supplements.
  registerPromptSupplements({
    api,
    embeddings,
    findNeoRecord,
    getNeoStore,
    host,
    neoCfg,
    neoEnabled,
    neoRequester,
    neoRoot,
    neoWorkspaceAliases,
    runNeoGlobalSearch,
    sessionWorkspaceKeys,
  });
  // 9. The chat-command surface (it registers the control-health
  // gateway_start/gateway_stop pair), then 10. the Neo service pair.
  {
    // Every chat command is also reachable as operator (`openclaw plur1bus-command`),
    // bound to a named direct chat session. The registry keeps the same specs
    // the host receives, so both paths run the identical handler.
    const pluginCommandHandlers = new Map();
    const registerPluginCommand = (spec) => {
      if (spec && typeof spec.name === "string" && typeof spec.handler === "function") {
        pluginCommandHandlers.set(spec.name.toLowerCase(), spec);
        // A chat gets an answer it can act on. Cron and operator calls keep the error.
        return api.registerCommand({ ...spec, handler: async (hostCtx, ...rest) => {
          // The host passes no language. Wiki, Obsidian and denials read it from the context.
          const commandCtx = rawPluginConfig.language
            ? { ...hostCtx, lang: resolveReplyLanguage(hostCtx, rawPluginConfig.language) }
            : hostCtx;
          try {
            return await spec.handler(commandCtx, ...rest);
          } catch (error) {
            const reply = !agentContextFromCommand(commandCtx).background
              && workspaceUnavailableReply(error, resolveCommandLocale(commandCtx));
            if (!reply) throw error;
            host.logger.warn(`memory-lancedb-namespaced: /${spec.name} refused: ${describeError(error)}`);
            return reply;
          }
        } });
      }
      return api.registerCommand(spec);
    };

    if (typeof api.registerCommand === "function") {
      const runPlur1busCommand = (commandCtx, prefixTokens = [], opts = {}) =>
        runPlur1busCommandWithIdentity(commandCtx, prefixTokens, { agentContext: agentContextFromCommand(commandCtx), ...opts });
      // Operator path for chat commands: `/name args` runs the registered
      // handler with the same identity-bound context the channel would build
      // for that direct chat (channel, account, peer, sender = peer). The
      // session key must name a direct chat of the requested agent; the
      // handler's own authorization (allowedUserIds, confirmations) applies
      // unchanged, so this grants nothing the chat owner could not do.
      const runOperatorCommand = async ({ agentId, sessionKey, command, locale, gatewayClientScopes = [], skipMorningCard, scheduledReview }) => {
        const trimmed = String(command || "").trim();
        const match = /^\/([A-Za-z0-9_-]+)(?:@\S+)?(?:\s+([\s\S]*))?$/.exec(trimmed);
        if (!match) throw new Error("command must look like /name [args]");
        const spec = pluginCommandHandlers.get(match[1].toLowerCase());
        if (!spec) throw new Error(`unknown PLUR1BUS command /${match[1]}`);
        const direct = describeOperatorDirectSession(sessionKey, await hostRoutingLoader());
        if (!direct) throw new Error("session key must name a direct chat session (agent:<id>:<channel>:<account>:direct:<peer>)");
        if (direct.agentId !== safeAgentId(agentId)) throw new Error("session key belongs to a different agent");
        // The host hands every command its workspaceDir; several handlers
        // read it straight off the context (tone hint, vault paths).
        const workspaceDir = await host.runtime?.agent?.resolveAgentWorkspaceDir?.(api.config, direct.agentId);
        const commandCtx = {
          agentId: direct.agentId,
          sessionKey: direct.sessionKey,
          channel: direct.channel,
          accountId: direct.accountId,
          from: `${direct.channel}:${direct.peerId}`,
          senderId: direct.peerId,
          chatType: "private",
          workspaceDir,
          config: api.config,
          args: (match[2] || "").trim(),
          commandBody: trimmed,
          ...(skipMorningCard ? { skipMorningCard: true } : {}),
          ...(scheduledReview ? { scheduledReview: true } : {}),
          origin: "operator",
          source: "cli",
          // The Gateway client's own scopes (fail-closed: none given = none held).
          // Skill approval through this path needs operator.admin
          // (lib/command-origin.js), whoever owns the named chat.
          gatewayClientScopes: Array.isArray(gatewayClientScopes) ? [...gatewayClientScopes] : [],
        };
        // 7.12.24: Ohne Chatverlauf fiel die Sprache auf Englisch zurueck.
        // resolveLocale nimmt ctx.lang vor der Nachrichten-Erkennung.
        const operatorLang = (typeof locale === "string" && locale.trim())
          || (typeof cfg.language === "string" && cfg.language.trim())
          || "";
        if (operatorLang) commandCtx.lang = operatorLang;
        const result = await spec.handler(commandCtx);
        if (result?.reviewRun) return result; // Preserve the internal review outcome for native crons.
        const text = typeof result === "string" ? result : result?.text;
        return {
          text: typeof text === "string" && text.length > 0 ? text : "NO_REPLY",
          // 7.18.22: Der Review-Cron wertet eine Policy-Ablehnung als Fehler.
          ...(result?.policyDenied ? { policyDenied: result.policyDenied } : {}),
        };
      };
      // PR-03g: every chat-command registration below this point — and,
      // for M1a, the six user-facing command bodies and the four
      // auth/locale helpers they share — lives in
      // adapter/openclaw/register-commands.js. The ten returned bindings go
      // into the engine's shared commandBodies object (engine/create-engine.js),
      // so PR-03f's thunks keep resolving at command time.
      const {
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
      } = registerChatCommands({
        CORRECTION_PREVIEW_CHARS,
        activeEmbeddingFingerprintId,
        api,
        applyEpistemicStatusToLanceDb,
        baseDbPath,
        cfg,
        collectSkillWorkshopDashboard,
        completePendingConfirmation,
        configuredObsidianWorkspaces,
        contextWeightingCfg: internals.contextWeightingCfg,
        confirmationIndex,
        confirmationStore,
        controlHealth,
        criticalButtonState,
        reviewTransport,
        reviewButtons: internals.reviewButtons,
        legacyReminderHandler,
        cronDirectDispatchReady,
        dashboardSkillAction,
        dimensions,
        embeddings,
        emitCommandRuntimeHook,
        emotionalPool,
        engineMemory: engine.memory,
        experienceGate,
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
        localInferenceRuntime,
        mediaWorker,
        mediaSpaceHandle,
        previewLinkedMedia: internals.memoryWrite.previewLinkedMedia,
        memoriesOfMessage: internals.memoryWrite.memoriesOfMessage,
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
        // Test seam only (tests/b13-share-runtime.test.js): a production
        // registration shares through engine.memory.share.
        registeredShareCard: registeredShareCard === shareCard ? null : registeredShareCard,
        rememberPendingConfirmation,
        reranker,
        rerankerCfg,
        resolveCommandLocale,
        resolveConfirmationIdentity,
        runOperatorCommand,
        runPlur1busCommand,
        sensitivityStore: internals.sensitivityStore,
        sharedMemoryPool,
        skillActivationDeps,
        skillDefaultMutator,
        skillLedgerDirForAgent,
        skillWorkshopSync,
        vectorDim,
        workspacePolicyGuard,
        workspacePolicyStore,
      });
      Object.assign(commandBodies, {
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
      });
      registerPluginCommand({
        name: "wiki",
        description: "PLUR1BUS — Wiki durchsuchen, hinzufügen, löschen",
        acceptsArgs: true,
        channels: ["telegram", "discord", "slack", "mattermost"],
        handler: async (ctx) => {
          const parsed = parseWikiCommandInput(ctx?.args);
          if (!parsed.ready) {
            const { lang, tone } = resolveCommandLocale(ctx);
            return {
              text: t(parsed.responseKey, {
                lang,
                tone,
                vars: parsed.responseVars,
              }),
            };
          }

          const memoryCtx = await resolveEnabledMemoryContext(ctx);
          const requestNow = Date.now();
          const denied = checkWikiAuth(memoryCtx, cfg, {
            destructive: parsed.destructive,
            chatKind: memoryCtx.chatKind,
            localeCtx: ctx,
          });
          if (denied) return denied;

          const wikiAgentId = memoryCtx.agentId;
          const sessionRuntime = ctx?.runtimeContext?.llm;
          return runWikiCommand({ ...ctx, args: parsed.args }, {
            pool,
            embeddings,
            reranker,
            callLlm,
            cfg,
            api,
            ctx: memoryCtx,
            now: requestNow,
            workspaceDir: memoryCtx.workspaceDir,
            workspaceAliases: memoryWorkspaceAliases,
            originGate: commandOriginGate(ctx, memoryCtx),
            // 7.26.0: der Wiki-LLM-Aufruf folgt der Stufe des Agenten (merging).
            llmCfg: (experienceGate ? experienceGate.enabled(wikiAgentId, "merging", mergingEnabled) : mergingEnabled) ? withLlmCallContext(
              wikiLlmCfg,
              wikiAgentId,
              "wiki",
              { runtimeLlm: sessionRuntime },
            ) : null,
          });
        },
      });
    }

    registerNeoServiceLifecycle({ api, host, neoEnabled, neoRoot, neoWorkerRuntime });
  }

  // 7.18.25: Gesprächsaktivität für die Nachgedanken nach Gesprächsruhe.
  // "start" auf before_prompt_build (Priorität 1000), "end" weiter unten auf
  // agent_end — dieselben Positionen wie in index.js der Release-Linie.
  const afterthoughtActivityOptions = {
    api,
    enabled: cfg.afterthought?.enabled !== false,
    observe: observeAfterthoughtActivity,
    classifyIncognito: internals.classifyHostIncognitoSession,
    isAllowed: (event, ctx) => automaticWorkspacePolicyDecision(event, ctx).allowed,
    // 7.26.0: Nachgedanken nur, wenn die Erlebnis-Stufe des Agenten sie enthaelt.
    experienceGate,
    resolveSession: async ({ agentId, sessionKey }) => {
      const sessionApi = host.runtime?.agent?.session;
      if (typeof sessionApi?.getSessionEntryAsync === "function") {
        return await sessionApi.getSessionEntryAsync({ agentId, sessionKey, readConsistency: "latest" });
      }
      return sessionApi?.getSessionEntry?.({ agentId, sessionKey, readConsistency: "latest" });
    },
  };
  registerAfterthoughtActivityHooks({ ...afterthoughtActivityOptions, phases: ["start"] });

  // ========================================================================
  // Auto-Capture: Speichere User-Nachrichten automatisch
  // ========================================================================

  const groupAddressFacts = autoCapture ? createGroupAddressFacts() : null;
  if (autoCapture) {
    host.logger.info(`memory-lancedb-namespaced: enabling autoCapture`);

    // 7.21.1: the light dream of a turn binds to its user only when the
    // recall proved that user (adapter/openclaw/proved-turn-principals.js).
    const captureTurn = internals.getCaptureTurn();
    registerCaptureHook({
      api,
      ...internals.captureContext,
      liveReminderSelection: Boolean(reminderDecisionRuntime),
      captureTurn: async (event, hookCtx, opts = {}) => {
        const sends = [];
        let capturing = true;
        try {
          return await captureTurn(event, hookCtx, {
            ...opts,
            groupAddressFacts: groupAddressFacts.forSession(hookCtx?.sessionKey || event?.sessionKey),
            reminderRuntime: reminderDecisionRuntime?.forCapture(),
            provedUserPrincipal: opts.provedUserPrincipal ?? provedTurnPrincipals.userPrincipalFor(event, hookCtx),
            onReminderSaved: reminderDelivery.onSaved,
            onReminderQuestion: askReminderQuestion && (async (question) => {
              const send = await askReminderQuestion(question);
              if (!send) return false;
              if (capturing) sends.push(send);
              else await send(); // A write that settles after capture timed out is cancelled by its signal.
            }),
          });
        } finally {
          capturing = false;
          await Promise.all(sends.map(send => send()));
        }
      },
    });
  }

  // Reply-based Outcome Tracking: Assistant-Antwort an das Pending-Outcome anhängen.
  if (replyOutcomeEnabled && typeof api.on === "function") {
    api.on("agent_end", (event, ctx) => {
      const background = isBackgroundTurn(event, ctx);
      if (background || !ctx?.workspaceDir) return;
      if (!automaticWorkspacePolicyDecision(event, ctx).allowed) return;
      const assistantText = lastMessageText(event.messages || [], ["assistant"]);
      if (!assistantText) return;
      try {
        recordAgentReplyForOutcome(ctx.workspaceDir, {
          agentId: ctx?.agentId || "default",
          sessionKey: sessionKeyFrom(event, ctx),
          assistantText,
          now: Date.now(),
          maxAssistantChars: replyOutcomeMaxAssistantChars,
        });
      } catch (err) {
        host.logger.warn(`reply-outcome-tracking: recording agent reply failed: ${describeError(err)}`);
      }
    });
  }

  // ========================================================================
  // Tools (per-Agent via Factory)
  // ========================================================================

  registerMemoryTools({ api, ...internals.toolContext, toolFactory: internals.getToolFactory() });

  // Reply-based Outcome Tracking: vor dem Recall die vorherige Pending-Antwort abschließen.
  if (replyOutcomeEnabled && typeof api.on === "function") {
    api.on("before_prompt_build", async (event, ctx) => {
      const skipInternalRecall = shouldSkipAutoRecallForInternalTurn(event, ctx);
      if (!ctx?.workspaceDir || !event?.prompt || skipInternalRecall) return;
      if (!automaticWorkspacePolicyDecision(event, ctx).allowed) return;
      const outcomeAgentId = ctx?.agentId || "default";
      const startedAt = Date.now();
      try {
        // 7.12.30: Der Host fuehrt die Handler nacheinander aus; dieser lief vor
        // dem Recall und wartete auf bis zu zwoelf LanceDB-Updates. Jetzt bleiben
        // nur Klassifikation und Log-Dateien hier, die DB-Arbeit geht in die
        // Warteschlange und startet nach dem Recall (siehe replyOutcomeDynamics).
        const completed = await completePendingReplyOutcomes(ctx.workspaceDir, {
          agentId: outcomeAgentId,
          sessionKey: sessionKeyFrom(event, ctx),
          workspaceKey: ctx?.workspaceKey || ctx?.workspaceDir || null,
          replyText: event.prompt,
          applyDynamics: true,
          prepareReplyFeedback: async (pending, feedback) => {
            if (!getMemoryTurnRoutes || feedback === "neutral") return;
            const { memoryCtx } = await createTurnPrincipalResolver(internals.recallContext)(event, ctx);
            scheduleReplyFeedback({
              ...internals.recallContext, pool, sharedMemoryPool, workspacePolicyGuard,
              createPartitionScopedDb: internals.createPartitionScopedDb, logger: host.logger,
            }, memoryCtx, pending, feedback, (run, meta) => replyOutcomeDynamics.enqueue(outcomeAgentId, run, meta));
          },
          logger: host.logger,
          maxAgeMs: replyOutcomeMaxAgeMs,
          maxMemoryIds: replyOutcomeMaxMemoryIds,
          maxReplyChars: replyOutcomeMaxReplyChars,
          maxAssistantChars: replyOutcomeMaxAssistantChars,
          maxOutcomeLogEntries: replyOutcomeMaxOutcomeLogEntries,
          maxFeedbackLogEntries: replyOutcomeMaxFeedbackLogEntries,
        });
        const ms = Date.now() - startedAt;
        if (Array.isArray(completed) && completed.length > 0) {
          const line = `reply-outcome: completed outcomes=${completed.length} memoryIds=${completed.reduce((sum, entry) => sum + (entry.memoryIds?.length || 0), 0)} syncMs=${ms} queued=${replyOutcomeDynamics.pending(outcomeAgentId)} agent=${outcomeAgentId}`;
          if (ms >= REPLY_OUTCOME_SYNC_LOG_MS) host.logger.info(line); else host.logger.debug(line);
        }
      } catch (err) {
        host.logger.warn(`reply-outcome-tracking: completing pending outcomes failed: ${describeError(err)}`);
      }
    });
  }

  // An owner can use private questions even with all recall and capture
  // paths disabled. Do not initialize a turn registry just for reviews.
  const privateQuestions = reviewTransport.dispatch && (
    Object.values(cfg.recall?.contextWeighting?.owners || {}).some(ids =>
      Array.isArray(ids) && ids.some(id => (/^[a-z][a-z0-9_-]+:/i.test(id) && !/^(?:telegram|tg):/i.test(id))
        || Object.keys(api.config?.channels ?? {}).some(channel => channel !== "telegram" && ownerPeerId(channel, id))))
    || (Array.isArray(api.config?.bindings) && api.config.bindings.some(b => b?.match?.channel && b.match.channel !== "telegram"))
  );
  if (getMemoryTurnRoutes || privateQuestions) {
    registerTurnRouteHooks({ api, host, reviewTransport, autoRecall, getMemoryTurnRoutes, turnRouteState, observeGroupAddress: groupAddressFacts?.observe });
  } else if (groupAddressFacts) {
    registerGroupAddressObserver(api, groupAddressFacts.observe);
  }
  if (autoRecall) {
    registerRecallHook({
      api,
      ...internals.recallContext,
      canDispatchReminder: reminderDelivery.canDispatch,
      provedTurnPrincipals,
      lightVoicePromptContext: createLightVoicePromptContext({ baseDbPath, automaticWorkspacePolicyDecision, policyNeedsWorkspaceDir: true }),
    });
  } else {
    // Reminder notices are still available when auto-recall is off.
    registerMaintenanceHook({
      api,
      host,
      automaticWorkspacePolicyDecision,
      buildMaintenanceNudges,
      canDispatchReminder: reminderDelivery.canDispatch,
      experienceGate,
      remindersOnly: !neoEnabled && !schicht15Enabled && !gcEnabled,
      lightVoicePromptContext: createLightVoicePromptContext({ baseDbPath, automaticWorkspacePolicyDecision }),
      gcEnabled,
      getNeoStore,
      getMemoryTurnRoutes,
      hostRoutingLoader,
      memoryWorkspaceAliases,
      memoryAccountTopology: internals.recallContext.memoryAccountTopology,
      provedTurnPrincipals,
      owners: cfg?.recall?.contextWeighting?.owners,
      neoEnabled,
      pool,
      resolveCommandLocaleRecall,
      schicht15Enabled,
      stateDir: host.stateDir,
      temporalContextEnabled,
      timeZone: cfg.timezone,
    });
  }

  // 7.18.20: In Gruppen keinen Turn auf den sichtbaren Denkblock eines
  // anderen Bots starten ("🧠 …" aus /reasoning stream). Der Hook beansprucht
  // den Turn ohne Antwort.
  if (typeof api.on === "function" && cfg.groupReasoningFilter?.enabled !== false) {
    const groupReasoningFilter = createGroupReasoningFilter({
      enabled: true,
      prefixes: cfg.groupReasoningFilter?.prefixes,
      logger: host.logger,
      // 7.20.2: Menschen aus den allowFrom-Listen werden nie gefiltert.
      humanSenderIds: () => collectHumanSenderIds(host.runtime?.config?.current?.() || api.config || {}),
    });
    for (const hookName of ["before_dispatch", "before_agent_reply"]) {
      try {
        api.on(hookName, groupReasoningFilter);
      } catch (error) {
        host.logger.warn(`memory-lancedb-namespaced: group reasoning filter not registered on ${hookName}: ${describeError(error)}`);
      }
    }
  }

  // 7.17.0: Light-Sprachzüge laufen pro Lauf auf Haiku (register-voice-mode.js).
  registerVoiceModelOverride({ api, host, baseDbPath });

  registerAfterthoughtActivityHooks({ ...afterthoughtActivityOptions, phases: ["end"] });

  // Manual tools remain available regardless of autoCapture/autoRecall:
  // memory_store, memory_recall, memory_forget and knowledge_update are not
  // controlled by the automatic hook opt-outs above. Lifecycle ownership is
  // intentionally registered after every hook/capability registration and
  // independently of the optional chat-command surface.
  registerGatewayShutdownServices({
    api,
    closeResources: () => engine.close(),
    reminderDelivery,
    reminderDecisionRuntime,
    localInferenceRuntime,
    mediaWorker,
    coordinatesLocalModelGeneration,
    embeddings,
    modelPreparationCoordinator,
    reembeddingSwitchRecovery,
    scopedEmbeddingServer,
  });
  // 7.18.5: openclaw/openclaw#163029 — where mid-turn reloads come from.
  const registrationTrace = formatRegistrationTrace(
    recordRegistration({ enabled: cfg.runtime?.traceRegistrations === true }),
  );
  if (registrationTrace) host.logger.warn(registrationTrace);
}
