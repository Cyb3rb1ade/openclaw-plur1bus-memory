/**
 * engine/recall/assemble-prompt-context.js
 *
 * The per-turn recall assembly (was index.js:12261-13327): identity, Neo
 * window, embedding, merged namespace search, lanes, dedupe, and the six
 * named injection blocks under the global char cap. Host-neutral; everything
 * it needs arrives in the context object.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { resolveInside } from "../../lib/sql-safety.js";
import { join, resolve, sep } from "node:path";
import { throwIfAborted } from "../../lib/abort.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { filterAssociativeCandidates, filterPatternCandidates } from "../../lib/continuity-gate.js";
import { ContradictionDetector } from "../../lib/contradiction-detector.js";
import { runConversationReactivationRecall } from "../../lib/conversation-reactivation-recall.js";
import { inferEmotionalValenceAsync } from "../../lib/emotion.js";
import { configuredTemperament, extractMessageText, formatMoodFile } from "../../lib/emotional-state.js";
import { DEFAULT_MEMORY_DISPLAY_CHARS, planGlobalInjectBudget } from "../../lib/inject-budget.js";
import { InterpretationOverlayStore } from "../../lib/interpretation-overlay.js";
import { selectQueryMatchedExcerpt } from "../../lib/knowledge-lexical.js";
import { renderSkillProposalNudge } from "../../lib/jobs/skill-miner/nudge-renderer.js";
import { lastPresentationAgeMs, readProposalLedgers, recordPresentation } from "../../lib/jobs/skill-miner/proposal-writer.js";
import { withLlmCallContext } from "../../lib/llm-result-cache.js";
import { isLlmRouteAvailable } from "../../lib/llm-router.js";
import { createRetrievalLedgerEntry } from "../../lib/memory-dynamics.js";
import { resolveMemoryRequestContext } from "../../lib/memory-request-context.js";
import { buildMoodStyleDirective } from "../../lib/mood-style-directive.js";
import { dedupeNeoLanesAgainstTexts, filterNeoItemsAgainstTexts, formatNeoRecallContext } from "../../lib/neo-arch.js";
import { OPEN_THREADS_SHOWN_FILE, collectOpenThreads, formatOpenThreadsContext, normalizeTopic } from "../../lib/open-threads.js";
import { OverlayGenerator } from "../../lib/overlay-generator.js";
import { buildRemPartitions } from "../../lib/dreaming/rem-dream.js";
import { canUseForAutomation } from "../../lib/critical-review.js";
import { findBestPattern } from "../../lib/pattern-surface.js";
import { addTraceDecision, addTraceStoreDecision, attachTraceToMemory, createRecallDecisionTrace } from "../../lib/recall-decision-trace.js";
import { createRecallPhaseTimer, minProcessingFromRatio } from "../../lib/recall-phase-timer.js";

// 7.25.3: a recall that got its scheduler slot is guaranteed at least half of
// the soft budget as processing time (enough for vector search plus a
// reranker call at the 8 s default; the hard recallTimeoutMs still caps it).
const DEFAULT_SOFT_BUDGET_MIN_PROCESSING_RATIO = 0.5;
import { computeUseAssociative, createAutoRecallPolicy, createIncludedTextMatcher, normalizeMemorySessionKey, projectRecallEntry, resolveSessionEchoCutoff } from "../../lib/recall-pipeline.js";
import { cleanQueryForEmbedding, shortenAutoRecallQuery } from "../../lib/embedding-text.js";
import { collectRenderedMemoryIds, conflictIds, formatRelevantMemoriesContext, hasLinkMark, linkMarksOf, replacementIds, resolveFadedThreshold } from "../../lib/relevant-memory-context.js";
import { normalizeAdaptiveWidthConfig } from "../../lib/recall-adaptive-width.js";
import { deliverReminderNudge } from "../../lib/reminder-delivery.js";
import { createMinimalMaintenance } from "./minimal-maintenance.js";
import { readReplyOutcomeLog, recordPendingReplyOutcome, sessionKeyFrom } from "../../lib/reply-outcome-tracking.js";
import { resolveCompactedAt } from "../checkpoint/checkpoint-store.js";
import { emitEngineEvent } from "../events.js";
import { neoPreludeBudgetMs, readNeoPrelude, routeNeoLanes } from "./neo-prelude.js";
import { ABORTED, contextBlock, copyRecallResult, recallResult } from "./recall-result.js";
import { autoRecallParams, autoRecallPolicyOptionsFor } from "./recall-params.js";
import { decisionFilterFor } from "../../lib/decision-recall-filter.js";
import { isBackgroundTurn, shouldSkipAutoRecallForInternalTurn } from "../../lib/runtime-scheduler.js";
import { applyAuthoritativeSupersession, recordRenderedSupersession, resolveSupersessionConfig } from "../../lib/supersession-recall.js";
import { applySemanticLensToRecall } from "../../lib/semantic-lens-index.js";
import { consumePlur1busStartNotice, readPlur1busStartNotice } from "../../lib/setup/feature-profiles.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { buildTurnTimeContext } from "../../lib/temporal-context.js";
import { compressMemorySlotsForPrompt, generateSummary as libGenerateSummary, sliceUtf16Safe } from "../../lib/text-utils.js";
import { hourInTimeZone } from "../../lib/time-window.js";
import { describeError } from "../../lib/log-redact.js";
import { classifyRecallOrigin, formatRecallPhaseLine } from "../../lib/recall-phase-line.js";
import { buildContextPolicy, contextAllows, isSubagentCompletionTurn, verifyOwnerDirectChat } from "../../lib/recall-context.js";
import { groupQuoteMarks, ownerIdSet } from "../../lib/group-safety.js";

/**
 * Build the `before_prompt_build` recall handler from an already-resolved
 * engine context. Every binding the moved body closes over is destructured
 * once, here, at registration time.
 *
 * Every scheduled recall fills `RecallResult.timing = { phases, totalMs,
 * namespacePhases }` — `phases` is `phaseTimer.summary()`
 * (`lib/recall-phase-timer.js`), `totalMs` is `phaseTimer.elapsedMs()`, and
 * `namespacePhases` is the fine-grained per-namespace phase list collected
 * via `runMergedNamespaceRecall`'s `onNamespacePhases` callback (always, not
 * folded into the outer `phaseTimer` the scheduler's timeout log reads). A
 * `recall.completed` host event carries the same `timing` alongside
 * `agentId` and `degraded`, emitted once per scheduled recall right before
 * it returns.
 *
 * @param {Record<string, any>} ctx Engine context; see the destructuring below.
 * @returns {(event: Record<string, any>, hookCtx: Record<string, any>) => Promise<object>} A RecallResult (engine/recall/recall-result.js).
 */
export function createPromptContextAssembler(ctx) {
  const {
    MAX_PROMPT_REPLY_OUTCOME_READ_BYTES,
    NEO_EMBED_TIMEOUT,
    NEO_RECALL_PRELUDE_LOG_MS,
    automaticWorkspacePolicyDecision,
    buildMaintenanceNudges,
    canDispatchReminder,
    callLlm,
    cfg,
    checkpointStore = null,
    dbg,
    detectReactionsCapabilityCached,
    embeddingCleanTextCfg,
    embeddings,
    emotionalPool,
    jevEmotionRuntime,
    gcEnabled,
    getNeoStore,
    createOwnerBoundNeoStore,
    scheduleUserLedger,
    host,
    makeQuerySummarizer,
    markNeoRecallInjection,
    memoryTextContradictionLlmCfg,
    memoryWorkspaceAliases,
    mergingEnabled,
    namespaceLayout,
    neoEnabled,
    neoFormatOptions,
    neoGlobalRecall,
    neoPromptRecall,
    neoRequester,
    neoWorkerRuntime,
    normalizeBoundedRecallInteger,
    normalizedLlmErrorClass,
    overlayLlmCfg,
    personaDirectiveMaxChars,
    personaVoiceLlmCfg,
    pool,
    recallQueryLlmCfg,
    replyOutcomeDynamics,
    replyOutcomeEnabled,
    replyOutcomeMaxAssistantChars,
    replyOutcomeMaxMemoryIds,
    experienceGate = null,
    decisionFilter = null,
    reranker,
    resolveCommandLocaleRecall,
    resolveTurnPrincipal = null,
    runMergedNamespaceRecall,
    runMinimalBeforePromptMaintenance,
    runNeoGlobalSearch,
    runtimeScheduler,
    schicht15Enabled,
    semanticCompressionCfg,
    semanticLensCfg,
    baseDbPath,
    sharedMemoryPool,
    skillLedgerDirForAgent,
    skillMinerEnabled,
    softBudgetMs,
    summaryMaxWords,
    temporalContextEnabled,
    traceCfg,
    traceEnabled,
    traceInPrompt,
    warmRecallPath = null,
    workspacePolicyGuard,
    volatileStateAnnotationCfg,
    // 7.21.2: Herkunftsgewichtung, Vertraulichkeits-Urteile.
    contextWeightingCfg = null,
    sensitivityStore = null,
  } = ctx;

  // 7.21.1: recall.keywordFallback.enabled (Standard an).
  const keywordFallbackEnabled = cfg?.recall?.keywordFallback?.enabled !== false;
  // 7.21.1: recall.mergeTurnParts (Standard an).
  const softBudgetMinProcessingRatio = Number.isFinite(cfg?.recall?.softBudgetMinProcessingRatio)
    ? cfg.recall.softBudgetMinProcessingRatio
    : DEFAULT_SOFT_BUDGET_MIN_PROCESSING_RATIO;
  const mergeTurnPartsEnabled = cfg?.recall?.mergeTurnParts !== false;
  const supersessionCfg = resolveSupersessionConfig(cfg?.recall?.supersession);
  const maintainShortPrompt = createMinimalMaintenance({
    ...ctx, stateDir: host?.stateDir, owners: cfg?.recall?.contextWeighting?.owners, timeZone: cfg?.timezone,
  });

  return async function assemblePromptContext(event, hookCtx, opts = {}) {
    const assemblerEntryAt = Date.now();
    // RecallQuery.warmOnly (E5 Task 9): the read-only heavy path only. It
    // emits no event (every exit below goes through `emit`), neither reads
    // nor fills the recall cache, runs at background priority and skips the
    // reply-outcome kick; warm-recall-path.js lists what else it leaves out.
    const warmOnly = opts?.warmOnly === true;
    const emit = warmOnly ? () => {} : (name, payload) => emitEngineEvent(host, name, payload);
    const callerSignal = opts?.signal;
    if (!(callerSignal instanceof AbortSignal)) {
      const degraded = { reason: "invalid-query", capability: "recall", detail: "signal is required" };
      emit("recall.degraded", { agentId: hookCtx?.agentId || "default", degraded });
      return recallResult({ degraded });
    }
    if (callerSignal.aborted) {
      emit("recall.degraded", { agentId: hookCtx?.agentId || "default", degraded: ABORTED });
      return recallResult({ degraded: ABORTED });
    }
    // Never fall back to a full (writing) recall when no warm path is wired.
    if (warmOnly && typeof warmRecallPath !== "function") {
      return recallResult({ degraded: { reason: "warm-failed", capability: "recall", detail: "warm path unavailable" } });
    }
    // Blocks finished before the scheduled work completes. An aborted or
    // timed-out recall returns these (spec 3.2) instead of nothing.
    const completed = { neo: "", start: "" };
    const background = warmOnly || (opts.agentContext ? opts.agentContext.background === true : isBackgroundTurn(event, hookCtx));
    const skipInternalRecall = !warmOnly && (opts.agentContext ? opts.agentContext.origin !== "user" : shouldSkipAutoRecallForInternalTurn(event, hookCtx));
    if (hookCtx?.workspaceDir && !automaticWorkspacePolicyDecision(event, hookCtx).allowed) return recallResult();
    const agentIdForCache = hookCtx?.agentId || "default";
    const sessionKeyForCache = hookCtx?.sessionKey || event?.sessionKey || event?.sessionId || event?.runId || "";
    const promptForCache = !warmOnly && (skipInternalRecall || opts.memoryCtx)
      ? createHash("sha256").update(String(event?.prompt || "")).digest("hex")
      : "";
    // A caller-resolved memory context (Engine.recall) keys the cache by the
    // whole principal, never by agent + text alone: two principals asking
    // the same agent the same thing must never share a cached answer. The
    // OpenClaw hook resolves its principal inside the scheduler. Before
    // that proof, a session key alone must not select a cached answer.
    // A warm recall must not fill the cache (the next real recall would be
    // served its empty answer) nor be answered from it: "" is neither read
    // nor written by the scheduler.
    // Internal maintenance returns no memory blocks and has its own cache namespace.
    const cacheKey = warmOnly ? "" : skipInternalRecall
      ? `maintenance:${JSON.stringify([agentIdForCache, hookCtx?.workspaceDir, sessionKeyForCache, promptForCache])}`
      : opts.memoryCtx
      ? `principal:${JSON.stringify([
        opts.memoryCtx.agentId ?? agentIdForCache,
        opts.memoryCtx.workspaceIdentity ?? "",
        opts.memoryCtx.userPrincipal ?? "",
        opts.memoryCtx.channel ?? "",
        opts.memoryCtx.accountId ?? "",
        opts.memoryCtx.chatId ?? "",
        opts.memoryCtx.chatKind ?? "",
        opts.memoryCtx.trust ?? "",
        sessionKeyForCache,
        promptForCache,
      ])}`
      : "";
    // Honest timing (E5 Task 8): the clock runs from the caller's start
    // (`Engine.recall` entry) or, on the OpenClaw hook path, from here. So
    // `timing.totalMs` and the soft budget include the queue wait, principal
    // resolution, the neo prelude, the write-db lease and everything else
    // before the store read, not just the store read itself.
    const startedAt = Number.isFinite(opts.startedAt) ? opts.startedAt : Date.now();
    // 7.25.3: the soft budget keeps a minimum processing time from the
    // moment the recall gets its scheduler slot (queue wait no longer eats
    // the whole budget); the hard timeout still caps the total.
    // recall.softBudgetMinProcessingRatio 0 restores the old clock.
    const minProcessingMs = minProcessingFromRatio(softBudgetMs, softBudgetMinProcessingRatio);
    const phaseTimer = createRecallPhaseTimer({
      softBudgetMs,
      hardTimeoutMs: runtimeScheduler.config.recallTimeoutMs,
      logger: host.logger,
      startedAt,
      minProcessingMs,
      ...(minProcessingMs > 0 && typeof runtimeScheduler.noteSoftBudgetFallback === "function"
        ? { onSoftBudgetFallback: (info) => runtimeScheduler.noteSoftBudgetFallback(info) }
        : {}),
    });
    if (Number.isFinite(opts.startedAt)) phaseTimer.record("entry", assemblerEntryAt - opts.startedAt);
    const namespacePhases = [];
    // Content-free counts for the one-line phase log (lib/recall-phase-line.js).
    const recallCounts = { candidates: 0, promptEntries: 0 };
    // Set when the store section fails and the callback falls back to the
    // neo/start blocks (or nothing): the result reports it as degraded
    // instead of passing for a clean recall. Kept out of the returned value
    // so what the scheduler caches is unchanged.
    let innerFailure = null;
    let supplementRecall = null;
    let recordRenderedOutcome = null;
    // A hint counts as shown once it is part of the final text. The global cap can still drop
    // it, and a timed-out recall never delivers it.
    const presentations = [];
    const recordPresentations = async ({ blocks, capChars }) => {
      if (!presentations.length || callerSignal.aborted) return;
      const { text } = planGlobalInjectBudget({ blocks, maxChars: capChars });
      for (const { hint, isShown = (shown) => shown.includes(hint), record } of [...presentations]) {
        try {
          if (isShown(text)) await record();
        } catch (err) {
          host.logger.warn(`plur1bus-recall: code=presentation_record_failed ${describeError(err)}`);
        }
      }
    };
    const enqueuedAt = Date.now();
    const scheduledRecall = await runtimeScheduler.runRecall({
      background,
      cacheKey,
      // A reminder is authorized and consumed for the live turn only.
      cacheValue: (value) => {
        if (!Array.isArray(value?.blocks)) return value;
        return {
          ...value,
          blocks: value.blocks.map((block) => block.name === "reminder" ? contextBlock("reminder", "", false) : block),
        };
      },
      priority: background ? "low" : "normal",
      phaseTimer,
      signal: callerSignal,
    }, async (signal, timer) => {
    timer.record("queue", Date.now() - enqueuedAt);
    throwIfAborted(signal, "recall aborted");
    // P0-1: Interne/background Turns bekommen keine volle Recall-Injektion.
    if (skipInternalRecall) {
      return runMinimalBeforePromptMaintenance(event, hookCtx, { neoEnabled, gcEnabled });
    }
    // 7.12.30: Phasenzeiten des Vorlaufs (Identitaet, Neo-Fenster, Embedding,
    // globale Suche, Lanes). Der Host bricht den Hook nach 15 s ab; am
    // 09./10.09.2026 passierte das dutzendfach, ohne dass eine Logzeile den
    // Verbleib der Zeit zeigte.
    timer.start("prelude");
    // The warm path ends `prelude` itself (after its neo reads).
    if (warmOnly) return warmRecallPath(event, hookCtx, { signal, memoryCtx: opts.memoryCtx, timer });
    const recallPrelude = { startedAt: Date.now(), identityMs: 0, hookRecordMs: 0, windowMs: 0, embedMs: 0, embedTimedOut: false, globalMs: 0, lanesMs: 0 };
    const { memoryCtx } = opts.memoryCtx
      ? { memoryCtx: opts.memoryCtx }
      : resolveTurnPrincipal
        ? await resolveTurnPrincipal(event, hookCtx)
        : { memoryCtx: resolveMemoryRequestContext({
          agentId: hookCtx?.agentId,
          workspaceDir: hookCtx?.workspaceDir,
          channel: hookCtx?.messageProvider,
          chatId: hookCtx?.chatId,
          sessionKey: hookCtx?.sessionKey ?? event?.sessionKey,
          sessionId: hookCtx?.sessionId ?? event?.sessionId,
        }, { workspaceAliases: memoryWorkspaceAliases }) };
    if (!workspacePolicyGuard.automatic(memoryCtx).allowed) {
      timer.end("prelude");
      return undefined;
    }
    if (typeof event.prompt === "string" && event.prompt.length < 5 && event.prompt.trim()) {
      timer.end("prelude");
      return maintainShortPrompt(event, hookCtx, { memoryCtx, agentContext: opts.agentContext, signal, presentations });
    }
    // 7.21.2 (recall.contextWeighting): Herkunft und Vertraulichkeit. Ohne
    // erkennbaren Chat (CLI, Webchat, Engine ohne Sitzung) bleibt alles wie bisher.
    const contextPolicy = buildContextPolicy({
      contextWeightingCfg,
      sensitivityStore,
      sessionKey: hookCtx?.sessionKey || event?.sessionKey,
      memoryCtx,
      agentId: memoryCtx?.agentId || hookCtx?.agentId,
      owners: cfg?.recall?.contextWeighting?.owners,
      hostConfig: typeof host.config === "function" ? host.config() : null,
      // 7.21.3: heartbeat/cron and subagent completions have no inbound message.
      backgroundTurn: background || isSubagentCompletionTurn(event, hookCtx),
    });
    // 7.21.14: owner ids for the said-by marks of group statements; null = off.
    const groupSafetyOwnerIds = contextPolicy && contextPolicy.config?.groupSafety !== false
      ? ownerIdSet(contextPolicy.request.ownerPeerIds) : null;
    const contextCounts = { memories: null, neo: null, lens: 0, crr: 0 };
    let neoContext = "";
    let neoLanes = null;
    let neoGlobalIds = null;
    let neoInjectionKey = null;
    // 7.20.10: Pool und Optionen des Routings, damit nach der Dedupe gegen
    // den LanceDB-Block neu geroutet werden kann (keine Lücken).
    let neoRouteItems = null;
    let neoRouteOptions = null;
    if (neoEnabled) {
      // 7.12.27: Der Warm-up bei gateway_start erreicht nur die erste
      // Plugin-Instanz; Instanzen, die der Host spaeter je Agent anlegt,
      // trafen agent_end mit kaltem Worker (spawnMs 592 trotz Warm-up,
      // 10.09.2026 00:20). Der Recall laeuft vor agent_end — hier
      // anwerfen, ensureWorker ist idempotent.
      try { neoWorkerRuntime?.warmUp?.(); } catch (_) { /* best-effort */ }
      recallPrelude.identityMs = Date.now() - recallPrelude.startedAt;
      try {
        const injectionKey = markNeoRecallInjection(event, hookCtx);
        neoInjectionKey = injectionKey;
        const neoStore = getNeoStore(hookCtx, event);
        const requester = neoRequester(hookCtx, event);
        // 7.12.30: Hook-Zaehler ohne synchronen Lock (Atomics.wait bis 5 s
        // im Main-Thread); fire-and-forget, asynchron gewartet.
        const hookRecordStartedAt = Date.now();
        const hookMeta = {
          agentId: hookCtx?.agentId || "default",
          promptLength: event?.prompt?.length || 0,
          runner: event?.runner || event?.provider || "",
        };
        if (typeof neoStore.recordHookAsync === "function") {
          neoStore.recordHookAsync("before_prompt_build", hookMeta)
            .catch((hookErr) => host.logger.debug(`plur1bus-neo: before_prompt_build hook record skipped: ${describeError(hookErr)}`));
        } else {
          neoStore.recordHook("before_prompt_build", hookMeta);
        }
        recallPrelude.hookRecordMs = Date.now() - hookRecordStartedAt;
        if (injectionKey !== null && event?.prompt && event.prompt.length >= 5) {
          // 7.21.1: Der Neo-Vorlauf hat ein festes Teilbudget ab Beginn des
          // Recalls (höchstens neo.recall.global.embedTimeoutMs, höchstens ein
          // Viertel von runtime.recallTimeoutMs); danach geht es ohne ihn weiter.
          recallPrelude.budgetMs = neoPreludeBudgetMs(runtimeScheduler.config.recallTimeoutMs, neoGlobalRecall.embedTimeoutMs);
          const prelude = await readNeoPrelude({
            deadlineAt: startedAt + recallPrelude.budgetMs,
            neoStore,
            requester,
            prompt: event.prompt,
            embeddings,
            embedTimeoutMs: neoGlobalRecall.embedTimeoutMs,
            timeoutSymbol: NEO_EMBED_TIMEOUT,
            runNeoGlobalSearch,
            logger: host.logger,
            prelude: recallPrelude,
            embeddingQuery: shortenAutoRecallQuery(cleanQueryForEmbedding(event.prompt, embeddingCleanTextCfg)),
            sessionEcho: {
              sessionKey: normalizeMemorySessionKey(hookCtx?.sessionKey || event?.sessionKey),
              since: resolveSessionEchoCutoff(event?.messages, { now: Date.now() }).since,
            },
            neoPromptRecall,
            contextPolicy,
          });
          neoGlobalIds = prelude.neoGlobalIds;
          neoLanes = prelude.neoLanes;
          if (prelude.contextCounts) contextCounts.neo = prelude.contextCounts;
          neoRouteItems = prelude.neoItems;
          neoRouteOptions = prelude.routeOptions;
          const formatStartedAt = Date.now();
          neoContext = formatNeoRecallContext(neoLanes, neoFormatOptions(injectionKey));
          recallPrelude.lanesMs += Date.now() - formatStartedAt;
        }
      } catch (neoErr) {
        host.logger.warn(`plur1bus-neo: before_prompt_build recall failed: ${describeError(neoErr)}`);
      }
    }
    completed.neo = neoContext;
    {
      const preludeMs = Date.now() - recallPrelude.startedAt;
      const preludeLine = `plur1bus-neo: recall prelude total=${preludeMs}ms identity=${recallPrelude.identityMs}ms hookRecord=${recallPrelude.hookRecordMs}ms window=${recallPrelude.windowMs}ms embed=${recallPrelude.embedMs}ms${recallPrelude.embedTimedOut ? "(timeout)" : ""} global=${recallPrelude.globalMs}ms lanes=${recallPrelude.lanesMs}ms${recallPrelude.budgetMs ? ` budget=${recallPrelude.budgetMs}ms${recallPrelude.budgetExceeded ? "(exceeded)" : ""}` : ""} authenticated=${memoryCtx?.userPrincipal ? "yes" : "no"} agent=${hookCtx?.agentId || "default"}`;
      if (preludeMs >= NEO_RECALL_PRELUDE_LOG_MS) host.logger.info(preludeLine);
      else host.logger.debug(preludeLine);
    }
    timer.end("prelude");
    if (!event.prompt || event.prompt.length < 5) return neoContext ? recallResult({ blocks: [contextBlock("neo", neoContext, true)] }) : undefined;
    const reminderArgs = {
      event, hookCtx, memoryCtx, agentContext: opts.agentContext,
      hasInbound: typeof event.prompt === "string" && Boolean(event.prompt.trim()),
      agentId: memoryCtx.agentId, workspaceDir: hookCtx?.workspaceDir, workspaceKey: hookCtx?.workspaceDir || "default",
      owners: cfg?.recall?.contextWeighting?.owners,
      hostConfig: typeof host.config === "function" ? host.config() : null,
      logger: host.logger, signal, canDispatch: canDispatchReminder, timeZone: cfg?.timezone,
    };
    // Skip heavy LanceDB recall for internal dreaming/sleep magic messages —
    // these cron turns don't need memory context and the recall would block
    // the event loop for each workspace, causing lane timeouts.
    if (
      event.prompt === "__openclaw_memory_core_short_term_promotion_dream__" ||
      event.prompt === "__openclaw_memory_core_light_sleep__" ||
      event.prompt === "__openclaw_memory_core_rem_sleep__"
    ) { return neoContext ? recallResult({ blocks: [contextBlock("neo", neoContext, true)] }) : undefined; }
    throwIfAborted(signal, "recall aborted");
    const pendingStartNotice = readPlur1busStartNotice(host.stateDir);
    const startNoticeContext = pendingStartNotice
      ? `<plur1bus-start-notice>\n${pendingStartNotice}\n</plur1bus-start-notice>`
      : "";
    completed.start = startNoticeContext;
    if (startNoticeContext) {
      presentations.push({ hint: startNoticeContext, record: () => consumePlur1busStartNotice(host.stateDir, pendingStartNotice) });
    }
    const agentId = memoryCtx.agentId;
    // 7.26.0 Erlebnis-Stufe: je Agent und zur Laufzeit. Ohne Stufe liefert xp
    // den bisherigen Wert der Aufrufstelle unveraendert.
    const xp = (feature, current) => (experienceGate ? experienceGate.enabled(agentId, feature, current) : current);
    const mergingOn = xp("merging", mergingEnabled);
    const traceOn = xp("decisionTrace", traceEnabled);
    const skillMinerOn = xp("skillMiner", skillMinerEnabled);
    const schicht15On = xp("knowledgePromotion", schicht15Enabled);
    const temporalContextOn = xp("temporalContext", temporalContextEnabled);
    timer.start("setup");
    return pool.withWriteDb(agentId, (db) => withAccessReadDbs(
      pool,
      sharedMemoryPool,
      agentId,
      { ...memoryCtx, logger: host.logger },
      async (readDbs) => {
    // GC: purge expired memories (non-blocking, throttled on hot path)
    if (gcEnabled) {
      pool.withWriteDb(agentId, (maintenanceDb) => maintenanceDb.purgeExpiredThrottled(host.logger))
        .catch((gcErr) => {
          host.logger.warn(`memory-lancedb-namespaced: GC purge before recall failed: ${describeError(gcErr)}`);
        });
    }
    try {
      await db.init();
      // Init additional read namespaces in parallel (skip write-db instance — already inited above)
      const initResults = await Promise.all(readDbs.map(async (entry) => {
        const initialized = entry.db === db ? true : await entry.db.init();
        return initialized !== false && entry.db.table ? entry : null;
      }));
      readDbs = initResults.filter(Boolean);
      // v5.5.0 — Fast-Bernd IPC: merge pending voice turns + export state
      let voiceMessages = event.messages || [];
      if (hookCtx?.workspaceDir) {
        const pendingTurnsPath = join(hookCtx.workspaceDir, ".fast-bernd-pending-turns.jsonl");
        if (existsSync(pendingTurnsPath)) {
          try {
            const processingPath = join(hookCtx.workspaceDir, ".fast-bernd-pending-turns.processing.jsonl");
            renameSync(pendingTurnsPath, processingPath);
            const extraMessages = [];
            for (const line of readFileSync(processingPath, "utf8").trim().split("\n").filter(Boolean)) {
              try {
                const turn = JSON.parse(line);
                if (turn.user) extraMessages.push({ role: "user", content: turn.user });
                if (turn.assistant) extraMessages.push({ role: "assistant", content: turn.assistant });
              } catch (e) {
                dbg(e);
              }
            }
            unlinkSync(processingPath);
            if (extraMessages.length) voiceMessages = [...voiceMessages, ...extraMessages];
          } catch (e) {
            dbg(e);
          }
        }
      }
      const emoState = emotionalPool.get(agentId);
      // 7.19.0: Gehört die eingehende Stimmung dem unabhängigen Jev-Besitzer,
      // schreibt dieser Pfad nichts; ändert sich der Besitz unterwegs, bricht
      // er vor jedem Schreiben ab.
      const ownsLegacyMood = jevEmotionRuntime.captureLegacyOwnership(agentId);
      timer.start("emotion");
      legacyMood: if (ownsLegacyMood()) {
        emoState.configureTimedMood({ enabled: false });
        // Restart-Persistenz: Zustand einmalig aus der Datei zurücklesen,
        // Decay rechnet ab persistiertem lastUpdateAt weiter.
        if (hookCtx?.workspaceDir) {
          try { emoState.hydrateOnce(resolveInside(hookCtx.workspaceDir, ".emotional-state.json")); } catch (e) { dbg(e); }
        }
        // Stimmung aus dem aktuellen Turn via EmotionEngine (T1→T2→T3)
        // statt der alten Regex-Heuristik ableiten.
        try {
          const promptText = typeof event.prompt === "string" ? event.prompt.trim() : "";
          const lastUserText = promptText
            || extractMessageText([...voiceMessages].reverse().find((m) => m && m.role === "user")).trim();
          if (lastUserText.length >= 3) {
            const turnEmotion = await inferEmotionalValenceAsync(lastUserText.slice(0, 2000), "user", null, { agentId, signal, skipTier3: !xp("emotionTier3", true) });
            throwIfAborted(signal, "recall aborted");
            if (!ownsLegacyMood()) break legacyMood;
            emoState.applyEmotionScore(turnEmotion);
          } else {
            if (!ownsLegacyMood()) break legacyMood;
            emoState.updateFromMessages(voiceMessages);
          }
        } catch (e) {
          throwIfAborted(signal, "recall aborted");
          if (!ownsLegacyMood()) {
            dbg("legacy_mood_owner_changed");
            break legacyMood;
          }
          dbg(e);
          emoState.updateFromMessages(voiceMessages);
        }
        if (hookCtx?.workspaceDir) {
          try {
            throwIfAborted(signal, "recall aborted");
            if (!ownsLegacyMood()) break legacyMood;
            const moodNow = emoState.describeMood();
            throwIfAborted(signal, "recall aborted");
            if (!ownsLegacyMood()) break legacyMood;
            writeFileSync(resolveInside(hookCtx.workspaceDir, ".emotional-state.json"), JSON.stringify({ ...moodNow, agentId, ts: Date.now(), state: emoState.serializeState() }));
            throwIfAborted(signal, "recall aborted");
            if (!ownsLegacyMood()) break legacyMood;
            writeFileSync(resolveInside(hookCtx.workspaceDir, ".current-mood.txt"), formatMoodFile(moodNow, agentId));
          } catch (e) {
            throwIfAborted(signal, "recall aborted");
            dbg(e);
          }
        }
      }
      timer.start("setup");
      // v5.4.0 — Graph-Edges für assoziativen Spread laden
      let graphEdges = [];
      try {
        const neoStore = getNeoStore(hookCtx, event);
        graphEdges = neoStore.readGraphEdges(5_000, memoryCtx);
      } catch (_e) { dbg(_e); }
      // Inner Continuity Engine config (Phase 1)
      const continuityCfg = cfg.continuityEngine || {};
      const continuityEnabled = xp("continuityEngine", continuityCfg.enabled !== false);
      const assocCfg = continuityCfg.associativeRecall || {};
      const patternCfg = continuityCfg.patternSurfacing || {};
      const tasteCfg = continuityCfg.tasteGate || {};
      const overlayCfg = continuityCfg.overlays || {};
      const autoCreateOverlays = continuityEnabled && overlayCfg.autoCreateOnRecall === true;
      let overlayGenerator = null;
      const overlayIds = new Set();
      const overlayStore = continuityEnabled && overlayCfg.enabled !== false && hookCtx?.workspaceDir
        ? new InterpretationOverlayStore(hookCtx.workspaceDir, {
          memoryCtx, readableIds: () => overlayIds, sessionKey: hookCtx?.sessionKey || event?.sessionKey, contextPolicy,
        })
        : null;
      if (autoCreateOverlays && overlayStore && mergingOn && isLlmRouteAvailable(overlayLlmCfg)) {
        const overlayCallCfg = mergingOn ? withLlmCallContext(
          overlayLlmCfg,
          agentId,
          "continuity-overlay",
          { signal },
        ) : null;
        overlayGenerator = new OverlayGenerator({
          enabled: true,
          llm: overlayCallCfg ? (messages) => callLlm(messages, overlayCallCfg) : null,
          contradictionLlm: overlayCfg.autoResolveContradictions && overlayCallCfg
            ? async (messages) => callLlm(messages, overlayCallCfg)
            : null,
          autoResolveContradictions: overlayCfg.autoResolveContradictions ?? false,
          workspaceDir: hookCtx?.workspaceDir,
          confidenceThreshold: overlayCfg.confidenceThreshold ?? 0.7,
          maxPerSession: overlayCfg.maxPerSession ?? 3,
          provisionalByDefault: overlayCfg.provisionalByDefault ?? true,
          maxAgeDays: overlayCfg.maxAgeDays ?? 30,
          overlayStore,
          logger: host.logger,
        });
      }
      const useAssociative = computeUseAssociative(continuityEnabled, assocCfg);
      // P2 Recall Decision Trace
      let trace = traceOn
        ? createRecallDecisionTrace({
            query: event.prompt,
            mode: "auto-recall",
            maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
            maxCandidates: traceCfg.maxCandidates ?? 50,
          })
        : null;
      // 7.20.10: Regeln nur für den Auto-Recall — Echo der Anfrage und des
      // laufenden Gesprächs raus, Qualitätsgewicht. Die Grenze des
      // Kontexts kommt aus event.messages (letzte Kompaktierung, sonst 6 h).
      const autoRecallPolicyOptions = autoRecallPolicyOptionsFor(ctx, event, hookCtx);
      const autoRecallPolicy = createAutoRecallPolicy(autoRecallPolicyOptions);
      // v1.9.0 — komplette Pipeline aus shared module
      const _autoRecallBaseParams = autoRecallParams(ctx, {
        query: event.prompt,
        autoRecallPolicy: autoRecallPolicyOptions,
        timer,
        signal,
        workspaceDir: hookCtx?.workspaceDir,
        workspaceKey: hookCtx?.workspaceKey || hookCtx?.workspaceDir || null,
        agentId,
        memoryCtx,
        graphEdges,
        emotionalState: emotionalPool.get(agentId),
        decisionTrace: trace,
        useAssociative,
        assocCfg,
        querySummarizer: makeQuerySummarizer(
          mergingOn ? recallQueryLlmCfg : null,
          host.logger,
          agentId,
          { agentId, signal },
        ),
        retrievalLogger: (ledgerInfo) => {
          try {
            const neoStore = getNeoStore(hookCtx, event);
            neoStore.appendRetrievalLedger([createRetrievalLedgerEntry({
              ...ledgerInfo,
              sessionId: memoryCtx?.sessionId || memoryCtx?.sessionKey,
              timestamp: Date.now(),
            })]);
          } catch (_e) { dbg(_e); }
        },
        // 7.21.1: Der Anfragevektor darf nicht das ganze Budget kosten. Kommt
        // er nicht rechtzeitig, sucht die Pipeline nach Schlüsselwort und
        // jüngsten Einträgen (recall.keywordFallback, Standard an).
        keywordFallback: keywordFallbackEnabled,
        embedDeadlineAt: keywordFallbackEnabled
          ? recallEmbedDeadline({
            startedAt,
            recallTimeoutMs: runtimeScheduler.config.recallTimeoutMs,
            embedKnownSlow: recallPrelude.embedTimedOut === true || recallPrelude.budgetExceeded === true,
          })
          : null,
        // 7.21.2: Herkunftsgewichtung des Erinnerungsblocks (namespace-recall).
        contextPolicy,
      });
      const feedbackTargets = new Map();
      _autoRecallBaseParams.feedbackTargets = feedbackTargets;
      _autoRecallBaseParams.createOwnerBoundNeoStore = createOwnerBoundNeoStore;
      _autoRecallBaseParams.scheduleUserLedger = scheduleUserLedger;
      const rCfg = cfg.recall || {};
      if (rCfg.scopeArm) _autoRecallBaseParams.scopeArm = rCfg.scopeArm;
      if (rCfg.neighborExpansion) _autoRecallBaseParams.neighborExpansion = rCfg.neighborExpansion;
      if (Number.isFinite(rCfg.temporalSoftBoost)) _autoRecallBaseParams.temporalSoftBoost = rCfg.temporalSoftBoost;
      if (neoEnabled) _autoRecallBaseParams.neoStore = getNeoStore(hookCtx, event);
      // 7.26.2: Recall-Filter (Standard an; nie im Warm-Recall, der diesen Pfad nicht setzt).
      const decisionFilterParams = decisionFilterFor({ recallCfg: rCfg, experienceGate, agentId, runtime: decisionFilter, surface: "auto" });
      if (decisionFilterParams) _autoRecallBaseParams.decisionFilter = decisionFilterParams;
      const { canonical: canonicalHits, memories: ordered, trace: pipelineTrace, degraded: identityDegraded, fallback: recallFallback, contextCounts: memoryContextCounts, adaptiveWidth: adaptiveWidthResult } = await runMergedNamespaceRecall(
        readDbs,
        _autoRecallBaseParams,
        trace,
        timer,
        {
          strictReadErrors: namespaceLayout.recallReadNamespaces.length > 1,
          onNamespacePhases: (namespace, completed) => {
            for (const entry of completed) namespacePhases.push({ namespace, phase: entry.phase, ms: entry.ms });
          },
        },
      );
      timer.start("finish");
      trace = pipelineTrace || trace;
      if (identityDegraded) innerFailure = identityDegraded;
      if (memoryContextCounts) contextCounts.memories = memoryContextCounts;
      if (recallFallback && !innerFailure) {
        innerFailure = { reason: "embedding-unavailable", capability: "recall", detail: `keyword/recent fallback (${recallFallback.reason})` };
      }

      host.logger.info?.(`memory-lancedb-namespaced: injecting ${ordered.length} memories + ${canonicalHits.length} canonical for agent=${agentId || "default"}${recallFallback ? ` (keyword/recent fallback: ${recallFallback.reason})` : reranker ? " (reranked)" : ""}`);

      const items = [];
      for (const c of canonicalHits) {
        const head = sliceUtf16Safe(c.heading.replace(/\s+/g, " "), 0, 80);
        const snippet = c.excerpt ?? libGenerateSummary(c.text.replace(/^#+\s+.+\n/, "").trim(), 60);
        // Canonical-Sections haben kein eigenes createdAt — als Alter dient die
        // mtime von KNOWLEDGE.md. `authoritative` nimmt sie vom Operational-Guard
        // aus: kanonische Docs sind die Referenz, gegen die verifiziert wird.
        const item = {
          id: `canonical:${head}`,
          category: "canonical",
          source: "knowledge",
          display: `${head} — ${snippet}`,
          createdAt: c.mtimeMs ?? 0,
          authoritative: true,
        };
        if (traceOn) {
          attachTraceToMemory(item, { sourceStage: "canonical", score: c.score, reason: "canonical KNOWLEDGE.md hit" });
        }
        items.push(item);
      }
      const entryById = new Map();
      const recallPromptItem = (r) => {
        if (r?.entry?.id) entryById.set(r.entry.id, r.entry);
        const sourceStage = r.source === "graph" || r.source === "both" ? "graph" : "vector";
        const item = {
          id: r.entry.id,
          category: r.entry.category,
          source: r.entry.origin || "dm",
          display: r.entry.summary || libGenerateSummary(r.entry.text, summaryMaxWords),
          // 7.18.16: gespeicherter Volltext fuer die Spitzentreffer und die
          // truncated-Markierung im Prompt.
          fullText: typeof r.entry.text === "string" ? r.entry.text : "",
          memoryStrength: r.entry.memoryStrength ?? 1.0,
          graphSource: r.source,
          depth: r.depth,
          relevanceScore: Number.isFinite(r.rerankScore) ? r.rerankScore : r.score,
          groupTitle: r.entry.groupTitle || "",
          sessionKey: r.entry.sessionKey || "",
          versionNumber: r.entry.versionNumber ?? 1,
          previousVersion: r.entry.previousVersion || "",
          supersededBy: r.entry.supersededBy || "",
          updateSource: r.entry.updateSource || "",
          updateEvidence: r.entry.updateEvidence || "",
          reconsolidationConfidence: r.entry.reconsolidationConfidence ?? 0.0,
          status: r.entry.status || "active",
          versionCreatedAt: r.entry.versionCreatedAt ?? r.entry.createdAt ?? 0,
          createdAt: r.entry.createdAt ?? 0,
          updatedAt: r.entry.updatedAt ?? undefined,
          lastRetrievedAt: r.entry.lastRetrievedAt ?? undefined,
          memoryClass: r.entry.memoryClass || "standard",
          validFrom: r.entry.validFrom ?? 0,
          validUntil: r.entry.validUntil ?? 0,
          epistemicStatus: r.entry.epistemicStatus,
          ...linkMarksOf(r),
          ...groupQuoteMarks(r.entry, groupSafetyOwnerIds),
        };
        if (traceOn && !String(r.source || "").startsWith("supersession")) {
          attachTraceToMemory(item, {
            sourceStage,
            score: r.score,
            graphSource: r.source,
            reason: sourceStage === "graph" ? "associative graph" : "vector recall",
          });
        }
        return item;
      };
      for (const r of ordered) items.push(recallPromptItem(r));
      recallCounts.candidates = items.length;

      const semanticLensResult = (ordered.length === 0 && canonicalHits.length === 0 || !xp("semanticLens", true))
        ? { lensMemories: [] }
        : await applySemanticLensToRecall(ordered, {
          semanticLens: semanticLensCfg,
          baseDbPath,
          requestContext: memoryCtx,
          contextWeighting: contextPolicy?.config,
          contextRequest: contextPolicy?.request,
          exclusionReason: autoRecallPolicy?.exclusionReason,
          workspaceDir: hookCtx?.workspaceDir,
          logger: host.logger,
          getMemoriesByIds: (memoryIds) => db.getByIds(memoryIds),
          admitMemory: (memory) => {
            // Authorize the raw ownership tuple before Lens projection or quotas.
            if (!checkAccess(memoryCtx, memory).allowed) return false;
            // 7.21.2: fremde vertrauliche/unklassifizierte Einträge nicht über die Linse.
            if (contextPolicy && !contextAllows(memory, contextPolicy)) { contextCounts.lens++; return false; }
            if (!feedbackTargets.has(memory.id)) {
              const partition = buildRemPartitions(memoryCtx).find(p => p.scope === (memory.scope || "agent-private"));
              if (partition) feedbackTargets.set(memory.id, { partition: partition.key, local: partition.scope !== "agent-private" });
            }
            return true;
          },
        });
      // 7.20.10: kein Echo über die Linse (gleiche Regeln wie der Auto-Recall).
      const semanticLensItems = semanticLensResult.lensMemories.map((r) => ({
        id: r.entry.id,
        category: r.entry.category,
        source: "semantic-lens",
        ...groupQuoteMarks(r.entry, groupSafetyOwnerIds),
        display: r.entry.summary || libGenerateSummary(r.entry.text || "", summaryMaxWords),
        memoryClass: r.entry.memoryClass || "standard",
        memoryStrength: r.entry.memoryStrength ?? 1.0,
        relevanceScore: r.score,
        versionNumber: r.entry.versionNumber ?? 1,
        supersededBy: r.entry.supersededBy || "",
        updateSource: r.entry.updateSource || "",
        status: r.entry.status || "active",
        versionCreatedAt: r.entry.versionCreatedAt ?? r.entry.createdAt ?? 0,
        // Ohne diese drei Felder rendert jeder Lens-Treffer age="unknown",
        // obwohl r.entry die Zeitstempel trägt (siehe Vektor-Mapping oben).
        createdAt: r.entry.createdAt ?? 0,
        updatedAt: r.entry.updatedAt ?? undefined,
        lastRetrievedAt: r.entry.lastRetrievedAt ?? undefined,
        validFrom: r.entry.validFrom ?? 0,
        validUntil: r.entry.validUntil ?? 0,
        epistemicStatus: r.entry.epistemicStatus,
      }));
      if (semanticLensItems.length > 0) {
        host.logger.info?.(`memory-lancedb-namespaced: semantic lens added ${semanticLensItems.length} memories for agent=${agentId || "default"}`);
      }

      // Inner Continuity Engine: taste gate + pattern surfacing
      let associativeItems = items;
      let matchedPattern = null;
      const sessionState = {}; // per-recall session state
      const tasteEnabled = tasteCfg.enabled !== false;
      if (continuityEnabled) {
        if (tasteEnabled) {
          associativeItems = filterAssociativeCandidates(items, {
            maxAssociations: tasteCfg.maxAssociationsPerSession ?? 1,
            assocThreshold: assocCfg.assocThreshold ?? 0.75,
            sessionState,
            decisionTrace: traceOn ? trace : null,
          });
        }

        // A summary may quote members absent from this recall. Overlap
        // cannot authorize them, including in the legacy hook workspace.
        if (patternCfg.enabled !== false && verifyOwnerDirectChat({
          memoryCtx, agentId, sessionKey: hookCtx?.sessionKey || event?.sessionKey,
          owners: cfg?.recall?.contextWeighting?.owners,
          hostConfig: typeof host.config === "function" ? host.config() : null,
        }) === true) {
          try {
            const stores = [getNeoStore(hookCtx, event)];
            if (createOwnerBoundNeoStore) {
              for (const partition of buildRemPartitions(memoryCtx)) {
                stores.push(createOwnerBoundNeoStore(partition));
              }
            }
            const patternRecords = stores.flatMap(store => store.readPatterns(100, memoryCtx));
            matchedPattern = await findBestPattern({
              recentMemoryIds: ordered.filter(r => canUseForAutomation(r.entry)).map(r => r.entry.id),
              threshold: patternCfg.patternThreshold ?? 0.7,
              patternRecords: patternRecords.filter(canUseForAutomation),
            });
            if (tasteEnabled) {
              const emotionalState = emotionalPool.get(agentId);
              const currentRegister = emotionalState?.describeMood?.().dominant || null;
              matchedPattern = filterPatternCandidates(matchedPattern, {
                maxPatterns: patternCfg.maxPerSession ?? tasteCfg.maxPatternsPerSession ?? 1,
                currentRegister,
                sessionState,
                decisionTrace: traceOn ? trace : null,
              });
            }
          } catch (e) {
            host.logger.warn?.(`continuity-engine: pattern surfacing failed: ${describeError(e)}`);
            matchedPattern = null;
          }
        }
      }

      // Inner Continuity Engine: interpretation overlays
      let overlays = [];
      if (overlayStore && associativeItems.length) {
        // Only actual memory cards that survived this turn's ACL and chat filters.
        for (const { entry } of ordered) overlayIds.add(entry.id);
        const targetIds = associativeItems.map((item) => item.id).filter(id => overlayIds.has(id));
        try {
          if (targetIds.length) overlays = await overlayStore.loadForTargets(targetIds, overlayCfg.maxAgeDays ?? 30);
        } catch (e) {
          host.logger.warn?.(`continuity-engine: overlay load failed: ${describeError(e)}`);
        }
        // Enrich loaded overlays with contradiction flags from persisted records.
        // Skip the second disk read when no target overlays were found.
        if (overlays.length > 0) {
          try {
            const detector = new ContradictionDetector({ workspaceDir: hookCtx.workspaceDir });
            const activeIds = new Set(
              overlays
                .filter((o) => o && o.status !== "provisional" && o.status !== "superseded" && o.status !== "disabled")
                .map((o) => o.id)
                .filter(Boolean),
            );
            await detector.flagContradictoryOverlays(overlays, activeIds);
            if (traceOn && trace) {
              for (const ov of overlays) {
                if (ov.contradiction) {
                  addTraceDecision(trace, {
                    memoryId: ov.targetMemoryId || ov.id,
                    action: "rejection",
                    stage: "overlay-contradiction",
                    reason: "contradiction_detected",
                  });
                }
              }
            }
          } catch (e) {
            host.logger.warn?.(`continuity-engine: contradiction enrichment failed: ${describeError(e)}`);
          }
        }
        if (autoCreateOverlays && overlayGenerator && overlayStore) {
          const emotionalState = emotionalPool.get(agentId);
          const currentRegister = emotionalState?.describeMood?.().dominant || null;
          const overlaySessionState = sessionState && typeof sessionState === "object" ? sessionState : {};
          for (const item of associativeItems) {
            if (!item.id || String(item.id).startsWith("canonical:")) continue;
            const memory = ordered.find(r => r.entry.id === item.id)?.entry;
            if (!memory) continue;
            try {
              const newOverlay = await overlayGenerator.generate({
                memory,
                relevanceScore: item.relevanceScore ?? 0,
                currentRegister,
                conversationContext: event.prompt,
                triggerMemoryIds: [item.id],
                sessionState: overlaySessionState,
                signal,
              });
              throwIfAborted(signal, "recall aborted");
              if (newOverlay) {
                throwIfAborted(signal, "recall aborted");
                const written = await overlayStore.append(newOverlay, 7, { signal });
                throwIfAborted(signal, "recall aborted");
                if (written && newOverlay.autoContradiction) {
                  try {
                    const detector = new ContradictionDetector({ workspaceDir: hookCtx?.workspaceDir });
                    throwIfAborted(signal, "recall aborted");
                    await detector.persistContradiction(newOverlay.autoContradiction, { signal });
                    throwIfAborted(signal, "recall aborted");
                  } catch (e) {
                    throwIfAborted(signal, "recall aborted");
                    host.logger.warn?.(`continuity-engine: contradiction audit append failed: ${describeError(e)}`);
                  }
                }
                if (written) overlays.push(newOverlay);
              }
            } catch (e) {
              throwIfAborted(signal, "recall aborted");
              host.logger.warn?.(`continuity-engine: overlay generation failed: ${describeError(e)}`);
            }
          }
        }
      }

      // K1-06: detect contradictory factual memories among recalled items.
      let memoryTextContradictions = [];
      const contraCfg = cfg?.continuityEngine?.contradictionDetection || {};
      if (contraCfg.enabled === true && hookCtx?.workspaceDir) {
        try {
          const memoryContradictionCallCfg = mergingOn ? withLlmCallContext(
            memoryTextContradictionLlmCfg,
            agentId,
            "memory-text-contradiction",
            { signal },
          ) : null;
          const llm = memoryContradictionCallCfg
            ? (messages) => callLlm(messages, memoryContradictionCallCfg)
            : null;
          const detector = new ContradictionDetector({
            llm,
            workspaceDir: hookCtx.workspaceDir,
            logger: host.logger,
          });
          memoryTextContradictions = await detector.findMemoryTextContradictions(associativeItems, {
            maxPairs: contraCfg.maxPairsPerRecall ?? 20,
            signal,
          });
          throwIfAborted(signal, "recall aborted");
        } catch (e) {
          throwIfAborted(signal, "recall aborted");
          host.logger.warn(`continuity-engine: memory-text contradiction detection failed: ${describeError(e)}`);
        }
      }
      const contradictionPairs = [];
      if (memoryTextContradictions.length > 0) {
        const { resolveContradictionWinner } = await import("../../lib/memory-text-contradiction.js");
        const byId = new Map(associativeItems.map((m) => [m.id, m]));
        for (const rec of memoryTextContradictions) {
          const a = byId.get(rec.memoryA);
          const b = byId.get(rec.memoryB);
          if (!a || !b) continue;
          const winner = resolveContradictionWinner(a, b);
          const loser = winner.id === a.id ? b : a;
          contradictionPairs.push({ winner, loser });
          if (traceOn && trace) {
            addTraceStoreDecision(trace, {
              action: "superseded",
              memoryId: loser.id,
              relatedMemoryId: winner.id,
              reason: "memory-text contradiction winner",
              score: null,
            });
          }
          if (!loser.supersededBy) {
            loser.supersededBy = winner.id;
            loser.status = "superseded-in-context";
          }
        }
        try {
          const detector = new ContradictionDetector({ workspaceDir: hookCtx.workspaceDir, logger: host.logger });
          for (const rec of memoryTextContradictions) {
            throwIfAborted(signal, "recall aborted");
            await detector.persistContradiction({
              targetMemoryId: rec.memoryA,
              overlayA: rec.memoryA,
              overlayB: rec.memoryB,
              descriptionA: rec.descriptionA,
              descriptionB: rec.descriptionB,
            }, { signal });
            throwIfAborted(signal, "recall aborted");
            await detector.persistContradiction({
              targetMemoryId: rec.memoryB,
              overlayA: rec.memoryA,
              overlayB: rec.memoryB,
              descriptionA: rec.descriptionA,
              descriptionB: rec.descriptionB,
            }, { signal });
            throwIfAborted(signal, "recall aborted");
          }
        } catch (e) {
          throwIfAborted(signal, "recall aborted");
          host.logger.warn(`continuity-engine: failed to persist memory-text contradictions: ${describeError(e)}`);
        }
      }

      let contradictionDisclosureContext = null;
      try {
        const { formatContradictionDisclosure } = await import("../../lib/contradiction-disclosure.js");
        const cdEnabled = xp("contradictionDisclosure", cfg.contradictionDisclosure?.enabled !== false);
        contradictionDisclosureContext = formatContradictionDisclosure(contradictionPairs, { enabled: cdEnabled });
      } catch (_) { /* fail-open */ }

      let reactivationContext = "";
      let reactivationAdditions = [];
      const crrCfg = cfg.conversationReactivationRecall || {};
      if (xp("conversationReactivationRecall", crrCfg.enabled !== false)) {
        const crrController = new AbortController();
        const crrBudget = crrTimeoutMs(crrCfg);
        let crrTimer;
        let recordCrrRun = null;
        try {
          const baseRecallIds = new Set(associativeItems.map(i => i.id));
          const isIncluded = createIncludedTextMatcher([
            ...ordered.map(r => r.entry),
            ...semanticLensResult.lensMemories.map(r => projectRecallEntry(r.entry)),
          ]);
          const baseRecallTopScore = associativeItems[0]?.relevanceScore
            ?? ordered[0]?.score
            ?? 0;
          const neoStore = getNeoStore(hookCtx, event);
          const isReactivatable = (memory) => {
            if (!memory || !checkAccess(memoryCtx, memory).allowed) return false;
            // 7.20.10: CRR holt über den Graphen nach, was nicht in
            // baseRecallIds steht — dazu gehörten die Echos, die der
            // Auto-Recall gerade entfernt hat.
            if (autoRecallPolicy?.exclusionReason(memory)) return false;
            if (isIncluded(projectRecallEntry(memory))) return false;
            // 7.21.2: auch CRR holt nichts Fremdes, Vertrauliches nach.
            if (contextPolicy && !contextAllows(memory, contextPolicy)) { contextCounts.crr++; return false; }
            return true;
          };
          const crrResult = await Promise.race([
            runConversationReactivationRecall({
              prompt: event.prompt,
              messageText: event.prompt,
              baseRecallIds,
              additionalRecallIds: [
                ...semanticLensItems.map(item => item.id),
                ...ordered.flatMap(r => r.entry.mergedTurnPartIds ?? []),
              ],
              contextRequest: contextPolicy?.request,
              signal: AbortSignal.any([signal, crrController.signal]),
              deadlineAt: Date.now() + crrBudget,
              baseRecallTopScore,
              workspaceDir: hookCtx?.workspaceDir,
              baseDbPath,
              neoStore,
              graphEdges,
              cfg: crrCfg,
              contextWeighting: contextPolicy?.config,
              agentId,
              sessionKey: hookCtx?.sessionKey || event?.sessionKey || event?.sessionId || event?.runId || "",
              now: Date.now(),
              logger: host.logger,
              compactedAt: resolveCompactedAt({ event, hookCtx, store: checkpointStore, agentId }),
              requestContext: memoryCtx,
              getMemoryById: async (memoryId) => {
                if (signal.aborted || crrController.signal.aborted) return null;
                const memory = (await db.getByIds([memoryId])).get(memoryId);
                return isReactivatable(memory) ? memory : null;
              },
              getFadedMemoriesByIds: async (memoryIds) => {
                const rows = await db.getByIds(memoryIds);
                if (signal.aborted || crrController.signal.aborted) return new Map();
                return new Map([...rows].filter(([, memory]) => isReactivatable(memory)));
              },
              decisionTrace: traceOn ? trace : null,
              onRun: (record) => { recordCrrRun = record; },
            }),
            new Promise((_, reject) => {
              crrTimer = setTimeout(() => {
                crrController.abort();
                reject(new Error("crr_timeout"));
              }, crrBudget);
            }),
          ]);
          reactivationContext = crrResult?.context || "";
          reactivationAdditions = crrResult?.additions || [];
          if (recordCrrRun) {
            const additions = reactivationAdditions;
            presentations.push({ isShown: (text) => collectRenderedMemoryIds(text, additions).size > 0, record: recordCrrRun });
          }
          if (traceOn && crrResult?.trace) {
            trace = crrResult.trace;
          }
        } catch (crrErr) {
          host.logger.warn?.(`conversation-reactivation-recall: ${describeError(crrErr)}`);
        } finally {
          clearTimeout(crrTimer);
        }
      }

      const recallCfg = cfg.recall || {};
      const nowMs = Date.now();

      // Only a delivered, budgeted result may become a feedback target.
      if (xp("replyOutcomeTracking", replyOutcomeEnabled) && hookCtx?.workspaceDir && event?.prompt && !skipInternalRecall) {
        recordRenderedOutcome = ({ blocks, capChars }) => {
          const { text } = planGlobalInjectBudget({ blocks, maxChars: capChars });
          const rendered = collectRenderedMemoryIds(text, [...associativeItems, ...semanticLensItems]);
          recordPendingReplyOutcome(hookCtx.workspaceDir, {
            agentId,
            sessionKey: sessionKeyFrom(event, hookCtx),
            workspaceKey: hookCtx?.workspaceKey || hookCtx?.workspaceDir || null,
            userPrompt: event.prompt,
            feedbackTargets,
            memoryIds: [...rendered],
            now: nowMs,
            maxMemoryIds: replyOutcomeMaxMemoryIds,
            maxAssistantChars: replyOutcomeMaxAssistantChars,
          });
        };
      }

      if (traceOn && trace) {
        try {
          const { enrichTraceWithTemporalProvenance } = await import("../../lib/temporal-provenance.js");
          enrichTraceWithTemporalProvenance(trace, associativeItems, { now: nowMs });
        } catch (e) {
          host.logger.warn(`temporal-provenance: trace enrichment failed: ${describeError(e)}`);
        }
      }

      // cfg.recallHedging is passed through as opts to frameRecallConfidence:
      // minItems, bottomFraction, maxHedged, and minSpread (default 0.1 —
      // minimum top/cut score gap required before anything is hedged, to
      // avoid phantom-hedging tightly-clustered strong scores).
      let framedItems = associativeItems;
      try {
        if ((cfg.recallHedging?.enabled ?? true) !== false) {
          const { frameRecallConfidence } = await import("../../lib/recall-confidence-framing.js");
          framedItems = frameRecallConfidence(associativeItems, cfg.recallHedging || {}).items;
        }
      } catch (_) { framedItems = associativeItems; }
      recallCounts.promptEntries = framedItems.length;

      // 7.18.16: Die bestplatzierten Treffer kommen mit ihrem gespeicherten
      // Text (bis recall.fullTextMaxChars) statt als Kurzfassung in den
      // Prompt. Bis dahin sah das Modell je Erinnerung nur eine
      // Zusammenfassung, verdichtet auf ~16 Woerter und hoechstens 400
      // Zeichen: Ein gespeichertes Rezept kam als "Mehl, 7 g
      // Hirschhornsalz, ... auskuehlen lassen" an.
      const fullTextTopRecords = normalizeBoundedRecallInteger(recallCfg.fullTextTopRecords, 3, 0, 15);
      const fullTextMaxChars = normalizeBoundedRecallInteger(recallCfg.fullTextMaxChars, 2000, 400, 8000);
      const useFullText = item => {
        item.display = item.fullText;
        item.displayMaxChars = fullTextMaxChars;
        item.keepFullText = true;
      };
      const fullTextIds = new Set();
      for (const item of framedItems) {
        if (fullTextIds.size >= fullTextTopRecords) break;
        if (item?.fullText && item.memoryClass !== "dream" && item.category !== "canonical") fullTextIds.add(item.id);
      }
      const excerptQuery = cleanQueryForEmbedding(event.prompt, embeddingCleanTextCfg) || event.prompt;
      const applyQueryExcerpt = (item, entry) => {
        if (!entry || item.memoryClass === "dream" || item.category === "canonical") return;
        const matched = selectQueryMatchedExcerpt(entry, excerptQuery, DEFAULT_MEMORY_DISPLAY_CHARS);
        if (matched) {
          item.display = matched;
          item.excerpted = true;
        }
      };
      // In place: an attached decision trace is a non-enumerable symbol and
      // would not survive a spread copy.
      for (const item of framedItems) {
        if (fullTextIds.has(item.id)) {
          useFullText(item);
        } else {
          applyQueryExcerpt(item, entryById.get(item.id));
        }
      }

      let promptItems = framedItems;
      const promptSemanticLensItems = semanticLensItems;
      if (xp("semanticCompression", semanticCompressionCfg.enabled === true)) {
        const wordCountOf = (str) => String(str || "").trim().split(/\s+/).filter(Boolean).length;
        const canCompressItem = (item) => !item.keepFullText
          && item.category !== "canonical"
          && item.excerpted !== true;
        const compressibleItems = framedItems.filter(canCompressItem);
        if (compressibleItems.length > 0) {
          const tokenBudget = normalizeBoundedRecallInteger(
            semanticCompressionCfg.tokenBudget,
            240,
            1,
            1000,
          );
          const minSlotWords = Math.min(30, tokenBudget);
          const compressedSlots = compressMemorySlotsForPrompt(
            compressibleItems.map((item) => ({
              entry: {
                id: item.id,
                text: item.display || "",
                summary: item.display || "",
                category: item.category,
                memoryClass: item.memoryClass,
              },
            })),
            tokenBudget,
          );
          let compressedIndex = 0;
          promptItems = framedItems.flatMap((item) => {
            if (!canCompressItem(item)) return [item];
            const slot = compressedSlots[compressedIndex++];
            if (!slot) return [];
            if (tokenBudget >= 30 && wordCountOf(item.display) >= 30 && wordCountOf(slot) < minSlotWords) {
              return [item];
            }
            return [{ ...item, display: slot }];
          });
        }
      }
      const memoryDeferrals = [];
      const memoryFormatOptions = {
        fadedThreshold: resolveFadedThreshold(recallCfg),
        // Inner cap on the <relevant-memories> block itself, independent of
        // (and hit first by) recall.globalInjectMaxChars — see
        // docs/configuration.md "Recall-Pipeline" for how the two relate.
        maxTotalChars: recallCfg.memoriesMaxChars ?? 12_000,
        // 7.20.10: Zustandsangaben datieren ("[Stand TT.MM.JJJJ]").
        volatileStateAnnotation: volatileStateAnnotationCfg,
        timeZone: cfg.timezone || undefined,
        onError: (error) => host.logger.debug(`memory-lancedb-namespaced: state date falls back to UTC: ${describeError(error)}`),
        overlays,
        matchedPattern,
        semanticLensMemories: promptSemanticLensItems,
        decisionTrace: traceOn ? trace : null,
        traceOptions: {
          includeInPrompt: traceInPrompt,
          maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
        },
        now: nowMs,
        onTruncate: ({ from, to }) => {
          memoryDeferrals.push({ block: "memories", kind: "clipped", from, to, reason: "memories-cap" });
        },
        retrievalFallback: recallFallback || null,
        expandToolEnabled: recallCfg.expandTool?.enabled !== false,
        adaptiveWidth: adaptiveWidthResult || null,
        chronologicalGrouping: xp("chronologicalGrouping", recallCfg.chronologicalGrouping === true),
        relativeFreshness: xp("relativeFreshness", recallCfg.relativeFreshness === true),
      };
      let capChars = cfg.recall?.globalInjectMaxChars ?? 17_000;
      if (adaptiveWidthResult?.widened === true) {
        const adaptiveCfg = normalizeAdaptiveWidthConfig(recallCfg.adaptiveWidth);
        memoryFormatOptions.maxTotalChars = Math.max(
          memoryFormatOptions.maxTotalChars,
          adaptiveCfg.maxExpandedChars,
        );
        capChars = Math.max(capChars, adaptiveCfg.maxExpandedChars);
      }
      const memoriesContext = formatRelevantMemoriesContext(promptItems, memoryFormatOptions);
      let personaDirective = null;
      let personaEmojiPalette = null;
      if (hookCtx?.workspaceDir && xp("personaVoice", (cfg.personaVoice?.enabled ?? true) !== false)) {
        try {
          const { scheduleEnsurePersonaVoiceSeed, loadPersonaDirective, loadPersonaEmojiPalette } = await import("../../lib/persona-voice.js");
          // Fire-and-forget: seed generation calls an LLM (default 30s
          // timeout) and must never block prompt assembly, which runs
          // under the much shorter recallTimeoutMs. Throttled internally
          // (in-flight guard + 6h backoff after a failed attempt).
          scheduleEnsurePersonaVoiceSeed({
            workspaceDir: hookCtx.workspaceDir,
            agentId,
            lang: cfg.language || "de",
            llmCfg: (skillMinerOn || mergingOn) ? withLlmCallContext(
              personaVoiceLlmCfg,
              agentId,
              "persona-voice",
              { signal },
            ) : null,
            callLlm,
            signal,
          })?.catch((err) => {
            host.logger.debug(`persona-voice: scheduled seed failed (fail-open): ${normalizedLlmErrorClass(err)}`);
          });
          personaDirective = loadPersonaDirective(hookCtx.workspaceDir, { maxChars: personaDirectiveMaxChars });
          personaEmojiPalette = loadPersonaEmojiPalette(hookCtx.workspaceDir);
        } catch (err) {
          host.logger.debug(`persona-voice: scheduled seed setup failed (fail-open): ${normalizedLlmErrorClass(err)}`);
        }
      }

      const styleCfg = cfg.styleDirective || {};
      const moodStyleDirective = buildMoodStyleDirective(jevEmotionRuntime.isEnabled(agentId) ? null : emotionalPool.describe(agentId), {
        hour: styleCfg.timeOfDay !== false ? hourInTimeZone(nowMs, styleCfg.timezone ?? cfg.timezone ?? null) : null,
        temperamentName: configuredTemperament(cfg.emotion?.temperaments, agentId)?.preset ?? null,
        opinion: styleCfg.opinion !== false,
        askBack: styleCfg.askBack !== false,
      });

      // Open-threads injection: load reply-outcome log fail-open, derive context once per day.
      let openThreadsContext = null;
      // 7.21.2: offene Fäden und Traum-Echo stammen aus den eigenen Gesprächen,
      // ohne Einstufung; in Gruppen zählen sie als fremd und unklassifiziert.
      const inGroupChat = contextPolicy?.request?.kind === "group" || contextPolicy?.request?.kind === "channel";
      // Open threads are read per session. A dream echo or a skill proposal can
      // come from any chat, so only the owner's direct chat may show it.
      const inForeignChat = Boolean(contextPolicy) && contextPolicy.request.ownerDirect !== true;
      if (hookCtx?.workspaceDir && !inGroupChat) {
        try {
          const resolvedWorkspaceDir = resolve(hookCtx.workspaceDir);
          const outcomesPath = join(resolvedWorkspaceDir, ".adaptive-learning", "reply-outcomes.jsonl");
          const cooldownPath = join(resolvedWorkspaceDir, OPEN_THREADS_SHOWN_FILE);
          // sep, not "/": on win32 join() yields backslashes and the check refused every workspace.
          if (!outcomesPath.startsWith(resolvedWorkspaceDir + sep) || !cooldownPath.startsWith(resolvedWorkspaceDir + sep)) throw new Error("open-threads: path escapes workspaceDir");
          const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
          let cooldownOk = true;
          try {
            const cd = JSON.parse(readFileSync(cooldownPath, "utf8"));
            if (cd?.date === todayUtc) cooldownOk = false;
          } catch { /* file missing or unreadable → treat as fresh */ }
          if (cooldownOk) {
            let rawEntries = [];
            try {
              rawEntries = readReplyOutcomeLog(resolvedWorkspaceDir, {
                agentId,
                sessionKey: memoryCtx.sessionKey || memoryCtx.sessionId || "",
                maxBytes: MAX_PROMPT_REPLY_OUTCOME_READ_BYTES,
              });
              // reply-outcomes.jsonl has no "topic" field — derive one from userPrompt
              // Collapse whitespace BEFORE slicing so the stored dedup topics
              // normalize identically to the afterthought reader (which slices
              // AFTER collapsing) — see normalizeTopic in lib/open-threads.js.
              rawEntries = rawEntries.map((e) => e.topic ? e : { ...e, topic: typeof e.userPrompt === "string" ? e.userPrompt.replace(/\s+/g, " ").trim().slice(0, 80) : null });
            } catch { /* file missing → empty */ }
            const threads = collectOpenThreads(rawEntries, { now: nowMs });
            openThreadsContext = formatOpenThreadsContext(threads);
            const normalizedTopics = (threads || []).map((t) => normalizeTopic(t.topic)).filter(Boolean);
            if (openThreadsContext && normalizedTopics.length > 0) {
              presentations.push({
                hint: openThreadsContext,
                record: () => writeFileSync(cooldownPath, JSON.stringify({ date: todayUtc, topics: normalizedTopics }), "utf8"),
              });
            }
          }
        } catch { /* fail-open */ }
      }

      // Dream-Echo injection (Humanization F1): 1x/Tag, Governor-gebremst.
      let dreamEchoContext = null;
      if (hookCtx?.workspaceDir && !inForeignChat && xp("dreamEcho", (cfg.dreamEcho?.enabled ?? true) !== false)) {
        try {
          const echoCooldownPath = join(resolve(hookCtx.workspaceDir), ".dream-echo-shown.json");
          let echoCooldownOk = true;
          try {
            const cd = JSON.parse(readFileSync(echoCooldownPath, "utf8"));
            if (cd?.date === new Date(nowMs).toISOString().slice(0, 10)) echoCooldownOk = false;
          } catch { /* fresh */ }
          if (echoCooldownOk) {
            const { loadFreshDreamEcho, formatDreamEchoContext } = await import("../../lib/dream-echo.js");
            const { loadGovernorState, saveGovernorState, applyOutcomeAdjustments, evaluateGovernor, recordProactiveSend, withGovernorLock } = await import("../../lib/proactive-governor.js");
            // Use the same resolved principal as the rest of this recall.
            const echo = loadFreshDreamEcho(hookCtx.workspaceDir, { now: nowMs, requestContext: memoryCtx });
            if (echo) {
              // Advisory cross-process lock (closes the lost-update window
              // with lib/afterthought.js's runAfterthoughtJob, which may run
              // as a separate cron process). Skip-on-contention: this block
              // is synchronous between load and save, so contention is only
              // cross-process — on failure just leave dreamEchoContext null.
              await withGovernorLock(hookCtx.workspaceDir, async () => {
                let gov = loadGovernorState(hookCtx.workspaceDir);
                gov = applyOutcomeAdjustments(
                  gov,
                  readReplyOutcomeLog(hookCtx.workspaceDir, 100, { agentId, maxBytes: MAX_PROMPT_REPLY_OUTCOME_READ_BYTES }),
                  { now: nowMs },
                );
                if (evaluateGovernor(gov, nowMs).allowed) dreamEchoContext = formatDreamEchoContext(echo);
                saveGovernorState(hookCtx.workspaceDir, gov);
              }, { now: nowMs });
              // The day and the weekly budget are only spent on an echo that was shown.
              if (dreamEchoContext) {
                presentations.push({
                  hint: dreamEchoContext,
                  record: async () => {
                    writeFileSync(echoCooldownPath, JSON.stringify({ date: new Date(nowMs).toISOString().slice(0, 10) }), "utf8");
                    const { locked } = await withGovernorLock(hookCtx.workspaceDir, () => {
                      saveGovernorState(hookCtx.workspaceDir, recordProactiveSend(loadGovernorState(hookCtx.workspaceDir), "dream-echo", nowMs));
                    });
                    if (!locked) host.logger.debug?.(`plur1bus: dream echo not counted for agent=${agentId}: governor busy`);
                  },
                });
              }
            }
          }
        } catch (_) { /* fail-open */ }
      }

      // Reaction-nudge directive (Humanization F6): only when the gateway
      // exposes react-capability (auto-detected, cached) or is force-enabled.
      let reactionDirective = null;
      try {
        const rnCfg = cfg.reactionNudge || {};
        const mode = rnCfg.enabled ?? "auto";
        if (xp("reactionNudge", mode !== false) && (mode === true || (mode === "auto" && await detectReactionsCapabilityCached()))) {
          const { buildReactionDirective } = await import("../../lib/reaction-directive.js");
          reactionDirective = buildReactionDirective({
            palette: rnCfg.palette || null,
            personaPalette: personaEmojiPalette,
          });
        }
      } catch (_) { /* fail-open */ }

      const memoryContextFor = context => [
        personaDirective, moodStyleDirective, reactionDirective, dreamEchoContext, openThreadsContext,
        contradictionDisclosureContext, context, reactivationContext,
      ].filter(Boolean).join("\n\n");
      const fullMemoriesContext = memoryContextFor(memoriesContext);

      // Knowledge-update + conflict-review nudges (shared, localized helper;
      // conflict-log is read only once). #9 dedup + #11 i18n.
      const { lang, tone } = resolveCommandLocaleRecall({ messages: event?.messages || [] });
      const { knowledgeNudge: nudge, conflictNudge } = buildMaintenanceNudges({
        workspaceDir: hookCtx?.workspaceDir,
        schicht15Enabled: schicht15On,
        lang,
        tone,
        logger: host.logger,
      });

      // Skill-proposal nudge: weekly proactive presentation of new skill proposals
      let skillProposalNudge = "";
      // 7.12.48: Ledger je ACL-Partition (bis 7.12.47 wurde der Workspace
      // gelesen, wo nie ein Vorschlag lag). Private und Workspace-Vorschlaege zusammen;
      // im geteilten Workspace nur die eigenen, auch beim Wochentakt.
      if (hookCtx?.workspaceDir && !inForeignChat) {
        try {
          const own = readProposalLedgers([skillLedgerDirForAgent(agentId), hookCtx.workspaceDir], { agentId, logger: host.logger });
          const pending = own.filter((proposal) => proposal.status === "pending_review");
          const idsByLedger = (rows) => [...Map.groupBy(rows, (row) => row.ledgerDir)].map(([dir, group]) => [dir, group.map((row) => row.id)]);
          if (pending.length > 0 && idsByLedger(own).every(([dir, ids]) => lastPresentationAgeMs(dir, ids) > 6 * 86400000)) {
            const proposal = pending[0];
            const nudgeText = renderSkillProposalNudge(proposal, pending.length, {
              workspaceDir: hookCtx.workspaceDir,
              lang,
            });
            skillProposalNudge = `\n<skill-proposal-reminder>\n${nudgeText}\n</skill-proposal-reminder>`;
            presentations.push({
              hint: skillProposalNudge,
              record: () => { for (const [dir, ids] of idsByLedger(pending)) recordPresentation(dir, ids); },
            });
          }
        } catch (err) {
          host.logger?.warn?.(`plur1bus: skill proposal presentation failed: ${describeError(err)}`);
        }
      }
      // --- Time Context & Reminder Nudge Injection ---
      const { timeContext, temporalContinuityContext } = await buildTurnTimeContext({
        event, hookCtx, memoryCtx, agentId, lang, timezone: cfg?.timezone, temporalEnabled: temporalContextOn,
        onError: (error) => {
          if (signal.aborted) throw error;
          host.logger.warn("plur1bus-recall: code=activity_failed");
        },
      });
      let reminderNudge = "";
      try {
        throwIfAborted(signal, "recall aborted");
        reminderNudge = await deliverReminderNudge(db, { ...reminderArgs, lang, tone });
      } catch (reminderErr) {
        if (signal.aborted) throw reminderErr;
        host.logger.warn("plur1bus-reminder: code=prompt_failed");
      }
      throwIfAborted(signal, "recall aborted");
      // 7.12.27: Globale Neo-Treffer, die als LanceDB-Erinnerung schon im
      // selben Prompt stehen, nicht doppelt injizieren.
      // 7.21.1 (recall.mergeTurnParts): gegen ALLE Neo-Einträge, nicht nur die
      // globalen Treffer, und mit Enthaltensein — Bernds Antwort von 22:32
      // stand als Reflexion im Neo-Block und als Erinnerung im Hauptblock.
      const neoDedupeAll = mergeTurnPartsEnabled;
      if (neoLanes && (neoGlobalIds?.size > 0 || neoDedupeAll) && Array.isArray(ordered) && ordered.length > 0) {
        try {
          // 7.20.10 (B3): nur gegen Erinnerungen, die im Block tatsächlich
          // stehen. Bis 7.20.9 zählten alle 30 Treffer, auch die hinter der
          // Kürzung (memoriesMaxChars) — ein Neo-Treffer fehlte dann in beiden Blöcken.
          const renderedMemoryIds = collectRenderedMemoryIds(memoriesContext, ordered);
          const memoryTexts = ordered
            .filter((row) => renderedMemoryIds.has(row?.entry?.id))
            .map((row) => row?.entry?.text || row?.text || "")
            .filter(Boolean);
          const dedupeOptions = neoDedupeAll
            ? { onlyIds: null, threshold: neoGlobalRecall.dedupeThreshold, containment: true }
            : { onlyIds: neoGlobalIds, threshold: neoGlobalRecall.dedupeThreshold };
          const deduped = dedupeNeoLanesAgainstTexts(neoLanes, memoryTexts, dedupeOptions);
          if (deduped.dropped > 0) {
            let lanesForPrompt = deduped.lanes;
            let rerouteNote = "";
            // 7.20.10: Bis 7.20.9 blieben die Plätze der verworfenen Treffer
            // leer. Jetzt fliegen alle globalen Treffer mit diesem Text aus
            // dem Pool, und das Routing füllt die Lanes neu auf.
            if (Array.isArray(neoRouteItems) && neoRouteOptions) {
              const rerouteStartedAt = Date.now();
              const filtered = filterNeoItemsAgainstTexts(neoRouteItems, memoryTexts, dedupeOptions);
              // 7.21.2: das neue Routing läuft wieder durch die Herkunftsregeln.
              lanesForPrompt = routeNeoLanes(filtered.items, event.prompt, neoRouteOptions, contextPolicy).lanes;
              const routedCount = Object.values(lanesForPrompt).reduce((sum, rows) => sum + (rows?.length || 0), 0);
              rerouteNote = ` rerouted=${routedCount} ms=${Date.now() - rerouteStartedAt}`;
            }
            neoContext = formatNeoRecallContext(lanesForPrompt, neoFormatOptions(neoInjectionKey));
            host.logger.info(`plur1bus-neo: ${neoDedupeAll ? "neo recall" : "global candidate search"} dropped ${deduped.dropped} hit(s) already injected as memories${rerouteNote}`);
          }
        } catch (dedupeErr) {
          host.logger.debug(`plur1bus-neo: global dedupe skipped: ${describeError(dedupeErr)}`);
        }
      }
      if (contextPolicy) logContextCounts(host.logger, agentId, contextPolicy, contextCounts);
      const blocks = [
        contextBlock("neo", neoContext, true),
        contextBlock("start", startNoticeContext, true),
        contextBlock("memories", fullMemoriesContext + nudge + conflictNudge + skillProposalNudge, true),
        contextBlock("time", timeContext, false),
        contextBlock("temporal", temporalContinuityContext, false),
        contextBlock("reminder", reminderNudge, false),
      ];
      if (innerFailure?.identities) {
        const hint = recallFallback
          ? "\n<memory-degraded>Embedding providers unavailable. Recall used keywords and recent entries.</memory-degraded>"
          : `\n<memory-degraded>Recall omitted ${innerFailure.identities.length} embedding identities because their providers were unavailable.</memory-degraded>`;
        const block = blocks.find(item => item.name === "memories");
        block.text += hint;
        block.chars = block.text.length;
      }
      if (supersessionCfg.mode !== "off" && ordered.length) {
        // The scheduler returns and caches the baseline. A supplement may
        // only be published for this request, after a fresh ACL/hash check.
        supplementRecall = async (value) => {
          const started = performance.now();
          const deadlineMs = Math.min(supersessionCfg.timeoutMs, runtimeScheduler.config.recallTimeoutMs - timer.elapsedMs());
          if (!(deadlineMs > 0) || callerSignal.aborted) return;
          const promptCandidates = [...promptItems, ...promptSemanticLensItems];
          const rendered = collectRenderedMemoryIds(memoriesContext, promptCandidates);
          const baseRows = ordered.filter(row => rendered.has(row.entry.id));
          const reactivated = collectRenderedMemoryIds(reactivationContext, reactivationAdditions);
          const existingIds = new Set([...rendered, ...reactivated]);
          const augmented = await applyAuthoritativeSupersession(baseRows, {
            config: supersessionCfg, pool, baseDir: baseDbPath, agentId, memoryCtx,
            sessionKey: hookCtx?.sessionKey || event?.sessionKey, contextPolicy,
            query: event.prompt,
            signal: callerSignal, deadlineMs: deadlineMs - (performance.now() - started),
            existingIds,
            exclusionReason: entry => autoRecallPolicy?.exclusionReason(entry),
            logger: host.logger,
          });
          if (augmented === baseRows) return;
          const marks = new Map(augmented.filter(hasLinkMark).map(row => [row.entry.id, linkMarksOf(row)]));
          const newerIds = [...marks.values()].flatMap(replacementIds);
          const opposingIds = [...marks.values()].flatMap(conflictIds);
          const baseIds = new Set(baseRows.map(row => row.entry.id));
          const beforeInsertions = new Map();
          const afterInsertions = new Map();
          const insertedIds = [];
          let pendingBefore = [];
          let lastBaseId = null;
          for (const row of augmented) {
            if (baseIds.has(row.entry.id)) {
              if (pendingBefore.length) {
                beforeInsertions.set(row.entry.id, pendingBefore);
                pendingBefore = [];
              }
              lastBaseId = row.entry.id;
              continue;
            }
            const item = recallPromptItem(row);
            insertedIds.push(item.id);
            if (row.source === "supersession") {
              pendingBefore.push(item);
            } else if (lastBaseId) {
              const list = afterInsertions.get(lastBaseId) ?? [];
              list.push(item);
              afterInsertions.set(lastBaseId, list);
            }
          }
          const applyMarks = item => (marks.has(item.id) ? { ...item, ...marks.get(item.id) } : item);
          const augmentedEntries = new Map(augmented.map(row => [row.entry.id, row.entry]));
          const extend = items => items.flatMap(item => {
            const before = (beforeInsertions.get(item.id) ?? []).map(entry => {
              const marked = applyMarks(entry);
              if (item.keepFullText) useFullText(marked);
              else applyQueryExcerpt(marked, augmentedEntries.get(marked.id) ?? entryById.get(marked.id));
              return marked;
            });
            const after = (afterInsertions.get(item.id) ?? []).map(entry => {
              const marked = applyMarks(entry);
              applyQueryExcerpt(marked, augmentedEntries.get(marked.id) ?? entryById.get(marked.id));
              return marked;
            });
            return [...before, applyMarks(item), ...after];
          });
          const supplementalItems = extend(promptItems);
          const supplementalLens = extend(promptSemanticLensItems);
          const renderSupplement = (itemsToRender) => formatRelevantMemoriesContext(itemsToRender, {
            ...memoryFormatOptions,
            semanticLensMemories: supplementalLens,
            externalVisibleIds: reactivated,
            onTruncate: null,
          });
          const index = value.blocks.findIndex(block => block.name === "memories");
          const suffix = value.blocks[index].text.slice(fullMemoriesContext.length);
          const fitsBudget = (candidateText, candidateItems) => {
            const kept = collectRenderedMemoryIds(candidateText, [...candidateItems, ...supplementalLens]);
            const linkedVisible = [...newerIds, ...opposingIds].every(id => kept.has(id) || reactivated.has(id));
            const insertedVisible = insertedIds.every(id => kept.has(id));
            if (!linkedVisible || !insertedVisible) return null;
            const proposed = [...value.blocks];
            proposed[index] = contextBlock("memories", memoryContextFor(candidateText) + suffix, true);
            if (planGlobalInjectBudget({ blocks: proposed, maxChars: capChars }).deferrals.length) return null;
            return { proposed, kept };
          };

          let candidateItems = supplementalItems;
          let text = renderSupplement(candidateItems);
          let accepted = fitsBudget(text, candidateItems);

          // Budget protection: if an ERSETZT replacement ran out of room, first trim the
          // superseded older record(s) to a compact stub, then drop lowest-ranked tail records
          // rather than silently discarding the authoritative replacement.
          if (!accepted && newerIds.length > 0) {
            const protectedIds = new Set([...insertedIds, ...newerIds, ...opposingIds, ...marks.keys()]);
            // Step 1: compact superseded older items first. A joined turn with a part that is still valid keeps its text.
            candidateItems = candidateItems.map(item => {
              if (!marks.get(item.id)?.replacement) return item;
              return { ...item, keepFullText: false, displayMaxChars: 180 };
            });
            text = renderSupplement(candidateItems);
            accepted = fitsBudget(text, candidateItems);
            // Step 2: if still over budget, displace lowest-ranked unprotected tail items
            while (!accepted) {
              let dropIdx = -1;
              for (let i = candidateItems.length - 1; i >= 0; i--) {
                if (!protectedIds.has(candidateItems[i].id)) {
                  dropIdx = i;
                  break;
                }
              }
              if (dropIdx < 0) break;
              candidateItems = [...candidateItems.slice(0, dropIdx), ...candidateItems.slice(dropIdx + 1)];
              text = renderSupplement(candidateItems);
              accepted = fitsBudget(text, candidateItems);
            }
          }

          if (!accepted || callerSignal.aborted || performance.now() - started >= deadlineMs) return;
          value.blocks[index] = accepted.proposed[index];
          recordRenderedSupersession(baseDbPath, agentId, {
            marked: marks.size,
            inserted: insertedIds.length,
          });
        };
      }
      const deferrals = [...memoryDeferrals, ...planGlobalInjectBudget({ blocks, maxChars: capChars }).deferrals];
      for (const deferral of deferrals) {
        emit(`recall.block-${deferral.kind}`, { agentId, ...deferral });
      }
      return recallResult({ blocks, capChars, deferrals, degraded: innerFailure });
    } catch (err) {
      throwIfAborted(signal, "recall aborted");
      innerFailure = { reason: "error", capability: "recall", detail: String(err?.message || err).slice(0, 200) };
      host.logger.warn(`memory-lancedb-namespaced: recall failed for agent=${agentId}: ${describeError(err)}`);
      const fallbackBlocks = [contextBlock("neo", neoContext, true), contextBlock("start", startNoticeContext, true)]
        .filter((block) => block.text);
      if (fallbackBlocks.length > 0) return recallResult({ blocks: fallbackBlocks });
    }
    }));
    });
    // `phaseTimer` (created above, same object as the `timer` the callback
    // closed over) is fully populated by now, whether the callback returned
    // normally, hit the soft-budget fallback, timed out, or threw and was
    // caught as `scheduledRecall.error`. `namespacePhases` was collected
    // separately, via `onNamespacePhases`, and is never folded into
    // `phaseTimer` itself.
    phaseTimer.end("finish");
    const timing = { phases: phaseTimer.summary(), totalMs: phaseTimer.elapsedMs(), namespacePhases };
    const withTiming = (result) => ({ ...result, timing });
    // 7.12.30: Der Recall des Turns ist durch; jetzt darf die verschobene
    // Reply-Outcome-Dynamik die Tabelle anfassen. Not after a warm recall:
    // the kick applies queued table updates (R14).
    if (replyOutcomeEnabled && !warmOnly && (experienceGate ? experienceGate.enabled(agentIdForCache, "replyOutcomeTracking", true) : true)) replyOutcomeDynamics.kick(agentIdForCache);
    const partial = () => [contextBlock("neo", completed.neo, true), contextBlock("start", completed.start, true)]
      .filter((block) => block.text);
    if (scheduledRecall.ok) {
      if (scheduledRecall.timedOut && scheduledRecall.fromCache) {
        host.logger.warn(`memory-lancedb-namespaced: using cached recall after timeout for agent=${agentIdForCache}${background ? " (background)" : ""}`);
      }
      // Always copy, including when the scheduler returns a cached result.
      const value = copyRecallResult(scheduledRecall.value) ?? recallResult();
      if (supplementRecall && !scheduledRecall.fromCache && !scheduledRecall.timedOut && !scheduledRecall.aborted) {
        try {
          await supplementRecall(value);
        } catch {
          host.logger.debug?.("plur1bus supersession recall: supplement unavailable");
        }
      }
      await recordPresentations(value);
      if (recordRenderedOutcome && !callerSignal.aborted && !scheduledRecall.fromCache && !scheduledRecall.timedOut && !scheduledRecall.aborted) {
        try {
          recordRenderedOutcome(value);
        } catch {
          host.logger.warn("reply-outcome-tracking: code=record_failed");
        }
      }
      // A caller abort answered from the cache is still an abort: the blocks
      // are served (spec 3.2 — return what is already complete), but the
      // result never claims to be a clean recall.
      // The same holds for the scheduler's own timeout answered from the cache.
      if ((scheduledRecall.aborted || scheduledRecall.timedOut) && scheduledRecall.fromCache) {
        const cachedDegraded = scheduledRecall.aborted ? ABORTED : { reason: "timeout", capability: "recall" };
        emit("recall.degraded", { agentId: agentIdForCache, degraded: cachedDegraded });
        const result = withTiming({ ...value, degraded: cachedDegraded });
        emit("recall.completed", { agentId: agentIdForCache, timing, degraded: result.degraded });
        return result;
      }
      if (innerFailure && !scheduledRecall.fromCache) {
        emit("recall.degraded", { agentId: agentIdForCache, degraded: innerFailure });
        const result = withTiming({ ...value, degraded: innerFailure });
        emit("recall.completed", { agentId: agentIdForCache, timing, degraded: result.degraded });
        return result;
      }
      const result = withTiming(value);
      // One compact phase line per successful recall (no texts); a warm-only
      // recall emits nothing, like every other exit.
      if (!warmOnly && !innerFailure) {
        host.logger.info?.(formatRecallPhaseLine({
          agentId: agentIdForCache,
          origin: classifyRecallOrigin({ event, hookCtx, agentContext: opts.agentContext, background }),
          timing,
          candidates: recallCounts.candidates,
          promptEntries: recallCounts.promptEntries,
          fromCache: scheduledRecall.fromCache === true,
        }));
      }
      emit("recall.completed", { agentId: agentIdForCache, timing, degraded: result.degraded });
      return result;
    }
    if (scheduledRecall.aborted || scheduledRecall.timedOut) {
      const degraded = scheduledRecall.aborted ? ABORTED : { reason: "timeout", capability: "recall" };
      const reasonLabel = scheduledRecall.aborted ? "aborted" : "timed out";
      // A caller-initiated abort is the caller's decision, not a fault:
      // debug. A timeout stays a warning.
      const abortLine = `memory-lancedb-namespaced: recall ${reasonLabel} without cache for agent=${agentIdForCache}${background ? " (background)" : ""}`;
      if (scheduledRecall.aborted) host.logger.debug(abortLine);
      else host.logger.warn(abortLine);
      emit("recall.degraded", { agentId: agentIdForCache, degraded });
      const result = withTiming(recallResult({ blocks: partial(), degraded }));
      await recordPresentations(result);
      emit("recall.completed", { agentId: agentIdForCache, timing, degraded: result.degraded });
      return result;
    }
    // Every other exit is a failure the caller must be able to tell from an
    // empty recall: pressure shedding, a full or evicting queue, or a
    // scheduler/callback error.
    let failure = null;
    if (scheduledRecall.error) {
      host.logger.warn(`memory-lancedb-namespaced: recall scheduler failed for agent=${agentIdForCache}: ${describeError(scheduledRecall.error)}`);
      failure = { reason: "error", capability: "recall", detail: String(scheduledRecall.error?.message || scheduledRecall.error).slice(0, 200) };
    } else if (scheduledRecall.skipped) {
      failure = scheduledRecall.pressure
        ? { reason: "pressure", capability: "recall", ...(scheduledRecall.reason ? { detail: String(scheduledRecall.reason) } : {}) }
        : { reason: "queue-full", capability: "recall", ...(scheduledRecall.reason ? { detail: String(scheduledRecall.reason) } : {}) };
    }
    if (failure) emit("recall.degraded", { agentId: agentIdForCache, degraded: failure });
    const result = withTiming(recallResult({ degraded: failure }));
    emit("recall.completed", { agentId: agentIdForCache, timing, degraded: result.degraded });
    return result;
  };
}

// 7.21.3: neoPreludeBudgetMs lives in neo-prelude.js (the warm path uses it too).
export { neoPreludeBudgetMs };

/**
 * 7.21.1: Latest instant the store recall waits for its query vector. A
 * quarter of the budget (at least 1.5 s or half a small budget, at most 3 s)
 * stays for the keyword fallback and the
 * rest of the assembly. When the prelude already saw the embedding time out,
 * the pipeline waits only a short grace (an eighth of the budget, 200 ms–1.5 s)
 * — the vector is known to be slow and the shared request is still running.
 *
 * @param {{startedAt: number, recallTimeoutMs: number, embedKnownSlow?: boolean, now?: number}} args
 * @returns {number} epoch ms
 */
export function recallEmbedDeadline({ startedAt, recallTimeoutMs, embedKnownSlow = false, now = Date.now() }) {
  const budget = Number.isFinite(recallTimeoutMs) && recallTimeoutMs > 0 ? recallTimeoutMs : 12_000;
  // Reserve: a quarter of the budget, at least 1.5 s (half of a small
  // budget), at most 3 s — the fallback's first LanceDB scan can be cold.
  const reserve = Math.min(3_000, Math.max(Math.round(budget * 0.25), Math.min(1_500, Math.round(budget * 0.5))));
  const deadline = startedAt + budget - reserve;
  if (!embedKnownSlow) return deadline;
  const grace = Math.min(1_500, Math.max(200, Math.round(budget * 0.125)));
  return Math.min(deadline, now + grace);
}

/** 7.21.1: CRR timeout, default 250 ms (was 50), clamped to 10–2000 ms. */
export const CRR_DEFAULT_TIMEOUT_MS = 250;

/**
 * @param {{timeoutMs?: number}} crrCfg conversationReactivationRecall config.
 * @returns {number} milliseconds
 */
export function crrTimeoutMs(crrCfg) {
  const raw = Number(crrCfg?.timeoutMs);
  if (!Number.isFinite(raw) || raw <= 0) return CRR_DEFAULT_TIMEOUT_MS;
  return Math.min(2_000, Math.max(10, Math.round(raw)));
}

function logContextCounts(logger, agentId, policy, counts) {
  const fmt = (c) => (c ? `same=${c.same} foreign=${c.foreignPassed} down=${c.downweighted} suspect=${c.filteredSuspect ?? 0} filtered=${c.filteredConfidential} queued=${c.queued} capped=${c.capped}` : "-");
  try {
    logger.info?.(`plur1bus-context: agent=${agentId || "default"} chat=${policy.request.kind} owner=${policy.request.ownerDirect ? (policy.request.backgroundTurn ? "yes(background)" : "yes") : "no"} memories[${fmt(counts.memories)}] neo[${fmt(counts.neo)}] lens-filtered=${counts.lens} crr-filtered=${counts.crr}`);
  } catch { /* logging is best-effort */ }
}
