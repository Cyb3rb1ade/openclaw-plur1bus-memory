/**
 * engine/recall/neo-prelude.js — the read half of the recall's neo prelude.
 *
 * Moved unchanged out of engine/recall/assemble-prompt-context.js (E5 Task 9)
 * so the warm-only recall path runs the same reads: the candidate window,
 * the query embedding (bounded by `neo.recall.global.embedTimeoutMs`), the
 * global candidate search and the lane routing. It reads the neo store and
 * never writes it; the injection mark and the hook counter stay with the
 * caller.
 */

import { NEO_AUTO_RECALL_LANES, NEO_DEFAULT_MAX_REFLECTIONS, routeNeoRecall } from "../../lib/neo-arch.js";
import { describeError } from "../../lib/log-redact.js";
import { applyContextWeightingToNeoLanes, isNeoItemWithheld, neoContextWeight } from "../../lib/recall-context.js";

/**
 * 7.21.1: Budget of the Neo prelude, counted from the start of the recall:
 * at most `neo.recall.global.embedTimeoutMs` and at most a quarter of
 * `runtime.recallTimeoutMs` (never below 250 ms).
 *
 * @param {number} recallTimeoutMs The scheduler's hard recall budget.
 * @param {number} embedTimeoutMs The configured Neo embedding budget.
 * @returns {number} milliseconds
 */
export function neoPreludeBudgetMs(recallTimeoutMs, embedTimeoutMs) {
  const budget = Number.isFinite(recallTimeoutMs) && recallTimeoutMs > 0 ? recallTimeoutMs : 12_000;
  const share = Math.max(250, Math.round(budget * 0.25));
  const embed = Number.isFinite(embedTimeoutMs) && embedTimeoutMs > 0 ? embedTimeoutMs : 4_000;
  return Math.min(embed, share);
}

/**
 * Route items into lanes under the origin rules of the requesting chat. The
 * lane places go to what may be shown: an item of another chat must not take
 * a place and then drop out.
 *
 * @param {object[]} items Neo items.
 * @param {string} prompt The prompt text.
 * @param {object} routeOptions Options of routeNeoRecall.
 * @param {object|null} [contextPolicy] Result of buildContextPolicy; null routes without origin rules.
 * @returns {{lanes: object, counts: object|null}} Weighted lanes and the counters of the origin rules.
 */
export function routeNeoLanes(items, prompt, routeOptions, contextPolicy = null) {
  const plain = routeNeoRecall(items, prompt, routeOptions);
  if (!contextPolicy?.config?.enabled) return { lanes: plain, counts: null };
  // This pass also queues the classification of the best held-back items.
  const first = applyContextWeightingToNeoLanes(plain, contextPolicy);
  const { filteredConfidential, filteredSuspect, foreignPassed, downweighted, capped } = first.counts;
  let { queued } = first.counts;
  if (!filteredConfidential && !filteredSuspect && !foreignPassed && !downweighted && !capped) return first;
  // Items already judged unfit took places above. Without this, the unjudged
  // ones behind them would never be classified. The lane places stay the limit.
  if (contextPolicy.enqueueClassification && filteredConfidential + filteredSuspect > queued) {
    queued = applyContextWeightingToNeoLanes(routeNeoRecall(items, prompt, {
      ...routeOptions,
      contextWeight: item => (isNeoItemWithheld(item, contextPolicy) ? null : { weight: 1, foreign: false }),
    }), contextPolicy).counts.queued;
  }
  const { lanes, counts } = applyContextWeightingToNeoLanes(routeNeoRecall(items, prompt, {
    ...routeOptions,
    contextWeight: item => neoContextWeight(item, contextPolicy),
    maxForeign: contextPolicy.config.maxForeignPerBlock,
  }), { ...contextPolicy, enqueueClassification: null });
  return { lanes, counts: { ...counts, filteredConfidential, filteredSuspect, queued, capped } };
}

/**
 * Read the neo candidates for one prompt and route them into lanes. Fills
 * the prelude's `windowMs`, `embedMs`, `embedTimedOut`, `globalMs` and
 * `lanesMs` fields as it goes.
 *
 * @param {object} args
 * @param {object} args.neoStore A neo store (only its read methods are used).
 * @param {object} args.requester The neo requester (ACL filter and embedding agent).
 * @param {string} args.prompt The prompt text.
 * @param {object} args.embeddings Embedding provider (`embedQuery` or `embed`).
 * @param {number} args.embedTimeoutMs Budget for the query embedding.
 * @param {symbol} args.timeoutSymbol Sentinel the embedding timeout resolves with.
 * @param {(store: object, items: object[], queryVector: number[]|null, requester: object, contextPolicy?: object|null) => Set<string>|null} args.runNeoGlobalSearch Global candidate search.
 * @param {object} args.logger Host logger.
 * @param {Record<string, any>} args.prelude Prelude timing record, mutated.
 * @param {string} [args.embeddingQuery] 7.20.10: text the query vector is
 *   computed from (the prompt without host envelopes, cleanQueryForEmbedding),
 *   the same text the LanceDB recall embeds so the embedding cache hits.
 *   Empty or missing: the prompt.
 * @param {{sessionKey?: string, since?: number}} [args.sessionEcho] 7.20.10:
 *   the running conversation (normalized session key and the cutoff from
 *   resolveSessionEchoCutoff); its records still in context are left out.
 * @param {{maxReflections?: number, laneMinRelevance?: object|number|null}} [args.neoPromptRecall]
 *   7.20.10: neo.recall.maxReflections / laneMinRelevance.
 * @param {number|null} [args.deadlineAt] 7.21.1: absolute end of the
 *   prelude budget (epoch ms). The embedding wait is cut to what is left,
 *   and once the deadline has passed (a slow embedding, or a main-thread
 *   stall the timer could not interrupt) the global search and the lane
 *   routing are skipped: the prelude returns empty lanes and sets
 *   `prelude.budgetExceeded`, so the store recall keeps its share of the
 *   recall budget. Without a deadline nothing changes.
 * @param {object|null} [args.contextPolicy] Origin rules of the requesting chat.
 * @returns {Promise<{neoItems: object[], queryVector: number[]|null, neoGlobalIds: Set<string>|null, neoLanes: object, contextCounts?: object|null, routeOptions: object}>}
 *   `routeOptions` are the lane options used, so the caller can route the
 *   pool again after its dedupe against the LanceDB block.
 */
export async function readNeoPrelude({ neoStore, requester, prompt, embeddings, embedTimeoutMs, timeoutSymbol, runNeoGlobalSearch, logger, prelude, embeddingQuery, sessionEcho, neoPromptRecall, deadlineAt = null, contextPolicy = null }) {
  // Kick off the query embedding BEFORE the synchronous disk scan of neo candidates
  // so network/IPC latency overlaps with local disk I/O.
  const embedStartedAt = Date.now();
  const neoEmbedQuery = typeof embeddingQuery === "string" && embeddingQuery.trim() ? embeddingQuery : prompt;
  const embedPromise = Promise.resolve().then(() => (
    typeof embeddings.embedQuery === "function"
      ? embeddings.embedQuery(neoEmbedQuery, { agentId: requester.requesterAgentId })
      : embeddings.embed(neoEmbedQuery, { agentId: requester.requesterAgentId })
  ));
  // The read below can throw, and then nobody awaits the embedding any more.
  embedPromise.catch((error) => logger.debug(`plur1bus-neo: prompt query embedding unavailable: ${describeError(error)}`));
  const windowStartedAt = Date.now();
  // 7.20.10: keine Behavior Cards mehr im Auto-Recall (Lane
  // behavior_cards enthielt nur Überlauf; die Karten haben keinen
  // Scope und sind meist conflict/candidate). memory_search liest sie weiter.
  const neoItems = [...neoStore.readCandidates(500, requester)];
  prelude.windowMs = Date.now() - windowStartedAt;
  let queryVector = null;
  // 7.21.1: Hat die Frist die Wartezeit gekürzt und läuft das Embedding in
  // diese Frist, ist das Budget erschöpft — auch wenn der Timer eine
  // Millisekunde vor der Frist feuert.
  let cutByDeadline = false;
  try {
    let embedTimer = null;
    const waitMs = Number.isFinite(deadlineAt) ? Math.max(0, Math.min(embedTimeoutMs, deadlineAt - Date.now())) : embedTimeoutMs;
    cutByDeadline = Number.isFinite(deadlineAt) && waitMs < embedTimeoutMs;
    const embedTimeout = new Promise((resolve) => { embedTimer = setTimeout(() => resolve(timeoutSymbol), waitMs); });
    try {
      const outcome = await Promise.race([embedPromise, embedTimeout]);
      if (outcome === timeoutSymbol) {
        prelude.embedTimedOut = true;
        logger.warn(`plur1bus-neo: prompt query embedding exceeded ${waitMs} ms, continuing without vector`);
      } else {
        queryVector = outcome;
      }
    } finally {
      if (embedTimer) clearTimeout(embedTimer);
    }
  } catch { /* logged where the promise is created */ }
  prelude.embedMs = Date.now() - embedStartedAt;
  // 7.21.1: Frist vorbei (langsames Embedding oder ein Stall des
  // Main-Threads, den kein Timer unterbrechen kann): keine globale Suche und
  // kein Routing mehr, der Store-Recall bekommt den Rest des Budgets.
  if (Number.isFinite(deadlineAt) && (Date.now() >= deadlineAt || (cutByDeadline && prelude.embedTimedOut))) {
    prelude.budgetExceeded = true;
    logger.warn(`plur1bus-neo: recall prelude budget exhausted after ${Date.now() - (prelude.startedAt ?? embedStartedAt)} ms, skipping global search and lanes`);
    return { neoItems, queryVector, neoGlobalIds: null, neoLanes: {}, routeOptions: null };
  }
  let neoGlobalIds = null;
  const globalStartedAt = Date.now();
  try {
    neoGlobalIds = runNeoGlobalSearch(neoStore, neoItems, queryVector, requester, contextPolicy);
  } catch (globalErr) {
    logger.warn(`plur1bus-neo: global candidate search failed: ${describeError(globalErr)}`);
  }
  prelude.globalMs = Date.now() - globalStartedAt;
  // Global search is synchronous and may consume the remaining prelude budget.
  if (Number.isFinite(deadlineAt) && Date.now() >= deadlineAt) {
    prelude.budgetExceeded = true;
    return { neoItems, queryVector, neoGlobalIds: null, neoLanes: {}, routeOptions: null };
  }
  const lanesStartedAt = Date.now();
  // 7.20.10: Lanes nur bei passender Kategorie (assistant_* nur als
  // Reflexion, höchstens neo.recall.maxReflections), ohne recent_turns
  // und behavior_cards, ohne Selbst-Echo der aktuellen Anfrage und
  // ohne Einträge des laufenden Gesprächs, die noch im Kontext
  // stehen (gleicher Stichtag wie session-echo im LanceDB-Block).
  const routeOptions = {
    ...requester,
    queryVector,
    lanes: NEO_AUTO_RECALL_LANES,
    maxPerLane: 2,
    minScore: 0.08,
    excludeQueryEcho: true,
    sessionEcho: {
      sessionKey: sessionEcho?.sessionKey || "",
      since: sessionEcho?.since,
    },
    strictLanes: true,
    laneCaps: { agent_private_reflections: neoPromptRecall?.maxReflections ?? NEO_DEFAULT_MAX_REFLECTIONS },
    laneMinRelevance: neoPromptRecall?.laneMinRelevance ?? null,
  };
  const { lanes: neoLanes, counts: contextCounts } = routeNeoLanes(neoItems, prompt, routeOptions, contextPolicy);
  prelude.lanesMs = Date.now() - lanesStartedAt;
  return { neoItems, queryVector, neoGlobalIds, neoLanes, contextCounts, routeOptions };
}
