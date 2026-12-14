/**
 * engine/jobs/internal-job-bodies.js — the internal job runners (PR-07).
 *
 * Was engine/commands/plur1bus-command.js:409-1178, the `/plur1bus internal
 * <job>` chain. Each branch is the job body for one name; its reply is the
 * job's output, and every job-level early exit is `return jobCtx.skip(...)`
 * so the registry records why the job did not run.
 */

import { resolveSupersessionConfig } from "../../lib/supersession-recall.js";
import { selectAgentsForCronSetup } from "../../lib/feature-cron-specs.js";
import { isSafeAgentId } from "../../lib/sql-safety.js";
import { openSupersessionBackfillAgents, runSupersessionScan, supersessionScanReads } from "../../lib/supersession-scan.js";
import { callLlmWithMetadata } from "../runtime/llm-calls.js";
import { IMPORTANCE_STATUS } from "../../lib/importance-status.js";
import { buildRefinePatch, classifyEncoding } from "../../lib/encoding-llm.js";
import { buildRemPartitions, describeRemPartitionRun, resolveRemOutputRoot, runRemDream, writeRemDreamToVault } from "../../lib/dreaming/rem-dream.js";
import { ledgerBackedCompletion, remJobOutcome } from "./rem-outcome.js";
import { findEpisodeCardPath, rebuildEpisode, writeEpisodeToVault } from "../../lib/episodes.js";
import { classifierPartialFailureWarning, formatAfterthoughtCronReply, formatClassifierCronReply } from "../../lib/internal-cron-reply.js";
import { expireStaleCriticals } from "../../lib/jobs/auto-accept-stale-criticals.js";
import { runClassifier as runCriticalClassifier } from "../../lib/jobs/critical-classifier.js";
import { runConsolidation as runDailyConsolidation } from "../../lib/jobs/daily-consolidation.js";
import { runFeedbackAnalyzer } from "../../lib/jobs/feedback-analyzer.js";
import { runGcJob } from "../../lib/jobs/gc-job.js";
import { runProactiveCheck } from "../../lib/jobs/proactive-check.js";
import { runReflectionJob } from "../../lib/jobs/reflection-job.js";
import { runReminderDispatch } from "../../lib/jobs/reminder-dispatch.js";
import { runSkillMiner } from "../../lib/jobs/skill-miner.js";
import { resolveLancedbOptimizePlan, summarizeLancedbOptimize } from "../../lib/lancedb-optimize.js";
import { LLM_RESULT_CACHE_PURPOSES, withLlmCallContext } from "../../lib/llm-result-cache.js";
import { LLM_ROUTE_KINDS, isLlmRouteAvailable } from "../../lib/llm-router.js";
import { pruneGraphEdges } from "../../lib/memory-graph.js";
import { createNeoStore, pruneHookNeoStoreFilesAsync } from "../../lib/neo-arch.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { drainPostTurnWork } from "../../lib/post-turn-queue.js";
import { createPostTurnWorkers } from "../capture/post-turn-work.js";
import { ensureSharedPoolFtsIndexes, lexicalArmWantsIndex, recallArmsWantScalarIndexes } from "../../lib/fts-index-maintenance.js";
import { readReplyOutcomeLog } from "../../lib/reply-outcome-tracking.js";
import { mayUseSkillWorkshopAdmin } from "../../lib/command-origin.js";
import { activateSkillProposal } from "../../lib/telegram-commands/skill-commands.js";
import { describeError, shortHash, summarizeJobResultForLog, summarizeAfterthoughtResultForLog, summarizePersonaResultForLog, summarizeReminderResultForLog } from "../../lib/log-redact.js";
import { withTimeout } from "../../lib/with-timeout.js";
import { refreshAgentLens } from "../runtime/semantic-discovery.js";

function scheduledSupersessionAgents(host) {
  const hostConfig = host.runtime?.config?.current?.() || host.config?.();
  const configured = hostConfig?.agents?.list ?? [{ id: "main", default: true }];
  const bindings = hostConfig?.bindings ?? [];
  return selectAgentsForCronSetup(configured.filter(agent => isSafeAgentId(agent?.id)).map(agent => ({
    ...agent, isDefault: agent.default === true, bindings: bindings.filter(binding => binding?.agentId === agent.id).length,
  }))).map(({ id }) => id);
}

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
};
/** criticalPush.lookbackHours: 1-168, Vorgabe 24. */
export const criticalLookbackHours = (cpCfg) => clampInt(cpCfg?.lookbackHours, 1, 168, 24);
/** criticalPush.maxCardsPerRun: 1-500, Vorgabe 100. */
export const criticalMaxCardsPerRun = (cpCfg) => clampInt(cpCfg?.maxCardsPerRun, 1, 500, 100);

/**
 * @param {Record<string, any>} ctx The command runner's context plus its factory-level helpers.
 * @returns {(name: string, jobCtx: object) => Promise<object>} Job body.
 */
export function createInternalJobBodies(ctx) {
  const {
    aggregateSkillMinerRuns,
    afterthoughtLlmCfg,
    baseDbPath,
    callCommandLlm,
    callLlm,
    cfg,
    conflictResolutionLlmCfg,
    conversationInsightsLlmCfg,
    createFeatureRoute,
    createOwnerBoundMemoryStore,
    createOwnerBoundNeoStore,
    neoRequester,
    createOwnerBoundTarget,
    createPartitionScopedDb,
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
    flashbulbEncodingEnabled,
    formatJsonCommandResult,
    getNeoStore,
    experienceGate = null,
    host,
    memoryCompactionLlmCfg,
    memoryDbAdapter,
    memoryWorkspaceAliases,
    mergingEnabled,
    metaCognitionLlmReport,
    NEO_MANUAL_DRAIN_DEADLINE_MS,
    NEO_MANUAL_DRAIN_MAX_ITEMS,
    neoEmbeddingDrainImpact,
    neoEnabled,
    neoGlobalRecall,
    neoRoot,
    normalizedEmbeddingCfg,
    obsidianBridgeCfg,
    obsidianServiceMutationPolicy,
    openClawSkillWorkshop,
    personaEvolveMinDaysBetween,
    personaEvolveMinOutcomes,
    personaMaxBullets,
    personaVoiceLlmCfg,
    pool,
    remPatternLlmCfg,
    rememberNeoWorkspace,
    resolveEnvVars,
    resolveTemperamentName,
    runSemanticDiscoveryBatches,
    selectSemanticDiscoveryWorkspaces,
    sharedMemoryPool,
    skillActivationDeps,
    skillLedgerDirsFor,
    skillMinerAutoApplyEffective,
    skillMinerAutoApplyEvidence,
    skillMinerAutoApplyMinConfidence,
    skillWorkshopSync,
    skillMinerCfg,
    skillMinerEnabled,
    skillMinerLlmCfg,
    vectorDim,
  } = ctx;

  return async function runInternalJob(name, jobCtx) {
    const { commandCtx, memoryCtx, cronInternal, commandStore, id, tokens } = jobCtx.input;
    const subKey = name;
    const internalAgent = commandCtx.agentId || "default";
    if (name === "auto-accept-stale" || name === "consolidate-daily") {
      await ctx.reviewButtons?.expire(memoryCtx);
    }
    // 7.26.0 Erlebnis-Stufe: der Job laeuft nur, wenn die Stufe des Agenten ihn
    // enthaelt (JOB_MIN_LEVEL). Billig, kein LLM; Ungewaehlt laesst jeden Job laufen.
    if (experienceGate && !experienceGate.job(internalAgent, subKey)) {
      const gated = { job: subKey, skipped: true, reason: "experience-level" };
      const cronReply = subKey === "afterthought" ? formatAfterthoughtCronReply
        : subKey === "classify-recent" ? formatClassifierCronReply : null;
      return jobCtx.skip("experience-level", cronInternal && cronReply ? cronReply(gated) : formatJsonCommandResult(gated));
    }
      if (subKey === "consolidate-daily") {
        const dcCfg = cfg.dailyConsolidation || {};
        if (dcCfg.enabled === false) {
          return jobCtx.skip("dailyConsolidation_disabled", formatJsonCommandResult({ job: "consolidate-daily", skipped: true, reason: "dailyConsolidation_disabled" }));
        }
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        // Stufe: die Wartung laeuft immer; nur die LLM-Verdichtung folgt der Stufe des Agenten.
        const dailyLlmAllowed = !experienceGate
          || (experienceGate.enabled(internalAgent, "dailyConsolidation", true)
            && experienceGate.enabled(internalAgent, "merging", true));
        const dailyRuns = [];
        const newProposalIds = new Set();
        const dailyStoreDirs = new Set();
        for (const dailyPartition of buildRemPartitions(memoryCtx)) {
          const dailyStore = createOwnerBoundNeoStore(dailyPartition);
          if (dailyStore?.paths?.workspaceDir) dailyStoreDirs.add(dailyStore.paths.workspaceDir);
          const dailyWorkspaceDir = dailyPartition.scope === "workspace"
            && memoryCtx?.workspaceDir
            && dailyPartition.workspaceIdentity === memoryCtx.workspaceIdentity
            ? memoryCtx.workspaceDir
            : dailyStore.paths.workspaceDir;
          const runDailyPartition = async (rawDb) => {
            await rawDb.init();
            return runDailyConsolidation(
              createPartitionScopedDb(rawDb, dailyPartition, memoryCtx),
              internalAgent,
              {
                logger: host.logger,
                neoStore: dailyStore,
                requestContext: memoryCtx,
                aclPartition: dailyPartition,
                // 7.12.47: "batch" (Default) oder "rows" (alter Zeilenpfad).
                dynamicsDecayMode: dcCfg.decayMode === "rows" ? "rows" : "batch",
                workspaceDir: dailyWorkspaceDir,
                workspaceKey: dailyPartition.workspaceIdentity || dailyPartition.ownerUserId || dailyPartition.agentId,
                compaction: { newProposalIds, hideTypes: cfg.criticalPush?.hideTypes },
                compactionLlmCfg: mergingEnabled && dailyLlmAllowed ? withLlmCallContext(
                  memoryCompactionLlmCfg,
                  internalAgent,
                  "memory-compaction",
                  { runtimeLlm: sessionRuntime },
                ) : null,
                conflictLlmCfg: mergingEnabled && dailyLlmAllowed ? withLlmCallContext(
                  conflictResolutionLlmCfg,
                  internalAgent,
                  "conflict-resolution",
                  { runtimeLlm: sessionRuntime },
                ) : null,
                callLlm,
                embeddings,
              },
            );
          };
          const partitionResult = dailyPartition.scope === "workspace"
            ? await sharedMemoryPool.withWorkspaceDb(memoryCtx, runDailyPartition)
            : dailyPartition.scope === "user"
              ? await sharedMemoryPool.withUserDb(memoryCtx, runDailyPartition)
              : await pool.withDb(internalAgent, runDailyPartition);
          dailyRuns.push({ scope: dailyPartition.scope, result: partitionResult });
        }
        await ctx.reviewButtons?.pushMerges(internalAgent, newProposalIds, memoryCtx);
        // 7.12.24: Graph-Kanten auf geloeschte oder zusammengefuehrte
        // Erinnerungen wurden nie entfernt (main: 800 von 5004, bernhardine:
        // 73 von 5026 am 09.09.2026) und belegten Platz unter dem 5000er-Cap.
        let graphPrune = null;
        // 7.26.0: the stages below each run synchronously for a while (journal
        // reads, rewrites); give the event loop a turn between them.
        await yieldToEventLoop();
        try {
          const graphEdges = commandStore.readGraphEdges(100_000, memoryCtx);
          if (graphEdges.length > 0) {
            const liveRows = await pool.withDb(internalAgent, async (agentDb) => {
              if (!agentDb?.table && typeof agentDb?.init === "function") await agentDb.init();
              if (!agentDb?.table) return null;
              return agentDb.table.query().select(["id", "status"]).limit(500_000).toArray();
            });
            if (Array.isArray(liveRows)) {
              const liveMemoryIds = new Set(liveRows
                .filter((row) => !row.status || row.status === "active")
                .map((row) => String(row.id)));
              const episodeIds = new Set(commandStore.readEpisodes(100_000, memoryCtx).map((episode) => String(episode.id)));
              const pruned = pruneGraphEdges(graphEdges, { liveMemoryIds, episodeIds });
              if (pruned.after !== pruned.before) {
                const kept = new Set(pruned.kept);
                commandStore.removeGraphEdges(graphEdges.filter(edge => !kept.has(edge)), memoryCtx);
              }
              const { kept: _kept, ...graphPruneCounts } = pruned;
              graphPrune = graphPruneCounts;
            }
          }
        } catch (graphErr) {
          graphPrune = { error: String(graphErr?.message || graphErr) };
        }
        // 7.19.3: Die Partitionen oben bereinigen owner-gebundene Stores
        // (acl-owner-v1_*); die Hooks schreiben aber in diesen Store.
        // Dessen Dateien wurden bisher nur durch den Append-Cap gekuerzt.
        let hookStorePrune = null;
        try {
          hookStorePrune = await pruneHookNeoStoreFilesAsync(commandStore, dailyStoreDirs);
          if (!hookStorePrune.skipped) {
            host.logger.info(`daily-consolidation[${internalAgent}]: neo hook-store prune workspace=${shortHash(hookStorePrune.workspace)} removedAge=${hookStorePrune.removedAge} removedHard=${hookStorePrune.removedHard} removedInjected=${hookStorePrune.removedInjected} removedDup=${hookStorePrune.removedDup} archived=${hookStorePrune.archived}`);
          }
        } catch (pruneErr) {
          hookStorePrune = { error: String(pruneErr?.message || pruneErr) };
          host.logger.warn(`daily-consolidation[${internalAgent}]: neo hook-store prune failed: ${describeError(pruneErr)}`);
        }
        // 7.12.28: Kandidaten-Metadatenindex auf die juengste Revision je ID
        // ziehen (Cap = neo.recall.global.maxCandidates), bevor der Sidecar
        // kompaktiert wird — dessen Live-Menge liest den Index mit.
        let candidateIndex = null;
        await yieldToEventLoop();
        try {
          candidateIndex = typeof commandStore.compactCandidateIndex === "function" ? commandStore.compactCandidateIndex({ maxEntries: neoGlobalRecall.maxCandidates }) : null;
        } catch (indexErr) {
          candidateIndex = { error: String(indexErr?.message || indexErr) };
        }
        // 7.12.26: verwaiste Vektor-Slots (Re-Embeddings, gecappte Zeilen)
        // aus dem Sidecar raeumen; pruneAll hat keinen Aufrufer im Betrieb.
        let vectorCompaction = null;
        await yieldToEventLoop();
        try {
          vectorCompaction = typeof commandStore.compactVectors === "function" ? commandStore.compactVectors() : null;
        } catch (vectorErr) {
          vectorCompaction = { error: String(vectorErr?.message || vectorErr) };
        }
        // 7.12.31: LanceDB-Kompaktierung der Agententabelle (Fragmente
        // zusammenfuehren, Versionen aelter als keepVersionsHours
        // verwerfen). Lief bisher nur ueber den Dashboard-Schalter; die
        // Tabellen standen bei 352/845 Fragmenten mit Median 1 Zeile.
        let lancedbOptimize = null;
        const optimizePlan = resolveLancedbOptimizePlan(dcCfg.lancedbOptimize);
        // 7.21.10: Volltextindex des Arms (recall.lexicalArm shadow/on) pflegen.
        const ftsIndexWanted = lexicalArmWantsIndex(cfg);
        // 7.25.3: BTree-Indizes fuer die gezielten Lesungen von scopeArm/neighborExpansion.
        const scalarIndexesWanted = recallArmsWantScalarIndexes(cfg);
        if (!optimizePlan.enabled) {
          lancedbOptimize = { skipped: true, reason: "disabled" };
        } else if (typeof memoryDbAdapter?.optimizeTable !== "function") {
          lancedbOptimize = { skipped: true, reason: "optimize_unavailable" };
        } else {
          try {
            const outcome = await memoryDbAdapter.optimizeTable(internalAgent, {
              cleanupOlderThan: optimizePlan.cleanupOlderThan,
              timeoutMs: optimizePlan.timeoutMs,
              // 7.21.10: fehlenden Volltextindex des Arms nach dem optimize anlegen.
              ...(ftsIndexWanted ? { ensureFtsIndex: true } : {}),
              ...(scalarIndexesWanted ? { ensureScalarIndexes: true } : {}),
            });
            lancedbOptimize = outcome?.ok
              ? { ok: true, ms: outcome.ms, keepVersionsHours: optimizePlan.keepVersionsHours, ...summarizeLancedbOptimize(outcome.stats, outcome.before, outcome.after, { attempts: outcome.attempts }), ...(outcome.ftsIndex ? { ftsIndex: outcome.ftsIndex } : {}), ...(outcome.scalarIndexes ? { scalarIndexes: outcome.scalarIndexes } : {}) }
              : { ok: false, reason: outcome?.reason || "unknown" };
          } catch (optimizeErr) {
            lancedbOptimize = { ok: false, error: String(optimizeErr?.message || optimizeErr) };
          }
        }
        // 7.21.10: gemeinsame Pools haben keinen naechtlichen optimize; ihr
        // fehlender Volltextindex entsteht hier (fail-open, naechste Nacht neu).
        let sharedFtsIndex = null;
        if (ftsIndexWanted) {
          try {
            sharedFtsIndex = await ensureSharedPoolFtsIndexes({ baseDbPath, logger: host.logger });
          } catch (ftsErr) {
            sharedFtsIndex = { error: String(ftsErr?.message || ftsErr) };
          }
        }
        const result = {
          partitionResults: dailyRuns,
          compacted: dailyRuns.reduce((total, run) => total + Number(run.result?.compaction?.compacted || 0), 0),
          deleted: dailyRuns.reduce((total, run) => total + Number(run.result?.compaction?.deleted || 0), 0),
          merged: dailyRuns.reduce((total, run) => total + Number(run.result?.compaction?.merged || 0), 0),
          graphPrune,
          hookStorePrune,
          candidateIndex,
          vectorCompaction,
          lancedbOptimize,
          ...(sharedFtsIndex ? { sharedFtsIndex } : {}),
        };
        host.logger.info(`plur1bus internal consolidate-daily[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "consolidate-daily", ...result });
      }
      if (subKey === "classify-recent") {
        const cpCfg = cfg.criticalPush || {};
        if (cpCfg.enabled === false) {
          const disabledResult = { job: "classify-recent", skipped: true, reason: "criticalPush_disabled" };
          return jobCtx.skip("criticalPush_disabled", cronInternal ? formatClassifierCronReply(disabledResult) : formatJsonCommandResult(disabledResult));
        }
        const cpLlmCfg = createFeatureRoute("criticalPush", cpCfg);
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const directCriticalRoute = cpLlmCfg?.kind === LLM_ROUTE_KINDS.DIRECT_OVERRIDE;
        const nativeCriticalRuntimeAvailable = typeof sessionRuntime?.complete === "function"
          || typeof cpLlmCfg?.runtimeLlm?.complete === "function";
        if (cpLlmCfg && !directCriticalRoute && !nativeCriticalRuntimeAvailable) {
          host.logger.warn(
            "memory-lancedb-namespaced: Critical Push skipped: openclaw-runtime-unavailable",
            { feature: "criticalPush" },
          );
        }
        const criticalRouteAvailable = directCriticalRoute || nativeCriticalRuntimeAvailable;
        const criticalModel = cpLlmCfg && criticalRouteAvailable ? {
          complete: async ({ prompt }) => {
            const callContext = typeof sessionRuntime?.complete === "function"
              ? {
                  runtimeLlm: sessionRuntime,
                  agentId: internalAgent,
                  purpose: "critical-push-classification",
                }
              : {
                  agentId: internalAgent,
                  purpose: "critical-push-classification",
                };
            const text = await callLlm([{ role: "user", content: prompt }], {
              ...cpLlmCfg,
              maxTokens: 24,
              callContext,
            });
            return { text: text || "" };
          },
        } : null;
        const result = await runCriticalClassifier(memoryDbAdapter, internalAgent, {
          logger: host.logger,
          model: criticalModel,
          // Rückschau in Stunden (Vorgabe 24, 1-168), Kartendeckel je Lauf und
          // Tageslimit; der Tag wechselt nach cfg.timezone, sonst nach der
          // lokalen Zeit des Gateways.
          sinceMinutes: criticalLookbackHours(cpCfg) * 60,
          maxCardsPerRun: criticalMaxCardsPerRun(cpCfg),
          maxPerDay: cpCfg.maxPerDay ?? 3,
          timeZone: cfg.timezone || undefined,
          hideTypes: cpCfg.hideTypes,
        });
        host.logger.info(`plur1bus internal classify-recent[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        // 7.16.10: eine Telegram-Nachricht je Karte mit Annehmen/Ablehnen.
        // Nicht gesendete Karten gehen wie bisher als Text über die
        // Cron-Zustellung raus. Den Versand macht der Host über
        // HostCapabilities.pushCriticalButtons (adapter/openclaw/plugin.js).
        // Sie liefert null, solange der Klick-Handler nicht registriert ist.
        const pushedCount = Array.isArray(result?.pushMessages) ? result.pushMessages.length : 0;
        const pushCriticalButtons = host.capabilities?.pushCriticalButtons;
        if (cronInternal && pushedCount > 0 && cpCfg.buttons !== false && typeof pushCriticalButtons === "function") {
          // Ein fremder Host kann werfen oder etwas Unvollständiges liefern;
          // dann bleibt es bei der Textzustellung über den Cron.
          let delivery = null;
          try {
            delivery = await pushCriticalButtons({
              agentId: internalAgent,
              result,
              commandCtx,
              warning: classifierPartialFailureWarning(result),
            });
          } catch (error) {
            host.logger.warn(`plur1bus critical[${internalAgent}]: button push failed: ${describeError(error)}`);
            delivery = null;
          }
          if (delivery) {
            host.logger.info(`plur1bus critical[${internalAgent}]: button push sent=${delivery.sent}${delivery.reason ? ` fallback=${delivery.reason}` : ""}`);
            if (delivery.sent > 0 && Array.isArray(delivery?.unsentTexts)) {
              if (delivery.unsentTexts.length === 0) return { text: "NO_REPLY" };
              return formatClassifierCronReply({
                ...result,
                pushMessages: delivery.unsentTexts.map((text) => ({ text })),
              });
            }
          }
        }
        return cronInternal
          ? formatClassifierCronReply(result)
          : formatJsonCommandResult({ job: "classify-recent", ...result });
      }
      if (subKey === "auto-accept-stale") {
        // Keep the legacy schedule ID. Unanswered for 24 h, a critical card lapses
        // to a plain note (same write as a reject); it is never auto-accepted.
        const result = await expireStaleCriticals(memoryDbAdapter, internalAgent, { logger: host.logger, hours: 24 });
        host.logger.info(`plur1bus internal auto-accept-stale[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "auto-accept-stale", ...result });
      }
      if (subKey === "rem-dream") {
        if (!mergingEnabled || !isLlmRouteAvailable(remPatternLlmCfg)) {
          return jobCtx.skip("no_llm_config", formatJsonCommandResult({ job: "rem-dream", skipped: true, reason: "no_llm_config" }));
        }
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const commandRoute = (route, purpose) => withLlmCallContext(
          route,
          internalAgent,
          purpose,
          { runtimeLlm: sessionRuntime },
        );
        const isLocalProvider = normalizedEmbeddingCfg.provider === "local-transformers";
        // Ein Lauf je ACL-Partition. Vorher wurde ausschließlich `user`
        // oder `workspace` gebaut — nie `agent-private`. Da
        // loadCandidateMemories über `sameRemBindings` filtert und das
        // `a.scope === b.scope` vergleicht, fiel jede agent-private
        // Zeile heraus; live sind das 100 % der Kandidaten, weshalb der
        // Job dauerhaft `too_few_memories, count: 0` meldete.
        //
        // Mehrere Läufe sind unbedenklich: buildRunKey bindet den
        // Run-Key an die Partition, die Deduplizierung greift getrennt.
        const remAclPartitions = buildRemPartitions(memoryCtx);
        if (remAclPartitions.length === 0) {
          return jobCtx.skip("acl_partition_missing", formatJsonCommandResult({ job: "rem-dream", skipped: true, reason: "acl_partition_missing" }));
        }
        const remRuns = [];
        for (const remAclPartition of remAclPartitions) {
          const remStore = ledgerBackedCompletion(createOwnerBoundNeoStore(remAclPartition), jobCtx);
          const remOutputRoot = resolveRemOutputRoot({
            partition: remAclPartition,
            memoryCtx,
            storeWorkspaceDir: remStore.paths.workspaceDir,
          });
          const remTarget = createOwnerBoundTarget(
            remAclPartition,
            remStore,
            remAclPartition.scope,
            remOutputRoot,
          );
          const runRemPartition = async (db) => {
            await db.init();
            return runRemDream({
              db,
              patternLlmCfg: commandRoute(remPatternLlmCfg, "rem-pattern-analysis"),
              narrativeLlmCfg: commandRoute(dreamNarrativeLlmCfg, "dream-narrative"),
              echoLlmCfg: commandRoute(dreamEchoLlmCfg, "dream-echo"),
              callLlm,
              neoStore: remStore,
              workspaceKey: remAclPartition.workspaceIdentity || remAclPartition.ownerUserId || remAclPartition.agentId,
              agentId: internalAgent,
              requestContext: memoryCtx,
              aclPartition: remAclPartition,
              partitionSink: {
                aclBindings: remAclPartition,
                neoStore: remStore,
                memoryStore: createOwnerBoundMemoryStore(db, remAclPartition, memoryCtx),
                inputTarget: remTarget,
                outputTarget: remTarget,
              },
              logger: host.logger,
              maxMemories: isLocalProvider ? 1000 : 5000,
              topK: isLocalProvider ? 10 : 20,
              narrativeCfg: dreamNarrativeCfg,
              embeddings,
              workspaceDir: remTarget.workspaceDir,
              temperamentName: resolveTemperamentName(internalAgent),
            });
          };
          const partitionResult = remAclPartition.scope === "workspace"
            ? await sharedMemoryPool.withWorkspaceDb(memoryCtx, runRemPartition)
            : remAclPartition.scope === "user"
              ? await sharedMemoryPool.withUserDb(memoryCtx, runRemPartition)
              : await pool.withDb(internalAgent, runRemPartition);
          if (partitionResult.report) {
            writeRemDreamToVault(partitionResult.report, partitionResult.trends, remTarget);
          }
          host.logger.info(`plur1bus internal rem-dream[${internalAgent}/${remAclPartition.scope}]: ${JSON.stringify(summarizeJobResultForLog(partitionResult.report || partitionResult))}`);
          remRuns.push({ scope: remAclPartition.scope, result: partitionResult });
          if (partitionResult?.diary) jobCtx.noteDiary(partitionResult.diary);
        }
        // Der erste Lauf mit Report gewinnt für die Antwort; sonst der erste.
        const result = (remRuns.find((run) => run.result?.report) || remRuns[0]).result;
        const semanticCfg = obsidianBridgeCfg?.graphLinks?.semanticDiscovery;
        if (semanticCfg?.enabled && commandCtx.workspaceDir) {
          const semVaultCfg = { ...obsidianBridgeCfg, vaultPath: commandCtx.workspaceDir };
          pool.withDb(internalAgent, (semDb) =>
            runSemanticDiscoveryBatches({
                db: semDb,
                semVaultCfg,
                pool,
                logger: host.logger,
                defaultAgentId: internalAgent,
              }))
            .then((r) => host.logger.info(`plur1bus-semantic: processed=${r.processed} unchanged=${r.unchanged} errors=${r.errors}${r.blocked ? ` blocked=${r.reason || true}` : ""}${r.batchAborted ? " (aborted-429)" : ""}`))
            .catch((err) => host.logger.warn(`plur1bus-semantic: discovery failed: ${describeError(err)}`));
        }
        const remReply = formatJsonCommandResult({
          job: "rem-dream",
          partitions: remRuns.map((run) => describeRemPartitionRun(run)),
          ...(result.report || result),
        });
        const verdict = remJobOutcome(remRuns, { narrativeExpected: dreamNarrativeCfg?.enabled !== false, dryRun: false });
        for (const key of verdict.pendingKeys) jobCtx.notePendingKey(key);
        const diaryDisabled = dreamNarrativeCfg?.diary === false;
        jobCtx.setDiaryTarget(diaryDisabled ? null : (memoryCtx?.workspaceDir || null), {
          timezone: dreamNarrativeCfg?.timezone ?? null,
          disabled: diaryDisabled,
        });
        if (verdict.outcome === "incomplete") return jobCtx.incomplete(verdict.reason, remReply);
        if (verdict.outcome === "skipped") return jobCtx.skip(verdict.reason, remReply);
        return remReply;
      }
      if (subKey === "skill-miner") {
        if (!skillMinerEnabled || !skillMinerLlmCfg) {
          return jobCtx.skip("not_configured", formatJsonCommandResult({ job: "skill-miner", skipped: true, reason: "not_configured" }));
        }
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const skillMinerCallContext = typeof sessionRuntime?.complete === "function"
          ? {
              runtimeLlm: sessionRuntime,
              purpose: LLM_RESULT_CACHE_PURPOSES.SKILL_EXTRACTION,
            }
          : {
              agentId: internalAgent,
              purpose: LLM_RESULT_CACHE_PURPOSES.SKILL_EXTRACTION,
        };
        const skillRuns = [];
        // Optional Workshop sync (default off): one forced round before the run, so archived targets and a
        // full draft queue are known without a host call per cluster. A failure never stops the miner.
        let hostArchivedNames;
        let hostDraftCount;
        if (skillWorkshopSync?.enabled) {
          try {
            const sync = await skillWorkshopSync.load();
            if (sync) {
              await sync.refresh(internalAgent, { force: true, reason: "before-miner" });
              hostArchivedNames = sync.hostArchivedNames(internalAgent);
              hostDraftCount = sync.hostDraftCount(internalAgent);
            }
          } catch (error) {
            host.logger.warn(`plur1bus internal skill-miner[${internalAgent}]: workshop sync failed (${describeError(error)})`);
          }
        }
        const skillAclPartitions = buildRemPartitions(memoryCtx);
        if (skillAclPartitions.length === 0) {
          return jobCtx.skip("acl_partition_missing", formatJsonCommandResult({ job: "skill-miner", skipped: true, reason: "acl_partition_missing", partitions: [] }));
        }
        for (const skillAclPartition of skillAclPartitions) {
          const skillStore = createOwnerBoundNeoStore(skillAclPartition);
          const skillWorkspaceDir = skillAclPartition.scope === "workspace"
            && memoryCtx?.workspaceDir
            && skillAclPartition.workspaceIdentity === memoryCtx.workspaceIdentity
            ? memoryCtx.workspaceDir
            : skillStore.paths.workspaceDir;
          try {
            const runSkillMinerPartition = async (rawDb) => {
              await rawDb.init();
              return runSkillMiner(rawDb, internalAgent, {
                logger: host.logger,
                neoStore: skillStore,
                requestContext: memoryCtx,
                aclPartition: skillAclPartition,
                workspaceDir: skillWorkspaceDir,
                workspaceKey: skillAclPartition.workspaceIdentity,
                skillWorkshop: openClawSkillWorkshop,
                requireSkillWorkshop: openClawSkillWorkshop !== null,
                ...(hostArchivedNames ? { hostArchivedNames, hostDraftCount } : {}),
                // Applying a skill goes through the plugin's operator.admin Workshop
                // client: a run started by a Gateway client with less than
                // operator.admin (plur1bus.feature.run, plur1bus.command.run)
                // still files proposals but applies none.
                autoApply: openClawSkillWorkshop !== null && skillMinerAutoApplyEffective() && mayUseSkillWorkshopAdmin(commandCtx),
                autoApplyEvidence: skillMinerAutoApplyEvidence,
                autoApplyMinConfidence: skillMinerAutoApplyMinConfidence,
                activateProposal: (proposal) => activateSkillProposal(skillWorkspaceDir, proposal.id, {
                  ...skillActivationDeps(internalAgent, {
                    actor: "plur1bus-skill-miner",
                    actorTier: "system:skill-workshop",
                    reason: "skill-miner-auto-apply",
                    memoryCtx,
                  }),
                  autoApply: true,
                  autoApplyEvidence: skillMinerAutoApplyEvidence,
                  autoApplyMinConfidence: skillMinerAutoApplyMinConfidence,
                }),
                llmCfg: withLlmCallContext(
                  skillMinerLlmCfg,
                  skillMinerCallContext.agentId,
                  LLM_RESULT_CACHE_PURPOSES.SKILL_EXTRACTION,
                  { runtimeLlm: skillMinerCallContext.runtimeLlm },
                ),
                callLlm,
                baseDbPath,
                maxPerRun: skillMinerCfg.maxPerRun ?? 5,
                minConfidence: skillMinerCfg.minConfidence ?? 0.6,
                minEvidenceScore: skillMinerCfg.minEvidenceScore ?? 3,
              });
            };
            const missingSharedPartition = (reason) => ({
              timestamp: new Date().toISOString(),
              agent: internalAgent,
              skipped: true,
              reason,
            });
            const result = skillAclPartition.scope === "workspace"
              ? await sharedMemoryPool.withWorkspaceReadDb(memoryCtx, async (rawDb) => {
                if (!rawDb) return missingSharedPartition("shared_workspace_absent");
                return runSkillMinerPartition(rawDb);
              })
              : skillAclPartition.scope === "user"
                ? await sharedMemoryPool.withUserReadDb(memoryCtx, async (rawDb) => {
                  if (!rawDb) return missingSharedPartition("shared_user_absent");
                  return runSkillMinerPartition(rawDb);
                })
                : await pool.withDb(internalAgent, runSkillMinerPartition);
            skillRuns.push({ scope: skillAclPartition.scope, result });
          } catch {
            host.logger.warn(`plur1bus internal skill-miner[${internalAgent}/${skillAclPartition.scope}] partition failed`);
            skillRuns.push({ scope: skillAclPartition.scope, failed: true });
          }
        }
        host.logger.info(`plur1bus internal skill-miner[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(skillRuns))}`);
        const result = aggregateSkillMinerRuns(skillRuns, internalAgent);
        return formatJsonCommandResult({
          job: "skill-miner",
          partitions: skillRuns.map((run) => ({
            scope: run.scope,
            failed: run.failed === true,
            skipped: run.failed === true ? false : run.result?.skipped ?? false,
            ...(run.failed === true
              ? { reason: "partition_failed" }
              : (run.result?.reason ? { reason: run.result.reason } : {})),
          })),
          ...result,
        });
      }
      // 7.12.49: Nutzen-Satz fuer Vorschlaege aus Laeufen vor 7.12.48
      // nachtragen. Liest die Ledger aller ACL-Partitionen des Agenten.
      if (subKey === "skill-benefit-backfill") {
        if (!skillMinerEnabled || !isLlmRouteAvailable(skillMinerLlmCfg)) {
          return jobCtx.skip("not_configured", formatJsonCommandResult({ job: "skill-benefit-backfill", skipped: true, reason: "not_configured" }));
        }
        const { backfillProposalBenefits } = await import("../../lib/jobs/skill-miner/benefit-backfill.js");
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const backfillLimit = Number.parseInt(id, 10);
        const result = await backfillProposalBenefits({
          ledgerDirs: skillLedgerDirsFor(memoryCtx),
          llmCfg: withLlmCallContext(
            skillMinerLlmCfg,
            internalAgent,
            LLM_RESULT_CACHE_PURPOSES.SKILL_EXTRACTION,
            { runtimeLlm: sessionRuntime },
          ),
          callLlm: callCommandLlm,
          ...(Number.isFinite(backfillLimit) ? { limit: backfillLimit } : {}),
          logger: host.logger,
        });
        host.logger.info(`plur1bus internal skill-benefit-backfill[${internalAgent}]: ${JSON.stringify({ ...result, items: result.items?.length })}`);
        return formatJsonCommandResult({ job: "skill-benefit-backfill", ...result });
      }
      if (subKey === "afterthought") {
        if ((cfg.afterthought?.enabled ?? true) === false
          || !(skillMinerEnabled || mergingEnabled)
          || !isLlmRouteAvailable(afterthoughtLlmCfg)) {
          const disabledResult = { job: "afterthought", skipped: true, reason: "disabled" };
          return jobCtx.skip("disabled", cronInternal ? formatAfterthoughtCronReply(disabledResult) : formatJsonCommandResult(disabledResult));
        }
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        // 7.18.25: Nachgedanken nach Gesprächsruhe lesen die Originalsitzung
        // und stellen in sie zu. Das kann nur der Host (OpenClaw-Adapter:
        // host.capabilities.createAfterthoughtHost); ohne ihn bleibt der
        // bisherige Journal-basierte Job.
        const createConversationHost = host.capabilities?.createAfterthoughtHost;
        const conversationHost = typeof createConversationHost === "function"
          ? createConversationHost({ agentId: internalAgent, workspaceDir: commandCtx.workspaceDir })
          : null;
        const runJob = conversationHost
          ? (await import("../../lib/afterthought-reflection.js")).runConversationAfterthoughtJob
          : (await import("../../lib/afterthought.js")).runAfterthoughtJob;
        const result = await runJob({
          workspaceDir: commandCtx.workspaceDir,
          agentId: internalAgent,
          ...(conversationHost ?? {}),
          llmCfg: withLlmCallContext(
            afterthoughtLlmCfg,
            internalAgent,
            "afterthought",
            { runtimeLlm: sessionRuntime },
          ),
          callLlm: callCommandLlm,
          timeZone: cfg.afterthought?.timezone ?? cfg.timezone ?? null,
          logger: host.logger,
        });
        const afterthoughtLog = conversationHost
          ? { sent: result?.sent === true, skipped: result?.skipped === true, reason: result?.reason }
          : summarizeAfterthoughtResultForLog(result);
        host.logger.info(`plur1bus internal afterthought[${internalAgent}]: ${JSON.stringify(afterthoughtLog)}`);
        const afterthoughtReply = cronInternal
          // Der Gesprächs-Nachgedanke stellt selbst in die Sitzung zu; die
          // Cron-Antwort trägt dann keinen Text mehr.
          ? formatAfterthoughtCronReply(conversationHost ? { ...result, text: undefined } : result)
          : formatJsonCommandResult({ job: "afterthought", ...result });
        if (result?.skipped === true) {
          return jobCtx.skip(result.reason || "skipped", afterthoughtReply);
        }
        return afterthoughtReply;
      }
      if (subKey === "persona-evolve") {
        if ((cfg.personaVoice?.enabled ?? true) === false
          || !skillMinerEnabled
          || !isLlmRouteAvailable(personaVoiceLlmCfg)) {
          return jobCtx.skip("not_configured", formatJsonCommandResult({ job: "persona-evolve", skipped: true, reason: "not_configured" }));
        }
        const { evolvePersonaVoice } = await import("../../lib/persona-voice.js");
        // 7.12.38: 300 statt 200 — Heartbeat-Turns (~12/Woche je Agent)
        // stehen mit im Log und werden erst in evolvePersonaVoice gefiltert.
        const outcomes = readReplyOutcomeLog(commandCtx.workspaceDir, 300, { agentId: internalAgent });
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const result = await evolvePersonaVoice({
          workspaceDir: commandCtx.workspaceDir,
          outcomes,
          maxBullets: personaMaxBullets,
          minDaysBetween: personaEvolveMinDaysBetween,
          minOutcomes: personaEvolveMinOutcomes,
          llmCfg: withLlmCallContext(
            personaVoiceLlmCfg,
            internalAgent,
            "persona-voice",
            { runtimeLlm: sessionRuntime },
          ),
          callLlm: callCommandLlm,
        });
        host.logger.info(`plur1bus internal persona-evolve[${internalAgent}]: ${JSON.stringify(summarizePersonaResultForLog(result))}`);
        return formatJsonCommandResult({ job: "persona-evolve", ...result });
      }
      if (subKey === "reminder-dispatch") {
        const remindersCfg = cfg.reminders || {};
        const result = await pool.withDb(internalAgent, async (rawDb) => {
          await rawDb.init();
          return runReminderDispatch(rawDb, internalAgent, {
            logger: host.logger,
            workspaceDir: commandCtx.workspaceDir,
            workspaceKey: commandCtx?.workspaceKey || commandCtx?.workspaceDir || null,
            deliveryMode: remindersCfg.deliveryMode || "pending_only",
            webhookUrl: remindersCfg.webhookUrl ? resolveEnvVars(remindersCfg.webhookUrl) : null,
          });
        });
        host.logger.info(`plur1bus internal reminder-dispatch[${internalAgent}]: ${JSON.stringify(summarizeReminderResultForLog(result))}`);
        return formatJsonCommandResult({ job: "reminder-dispatch", ...result });
      }
      // 7.12.43: Nachmigration aelterer Episoden-Karten auf das aktuelle
      // Schema (mentioned, voice_speakers, Modell-Emotion). Baut jede
      // Episode der letzten N Tage aus ihren Turns neu, ersetzt die Karte
      // (nur Dateien mit genau dieser einen Episode) und haengt den
      // Datensatz mit derselben id an. `--days N` (Default 1), `--dry-run`.
      if (subKey === "episodes-rebuild") {
        if (!neoEnabled) {
          return jobCtx.skip("neo_disabled", formatJsonCommandResult({ job: "episodes-rebuild", skipped: true, reason: "neo_disabled" }));
        }
        const rebuildArgs = tokens.slice(2);
        const daysIdx = rebuildArgs.indexOf("--days");
        const rebuildDays = daysIdx >= 0 && Number.isFinite(Number(rebuildArgs[daysIdx + 1])) ? Math.max(0.05, Number(rebuildArgs[daysIdx + 1])) : 1;
        const rebuildDryRun = rebuildArgs.includes("--dry-run");
        const neoStore = getNeoStore(commandCtx, {}, "episodes-rebuild");
        const since = Date.now() - rebuildDays * 86400000;
        const episodes = neoStore.readEpisodes(2000, memoryCtx).filter((ep) => ep.agentId === internalAgent && new Date(ep.createdAt || ep.startTime || 0).getTime() >= since);
        const turnsById = new Map();
        const requester = neoRequester?.(commandCtx, {}) ?? { requesterAgentId: internalAgent };
        for (const turn of neoStore.readTurns(5000, requester)) if (turn?.id && turn.agentId === internalAgent) turnsById.set(String(turn.id), turn);
        const sessionRuntime = commandCtx?.runtimeContext?.llm;
        const rebuildLlmCfg = mergingEnabled ? withLlmCallContext(
          episodeExtractionLlmCfg,
          internalAgent,
          "episode-extraction",
          { runtimeLlm: sessionRuntime },
        ) : null;
        const hooksBefore = neoStore.readHooks();
        const openEpisodeState = hooksBefore?.agent_end?.openEpisode || null;
        const result = { job: "episodes-rebuild", days: rebuildDays, dryRun: rebuildDryRun, candidates: episodes.length, rebuilt: 0, cardsReplaced: 0, cardsAppended: 0, skippedNoTurns: 0, errors: [] };
        const allTurns = [...turnsById.values()].filter((t) => t?.role === "user" || t?.role === "assistant");
        result.byWindow = 0;
        for (const ep of episodes) {
          let turns = (Array.isArray(ep.memoryIds) ? ep.memoryIds : []).map((id) => turnsById.get(String(id))).filter(Boolean);
          if (turns.length === 0) {
            // Karten vor 7.12.44 tragen Turn-IDs, die es im Journal nie gab
            // (andere Identitaetsbasis) — ueber das Zeitfenster der Episode
            // finden sich dieselben Turns trotzdem.
            const from = new Date(ep.startTime || 0).getTime() - 2000;
            const to = new Date(ep.endTime || 0).getTime() + 2000;
            if (Number.isFinite(from) && Number.isFinite(to) && to > from) {
              turns = allTurns.filter((t) => { const ts = new Date(t.createdAt || 0).getTime(); return ts >= from && ts <= to; });
              if (turns.length > 0) result.byWindow += 1;
            }
          }
          if (turns.length === 0) { result.skippedNoTurns += 1; continue; }
          try {
            const rebuilt = await rebuildEpisode(ep, turns, {
              workspaceDir: commandCtx.workspaceDir,
              agentId: internalAgent,
              llmCfg: rebuildLlmCfg,
              callLlm,
            });
            if (!rebuilt) { result.skippedNoTurns += 1; continue; }
            result.rebuilt += 1;
            if (rebuildDryRun) continue;
            if (typeof neoStore.appendEpisodesAsync === "function") await neoStore.appendEpisodesAsync([rebuilt]);
            else neoStore.appendEpisodes([rebuilt]);
            if (commandCtx.workspaceDir) {
              const replacePath = findEpisodeCardPath(ep, commandCtx.workspaceDir);
              const written = writeEpisodeToVault(rebuilt, commandCtx.workspaceDir, { replacePath });
              if (written?.replaced) result.cardsReplaced += 1;
              else if (written?.written) result.cardsAppended += 1;
              if (written?.written && openEpisodeState && openEpisodeState.id === rebuilt.id) {
                neoStore.recordHook("agent_end", { openEpisode: { ...openEpisodeState, vaultPath: written.path, revision: rebuilt.revision } });
              }
            }
          } catch (rebuildErr) {
            result.errors.push(`${ep.id}: ${String(rebuildErr?.message || rebuildErr).slice(0, 120)}`);
          }
        }
        host.logger.info(`plur1bus internal episodes-rebuild[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult(result);
      }
      if (subKey === "gc-run") {
        const gcPolicy = cfg.gc || {};
        if (gcPolicy.enabled === false) {
          return jobCtx.skip("gc_disabled", formatJsonCommandResult({ job: "gc-run", skipped: true, reason: "gc_disabled" }));
        }
        const result = await runGcJob({
          baseDbPath,
          dbPool: pool,
          policy: gcPolicy,
          workspaceDir: commandCtx.workspaceDir,
          logger: host.logger,
        });
        host.logger.info(`plur1bus internal gc-run[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "gc-run", ...result });
      }
      // Wartungsgriff fuer die Neo-Embedding-Warteschlange. Bisher lief der
      // Drain ausschliesslich als Nebenjob nach jeder Erfassung, gedeckelt
      // auf maxItems und auf das, was vom Capture-Budget uebrig war. Kommt
      // mehr herein als abfliesst, holt er nie auf: am 09.09.2026 standen
      // fuer bernhardine knapp 3000 Eintraege offen, seit Wochen zwischen
      // 3000 und 4200 pendelnd. Ohne Vektor faellt der mit 0,75 gewichtete
      // Anteil der Neo-Bewertung auf null, der Datensatz rankt nur noch
      // ueber Token-Ueberlappung. Dieser Lauf nimmt sich die Warteschlange
      // am Stueck vor, bleibt aber unter dem RPC-Timeout (540s) und meldet
      // den Rest, damit man ihn bis pending=0 wiederholen kann.
      if (subKey === "embedding-drain") {
        if (!neoEnabled) {
          return jobCtx.skip("neo_disabled", formatJsonCommandResult({ job: "embedding-drain", skipped: true, reason: "neo_disabled" }));
        }
        const neoStore = getNeoStore(commandCtx, {}, "embedding-drain");
        const result = await neoStore.drainEmbeddingQueue({
          impact: neoEmbeddingDrainImpact,
          maxItems: NEO_MANUAL_DRAIN_MAX_ITEMS,
          deadlineMs: NEO_MANUAL_DRAIN_DEADLINE_MS,
          dimensions: vectorDim,
          embedder: (text) => embeddings.embed(text, { agentId: internalAgent }),
        });
        host.logger.info(`plur1bus internal embedding-drain[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "embedding-drain", ...result });
      }
      if (subKey === "supersession-scan") {
        const config = resolveSupersessionConfig(cfg.recall?.supersession);
        const skip = reason => jobCtx.skip(reason, formatJsonCommandResult({ job: subKey, skipped: true, reason }));
        if (config.mode === "off") return skip("disabled");
        if (!isLlmRouteAvailable(conflictResolutionLlmCfg)) return skip("no_llm_route");
        const namespace = pool.authoritativeRouteDescriptor(internalAgent).namespace ?? "";
        const result = await pool.withAuthoritativeReadDb(internalAgent, async (db) => {
          if (await db.init() === false || !db.table || !db.schemaFieldNames?.has("sourceMessageRole")) return null;
          return runSupersessionScan({
            baseDir: baseDbPath,
            agentId: internalAgent,
            namespace,
            memoryCtx: { workspaceAliases: memoryWorkspaceAliases },
            config,
            ...supersessionScanReads(db.table, db.schemaFieldNames),
            backfillAgents: () => openSupersessionBackfillAgents({
              baseDir: baseDbPath, agentId: internalAgent, namespace, backfill: config.backfill,
              scheduled: scheduledSupersessionAgents(host), logger: host.logger,
              hasBackfillRows: (agentId, window) => pool.withAuthoritativeReadDb(agentId, async db => {
                if (await db.init() === false || !db.table || !db.schemaFieldNames) return false;
                const reads = supersessionScanReads(db.table, db.schemaFieldNames);
                return reads.vectorSearchAvailable && await reads.hasBackfillRows(window, agentId);
              }),
            }),
            // Same model selection as background conflict resolution, separate
            // purpose and no cache: the free-form reason is deliberately discarded.
            complete: (messages, signal) => callLlmWithMetadata(messages, withLlmCallContext(
              { ...conflictResolutionLlmCfg, jsonMode: true, maxTokens: 320 },
              internalAgent, "supersession-judgment",
              { signal, runtimeLlm: commandCtx.runtimeContext?.llm },
            )),
            signal: jobCtx.signal,
            logger: host.logger,
          });
        });
        if (!result) return skip("no_eligible_store");
        host.logger.info?.(`plur1bus internal supersession-scan[${internalAgent}]: ${JSON.stringify(result)}`);
        if (result.skippedTables) {
          return jobCtx.skip(result.reason, formatJsonCommandResult({ job: subKey, skipped: true, ...result }));
        }
        return formatJsonCommandResult({ job: subKey, ...result });
      }
      if (subKey === "post-turn-refine") {
        // 7.18.14: arbeitet die von agent_end eingereihten Light-Traeume
        // und Episoden ab, ausserhalb jeder Turn-Identitaet
        // (openclaw/openclaw#162941). FIFO je Agent; ein Fehlschlag
        // haelt die Schlange an, weil spaetere Episoden auf dem
        // Zustand der frueheren aufbauen.
        if (!neoEnabled) {
          return jobCtx.skip("neo_disabled", formatJsonCommandResult({ job: "post-turn-refine", skipped: true, reason: "neo_disabled" }));
        }
        const { runLightDreamPostTurn, runEpisodePostTurn } = createPostTurnWorkers({
          embeddings,
          conversationInsightsLlmCfg,
          dreamNarrativeLlmCfg,
          dreamEchoLlmCfg,
          personaVoiceLlmCfg,
          skillMinerEnabled,
          mergingEnabled,
          experienceGate,
          callLlm,
          logger: host.logger,
          dreamNarrativeCfg,
          resolveTemperamentName,
          cfg,
          memoryWorkspaceAliases,
          baseDbPath,
          emotionalPool,
          episodeExtractionLlmCfg,
        });
        const refineResult = await drainPostTurnWork(baseDbPath, internalAgent, async (entry) => {
          if (entry?.agentId !== internalAgent || !Array.isArray(entry?.turns) || typeof entry?.neoWorkspaceKey !== "string") return false;
          const neoStore = createNeoStore(neoRoot, entry.neoWorkspaceKey, { hookAgentId: internalAgent });
          return pool.withDb(internalAgent, async (db) => {
            if (!db?.table && typeof db?.init === "function") await db.init();
            let ok = true;
            if (entry.lightDream) {
              const processedDreams = neoStore.readHooks()?.agent_end?.processedDreams || [];
              if (!processedDreams.includes(entry.digestHash)) {
                ok = (await runLightDreamPostTurn({
                  agentId: internalAgent,
                  ctx: entry.ctx || {},
                  neoStore,
                  db,
                  normalizedTurns: entry.turns,
                  digestHash: entry.digestHash,
                  processedDreams,
                })) === true;
              }
            }
            if (ok && entry.episodes) {
              const entryHooks = neoStore.readHooks();
              if (!(entryHooks?.agent_end?.processedEpisodes || []).includes(entry.digestHash)) {
                ok = (await runEpisodePostTurn({
                  agentId: internalAgent,
                  ctx: entry.ctx || {},
                  sessionKey: entry.sessionKey || "",
                  neoStore,
                  normalizedTurns: entry.turns,
                  digestHash: entry.digestHash,
                  hooks: entryHooks,
                })) === true;
              }
            }
            return ok;
          });
        }, { logger: host.logger, maxEntries: 10, budgetMs: 300_000 });
        host.logger.info(`plur1bus internal post-turn-refine[${internalAgent}]: ${JSON.stringify(refineResult)}`);
        return formatJsonCommandResult({ job: "post-turn-refine", ...refineResult });
      }
      if (subKey === "emotion-refine") {
        // Abschluss-Review, Important 6: emotion.t3 (die eigentliche
        // Tier-3-Emotionsklassifikation) und die Importance-Klärung
        // dieses Crons sind jetzt entkoppelt — beide teilen sich nur
        // den LLM-Call (lib/encoding-llm.js), nicht das Feature-Flag.
        // Ein abgeschaltetes emotion.t3 (oder ein zur
        // Registrierungszeit fehlender Provider unter
        // onlyWhenProviderAvailable) darf die Importance-Klärung
        // nicht mehr für immer einfrieren, solange irgendeine
        // nutzbare Route für den Encoding-Call existiert
        // (encodingCallLlm). Nur wenn wirklich kein Provider da ist,
        // wird übersprungen — dann aber mit Warnung und Pending-Zahl,
        // statt still.
        const refineStartedAt = Date.now();
        const result = await pool.withDb(internalAgent, async (agentDb) => {
          if (!agentDb?.table && typeof agentDb?.init === "function") await agentDb.init();
          const counts = { refined: 0, finalized: 0, failed: 0, poisoned: 0, deferred: 0, pending: 0, scanned: 0, deadlineHit: false, ms: 0 };
          if (!agentDb?.table || !agentDb.schemaFieldNames?.has("emotionStatus") || !agentDb.schemaFieldNames?.has("importanceStatus")) {
            return { ...counts, skipped: true, reason: "no_emotion_status_column" };
          }
          // pending_backfill bewusst ausgeschlossen: die rund 23.000 Bestandszeilen
          // gehören einem eigenen Batch-Skript, nicht diesem stündlichen Cron —
          // sonst entstünde eine LanceDB-Version je Zeile (siehe 13.09.2026).
          // 27.11.2026: eine leere Antwort (callFailed) kann eine tote Route
          // ODER eine verweigerte Zeile sein — OpenClaw löst eine
          // Claude-5.x-Verweigerung als text "" auf, nicht als Wurf. Nur eine
          // frische Zeile zählt zum Breaker; eine schon gescheiterte rückt
          // nach hinten und wartet EMOTION_REFINE_ROW_RETRY_MS ab, sonst
          // blockieren dieselben drei Zeilen am Kopf jeden Lauf.
          const rowFailures = emotionRefineRowFailures.get(internalAgent) || new Map();
          emotionRefineRowFailures.set(internalAgent, rowFailures);
          const pendingQuery = agentDb.table.query()
            .where(`emotionStatus = 'pending_t3' OR importanceStatus = '${IMPORTANCE_STATUS.PENDING}'`)
            .limit(EMOTION_REFINE_MAX_ROWS + 1 + rowFailures.size)
            .toArray();
          const rows = typeof agentDb._read === "function"
            ? await agentDb._read(pendingQuery, `emotion-refine.query:${internalAgent}`)
            : await withTimeout(pendingQuery, Math.min(30_000, EMOTION_REFINE_DEADLINE_MS || 30_000), `emotion-refine.query:${internalAgent}`);
          if (!encodingCallLlm) {
            counts.pending = rows.length;
            return { ...counts, skipped: true, reason: "no_llm_route" };
          }
          const freshRows = [];
          const retryRows = [];
          for (const row of rows) {
            const failure = rowFailures.get(String(row.id));
            if (!failure) {
              freshRows.push(row);
            } else {
              const backoffMs = failure.kind === "poisoned"
                ? EMOTION_REFINE_ROW_RETRY_MS * Math.min(16, 2 ** Math.max(0, (failure.count || 1) - 1))
                : EMOTION_REFINE_ROW_RETRY_MS;
              if (refineStartedAt - failure.at >= backoffMs) retryRows.push(row);
              else counts.deferred++;
            }
          }
          const batch = [...freshRows, ...retryRows].slice(0, EMOTION_REFINE_MAX_ROWS);
          counts.scanned = batch.length;
          let consecutiveFailures = 0;
          for (const row of batch) {
            if (Date.now() - refineStartedAt > EMOTION_REFINE_DEADLINE_MS) {
              counts.deadlineHit = true;
              break;
            }
            const status = String(row.status || "active");
            if (status !== "active") {
              // Ueberholte oder geloeschte Zeilen brauchen keinen LLM-Lauf,
              // sollen aber nicht bei jedem Lauf erneut gescannt werden — auf
              // beiden Statusspalten, sonst hängt die Zeile über die
              // importanceStatus-Bedingung des OR weiter im Scan.
              await agentDb.update(row.id, { emotionStatus: "final", importanceStatus: IMPORTANCE_STATUS.FINAL });
              counts.finalized++;
              continue;
            }
            // Ein Call klärt Emotion UND Bedeutung (Tier 3 ohnehin gelesen,
            // siehe lib/encoding-llm.js).
            const encoding = await classifyEncoding(String(row.text || "").slice(0, 2000), {
              agentId: internalAgent,
              callLlm: encodingCallLlm,
            });
            const patch = buildRefinePatch(row, encoding, Date.now(), { flashbulbEncodingEnabled });
            if (!patch) {
              // Provider-Ausfall oder unparsbare Antwort liefert ok:false, nie
              // einen geratenen Wert: Zeile bleibt pending, nächster Lauf
              // versucht es erneut.
              //
              // Abschluss-Review, Important 4: "die Route ist tot" und "diese
              // Zeile ist vergiftet" sind verschiedene Zustände. Nur ein
              // werfendes/leeres callLlm zählt zum Consecutive-Failure-Breaker
              // (Route tot, Lauf abbrechen statt Zeitbudget verheizen). Eine
              // Zeile, die das Modell zur Verweigerung bringt (unparsbare, aber
              // tatsächlich erhaltene Antwort), scheitert deterministisch und
              // dauerhaft an derselben Stelle — drei solcher Zeilen am Kopf der
              // Warteschlange dürfen den Breaker nicht auslösen, sonst wird
              // nichts dahinter je wieder bewertet. Sie wird einfach
              // übersprungen, separat gezählt, und beim nächsten Lauf erneut
              // versucht.
              const rowId = String(row.id);
              const existingFailure = rowFailures.get(rowId);
              if (encoding?.callFailed) {
                const knownFailure = Boolean(existingFailure);
                rowFailures.delete(rowId);
                rowFailures.set(rowId, { at: Date.now(), kind: "call_failed", count: (existingFailure?.count || 0) + 1 });
                while (rowFailures.size > EMOTION_REFINE_MAX_ROWS * 10) rowFailures.delete(rowFailures.keys().next().value);
                counts.failed++;
                if (!knownFailure && ++consecutiveFailures >= EMOTION_REFINE_MAX_CONSECUTIVE_FAILURES) break;
              } else {
                // Vergiftete Zeile (unparsbare Antwort / Modell-Verweigerung):
                // Breaker nicht auslösen, aber mit Backoff in rowFailures
                // parken, damit sie nicht jeden Stundentakt erneut verfeuert.
                rowFailures.delete(rowId);
                rowFailures.set(rowId, { at: Date.now(), kind: "poisoned", count: (existingFailure?.count || 0) + 1 });
                while (rowFailures.size > EMOTION_REFINE_MAX_ROWS * 10) rowFailures.delete(rowFailures.keys().next().value);
                counts.poisoned++;
              }
              continue;
            }
            consecutiveFailures = 0;
            rowFailures.delete(String(row.id));
            try {
              await agentDb.update(row.id, patch);
            } catch (updateError) {
              // 7.21.2: Tabelle noch ohne Spalte sensitivity (Migration läuft
              // beim ersten MemoryDB.init): ohne das Urteil erneut schreiben.
              if (!("sensitivity" in patch)) throw updateError;
              const { sensitivity: _s, sensitivitySource: _src, ...withoutSensitivity } = patch;
              await agentDb.update(row.id, withoutSensitivity);
            }
            counts.refined++;
          }
          counts.pending = Math.max(0, rows.length - counts.refined - counts.finalized);
          counts.ms = Date.now() - refineStartedAt;
          return counts;
        });
        if (result.reason === "no_llm_route") {
          // Sichtbar statt still (Important 6): eine wachsende Pending-
          // Warteschlange ohne LLM-Route ist sonst nur an einer
          // "importance: 0.5 für alles" über Wochen zu erahnen.
          host.logger.warn(`plur1bus internal emotion-refine[${internalAgent}]: kein LLM-Provider verfügbar — ${result.pending} Zeile(n) bleiben ohne Importance-Klärung pending`);
        } else {
          host.logger.info(`plur1bus internal emotion-refine[${internalAgent}]: ${JSON.stringify(result)}`);
        }
        const emotionReply = formatJsonCommandResult({ job: "emotion-refine", ...result });
        return result.skipped ? jobCtx.skip(result.reason, emotionReply) : emotionReply;
      }
      if (subKey === "feedback-report") {
        if (!commandCtx.workspaceDir) {
          return jobCtx.skip("no_workspace", formatJsonCommandResult({ job: "feedback-report", skipped: true, reason: "no_workspace" }));
        }
        const result = await runFeedbackAnalyzer(commandCtx.workspaceDir, internalAgent);
        host.logger.info(`plur1bus internal feedback-report[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "feedback-report", ...result });
      }
      if (subKey === "discover-semantic-links") {
        const semBridgeCfg = obsidianBridgeCfg || {};
        const lensEnabled = (cfg.semanticLens ?? cfg.recall?.semanticLens)?.enabled !== false
          && (!experienceGate || experienceGate.enabled(internalAgent, "semanticLens", true));
        const vaultEnabled = semBridgeCfg.enabled !== false
          && semBridgeCfg.graphLinks?.semanticDiscovery?.enabled !== false
          && (!experienceGate || experienceGate.enabled(internalAgent, "obsidianBridge", true));
        const workspaces = vaultEnabled ? selectSemanticDiscoveryWorkspaces(semBridgeCfg, internalAgent) : [];
        if (!workspaces.length && !lensEnabled) {
          return jobCtx.skip("no_workspace_for_agent", formatJsonCommandResult({ job: "discover-semantic-links", skipped: true, reason: "no_workspace_for_agent" }));
        }
        let totalProcessed = 0, totalSkipped = 0, totalUnchanged = 0, totalErrors = 0, totalBlocked = 0;
        let lens;
        if (lensEnabled) {
          try {
            if (memoryCtx?.agentId !== internalAgent) throw new Error("Missing semantic lens agent binding");
            lens = await pool.withDb(internalAgent, db => refreshAgentLens({ db, baseDbPath, requestContext: memoryCtx }));
            totalErrors += lens.errors;
          } catch (err) {
            host.logger.warn(`[discover-semantic-links] lens build failed: ${describeError(err)}`);
            lens = { written: false, reason: "error" };
            totalErrors++;
          }
        }
        for (const ws of workspaces) {
          try {
            const semVaultCfg = { ...semBridgeCfg, vaultPath: ws.path };
            const wsAgentId = ws.agentId || internalAgent;
            // Without a policy the discoverer is blocked by design.
            // The scheduled run is the operator's standing confirmation
            // of the semantic-discovery action (the feature gate and the
            // cron exist because they switched it on); receipt, apply
            // mode and allowWrite are still required by the policy.
            const mutationPolicy = obsidianServiceMutationPolicy(
              { ...ws, agentId: wsAgentId },
              { plan: ["semantic-discovery", "confirm"], actionConfirmed: true },
            );
            const semResult = await pool.withDb(wsAgentId, (wsDb) =>
              runSemanticDiscoveryBatches({
                db: wsDb,
                semVaultCfg,
                pool,
                logger: host.logger,
                defaultAgentId: wsAgentId,
                mutationPolicy,
                exportLens: false,
              }));
            host.logger.info(`plur1bus internal discover-semantic-links[${wsAgentId}]: ${JSON.stringify(semResult)}`);
            totalProcessed += semResult.processed;
            totalSkipped += semResult.skipped;
            totalUnchanged += semResult.unchanged;
            totalErrors += semResult.errors;
            if (semResult.blocked) totalBlocked++;
          } catch (err) {
            host.logger.warn(`[discover-semantic-links] workspace ${shortHash(ws.path)} failed: ${describeError(err)}`);
            totalErrors++;
          }
        }
        const reply = formatJsonCommandResult({ job: "discover-semantic-links", processed: totalProcessed, skipped: totalSkipped, unchanged: totalUnchanged, errors: totalErrors, blocked: totalBlocked, lens });
        return lens && (!lens.written || lens.errors) ? jobCtx.incomplete("lens_build_failed", reply) : reply;
      }
      if (subKey === "proactive-check") {
        if (!commandCtx.workspaceDir) {
          return jobCtx.skip("no_workspace", formatJsonCommandResult({ job: "proactive-check", skipped: true, reason: "no_workspace" }));
        }
        const neoStore = createNeoStore(neoRoot, rememberNeoWorkspace(commandCtx, {}));
        const result = await runProactiveCheck(neoStore, internalAgent, {
          workspaceDir: commandCtx.workspaceDir,
          workspaceKey: ctx.neoRequester?.(commandCtx, {})?.requesterWorkspaceKey || "",
          embedFn: async (text) => embeddings.embed(text, { agentId: commandCtx?.agentId || "default" }),
          logger: host.logger,
        });
        host.logger.info(`plur1bus internal proactive-check[${internalAgent}]: ${JSON.stringify(result)}`);
        return formatJsonCommandResult({ job: "proactive-check", ...result });
      }
      if (subKey === "meta-reflect") {
        if (!commandCtx.workspaceDir) {
          return jobCtx.skip("no_workspace", formatJsonCommandResult({ job: "meta-reflect", skipped: true, reason: "no_workspace" }));
        }
        const neoStore = createNeoStore(neoRoot, rememberNeoWorkspace(commandCtx, {}));
        const result = await runReflectionJob({
          store: neoStore,
          agentId: internalAgent,
          workspaceKey: ctx.neoRequester?.(commandCtx, {})?.requesterWorkspaceKey || "",
          workspaceDir: commandCtx.workspaceDir,
          logger: host.logger,
          llmReport: metaCognitionLlmReport,
        });
        host.logger.info(`plur1bus internal meta-reflect[${internalAgent}]: ${JSON.stringify(summarizeJobResultForLog(result))}`);
        return formatJsonCommandResult({ job: "meta-reflect", ...result });
      }

    throw new Error(`internal job ${name} has no branch`);
  };
}
