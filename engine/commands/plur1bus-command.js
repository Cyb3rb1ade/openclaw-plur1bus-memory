/**
 * engine/commands/plur1bus-command.js
 *
 * The /plur1bus chat command (was index.js:7271-9055), including the 17
 * internal job runners that PR-07 turns into JobRegistry.run(). Host-neutral:
 * every dependency arrives in the context object, and the OpenClaw
 * registration stays in index.js.
 */

import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolveCurationRecord } from "../../lib/curation-resolve.js";
import { applyDropInjected, previewDropInjected } from "../../lib/drop-injected-conflicts.js";
import { DEFAULT_TEMPERAMENTS } from "../../lib/emotional-state.js";
import { t } from "../../lib/i18n.js";
import { applyConflictViaSafeUpdate, findResolvableConflict, resolutionApplyId, resolutionApplyText } from "../../lib/jobs/apply-conflict-resolution.js";
import { getPendingProposals, readProposals } from "../../lib/jobs/skill-miner/proposal-writer.js";
import { createInternalJobBodies } from "../jobs/internal-job-bodies.js";
import { runMergeReview } from "./merge-review.js";
import { INTERNAL_JOB_NAMES } from "../jobs/job-specs.js";
import { withLlmCallContext } from "../../lib/llm-result-cache.js";
import { isLlmRouteAvailable } from "../../lib/llm-router.js";
import { buildNeoDoctorReport, migrateNeoWorkspaces, transitionRecordStatus } from "../../lib/neo-arch.js";
import { isObsidianCommandDestructive, resolveCommandVaultPath } from "../../lib/obsidian-control-room.js";
import { describeOwnedVaultConfirmation, isOwnedVaultConfirmed } from "../../lib/obsidian-vault-authority.js";
import { runOverlayAuditCommand } from "../../lib/overlay-commands.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { buildContextPolicy, contextAllows } from "../../lib/recall-context.js";
import { isRecallEntryLive, projectRecallEntry } from "../../lib/recall-pipeline.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { cancelReminder, findReminderRows, isActiveReminder, listReminders } from "../../lib/reminder-store.js";
import { isReminderVisible, reminderVisibility } from "../../lib/reminder-visibility.js";
import { createConfirmation } from "../../lib/security.js";
import {
  readHostSyncEnabled,
  readSkillDefaultDismissal,
  skillDefaultStatusLine,
  renderSkillDefaultPreview,
  renderSkillDefaultResult,
  renderSkillDefaultStatus,
  resolveHostSkillWorkshopState,
  skillDefaultChatTexts,
  workshopPluginBlocked,
} from "../../lib/setup/skill-default.js";
import { resolveEffectiveConfig } from "../../lib/setup/config-contract.js";
import { restoreAndApproveSkillProposal } from "../../lib/setup/skill-workshop-host-actions.js";
import { rerankerKeyConfigured } from "../../lib/setup/control-ui-write.js";
import { EXPERIENCE_LEVELS } from "../../lib/setup/experience-levels.js";
import {
  detectChatKey,
  isNewInstallation,
  parseExperienceLevelWord,
  renderExperienceLine,
  renderExperienceQuestion,
  renderLevelTable,
  suggestExperienceLevel,
} from "../../lib/setup/experience-onboarding.js";
import { PLUGIN_KEY, applyFeatureProfile, consumePlur1busStartNotice, describeProfileDiff, detectObsidianVaults, detectPendingFeatures, recommendedProfile, renderPlur1busStartStatus, safeProfile } from "../../lib/setup/feature-profiles.js";
import { migrateLegacySharedRows, parseLegacyMigrationArgs } from "../../lib/shared-memory-migration.js";
import { appendDestructiveOpLog, selectSafeUuids } from "../../lib/sql-safety.js";
import { withConfigLock } from "../../lib/telegram-commands/feature-toggle.js";
import { isHumanTurn, isSkillWorkshopAction, mayUseSkillWorkshopAdmin, requiresHumanTurn } from "../../lib/command-origin.js";
import { activateSkillProposal, buildSkillReviewPayload, findProposalWorkspace, listActiveSkills, rejectSkillProposalWithWorkshop, renderSkillHostStatus, showProposal } from "../../lib/telegram-commands/skill-commands.js";
import { applyTemperamentToRawConfig, renderTemperamentOverview } from "../../lib/temperament-command.js";
import { describeError } from "../../lib/log-redact.js";

const levelRank = (level) => EXPERIENCE_LEVELS.indexOf(level);

// Ein Schluessel fuer einen gehosteten Reranker (Cohere, Jina oder Voyage); nur Anwesenheit.
const hostedRerankerKey = (cfg) => ["cohere", "jina", "voyage"].some((provider) => rerankerKeyConfigured(cfg, process.env, provider));

// Review-Aktionen, die die Erlebnis-Stufe (7.26.0) je Agent freigibt.
const REVIEW_ACTIONS = new Map([
  ["morning", "morningReview"], ["morning-review", "morningReview"],
  ["evening", "eveningReview"], ["evening-review", "eveningReview"],
]);

/**
 * Build the /plur1bus command runner from an already-resolved engine context.
 * Every binding the moved body closes over is destructured once, here, at
 * registration time.
 *
 * @param {Record<string, any>} ctx Engine context; see the destructuring below.
 * @returns {(commandCtx: Record<string, any>, prefixTokens?: string[]) => Promise<any>} The command runner.
 */
export function createPlur1busCommandRunner(ctx) {
  const {
    __pluginDir,
    afterthoughtLlmCfg,
    aggregateSkillMinerRuns,
    applyEpistemicStatusToLanceDb,
    baseDbPath,
    callCommandLlm,
    callLlm,
    cfg,
    checkArgsLength,
    checkAuth,
    commandOption,
    completePendingConfirmation,
    confirmationIndex,
    confirmationStore,
    conflictResolutionLlmCfg,
    createFeatureRoute,
    createOwnerBoundMemoryStore,
    createOwnerBoundNeoStore,
    createOwnerBoundTarget,
    createPartitionScopedDb,
    dbg,
    dreamEchoLlmCfg,
    dreamNarrativeCfg,
    dreamNarrativeLlmCfg,
    embeddings,
    EMOTION_REFINE_DEADLINE_MS,
    EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES,
    EMOTION_REFINE_MAX_ROWS,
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
    jobs = null,
    getMediaWorker = null,
    knownPlur1busActions,
    legacyMigrationShutdown,
    memoryCompactionLlmCfg,
    memoryDbAdapter,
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
    resolveDenialLocale,
    resolveEnvVars,
    resolveNeoHooksConfig,
    resolveRegisteredMemoryContext,
    resolveTemperamentName,
    runCorrectCommand,
    runCriticalCommand,
    runFeatureToggle,
    runLevelCommand,
    runForgetCommand,
    runMemoryCommand,
    runSemanticDiscoveryBatches,
    runStatusCommand,
    runtimeScheduler,
    selectSemanticDiscoveryWorkspaces,
    sharedMemoryPool,
    skillActivationDeps,
    skillLedgerDirsFor,
    skillWorkshopSync,
    skillMinerAutoApplyEffective,
    skillMinerCfg,
    skillMinerEnabled,
    skillMinerLlmCfg,
    skillDefaultMutator = null,
    storeMemoryFromToolParams,
    summarizeNeoStore,
    vectorDim,
    workspacePolicyGuard,
  } = ctx;
  const experienceGate = ctx.experienceGate ?? null;
  // 7.26.0: Funktionsschalter je Agent. Ohne Stufe der Wert der Aufrufstelle.
  const xpFor = (agentId, feature, current) => (experienceGate ? experienceGate.enabled(agentId, feature, current) : current);

  if (jobs) {
    const runInternalJob = createInternalJobBodies({ ...ctx });
    const defaultInput = async (agentId, jobName) => {
      let workspaceDir;
      try {
        workspaceDir = await host.workspaceDir(agentId);
      } catch (error) {
        host.logger.debug(`plur1bus job ${jobName}[${agentId}]: workspaceDir unresolved: ${String(error?.message || error)}`);
      }
      const commandCtx = {
        agentId,
        channel: "cron",
        origin: "cron",
        sessionKey: `agent:${agentId}:cron:${jobName}`,
        args: `internal ${jobName}`,
        config: host.config(),
        workspaceDir,
      };
      const memoryCtx = await resolveCronMemoryContext(commandCtx);
      const decision = workspacePolicyGuard.decision(memoryCtx);
      if (!decision.allowed) {
        const reason = decision.reason || "workspace_disabled";
        return { preSkip: { reason, output: { text: "NO_REPLY", metadata: { skipped: true, reason } } } };
      }
      const commandStore = getNeoStore({
        workspaceDir: memoryCtx?.workspaceDir || "",
        agentId: memoryCtx?.agentId || agentId,
      });
      return {
        commandCtx,
        memoryCtx,
        cronInternal: true,
        commandStore,
        id: "",
        tokens: ["internal", jobName],
      };
    };
    for (const jobName of INTERNAL_JOB_NAMES) jobs.bind(jobName, runInternalJob, { defaultInput });
  }

  return async function runPlur1busCommand(commandCtx, prefixTokens = [], opts = {}) {
    const agentContext = opts.agentContext ?? { origin: "user", background: false };
    const deniedLen = checkArgsLength(commandCtx);
    if (deniedLen) return deniedLen;
    const tokens = [...prefixTokens, ...parsePlur1busArgs(commandCtx)];
    if (tokens.length === 0) return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    if (tokens[0]?.toLowerCase() === "help") return plur1busHelp(tokens[1]?.toLowerCase() === "advanced" ? "advanced" : "quick", resolveDenialLocale(commandCtx));
    const action = tokens[0] || "status";
    const actionKey = action.toLowerCase();
    const sub = tokens[1] || "";
    const id = tokens[2] || "";

    // 7.26.0 Erlebnis-Stufe: Morgen-/Abend-Review nur, wenn die Stufe des Agenten
    // sie enthaelt (ab "alive"). Cron-Laeufe bleiben still; ohne Stufe unveraendert.
    const reviewKind = REVIEW_ACTIONS.get(actionKey === "obsidian" ? (tokens[1] || "").toLowerCase() : actionKey);
    if (reviewKind && experienceGate && !experienceGate.enabled(commandCtx?.agentId || "default", reviewKind, true)) {
      const cronRun = commandCtx?.channel === "cron" || commandCtx?.origin === "cron";
      return { text: cronRun ? "NO_REPLY" : t("plur1bus.experience.feature_off", resolveDenialLocale(commandCtx)) };
    }

    // workspace enable|disable and the mutating Obsidian commands return before the
    // general origin gate below; they need the same person-typed turn.
    if (actionKey === "workspace" && requiresHumanTurn(actionKey, sub.toLowerCase(), tokens) && !isHumanTurn(agentContext)) {
      return { text: t("plur1bus.security.origin_not_user", resolveDenialLocale(commandCtx)) };
    }
    if ((actionKey === "obsidian" || obsidianActionNames.has(actionKey))
      && !isHumanTurn(agentContext)
      && agentContext.origin !== "cron"
      && isObsidianCommandDestructive(actionKey === "obsidian" ? tokens.slice(1) : tokens)) {
      return { text: t("plur1bus.security.origin_not_user", resolveDenialLocale(commandCtx)) };
    }

    if (actionKey === "workspace") {
      const memoryCtx = await resolveRegisteredMemoryContext(commandCtx, { requireWorkspace: true });
      const subKey = sub.toLowerCase() || "status";
      if (!["status", "enable", "disable"].includes(subKey)) {
        return { text: "Usage: /plur1bus workspace status|enable|disable <expected-revision>" };
      }
      const denied = await checkAuth(
        memoryCtx,
        subKey === "status"
          ? { chatKind: memoryCtx.chatKind }
          : { destructive: true, chatKind: memoryCtx.chatKind },
        commandCtx,
      );
      if (denied) return denied;
      if (subKey === "status") {
        return formatJsonCommandResult({ policy: workspacePolicyGuard.decision(memoryCtx).policy });
      }
      const expectedRevision = Number(id);
      if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        return { text: "A non-negative expected policy revision is required. Run /plur1bus workspace status first." };
      }
      const policy = await workspacePolicyGuard.set({
        memoryCtx,
        enabled: subKey === "enable",
        expectedRevision,
        actorId: memoryCtx.userPrincipal || `user:${memoryCtx.userId}`,
      });
      return formatJsonCommandResult({ policy });
    }

    // Obsidian is an explicit B14 boundary. Its command-specific
    // authorization remains delegated unchanged to its own handler.
    if (actionKey === "obsidian" || obsidianActionNames.has(actionKey)) {
      const obsidianMemoryCtx = await resolveRegisteredMemoryContext(commandCtx);
      if (!workspacePolicyGuard.decision(obsidianMemoryCtx).allowed) {
        return { text: "PLUR1BUS is disabled for this workspace." };
      }
      let commandStore = null;
      const getObsidianCommandStore = () => {
        if (!commandStore) {
          commandStore = getNeoStore({
            workspaceDir: commandCtx.workspaceDir,
            workspaceKey: commandCtx.workspaceKey,
            agentId: commandCtx.agentId || "command",
          }, {}, "obsidian");
        }
        return commandStore;
      };
      let runtimeConfig = null;
      try {
        if (typeof host.runtime?.config?.current === "function") {
          runtimeConfig = host.runtime.config.current();
        } else if (host.runtime?.config && typeof host.runtime.config === "object") {
          runtimeConfig = host.runtime.config;
        }
      } catch (_e) { dbg(_e); }
      const openclawHome = host.stateDir;
      const openclawConfigPath = host.configPath();
      const obsidianTokens = actionKey === "obsidian" ? tokens.slice(1) : tokens;
      // Resolve the vault the way the handler will, so the confirmed
      // receipt is looked up under the same path it was written for.
      const requestedVaultPath = resolveCommandVaultPath(obsidianBridgeCfg, {
        agentId: obsidianMemoryCtx.agentId,
        workspaceKey: obsidianMemoryCtx.workspaceIdentity,
        workspaceDir: commandCtx.workspaceDir,
        commandCtx,
      });
      return registeredObsidianCommandHandler(obsidianTokens, {
        config: obsidianBridgeCfg,
        configPath: openclawConfigPath,
        openclawConfig: commandCtx.openclawConfig || commandCtx.config || runtimeConfig,
        openclawHome,
        neoRoot,
        commandCtx,
        workspaceDir: commandCtx.workspaceDir,
        pluginConfig: cfg,
        memoryCtx: obsidianMemoryCtx,
        baseDbPath,
        vaultConfirmed: requestedVaultPath
          ? isOwnedVaultConfirmed({
              baseDbPath,
              memoryCtx: obsidianMemoryCtx,
              vaultPath: requestedVaultPath,
            })
          : false,
        // Fingerprint-and-booleans explanation of that check, so a
        // denial can say which binding failed instead of a bare false.
        vaultConfirmation: requestedVaultPath
          ? describeOwnedVaultConfirmation({
              baseDbPath,
              memoryCtx: obsidianMemoryCtx,
              vaultPath: requestedVaultPath,
            })
          : null,
        semanticConfirmationStore: confirmationStore,
        confirmationStore,
        loadSemanticRecords: async () => pool.withAuthoritativeReadDb(obsidianMemoryCtx.agentId, async (semanticDb) => {
          const initialized = await semanticDb.init();
          if (initialized === false) return [];
          return semanticDb.scanActive({ withVectors: true });
        }),
        searchSemanticNeighbors: async (source) => pool.withAuthoritativeReadDb(obsidianMemoryCtx.agentId, async (semanticDb) => {
          const initialized = await semanticDb.init();
          if (initialized === false) return [];
          return semanticDb.search(
            source.vector,
            obsidianBridgeCfg?.graphLinks?.semanticDiscovery?.topK || 20,
            obsidianBridgeCfg?.graphLinks?.semanticDiscovery?.threshold || 0.78,
          );
        }),
        loadRecords: async () => {
          const store = getObsidianCommandStore();
          return [
            ...store.readCandidates(500, neoRequester(commandCtx, {})).map((record) => ({ ...record, type: "memory_candidate", id: record.id, summary: record.statement || record.summary || record.text || "", sourceRefs: record.sourceRefs || [], memoryIds: record.memoryIds || [] })),
            ...store.readBehaviorCards(200, neoRequester(commandCtx, {})).map((record) => ({ ...record, type: "source", id: record.id, summary: record.statement || record.summary || "", sourceRefs: record.sourceRefs || [], memoryIds: record.memoryIds || [] })),
          ];
        },
        findRecord: (recordId) => findNeoRecord(
          getObsidianCommandStore(),
          recordId,
          neoRequester(commandCtx, {}),
        ),
        memoryStore: async ({ payload }) => {
          const result = await storeMemoryFromToolParams({
            memoryCtx: obsidianMemoryCtx,
            workspaceDir: obsidianMemoryCtx.workspaceDir,
            callContext: {
              runtimeLlm: commandCtx?.runtimeContext?.llm,
            },
          }, payload);
          const text = result?.content?.[0]?.text || "";
          if (result?.error) throw new Error(`Memory store failed: ${result.error}`);
          if (text.startsWith("Memory store failed")) throw new Error(text);
          return result;
        },
      });
    }
    // 7.27.0 media space (option): `/plur1bus media status|run|reconcile`. Not a job (no JOB_TABLE entry). Without `mediaSpace.enabled`
    // the action does not exist and the answer is the help text, as for every unknown action. Reading needs `checkAuth`, running needs
    // a person-typed turn and the destructive authorisation (administrator).
    if (actionKey === "media" && cfg?.mediaSpace?.enabled === true) {
      const mediaSub = (sub || "status").toLowerCase();
      const mediaAdmin = mediaSub !== "status";
      if (mediaAdmin && !isHumanTurn(agentContext)) return { text: t("plur1bus.security.origin_not_user", resolveDenialLocale(commandCtx)) };
      const mediaCtx = await resolveRegisteredMemoryContext(commandCtx);
      const mediaDenied = await checkAuth(mediaCtx, mediaAdmin ? { destructive: true, chatKind: mediaCtx.chatKind } : { chatKind: mediaCtx.chatKind }, commandCtx);
      if (mediaDenied) return mediaDenied;
      const { runMediaCommand } = await import("./media-command.js");
      return runMediaCommand({
        sub: mediaSub, tokens, locale: resolveDenialLocale(commandCtx), worker: getMediaWorker?.() ?? null, agentId: mediaCtx.agentId, formatJsonCommandResult,
      });
    }
    if (!knownPlur1busActions.has(actionKey)) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    const subKey = sub.toLowerCase();
    if (actionKey === "skills" && !["review", "list", "show", "approve", "reject", "restore", "confirm", "host"].includes(subKey)) {
      const { lang, tone } = resolveDenialLocale(commandCtx);
      return { text: subKey ? t("plur1bus.skills_unknown", { lang, tone, vars: { sub: subKey } }) : t("plur1bus.skills_help", { lang, tone }) };
    }
    if (actionKey === "neo" && !(subKey === "workspaces" && tokens[2] === "migrate")) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    if ((actionKey === "recall" && subKey !== "why") || (actionKey === "origin" && subKey !== "trace")) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    if ((actionKey === "persona" && !["", "regenerate", "accept"].includes(subKey))
      || (actionKey === "behavior" && !["show", "candidates", "explain", "promote", "demote", "prune"].includes(subKey))
      || ((actionKey === "reminder" || actionKey === "reminders") && !["", "list", "show", "help", "cancel", "delete"].includes(subKey))
      || (actionKey === "curation" && !["", "conflicts", "stale", "promoted", "resolve", "apply-conflict", "drop-injected", "confirm", "merges"].includes(subKey))) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    // Behaviour-changing actions (forget, correct, enable, persona accept, skill
    // approval, ...) need a turn a person typed. A subagent, background or
    // system turn reaches this router through Engine.runCommand and is refused
    // here, the same rule Engine.memory applies to destructive memory
    // operations. Skill approval additionally ends in the plugin's own
    // operator.admin Workshop client, so a Gateway caller needs that scope too.
    if (requiresHumanTurn(actionKey, subKey, tokens) && !isHumanTurn(agentContext)) {
      return { text: t("plur1bus.security.origin_not_user", resolveDenialLocale(commandCtx)) };
    }
    if (isSkillWorkshopAction(actionKey, subKey) && !mayUseSkillWorkshopAdmin(commandCtx)) {
      return { text: t("plur1bus.security.skills_need_admin", resolveDenialLocale(commandCtx)) };
    }
    if (actionKey === "migrate-legacy-shared") {
      const resolvedCtx = await resolveRegisteredMemoryContext(commandCtx, {
        requireWorkspace: true,
      });
      const denied = await checkAuth(
        resolvedCtx,
        { destructive: true, chatKind: resolvedCtx.chatKind },
        commandCtx,
      );
      if (denied) return denied;
      const options = parseLegacyMigrationArgs(tokens.slice(1));
      return formatJsonCommandResult(await migrateLegacySharedRows({
        privatePool: pool,
        sharedPool: sharedMemoryPool,
        embeddings,
        agentId: resolvedCtx.agentId,
        workspaceAliases: resolvedCtx.workspaceAliases,
        apply: options.apply,
        reportDir: resolvedCtx.workspaceDir,
        reportName: options.reportName,
        continuationToken: options.continuationToken,
        signal: commandCtx.abortSignal || legacyMigrationShutdown.signal,
        logger: host.logger,
      }));
    }
    const cronInternal = actionKey === "internal" && agentContext.origin === "cron";
    const memoryCtx = opts.memoryCtx ?? (cronInternal
      ? await resolveCronMemoryContext(commandCtx)
      : await resolveRegisteredMemoryContext(commandCtx));
    const workspacePolicyDecision = workspacePolicyGuard.decision(memoryCtx);
    if (!workspacePolicyDecision.allowed) {
      const rejectionReason = workspacePolicyDecision.reason || "workspace_disabled";
      if (actionKey === "internal") {
        const refusal = { text: "NO_REPLY", metadata: { skipped: true, reason: rejectionReason } };
        const jobName = (sub || "").toLowerCase();
        // Controller ruling: an unauthenticated/non-cron caller never
        // produces a job record — only a verified cron-internal call is
        // recorded (job.run + skip log), matching the authorized dispatch
        // path below.
        if (jobs && cronInternal && INTERNAL_JOB_NAMES.includes(jobName)) {
          const refused = await jobs.run(jobName, commandCtx.agentId || "default", {
            trigger: "cron",
            preSkip: { reason: rejectionReason, output: refusal },
          });
          return refused.output;
        }
        return refusal;
      }
      return formatJsonCommandResult({
        ok: false,
        reason: rejectionReason,
        retryable: workspacePolicyDecision.retryable === true,
        policy: workspacePolicyDecision.policy,
      });
    }
    // 7.26.0: /plur1bus level prueft Herkunft, Chat-Art und Berechtigung selbst
    // (runLevelCommand), damit eine Gruppe den Dashboard-Hinweis statt der
    // allgemeinen Whitelist-Meldung bekommt.
    if (actionKey === "level") {
      return runLevelCommand({ ...commandCtx, args: tokens.slice(1).join(" ") }, memoryCtx, agentContext);
    }
    if (actionKey === "internal") {
      if (agentContext.origin !== "cron") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
      }
    } else if (isDestructiveAction(actionKey, subKey, tokens)) {
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
    } else if (isSensitiveChatRead(actionKey, subKey)) {
      const denied = await checkAuth(memoryCtx, { chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
    }
    if (actionKey === "review-op" || (actionKey === "curation" && subKey === "merges")) {
      // Only the host's private channel command can redeem an approval.
      // Neither a replay through Engine.runCommand nor a scheduled command
      // carries the host-resolved conversation proof.
      if (opts.memoryCtx || commandCtx.channel === "cron" || commandCtx.background || Array.isArray(commandCtx.gatewayClientScopes)
          || commandCtx.isAuthorizedSender !== true || (commandCtx.origin && commandCtx.origin !== "user")
          || commandCtx.message?.from?.is_bot === true || ["assistant", "tool"].includes(commandCtx.message?.role)
          || ["system", "cron", "subagent", "heartbeat", "background", "assistant", "model", "tool"].includes(commandCtx.source)
          || (commandCtx.inputProvenance && commandCtx.inputProvenance.kind !== "external_user")) {
        return { text: t("plur1bus.security.origin_not_user", resolveDenialLocale(commandCtx)) };
      }
      if (actionKey === "review-op") return ctx.modelReview.run(memoryCtx, tokens.slice(1), resolveCommandLocale(commandCtx).lang);
      return runMergeReview(ctx, memoryCtx, tokens.slice(2), resolveCommandLocale(commandCtx).lang);
    }
    // Denselben Neo-Store wie die Hooks: nur der vom Host aufgeloeste
    // Workspace-Pfad geht hinein, kein Schluessel. workspaceKeyFromContext
    // loest ihn dann wie bei before_prompt_build/agent_end ueber
    // Pfad-Map -> Alias -> Basename auf ("main" fuer aliasierte
    // Workspaces). Bis 7.12.18 stand hier der ACL-Principal
    // ("workspace:v1:main") als expliziter Schluessel; der zeigte auf ein
    // leeres Verzeichnis, und status/doctor/curation meldeten im Chat
    // "hooks: {}", "not fired" und keine Kandidaten. Der rohe
    // Chat-workspaceKey bleibt draussen (Tests b13-sensitive-read-auth,
    // plur1bus-internal-auth).
    const commandStore = getNeoStore({
      workspaceDir: memoryCtx?.workspaceDir || "",
      agentId: memoryCtx?.agentId || commandCtx.agentId || "command",
    });
    // ── Phase 5+6: silent cron-internal jobs ──────────────────────
    // Pattern: /plur1bus internal <consolidate-daily|classify-recent|auto-accept-stale|rem-dream|embedding-drain>
    // Wird ausschliesslich aus den OpenClaw-managed Cron-Jobs gefeuert
    // (delivery.mode=none).
    if (actionKey === "internal") {
      const subKey = (sub || "").toLowerCase();
      if (!jobs || !INTERNAL_JOB_NAMES.includes(subKey)) {
        return formatJsonCommandResult({ error: `unknown internal job: ${subKey || "(none)"}`, valid: INTERNAL_JOB_NAMES });
      }
      const internalRun = await jobs.run(subKey, commandCtx.agentId || "default", {
        trigger: cronInternal ? "cron" : "manual",
        signal: commandCtx.abortSignal,
        input: { commandCtx, memoryCtx, cronInternal, commandStore, id, tokens },
      });
      if (internalRun.outcome === "failed") throw internalRun.error;
      return internalRun.output;
    }
    if (actionKey === "start") {
      const openclawHome = host.stateDir;
      const statusText = renderPlur1busStartStatus(cfg, {
        vaultPath: cfg.obsidianBridge?.vaultPath || null,
        workspaceRoot: cfg.obsidianBridge?.workspaceRoot || null,
        reviewRoot: cfg.obsidianBridge?.reviewRoot || "plur1bus",
      });
      const notice = consumePlur1busStartNotice(openclawHome);
      const lines = [];
      if (notice) lines.push(notice, "");
      lines.push(statusText);
      const startAgentId = commandCtx?.agentId || "default";
      const startTemperament = cfg.emotion?.temperaments?.[startAgentId];
      const startTemperamentLabel = startTemperament?.preset || (startTemperament ? "custom" : (DEFAULT_TEMPERAMENTS[startAgentId] ? "default-Profil" : "ausgewogen"));
      lines.push("", `🎭 Temperament (${startAgentId}): ${startTemperamentLabel} — ändern mit /plur1bus temperament <preset>`);
      // 7.26.0: Erlebnis-Stufe. Nur lesen und fragen; start schreibt nie.
      if (experienceGate) {
        const { lang: startLang } = resolveCommandLocale(commandCtx);
        const xpState = experienceGate.state(startAgentId);
        lines.push("", renderExperienceLine(xpState, startLang));
        if (xpState.state === "unchosen") {
          if (isNewInstallation(experienceGate.raw())) {
            const suggestion = suggestExperienceLevel({
              hasChatKey: detectChatKey([skillMinerLlmCfg, personaVoiceLlmCfg, memoryCompactionLlmCfg, afterthoughtLlmCfg], process.env),
              hasRerankerKey: hostedRerankerKey(cfg),
            });
            lines.push("", ...renderExperienceQuestion({ lang: startLang, suggestion, effectiveCfg: cfg }));
          } else {
            lines.push(startLang === "de"
              ? "Wählen: /plur1bus setup aware | accurate | active | alive (gilt sofort)."
              : "Choose: /plur1bus setup aware | accurate | active | alive (takes effect at once).");
          }
        }
      }
      lines.push("", "Setup choices: /plur1bus setup safe or /plur1bus setup recommended");
      return { text: lines.join("\n") };
    }
    if (actionKey === "temperament") {
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const de = lang === "de";
      const temperamentAgentId = commandCtx?.agentId || "default";
      const presetName = (sub || "").toLowerCase();
      if (!presetName) {
        return { text: renderTemperamentOverview({ agentId: temperamentAgentId, temperamentsCfg: cfg.emotion?.temperaments || {}, lang }) };
      }
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      if (cfg.security?.allowChatConfigCommands === false) {
        return { text: t("plur1bus.setup_blocked", { lang, tone }) };
      }
      const openclawHome = host.stateDir;
      const openclawConfigPath = host.configPath();
      const writeResult = withConfigLock(openclawConfigPath, () => {
        let rawTemperamentCfg;
        try {
          rawTemperamentCfg = JSON.parse(readFileSync(openclawConfigPath, "utf8"));
        } catch (err) {
          return { error: `openclaw.json not readable: ${err.message}` };
        }
        const applied = applyTemperamentToRawConfig(rawTemperamentCfg, PLUGIN_KEY, temperamentAgentId, presetName);
        if (applied.error) return { error: applied.error };
        try {
          const tmp = `${openclawConfigPath}.tmp-${process.pid}-${Date.now()}`;
          writeFileSync(tmp, JSON.stringify(applied.merged, null, 2));
          renameSync(tmp, openclawConfigPath);
        } catch (err) {
          return { error: `Saving config failed: ${err.message}` };
        }
        return { ok: true };
      });
      if (writeResult?.error) return { text: `❌ ${writeResult.error}` };
      return { text: de
        ? `🎭 Temperament für ${temperamentAgentId} auf "${presetName}" gesetzt. ${t("plur1bus.setup_restart", { lang, tone })}`
        : `🎭 Temperament for ${temperamentAgentId} set to "${presetName}". ${t("plur1bus.setup_restart", { lang, tone })}` };
    }
    if (actionKey === "persona") {
      const { lang } = resolveCommandLocale(commandCtx);
      const de = lang === "de";
      const personaAgentId = commandCtx?.agentId || "default";
      const personaSub = (sub || "").toLowerCase();
      const { hasPersonaVoice, generatePersonaSeed, writePersonaVoice, readPersonaFile, acceptPersonaProposal } = await import("../../lib/persona-voice.js");
      if (!commandCtx.workspaceDir) {
        return { text: de ? "❌ Kein Workspace verfügbar." : "❌ No workspace available." };
      }
      if (!personaSub) {
        if (!hasPersonaVoice(commandCtx.workspaceDir)) {
          return { text: de
            ? "🎤 Noch kein Persona-Profil — `/plur1bus persona regenerate`."
            : "🎤 No persona profile yet — `/plur1bus persona regenerate`." };
        }
        const parsed = readPersonaFile(commandCtx.workspaceDir);
        return { text: de
          ? `🎤 Persona-Voice (${personaAgentId}):\n${parsed?.managedBlock || "(leer)"}`
          : `🎤 Persona voice (${personaAgentId}):\n${parsed?.managedBlock || "(empty)"}` };
      }
      if (personaSub === "regenerate") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (hasPersonaVoice(commandCtx.workspaceDir)) {
          return { text: de
            ? "⚠️ Persona-Profil existiert bereits — erst `persona-voice.md` manuell löschen, um neu zu erzeugen."
            : "⚠️ Persona profile already exists — delete `persona-voice.md` manually first to regenerate." };
        }
        // 7.26.0: wie im Capture-Pfad folgt die Persona-Erzeugung der Stufe des Agenten.
        const personaLlmAllowed = (xpFor(personaAgentId, "skillMiner", skillMinerEnabled) || xpFor(personaAgentId, "merging", mergingEnabled))
          && xpFor(personaAgentId, "personaVoice", true);
        if ((skillMinerEnabled || mergingEnabled) && !personaLlmAllowed) {
          return { text: de
            ? "❌ Die Persona-Erzeugung gehört zur Stufe Alive und ist für diesen Agenten nicht aktiv."
            : "❌ Persona generation belongs to the Alive level and is not active for this agent." };
        }
        if (!personaLlmAllowed || !isLlmRouteAvailable(personaVoiceLlmCfg)) {
          return { text: de ? "❌ Kein LLM konfiguriert." : "❌ No LLM configured." };
        }
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const seed = await generatePersonaSeed({
          agentId: personaAgentId,
          lang,
          llmCfg: withLlmCallContext(
            personaVoiceLlmCfg,
            personaAgentId,
            "persona-voice",
            { runtimeLlm: sessionRuntime },
          ),
          callLlm: callCommandLlm,
        });
        if (!seed) {
          return { text: de ? "❌ Persona-Seed-Generierung fehlgeschlagen." : "❌ Persona seed generation failed." };
        }
        const ok = writePersonaVoice(commandCtx.workspaceDir, seed);
        if (!ok) {
          return { text: de ? "❌ Schreiben fehlgeschlagen." : "❌ Write failed." };
        }
        return { text: de
          ? `🎤 Persona-Profil erzeugt:\n${seed}`
          : `🎤 Persona profile generated:\n${seed}` };
      }
      if (personaSub === "accept") {
        // Legacy-Pfad: übernimmt eine ggf. noch vorhandene alte
        // Proposal-Sektion aus einer Version vor Auto-Apply. Neue
        // wöchentliche Evolutionen werden inzwischen direkt im
        // Managed Block angewendet und brauchen kein accept mehr.
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const result = acceptPersonaProposal(commandCtx.workspaceDir);
        if (!result.accepted) {
          return { text: de
            ? "❌ Kein Alt-Vorschlag zum Übernehmen verfügbar (neue Evolutionen wenden sich automatisch an)."
            : "❌ No legacy proposal to accept available (new evolutions apply automatically)." };
        }
        return { text: de
          ? `✅ Alt-Vorschlag übernommen: ${result.marker}`
          : `✅ Legacy proposal accepted: ${result.marker}` };
      }
      return { text: de
        ? `❌ Unbekannter Persona-Befehl: "${personaSub}". Nutze \`/plur1bus persona\`, \`/plur1bus persona regenerate\` oder \`/plur1bus persona accept\` (für Alt-Vorschläge).`
        : `❌ Unknown persona command: "${personaSub}". Use \`/plur1bus persona\`, \`/plur1bus persona regenerate\`, or \`/plur1bus persona accept\` (for legacy proposals).` };
    }
    if (actionKey === "setup") {
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      if (cfg.security?.allowChatConfigCommands === false) {
        return { text: t("plur1bus.setup_blocked", { lang, tone }) };
      }
      const profileName = sub?.toLowerCase() || "";
      const openclawHome = host.stateDir;
      const openclawConfigPath = host.configPath();
      if (profileName === "crons") {
        const cronsAgent = commandOption(tokens, "--agent", "") || null;
        const cronsAccount = commandOption(tokens, "--account", "") || null;
        const args = ["scripts/setup-feature-crons.mjs", "--json"];
        if (cronsAgent) args.push("--agent", cronsAgent);
        if (cronsAccount) args.push("--account", cronsAccount);
        const { spawnSync } = await import("node:child_process");
        // 180s: setup-feature-crons.mjs can spawn several sequential
        // `openclaw` CLI calls (agent discovery, cron list, one
        // `cron add` per planned job), each with its own up-to-15s
        // timeout — worst case observed ~125s on a multi-agent
        // install. 30s cut that off mid-run. Any partial creation
        // is safe either way: the planner is idempotent and
        // self-heals on the next run/retry.
        const r = spawnSync("node", args, { cwd: __pluginDir, encoding: "utf8", timeout: 180000 });
        if (r.error || r.status !== 0) {
          const detail = r.error?.message || r.stderr?.trim() || "unbekannter Fehler";
          const detailEn = r.error?.message || r.stderr?.trim() || "unknown error";
          return { text: lang === "de"
            ? `❌ Feature-Cron-Setup fehlgeschlagen: ${detail}\n  Hinweis: bereits erstellte Crons bleiben erhalten — ein erneuter Lauf holt den Rest idempotent nach.`
            : `❌ Feature-cron setup failed: ${detailEn}\n  Note: any crons already created are kept — re-running self-heals the rest idempotently.` };
        }
        let summary;
        try {
          summary = JSON.parse(r.stdout);
        } catch (_e) {
          summary = r.stdout;
        }
        return formatJsonCommandResult(summary);
      }
      // 7.27.0 (S-5): /plur1bus setup skills [status|revert]. Nicht Teil von recommended/safe. Vorschau, dann
      // `skills confirm <nonce>` (gebunden an userId + chatId); geschrieben wird nur ueber den gemeinsamen Mutator.
      if (profileName === "skills") {
        const texts = skillDefaultChatTexts(lang);
        const hostCfg = host.runtime?.config?.current?.() || host.config() || null;
        const state = resolveHostSkillWorkshopState(hostCfg);
        const hostSync = readHostSyncEnabled(hostCfg);
        const blocked = workshopPluginBlocked(hostCfg);
        const skillsArg = (tokens[2] || "").toLowerCase();
        if (skillsArg === "status" || skillsArg === "show") {
          return { text: renderSkillDefaultStatus({ state, hostSync, minerEnabled: skillMinerEnabled, blocked, dismissed: Boolean(readSkillDefaultDismissal(baseDbPath)) }, lang) };
        }
        if (skillsArg && skillsArg !== "revert") return { text: skillDefaultChatTexts(lang).previewHead + "\n/plur1bus setup skills [status|revert]" };
        if (commandCtx?.channel === "cron" || commandCtx?.origin === "cron") return { text: texts.cron };
        if (typeof skillDefaultMutator !== "function") return { text: texts.unavailable };
        const action = skillsArg === "revert" ? "revert" : "apply";
        const identity = resolveConfirmationIdentity(memoryCtx);
        const pending = createConfirmation({ userId: identity.userId, chatId: identity.chatId, command: action === "revert" ? "skills-default-revert" : "skills-default", targetId: randomUUID() });
        const preview = renderSkillDefaultPreview({
          action, state, hostSync, blocked,
          modeKeySet: hostCfg?.plugins?.entries?.["skill-workshop"]?.config?.autonomous?.mode !== undefined,
          nonce: pending.nonce,
        }, lang);
        if (preview.reason) return { text: preview.text };
        rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
        return { text: preview.text };
      }
      // 7.26.0: Stufenwahl. Derselbe Weg wie /plur1bus level <stufe> global: Vorschau,
      // Bestaetigung an userId+chatId+Nonce, Audit. Schreiben tut nur der Mutator
      // von runLevelCommand (experience.level, nie ein Einzelschalter).
      const levelChoice = parseExperienceLevelWord(profileName);
      if (levelChoice) {
        const wantsLocalReranker = tokens.includes("--local-reranker");
        const rerankerAllowed = wantsLocalReranker && levelRank(levelChoice) >= levelRank("accurate");
        // Der lokale Reranker wird nicht hier geschrieben: der Wunsch wandert in die
        // Vorschau und wird erst mit der Bestaetigung der Stufe (mit Audit) angewendet.
        const preview = await runLevelCommand({
          ...commandCtx,
          args: `${levelChoice} global`,
          ...(rerankerAllowed ? { levelOptions: { localReranker: true } } : {}),
        }, memoryCtx, agentContext);
        if (!wantsLocalReranker) {
          if (levelRank(levelChoice) >= levelRank("accurate") && !hostedRerankerKey(cfg)) {
            const hint = lang === "de"
              ? "Kein Reranker-Schlüssel gefunden. Einen lokalen Reranker lädst du nur auf Wunsch: /plur1bus setup accurate --local-reranker"
              : "No reranker key found. A local reranker is downloaded only on request: /plur1bus setup accurate --local-reranker";
            return { ...preview, text: `${preview.text}\n\n${hint}` };
          }
          return preview;
        }
        const hasPendingConfirmation = /level confirm [0-9a-f-]{36}/i.test(String(preview?.text ?? ""));
        let rerankerLine;
        if (!rerankerAllowed) {
          rerankerLine = lang === "de" ? "Ein lokaler Reranker gehört erst ab Accurate dazu; es wurde keiner eingerichtet." : "A local reranker belongs to Accurate and above; none was set up.";
        } else if (hasPendingConfirmation) {
          rerankerLine = lang === "de"
            ? "Der lokale Reranker wird mit der Bestätigung eingerichtet. Das Modell wird beim ersten Einsatz einmalig geladen."
            : "The local reranker is set up when you confirm. The model is downloaded once on first use.";
        } else {
          rerankerLine = lang === "de" ? "Es wurde kein lokaler Reranker eingerichtet, weil keine bestätigte Stufenänderung vorliegt." : "No local reranker was set up because there is no confirmed level change.";
        }
        return { ...preview, text: `${preview.text}\n\n${rerankerLine}` };
      }
      if (!profileName) {
        const extra = lang === "de"
          ? "\n\nErlebnis-Stufen (gilt sofort): /plur1bus setup aware | accurate | active | alive\n"
          : "\n\nExperience levels (take effect at once): /plur1bus setup aware | accurate | active | alive\n";
        return { text: `${t("plur1bus.setup_profiles", { lang, tone })}${extra}${renderLevelTable(lang).join("\n")}` };
      }
      let profile;
      if (profileName === "recommended") profile = recommendedProfile();
      else if (profileName === "safe") profile = safeProfile();
      else return { text: t("plur1bus.setup_unknown", { lang, tone, vars: { profile: profileName } }) };
      const writeResult = withConfigLock(openclawConfigPath, () => {
        let rawCfg;
        try {
          rawCfg = JSON.parse(readFileSync(openclawConfigPath, "utf8"));
        } catch (err) {
          return { error: `openclaw.json not readable: ${err.message}` };
        }
        const pluginKey = PLUGIN_KEY;
        const existingPluginCfg = rawCfg.plugins?.entries?.[pluginKey]?.config || null;

        // Discovery is informational only; explicit confirmation remains required.
        const vaultResult = detectObsidianVaults(existingPluginCfg?.obsidianBridge || profile.obsidianBridge || {});

        // Compute diff before applying (shows what changes)
        const diff = describeProfileDiff(existingPluginCfg, profile);

        const merged = applyFeatureProfile(rawCfg, profile);
        const pendingInner = detectPendingFeatures(merged.plugins?.entries?.[pluginKey]?.config);
        try {
          const tmp = `${openclawConfigPath}.tmp-${process.pid}-${Date.now()}`;
          writeFileSync(tmp, JSON.stringify(merged, null, 2));
          renameSync(tmp, openclawConfigPath);
        } catch (err) {
          return { error: `Saving config failed: ${err.message}` };
        }
        return {
          pending: pendingInner,
          mergedCfg: merged.plugins?.entries?.[pluginKey]?.config,
          diff,
          vaultResult,
          existingPluginCfg,
        };
      });
      if (writeResult.error) return { text: `❌ ${writeResult.error}` };
      const pending = writeResult.pending || [];
      const mergedCfg = writeResult.mergedCfg || {};
      const diff = writeResult.diff || {};
      const vaultResult = writeResult.vaultResult || { detected: false, vaultPaths: [] };
      const existingPluginCfg = writeResult.existingPluginCfg;
      const pendingSet = new Set(pending.map(p => p.feature));

      const lines = [];

      // Install type header
      if (diff.isUpdate) {
        lines.push(t("plur1bus.setup_update_mode", { lang, tone, vars: { date: "current config" } }));
      } else {
        lines.push(t("plur1bus.setup_fresh_install", { lang, tone }));
      }
      lines.push(t("plur1bus.setup_confirm", { lang, tone, vars: { profile: profileName } }));
      lines.push("");

      // Obsidian vault status
      if (vaultResult.detected) {
        lines.push(t("plur1bus.setup_obsidian_found", { lang, tone, vars: { paths: vaultResult.vaultPaths.join(", ") } }));
      } else {
        lines.push(t("plur1bus.setup_obsidian_missing", { lang, tone }));
      }
      lines.push("");

      // Feature status table
      lines.push(t("plur1bus.setup_activated", { lang, tone }));
      for (const [key, value] of Object.entries(profile)) {
        if (key === "setupProfile" || key === "featuresConfirmedAt") continue;
        if (value === null || typeof value !== "object" || value.enabled === undefined) continue;
        const actualEnabled = mergedCfg[key]?.enabled ?? value.enabled;
        if (!actualEnabled) {
          lines.push(`• ${key}: disabled`);
        } else if (pendingSet.has(key)) {
          lines.push(`• ${key}: pending_setup`);
        } else if (diff.alreadyActive.includes(key)) {
          lines.push(`• ${key}: ${t("plur1bus.setup_already_active", { lang, tone })}`);
        } else {
          lines.push(`• ${key}: ${t("plur1bus.setup_newly_active", { lang, tone })}`);
        }
      }

      if (pending.length > 0) {
        lines.push("");
        lines.push(t("plur1bus.setup_pending", { lang, tone }));
        for (const p of pending) {
          lines.push(`• ${p.feature}: ${p.reason}`);
        }
      }
      lines.push("");
      lines.push(t("plur1bus.setup_restart", { lang, tone }));
      // Ein Profil ist keine Erlebnis-Stufe: recommended schaltet auch Funktionen ein, die
      // erst zu Active und Alive gehoeren (Hintergrund-LLM-Jobs). Die Stufe waehlt man getrennt.
      lines.push(lang === "de"
        ? "Das Profil ist keine Erlebnis-Stufe und kann Hintergrund-Jobs mit LLM-Kosten einschalten. Eine Stufe wählst du mit: /plur1bus setup aware | accurate | active | alive"
        : "The profile is not an experience level and can switch on background jobs with LLM cost. Choose a level with: /plur1bus setup aware | accurate | active | alive");
      return { text: lines.join("\n") };
    }
    if (actionKey === "skills") {
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const subKey = sub?.toLowerCase() || "";
      // 7.12.48: Ledger je ACL-Partition; der Agenten-Workspace bleibt
      // als letzter Suchort fuer Altbestaende. Die Uebersicht zeigt das
      // erste Ledger mit offenen Vorschlaegen.
      const skillLedgerDirs = [...new Set([
        ...skillLedgerDirsFor(memoryCtx),
        ...(commandCtx.workspaceDir ? [commandCtx.workspaceDir] : []),
      ])];
      const workspaceDir = skillLedgerDirs.find((dir) => {
        try { return getPendingProposals(dir).length > 0; } catch { return false; }
      }) || skillLedgerDirs[0];
      if (!workspaceDir) {
        return { text: t("plur1bus.no_workspace", { lang, tone }) };
      }
      const ledgerDirFor = (proposalId) => findProposalWorkspace(skillLedgerDirs, proposalId) || workspaceDir;
      if (!subKey || subKey === "help") {
        return { text: t("plur1bus.skills_help", { lang, tone }) };
      }
      const restoreText = (key, vars = {}) => t(key, { lang, tone, vars });
      // Names the sync sidecar lists as archived. Reads a file only (the module loads on first use after a restart); null without the sync option.
      const sidecarArchivedNames = async () => {
        if (!skillWorkshopSync?.enabled) return null;
        await skillWorkshopSync.load();
        const hostSkills = skillWorkshopSync.read(commandCtx.agentId || "default")?.skills;
        return hostSkills
          ? new Set(Object.entries(hostSkills).filter(([, entry]) => entry?.state === "archived").map(([name]) => name))
          : null;
      };
      // 7.27.0 (option): restore the archived target of an update and approve it. Used by the confirmation only.
      const runSkillRestore = async (proposalId) => {
        const agentId = commandCtx.agentId || "default";
        const ledgerDir = ledgerDirFor(proposalId);
        const proposal = readProposals(ledgerDir).find((entry) => entry.id === proposalId);
        const name = proposal?.skillName || "?";
        const instance = skillWorkshopSync?.enabled ? await skillWorkshopSync.load() : null;
        if (!instance) return restoreText("plur1bus.skills_restore_off");
        let result;
        try {
          result = await restoreAndApproveSkillProposal(ledgerDir, proposalId, {
            agentId,
            skillWorkshop: openClawSkillWorkshop,
            sync: instance,
            logger: host.logger,
            audit: (entry) => appendDestructiveOpLog(baseDbPath, entry),
            activate: (dir, id) => activateSkillProposal(dir, id, {
              lang,
              tone,
              agentId,
              logger: host.logger,
              skillWorkshop: openClawSkillWorkshop,
              hostSyncEnabled: true,
              memoryCtx,
              loadEvidenceRecord: async (memoryId) => {
                try {
                  return await pool.withDb(agentId, (db) => db.getById(memoryId));
                } catch (error) {
                  host.logger.warn(`memory-lancedb-namespaced: evidence record unreadable for ${String(memoryId)}: ${describeError(error)}`);
                  return null;
                }
              },
              applyEpistemicStatus: async (memoryId, nextStatus) => pool.withWriteDb(agentId, (db) => applyEpistemicStatusToLanceDb(db, memoryId, nextStatus, {
                ctx: memoryCtx,
                actor: String(memoryCtx.userId || "human"),
                actorTier: "human",
                authorized: false,
                workspaceDir,
                reason: "skill-restore-approve",
              })),
            }),
          });
        } catch (error) {
          host.logger.warn(`memory-lancedb-namespaced: skills restore ${proposalId} failed: ${describeError(error)}`);
          return restoreText("skill.restore_failed", { reason: "host_error" });
        }
        if (result.ok) return restoreText("skill.restore_success", { name });
        switch (result.reason) {
          case "sync_off": return restoreText("plur1bus.skills_restore_off");
          case "not_found": return restoreText("skill.approve_not_found", { id: proposalId });
          case "not_pending": return restoreText("skill.approve_not_pending", { id: proposalId });
          case "unbound": return restoreText("skill.restore_not_applicable", { id: proposalId });
          case "target_not_archived": return restoreText("skill.restore_not_archived", { name });
          case "workshop_base_changed": return restoreText("skill.restore_base_changed", { name, id: proposalId });
          case "workshop_restored_not_applied": return restoreText("skill.restore_not_applied", { name, id: proposalId });
          default: return restoreText("skill.restore_failed", { reason: String(result.reason || "unknown").slice(0, 60) });
        }
      };
      if (subKey === "restore") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: restoreText("plur1bus.skills_restore_usage") };
        if (!skillWorkshopSync?.enabled) return { text: restoreText("plur1bus.skills_restore_off") };
        // Display checks only (proposal shape, archive state); the confirmation repeats all of it.
        const proposal = readProposals(ledgerDirFor(id)).find((entry) => entry.id === id);
        if (!proposal) return { text: restoreText("skill.approve_not_found", { id }) };
        if (proposal.status !== "pending_review") return { text: restoreText("skill.approve_not_pending", { id }) };
        if (!proposal.openClawWorkshop?.proposalId || (proposal.openClawWorkshop.operation !== "update" && !proposal.updateOf)) {
          return { text: restoreText("skill.restore_not_applicable", { id }) };
        }
        let archived = false;
        try {
          const state = await openClawSkillWorkshop?.workshopState?.({ agentId: commandCtx.agentId || "default", timeoutMs: 4000 });
          archived = Boolean(state?.archived?.some((entry) => entry.name === proposal.skillName)) && !state.live.some((entry) => entry.name === proposal.skillName);
        } catch (error) {
          host.logger.warn(`memory-lancedb-namespaced: skills restore check failed: ${describeError(error)}`);
        }
        if (!archived) return { text: restoreText("skill.restore_not_archived", { name: proposal.skillName }) };
        const identity = resolveConfirmationIdentity(memoryCtx);
        const pending = createConfirmation({ userId: identity.userId, chatId: identity.chatId, command: "skills-restore", targetId: proposal.id });
        rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
        return { text: restoreText("skill.restore_confirm", { name: proposal.skillName, id: proposal.id, nonce: pending.nonce }) };
      }
      if (subKey === "review") {
        const identity = resolveConfirmationIdentity(memoryCtx);
        const archivedNames = await sidecarArchivedNames();
        const payload = buildSkillReviewPayload(workspaceDir, {
          lang,
          tone,
          userId: identity.userId,
          chatId: identity.chatId,
          archivedNames,
        });
        for (const pending of payload.confirmations) {
          rememberPendingConfirmation(confirmationStore, confirmationIndex, pending);
        }
        return { text: payload.text, inline_keyboard: payload.inline_keyboard };
      }
      if (subKey === "confirm") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const nonce = id;
        let completed = completePendingConfirmation({
          confirmationStore,
          confirmationIndex,
          expectedCommand: "skills-approve",
          memoryCtx,
          nonce,
        });
        let reject = false;
        if (completed.error) {
          completed = completePendingConfirmation({
            confirmationStore,
            confirmationIndex,
            expectedCommand: "skills-reject",
            memoryCtx,
            nonce,
          });
          reject = !completed.error;
        }
        if (completed.error) {
          const restoreDone = completePendingConfirmation({
            confirmationStore,
            confirmationIndex,
            expectedCommand: "skills-restore",
            memoryCtx,
            nonce,
          });
          if (!restoreDone.error && restoreDone.pending) {
            // Nothing from the request step is reused: every check runs again on the live host state.
            return { text: await runSkillRestore(restoreDone.pending.targetId) };
          }
          // 7.27.0 (S-5): the confirmation of /plur1bus setup skills [revert].
          for (const [expectedCommand, defaultAction] of [["skills-default", "apply"], ["skills-default-revert", "revert"]]) {
            const defaultDone = completePendingConfirmation({ confirmationStore, confirmationIndex, expectedCommand, memoryCtx, nonce });
            if (defaultDone.error || !defaultDone.pending) continue;
            if (cfg.security?.allowChatConfigCommands === false) return { text: t("plur1bus.setup_blocked", { lang, tone }) };
            if (typeof skillDefaultMutator !== "function") return { text: skillDefaultChatTexts(lang).unavailable };
            try {
              // Every check runs again inside the write window (mode, plugin policy, keys already set).
              const outcome = await skillDefaultMutator({
                action: defaultAction,
                authorized: true,
                actor: `${commandCtx?.channel || "chat"}:${memoryCtx.userId || commandCtx?.senderId || "unknown"}`,
                via: "chat",
              });
              return { text: renderSkillDefaultResult(outcome, lang) };
            } catch (error) {
              host.logger.warn(`memory-lancedb-namespaced: skill default ${defaultAction} failed: ${describeError(error)}`);
              return { text: renderSkillDefaultResult({ code: "failed" }, lang) };
            }
          }
        }
        if (completed.error || !completed.pending) {
          return { text: t("skill.approve_not_found", { lang, tone, vars: { id: nonce || "?" } }) };
        }
        if (reject || completed.pending.command === "skills-reject") {
          const rejected = await rejectSkillProposalWithWorkshop(
            ledgerDirFor(completed.pending.targetId),
            completed.pending.targetId,
            {
              lang,
              tone,
              agentId: commandCtx.agentId || "default",
              logger: host.logger,
              skillWorkshop: openClawSkillWorkshop,
            },
          );
          return { text: rejected.text };
        }
        const result = await activateSkillProposal(ledgerDirFor(completed.pending.targetId), completed.pending.targetId, {
          lang,
          tone,
          agentId: commandCtx.agentId || "default",
          logger: host.logger,
          skillWorkshop: openClawSkillWorkshop,
          hostSyncEnabled: skillWorkshopSync?.enabled === true,
          memoryCtx,
          loadEvidenceRecord: async (memoryId) => {
            try {
              return await pool.withDb(commandCtx.agentId || "default", (db) => db.getById(memoryId));
            } catch (error) {
              // null is indistinguishable from "no evidence exists",
              // so record that this was a failed read instead.
              host.logger.warn(`memory-lancedb-namespaced: evidence record unreadable for ${String(memoryId)}: ${describeError(error)}`);
              return null;
            }
          },
          applyEpistemicStatus: async (memoryId, nextStatus) => pool.withWriteDb(commandCtx.agentId || "default", (db) => applyEpistemicStatusToLanceDb(db, memoryId, nextStatus, {
            ctx: memoryCtx,
            actor: String(memoryCtx.userId || "human"),
            actorTier: "human",
            authorized: false,
            workspaceDir,
            reason: "skill-approve",
          })),
        });
        return { text: result.text };
      }
      if (subKey === "host") {
        // Read only. Without the option there is no host call at all; with it, one throttled round (4 s).
        // 7.27.0 (S-5): the same one-line mode (source in parentheses) with and without the sync.
        const hostCfgNow = host.runtime?.config?.current?.() || host.config() || null;
        const modeLine = skillDefaultStatusLine(resolveHostSkillWorkshopState(hostCfgNow), readHostSyncEnabled(hostCfgNow), lang);
        if (!skillWorkshopSync?.enabled) return { text: `${modeLine}\n${t("plur1bus.skills_host_off", { lang, tone })}` };
        const agentId = commandCtx.agentId || "default";
        const instance = await skillWorkshopSync.load();
        if (!instance) return { text: t("plur1bus.skills_host_unavailable", { lang, tone, vars: { reason: "sync_unavailable" } }) };
        const round = await instance.refresh(agentId, { timeoutMs: 4000, reason: "telegram" });
        return { text: `${modeLine}\n${renderSkillHostStatus(instance.read(agentId), { lang, tone, lastError: round?.error || "" })}` };
      }
      if (subKey === "list") {
        return { text: listActiveSkills(workspaceDir, { lang, tone, archivedNames: await sidecarArchivedNames() }) };
      }
      if (subKey === "show") {
        if (!id) return { text: t("plur1bus.skills_show_usage", { lang, tone }) };
        return { text: showProposal(ledgerDirFor(id), id, { lang, tone }).text };
      }
      if (subKey === "approve") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: t("plur1bus.skills_approve_usage", { lang, tone }) };
        const result = await activateSkillProposal(ledgerDirFor(id), id, {
          lang,
          tone,
          agentId: commandCtx.agentId || "default",
          logger: host.logger,
          skillWorkshop: openClawSkillWorkshop,
          hostSyncEnabled: skillWorkshopSync?.enabled === true,
          memoryCtx,
          loadEvidenceRecord: async (memoryId) => {
            try {
              return await pool.withDb(commandCtx.agentId || "default", (db) => db.getById(memoryId));
            } catch (error) {
              // null is indistinguishable from "no evidence exists",
              // so record that this was a failed read instead.
              host.logger.warn(`memory-lancedb-namespaced: evidence record unreadable for ${String(memoryId)}: ${describeError(error)}`);
              return null;
            }
          },
          applyEpistemicStatus: async (memoryId, nextStatus) => pool.withWriteDb(commandCtx.agentId || "default", (db) => applyEpistemicStatusToLanceDb(db, memoryId, nextStatus, {
            ctx: memoryCtx,
            actor: String(memoryCtx.userId || "human"),
            actorTier: "human",
            authorized: false,
            workspaceDir,
            reason: "skill-approve",
          })),
        });
        return { text: result.text };
      }
      if (subKey === "reject") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: t("plur1bus.skills_reject_usage", { lang, tone }) };
        const result = await rejectSkillProposalWithWorkshop(ledgerDirFor(id), id, {
          lang,
          tone,
          agentId: commandCtx.agentId || "default",
          logger: host.logger,
          skillWorkshop: openClawSkillWorkshop,
        });
        return { text: result.text };
      }
      return { text: t("plur1bus.skills_unknown", { lang, tone, vars: { sub: subKey } }) };
    }
    if (actionKey === "reminders" || actionKey === "reminder") {
      const { lang, tone } = resolveCommandLocale(commandCtx);
      const subKey = sub?.toLowerCase() || "list";
      const reminderAgent = memoryCtx.agentId;
      const reminderWorkspaceKeys = [...new Set(
        [commandCtx.workspaceKey, commandCtx.workspaceDir, memoryCtx.workspaceDir]
          .filter((key) => typeof key === "string" && key.trim()),
      )];
      if (reminderWorkspaceKeys.length === 0) reminderWorkspaceKeys.push("default");
      const visibility = reminderVisibility({
        hookCtx: { ...commandCtx, sessionKey: memoryCtx.sessionKey }, memoryCtx, agentContext,
        hasInbound: true, agentId: reminderAgent,
        owners: cfg?.recall?.contextWeighting?.owners,
        hostConfig: typeof host.config === "function" ? host.config() : null,
      });
      if (subKey === "cancel" || subKey === "delete") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: t("reminder.cancel_usage", { lang, tone }) };
        const unknown = { text: t("reminder.cancel_unknown", { lang, tone }) };
        if (!visibility || selectSafeUuids([id]).length === 0) return unknown;
        try {
          const visible = await pool.withAuthoritativeReadDb(reminderAgent, async (rdb) => {
            if (await rdb.init() === false) return false;
            const row = (await findReminderRows(rdb, [id])).get(id);
            return row?.memoryKind === "reminder" && row.storedBy === reminderAgent && reminderWorkspaceKeys.includes(row.workspaceKey)
              && isActiveReminder(row) && isReminderVisible(row, visibility);
          });
          if (!visible) return unknown;
          await pool.withDb(reminderAgent, async (rdb) => {
            await rdb.init();
            await cancelReminder(rdb, id);
          });
          appendDestructiveOpLog(memoryCtx.workspaceDir, {
            event: "reminder.cancelled", source: "command", agentId: reminderAgent, memoryId: id,
            timestamp: new Date().toISOString(),
          });
          return { text: t("reminder.cancel_success", { lang, tone, vars: { id } }) };
        } catch (error) {
          host.logger.warn(`plur1bus-reminder: cancel failed: ${describeError(error)}`);
          return { text: t("reminder.cancel_failed", { lang, tone, vars: { id, error: describeError(error) } }) };
        }
      }
      if (subKey === "help") return { text: t("reminder.help", { lang, tone }) };
      if (subKey === "list" || subKey === "show") {
        const includeDelivered = id?.toLowerCase() === "all";
        const view = includeDelivered ? "all" : "open";
        if (!visibility) return { text: t(`reminder.list_none_${view}`, { lang, tone }) };
        return pool.withAuthoritativeReadDb(reminderAgent, async (rdb) => {
          let active = [];
          try {
            if (await rdb.init() !== false) active = await listReminders(rdb, reminderAgent, reminderWorkspaceKeys, visibility, { includeDelivered });
          } catch (e) {
            host.logger.warn(`plur1bus-reminder: list failed: ${describeError(e)}`);
          }
          if (active.length === 0) return { text: t(`reminder.list_none_${view}`, { lang, tone }) };
          // remindAt kommt aus LanceDB als BigInt: `new Date(1n)` wirft
          // "Cannot convert a BigInt value to a number" — Bernhardines
          // /reminder list fiel am 09.09.2026 genau daran.
          const remindAtMs = (r) => Number(r.remindAt || 0);
          active.sort((a, b) => remindAtMs(a) - remindAtMs(b));
          const lines = [t(`reminder.list_header_${view}`, { lang, tone })];
          for (const r of active) {
            const when = remindAtMs(r) ? new Date(remindAtMs(r)).toISOString().replace("T", " ").slice(0, 16) : "?";
            lines.push(t("reminder.list_item", { lang, tone, vars: {
              when,
              text: String(r.text || "").slice(0, 80),
              status: r.reminderStatus === "pending_confirmation"
                ? t("reminder.awaiting_answer", { lang, tone }) : r.reminderStatus || "scheduled",
              id: r.id,
            } }));
          }
          lines.push(t("reminder.list_hint", { lang, tone }));
          return { text: lines.join("\n") };
        });
      }
      return { text: t("reminder.unknown", { lang, tone, vars: { sub: subKey } }) };
    }
    if (action === "status") {
      const statusReport = summarizeNeoStore(commandStore, neoRequester(commandCtx, {}));
      const statusCronsHint = getFeatureCronsSetupHint(baseDbPath);
      if (statusCronsHint) statusReport.featureCronsHint = statusCronsHint;
      {
        // 7.27.0 (S-5): one line, the effective Skill Workshop mode with its source in parentheses.
        const statusCfg = host.runtime?.config?.current?.() || host.config() || null;
        statusReport.skillWorkshop = skillDefaultStatusLine(resolveHostSkillWorkshopState(statusCfg), readHostSyncEnabled(statusCfg), resolveCommandLocale(commandCtx).lang);
      }
      return formatJsonCommandResult(statusReport);
    }
    if (action === "doctor") {
      const report = buildNeoDoctorReport({
        hooks: commandStore.readHooks(),
        config: { ...neoCfg, hooks: resolveNeoHooksConfig(commandCtx.config) },
      });
      report.runtimeScheduler = runtimeScheduler.status();
      const featureCronsHint = getFeatureCronsSetupHint(baseDbPath);
      if (featureCronsHint) report.featureCronsHint = featureCronsHint;
      return formatJsonCommandResult(report);
    }
    if (action === "neo" && sub === "workspaces" && tokens[2] === "migrate") {
      const dryRun = tokens.includes("--dry-run");
      if (!dryRun) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
      }
      const backupDir = commandOption(tokens, "--backup-dir", commandOption(tokens, "--backup", ""));
      return formatJsonCommandResult(migrateNeoWorkspaces(neoRoot, {
        dryRun,
        verbose: tokens.includes("--verbose"),
        backupDir,
        workspaceAliases: neoWorkspaceAliases,
      }));
    }
    if (action === "curation") {
      if (sub === "resolve") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const keepOrDrop = (tokens[3] || "").toLowerCase();
        const record = findNeoRecord(commandStore, id, neoRequester(commandCtx, {}));
        const result = resolveCurationRecord(commandStore, record, keepOrDrop, { authorized: true });
        if (result.ok) {
          runtimeScheduler?.invalidateRecallCache?.();
          appendDestructiveOpLog(commandCtx?.workspaceDir, {
            event: "curation.resolve",
            source: "plur1bus_curation",
            agentId: commandCtx.agentId || "command",
            recordId: id,
            action: keepOrDrop,
            timestamp: new Date().toISOString(),
          });
        }
        return formatJsonCommandResult(result);
      }
      if (sub === "drop-injected") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const requester = neoRequester(commandCtx, {});
        const preview = previewDropInjected(commandStore, requester);
        if (!preview.ok) return formatJsonCommandResult(preview);
        const confirmationIdentity = resolveConfirmationIdentity(memoryCtx);
        const confirm = createConfirmation({
          userId: confirmationIdentity.userId,
          chatId: confirmationIdentity.chatId,
          command: "drop-injected",
          targetId: randomUUID(),
        });
        confirm.payload = { hash: preview.hash, count: preview.count };
        rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
        return {
          text: [
            `Drop ${preview.count} injected behavior conflict(s).`,
            ...preview.examples.map((ex) => `- ${ex.id}: ${ex.statement}`),
            `Confirm: /plur1bus curation confirm ${confirm.nonce}`,
          ].join("\n"),
        };
      }
      if (sub === "apply-conflict") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const entry = findResolvableConflict(workspaceDir, id);
        if (!entry) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        const applyId = resolutionApplyId(entry);
        const confirmationIdentity = resolveConfirmationIdentity(memoryCtx);
        const confirm = createConfirmation({
          userId: confirmationIdentity.userId,
          chatId: confirmationIdentity.chatId,
          command: "conflict-apply",
          targetId: applyId,
        });
        rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
        return {
          text: `Confirm conflict apply for ${applyId}: /plur1bus curation confirm ${confirm.nonce}`,
        };
      }
      if (sub === "confirm") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const dropped = completePendingConfirmation({
          confirmationStore,
          confirmationIndex,
          expectedCommand: "drop-injected",
          memoryCtx,
          nonce: id,
        });
        if (!dropped.error) {
          const result = applyDropInjected(commandStore, {
            authorized: true,
            requester: neoRequester(commandCtx, {}),
            expectedHash: dropped.pending?.payload?.hash,
            expectedCount: dropped.pending?.payload?.count,
          });
          if (result.ok) {
            runtimeScheduler?.invalidateRecallCache?.();
            appendDestructiveOpLog(commandCtx?.workspaceDir, {
              event: "curation.drop_injected",
              source: "plur1bus_curation",
              agentId: commandCtx.agentId || "command",
              count: result.dropped,
              hash: dropped.pending?.payload?.hash,
              timestamp: new Date().toISOString(),
            });
          }
          return formatJsonCommandResult(result);
        }
        const { pending, error } = completePendingConfirmation({
          confirmationStore,
          confirmationIndex,
          expectedCommand: "conflict-apply",
          memoryCtx,
          nonce: id,
        });
        if (error) return formatJsonCommandResult({ ok: false, reason: error });
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const entry = findResolvableConflict(workspaceDir, pending.targetId);
        if (!entry) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        const applyId = resolutionApplyId(entry);
        const text = resolutionApplyText(entry);
        const result = await pool.withDb(memoryCtx.agentId, async (rawDb) => {
          await rawDb.init();
          const card = typeof rawDb.getById === "function" ? await rawDb.getById(applyId) : null;
          let vector = card?.vector;
          if (embeddings && typeof embeddings.embed === "function" && text && text !== card?.text) {
            vector = await embeddings.embed(text, { agentId: memoryCtx.agentId });
          }
          return applyConflictViaSafeUpdate(
            rawDb,
            { existingMemoryId: applyId, mergedText: text, reason: entry.reason },
            { confirm: true, vector, neoStore: commandStore, logger: host.logger, agentId: memoryCtx.agentId, requestContext: memoryCtx },
          );
        });
        if (result.ok) {
          appendDestructiveOpLog(workspaceDir, {
            event: "curation.conflict_apply",
            source: "plur1bus_curation",
            agentId: commandCtx.agentId || "command",
            recordId: applyId,
            timestamp: new Date().toISOString(),
          });
        }
        return formatJsonCommandResult(result);
      }
      const candidates = commandStore.readCandidates(500, neoRequester(commandCtx, {}));
      const behavior = commandStore.readBehaviorCards(200, neoRequester(commandCtx, {}));
      const records = [...candidates, ...behavior];
      const filtered = sub === "conflicts" ? records.filter(r => r.status === "conflict")
        : sub === "stale" ? records.filter(r => r.embeddingStatus === "stale")
        : sub === "promoted" ? records.filter(r => r.status === "promoted")
        : records.filter(r => r.status === "candidate" || r.status === "active").slice(-50);
      return formatJsonCommandResult(filtered);
    }
    if (action === "memory") {
      // Overlay audit subcommands do not require a neo record lookup.
      const subKey = sub.toLowerCase();
      if (["overlays", "overlay", "disable-overlay", "contradictions", "supersede-overlay", "doctor"].includes(subKey)) {
        if (subKey === "disable-overlay" || subKey === "supersede-overlay") {
          const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
          if (denied) return denied;
        }
        const extraArgs = ["supersede-overlay", "doctor"].includes(subKey) ? tokens.slice(3) : [];
        const doctorCfg = cfg?.continuityEngine?.doctor ?? { enabled: false };
        const auditAgentId = memoryCtx.agentId;
        const policy = buildContextPolicy({
          contextWeightingCfg: ctx.contextWeightingCfg, sensitivityStore: ctx.sensitivityStore,
          sessionKey: memoryCtx.sessionKey || commandCtx.sessionKey, memoryCtx, agentId: auditAgentId,
          owners: cfg?.recall?.contextWeighting?.owners, hostConfig: host.config?.(),
        });
        const readableIds = async (ids) => {
          const safeIds = selectSafeUuids(ids, ids.length);
          if (!safeIds.length) return new Set();
          // Batch-check targets and trigger cards before lineage, deduplication,
          // operator writes, or any contradiction prompt can consume an overlay.
          return withAccessReadDbs(pool, sharedMemoryPool, auditAgentId, memoryCtx, async sources => {
            const allowed = new Set();
            for (const { db } of sources) {
              const rows = await db.getByIds(safeIds);
              for (const [id, row] of rows) {
                if (row?.id !== id || !checkAccess(memoryCtx, row).allowed) continue;
                const entry = projectRecallEntry(row);
                if (!isRecallEntryLive(entry)) continue;
                if (policy && !contextAllows(entry, { ...policy, enqueueClassification: null })) continue;
                allowed.add(id);
              }
            }
            return allowed;
          }, { readOnly: true });
        };
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const result = await runOverlayAuditCommand({
          subCommand: subKey,
          id,
          extraArgs,
          workspaceDir: memoryCtx.workspaceDir,
          access: { memoryCtx, readableIds },
          callLlm,
          overlayAuditLlmCfg: xpFor(auditAgentId, "merging", mergingEnabled) ? withLlmCallContext(
            overlayAuditLlmCfg,
            auditAgentId,
            "overlay-audit-contradiction",
            { runtimeLlm: sessionRuntime },
          ) : null,
          doctorCfg,
        });
        if ((subKey === "disable-overlay" || subKey === "supersede-overlay") && result.ok) {
          appendDestructiveOpLog(memoryCtx.workspaceDir, {
            event: subKey === "disable-overlay" ? "overlay.disabled" : "overlay.superseded",
            source: "plur1bus_memory",
            agentId: auditAgentId,
            overlayId: id,
            timestamp: new Date().toISOString(),
          });
        }
        return result;
      }

      if (!id && ["origin", "explain", "promote", "demote", "prune", "tombstone"].includes(sub)) {
        if (sub === "demote") {
          return { text: "Usage: /plur1bus memory demote <id> — withholds the newest neo revision from recall. Reversible with /plur1bus memory promote <id>." };
        }
        return { text: `Usage: /plur1bus memory ${sub} <id>` };
      }
      if (["promote", "demote", "prune", "tombstone"].includes(sub)) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
      }
      const record = findNeoRecord(commandStore, id, neoRequester(commandCtx, {}));
      if (!record) return { text: `No PLUR1BUS neo record found for ${id}` };
      if (sub === "origin" || sub === "explain") return formatJsonCommandResult(record);
      if (["promote", "demote", "prune", "tombstone"].includes(sub)) {
        const next = sub === "tombstone" ? "tombstoned" : `${sub}d`;
        const updated = transitionRecordStatus(record, next);
        commandStore.appendCandidates([updated]);
        runtimeScheduler?.invalidateRecallCache?.();
        commandStore.appendEmbeddingQueue([updated]);
        return formatJsonCommandResult(updated);
      }
    }
    if (action === "recall" && sub === "why") {
      const record = findNeoRecord(commandStore, id, neoRequester(commandCtx, {}));
      if (!record) return { text: `No PLUR1BUS neo record found for ${id}` };
      return formatJsonCommandResult({ id, category: record.category, status: record.status, origin: record.origin, salience: record.salience, confidence: record.confidence });
    }
    if (action === "origin" && sub === "trace") {
      const record = findNeoRecord(commandStore, id, neoRequester(commandCtx, {}));
      if (!record) return { text: `No PLUR1BUS neo record found for ${id}` };
      return formatJsonCommandResult({ id, sourceTurnIds: record.sourceTurnIds || record.origin?.sourceTurnIds || [], sourceMemoryIds: record.origin?.sourceMemoryIds || [], sourceToolCallIds: record.origin?.sourceToolCallIds || [], origin: record.origin });
    }
    if (action === "behavior") {
      if (["promote", "demote", "prune"].includes(sub)) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
      }
      const cards = commandStore.readBehaviorCards(500, neoRequester(commandCtx, {}));
      if (sub === "show") return formatJsonCommandResult(cards.filter(c => c.status === "active" || c.status === "promoted"));
      if (sub === "candidates") return formatJsonCommandResult(cards.filter(c => c.status === "candidate"));
      const card = cards.find(c => c.id === id);
      if (sub === "explain") return card ? formatJsonCommandResult(card) : { text: `No BehaviorCard found for ${id}` };
      if (["promote", "demote", "prune"].includes(sub)) {
        if (!card) return { text: `No BehaviorCard found for ${id}` };
        const updated = transitionRecordStatus(card, `${sub}d`);
        commandStore.appendBehaviorCards([updated]);
        runtimeScheduler?.invalidateRecallCache?.();
        commandStore.appendEmbeddingQueue([updated]);
        return formatJsonCommandResult(updated);
      }
    }
    if (action === "embeddings") {
      return formatJsonCommandResult({ queuePath: commandStore.paths.embeddings, status: "queued", note: "Embedding drain is handled by plugin service/OpenClaw-agent-cron in neo-arch." });
    }
    if (action === "dreaming") {
      const remDream = await import("../../lib/dreaming/rem-dream.js");
      const weekWindow = remDream.getWeekWindow();
      const runKey = remDream.buildRunKey(commandCtx.workspaceKey || "default", commandCtx.agentId || "default", weekWindow.weekOf);
      const runs = commandStore.readRunState();
      const lastRun = runs.completed?.[runKey];
      return formatJsonCommandResult({
        status: "active",
        heavyJobCarrier: "OpenClaw-managed agent cron",
        modes: ["light", "rem", "deep"],
        rem: {
          currentWeek: weekWindow.weekOf,
          lastRun: lastRun ? { weekOf: weekWindow.weekOf, completedAt: lastRun.completedAt, patternsFound: lastRun.patternsFound } : null,
          nextRun: lastRun ? "already completed this week" : "pending",
        },
      });
    }
    if (actionKey === "state") {
      return runStatusCommand(commandCtx, memoryCtx);
    }
    // Ueber /plur1bus steht "enable"/"disable" selbst in den Argumenten;
    // parseFeatureArg las bis 7.18.15 deshalb "disable" als Feature-Namen.
    if (actionKey === "enable") {
      return runFeatureToggle({ ...commandCtx, args: tokens.slice(1).join(" ") }, true, memoryCtx);
    }
    if (actionKey === "disable") {
      return runFeatureToggle({ ...commandCtx, args: tokens.slice(1).join(" ") }, false, memoryCtx);
    }
    if (actionKey === "memory") {
      return runMemoryCommand(commandCtx, memoryCtx);
    }
    if (actionKey === "forget") {
      // The caller's AgentContext travels with the memory context, so the
      // engine's destructive-origin guard sees who really asked (E1-R12 M2).
      return runForgetCommand(commandCtx, memoryCtx, agentContext);
    }
    if (actionKey === "correct") {
      // The caller's AgentContext travels with the memory context, so the
      // engine's destructive-origin guard sees who really asked (E1-R12 M2).
      return runCorrectCommand(commandCtx, memoryCtx, agentContext);
    }
    if (actionKey === "critical") {
      return runCriticalCommand(commandCtx, memoryCtx);
    }
    return plur1busHelp("quick", resolveCommandLocale(commandCtx));
  };
}
