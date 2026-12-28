/**
 * engine/commands/plur1bus-command.js
 *
 * The /plur1bus chat command (was index.js:7271-9055), including the 17
 * internal job runners that PR-07 turns into JobRegistry.run(). Host-neutral:
 * every dependency arrives in the context object, and the OpenClaw
 * registration stays in index.js.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { resolveCurationRecord } from "../../lib/curation-resolve.js";
import { applyDropInjected, previewDropInjected } from "../../lib/drop-injected-conflicts.js";
import { DEFAULT_TEMPERAMENTS, configuredTemperament } from "../../lib/emotional-state.js";
import { codeBlock, inlineText, replyError, resolveLocale, t } from "../../lib/i18n.js";
import { parseWholeNumber } from "../../lib/input-limits.js";
import { createHash } from "node:crypto";
import { applyConflictViaSafeUpdate, findResolvableConflict, resolutionApplyId, resolutionApplyText } from "../../lib/jobs/apply-conflict-resolution.js";
import { getPendingProposals, readProposalLedgers } from "../../lib/jobs/skill-miner/proposal-writer.js";
import { formatStoredJson, workspaceUnavailableReply } from "./command-helpers.js";
import { createInternalJobBodies } from "../jobs/internal-job-bodies.js";
import { updateSourceRevision } from "../../lib/safe-update.js";
import { quoteReviewText } from "../tools/model-review.js";
import { splitTextPages } from "../../lib/text-utils.js";
import { isPrivateReviewer, reviewBinding, runMergeReview } from "./merge-review.js";
import { INTERNAL_JOB_NAMES } from "../jobs/job-specs.js";
import { withLlmCallContext } from "../../lib/llm-result-cache.js";
import { isLlmRouteAvailable } from "../../lib/llm-router.js";
import { buildNeoDoctorReport, latestById, migrateNeoWorkspaces, transitionRecordStatus } from "../../lib/neo-arch.js";
import { isObsidianCommandDestructive, resolveCommandVaultPath, reviewReply } from "../../lib/obsidian-control-room.js";
import { describeOwnedVaultConfirmation, isOwnedVaultConfirmed } from "../../lib/obsidian-vault-authority.js";
import { runOverlayAuditCommand } from "../../lib/overlay-commands.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { buildCommandContextPolicy, contextAllows, createCommandOriginGate, neoContextEntry } from "../../lib/recall-context.js";
import { withheldNote } from "../../lib/telegram-commands/memory-query.js";
import { isRecallEntryLive, projectRecallEntry } from "../../lib/recall-pipeline.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { removeClosedReminder } from "../../lib/reminder-pending.js";
import { cancelReminder, findReminderRows, reminderState, listReminders } from "../../lib/reminder-store.js";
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
import { appendDestructiveOpLog, mutationAudit, selectSafeUuids } from "../../lib/sql-safety.js";
import { withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { withConfigLock } from "../../lib/telegram-commands/feature-toggle.js";
import { decidedByOf, isHumanTurn, isOperatorCommand, isSkillWorkshopAction, mayUseSkillWorkshopAdmin, parseNeoMigrationCommand, requiresHumanTurn } from "../../lib/command-origin.js";
import { activateSkillProposal, buildSkillReviewPayload, findProposalWorkspace, listActiveSkills, rejectSkillProposalWithWorkshop, renderSkillHostStatus, showProposal } from "../../lib/telegram-commands/skill-commands.js";
import { applyTemperamentToRawConfig, renderTemperamentOverview } from "../../lib/temperament-command.js";
import { commandErrorText, parseObsidianCommandSyntax } from "../../lib/obsidian-mutation-policy.js";
import { describeError } from "../../lib/log-redact.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";

const levelRank = (level) => EXPERIENCE_LEVELS.indexOf(level);

// Ein Schluessel fuer einen gehosteten Reranker (Cohere, Jina oder Voyage); nur Anwesenheit.
const hostedRerankerKey = (cfg) => ["cohere", "jina", "voyage"].some((provider) => rerankerKeyConfigured(cfg, process.env, provider));

// Review-Aktionen, die die Erlebnis-Stufe (7.26.0) je Agent freigibt.
function reviewFeature(tokens) {
  const { command } = parseObsidianCommandSyntax(tokens);
  if (command === "morning-review") return "morningReview";
  if (command === "evening-review" || command === "evening-deep-review") return "eveningReview";
}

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
    baseDbPath,
    callCommandLlm,
    callLlm,
    cfg,
    checkArgsLength,
    checkAuth,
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
        host.logger.debug(`plur1bus job ${jobName}[${agentId}]: workspaceDir unresolved: ${describeError(error)}`);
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

  const runCommand = async (commandCtx, prefixTokens, opts) => {
    const agentContext = opts.agentContext ?? { origin: "user", background: false };
    const deniedLen = checkArgsLength(commandCtx);
    if (deniedLen) return deniedLen;
    const tokens = [...prefixTokens, ...parsePlur1busArgs(commandCtx)];
    const say = (key, vars) => ({ text: t(key, { ...resolveDenialLocale(commandCtx), vars }) });
    const usage = (command) => say("command.usage", { command });
    const originArgs = (memoryCtx) => ({
      memoryCtx, operator: isOperatorCommand(commandCtx),
      contextWeightingCfg: ctx.contextWeightingCfg, sensitivityStore: ctx.sensitivityStore,
      owners: cfg?.recall?.contextWeighting?.owners, hostConfig: host.config?.(),
    });
    const commandOriginGate = (memoryCtx) => createCommandOriginGate(originArgs(memoryCtx));
    const commandContextPolicy = (memoryCtx) => buildCommandContextPolicy(originArgs({ ...memoryCtx, sessionKey: memoryCtx.sessionKey || commandCtx.sessionKey }));
    /** Why the workspace of this command must not be used now, or null. */
    const workspaceRefusal = (memoryCtx) => {
      const decision = workspacePolicyGuard.decision(memoryCtx);
      return decision.allowed ? null : { code: decision.reason || "workspace_disabled" };
    };
    // Same language as every other reply of the Obsidian commands (lib/obsidian-control-room.js).
    const obsidianLocale = () => ({ lang: resolveLocale({ ctx: commandCtx, messages: commandCtx.messages, fallback: cfg.language || "de" }) });
    if (tokens.length === 0) return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    if (tokens[0]?.toLowerCase() === "help") return plur1busHelp(tokens[1]?.toLowerCase() === "advanced" ? "advanced" : "quick", resolveDenialLocale(commandCtx));
    const actionKey = (tokens[0] || "status").toLowerCase();
    const sub = tokens[1] || "";
    const id = tokens[2] || "";
    // For the shared /memory, /forget and /correct handlers. Cut from the raw text: joining the
    // tokens would flatten line breaks in a correction.
    const withoutActionWord = () => (prefixTokens.length > 0
      ? commandCtx
      : { ...commandCtx, args: String(commandCtx.args || "").replace(/^\s*\S+\s*/, "") });

    // 7.26.0 Erlebnis-Stufe: Morgen-/Abend-Review nur, wenn die Stufe des Agenten
    // sie enthaelt (ab "alive"). Cron-Laeufe bleiben still; ohne Stufe unveraendert.
    let reviewKind;
    if (actionKey === "obsidian" || obsidianActionNames.has(actionKey)) {
      try {
        reviewKind = reviewFeature(actionKey === "obsidian" ? tokens.slice(1) : tokens);
      } catch (error) {
        return { text: commandErrorText(error, obsidianLocale()) };
      }
    }
    const configured = obsidianBridgeCfg?.[reviewKind]?.enabled !== false;
    if (reviewKind && (!xpFor(commandCtx?.agentId || "default", reviewKind, configured) || !configured)) {
      const cronRun = commandCtx?.channel === "cron" || commandCtx?.origin === "cron";
      return reviewReply({ text: cronRun ? "NO_REPLY" : t(configured ? "plur1bus.experience.feature_off" : "review.configDisabled", obsidianLocale()) }, "review_disabled");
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
      return { text: t("plur1bus.security.origin_not_user", obsidianLocale()) };
    }

    if (actionKey === "workspace") {
      const memoryCtx = await resolveRegisteredMemoryContext(commandCtx, { requireWorkspace: true });
      const subKey = sub.toLowerCase() || "status";
      if (!["status", "enable", "disable"].includes(subKey)) {
        return usage("/plur1bus workspace status|enable|disable <expected-revision>");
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
      const expectedRevision = parseWholeNumber(id);
      if (Number.isNaN(expectedRevision)) return say("plur1bus.workspace_revision_required");
      const policy = await workspacePolicyGuard.set({
        memoryCtx,
        enabled: subKey === "enable",
        expectedRevision,
        actorId: decidedByOf(commandCtx, memoryCtx.userPrincipal || `user:${memoryCtx.userId}`),
      }).catch((error) => {
        if (error?.code !== "workspace_policy_revision_conflict") throw error;
        const { enabled, revision } = error.current;
        throw replyError(error.message, `plur1bus.workspace_revision_conflict_${enabled ? "on" : "off"}`, {
          expected: expectedRevision, current: revision, command: `/plur1bus workspace ${subKey} ${revision}`,
        });
      });
      return formatJsonCommandResult({ policy });
    }

    // Obsidian is an explicit B14 boundary. Its command-specific
    // authorization remains delegated unchanged to its own handler.
    if (actionKey === "obsidian" || obsidianActionNames.has(actionKey)) {
      const appMorning = actionKey === "obsidian" && sub === "morning-review" && opts.appMorning;
      const obsidianMemoryCtx = opts.morningAction ? opts.memoryCtx : appMorning || await resolveRegisteredMemoryContext(commandCtx);
      const refused = workspaceRefusal(obsidianMemoryCtx);
      if (refused) {
        const reply = workspaceUnavailableReply(refused, obsidianLocale());
        return reviewKind ? reviewReply(reply, refused.code) : reply;
      }
      const obsidianWorkspaceDir = obsidianMemoryCtx.workspaceDir || commandCtx.workspaceDir;
      // Deliberately omit obsidianMemoryCtx.workspaceId (`workspace:v1:<id>`)
      // so neoRequester derives the Neo workspaceKey fail-closed from
      // workspaceKeyFromDirStrict(obsidianWorkspaceDir). Lazily constructed so
      // command paths that do not touch Neo never require ctx.neoRequester.
      let cachedObsidianNeoRequester = null;
      const getObsidianNeoRequester = () => {
        if (!cachedObsidianNeoRequester) {
          cachedObsidianNeoRequester = neoRequester({
            agentId: obsidianMemoryCtx.agentId || commandCtx.agentId,
            workspaceKey: commandCtx.workspaceKey,
            workspaceId: commandCtx.workspaceId,
            workspaceDir: obsidianWorkspaceDir,
            ownerId: commandCtx.ownerId,
            userId: obsidianMemoryCtx.userId || commandCtx.userId,
          }, {});
        }
        return cachedObsidianNeoRequester;
      };
      let commandStore = null;
      const getObsidianCommandStore = () => {
        if (!commandStore) {
          commandStore = getNeoStore({
            workspaceDir: obsidianWorkspaceDir,
            workspaceKey: commandCtx.workspaceKey || obsidianMemoryCtx.workspaceKey,
            agentId: obsidianMemoryCtx.agentId || commandCtx.agentId || "command",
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
        workspaceDir: obsidianWorkspaceDir,
        commandCtx,
      });
      return registeredObsidianCommandHandler(obsidianTokens, {
        pushMorning: appMorning || commandCtx.skipMorningCard ? undefined : ctx.reviewButtons?.pushMorning,
        scheduledReview: commandCtx.scheduledReview === true,
        morningAction: opts.morningAction,
        logger: host.logger,
        config: obsidianBridgeCfg,
        configPath: openclawConfigPath,
        openclawConfig: commandCtx.openclawConfig || commandCtx.config || runtimeConfig,
        openclawHome,
        agentFolder: (id) => host.workspaceDir?.(id),
        neoRoot,
        commandCtx,
        workspaceDir: obsidianWorkspaceDir,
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
        originGate: commandOriginGate(obsidianMemoryCtx),
        findRemovedMemories: ctx.findRemovedMemories,
        findWithheldMemories: (agentId, ids) => ctx.findWithheldMemories({ agentId, workspaceId: obsidianMemoryCtx.workspaceIdentity }, ids),
        withSemanticScan: (use) => pool.withAuthoritativeReadDb(obsidianMemoryCtx.agentId, (semanticDb) => {
          const mayMirror = ctx.vaultFilter({ agentId: obsidianMemoryCtx.agentId, workspaceId: obsidianMemoryCtx.workspaceIdentity });
          return use(async function* scan(options) {
            if (await semanticDb.init() === false) return;
            for await (const batch of semanticDb.scanActiveBatches(options)) yield batch.filter(mayMirror);
          });
        }),
        loadRecords: async () => {
          const store = getObsidianCommandStore();
          const requester = getObsidianNeoRequester();
          const candidates = latestById(store.readCandidates(10_000, requester)).slice(-500);
          const behaviorCards = latestById(store.readBehaviorCards(10_000, requester)).slice(-200);
          return [
            ...candidates.map((record) => ({ ...record, type: "memory_candidate", id: record.id, summary: record.statement || record.summary || record.text || "", sourceRefs: record.sourceRefs || [], memoryIds: record.memoryIds || [] })),
            ...behaviorCards.map((record) => ({ ...record, type: "source", id: record.id, summary: record.statement || record.summary || "", sourceRefs: record.sourceRefs || [], memoryIds: record.memoryIds || [] })),
          ];
        },
        findRecord: (recordId) => findNeoRecord(
          getObsidianCommandStore(),
          recordId,
          getObsidianNeoRequester(),
        ),
        inspectReviewWrite: (item, policy, keepBoth) => ctx.recoverReviewWrite(item, obsidianMemoryCtx, policy, commandCtx.workspaceKey, keepBoth),
        memoryStore: async ({ payload, reviewWrite }) => {
          const result = await storeMemoryFromToolParams({
            memoryCtx: obsidianMemoryCtx,
            privateReview: true,
            workspaceKey: commandCtx.workspaceKey,
            reviewWrite,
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
      const refused = mediaAdmin ? workspaceRefusal(mediaCtx) : null;
      if (refused) return workspaceUnavailableReply(refused, resolveDenialLocale(commandCtx));
      const { runMediaCommand } = await import("./media-command.js");
      return runMediaCommand({
        sub: mediaSub, tokens, locale: resolveDenialLocale(commandCtx), worker: getMediaWorker?.() ?? null, agentId: mediaCtx.agentId, workspaceDir: mediaCtx.workspaceDir, formatJsonCommandResult,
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
    const neoMigration = parseNeoMigrationCommand(tokens);
    if (actionKey === "neo" && !neoMigration) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    if ((actionKey === "recall" && subKey !== "why") || (actionKey === "origin" && subKey !== "trace")) {
      return plur1busHelp("quick", resolveDenialLocale(commandCtx));
    }
    if (actionKey === "critical" && !["", "list", "accept", "reject", "edit", "show"].includes(subKey)) {
      return { text: t("critical.usage", resolveDenialLocale(commandCtx)) };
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
    const cronInternal = actionKey === "internal" && agentContext.origin === "cron";
    const memoryCtx = opts.memoryCtx ?? (cronInternal
      ? await resolveCronMemoryContext(commandCtx)
      : await resolveRegisteredMemoryContext(commandCtx));
    const workspacePolicyDecision = workspacePolicyGuard.decision(memoryCtx);
    // The status commands say what is switched off, so they stay reachable then.
    const workspaceDisabled = !workspacePolicyDecision.allowed && workspacePolicyDecision.reason !== "migration_switching";
    if (!workspacePolicyDecision.allowed && !(workspaceDisabled && ["status", "doctor", "state"].includes(actionKey))) {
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
      // /state reads no memory and names the switch itself.
      if (actionKey === "state") return runStatusCommand(commandCtx, memoryCtx);
      return formatJsonCommandResult({
        ok: false,
        reason: rejectionReason,
        retryable: workspacePolicyDecision.retryable === true,
        policy: workspacePolicyDecision.policy,
      });
    }
    if (actionKey === "migrate-legacy-shared") {
      const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
      if (denied) return denied;
      const options = parseLegacyMigrationArgs(tokens.slice(1));
      return formatJsonCommandResult(await migrateLegacySharedRows({
        privatePool: pool,
        sharedPool: sharedMemoryPool,
        embeddings,
        agentId: memoryCtx.agentId,
        workspaceAliases: memoryCtx.workspaceAliases,
        apply: options.apply,
        reportDir: memoryCtx.workspaceDir,
        reportName: options.reportName,
        continuationToken: options.continuationToken,
        signal: commandCtx.abortSignal || legacyMigrationShutdown.signal,
        logger: host.logger,
      }));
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
    // A scheduled command or engine replay lacks host-resolved conversation proof.
    const unverifiedReviewOrigin = () => opts.memoryCtx || commandCtx.channel === "cron"
      || commandCtx.background || Array.isArray(commandCtx.gatewayClientScopes)
      || commandCtx.isAuthorizedSender !== true || (commandCtx.origin && commandCtx.origin !== "user")
      || commandCtx.message?.from?.is_bot === true || ["assistant", "tool"].includes(commandCtx.message?.role)
      || ["system", "cron", "subagent", "heartbeat", "background", "assistant", "model", "tool"].includes(commandCtx.source)
      || (commandCtx.inputProvenance && commandCtx.inputProvenance.kind !== "external_user");
    if (actionKey === "review-op" || (actionKey === "curation" && subKey === "merges")) {
      if (unverifiedReviewOrigin()) {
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
    let cachedCommandNeoRequester = null;
    const getCommandNeoRequester = () => {
      if (!cachedCommandNeoRequester) {
        cachedCommandNeoRequester = neoRequester({
          agentId: memoryCtx?.agentId || commandCtx.agentId,
          workspaceKey: commandCtx.workspaceKey,
          workspaceId: commandCtx.workspaceId,
          workspaceDir: memoryCtx?.workspaceDir || commandCtx.workspaceDir,
          ownerId: commandCtx.ownerId,
          userId: memoryCtx?.userId || commandCtx.userId,
        }, {});
      }
      return cachedCommandNeoRequester;
    };
    // Neo records carry memory texts: the origin rules of /memory hold for them too.
    // `reduced` stands in for a single record that may not be shown.
    const showNeoRecords = (found, reduced = null) => {
      const originGate = commandOriginGate(memoryCtx);
      if (!originGate) return formatStoredJson(found);
      const records = [found].flat();
      const shown = records.filter((record) => originGate.admits(neoContextEntry(record)));
      const note = withheldNote(originGate.withheld(), resolveCommandLocale(commandCtx));
      if (!note) return formatStoredJson(found);
      const rest = Array.isArray(found) ? shown : reduced;
      return rest === null || rest.length === 0 ? { text: note } : { text: `${formatStoredJson(rest).text}\n\n${note}` };
    };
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
      if (internalRun.outcome === "failed") throw internalRun.error ?? new Error(`${subKey} failed: ${internalRun.reason}`);
      return internalRun.output;
    }
    if (actionKey === "start") {
      const openclawHome = host.stateDir;
      const { lang: startLang } = resolveCommandLocale(commandCtx);
      const de = startLang === "de";
      const statusText = renderPlur1busStartStatus(cfg, {
        lang: startLang,
        vaultPath: cfg.obsidianBridge?.vaultPath || null,
        workspaceRoot: cfg.obsidianBridge?.workspaceRoot || null,
        reviewRoot: cfg.obsidianBridge?.reviewRoot || "plur1bus",
      });
      const notice = consumePlur1busStartNotice(openclawHome);
      const lines = [];
      if (notice) lines.push(notice, "");
      lines.push(statusText);
      const startAgentId = commandCtx?.agentId || "default";
      const startTemperament = configuredTemperament(cfg.emotion?.temperaments, startAgentId);
      const startTemperamentLabel = startTemperament?.preset || (startTemperament ? "custom" : (Object.hasOwn(DEFAULT_TEMPERAMENTS, startAgentId) ? (de ? "Standardprofil" : "default profile") : "ausgewogen"));
      lines.push("", `🎭 Temperament (${startAgentId}): ${startTemperamentLabel} — ${de ? "ändern mit" : "change with"} /plur1bus temperament <preset>`);
      // 7.26.0: Erlebnis-Stufe. Nur lesen und fragen; start schreibt nie.
      if (experienceGate) {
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
            lines.push(de
              ? "Wählen: /plur1bus setup aware | accurate | active | alive (gilt sofort)."
              : "Choose: /plur1bus setup aware | accurate | active | alive (takes effect at once).");
          }
        }
      }
      lines.push("", de
        ? "Profile zur Einrichtung: /plur1bus setup safe oder /plur1bus setup recommended"
        : "Setup choices: /plur1bus setup safe or /plur1bus setup recommended");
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
          if (!rawTemperamentCfg || typeof rawTemperamentCfg !== "object" || Array.isArray(rawTemperamentCfg)) {
            throw new Error("expected JSON object");
          }
        } catch (err) {
          host.logger.warn(`plur1bus temperament: openclaw.json not readable: ${describeError(err)}`);
          return { error: t("config.unreadable", { lang, tone, vars: { error: describeError(err) } }) };
        }
        const applied = applyTemperamentToRawConfig(rawTemperamentCfg, PLUGIN_KEY, temperamentAgentId, presetName);
        if (applied.error) return { error: applied.error };
        try {
          writeFileAtomicSync(openclawConfigPath, JSON.stringify(applied.merged, null, 2), { mode: 0o600 });
        } catch (err) {
          host.logger.warn(`plur1bus temperament: saving config failed: ${describeError(err)}`);
          return { error: t("config.save_failed", { lang, tone, vars: { error: describeError(err) } }) };
        }
        return { ok: true };
      }, { lang, tone, logger: host.logger });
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
      const personaDir = memoryCtx.workspaceDir || commandCtx.workspaceDir;
      if (!personaDir) {
        return { text: de ? "❌ Kein Workspace verfügbar." : "❌ No workspace available." };
      }
      if (!personaSub) {
        if (!hasPersonaVoice(personaDir)) {
          return { text: de
            ? "🎤 Noch kein Persona-Profil — `/plur1bus persona regenerate`."
            : "🎤 No persona profile yet — `/plur1bus persona regenerate`." };
        }
        const parsed = readPersonaFile(personaDir);
        return { text: de
          ? `🎤 Persona-Voice (${personaAgentId}):\n${parsed?.managedBlock || "(leer)"}`
          : `🎤 Persona voice (${personaAgentId}):\n${parsed?.managedBlock || "(empty)"}` };
      }
      if (personaSub === "regenerate") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (hasPersonaVoice(personaDir)) {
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
        const ok = writePersonaVoice(personaDir, seed);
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
        const result = acceptPersonaProposal(personaDir, { maxBullets: personaMaxBullets });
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
        const args = ["scripts/setup-feature-crons.mjs", "--json"];
        const seen = new Set();
        for (let i = 2; i < tokens.length; i++) {
          const flag = tokens[i];
          const value = tokens[i + 1];
          if ((flag === "--agent" || flag === "--account") && (!value?.trim() || value.startsWith("--"))) {
            return { text: lang === "de"
              ? "Bitte gib für jede Option einen Wert an. Die Cron-Aufträge bleiben unverändert."
              : "Provide a value for each option. Cron jobs are unchanged." };
          }
          if (!["--agent", "--account", "--dry-run"].includes(flag) || seen.has(flag)) {
            return { text: lang === "de"
              ? "Unbekannte oder doppelte Option. Die Cron-Aufträge bleiben unverändert."
              : "Unknown or repeated option. Cron jobs are unchanged." };
          }
          seen.add(flag);
          args.push(flag);
          if (flag === "--dry-run") continue;
          i++;
          args.push(value);
        }
        // The script calls back into this gateway. Keep its event loop available.
        // A new installation adds some forty jobs, at three to four seconds each.
        const { execFile } = await import("node:child_process");
        const { promisify } = await import("node:util");
        let summary;
        try {
          const { stdout } = await promisify(execFile)(process.execPath, args, {
            cwd: __pluginDir, encoding: "utf8", timeout: 600_000, maxBuffer: 4 * 1024 * 1024,
          });
          summary = JSON.parse(stdout);
        } catch {
          return { text: lang === "de"
            ? "❌ Feature-Cron-Setup fehlgeschlagen. Bereits erstellte Crons bleiben erhalten. Ein erneuter Lauf holt den Rest nach."
            : "❌ Feature-cron setup failed. Existing crons are kept. Run setup again to complete the remaining jobs." };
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
          if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) {
            throw new Error("expected JSON object");
          }
        } catch (err) {
          host.logger.warn(`plur1bus setup: openclaw.json not readable: ${describeError(err)}`);
          return { error: t("config.unreadable", { lang, tone, vars: { error: describeError(err) } }) };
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
          writeFileAtomicSync(openclawConfigPath, JSON.stringify(merged, null, 2), { mode: 0o600 });
        } catch (err) {
          host.logger.warn(`plur1bus setup: saving config failed: ${describeError(err)}`);
          return { error: t("config.save_failed", { lang, tone, vars: { error: describeError(err) } }) };
        }
        return {
          pending: pendingInner,
          mergedCfg: merged.plugins?.entries?.[pluginKey]?.config,
          diff,
          vaultResult,
          existingPluginCfg,
        };
      }, { lang, tone, logger: host.logger });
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
        lines.push(t("plur1bus.setup_update_mode", { lang, tone }));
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
          lines.push(`• ${key}: ${t("plur1bus.setup_disabled", { lang, tone })}`);
        } else if (pendingSet.has(key)) {
          lines.push(`• ${key}: ${t("plur1bus.setup_needs_confirmation", { lang, tone })}`);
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
          lines.push(`• ${p.feature}: ${t(`plur1bus.setup_reason_${p.reason}`, { lang, tone })}`);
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
      const { lang, tone } = resolveCommandLocale(commandCtx, memoryCtx);
      const subKey = sub?.toLowerCase() || "";
      // 7.12.48: Ledger je ACL-Partition; der Agenten-Workspace bleibt
      // als letzter Suchort fuer Altbestaende. `list` and `review` read all of
      // them; `workspaceDir` is only the fallback for unknown ids and audit.
      const skillLedgerDirs = [...new Set([
        ...skillLedgerDirsFor(memoryCtx),
        ...[memoryCtx.workspaceDir || commandCtx.workspaceDir].filter(Boolean),
      ])];
      const workspaceDir = skillLedgerDirs.find((dir) => {
        try { return getPendingProposals(dir).length > 0; } catch { return false; }
      }) || skillLedgerDirs[0];
      if (!workspaceDir) {
        return { text: t("plur1bus.no_workspace", { lang, tone }) };
      }
      // Agents sharing a workspace share its ledger; each one sees and decides only its own proposals.
      const agentId = memoryCtx.agentId || commandCtx.agentId || "default";
      const ledgerDirFor = (proposalId) => findProposalWorkspace(skillLedgerDirs, proposalId, { agentId }) || workspaceDir;
      const proposalFor = (proposalId) => readProposalLedgers(skillLedgerDirs, { agentId, logger: host.logger })
        .find((entry) => entry.id === proposalId);
      const approvalDeps = (reason) => ({
        ...skillActivationDeps(agentId, {
          actor: decidedByOf(commandCtx, String(memoryCtx.userId || "human")), actorTier: "human", reason, memoryCtx, lang, tone,
        }),
        hostSyncEnabled: skillWorkshopSync?.enabled === true,
      });
      if (!subKey || subKey === "help") {
        return { text: t("plur1bus.skills_help", { lang, tone }) };
      }
      const restoreText = (key, vars = {}) => t(key, { lang, tone, vars });
      // Names the sync sidecar lists as archived. Reads a file only (the module loads on first use after a restart); null without the sync option.
      const sidecarArchivedNames = async () => {
        if (!skillWorkshopSync?.enabled) return null;
        await skillWorkshopSync.load();
        const hostSkills = skillWorkshopSync.read(agentId)?.skills;
        return hostSkills
          ? new Set(Object.entries(hostSkills).filter(([, entry]) => entry?.state === "archived").map(([name]) => name))
          : null;
      };
      // 7.27.0 (option): restore the archived target of an update and approve it. Used by the confirmation only.
      const runSkillRestore = async (proposalId) => {
        const ledgerDir = ledgerDirFor(proposalId);
        const proposal = proposalFor(proposalId);
        if (!proposal) return restoreText("skill.approve_not_found", { id: proposalId });
        const name = proposal.skillName || "?";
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
            activate: (dir, id) => activateSkillProposal(dir, id, approvalDeps("skill-restore-approve")),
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
        const proposal = proposalFor(id);
        if (!proposal) return { text: restoreText("skill.approve_not_found", { id }) };
        if (proposal.status !== "pending_review") return { text: restoreText("skill.approve_not_pending", { id }) };
        if (!proposal.openClawWorkshop?.proposalId || (proposal.openClawWorkshop.operation !== "update" && !proposal.updateOf)) {
          return { text: restoreText("skill.restore_not_applicable", { id }) };
        }
        let archived = false;
        try {
          const state = await openClawSkillWorkshop?.workshopState?.({ agentId, timeoutMs: 4000 });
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
        const payload = buildSkillReviewPayload(skillLedgerDirs, {
          lang,
          tone,
          userId: identity.userId,
          chatId: identity.chatId,
          agentId,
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
                actor: decidedByOf(commandCtx, `${commandCtx?.channel || "chat"}:${memoryCtx.userId || commandCtx?.senderId || "unknown"}`),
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
              agentId,
              logger: host.logger,
              skillWorkshop: openClawSkillWorkshop,
            },
          );
          return { text: rejected.text };
        }
        const result = await activateSkillProposal(ledgerDirFor(completed.pending.targetId), completed.pending.targetId, approvalDeps("skill-approve"));
        return { text: result.text };
      }
      if (subKey === "host") {
        // Read only. Without the option there is no host call at all; with it, one throttled round (4 s).
        // 7.27.0 (S-5): the same one-line mode (source in parentheses) with and without the sync.
        const hostCfgNow = host.runtime?.config?.current?.() || host.config() || null;
        const modeLine = skillDefaultStatusLine(resolveHostSkillWorkshopState(hostCfgNow), readHostSyncEnabled(hostCfgNow), lang);
        if (!skillWorkshopSync?.enabled) return { text: `${modeLine}\n${t("plur1bus.skills_host_off", { lang, tone })}` };
        const instance = await skillWorkshopSync.load();
        if (!instance) return { text: t("plur1bus.skills_host_unavailable", { lang, tone, vars: { reason: "sync_unavailable" } }) };
        const round = await instance.refresh(agentId, { timeoutMs: 4000, reason: "telegram" });
        return { text: `${modeLine}\n${renderSkillHostStatus(instance.read(agentId), { lang, tone, lastError: round?.error || "" })}` };
      }
      if (subKey === "list") {
        return { text: listActiveSkills(skillLedgerDirs, { lang, tone, agentId, archivedNames: await sidecarArchivedNames() }) };
      }
      if (subKey === "show") {
        if (!id) return { text: t("plur1bus.skills_show_usage", { lang, tone }) };
        return { text: showProposal(ledgerDirFor(id), id, { lang, tone, agentId }).text };
      }
      if (subKey === "approve") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: t("plur1bus.skills_approve_usage", { lang, tone }) };
        const result = await activateSkillProposal(ledgerDirFor(id), id, approvalDeps("skill-approve"));
        return { text: result.text };
      }
      if (subKey === "reject") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return { text: t("plur1bus.skills_reject_usage", { lang, tone }) };
        const result = await rejectSkillProposalWithWorkshop(ledgerDirFor(id), id, {
          lang,
          tone,
          agentId,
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
        const audit = mutationAudit(baseDbPath, memoryCtx.workspaceDir, memoryCtx, "plur1bus_reminder", ["cancel", id]);
        const auditMissing = { text: t("reminder.cancel_failed", { lang, tone, vars: { id, error: "audit_missing" } }) };
        const cancelledReply = inFlight => ({ text: t(inFlight ? "reminder.cancel_inflight" : "reminder.cancel_success", { lang, tone, vars: { id } }) });
        const retry = audit.resume();
        if (retry) return retry.ok ? cancelledReply(retry.event.inFlight === 1) : auditMissing;
        let occurrence;
        const finishCancellation = async () => {
          try {
            await removeClosedReminder(memoryCtx.workspaceDir || commandCtx.workspaceDir, occurrence?.workspaceKey, reminderAgent, occurrence);
          } catch {
            host.logger.warn(`plur1bus-reminder: queue cleanup failed id=${id}`);
          }
          const inFlight = occurrence.inFlight;
          if (!audit.finish({
            event: "reminder.cancelled", source: "command", agentId: reminderAgent, memoryId: id, inFlight: Number(inFlight),
          })) return auditMissing;
          return cancelledReply(inFlight);
        };
        const withWrite = typeof pool.withWriteDb === "function" ? pool.withWriteDb.bind(pool) : pool.withDb.bind(pool);
        try {
          const cancelled = await withWrite(reminderAgent, async (rdb) => {
            if (await rdb.init() === false) return false;
            const lockKey = typeof rdb.writeKey === "function" ? rdb.writeKey(id) : `${baseDbPath}:${id}`;
            return withMemoryWriteLock([lockKey], async () => {
              for (let attempt = 0; attempt < 2; attempt++) {
                const row = (await findReminderRows(rdb, [id])).get(id);
                if (row?.memoryKind !== "reminder" || row.storedBy !== reminderAgent || !reminderWorkspaceKeys.includes(row.workspaceKey)
                    || !isReminderVisible(row, visibility) || (occurrence && Number(row.remindAt) !== Number(occurrence.remindAt))) return false;
                const state = reminderState(row);
                if (!state.active) return false;
                occurrence = { ...row, inFlight: state.inFlight };
                if (await cancelReminder(rdb, id, { requireActive: true, observed: row })) return true;
              }
              return "conflict";
            });
          });
          if (cancelled === "conflict") return { text: t("reminder.cancel_failed", { lang, tone, vars: { id, error: "conflict" } }) };
          if (!cancelled) return unknown;
          return finishCancellation();
        } catch (error) {
          await waitForTimeoutSettlement(error);
          host.logger.warn(`plur1bus-reminder: cancel failed: ${describeError(error)}`);
          return { text: t("reminder.cancel_failed", { lang, tone, vars: { id, error: describeError(error) } }) };
        }
      }
      if (subKey === "help") return { text: t("reminder.help", { lang, tone }) };
      if (subKey === "list" || subKey === "show") {
        const includeDelivered = id?.toLowerCase() === "all";
        const view = includeDelivered ? "all" : "open";
        const pageSize = 10;
        const page = Number(tokens[includeDelivered ? 3 : 2] || 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > Number.MAX_SAFE_INTEGER / pageSize) {
          return { text: t("reminder.help", { lang, tone }) };
        }
        if (!visibility) return { text: t(`reminder.list_none_${view}`, { lang, tone }) };
        let active;
        try {
          active = await pool.withAuthoritativeReadDb(reminderAgent, async rdb =>
            await rdb.init() === false ? [] : listReminders(rdb, reminderAgent, reminderWorkspaceKeys, visibility, {
              includeDelivered, offset: (page - 1) * pageSize, limit: pageSize + 1,
            }));
        } catch (e) {
          await waitForTimeoutSettlement(e);
          host.logger.warn(`plur1bus-reminder: list failed: ${describeError(e)}`);
          return { text: t("reminder.list_failed", { lang, tone }) };
        }
        if (active.length === 0) return { text: t(`reminder.list_none_${view}`, { lang, tone }) };
        // remindAt kommt aus LanceDB als BigInt: `new Date(1n)` wirft
        // "Cannot convert a BigInt value to a number" — Bernhardines
        // /reminder list fiel am 09.09.2026 genau daran.
        const remindAtMs = (r) => Number(r.remindAt || 0);
        const localTime = new Intl.DateTimeFormat("sv-SE", {
          timeZone: cfg.timezone?.trim() || undefined, hourCycle: "h23",
          year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
        });
        const lines = [t(`reminder.list_header_${view}`, { lang, tone })];
        for (const r of active.slice(0, pageSize)) {
          const when = remindAtMs(r) ? localTime.format(remindAtMs(r)) : "?";
          lines.push(t("reminder.list_item", { lang, tone, vars: {
            when,
            text: inlineText(r.text, 80),
            status: r.reminderStatus === "pending_confirmation"
              ? t("reminder.awaiting_answer", { lang, tone }) : r.reminderStatus || "scheduled",
            id: r.id,
          } }));
        }
        if (active.length > pageSize) {
          const command = "/plur1bus reminders list " + (includeDelivered ? "all " : "") + (page + 1);
          lines.push(t("reminder.list_more", { lang, tone, vars: { command } }));
        }
        lines.push(t("reminder.list_hint", { lang, tone }));
        return { text: lines.join("\n") };
      }
      return { text: t("reminder.unknown", { lang, tone, vars: { sub: subKey } }) };
    }
    if (actionKey === "status") {
      const statusReport = summarizeNeoStore(commandStore, getCommandNeoRequester());
      const statusCronsHint = getFeatureCronsSetupHint(baseDbPath, resolveCommandLocale(commandCtx).lang);
      if (statusCronsHint) statusReport.featureCronsHint = statusCronsHint;
      {
        // 7.27.0 (S-5): one line, the effective Skill Workshop mode with its source in parentheses.
        const statusCfg = host.runtime?.config?.current?.() || host.config() || null;
        statusReport.skillWorkshop = skillDefaultStatusLine(resolveHostSkillWorkshopState(statusCfg), readHostSyncEnabled(statusCfg), resolveCommandLocale(commandCtx).lang);
      }
      if (workspaceDisabled) statusReport.workspacePolicy = "disabled";
      return formatJsonCommandResult(statusReport);
    }
    if (actionKey === "doctor") {
      const report = buildNeoDoctorReport({
        hooks: commandStore.readHooks(),
        config: { ...neoCfg, hooks: resolveNeoHooksConfig(commandCtx.config) },
      });
      report.runtimeScheduler = runtimeScheduler.status();
      const featureCronsHint = getFeatureCronsSetupHint(baseDbPath, resolveCommandLocale(commandCtx).lang);
      if (featureCronsHint) report.featureCronsHint = featureCronsHint;
      if (workspaceDisabled) report.workspacePolicy = "disabled";
      return formatJsonCommandResult(report);
    }
    if (neoMigration) {
      const { dryRun, verbose, backupDir, unknown } = neoMigration;
      if (!dryRun) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
      }
      // A misspelt --dry-run (a phone turns "--" into a dash) must not start the real run.
      if (unknown > 0) {
        return say("neo.migration_unknown_option");
      }
      return formatJsonCommandResult(migrateNeoWorkspaces(neoRoot, {
        dryRun,
        verbose,
        backupDir,
        workspaceAliases: neoWorkspaceAliases,
      }));
    }
    if (actionKey === "curation") {
      if (subKey === "resolve") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const keepOrDrop = (tokens[3] || "").toLowerCase();
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_curation", ["resolve", id, keepOrDrop]);
        const incomplete = { ok: false, committed: true, reason: "audit_missing" };
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
        const record = findNeoRecord(commandStore, id, getCommandNeoRequester());
        const result = resolveCurationRecord(commandStore, record, keepOrDrop, { authorized: true });
        if (result.ok) {
          runtimeScheduler?.invalidateRecallCache?.();
          if (!audit.finish({ event: "curation.resolve", recordId: id, action: keepOrDrop })) {
            return formatJsonCommandResult(incomplete);
          }
        }
        return formatJsonCommandResult(result);
      }
      if (subKey === "drop-injected") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_curation", ["drop-injected"]);
        const incomplete = { ok: false, committed: true, reason: "audit_missing" };
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
        const requester = getCommandNeoRequester();
        const originGate = commandOriginGate(memoryCtx);
        const preview = previewDropInjected(commandStore, requester,
          originGate ? { mayShow: (row) => originGate.admits(neoContextEntry(row)) } : {});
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
        const locale = resolveCommandLocale(commandCtx);
        const de = locale.lang === "de";
        const note = withheldNote(originGate?.withheld() ?? 0, locale);
        return {
          text: [
            de
              ? `${preview.count} eingeschleuste Verhaltenskonflikte verwerfen.`
              : `Drop ${preview.count} injected behavior conflict(s).`,
            ...(preview.examples.length ? [codeBlock(preview.examples.map((ex) => `- ${ex.id}: ${ex.statement}`).join("\n"))] : []),
            ...(note ? [note] : []),
            `${de ? "Bestätigen" : "Confirm"}: /plur1bus curation confirm ${confirm.nonce}`,
          ].join("\n"),
        };
      }
      const conflictPolicy = (subKey === "apply-conflict" || subKey === "confirm")
        ? commandContextPolicy(memoryCtx)
        : null;
      const isConflictCardAccessible = (card, requireLive = true) => {
        if (!card || !checkAccess(memoryCtx, card).allowed) return false;
        const entry = projectRecallEntry(card);
        if (requireLive && !isRecallEntryLive(entry)) return false;
        if (conflictPolicy && !contextAllows(entry, { ...conflictPolicy, enqueueClassification: null })) return false;
        return true;
      };
      const conflictFingerprint = entry => createHash("sha256").update(JSON.stringify([
        reviewBinding(ctx, memoryCtx), entry,
      ])).digest("hex");
      const sourceFingerprint = card => createHash("sha256").update(updateSourceRevision(card)).digest("hex");
      if (subKey === "apply-conflict") {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const entry = findResolvableConflict(workspaceDir, id);
        if (!entry) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        const applyId = resolutionApplyId(entry);
        if (selectSafeUuids([applyId]).length === 0) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        const withRead = typeof pool.withAuthoritativeReadDb === "function"
          ? pool.withAuthoritativeReadDb.bind(pool)
          : pool.withDb.bind(pool);
        const card = await withRead(memoryCtx.agentId, async (rawDb) => {
          if (await rawDb.init() === false) return null;
          return rawDb.getById?.(applyId);
        });
        if (!isConflictCardAccessible(card, false)) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        // A successful apply supersedes the original. Only its audit can be retried.
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_curation",
          ["conflict", applyId, resolutionApplyText(entry)]);
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok
          ? { ok: true, recovered: true }
          : { ok: false, committed: true, reason: "audit_missing" });
        if (!isRecallEntryLive(projectRecallEntry(card))) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        if (unverifiedReviewOrigin() || !isPrivateReviewer(memoryCtx) || tokens.length > 4
            || (entry.original?.newAgentId && entry.original.newAgentId !== memoryCtx.agentId)) {
          return formatJsonCommandResult({ ok: false, reason: "not_found" });
        }
        const text = resolutionApplyText(entry);
        if (entry.resolution !== "keep_a" && !text) {
          return formatJsonCommandResult({ ok: false, reason: "review_only" });
        }
        const hash = conflictFingerprint(entry);
        const source = sourceFingerprint(card);
        let page = 0;
        if (tokens.length === 4) {
          const { pending, error } = completePendingConfirmation({
            confirmationStore, confirmationIndex, expectedCommand: "conflict-more", memoryCtx, nonce: tokens[3],
          });
          if (error || pending.targetId !== applyId || pending.payload?.hash !== hash || pending.payload.source !== source) {
            return formatJsonCommandResult({ ok: false, reason: error || "review_only" });
          }
          page = pending.payload.page;
        }
        const de = resolveCommandLocale(commandCtx).lang === "de";
        const body = [
          de ? "Bisher" : "Current", quoteReviewText(card.text), "",
          de ? "Vorschlag" : "Proposal",
          text ? quoteReviewText(text) : (de ? "Die Karte bleibt unverändert." : "Keep the card unchanged."),
        ].join("\n");
        // Even a page made entirely of surrogate pairs must fit in a Discord message.
        const pages = splitTextPages(body, 850);
        if (!pages[page]) return formatJsonCommandResult({ ok: false, reason: "review_only" });
        const more = page + 1 < pages.length;
        const confirm = createConfirmation({
          ...resolveConfirmationIdentity(memoryCtx), command: more ? "conflict-more" : "conflict-apply", targetId: applyId,
        });
        confirm.payload = { hash, source, page: page + 1 };
        rememberPendingConfirmation(confirmationStore, confirmationIndex, confirm);
        const verb = more ? "apply-conflict " + applyId : "confirm";
        return { text: [
          applyId + " · " + (page + 1) + "/" + pages.length, codeBlock(pages[page]), "",
          "/plur1bus curation " + verb + " " + confirm.nonce,
        ].join("\n") };
      }
      if (subKey === "confirm") {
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
          const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
          const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_curation", ["drop-injected"]);
          const incomplete = { ok: false, committed: true, reason: "audit_missing" };
          const retry = audit.resume();
          if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
          const result = applyDropInjected(commandStore, {
            authorized: true,
            requester: getCommandNeoRequester(),
            expectedHash: dropped.pending?.payload?.hash,
            expectedCount: dropped.pending?.payload?.count,
          });
          if (result.ok) {
            runtimeScheduler?.invalidateRecallCache?.();
            if (!audit.finish({
              event: "curation.drop_injected",
              count: result.dropped,
              hash: dropped.pending?.payload?.hash,
            })) {
              return formatJsonCommandResult(incomplete);
            }
          }
          return formatJsonCommandResult(result);
        }
        if (unverifiedReviewOrigin() || !isPrivateReviewer(memoryCtx) || tokens.length !== 3) {
          return formatJsonCommandResult({ ok: false, reason: "not_found" });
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
        if (selectSafeUuids([applyId]).length === 0) return formatJsonCommandResult({ ok: false, reason: "not_found" });
        if (pending.targetId !== applyId || pending.payload?.hash !== conflictFingerprint(entry)) {
          return formatJsonCommandResult({ ok: false, reason: "review_only" });
        }
        const text = resolutionApplyText(entry);
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_curation", ["conflict", applyId, text]);
        const incomplete = { ok: false, committed: true, reason: "audit_missing" };
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
        const withWrite = typeof pool.withWriteDb === "function" ? pool.withWriteDb.bind(pool) : pool.withDb.bind(pool);
        const result = await withWrite(memoryCtx.agentId, async (rawDb) => {
          await rawDb.init();
          const card = typeof rawDb.getById === "function" ? await rawDb.getById(applyId) : null;
          if (!isConflictCardAccessible(card)) return { ok: false, reason: "not_found" };
          if (pending.payload.source !== sourceFingerprint(card)) return { ok: false, reason: "review_only" };
          if (entry.resolution === "keep_a") return { ok: true, unchanged: true };
          if (!text) return { ok: false, reason: "review_only" };
          let vector = card?.vector;
          if (embeddings && typeof embeddings.embed === "function" && text && text !== card?.text) {
            vector = await embeddings.embed(text, { agentId: memoryCtx.agentId });
          }
          return applyConflictViaSafeUpdate(
            rawDb,
            { existingMemoryId: applyId, mergedText: text, reason: entry.reason },
            {
              confirm: true,
              vector,
              neoStore: commandStore,
              logger: host.logger,
              agentId: memoryCtx.agentId,
              requestContext: memoryCtx,
              verifyRow: row => isConflictCardAccessible(row)
                && pending.payload.source === sourceFingerprint(row)
                && pending.payload.hash === conflictFingerprint(findResolvableConflict(workspaceDir, applyId)),
            },
          );
        });
        if (result.ok) runtimeScheduler?.invalidateRecallCache?.();
        if (result.ok && !audit.finish({ event: "curation.conflict_apply", recordId: applyId })) {
          return formatJsonCommandResult(incomplete);
        }
        return formatJsonCommandResult(result);
      }
      const requester = getCommandNeoRequester();
      const candidates = latestById(commandStore.readCandidates(500, requester));
      const behavior = latestById(commandStore.readBehaviorCards(200, requester));
      const records = [...candidates, ...behavior];
      const filtered = subKey === "conflicts" ? records.filter(r => r.status === "conflict")
        : subKey === "stale" ? records.filter(r => r.embeddingStatus === "stale")
        : subKey === "promoted" ? records.filter(r => r.status === "promoted")
        : records.filter(r => r.status === "candidate" || r.status === "active").slice(-50);
      return showNeoRecords(filtered);
    }
    if (actionKey === "memory") {
      // Overlay audit subcommands do not require a neo record lookup.
      if (["overlays", "overlay", "disable-overlay", "contradictions", "supersede-overlay", "doctor"].includes(subKey)) {
        if (subKey === "disable-overlay" || subKey === "supersede-overlay") {
          const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
          if (denied) return denied;
        }
        const extraArgs = ["supersede-overlay", "doctor"].includes(subKey) ? tokens.slice(3) : [];
        const doctorCfg = cfg?.continuityEngine?.doctor ?? { enabled: false };
        const auditAgentId = memoryCtx.agentId;
        const sessionKey = memoryCtx.sessionKey || commandCtx.sessionKey;
        const policy = commandContextPolicy(memoryCtx);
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
        const overlayAudit = (subKey === "disable-overlay" || subKey === "supersede-overlay") && id
          ? mutationAudit(baseDbPath, memoryCtx.workspaceDir, memoryCtx, "plur1bus_memory", [subKey, id, ...extraArgs])
          : null;
        if (overlayAudit) {
          const retry = overlayAudit.resume();
          if (retry) {
            return retry.ok
              ? { ok: true, recovered: true, ...say("overlay.audit_recovered", { sub: subKey, id: inlineText(id) }) }
              : { ok: false, committed: true, reason: "audit_missing", ...say("overlay.audit_missing") };
          }
        }
        const result = await runOverlayAuditCommand({
          subCommand: subKey,
          id,
          extraArgs,
          workspaceDir: memoryCtx.workspaceDir,
          access: { memoryCtx, readableIds, sessionKey, contextPolicy: policy },
          callLlm,
          overlayAuditLlmCfg: xpFor(auditAgentId, "merging", mergingEnabled) ? withLlmCallContext(
            overlayAuditLlmCfg,
            auditAgentId,
            "overlay-audit-contradiction",
            { runtimeLlm: sessionRuntime },
          ) : null,
          doctorCfg,
          locale: resolveDenialLocale(commandCtx),
        });
        if (overlayAudit && result.ok) {
          if (!overlayAudit.finish({
            event: subKey === "disable-overlay" ? "overlay.disabled" : "overlay.superseded",
            source: "plur1bus_memory",
            agentId: auditAgentId,
            overlayId: id,
          })) {
            return {
              ...result,
              ok: false,
              committed: true,
              reason: "audit_missing",
              ...say("overlay.audit_missing"),
            };
          }
        }
        return result;
      }

      if (!id && ["origin", "explain", "promote", "demote", "prune", "tombstone"].includes(subKey)) {
        if (subKey === "demote") {
          return say("neo.demote_usage");
        }
        return usage(`/plur1bus memory ${subKey} <id>`);
      }
      if (["promote", "demote", "prune", "tombstone"].includes(subKey)) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_memory", [subKey, id]);
        const incomplete = { ok: false, committed: true, reason: "audit_missing" };
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
        const requester = getCommandNeoRequester();
        const candidateList = typeof commandStore.readCandidates === "function"
          ? latestById(commandStore.readCandidates(10_000, requester))
          : null;
        const record = candidateList
          ? (candidateList.find((item) => item?.id === id) || null)
          : findNeoRecord(commandStore, id, requester);
        if (!record) {
          if (typeof commandStore.readBehaviorCards === "function") {
            const behaviorMatch = latestById(commandStore.readBehaviorCards(10_000, requester))
              .find((item) => item?.id === id);
            if (behaviorMatch) {
              const hint = subKey === "tombstone" ? "prune" : subKey;
              return say("neo.record_is_behavior", { id: inlineText(id), hint });
            }
          }
          return say("neo.record_not_found", { id: inlineText(id) });
        }
        const next = subKey === "tombstone" ? "tombstoned" : `${subKey}d`;
        const updated = transitionRecordStatus(record, next);
        commandStore.appendCandidates([updated]);
        runtimeScheduler?.invalidateRecallCache?.();
        commandStore.appendEmbeddingQueue([updated]);
        if (!audit.finish({ event: `neo.memory.${subKey}`, recordId: id, status: next })) {
          return formatJsonCommandResult(incomplete);
        }
        return showNeoRecords(updated, { id, status: next });
      }
      if (subKey === "origin" || subKey === "explain") {
        const record = findNeoRecord(commandStore, id, getCommandNeoRequester());
        return record ? showNeoRecords(record) : say("neo.record_not_found", { id: inlineText(id) });
      }
      // Anything else is a query and goes to runMemoryCommand below.
    }
    if (actionKey === "recall" && subKey === "why") {
      if (!id) return usage("/plur1bus recall why <id>");
      const record = findNeoRecord(commandStore, id, getCommandNeoRequester());
      if (!record) return say("neo.record_not_found", { id: inlineText(id) });
      return formatStoredJson({ id, category: record.category, status: record.status, origin: record.origin, salience: record.salience, confidence: record.confidence });
    }
    if (actionKey === "origin" && subKey === "trace") {
      if (!id) return usage("/plur1bus origin trace <id>");
      const record = findNeoRecord(commandStore, id, getCommandNeoRequester());
      if (!record) return say("neo.record_not_found", { id: inlineText(id) });
      return formatStoredJson({ id, sourceTurnIds: record.sourceTurnIds || record.origin?.sourceTurnIds || [], sourceMemoryIds: record.origin?.sourceMemoryIds || [], sourceToolCallIds: record.origin?.sourceToolCallIds || [], origin: record.origin });
    }
    if (actionKey === "behavior") {
      if (["promote", "demote", "prune"].includes(subKey)) {
        const denied = await checkAuth(memoryCtx, { destructive: true, chatKind: memoryCtx.chatKind }, commandCtx);
        if (denied) return denied;
        if (!id) return usage(`/plur1bus behavior ${subKey} <id>`);
        const workspaceDir = memoryCtx.workspaceDir || commandCtx?.workspaceDir;
        const audit = mutationAudit(baseDbPath, workspaceDir, memoryCtx, "plur1bus_behavior", [subKey, id]);
        const incomplete = { ok: false, committed: true, reason: "audit_missing" };
        const retry = audit.resume();
        if (retry) return formatJsonCommandResult(retry.ok ? { ok: true, recovered: true } : incomplete);
        const cards = latestById(commandStore.readBehaviorCards(10_000, getCommandNeoRequester()));
        const card = cards.find(c => c.id === id);
        if (!card) return say("neo.behavior_not_found", { id: inlineText(id) });
        const next = `${subKey}d`;
        const updated = transitionRecordStatus(card, next);
        commandStore.appendBehaviorCards([updated]);
        runtimeScheduler?.invalidateRecallCache?.();
        commandStore.appendEmbeddingQueue([updated]);
        if (!audit.finish({ event: `neo.behavior.${subKey}`, recordId: id, status: next })) {
          return formatJsonCommandResult(incomplete);
        }
        return showNeoRecords(updated, { id, status: next });
      }
      const cards = latestById(commandStore.readBehaviorCards(10_000, getCommandNeoRequester()));
      if (subKey === "show") return showNeoRecords(cards.filter(c => c.status === "active" || c.status === "promoted"));
      if (subKey === "candidates") return showNeoRecords(cards.filter(c => c.status === "candidate"));
      const card = cards.find(c => c.id === id);
      if (subKey === "explain" && !id) return usage("/plur1bus behavior explain <id>");
      if (subKey === "explain") return card ? showNeoRecords(card) : say("neo.behavior_not_found", { id: inlineText(id) });
    }
    if (actionKey === "embeddings") {
      const { pending, deferred } = commandStore.embeddingQueueCounts();
      return formatJsonCommandResult({ pending, deferred, note: "Entries of this workspace's embedding queue that wait for an embedding (deferred: the last try failed). The background service works them off." });
    }
    if (actionKey === "dreaming") {
      const remDream = await import("../../lib/dreaming/rem-dream.js");
      const timezone = dreamNarrativeCfg?.timezone ?? undefined;
      const partitions = [];
      // The job records one completion per ACL partition, in that partition's
      // own store. buildRemPartitions yields only what this requester may read.
      // Answers name the scope and the counts, never the workspace or the user.
      for (const partition of remDream.buildRemPartitions(memoryCtx)) {
        const { weekOf, runKeys } = remDream.remRunWindow({ partition, agentId: memoryCtx.agentId, timezone });
        let run;
        let status = "pending";
        try {
          const { completed } = createOwnerBoundNeoStore(partition).readRunStateStrict();
          run = runKeys.map((key) => completed?.[key]).find(Boolean);
          if (run) status = "completed";
        } catch (error) {
          host.logger.warn(`plur1bus dreaming[${memoryCtx.agentId}/${partition.scope}]: run state not readable: ${describeError(error)}`);
          status = "unreadable";
        }
        // Scheduled runs carry no user identity, so that partition is not due.
        if (partition.scope === "user" && status === "pending") continue;
        partitions.push({ scope: partition.scope, weekOf, status, completedAt: run?.completedAt ?? null, patternsFound: run?.patternsFound ?? null });
      }
      const lastRun = partitions.filter((entry) => entry.status === "completed")
        .sort((a, b) => String(b.completedAt).localeCompare(String(a.completedAt)))[0];
      const due = partitions.filter((entry) => entry.status !== "completed");
      return formatJsonCommandResult({
        status: "active",
        heavyJobCarrier: "OpenClaw-managed agent cron",
        modes: ["light", "rem", "deep"],
        rem: {
          currentWeek: remDream.getWeekWindow(new Date(), timezone).weekOf,
          lastRun: lastRun ? { weekOf: lastRun.weekOf, completedAt: lastRun.completedAt, patternsFound: lastRun.patternsFound } : null,
          nextRun: due.length === 0 && lastRun ? "already completed this week" : due.some((entry) => entry.status === "unreadable") ? "unknown" : "pending",
          partitions,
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
      return runMemoryCommand(withoutActionWord(), memoryCtx);
    }
    if (actionKey === "forget") {
      // The caller's AgentContext travels with the memory context, so the
      // engine's destructive-origin guard sees who really asked (E1-R12 M2).
      return runForgetCommand(withoutActionWord(), memoryCtx, agentContext);
    }
    if (actionKey === "correct") {
      // The caller's AgentContext travels with the memory context, so the
      // engine's destructive-origin guard sees who really asked (E1-R12 M2).
      return runCorrectCommand(withoutActionWord(), memoryCtx, agentContext);
    }
    if (actionKey === "critical") {
      return runCriticalCommand(commandCtx, memoryCtx);
    }
    return plur1busHelp("quick", resolveCommandLocale(commandCtx));
  };

  return async function runPlur1busCommand(commandCtx, prefixTokens = [], opts = {}) {
    try {
      return await runCommand(commandCtx, prefixTokens, opts);
    } catch (error) {
      // Rejected input is a reply. Every other failure stays an error for the host and the crons.
      if (typeof error?.replyText !== "function") throw error;
      return { text: commandErrorText(error, resolveDenialLocale(commandCtx)) };
    }
  };
}
