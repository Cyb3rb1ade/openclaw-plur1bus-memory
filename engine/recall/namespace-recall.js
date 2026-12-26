/**
 * engine/recall/namespace-recall.js — the merged multi-namespace recall and its budget helpers.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { existsSync } from "node:fs";
import { hasPendingRetrievals, processRetrievalLedger, queueRetrievalFeedback, updateFeedbackDynamics } from "../../lib/jobs/memory-dynamics-maintenance.js";
import { buildRemPartitions } from "../../lib/dreaming/rem-dream.js";
import { createRetrievalLedgerEntry } from "../../lib/memory-dynamics.js";
import { applyContextWeighting, createOriginGate } from "../../lib/recall-context.js";
import { evaluateAdaptiveRecallWidth, normalizeAdaptiveWidthConfig } from "../../lib/recall-adaptive-width.js";
import { identityError, identityId, embedIdentityQueries, fuseIdentityResults } from "../../lib/providers/embedding-identity.js";
import { applyAutoRecallPolicy, createAutoRecallPolicy, dedupResults, emitRetrievalLedger, mergeNamespaceRecallResults, namespaceTemporalFilterHit, normalizeRecallLimit, rerankerDocumentText, rerankScoreOf, runRecallPipeline } from "../../lib/recall-pipeline.js";
import { applyRecallBudget, resolveRecallBudget } from "../../lib/recall-budget.js";
import { addTraceDecision, addTraceGuard, createRecallDecisionTrace } from "../../lib/recall-decision-trace.js";
import { createRecallPhaseTimer } from "../../lib/recall-phase-timer.js";
import { withTimeout, TimeoutError } from "../../lib/with-timeout.js";
import { isAbortError, raceAbort, throwIfAborted } from "../../lib/abort.js";
import { trySafeWarn } from "../../lib/safe-logging.js";
import { writeNeoPatiently } from "../../lib/neo-arch.js";

// User copies may have been shared by a different agent. Bind each read
// and its corresponding update to that source, retaining the request ACL.
export function userRetrievalDb(db, partition, ctx, createPartitionScopedDb) {
  const sources = new Map();
  return {
    dbPath: db.dbPath, writeKey: db.writeKey?.bind(db),
    async getById(id) {
      const row = await db.getById(id);
      if (!row) return null;
      const agentId = row.agentId || row.storedBy || partition.agentId;
      const scoped = createPartitionScopedDb(db, { ...partition, agentId }, ctx);
      const checked = await scoped.getById(id);
      if (checked) sources.set(id, scoped);
      return checked;
    },
    update(id, patch, options) { return sources.get(id).update(id, patch, options); },
  };
}

function retrievalKey(partition, local) {
  return local ? "local:" + partition.key : partition.workspaceIdentity || partition.ownerUserId || partition.agentId;
}

// Only remember empty local partitions. Every append invalidates the hint,
// and a restart rechecks the journal without relying on process state.
const emptyLocalLedgers = new Map();

/** Bind a locally stored correction to the same partition as recall.
 * @param {object} store Physical agent journal
 * @param {object} partition Authorized workspace or user partition
 * @returns {string} Logical key for the new feedback entry
 */
export function localFeedbackKey(store, partition) {
  if (store.paths?.retrievalLedger) emptyLocalLedgers.delete(store.paths.retrievalLedger + ":" + partition.key);
  return retrievalKey(partition, true);
}

/** Drain non-private hits only under their matching user or workspace context. */
export function createUserLedgerMaintenance({
  runtimeScheduler, workspacePolicyGuard, sharedMemoryPool, pool, createPartitionScopedDb, detachPostTurnWork, logger, userReceipts,
}) {
  return (ctx, partition, store, local = false, appended = false) => {
    const key = local && store.paths?.retrievalLedger ? store.paths.retrievalLedger + ":" + partition.key : null;
    if (key && appended) emptyLocalLedgers.delete(key);
    if (key && emptyLocalLedgers.get(key) === true) return;
    const matches = partition.scope === "user"
      ? ctx?.userPrincipal && ctx.userPrincipal === partition.ownerUserId
      : local && partition.scope === "workspace" && ctx?.workspaceIdentity && ctx.workspaceIdentity === partition.workspaceIdentity;
    if (!matches || ctx.agentId !== partition.agentId || !workspacePolicyGuard.automatic(ctx).allowed) return;
    return runtimeScheduler.enqueueCapture(ctx.agentId, { background: true }, detachPostTurnWork(async signal => {
      if (signal.aborted || !workspacePolicyGuard.automatic(ctx).allowed) return;
      const scope = { agentId: ctx.agentId, workspaceKey: retrievalKey(partition, local) };
      if (key && !appended) {
        const check = {};
        if (emptyLocalLedgers.size >= 1024) emptyLocalLedgers.delete(emptyLocalLedgers.keys().next().value);
        emptyLocalLedgers.set(key, check);
        const pending = await hasPendingRetrievals(store, scope);
        if (!pending) {
          if (emptyLocalLedgers.get(key) === check) emptyLocalLedgers.set(key, true);
          return;
        }
      }
      const drain = async db => {
        await db.init();
        const scoped = local ? createPartitionScopedDb(db, partition, ctx)
          : userRetrievalDb(db, partition, ctx, createPartitionScopedDb);
        return processRetrievalLedger(scoped, store, {
          ...scope, signal, logger, maxUpdates: 100,
          receipts: local ? undefined : userReceipts?.(partition.ownerUserId),
        });
      };
      return local ? pool.withWriteDb(ctx.agentId, drain) : sharedMemoryPool.withUserDb(ctx, drain);
    }));
  };
}

/** Use the same physical store and logical ledger key as nightly consolidation. */
export function logSelectedRetrievals(params, memories, fusedNamespaces) {
  const { agentId, query, memoryCtx, createOwnerBoundNeoStore, logger, retrievalLogger } = params;
  if (!createOwnerBoundNeoStore) {
    emitRetrievalLedger({ retrievalLogger, logger, entry: {
      agentId, query, workspaceKey: params.workspaceKey, resultsCount: memories.length,
      selectedIds: memories.map(memory => memory.entry.id),
    } });
    return;
  }
  const timestamp = Date.now();
  const byScope = new Map();
  for (const { entry, namespace } of memories) {
    const source = fusedNamespaces?.get(entry.id) ?? namespace;
    const scope = source === "shared-workspace" ? "workspace" : source === "shared-user" ? "user"
      : ["workspace", "user"].includes(entry.scope) ? "local:" + entry.scope : "agent-private";
    if (!byScope.has(scope)) byScope.set(scope, []);
    byScope.get(scope).push(entry.id);
  }
  const sessionId = memoryCtx?.sessionId || memoryCtx?.sessionKey;
  if (sessionId && memories.length === 0) byScope.set("agent-private", []);
  const partitions = buildRemPartitions(memoryCtx);
  const privatePartition = partitions.find(p => p.scope === "agent-private");
  function record(partition, local) {
    const selectedIds = byScope.get((local ? "local:" : "") + partition.scope);
    const drain = (local || partition.scope === "user") && params.scheduleUserLedger;
    if (!selectedIds && !drain) return;
    const workspaceKey = retrievalKey(partition, local);
    if (params.feedbackTargets && selectedIds) {
      for (const id of selectedIds) params.feedbackTargets.set(id, { partition: partition.key, local });
    }
    emitRetrievalLedger({
      logger,
      retrievalLogger: async info => {
        const store = createOwnerBoundNeoStore(local ? privatePartition : partition);
        if (selectedIds) await writeNeoPatiently(store, "appendRetrievalLedger", [createRetrievalLedgerEntry({ ...info, sessionId })]);
        // A correction may queue feedback before this agent's first recall.
        else if (!(store.paths?.retrievalLedger && existsSync(store.paths.retrievalLedger))
            && !(local && store.paths?.runs && existsSync(store.paths.runs))) return;
        if (drain) return drain(memoryCtx, partition, store, local, Boolean(selectedIds));
      },
      entry: { agentId, query, workspaceKey, timestamp, resultsCount: selectedIds?.length, selectedIds },
    });
  }
  for (const partition of partitions) {
    record(partition, false);
    if (privatePartition && partition !== privatePartition) record(partition, true);
  }
}

/** Resolve each target again from the current principal. Saved route keys
 * only narrow this set. They never authorize loading another owner's table.
 */
export function scheduleReplyFeedback(deps, ctx, pending, feedback, schedule) {
  if (ctx?.agentId !== pending.agentId || !["positive", "negative"].includes(feedback)
      || !deps.workspacePolicyGuard.automatic(ctx).allowed) return;
  const partitions = buildRemPartitions(ctx);
  const own = partitions.find(p => p.scope === "agent-private");
  if (!own) return;
  const targets = new Map(pending.feedbackTargets ?? []);
  const groups = new Map();
  for (const id of pending.memoryIds) {
    // Older outcomes have no physical route and may only use the private pool.
    const target = pending.feedbackTargets === undefined ? { partition: own.key, local: false } : targets.get(id);
    const partition = partitions.find(p => p.key === target?.partition);
    if (!partition || typeof target.local !== "boolean" || (target.local && partition === own)) continue;
    const key = retrievalKey(partition, target.local);
    if (!groups.has(key)) groups.set(key, { partition, local: target.local, ids: [] });
    groups.get(key).ids.push(id);
  }
  for (const [workspaceKey, { partition, local, ids }] of groups) {
    const store = deps.createOwnerBoundNeoStore(local ? own : partition);
    const agentId = ctx.agentId;
    if (feedback === "positive") {
      for (const id of ids) queueRetrievalFeedback(store, { agentId, workspaceKey, id, eventId: pending.id });
    }
    schedule(async () => {
      if (!deps.workspacePolicyGuard.automatic(ctx).allowed) return;
      const sharedUser = !local && partition.scope === "user";
      if (feedback === "positive" && (local || sharedUser)) {
        return deps.scheduleUserLedger(ctx, partition, store, local, true);
      }
      const run = async raw => {
        await raw.init();
        const db = sharedUser ? userRetrievalDb(raw, partition, ctx, deps.createPartitionScopedDb)
          : deps.createPartitionScopedDb(raw, partition, ctx);
        if (feedback === "positive") return processRetrievalLedger(db, store, { agentId, workspaceKey, logger: deps.logger });
        for (const id of ids) {
          try {
            await updateFeedbackDynamics(db, id, "negative");
          } catch (error) {
            // One id with several rows must not cost the others their feedback.
            if (error?.code !== "PLUR1BUS_AMBIGUOUS_ID") throw error;
            deps.logger?.debug?.(`[dynamics] memory ${id} is ambiguous, skipping negative feedback`);
          }
        }
      };
      if (sharedUser) return deps.sharedMemoryPool.withUserDb(ctx, run);
      if (!local && partition.scope === "workspace") return deps.sharedMemoryPool.withWorkspaceDb(ctx, run);
      return deps.pool.withWriteDb(agentId, run);
    }, { entries: ids.length });
  }
}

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

const isForeign = (item) => item.contextRelation !== undefined && item.contextRelation !== "sameChat";

/**
 * Weigh ranked rows by their origin, best first. selectRows applies the foreign
 * limit later: a row beyond it must not suppress a copy from this chat.
 */
function weighByOrigin(memories, contextPolicy) {
  const { results, counts } = applyContextWeighting(memories, {
    ...contextPolicy, config: { ...contextPolicy.config, maxForeignPerBlock: Infinity },
  });
  return { memories: results, counts };
}

/**
 * Give the places to ranked rows: skip duplicates of a row that has one, and
 * foreign rows beyond their limit.
 * @returns {{memories: Array<object>, capped: number}} `capped`: foreign rows beyond the limit
 */
function selectRows(memories, slots, { dedupEnabled, dedupJaccard, maxPerGroup, maxForeign = Infinity }) {
  let capped = 0;
  const admit = (item, taken) => {
    if (!isForeign(item) || taken.filter(isForeign).length < maxForeign) return true;
    capped++;
    return false;
  };
  if (dedupEnabled) return { memories: dedupResults(memories, slots, dedupJaccard, { maxPerGroup, admit }), capped };
  const out = [];
  for (const item of memories) {
    if (out.length >= slots) break;
    if (admit(item, out)) out.push(item);
  }
  return { memories: out, capped };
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
  // The identity steps count from their own start and end with the recall, so
  // queue wait and prelude do not use up their budget.
  const recallRemainingMs = () => phaseTimer?.remainingMs?.() ?? Infinity;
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
    // The writable proxy may route this agent to a different namespace.
    if (baseParams.embeddings.identity) {
      const id = identityId(baseParams.embeddings.identity);
      if (!available.has(id)) available.set(id, baseParams.embeddings);
    }
    const embedRemainingMs = Number.isFinite(baseParams.embedDeadlineAt) ? baseParams.embedDeadlineAt - Date.now() : Infinity;
    identityQueries = await embedIdentityQueries(identityQueryText, knownIdentities, available, {
      signal: baseParams.signal, agentId: baseParams.agentId,
      budgetMs: Math.max(1, Math.min(baseParams.identityBudgetMs ?? 400, embedRemainingMs, recallRemainingMs())),
    });
  }
  const useKeywordFallback = baseParams.keywordFallback === true && identityQueries?.vectors.size === 0;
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
    // One per namespace: a copy in another table can have another origin.
    const originGates = readDbs.map(() => createOriginGate(contextPolicy));
    const canonicalSourceIndex = readDbs.findIndex((source) => source.sourceKind === "private");
    const settled = await Promise.allSettled(readDbs.map(async ({ namespace, sourceKind, optional, db }, index) => {
      const id = db.identity ? identityId(db.identity) : null;
      if (id && identityQueries && !identityQueries.vectors.has(id) && !useKeywordFallback) return { namespace, sourceKind, optional, identityId: id, result: { memories: [], canonical: [] } };
      const provider = id && providers ? providers.get(id) : providerEmbeddings;
      if (!provider && !useKeywordFallback) throw identityError("EMBEDDER_UNAVAILABLE", "no embedder for store identity");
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
        embeddingUnavailable: useKeywordFallback && Boolean(id),
        // Keep adaptive fetching and tail reranking, defer only the decision.
        deferAdaptiveWidth: readDbs.length > 1 || Boolean(contextPolicy) || multiIdentity,
        dbTable: db.table,
        phaseTimer: childTimer,
        decisionTrace: childTrace,
        strictReadErrors: childStrictReadErrors,
        canonicalEnabled: index === canonicalSourceIndex ? baseParams.canonicalEnabled : false,
        retrievalLogger: null,
        deferFinalCap: true,
        candidateHardLimit: adaptiveWidthOn ? Math.max(100, adaptiveWidthConfig.maxExpandedMemories) : 100,
        now: requestNow,
        originGate: originGates[index],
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
    const originCounts = { filteredConfidential: 0, filteredSuspect: 0, queued: 0 };
    const rankedPlaces = Math.max(baseParams.topN ?? 12, (baseParams.reranker && baseParams.rerankCandidates) || (baseParams.candidateTopK ?? 40));
    for (const gate of originGates) {
      gate?.queueClassification(rankedPlaces);
      for (const key of Object.keys(originCounts)) originCounts[key] += gate?.counts[key] ?? 0;
    }
    // With a policy duplicates stay until the rows are weighed: the copy from
    // this chat must win over a foreign one that ranked higher before.
    const mergeDedup = contextPolicy ? false : baseParams.dedupEnabled;
    let fusionInput = namespaceResults;
    let fusedNamespaces;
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
        const preMerged = mergeNamespaceRecallResults(results, { maxOut: contextPolicy ? 100 * results.length : 100, canonicalMaxItems: baseParams.canonicalMaxItems, dedupEnabled: mergeDedup, dedupJaccard: baseParams.dedupJaccard, logger: baseParams.logger, temporalInWindow });
        temporalRejected.push(...preMerged.temporalRejected);
        return { ...preMerged, identityId: id };
      }), { k: baseParams.rrfK ?? baseParams.embeddings.rrfK ?? 60 });
      // The final merge uses one synthetic namespace for fused hits.
      fusedNamespaces = new Map(fusionInput.flatMap(group => group.memories.map(hit => [hit.entry.id, hit.namespace])));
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
    const perNamespaceCap = adaptiveWidthOn ? Math.max(100, adaptiveWidthConfig.maxExpandedMemories) : 100;
    const preMergeCap = contextPolicy
      ? perNamespaceCap * readDbs.length
      : (adaptiveWidthActive || (multiIdentity && baseParams.reranker) ? perNamespaceCap : baseParams.topN);
    let merged = mergeNamespaceRecallResults(fusionInput, {
      maxOut: preMergeCap,
      canonicalOutsideLimit: baseParams.canonicalOutsideLimit === true,
      canonicalMaxItems: baseParams.canonicalMaxItems,
      dedupEnabled: adaptiveWidthActive ? false : mergeDedup,
      dedupJaccard: baseParams.dedupJaccard,
      trace,
      logger: baseParams.logger,
      temporalRejected,
    });
    const baseTopN = baseParams.topN ?? 12;
    const selection = {
      dedupEnabled: baseParams.dedupEnabled !== false,
      dedupJaccard: Number.isFinite(baseParams.dedupJaccard) ? baseParams.dedupJaccard : 0.78,
      maxForeign: contextPolicy?.config.maxForeignPerBlock,
    };
    const mergeRerank = multiIdentity && !useKeywordFallback && baseParams.reranker && merged.memories.length > 1;
    const rerankRemainingMs = mergeRerank ? recallRemainingMs() : 0;
    const softBudgetSpent = mergeRerank && baseParams.softBudgetFallback !== false && phaseTimer?.isSoftBudgetExceeded?.() === true;
    if (mergeRerank && (softBudgetSpent || rerankRemainingMs <= 0)) {
      if (softBudgetSpent) phaseTimer.noteSoftBudgetFallback?.();
      merged.degraded = { reason: "reranker-unavailable", capability: "recall", detail: "rank fusion used, no time left for the reranker" };
    } else if (mergeRerank) {
      const controller = new AbortController();
      const timeoutMs = Math.max(1, Math.min(baseParams.rerankerTimeoutMs ?? 200, 600, rerankRemainingMs));
      const rerankSignal = AbortSignal.any([controller.signal, ...(baseParams.signal ? [baseParams.signal] : [])]);
      try {
        // The reranker reads the best rows by origin, too. Its score replaces
        // the rank fusion, so the weight itself is applied after it.
        const original = contextPolicy
          ? selectRows(weighByOrigin(merged.memories.map((row) => ({ ...row, row })), contextPolicy).memories, perNamespaceCap,
            { ...selection, dedupEnabled: selection.dedupEnabled && !adaptiveWidthActive, maxForeign: Infinity }).memories.map(({ row }) => row)
          : merged.memories;
        const cap = normalizeRecallLimit(baseParams.rerankCandidates);
        const input = cap > 0 ? original.slice(0, Math.max(baseTopN, cap)) : original;
        const docs = input.map(({ entry }) => {
          const baseText = entry.text || entry.summary || "";
          return rerankerDocumentText(entry, baseText, baseParams.rerankerGroupHeader, baseParams.summaryMaxWords, baseParams.query);
        });
        const ranking = await withTimeout(
          raceAbort(baseParams.reranker.rerank(baseParams.query, docs, input.length, { signal: rerankSignal }), baseParams.signal, "recall aborted"),
          timeoutMs, "multi-identity rerank",
        );
        const used = new Set();
        const ranked = ranking.filter(item => Number.isInteger(item.index) && item.index >= 0
          && item.index < input.length && !used.has(item.index) && used.add(item.index));
        if (!used.size) throw new Error("reranker returned no valid indices");
        // Preserve the provider order through the context sort, including tool calls.
        let ceiling = Infinity;
        const scored = ranked.map((item, position) => {
          ceiling = Math.min(ceiling, rerankScoreOf(item, position, ranked.length));
          return { ...input[item.index], rerankScore: ceiling };
        });
        // Unranked rows can fill vacancies but have no comparable provider score.
        const tail = original.filter((_, index) => !used.has(index))
          .map(item => ({ ...item, rerankScore: Math.min(ceiling, 0) }));
        merged.memories = applyAutoRecallPolicy([...scored, ...tail], createAutoRecallPolicy(baseParams.autoRecallPolicy));
      } catch (error) {
        throwIfAborted(baseParams.signal, "recall aborted");
        if (baseParams.rerankerFallbackOnError === false) throw error;
        merged.degraded = { reason: "reranker-unavailable", capability: "recall", detail: "rank fusion used after reranker failure" };
        trySafeWarn(baseParams.logger, "namespace-recall.reranker", error);
      } finally { controller.abort(); }
    }
    if (contextPolicy) {
      const { memories, counts } = weighByOrigin(merged.memories, contextPolicy);
      merged.memories = memories;
      for (const [key, count] of Object.entries(originCounts)) counts[key] += count;
      merged.contextCounts = counts;
    }
    const singleChildAdaptive = (readDbs.length === 1 && !contextPolicy && !multiIdentity)
      ? (namespaceResults[0]?.adaptiveWidth ?? null)
      : null;
    const adaptiveWidthOutcome = adaptiveWidthActive
      ? (singleChildAdaptive ?? evaluateAdaptiveRecallWidth(merged.memories, baseTopN, adaptiveWidthConfig))
      : null;
    // Mit canonicalOutsideLimit (automatischer Recall, 7.20.6) zaehlen die
    // kanonischen Treffer auch hier nicht gegen topN.
    const slots = Math.max(0, (adaptiveWidthOn ? adaptiveWidthOutcome.effectiveTopN : baseTopN)
      - (baseParams.canonicalOutsideLimit === true ? 0 : merged.canonical.length));
    const lateRanking = Boolean(contextPolicy) || (multiIdentity && Boolean(baseParams.reranker));
    if (adaptiveWidthActive || contextPolicy) {
      const { memories, capped } = selectRows(merged.memories, lateRanking && !adaptiveWidthOn ? perNamespaceCap : slots, {
        ...selection, maxPerGroup: adaptiveWidthOn ? adaptiveWidthOutcome.effectiveMaxPerGroup : undefined,
      });
      if (trace && contextPolicy) {
        const kept = new Set(memories);
        for (const { entry } of merged.memories.filter((item) => !kept.has(item))) {
          addTraceDecision(trace, { memoryId: entry.id, action: "deduped", stage: "origin-dedup", reason: "duplicate, or beyond the limit for other chats" });
        }
      }
      merged.memories = memories;
      if (contextPolicy) merged.contextCounts.capped = capped;
    }
    if (lateRanking) merged.memories = merged.memories.slice(0, slots);
    if (contextPolicy) merged.contextCounts.foreignPassed = merged.memories.filter(isForeign).length;
    if (adaptiveWidthOutcome) merged.adaptiveWidth = adaptiveWidthOutcome;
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
    // 7.26.2 (recall.decisionFilter, Standard an): letzter Schritt, nach Merge,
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
    logSelectedRetrievals(baseParams, merged.memories, fusedNamespaces);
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
