/**
 * engine/recall/namespace-recall.js — the merged multi-namespace recall and its budget helpers.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { applyContextWeighting } from "../../lib/recall-context.js";
import { evaluateAdaptiveRecallWidth, normalizeAdaptiveWidthConfig } from "../../lib/recall-adaptive-width.js";
import { identityError, identityId, embedIdentityQueries, fuseIdentityResults } from "../../lib/providers/embedding-identity.js";
import { applyAutoRecallPolicy, createAutoRecallPolicy, dedupResults, emitRetrievalLedger, mergeNamespaceRecallResults, namespaceTemporalFilterHit, rerankerDocumentText, runRecallPipeline } from "../../lib/recall-pipeline.js";
import { applyRecallBudget, resolveRecallBudget } from "../../lib/recall-budget.js";
import { addTraceGuard, createRecallDecisionTrace } from "../../lib/recall-decision-trace.js";
import { createRecallPhaseTimer } from "../../lib/recall-phase-timer.js";
import { withTimeout, TimeoutError } from "../../lib/with-timeout.js";
import { isAbortError } from "../../lib/abort.js";
import { trySafeWarn } from "../../lib/safe-logging.js";

function normalizeBoundedRecallInteger(value, fallback, minimum, maximum) {
  if (!Number.isFinite(value)) return fallback;
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function resolveRuntimeRecallBudget(query, ceiling, adaptiveBudget) {
  const cap = normalizeBoundedRecallInteger(ceiling, 12, 1, 100);
  if (adaptiveBudget?.enabled !== true) return cap;
  const tokenBudgetPct = Number.isFinite(adaptiveBudget.tokenBudgetPct)
    ? Math.min(1, Math.max(0, adaptiveBudget.tokenBudgetPct))
    : 0.3;
  const resolved = resolveRecallBudget({
    promptLength: String(query || "").length,
    hasProjectSignals: /\b(project|plan|milestone|roadmap|deadline)\b/i.test(String(query || "")),
    maxPromptMemories: cap,
    tokenBudgetPct,
  });
  return Math.min(cap, Math.max(1, Math.floor(resolved.budget)));
}

function applyMergedRecallBudget(merged, budget, { canonicalOutsideBudget = false } = {}) {
  const effectiveBudget = normalizeBoundedRecallInteger(budget, 12, 1, 120);
  const canonical = Array.isArray(merged.canonical) ? merged.canonical.slice(0, effectiveBudget) : [];
  // Beim automatischen Recall kommen kanonische Treffer (schon durch
  // canonicalMaxItems begrenzt) zusaetzlich; bis 7.20.5 gingen sie vom
  // Erinnerungsbudget ab und kosteten bei 4 Treffern 4 der 15 Plaetze.
  const remainingBudget = canonicalOutsideBudget ? effectiveBudget : Math.max(0, effectiveBudget - canonical.length);
  const candidates = merged.memories || [];
  // 7.18.28: Reranker-Reihenfolge durch Merge und Budget erhalten.
  const preserveOrder = candidates.some((item) => Number.isFinite(item?.rerankScore));
  const memories = applyRecallBudget(candidates, { budget: remainingBudget, preserveOrder }).selected;
  return { ...merged, canonical, memories };
}

/**
 * Runs one existing recall pipeline per leased namespace and merges only after
 * every child settled, so a failed namespace cannot expose partial results.
 *
 * @param {{namespace?: string|null, db: MemoryDB}[]} readDbs
 * @param {Object} baseParams
 * @param {Object|null|undefined} trace
 * @param {Object|null|undefined} phaseTimer
 * @param {{strictReadErrors?: boolean, onNamespacePhases?: ((namespace: string, completed: {phase: string, ms: number}[]) => void)|null}} [options]
 *   `onNamespacePhases`, when given, is called once per settled namespace
 *   with that namespace's own fine-grained phase list (embedding,
 *   vector_search, query_refinement, ...). It never writes into the shared
 *   `phaseTimer` — that timer is read by the scheduler's timeout log
 *   (`lib/runtime-scheduler.js`) and must keep seeing only the coarse
 *   "namespace-recall" block, exactly as it did before this option existed.
 * @returns {Promise<{queryVector: Array|undefined, canonical: Array, memories: Array, trace: Object|undefined, temporalRejected?: Array<{memoryId: string, namespace: string|null}>}>}
 *   `temporalRejected`: the rows the cross-namespace time-filter net removed
 *   (7.20.8), also those of the per-identity pre-merges.
 */
async function runMergedNamespaceRecall(
  readDbs,
  baseParams,
  trace,
  phaseTimer,
  { strictReadErrors = false, onNamespacePhases = null } = {},
) {
  if (!Array.isArray(readDbs) || readDbs.length === 0) {
    return { queryVector: undefined, canonical: [], memories: [], trace };
  }
  // 7.26.0: Erlebnis-Stufe — „aware“ ueberspringt auch den Merge-Rerank der Mehr-Identitaeten-Pfade.
  if (baseParams.reranker && baseParams.experienceGate
    && !baseParams.experienceGate.enabled(baseParams.memoryCtx?.agentId ?? baseParams.agentId, "reranker", true)) {
    baseParams = { ...baseParams, reranker: null };
  }
  const identityStartedAt = performance.now();
  const knownIdentities = readDbs.map(({ db }) => db.identity).filter(Boolean);
  const providers = baseParams.identityProviders ?? baseParams.embeddings.identityProviders;
  const multiIdentity = new Set(knownIdentities.map(identityId)).size > 1;
  const queryPromises = new Map();
  // 7.20.10: the query vector comes from embeddingQuery (the prompt without
  // host envelopes) when the automatic recall sets it, as in runRecallPipeline.
  const identityQueryText = typeof baseParams.embeddingQuery === "string" && baseParams.embeddingQuery.trim()
    ? baseParams.embeddingQuery
    : baseParams.query;
  let identityQueries = null;
  if (multiIdentity) {
    const available = new Map(providers ?? []);
    if (baseParams.embeddings.identity) available.set(identityId(baseParams.embeddings.identity), baseParams.embeddings);
    identityQueries = await embedIdentityQueries(identityQueryText, knownIdentities, available, {
      signal: baseParams.signal, agentId: baseParams.agentId,
      budgetMs: Math.max(1, Math.min(baseParams.identityBudgetMs ?? 400, 400 - (phaseTimer?.elapsedMs?.() ?? 0))),
    });
  }
  const providerEmbeddings = baseParams.embeddings;
  const embedOptions = baseParams.signal
    ? { agentId: baseParams.agentId, signal: baseParams.signal }
    : { agentId: baseParams.agentId };
  const requestEmbeddings = Object.freeze({
    embedQuery: (text) => typeof providerEmbeddings.embedQuery === "function"
      ? providerEmbeddings.embedQuery(text, embedOptions)
      : providerEmbeddings.embed(text, embedOptions),
    embed: (text) => providerEmbeddings.embed(text, embedOptions),
  });
  const adaptiveWidthConfig = baseParams.adaptiveWidth
    ? normalizeAdaptiveWidthConfig(baseParams.adaptiveWidth)
    : null;
  const adaptiveWidthActive = Boolean(adaptiveWidthConfig?.active);
  const adaptiveWidthOn = adaptiveWidthConfig?.mode === "on";
  const contextPolicy = baseParams.contextPolicy?.config?.enabled ? baseParams.contextPolicy : null;
  const timerConfig = phaseTimer?.summary?.() || {};
  phaseTimer?.start("namespace-recall");
  const outerElapsedMs = phaseTimer?.elapsedMs?.();
  const outerStartedAt = Number.isFinite(outerElapsedMs) ? Date.now() - outerElapsedMs : undefined;
  try {
    const requestNow = Date.now();
    const canonicalSourceIndex = readDbs.findIndex((source) => source.sourceKind === "private");
    const settled = await Promise.allSettled(readDbs.map(async ({ namespace, sourceKind, optional, db }, index) => {
      const id = db.identity ? identityId(db.identity) : null;
      if (id && identityQueries && !identityQueries.vectors.has(id)) return { namespace, sourceKind, optional, identityId: id, result: { memories: [], canonical: [] } };
      const provider = id && providers ? providers.get(id) : providerEmbeddings;
      if (!provider) throw identityError("EMBEDDER_UNAVAILABLE", "no embedder for store identity");
      const routedEmbeddings = id ? {
        identity: db.identity,
        embedQuery: text => {
          if (text !== identityQueryText) return (provider.embedQuery ?? provider.embed).call(provider, text, embedOptions);
          if (identityQueries) return identityQueries.vectors.get(id);
          if (!queryPromises.has(id)) queryPromises.set(id, (provider.embedQuery ?? provider.embed).call(provider, text, embedOptions));
          return queryPromises.get(id);
        },
        embed: text => provider.embed(text, embedOptions),
      } : requestEmbeddings;
      const childTrace = trace
        ? createNamespaceChildRecallTrace(trace, baseParams.query)
        : undefined;
      const childTimer = createRecallPhaseTimer({
        softBudgetMs: timerConfig.softBudgetMs,
        hardTimeoutMs: timerConfig.hardTimeoutMs,
        logger: baseParams.logger,
        // The pipeline checks the soft budget on this child timer, so it
        // shares the outer clock: the budget counts from the recall's start
        // (E5 Task 8), not from this namespace's first phase.
        startedAt: outerStartedAt,
        // 7.25.3: same deadline and slot time as the outer recall; a
        // fallback noted here is counted once on the outer timer.
        ...(timerConfig.softDeadlineAt ? {
          softDeadlineAt: timerConfig.softDeadlineAt,
          processingStartedAt: timerConfig.processingStartedAt,
          minProcessingMs: timerConfig.minProcessingMs,
          onSoftBudgetFallback: () => phaseTimer?.noteSoftBudgetFallback?.(),
        } : {}),
      });
      const childStrictReadErrors = readDbs.length === 1
        ? (strictReadErrors || baseParams.strictReadErrors === true)
        : optional !== true;
      const result = await runRecallPipeline({
        ...baseParams,
        embeddings: routedEmbeddings,
        ...(multiIdentity ? { reranker: null } : {}),
        // Evaluate adaptiveWidth once on the merged namespace result below (avoid double evaluation).
        adaptiveWidth: readDbs.length > 1 || contextPolicy || multiIdentity ? null : baseParams.adaptiveWidth,
        dbTable: db.table,
        phaseTimer: childTimer,
        decisionTrace: childTrace,
        strictReadErrors: childStrictReadErrors,
        canonicalEnabled: index === canonicalSourceIndex ? baseParams.canonicalEnabled : false,
        retrievalLogger: null,
        deferFinalCap: true,
        candidateHardLimit: adaptiveWidthOn ? Math.max(100, adaptiveWidthConfig.maxExpandedMemories) : 100,
        now: requestNow,
      });
      if (typeof onNamespacePhases === "function") {
        onNamespacePhases(namespace, childTimer.summary().completed);
      }
      return { namespace, sourceKind, optional, identityId: id, result };
    }));
    const requiredSettled = settled.filter((result, index) => readDbs[index].optional !== true);
    const failure = combineNamespaceRecallFailures(requiredSettled);
    if (failure) throw failure;

    const namespaceResults = [];
    for (let index = 0; index < settled.length; index++) {
      const result = settled[index];
      if (result.status === "rejected") {
        trySafeWarn(baseParams.logger, `namespace-recall.${readDbs[index].namespace}`, result.reason);
        continue;
      }
      namespaceResults.push({
        namespace: result.value.namespace,
        sourceKind: result.value.sourceKind,
        identityId: result.value.identityId,
        ...result.value.result,
      });
    }
    let fusionInput = namespaceResults;
    // Was das Zeitfilter-Netz in den Vormischungen je Identität entfernt hat;
    // die laufen ohne Trace, die Endmischung trägt es in den Trace ein.
    const temporalRejected = [];
    if (multiIdentity) {
      // 7.20.8: Das Zeitfilter-Netz entscheidet über alle Namensräume, auch
      // über Identitäten hinweg; die Vormischung je Identität sieht nur ihre.
      const temporalInWindow = namespaceTemporalFilterHit(namespaceResults);
      const groups = new Map();
      for (const result of namespaceResults) {
        const group = groups.get(result.identityId) ?? [];
        group.push(result);
        groups.set(result.identityId, group);
      }
      fusionInput = fuseIdentityResults([...groups].map(([id, results]) => {
        const preMerged = mergeNamespaceRecallResults(results, { maxOut: 100, canonicalMaxItems: baseParams.canonicalMaxItems, dedupEnabled: baseParams.dedupEnabled, dedupJaccard: baseParams.dedupJaccard, logger: baseParams.logger, temporalInWindow });
        temporalRejected.push(...preMerged.temporalRejected);
        return { ...preMerged, identityId: id };
      }), { k: baseParams.rrfK ?? baseParams.embeddings.rrfK ?? 60 });
      // 7.20.10 (main only): the per-identity pre-merges already ranked by
      // the auto-recall quality weight, so the RRF score carries it. A
      // weightedScore from one identity's vector space must not order the
      // fused list (mergeNamespaceRecallResults prefers it over score).
      if (baseParams.autoRecallPolicy) {
        for (const result of fusionInput) {
          if (Array.isArray(result.memories)) result.memories = result.memories.map(({ weightedScore: _weightedScore, ...item }) => item);
        }
      }
      fusionInput.push(...namespaceResults.map(({ namespace, sourceKind, trace }) => ({ namespace, sourceKind, trace })));
    }
    // 7.21.2 (recall.contextWeighting): Herkunft gewichten braucht Nachrücker,
    // deshalb erst nach der Gewichtung auf topN kappen.
    const preMergeCap = adaptiveWidthOn
      ? Math.max(100, adaptiveWidthConfig.maxExpandedMemories)
      : (adaptiveWidthActive || (multiIdentity && baseParams.reranker) || contextPolicy ? 100 : baseParams.topN);
    let merged = mergeNamespaceRecallResults(fusionInput, {
      maxOut: preMergeCap,
      canonicalOutsideLimit: baseParams.canonicalOutsideLimit === true,
      canonicalMaxItems: baseParams.canonicalMaxItems,
      dedupEnabled: adaptiveWidthActive ? false : baseParams.dedupEnabled,
      dedupJaccard: baseParams.dedupJaccard,
      trace,
      logger: baseParams.logger,
      temporalRejected,
    });
    if (multiIdentity && baseParams.reranker && merged.memories.length > 1) {
      const controller = new AbortController();
      const remaining = Math.max(1, Math.min(baseParams.rerankerTimeoutMs ?? 200, 600 - (phaseTimer?.elapsedMs?.() ?? (performance.now() - identityStartedAt))));
      const rerankSignal = AbortSignal.any([controller.signal, ...(baseParams.signal ? [baseParams.signal] : [])]);
      try {
        const original = merged.memories;
        const docs = original.map(({ entry }) => {
          const baseText = entry.text || entry.summary || "";
          return rerankerDocumentText(entry, baseText, baseParams.rerankerGroupHeader, baseParams.summaryMaxWords, baseParams.query);
        });
        const ranking = await withTimeout(baseParams.reranker.rerank(baseParams.query, docs, original.length, { signal: rerankSignal }), remaining, "multi-identity rerank");
        const used = new Set();
        const ranked = ranking.filter(item => Number.isInteger(item.index) && item.index >= 0 && item.index < original.length && !used.has(item.index) && used.add(item.index)).map(item => original[item.index]);
        if (!used.size) throw new Error("reranker returned no valid indices");
        merged.memories = [...ranked, ...original.filter((_, index) => !used.has(index))];
        // 7.20.10 (main only): with the auto-recall rules the final order is
        // the score after rerank times the quality weight, as on the
        // single-identity path (applyAutoRecallPolicy in runRecallPipeline).
        if (baseParams.autoRecallPolicy) {
          const relevance = new Map();
          for (const item of ranking) {
            if (Number.isInteger(item.index) && Number.isFinite(item.relevance_score) && !relevance.has(item.index)) relevance.set(item.index, item.relevance_score);
          }
          const scored = original.map((item, index) => (relevance.has(index) ? { ...item, rerankScore: relevance.get(index) } : item));
          merged.memories = applyAutoRecallPolicy([...[...used].map((index) => scored[index]), ...scored.filter((_, index) => !used.has(index))], createAutoRecallPolicy(baseParams.autoRecallPolicy));
        }
      } catch (error) {
        if (baseParams.signal?.aborted || baseParams.rerankerFallbackOnError === false) throw error;
        merged.degraded = { reason: "reranker-unavailable", capability: "recall", detail: "rank fusion used after reranker failure" };
        trySafeWarn(baseParams.logger, "namespace-recall.reranker", error);
      } finally { controller.abort(); }
    }
    const baseTopN = baseParams.topN ?? 12;
    const dedupJaccard = Number.isFinite(baseParams.dedupJaccard) ? baseParams.dedupJaccard : 0.78;
    const singleChildAdaptive = (readDbs.length === 1 && !contextPolicy && !multiIdentity)
      ? (namespaceResults[0]?.adaptiveWidth ?? null)
      : null;
    let adaptiveWidthOutcome = null;
    if (adaptiveWidthOn) {
      if (contextPolicy) {
        const preKeep = Math.max(baseTopN, adaptiveWidthConfig.maxExpandedMemories);
        const weighted = applyContextWeighting(merged.memories, {
          request: contextPolicy.request,
          config: contextPolicy.config,
          sensitivityLookup: contextPolicy.sensitivityLookup,
          enqueueClassification: contextPolicy.enqueueClassification,
          limit: preKeep,
        });
        merged.memories = weighted.results;
        merged.contextCounts = weighted.counts;
      }
      adaptiveWidthOutcome = singleChildAdaptive ?? evaluateAdaptiveRecallWidth(merged.memories, baseTopN, adaptiveWidthConfig);
      const effectiveSlots = Math.max(
        0,
        adaptiveWidthOutcome.effectiveTopN - (baseParams.canonicalOutsideLimit === true ? 0 : merged.canonical.length),
      );
      merged.memories = baseParams.dedupEnabled !== false
        ? dedupResults(merged.memories, effectiveSlots, dedupJaccard, { maxPerGroup: adaptiveWidthOutcome.effectiveMaxPerGroup })
        : merged.memories.slice(0, effectiveSlots);
      merged.adaptiveWidth = adaptiveWidthOutcome;
    } else {
      if (adaptiveWidthActive) {
        adaptiveWidthOutcome = singleChildAdaptive ?? evaluateAdaptiveRecallWidth(merged.memories, baseTopN, adaptiveWidthConfig);
        const shadowCap = (multiIdentity && baseParams.reranker) || contextPolicy
          ? 100
          : Math.max(0, baseTopN - (baseParams.canonicalOutsideLimit === true ? 0 : merged.canonical.length));
        merged.memories = baseParams.dedupEnabled !== false
          ? dedupResults(merged.memories, shadowCap, dedupJaccard)
          : merged.memories.slice(0, shadowCap);
        merged.adaptiveWidth = adaptiveWidthOutcome;
      }
      if (contextPolicy) {
        const keep = Math.max(0, baseTopN - (baseParams.canonicalOutsideLimit === true ? 0 : merged.canonical.length));
        const weighted = applyContextWeighting(merged.memories, {
          request: contextPolicy.request,
          config: contextPolicy.config,
          sensitivityLookup: contextPolicy.sensitivityLookup,
          enqueueClassification: contextPolicy.enqueueClassification,
          limit: keep,
        });
        merged.memories = weighted.results.slice(0, keep);
        merged.contextCounts = weighted.counts;
      }
      // Mit canonicalOutsideLimit (automatischer Recall, 7.20.6) zaehlen die
      // kanonischen Treffer auch hier nicht gegen topN.
      if (multiIdentity && baseParams.reranker) merged.memories = merged.memories.slice(0, Math.max(0, baseTopN - (baseParams.canonicalOutsideLimit === true ? 0 : merged.canonical.length)));
    }
    if (adaptiveWidthOutcome) {
      baseParams.logger?.info?.(`namespace-recall: adaptive width mode=${adaptiveWidthOutcome.mode} triggered=${adaptiveWidthOutcome.triggered} widened=${adaptiveWidthOutcome.widened} topN=${baseTopN}->${adaptiveWidthOutcome.effectiveTopN} maxPerGroup=${adaptiveWidthOutcome.effectiveMaxPerGroup} tail=${adaptiveWidthOutcome.qualifyingTailCount} ratio=${adaptiveWidthOutcome.tailRatio.toFixed(3)} reason=${adaptiveWidthOutcome.reason}`);
      if (trace) {
        addTraceGuard(trace, {
          name: "adaptive-width",
          passed: adaptiveWidthOutcome.triggered,
          reason: `${adaptiveWidthOutcome.mode}: ${adaptiveWidthOutcome.reason} (tail=${adaptiveWidthOutcome.qualifyingTailCount}, ratio=${adaptiveWidthOutcome.tailRatio.toFixed(3)}, effectiveTopN=${adaptiveWidthOutcome.effectiveTopN}, maxPerGroup=${adaptiveWidthOutcome.effectiveMaxPerGroup})`,
        });
      }
    }
    if (identityQueries?.failures.length) {
      merged.degraded = { reason: "embedding-unavailable", capability: "recall", identities: identityQueries.failures };
      trySafeWarn(baseParams.logger, "namespace-recall.embedding-unavailable", new Error(JSON.stringify(identityQueries.failures)));
    }
    if (baseParams.adaptiveBudget?.enabled !== false) {
      const budgetCap = adaptiveWidthOutcome?.widened
        ? Math.max(baseParams.budget ?? 12, adaptiveWidthOutcome.effectiveTopN)
        : baseParams.budget;
      merged = applyMergedRecallBudget(merged, budgetCap, { canonicalOutsideBudget: baseParams.canonicalOutsideLimit === true });
    }
    // 7.21.1: Lief ein Namensraum ohne Anfragevektor (Schlüsselwort-/
    // Jüngste-Einträge-Rückfall), trägt das Ergebnis die Kennzeichnung.
    const fallbackResult = namespaceResults.find((result) => result.fallback);
    if (fallbackResult) merged.fallback = fallbackResult.fallback;
    // 7.26.1 (recall.decisionFilter, Standard aus): letzter Schritt, nach Merge,
    // Gewichtung, Kappung, Dedup und ACL; nie im Merge-Rerank-Fenster. Gibt es
    // keine Anfrage-Einstellung, bleibt der Pfad unberuehrt.
    if (baseParams.decisionFilter && merged.memories.length > 0) {
      const filtered = await baseParams.decisionFilter.runtime.apply({
        cfg: baseParams.decisionFilter.cfg,
        surface: baseParams.decisionFilter.surface,
        agentId: baseParams.memoryCtx?.agentId ?? baseParams.agentId,
        query: baseParams.embeddingQuery || baseParams.query,
        memories: merged.memories,
        docText: ({ entry }) => rerankerDocumentText(entry, entry.text || entry.summary || "", baseParams.rerankerGroupHeader, undefined, baseParams.query),
        phaseTimer,
        signal: baseParams.signal,
        fallback: Boolean(merged.fallback),
        trace,
        logger: baseParams.logger,
      });
      if (filtered.removed > 0) merged = { ...merged, memories: filtered.memories };
    }
    emitRetrievalLedger({
      retrievalLogger: baseParams.retrievalLogger,
      logger: baseParams.logger,
      entry: {
        agentId: baseParams.agentId,
        workspaceKey: baseParams.workspaceKey,
        query: baseParams.query,
        resultsCount: merged.memories.length,
        selectedIds: merged.memories.map((memory) => memory.entry.id),
      },
    });
    return merged;
  } catch (error) {
    try {
      phaseTimer?.fail?.("namespace-recall", error);
    } catch (phaseTimerError) {
      trySafeWarn(baseParams.logger, "namespace-recall.phaseTimer", phaseTimerError);
    }
    throw error;
  } finally {
    phaseTimer?.end("namespace-recall");
  }
}

function combineNamespaceRecallFailures(settled) {
  const failures = settled
    .filter((result) => result.status === "rejected")
    .map((result) => result.reason);
  if (failures.length === 0) return null;
  // Fix round 2: an aborted `raceAbort` (its own fresh error, distinct per
  // call — see lib/abort.js) carries `.settlement` exactly like a
  // `TimeoutError` and must be combined the same way, or a caller signal
  // shared across namespaces (runMergedNamespaceRecall reads private,
  // workspace and user concurrently) leaves every non-primary namespace's
  // LanceDB read still running on a released lease.
  const timeoutFailures = failures.filter((error) => (
    (error instanceof TimeoutError || isAbortError(error))
    && error.settlement
    && typeof error.settlement.then === "function"
  ));
  if (timeoutFailures.length === 0) return failures[0];
  const primary = timeoutFailures[0];
  const settlements = [...new Set(timeoutFailures.map((error) => error.settlement))];
  if (settlements.length > 1) {
    primary.settlement = settleAllNamespaceReads(settlements);
  }
  return primary;
}

async function settleAllNamespaceReads(settlements) {
  const outcomes = await Promise.allSettled(settlements);
  const failed = outcomes.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return outcomes.map((result) => result.value);
}

function createNamespaceChildRecallTrace(masterTrace, query) {
  const config = masterTrace?.config || {};
  return createRecallDecisionTrace({
    query,
    maxTextPreviewChars: config.maxTextPreviewChars,
    maxCandidates: config.maxCandidates,
    maxDecisions: config.maxDecisions,
    maxGuards: config.maxGuards,
    maxStoreDecisions: config.maxStoreDecisions,
    config,
  });
}

export { normalizeBoundedRecallInteger, resolveRuntimeRecallBudget, runMergedNamespaceRecall };
