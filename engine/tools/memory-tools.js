/**
 * engine/tools/memory-tools.js
 *
 * The model-facing memory tools — `memory_recall`, `memory_search`,
 * `memory_expand`, `memory_store`, `memory_forget` and `knowledge_update` (was
 * index.js:7672-8514, the body of the factory the OpenClaw host is
 * handed by `registerTool`).
 *
 * Pure engine: the factory never touches the OpenClaw plugin surface. Its only host
 * contact is the per-call tool context OpenClaw passes in, which arrives as
 * the arrow's `toolCtx` parameter (`workspaceDir`, `workspaceKey`, the agent
 * binding) and is handed straight to `resolveToolMemoryRequestContext`.
 * Everything else is destructured once, at construction time, from the engine
 * context.
 *
 * The destructive-op gate (`security.allowModelDestructiveMemoryOps`)
 * controls access to model-facing mutations.
 */

import { classifySensitivityByRules } from "../../lib/sensitivity.js";
import { buildContextPolicy, chatContextFromSessionKey, contextAllows, isSubagentCompletionTurn, originRelation, resolveContextWeightingConfig, verifyOwnerDirectChat } from "../../lib/recall-context.js";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { applyAuthoritativeSupersession, recordRenderedSupersession } from "../../lib/supersession-recall.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { categorizeMemoryWithReason, MEMORY_CATEGORIES, MEMORY_ORIGINS, MEMORY_SCOPES } from "../../lib/categorize.js";
import { serializeEmotionalValence } from "../../lib/emotion.js";
import { decideEpistemicStatusForCapture } from "../../lib/epistemic-capture.js";
import { stripFrontmatter, withFrontmatter } from "../../lib/frontmatter.js";
import { validateMemoryText } from "../../lib/input-limits.js";
import { checkMaxPromotions, computeContentHash, isKnowledgePromoted, recordKnowledgePromotion } from "../../lib/jobs/schicht15-tracker.js";
import { DEFAULT_MEMORY_DISPLAY_CHARS } from "../../lib/inject-budget.js";
import { selectQueryMatchedExcerpt } from "../../lib/knowledge-lexical.js";
import { isUserBoundKnowledgeSource, selectStalePendingKeys } from "../../lib/knowledge-pending-prune.js";
import {
  assessKnowledgeResult,
  assessCompactionResult,
  stripOuterCodeFence,
  fitKnowledgeBatchSize,
  dropIncompleteTail,
  knowledgeBodyFitsBudget,
  knowledgeEntryLine,
  resolveKnowledgeUpdateMaxTokens,
  resolveKnowledgeUpdateTimeoutMs,
  verifyIntegratedMemories,
} from "../../lib/knowledge-update-budget.js";
import { liveKnowledgeBudget } from "../config/live-config.js";
import { markKnowledgePendingVerifyFailures } from "../knowledge/knowledge-pending.js";
import { callLlmChecked } from "../runtime/llm-calls.js";
import { LLM_RESULT_CACHE_PURPOSES } from "../../lib/llm-result-cache.js";
import { applyDynamicsDefaults, createRetrievalLedgerEntry } from "../../lib/memory-dynamics.js";
import { computeMemoryImportance, shouldPromoteMemory } from "../../lib/memory-fact-quality.js";
import { hasMeaningfulDifference, validateMergedTextPreservesFacts } from "../../lib/memory-merge-safety.js";
import { resolveToolMemoryRequestContext } from "../../lib/memory-request-context.js";
import { addTraceStoreDecision, createRecallDecisionTrace, summarizeTrace, textPreview } from "../../lib/recall-decision-trace.js";
import { createRecallPhaseTimer } from "../../lib/recall-phase-timer.js";
import { isRecallEntryLive } from "../../lib/recall-pipeline.js";
import { tryAcquireOwnedLock } from "../../lib/registry-lock.js";
import { withAccessReadDbs } from "../../lib/shared-memory.js";
import { resolveInside, safeUuidList, selectSafeUuids } from "../../lib/sql-safety.js";
import { archiveCard } from "../../lib/telegram-commands/memory-edit.js";
import { generateSummary as libGenerateSummary, sliceUtf16Safe } from "../../lib/text-utils.js";
import { findBlockingTombstoneForCapture } from "../../lib/tombstone.js";
import { combineValidTimeForMerge, hasDisjointValidityWindows, normalizeCapturedTimestamp, normalizeCapturedValidityWindow, validateValidTimeInputFields } from "../../lib/valid-time.js";
import { guardWorkspaceTools } from "../../lib/workspace-policy-guard.js";
import { describeError, describeText } from "../../lib/log-redact.js";
import { prepareEmbeddingText } from "../../lib/embedding-text.js";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { withTimeout } from "../../lib/with-timeout.js";
import { createMemoryExpandTool } from "./memory-expand.js";
import { formatToolMemoryBody, formatToolMemoryHeader, toolQuoteOwners } from "./memory-tool-output.js";
import { decisionFilterFor } from "../../lib/decision-recall-filter.js";

/**
 * Build the OpenClaw tool factory from an already-resolved engine context.
 * The returned function is what the host's `registerTool` invokes once per agent
 * tool context; the OpenClaw registration itself lives in
 * `adapter/openclaw/register-tools.js`.
 *
 * @param {Record<string, any>} ctx Engine context; see the destructuring below.
 * @returns {(toolCtx: Record<string, any>) => object[]} The per-context tool list factory.
 */
export function createMemoryTools(ctx) {
  const {
    KNOWLEDGE_LOCK_FILE,
    TTL_MAP,
    adaptiveBudgetCfg,
    appendConflictLog,
    appendCurationLog,
    baseDbPath,
    callLlm,
    callMergeCheck,
    candidateTopK,
    candidateVisibleForStore,
    canonicalEnabled,
    canonicalMaxItems,
    canonicalMinScore,
    cfg,
    classifyEmotionForStore,
    dbg,
    dedupEnabled,
    dedupJaccard,
    duplicateThreshold,
    durableMergeEpistemicMetadata,
    durableMergeLineage,
    durableMergeWriteKey,
    embeddingCleanTextCfg,
    embeddings,
    emotionIntensityHalfLifeFactor,
    emotionalPool,
    epistemicCutoffBoot,
    findSafeDuplicateForValidity,
    flashbulbEncodingEnabled,
    forgetThreshold,
    formatKnownValidityLabel,
    generateSummary,
    getNeoStore,
    halfLifeOverrides,
    host,
    makeQuerySummarizer,
    maxPromptMemories,
    memoryWorkspaceAliases,
    mergingAutoApply,
    mergingEnabled,
    mergingLlmCfg,
    mergingThreshold,
    namespaceLayout,
    normalizeBoundedRecallInteger,
    normalizedLlmErrorClass,
    pool,
    queryRefinerEnabled,
    readKnowledgePendingSnapshot,
    recallMinScore,
    recallQueryLlmCfg,
    removeKnowledgePending,
    rerankCandidates,
    reranker,
    rerankerCfg,
    resolveRuntimeRecallBudget,
    resolveStoreScopeAccess,
    runMergedNamespaceRecall,
    runtimeScheduler,
    schicht15Enabled,
    schicht15LlmCfg,
    schicht15MaxPromotions,
    schicht15MinImportance,
    sharedMemoryPool,
    softBudgetFallback,
    softBudgetMs,
    summaryMaxWords,
    tombstoneMemoryWithAudit,
    traceCfg,
    traceEnabled,
    trackKnowledgePending,
    withDeterministicLlmContext,
    withDurableMerge,
    workspacePolicyGuard,
    // 7.21.2: Herkunftsgewichtung (optional, ältere Kontexte ohne sie).
    contextWeightingCfg = null,
    sensitivityStore = null,
  } = ctx;
  const experienceGate = ctx.experienceGate ?? null;
  const decisionFilter = ctx.decisionFilter ?? null;

  return (toolCtx) => {
    const memoryCtx = resolveToolMemoryRequestContext(toolCtx, { workspaceAliases: memoryWorkspaceAliases });
    const agentId = memoryCtx.agentId;
    const ownerChatContext = () => ({
      sessionKey: toolCtx?.sessionKey,
      agentId,
      owners: cfg?.recall?.contextWeighting?.owners,
      hostConfig: typeof host.config === "function" ? host.config() : null,
    });
    const requestContextPolicy = () => buildContextPolicy({
      ...ownerChatContext(),
      contextWeightingCfg,
      sensitivityStore,
      memoryCtx,
      // Only explicit turn provenance can exempt a senderless owner DM.
      backgroundTurn: !toolCtx?.requesterSenderId && !toolCtx?.nativeChannelId && isSubagentCompletionTurn(toolCtx),
    });
    const modelDestructiveToolsAllowed = () => (cfg.security?.allowModelDestructiveMemoryOps !== false);
    const blockModelDestructiveTool = (toolName) => ({
      content: [{
        type: "text",
        text: `${toolName} is disabled unless security.allowModelDestructiveMemoryOps=true because model-facing tool calls do not carry a user-bound authorization context.`,
      }],
    });

    const recallTool = {
        name: "memory_recall",
        label: "Memory Recall",
        description: "Search through long-term memories. Use when you need context about user preferences, past decisions, or previously discussed topics.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "What to search for in memory" },
            limit: { type: "number", description: "Max results (default 5)" },
            full_text: { type: "boolean", description: "Return full text instead of summary (default false)" },
            validAt: { type: "string", description: "Optional: restrict recall to facts valid at this specific point in time (ISO date, e.g. '2025-06-01') when the user asks about a dated state explicitly ('where did he work in 2025', 'what was true as of last year'). Requires an actual date or a date you can resolve with certainty from context; omit it rather than guessing for vague phrases such as 'a while ago'. When omitted, recall is not Valid-Time-filtered: historical rows may be returned and known validity bounds are labeled in the output." },
          },
          required: ["query"],
        },
        async execute(_toolCallId, params) {
          try {
            const validTimeValidation = validateValidTimeInputFields(params, ["validAt"]);
            if (!validTimeValidation.ok) {
              return { content: [{ type: "text", text: `Memory recall rejected: ${validTimeValidation.error}` }] };
            }
            return await withAccessReadDbs(
              pool,
              sharedMemoryPool,
              agentId,
              { ...memoryCtx, logger: host.logger },
              async (readDbs) => {
            const limit = normalizeBoundedRecallInteger(params.limit, maxPromptMemories, 1, 100);
            const recallBudget = resolveRuntimeRecallBudget(params.query, limit, adaptiveBudgetCfg);
            const assocCfg = cfg?.continuityEngine?.associativeRecall || {};
            const initializedReadDbs = [];
            for (const entry of readDbs) {
              const initialized = await entry.db.init();
              if (initialized !== false && entry.db.table) initializedReadDbs.push(entry);
            }
            readDbs = initializedReadDbs;
            // v5.4.0 — Graph-Edges für assoziativen Spread laden
            let graphEdges = [];
            try {
              const neoStore = getNeoStore(toolCtx, {});
              graphEdges = neoStore.readGraphEdges(5_000);
            } catch (_e) { dbg(_e); }
            // v1.9.0 — komplette Pipeline aus shared module
            const trace = traceEnabled
              ? createRecallDecisionTrace({
                  query: params.query,
                  mode: "recall",
                  maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
                  maxCandidates: traceCfg.maxCandidates ?? 50,
                })
              : undefined;
            const phaseTimer = createRecallPhaseTimer({
              softBudgetMs,
              hardTimeoutMs: runtimeScheduler.config.recallTimeoutMs,
              logger: host.logger,
            });
            const _recallBaseParams = {
              query: params.query,
              // Phase 2 — Bi-Temporal Memory (§5d). Caller-supplied only,
              // never inferred/defaulted to "now" — an unparseable or
              // omitted value normalizes to 0, mapped to null so the
              // pipeline applies zero temporal filtering by default.
              validAt: (() => {
                const v = normalizeCapturedTimestamp(params.validAt);
                return v === 0 ? null : v;
              })(),
              phaseTimer,
              softBudgetFallback,
              embeddings,
              workspaceDir: toolCtx?.workspaceDir,
              topN: limit,
              budget: recallBudget,
              adaptiveBudget: adaptiveBudgetCfg,
              recallMinScore,
              dedupEnabled,
              dedupJaccard,
              canonicalEnabled,
              canonicalMinScore,
              canonicalMaxItems,
              reranker,
              rerankCandidates,
              candidateTopK,
              rerankerTimeoutMs: rerankerCfg.timeoutMs ?? 5000,
              rerankerFallbackOnError: rerankerCfg.fallbackOnError !== false,
              rerankerGroupHeader: rerankerCfg.groupHeader,
              summaryMaxWords,
              querySummarizer: makeQuerySummarizer(
                (experienceGate ? experienceGate.enabled(agentId, "merging", mergingEnabled) : mergingEnabled) ? recallQueryLlmCfg : null,
                host.logger,
                agentId,
                { agentId },
              ),
              logger: host.logger,
              emotionalState: emotionalPool.get(agentId),
              graphEdges,
              associativeEnabled: true,
              graphConfig: {
                graphHydrationRelevanceThreshold: assocCfg.graphHydrationRelevanceThreshold ?? 0.25,
                graphIndex: { enabled: assocCfg.graphIndex?.enabled !== false },
              },
              workspaceKey: toolCtx?.workspaceKey || toolCtx?.workspaceDir || null,
              agentId,
              memoryCtx,
              queryRefinerEnabled,
              // 7.26.0: Erlebnis-Stufe wirkt auch auf den manuellen Abruf.
              experienceGate,
              // 7.26.2: nur mit recall.decisionFilter.tool=true (Standard false).
              decisionFilter: decisionFilterFor({ recallCfg: cfg.recall, experienceGate, agentId, runtime: decisionFilter, surface: "tool" }),
              decisionTrace: trace,
              // 7.21.2: dieselbe Herkunftsgewichtung wie der Auto-Recall, wenn
              // das Werkzeug in einem erkennbaren Chat aufgerufen wird.
              contextPolicy: requestContextPolicy(),
              scopeDisambiguation: cfg.recall?.scopeDisambiguation,
              retrievalLogger: (ledgerInfo) => {
                try {
                  const neoStore = getNeoStore(toolCtx, {});
                  neoStore.appendRetrievalLedger([createRetrievalLedgerEntry({
                    ...ledgerInfo,
                    timestamp: Date.now(),
                  })]);
                } catch (_e) { dbg(_e); }
              },
            };
            const { canonical: canonicalHits, memories: ordered, trace: returnedTrace } = await runMergedNamespaceRecall(
              readDbs,
              _recallBaseParams,
              trace,
              phaseTimer,
              { strictReadErrors: namespaceLayout.recallReadNamespaces.length > 1 },
            );
            if (ordered.length === 0 && canonicalHits.length === 0) {
              return { content: [{ type: "text", text: "No relevant memories found." }] };
            }

            const fullText = params.full_text === true;
            const lines = [];
            for (const c of canonicalHits) {
              const head = sliceUtf16Safe(c.heading.replace(/\s+/g, " "), 0, 80);
              const body = fullText ? c.text.trim() : c.excerpt ?? libGenerateSummary(c.text.replace(/^#+\s+.+\n/, "").trim(), 80);
              lines.push(`[canonical|knowledge] (score: ${c.score.toFixed(2)})\n${formatToolMemoryBody(`${head} — ${body}`)}`);
            }
            const toolResults = cfg.recall?.supersession?.mode === "off" ? ordered : await applyAuthoritativeSupersession(ordered, {
              rawConfig: cfg.recall?.supersession, pool, baseDir: baseDbPath, agentId, memoryCtx,
              sessionKey: toolCtx?.sessionKey, contextPolicy: _recallBaseParams.contextPolicy,
              query: params.query,
              validAt: _recallBaseParams.validAt, deadlineMs: runtimeScheduler.config.recallTimeoutMs - phaseTimer.elapsedMs(),
              logger: host.logger,
            });
            const SUPERSESSION_SOURCE_LABELS = {
              supersession: "ersetzender Stand",
              "supersession-predecessor": "früherer Stand",
              "supersession-contradiction": "widersprüchlicher Stand",
              "supersession-supplement": "ergänzender Stand",
            };
            const toolVisibleIds = new Set(toolResults.map(row => row.entry.id));
            // 7.21.14: say which results are statements of group members (lib/group-safety.js).
            const owners = toolQuoteOwners(_recallBaseParams.contextPolicy);
            for (const r of toolResults) {
              const excerpt = !fullText && r.entry.memoryClass !== "dream"
                ? selectQueryMatchedExcerpt(r.entry, params.query, DEFAULT_MEMORY_DISPLAY_CHARS)
                : null;
              const display = fullText
                ? r.entry.text
                : (excerpt ?? (r.entry.summary || libGenerateSummary(r.entry.text, summaryMaxWords)));
              const scoreLabel = SUPERSESSION_SOURCE_LABELS[r.source] ?? `score: ${r.score.toFixed(2)}`;
              const replacement = r.replacement && toolVisibleIds.has(r.replacement.id) ? r.replacement : undefined;
              const conflictWith = r.conflictWith && toolVisibleIds.has(r.conflictWith.id) ? r.conflictWith : undefined;
              const header = formatToolMemoryHeader(r.entry, { owners, formatValidity: formatKnownValidityLabel, scoreLabel, replacement, conflictWith });
              lines.push(`${header}\n${formatToolMemoryBody(display)}`);
            }
            if (toolResults !== ordered) {
              recordRenderedSupersession(baseDbPath, agentId, {
                marked: toolResults.filter(row => row.replacement || row.conflictWith).length,
                inserted: toolResults.length - ordered.length,
              });
            }
            if (traceEnabled && returnedTrace) {
              const summary = summarizeTrace(returnedTrace);
              lines.push(`[decision-trace] totalCandidates:${summary.totalCandidates} included:${summary.included} rejected:${summary.rejected} downranked:${summary.downranked} superseded:${summary.superseded} deduped:${summary.deduped} merged:${summary.merged} guardPass:${summary.guardPass} guardFail:${summary.guardFail}`);
            }
            return { content: [{ type: "text", text: lines.join("\n") }] };
            });
          } catch (err) {
            return { content: [{ type: "text", text: `Memory recall failed: ${String(err)}` }] };
          }
        },
      };
    const searchTool = {
      ...recallTool,
      name: "memory_search",
      label: "Memory Search",
      description: "Alias for memory_recall. Uses the same PLUR1BUS LanceDB vector search and reranked recall pipeline; Obsidian records are not a recall authority.",
    };

    const workspaceTools = [
      recallTool,
      searchTool,
      ...(cfg?.recall?.expandTool?.enabled !== false
        ? [createMemoryExpandTool(ctx, { memoryCtx, sessionKey: toolCtx?.sessionKey, requestContextPolicy })]
        : []),
      {
        name: "memory_store",
        label: "Memory Store",
        description: "Save important information in long-term memory. Use for preferences, facts, decisions. IMPORTANT: Proactively store significant user information! Set origin='group' when storing from a group chat so future recall shows the origin context.",
        parameters: {
          type: "object",
          properties: {
            text: { type: "string", description: "Information to remember" },
            category: { type: "string", enum: MEMORY_CATEGORIES, description: "Memory category" },
            importance: { type: "number", description: "Importance 0-1 (default 0.5). Reserve exactly 1.0 for something you decide you must never forget — it marks the memory as permanent and exempt from garbage collection, compaction and merging. Use it sparingly and only on your own judgement; anything merely very important belongs at 0.85-0.95." },
            origin: { type: "string", enum: MEMORY_ORIGINS, description: "Origin context: 'dm' = direct message (default), 'group' = Telegram group chat, 'cron' = background job, 'internal' = agent-generated. ALWAYS set 'group' when storing from a group chat!" },
            ttl: { type: "string", enum: ["session", "short"], description: "Memory lifetime: 'session' = until tomorrow, 'short' = 14 days. Omit for permanent storage." },
            sourceUrl: { type: "string", description: "Optional URL this memory is derived from (provenance)" },
            evidenceQuote: { type: "string", description: "Optional original quote (≤200 chars) that backs this memory" },
            scope: { type: "string", enum: MEMORY_SCOPES, description: "Visibility scope: 'agent-private' (default), 'workspace' (shared within workspace), 'user' (shared across all agents of one user)" },
            validFrom: { type: "string", description: "Optional: when this fact became true in the real world (ISO date), if the user stated or clearly implied an actual date or a date you can resolve with certainty (e.g. 'since March 2026', 'starting last Monday' relative to today's known date). Do NOT set this for vague relative phrasing with no resolvable anchor — 'seit letztem Monat', 'vor einer Weile', 'damals', 'irgendwann' — leave the parameter out entirely in those cases; the original wording is preserved in the memory text regardless, so nothing is lost by omitting this. Never guess a date to fill the field." },
            validUntil: { type: "string", description: "Optional: when this fact stopped being true, ONLY if the user is stating a fact that has definitely ended (e.g. 'I worked there until June 2026', a correction of a previous fact with a known end date). Do NOT set this for something still ongoing or of unknown end — leave unset; unset means 'still valid / unknown', not 'ended now'. Never infer an end date from silence or from a new fact alone." },
          },
          required: ["text"],
        },
        async execute(_toolCallId, params) {
          try {
            // Keep the agent-facing store path aligned with storeMemoryFromToolParams:
            // reject invalid text before embedding or writing it.
            const textValidation = validateMemoryText(params.text);
            if (!textValidation.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${textValidation.error}` }],
                details: { action: "rejected", reason: "invalid_text" },
              };
            }
            const validTimeValidation = validateValidTimeInputFields(params, ["validFrom", "validUntil"]);
            if (!validTimeValidation.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${validTimeValidation.error}` }],
                details: { action: "rejected", reason: "invalid_valid_time" },
              };
            }
            const scopeAccess = resolveStoreScopeAccess(memoryCtx, params.scope);
            if (!scopeAccess.ok) {
              return {
                content: [{ type: "text", text: `Memory store rejected: ${scopeAccess.error}` }],
                details: { action: "rejected", reason: "missing_scope_owner" },
              };
            }
            const { scope, ownerUserId, ownershipFields } = scopeAccess;
            return await pool.withWriteDb(agentId, async (db) => {
            const trace = createRecallDecisionTrace({
              query: textPreview(params.text, traceCfg.maxTextPreviewChars ?? 160),
              mode: "store",
              maxTextPreviewChars: traceCfg.maxTextPreviewChars ?? 160,
              maxCandidates: traceCfg.maxCandidates ?? 50,
            });
            // 7.20.10: bereinigt einbetten, wörtlich speichern (lib/embedding-text.js).
            const storeEmbedInput = prepareEmbeddingText(params.text, embeddingCleanTextCfg);
            const vector = await embeddings.embed(storeEmbedInput.text, { agentId });
            const workspaceKey = ownershipFields.workspaceKey;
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
            addTraceStoreDecision(trace, {
              action: "importance_assessed",
              memoryId: null,
              reason: `category=${category} (${categoryReason}); importance=${importance.toFixed(2)}; ${importanceResult.importanceReason}`,
            });
            const expiresAt = params.ttl && TTL_MAP[params.ttl] ? Date.now() + TTL_MAP[params.ttl] : 0;
            const storeAccessCtx = memoryCtx;
            const sourceUrl = typeof params.sourceUrl === "string" ? params.sourceUrl.slice(0, 500) : "";
            const evidenceQuote = typeof params.evidenceQuote === "string" ? params.evidenceQuote.slice(0, 200) : "";
            // Phase 2 — Bi-Temporal Memory (§7): caller-supplied only, never
            // guessed/extracted from text. Unparseable/absent -> 0 (unknown).
            const { validFrom: capturedValidFrom, validUntil: capturedValidUntil } = normalizeCapturedValidityWindow(params, { logger: host.logger });

            // 0. Tombstone-Block: gleichlautende, zuvor gelöschte Erinnerung
            // im selben autorisierten Scope darf nicht still reaktiviert werden.
            const blockingTombstone = findBlockingTombstoneForCapture(baseDbPath, {
              agentId,
              text: params.text,
              scope,
              workspaceIdentity: ownershipFields.workspaceId || ownershipFields.workspaceKey,
              ownerUserId,
            });
            if (blockingTombstone) {
              if (blockingTombstone._blockReason) {
                host.logger.warn(`memory-lancedb-namespaced: tombstone registry ${blockingTombstone._blockReason} for agent=${agentId}: ${blockingTombstone._diagnostic || ""} — blocking capture fail-closed`);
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

            // 1. Duplicate check
            const existing = (await db.findSimilar(vector, params.text, duplicateThreshold))
              .filter((candidate) => candidateVisibleForStore(candidate, storeAccessCtx));
            if (existing.length > 0) {
                const safeDuplicate = findSafeDuplicateForValidity(
                  existing,
                  params.text,
                  { validFrom: capturedValidFrom, validUntil: capturedValidUntil },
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
                if (toolCtx.workspaceDir) appendCurationLog(toolCtx.workspaceDir, agentId, { event: "memory.rejected_duplicate", timestamp: new Date().toISOString(), agentId, memoryId: safeDuplicate.entry.id, text: params.text.slice(0, 200), category, origin, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}`, relatedId: safeDuplicate.entry.id });
                addTraceStoreDecision(trace, { action: "safe_duplicate", memoryId: safeDuplicate.entry.id, reason: `duplicate_score:${safeDuplicate.score.toFixed(3)}` });
                return { content: [{ type: "text", text: `Similar memory already exists: "${safeDuplicate.entry.text}"` }], details: { action: "duplicate", id: safeDuplicate.entry.id, decisionTrace: trace } };
              }
            }

            // 2. Merge check (+ conflict detection for decision category)
            if ((experienceGate ? experienceGate.enabled(agentId, "merging", mergingEnabled) : mergingEnabled) && mergingLlmCfg && mergingAutoApply) {
              const mergeCandidateRaw = await db.findMergeCandidate(vector, mergingThreshold, duplicateThreshold);
              const mergeCandidate = candidateVisibleForStore(mergeCandidateRaw, storeAccessCtx) ? mergeCandidateRaw : null;
              if (mergeCandidate) {
                addTraceStoreDecision(trace, { action: "merge_candidate", memoryId: mergeCandidate.entry.id, reason: `merge_score:${mergeCandidate.score.toFixed(3)}` });
                const durableMerge = await withDurableMerge({
                  db,
                  agentId,
                  selectedCandidate: mergeCandidate,
                  accessCtx: storeAccessCtx,
                  replacementOwnerUserId: ownerUserId,
                  workspaceDir: toolCtx?.workspaceDir,
                  writeKey: durableMergeWriteKey({
                    workspaceKey,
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
                        mergeResult = await withTimeout(
                          callMergeCheck(authoritativeCandidate.text, params.text, mergingLlmCfg, agentId),
                          30_000,
                          "memory_store.mergeCheck",
                        );
                      } catch (mergeErr) {
                        host.logger.warn("memory-lancedb-namespaced: merge check skipped", {
                          errorClass: normalizedLlmErrorClass(mergeErr),
                        });
                      }
                    }
                    // Conflict detection: log if decision from different agent
                    if (category === "decision" && toolCtx.workspaceDir && authoritativeCandidate.storedBy && authoritativeCandidate.storedBy !== agentId) {
                      const mergeDecision = mergeResult?.merge === true ? "merged" : "stored_separately";
                      appendConflictLog(toolCtx.workspaceDir, { schemaVersion: 1, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: agentId, newText: params.text.slice(0, 200), existingMemoryId: authoritativeCandidate.id, existingAgentId: authoritativeCandidate.storedBy, existingText: authoritativeCandidate.text.slice(0, 200), score: mergeCandidate.score, category, mergeDecision });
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
                    const mergedVector = await embeddings.embed(mergedEmbedInput.text, { agentId });
                    const { emotion: mergedEmotion, emotionStatus: mergedEmotionStatus } = await classifyEmotionForStore(mergeResult.mergedText, { agentId, importance: mergedImportance });
                    const mergedMoodContext = emotionalPool.snapshot(agentId);
                    const mergedValidTime = combineValidTimeForMerge(authoritativeCandidate, { validFrom: capturedValidFrom, validUntil: capturedValidUntil });
                    const mergedEntry = applyDynamicsDefaults({
                      id: replacementId, text: mergeResult.mergedText, summary: generateSummary(mergeResult.mergedText, summaryMaxWords), origin, vector: mergedVector,
                      importance: mergedImportance, category, createdAt: Date.now(), mergedFrom: JSON.stringify(durableMergeLineage(authoritativeCandidate)),
                      expiresAt, ...ownershipFields, sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope,
                      ...durableMergeEpistemicMetadata(authoritativeCandidate),
                      emotionalValence: serializeEmotionalValence(mergedEmotion),
                      emotionalIntensity: mergedEmotion.emotionalIntensity,
                      emotionalDominant: mergedEmotion.emotionalDominant,
                      moodContextAtCapture: serializeEmotionalValence(mergedMoodContext),
                      emotionStatus: mergedEmotionStatus,
                      validFrom: mergedValidTime.validFrom, validUntil: mergedValidTime.validUntil,
                      embeddingTextMode: mergedEmbedInput.mode,
                      sensitivity: classifySensitivityByRules(mergeResult.mergedText).sensitivity, sensitivitySource: "rules",
                    }, Date.now(), halfLifeOverrides, { intensityHalfLifeFactor: emotionIntensityHalfLifeFactor, flashbulbEncodingEnabled });
                    return { mergedEntry, mergeResult, mergedImportance };
                  },
                });
                if (durableMerge) {
                  const { mergedEntry, mergeResult, mergedImportance, authoritativeCandidate } = durableMerge;
                  if (toolCtx.workspaceDir) appendCurationLog(toolCtx.workspaceDir, agentId, { event: "memory.merged", timestamp: new Date().toISOString(), agentId, memoryId: mergedEntry.id, text: mergeResult.mergedText.slice(0, 200), category, origin, reason: `merged_with:${authoritativeCandidate.id} (${mergeResult.reason || ""})`, relatedId: authoritativeCandidate.id });
                  if (toolCtx.workspaceDir && !isUserBoundKnowledgeSource(mergedEntry)
                      && shouldPromoteMemory(category, mergedImportance, importanceResult.factQuality, schicht15MinImportance)) {
                    trackKnowledgePending(toolCtx.workspaceDir, { sourceAgent: agentId, memoryId: mergedEntry.id, category, importance: mergedImportance });
                  }
                  addTraceStoreDecision(trace, { action: "merge_allowed", memoryId: mergedEntry.id, reason: `merged_with:${authoritativeCandidate.id} (${mergeResult.reason || ""})` });
                  return { content: [{ type: "text", text: `Memory merged [${category}|${origin}]: "${mergeResult.mergedText}" (ID: ${mergedEntry.id})` }], details: { action: "merged", id: mergedEntry.id, decisionTrace: trace } };
                }
              }
            } else if (category === "decision" && toolCtx.workspaceDir) {
              // Merging disabled: read-only conflict check for decision memories
              try {
                const conflictCandidateRaw = await db.findMergeCandidate(vector, mergingThreshold, duplicateThreshold);
                const conflictCandidate = candidateVisibleForStore(conflictCandidateRaw, storeAccessCtx) ? conflictCandidateRaw : null;
                if (conflictCandidate && conflictCandidate.entry.storedBy && conflictCandidate.entry.storedBy !== agentId) {
                  appendConflictLog(toolCtx.workspaceDir, { schemaVersion: 1, timestamp: new Date().toISOString(), newMemoryId: null, newAgentId: agentId, newText: params.text.slice(0, 200), existingMemoryId: conflictCandidate.entry.id, existingAgentId: conflictCandidate.entry.storedBy, existingText: conflictCandidate.entry.text.slice(0, 200), score: conflictCandidate.score, category, mergeDecision: "no_merge_llm_call" });
                }
              } catch (_e) { dbg(_e); }
            }

            // 3. Normal store
            const summary = generateSummary(params.text, summaryMaxWords);
            const { emotion, emotionStatus } = await classifyEmotionForStore(params.text, { agentId, importance });
            const moodContext = emotionalPool.snapshot(agentId);
            const entry = applyDynamicsDefaults({
              id: randomUUID(), text: params.text, summary, origin, vector, importance, category,
              createdAt: Date.now(), mergedFrom: "[]", expiresAt, ...ownershipFields,
              sourceTurnId: "", sourceMessageRole: "", sourceTimestamp: Date.now(), sourceUrl, evidenceQuote, scope,
              epistemicStatus: decideEpistemicStatusForCapture({ text: params.text, sourceMessageRole: "", origin, cutoffFailed: !epistemicCutoffBoot.ok }),
              emotionalValence: serializeEmotionalValence(emotion),
              emotionalIntensity: emotion.emotionalIntensity,
              emotionalDominant: emotion.emotionalDominant,
              moodContextAtCapture: serializeEmotionalValence(moodContext),
              emotionStatus,
              validFrom: capturedValidFrom, validUntil: capturedValidUntil,
              embeddingTextMode: storeEmbedInput.mode,
              // 7.21.2: Vertraulichkeit nach Regeln.
              sensitivity: classifySensitivityByRules(params.text).sensitivity, sensitivitySource: "rules",
            }, Date.now(), halfLifeOverrides, { intensityHalfLifeFactor: emotionIntensityHalfLifeFactor, flashbulbEncodingEnabled });
            await db.store(entry);
            if (toolCtx.workspaceDir) appendCurationLog(toolCtx.workspaceDir, agentId, { event: "memory.stored", timestamp: new Date().toISOString(), agentId, memoryId: entry.id, text: params.text.slice(0, 200), category, origin, reason: "stored", relatedId: null });
            if (toolCtx.workspaceDir && !isUserBoundKnowledgeSource(entry)
                && shouldPromoteMemory(category, importance, importanceResult.factQuality, schicht15MinImportance)) {
              trackKnowledgePending(toolCtx.workspaceDir, { sourceAgent: agentId, memoryId: entry.id, category, importance });
            }
            addTraceStoreDecision(trace, { action: "stored_separately", memoryId: entry.id, reason: "stored" });
            return { content: [{ type: "text", text: `Memory stored [${category}|${origin}]: ${summary} (ID: ${entry.id})` }], details: { action: "stored", id: entry.id, decisionTrace: trace } };
            });
          } catch (err) {
            return { content: [{ type: "text", text: `Memory store failed: ${String(err)}` }] };
          }
        },
      },
      {
        name: "memory_forget",
        label: "Memory Forget",
        description: "Remove a memory from long-term storage.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Search to find memory" },
            memoryId: { type: "string", description: "Specific memory ID" },
          },
        },
        async execute(_toolCallId, params) {
          try {
            if (!modelDestructiveToolsAllowed()) {
              return blockModelDestructiveTool("memory_forget");
            }
            return await pool.withWriteDb(agentId, async (db) => {
            // Fail-closed Scope-, Vertraulichkeits- und Lösch-Autorisierung:
            // jeder Treffer (ID, aktive Suche, gelöschte Audit-Recovery) muss
            // Scope-ACL, Cross-Chat-Vertraulichkeit (recall-context.js) und die
            // strengere Fremdchat-Löschberechtigung bestehen, bevor gezählt,
            // gemeldet, archiviert oder getombstoned wird.
            const forgetBackgroundTurn = !toolCtx?.requesterSenderId
              && !toolCtx?.nativeChannelId
              && isSubagentCompletionTurn(toolCtx);
            const activePolicy = requestContextPolicy() || buildContextPolicy({
              ...ownerChatContext(),
              contextWeightingCfg: resolveContextWeightingConfig({ enabled: true }),
              sensitivityStore,
              memoryCtx,
              backgroundTurn: forgetBackgroundTurn,
            });
            const forgetPolicy = activePolicy ? { ...activePolicy, enqueueClassification: null } : null;
            const forgetOwnerDirect = forgetPolicy
              ? verifyOwnerDirectChat({
                ...ownerChatContext(),
                memoryCtx,
                sessionKey: toolCtx?.sessionKey,
                backgroundTurn: forgetBackgroundTurn,
              }) === true
              : false;
            const callerIsGroupOrChannel = memoryCtx.chatKind === "group"
              || memoryCtx.chatKind === "channel"
              || forgetPolicy?.request?.kind === "group"
              || forgetPolicy?.request?.kind === "channel";
            const auditContext = {
              actorPrincipal: memoryCtx.userPrincipal || "",
              chatKind: forgetPolicy?.request?.kind || memoryCtx.chatKind || "unknown",
            };
            const cardAllowedForForget = (card) => {
              if (!card) return false;
              if (!checkAccess(memoryCtx, card).allowed) return false;
              const cardChat = chatContextFromSessionKey(card.sessionKey);
              const cardOrigin = String(card.origin || "").trim().toLowerCase();
              if (callerIsGroupOrChannel && (cardChat.kind === "direct" || (!cardChat.chatKey && cardOrigin === "dm"))) {
                return false;
              }
              if (forgetPolicy) {
                const relation = originRelation(card, forgetPolicy.request);
                if (relation === "sameChat") return true;
                // Foreign-chat records require both recall confidentiality clearance
                // and a verified owner direct chat; groups/channels/non-owners and
                // foreign private DMs are never cross-deletable.
                if (callerIsGroupOrChannel || !forgetOwnerDirect || relation === "foreignDirect") {
                  return false;
                }
                return contextAllows(card, forgetPolicy);
              }
              // Sessionless caller context fails closed on chat-bound and legacy DM records.
              if (cardChat.chatKey || cardOrigin === "dm") return false;
              return true;
            };
            const FORGET_QUERY_PREFILTER_LIMIT = 25;
            const FORGET_QUERY_MAX_RESULTS = 5;
            const loadCardsByIds = async (ids) => {
              const uniqueIds = [...new Set(ids.filter(Boolean))];
              if (uniqueIds.length === 0) return new Map();
              if (typeof db.getByIds === "function") {
                const loaded = await db.getByIds(uniqueIds);
                if (loaded instanceof Map) return loaded;
              }
              const fetched = await Promise.all(uniqueIds.map(async (id) => [id, await db.getById(id)]));
              return new Map(fetched.filter(([, card]) => Boolean(card)));
            };
            const formatForgetCandidateLine = (hit) => {
              const card = hit.card;
              // Safe disambiguation metadata (no raw plaintext) only for
              // authorized active sameChat hits; foreign/deleted stay ID-only.
              if (!forgetPolicy || originRelation(card, forgetPolicy.request) !== "sameChat") {
                return card.id;
              }
              const meta = [];
              const createdAt = Number(card.createdAt);
              if (Number.isFinite(createdAt) && createdAt > 0) {
                meta.push(new Date(createdAt).toISOString().slice(0, 10));
              }
              if (card.category) meta.push(String(card.category));
              const chunkTotal = Number(card.chunkTotal);
              if (Number.isFinite(chunkTotal) && chunkTotal > 1) {
                const chunkIndex = Number(card.chunkIndex);
                const part = Number.isFinite(chunkIndex) ? chunkIndex + 1 : 1;
                meta.push(`chunk ${part}/${chunkTotal}`);
              } else if (card.chunkGroupId) {
                meta.push("chunked");
              }
              if (Number.isFinite(hit.score)) {
                meta.push(`score=${hit.score.toFixed(2)}`);
              }
              return meta.length > 0 ? `${card.id} (${meta.join(", ")})` : card.id;
            };
            if (params.memoryId) {
              // Kanonischer Tombstone-Vorgang (Archive-First, kein physischer Delete).
              // Bereits gelöschte Karten laufen durch denselben Recovery-Vertrag
              // (tombstoneMemoryWithAudit trägt fehlendes Audit nach) — kein
              // früher Return, der die Audit-Recovery umgehen würde.
              const card = await db.getById(params.memoryId);
              // Bewusst dieselbe Meldung wie bei ACL-/Vertraulichkeitsverweigerung:
              // ein eigener "not found"-Text wäre ein Existenz-Orakel für fremde IDs.
              if (!card || !cardAllowedForForget(card)) {
                return { content: [{ type: "text", text: "No matching memory found." }] };
              }
              let archivePath = "";
              if (String(card.status || "") !== "deleted") {
                try {
                  archivePath = archiveCard(card, agentId || "default");
                } catch (archiveErr) {
                  return { content: [{ type: "text", text: `Archive failed — NOT tombstoned: ${String(archiveErr)}` }] };
                }
              }
              try {
                await tombstoneMemoryWithAudit({
                  db, card, agentId,
                  workspaceDir: toolCtx?.workspaceDir,
                  baseDbPath,
                  source: "memory_forget",
                  via: "id",
                  archivePath,
                  ...auditContext,
                });
              } catch (err) {
                host.logger.warn(`memory-lancedb-namespaced: memory_forget tombstone failed for agent=${agentId} memory=${params.memoryId}: ${describeError(err)}`);
                return { content: [{ type: "text", text: `Memory forget failed: ${String(err)}` }] };
              }
              return { content: [{ type: "text", text: `Memory ${params.memoryId} forgotten (tombstoned).` }] };
            }
            if (params.query) {
              const vector = typeof embeddings.embedQuery === "function"
                ? await embeddings.embedQuery(params.query, { agentId })
                : await embeddings.embed(params.query, { agentId });
              // Aktive Treffer vor Zählung/Anzeige gegen den vollständigen
              // Datensatz auf Scope-ACL, Vertraulichkeit und Löschrecht prüfen;
              // unberechtigte Treffer werden wie "No matching memory found" behandelt.
              const rawResults = await db.search(vector, FORGET_QUERY_PREFILTER_LIMIT, forgetThreshold);
              const candidateHits = rawResults.filter((hit) => {
                const entry = hit?.entry;
                if (!entry?.id) return false;
                // Fast pre-check when search projected ACL/chat fields; full
                // authoritative verification still runs on hydrated cards below.
                const hasProjectedAuthFields = entry.scope !== undefined
                  && entry.origin !== undefined
                  && entry.sessionKey !== undefined
                  && entry.sensitivity !== undefined;
                return !hasProjectedAuthFields || cardAllowedForForget(entry);
              });
              const hydratedActive = await loadCardsByIds(candidateHits.map((hit) => hit.entry.id));
              const results = [];
              for (const hit of candidateHits) {
                const candidateCard = hydratedActive.get(hit.entry.id);
                if (cardAllowedForForget(candidateCard)) {
                  results.push({ ...hit, card: candidateCard });
                  if (results.length >= FORGET_QUERY_MAX_RESULTS) break;
                }
              }
              if (results.length === 0) {
                // Audit-Recovery: die Query kann eine bereits gelöschte Karte
                // treffen (z. B. nach einem Forget mit fehlgeschlagenem Audit).
                // Gelöschte Kandidaten gezielt auflösen, mit forgetThreshold
                // bewertet, ACL- und vertraulichkeitsgeprüft, und recovery-fähig
                // machen. KEIN Klartext gelöschter Inhalte in Kandidatenlisten
                // oder Erfolgsmeldungen.
                const deleted = await db.searchDeleted(vector, FORGET_QUERY_PREFILTER_LIMIT, forgetThreshold);
                const hydratedDeleted = await loadCardsByIds(deleted.map((row) => row?.id));
                const accessibleDeleted = [];
                for (const deletedRow of deleted) {
                  const deletedCard = hydratedDeleted.get(deletedRow?.id);
                  if (cardAllowedForForget(deletedCard)) {
                    accessibleDeleted.push({ id: deletedRow.id, card: deletedCard });
                    if (accessibleDeleted.length >= FORGET_QUERY_MAX_RESULTS) break;
                  }
                }
                if (accessibleDeleted.length === 0) {
                  return { content: [{ type: "text", text: "No matching memory found." }] };
                }
                if (accessibleDeleted.length > 1) {
                  return { content: [{ type: "text", text: `Found ${accessibleDeleted.length} already-forgotten candidates. Specify memoryId:\n${accessibleDeleted.map((item) => item.id).join("\n")}` }] };
                }
                const { id: deletedId, card: deletedCard } = accessibleDeleted[0];
                try {
                  await tombstoneMemoryWithAudit({
                    db, card: deletedCard, agentId,
                    workspaceDir: toolCtx?.workspaceDir,
                    baseDbPath,
                    source: "memory_forget",
                    via: "query",
                    query: params.query.slice(0, 200),
                    archivePath: "",
                    ...auditContext,
                  });
                } catch (err) {
                  host.logger.warn(`memory-lancedb-namespaced: memory_forget recovery failed for agent=${agentId} memory=${deletedId}: ${describeError(err)}`);
                  return { content: [{ type: "text", text: `Memory forget failed for ${deletedId}: ${String(err)}` }] };
                }
                return { content: [{ type: "text", text: `Forgotten (audit recovered for ${deletedId}).` }] };
              }
              if (results.length > 1) {
                const list = results.map((r) => formatForgetCandidateLine(r)).join("\n");
                return { content: [{ type: "text", text: `Found ${results.length} candidates. Specify memoryId:\n${list}` }] };
              }
              const card = results[0].card;
              const targetId = card.id;
              let archivePath = "";
              try {
                if (String(card.status || "") !== "deleted") {
                  archivePath = archiveCard(card, agentId || "default");
                }
              } catch (archiveErr) {
                return { content: [{ type: "text", text: `Archive failed — NOT tombstoned: ${String(archiveErr)}` }] };
              }
              try {
                await tombstoneMemoryWithAudit({
                  db, card, agentId,
                  workspaceDir: toolCtx?.workspaceDir,
                  baseDbPath,
                  source: "memory_forget",
                  via: "query",
                  query: params.query.slice(0, 200),
                  archivePath,
                  ...auditContext,
                });
              } catch (err) {
                host.logger.warn(`memory-lancedb-namespaced: memory_forget tombstone failed for agent=${agentId} memory=${targetId}: ${describeError(err)}`);
                return { content: [{ type: "text", text: `Memory forget failed for ${targetId}: ${String(err)}` }] };
              }
              return { content: [{ type: "text", text: `Forgotten: ${targetId} (tombstoned).` }] };
            }
            return { content: [{ type: "text", text: "Provide query or memoryId." }] };
            });
          } catch (err) {
            return { content: [{ type: "text", text: `Memory forget failed: ${String(err)}` }] };
          }
        },
      },
      {
        name: "knowledge_update",
        label: "Knowledge Update",
        description: "Curate important decisions and facts into KNOWLEDGE.md. Available in the agent owner's verified direct chat and in scheduled agent turns without an inbound message, when Schicht 1.5 is enabled.",
        parameters: {
          type: "object",
          properties: {
            note: { type: "string", description: "Optional context note for this update run" },
          },
        },
        async execute(toolCallId, params) {
          if (!modelDestructiveToolsAllowed()) {
            return blockModelDestructiveTool("knowledge_update");
          }
          const hasSender = Boolean(toolCtx.requesterSenderId);
          const backgroundTurn = !hasSender && !toolCtx.nativeChannelId
            && toolCtx.authorizeKnowledgeBackgroundCall?.(toolCallId) === true;
          // Isolated heartbeat sessions append a suffix to the base chat key.
          const sessionKey = backgroundTurn ? memoryCtx.sessionKey.replace(/:heartbeat$/i, "") : memoryCtx.sessionKey;
          const chat = chatContextFromSessionKey(sessionKey);
          const owner = verifyOwnerDirectChat({
            ...ownerChatContext(), memoryCtx, sessionKey, backgroundTurn,
          });
          const allowed = (chat.kind === "unknown" && backgroundTurn) || owner === true;
          if (!allowed || memoryCtx.chatKind === "group") {
            const chatKind = memoryCtx.chatKind === "group" ? "group" : chat.kind;
            const ownerStatus = owner === null ? "n/a" : owner ? "yes" : "no";
            host.logger.warn(
              `memory-lancedb-namespaced: knowledge_update abgelehnt (agent=${agentId}, chat=${chatKind === "channel" ? "unknown" : chatKind}, sender=${hasSender ? "yes" : "no"}, background=${backgroundTurn ? "yes" : "no"}, owner=${ownerStatus})`,
            );
            return { content: [{ type: "text", text: "knowledge_update is unavailable in this context." }] };
          }
          if (!schicht15Enabled || !schicht15LlmCfg) {
            return { content: [{ type: "text", text: "Schicht 1.5 is not enabled. Enable it in plugin config." }] };
          }
          if (!toolCtx.workspaceDir) {
            return { content: [{ type: "text", text: "knowledge_update: workspaceDir not available." }] };
          }

          const workspaceKey = toolCtx.workspaceKey || toolCtx.workspaceDir || "default";
          const noPending = () => {
            host.logger.info(`memory-lancedb-namespaced: knowledge_update übersprungen (agent=${agentId}, reason=no_pending)`);
            return { content: [{ type: "text", text: "No pending memories to integrate into KNOWLEDGE.md." }] };
          };
          const pendingForAgent = (readOnly) => readKnowledgePendingSnapshot(toolCtx.workspaceDir, { readOnly })
            .pending.filter(p => p.sourceAgent === agentId);
          const loadPending = async (db, agentPending) => {
            const pendingIds = agentPending.map(p => p.memoryId);
            const inList = safeUuidList(pendingIds, 100);
            if (!pendingIds.length) return { texts: [], staleKeys: [] };
            if (inList === null) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update — keine valid UUIDs in ${pendingIds.length} pending IDs`);
              return { texts: [], staleKeys: [] };
            }
            try {
              if (await db.init() === false) return { texts: [], staleKeys: [] };
              const pendingQuery = db.table.query().where(`id IN (${inList})`).toArray();
              const rows = typeof db._read === "function"
                ? await db._read(pendingQuery, `knowledge_update.pending:${agentId}`)
                : await withTimeout(pendingQuery, 30_000, `knowledge_update.pending:${agentId}`);
              const keyById = new Map(agentPending.map(p => [p.memoryId, p.key]));
              const staleKeys = selectStalePendingKeys({ pending: agentPending, rows, queriedIds: selectSafeUuids(pendingIds, 100) });
              const stale = new Set(staleKeys);
              const now = Date.now();
              const texts = rows
                .filter(r => keyById.has(r.id) && !stale.has(keyById.get(r.id))
                  && isRecallEntryLive(r, now) && checkAccess(memoryCtx, r).allowed)
                .map(r => ({ id: r.id, text: r.text, category: r.category || "fact", scope: r.scope || "agent-private", importance: r.importance ?? 0.5, pendingKey: keyById.get(r.id) }))
                .filter(m => !isKnowledgePromoted(toolCtx.workspaceDir, workspaceKey, agentId, m.id, computeContentHash(m)));
              return { texts, staleKeys };
            } catch (fetchErr) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update DB fetch failed: ${String(fetchErr)}`);
              return { texts: [], staleKeys: [] };
            }
          };

          if (backgroundTurn) {
            const pending = pendingForAgent(true);
            if (pending.length === 0) return noPending();
            const { texts, staleKeys } = await pool.withAuthoritativeReadDb(agentId, (db) => loadPending(db, pending));
            if (texts.length === 0 && staleKeys.length === 0) return noPending();
          }

          return pool.withWriteDb(agentId, async (db) => {
          // Take a fresh snapshot before the knowledge lock, in case another
          // promotion completed between the read-only preflight and this run.
          const agentPending = pendingForAgent(backgroundTurn);
          if (backgroundTurn && agentPending.length === 0) return noPending();

          // Mutex via lock file, ownership protocol of lib/registry-lock.js (N1):
          // the lock carries a nonce, release deletes it only while it is still
          // ours, and a lock counts as stale only at age > 5 min AND (holder dead
          // OR age > 50 min). Before N1 a failed acquire fell through to the
          // `finally` below and unlinked the other holder's live lock, and a slow
          // but live holder lost its lock to the mtime-only 5-minute check.
          let knowledgeLock = null;
          try {
            try {
              const lockPath = resolveInside(toolCtx.workspaceDir, ".adaptive-learning", KNOWLEDGE_LOCK_FILE);
              knowledgeLock = tryAcquireOwnedLock(lockPath, { staleMs: 15 * 60 * 1000 });
            } catch (_) {
              return { content: [{ type: "text", text: "knowledge_update: lock file check failed. Try again." }] };
            }
            if (!knowledgeLock) {
              return { content: [{ type: "text", text: "knowledge_update: another update is already running (lock file exists). Try again in a moment." }] };
            }

            const { texts, staleKeys } = await loadPending(db, agentPending);
            let pendingTexts = texts;
            if (staleKeys.length > 0) {
              removeKnowledgePending(toolCtx.workspaceDir, staleKeys);
              host.logger.info(`memory-lancedb-namespaced: knowledge_update — ${staleKeys.length} nicht promotbare Warteschlangeneinträge entfernt (agent=${agentId})`);
            }
            if (pendingTexts.length === 0 && (backgroundTurn || !params?.note)) return noPending();

            // Respect maxPromotionsPerRun. 7.26.0: ab "active" 8, solange nicht ausdruecklich gesetzt.
            const schicht15Limit = experienceGate
              ? experienceGate.value(agentId, "schicht15.maxPromotionsPerRun", schicht15MaxPromotions)
              : schicht15MaxPromotions;
            // Stamps of this run carry its start, not the moment after the LLM call:
            // the next daily run checks at its own start, a stamp 40 s later would
            // still fall into its 24 h window.
            const runStartedAt = Date.now();
            if (schicht15Limit > 0) {
              const promoCheck = checkMaxPromotions(toolCtx.workspaceDir, workspaceKey, agentId, schicht15Limit);
              if (!promoCheck.allowed) {
                return { content: [{ type: "text", text: `KNOWLEDGE.md promotion limit reached (${promoCheck.current}/${promoCheck.max}). Try again later.` }] };
              }
              const remaining = schicht15Limit - promoCheck.current;
              if (pendingTexts.length > remaining) {
                pendingTexts = pendingTexts.slice(0, remaining);
                host.logger.info(`memory-lancedb-namespaced: knowledge_update truncated to ${remaining} pending memories (maxPromotionsPerRun)`);
              }
            }

            // Build update prompt
            const memDir = resolveInside(toolCtx.workspaceDir, "memory");
            const knowledgePath = resolveInside(toolCtx.workspaceDir, "memory", "KNOWLEDGE.md");
            let currentContent = "";
            try {
              if (existsSync(knowledgePath)) currentContent = readFileSync(knowledgePath, "utf8");
            } catch (_e) { dbg(_e); }

            // Strip frontmatter — LLM should never touch it
            const { frontmatter: existingFm, body: storedBody } = stripFrontmatter(currentContent);
            // A body cut off by an earlier run ends in a fragment ("- **2026-"):
            // do not hand it to the model, it would copy it forward.
            const tail = dropIncompleteTail(storedBody);
            const storedCurrentBody = tail.body;
            if (tail.dropped) {
              host.logger.info("memory-lancedb-namespaced: knowledge_update — unvollstaendige letzte Zeile des Bestands verworfen (Rest eines abgeschnittenen Laufs)");
            }
            let oldSourceIds = [];
            if (existingFm) {
              const m = existingFm.match(/source_memories:\s*\n((?:\s+-\s+.+\n?)*)/);
              if (m) oldSourceIds = m[1].split("\n").map(l => l.replace(/^\s+-\s+/, "").trim()).filter(Boolean);
            }

            const today = new Date().toISOString().slice(0, 10);
            const { cap } = liveKnowledgeBudget(host, agentId, cfg.schicht15);
            // One compaction call, shared by the pre-pass for bodies that do not
            // fit and the pass after integration.
            // `maxRatio`: the pre-pass only needs room for one card, so any real
            // shortening is accepted there; the pass after integration keeps 90 %.
            const runCompaction = async (body, { maxRatio } = {}) => {
              const bodyLineCount = body.split("\n").length;
              const targetLines = Math.max(10, Math.min(150, Math.floor(bodyLineCount * 0.7)));
              // One consistent target: about 70 % of the characters, less when the
              // line target is tighter (never below 40 %, the collapse floor is 35 %).
              const targetRatio = Math.min(0.7, Math.max(0.4, targetLines / bodyLineCount));
              const targetChars = Math.max(100, Math.round((body.length * targetRatio) / 100) * 100);
              const compactionBudget = resolveKnowledgeUpdateMaxTokens(body, { floor: 4000, cap });
              // Plain editing task: the role and the "this is a file, not a chat"
              // note go in the system message, the request and the complete file in
              // the user message (7.27.2: the old prompt made Haiku refuse).
              const compactionMessages = [
                {
                  role: "system",
                  content: "You maintain a knowledge file. The user message contains the COMPLETE current file; it is not a chat and nothing is missing. Your job is a careful edit of that file. Reply with the edited file only.",
                },
                {
                  role: "user",
                  content: `Rewrite this KNOWLEDGE.md body more compactly (currently ${bodyLineCount} lines, ${body.length} characters).\n\n- Merge duplicates and closely related entries into one entry.\n- Shorten wording; drop details that newer entries supersede or that are trivial.\n- Keep every distinct fact that is still relevant, and keep the dates.\n- Keep the Markdown structure: the headings and the "- **YYYY-MM-DD**: ..." bullets as in the file.\n- Target: at most ${targetLines} lines and about ${targetChars} characters.\n- Output ONLY the rewritten file, starting with its first heading. NO YAML frontmatter, NO code block wrapper, NO comments.\n\n${body}`,
                },
              ];
              const attempt = async (messages) => {
                const compaction = await callLlmChecked(messages, withDeterministicLlmContext(
                  schicht15LlmCfg,
                  agentId,
                  LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE,
                  // No temperature: providers like the Kimi coding endpoint allow exactly
                  // one value per thinking mode and answer HTTP 400 for anything else.
                  // Die Verdichtung soll kuerzen, braucht aber Luft fuer den
                  // Zwischenstand; das Ziel von 150 Zeilen deckelt das Ergebnis.
                  {
                    maxTokens: compactionBudget,
                    timeoutMs: resolveKnowledgeUpdateTimeoutMs(compactionBudget),
                    // The result cache stores and replays only what our own acceptance
                    // check accepts (also guards entries stored by older versions).
                    validateResult: (text) => assessCompactionResult({ currentBody: body, compactedBody: text, maxRatio }).ok,
                  },
                  { agentId },
                ));
                const compacted = typeof compaction?.text === "string" ? stripOuterCodeFence(compaction.text) : compaction?.text;
                // Own acceptance check: a good compaction is far shorter than the
                // body, so the integration's "shorter-than-before" rule must not apply.
                const verdict = assessCompactionResult({
                  currentBody: body,
                  compactedBody: compacted,
                  stopReason: compaction?.stopReason,
                  outputTokens: compaction?.usage?.outputTokens,
                  maxTokens: compactionBudget,
                  maxRatio,
                });
                return { compacted, lines: compacted?.split("\n").length ?? Infinity, verdict };
              };
              let result = await attempt(compactionMessages);
              if (!result.verdict.ok && result.verdict.reason === "refusal") {
                // One retry with a short clarification, then give up for this run.
                host.logger.warn("memory-lancedb-namespaced: knowledge_update — Verdichtung als Ablehnung erkannt (reason=refusal), ein Wiederholungsversuch");
                result = await attempt([
                  ...compactionMessages,
                  { role: "assistant", content: String(result.compacted ?? "").slice(0, 500) },
                  { role: "user", content: "The complete file is in my previous message; it is a regular Markdown file, not a chat. Please edit it as described and reply with the rewritten file only, starting with its first heading." },
                ]);
              }
              return result;
            };

            let currentBody = storedCurrentBody;
            const noteChars = params?.note ? String(params.note).length : 0;
            const noPendingBlock = `(no pending memories — manual trigger${params?.note ? `: ${params.note}` : ""})`;
            // How many cards (in queue order) fit one call together with the body;
            // without cards the note-only block must fit. 0 = nothing fits.
            const fittingBatch = () => (pendingTexts.length > 0
              ? fitKnowledgeBatchSize(currentBody.length, pendingTexts.map((m) => knowledgeEntryLine(m).length), { noteChars, cap })
              : (knowledgeBodyFitsBudget(currentBody.length, noPendingBlock.length + noteChars, cap) ? 1 : 0));
            let fitted = fittingBatch();
            if (fitted === 0) {
              // Not even the body plus one card fits one pass. Compact first, write
              // only a complete, clearly shorter result, then fit the batch again;
              // if nothing fits even now, the queue waits for the next run.
              const pre = await runCompaction(currentBody, { maxRatio: 0.98 });
              if (!pre.verdict.ok) {
                host.logger.warn(`memory-lancedb-namespaced: knowledge_update nicht aufgerufen — Bestand (${currentBody.length} Zeichen) passt nicht in ein Ausgabebudget und die Verdichtung blieb ohne brauchbares Ergebnis (reason=${pre.verdict.reason}); KNOWLEDGE.md bleibt unveraendert, Operator-Eingriff noetig`);
                return { content: [{ type: "text", text: "knowledge_update: body too large for one pass and compaction failed; KNOWLEDGE.md untouched, memories stay pending (manual compaction needed)." }] };
              }
              if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });
              writeFileAtomicSync(knowledgePath, withFrontmatter(pre.compacted, { agentId, sourceMemoryIds: oldSourceIds, today }));
              currentBody = pre.compacted;
              host.logger.info(`memory-lancedb-namespaced: KNOWLEDGE.md vorab verdichtet (${storedCurrentBody.length} -> ${currentBody.length} Zeichen), Bestand passte nicht in ein Ausgabebudget`);
              fitted = fittingBatch();
              if (fitted === 0) {
                host.logger.warn(`memory-lancedb-namespaced: knowledge_update — Bestand nach Verdichtung noch zu gross (${currentBody.length} Zeichen); Erinnerungen bleiben in der Warteschlange`);
                return { content: [{ type: "text", text: "knowledge_update: body compacted but still too large for one pass; memories stay pending, next run compacts again." }] };
              }
            }
            if (pendingTexts.length > fitted) {
              // Cards not taken stay pending and are not stamped.
              host.logger.info(`memory-lancedb-namespaced: knowledge_update — Batch auf ${fitted} von ${pendingTexts.length} Karten verkleinert (Budget)`);
              pendingTexts = pendingTexts.slice(0, fitted);
            }
            const newEntriesBlock = pendingTexts.length > 0
              ? pendingTexts.map(knowledgeEntryLine).join("\n")
              : noPendingBlock;
            const extraChars = newEntriesBlock.length + noteChars;
            const integrationBudget = resolveKnowledgeUpdateMaxTokens(currentBody, { extraChars, cap });
            const integration = await callLlmChecked([
              {
                role: "user",
                content: `Current KNOWLEDGE.md body (empty = not yet created):\n${currentBody || "(empty)"}\n\nNew memories to integrate (date=${today}):\n${newEntriesBlock}${params?.note ? `\n\nCurator note: ${params.note}` : ""}\n\nIntegrate these into the KNOWLEDGE.md body.\n- Do not rewrite the document from scratch.\n- Preserve existing wording unless merging an exact duplicate or lightly compacting closely related points.\n- Only add or merge knowledge that is directly supported by the new memories.\n- Add entries under appropriate sections with today's date.\n- If an existing entry is logically identical, replace it instead of adding a duplicate.\n- Return ONLY the Markdown body, NO YAML frontmatter, NO explanation, NO code block wrapper.`,
              },
            ], withDeterministicLlmContext(
              schicht15LlmCfg,
              agentId,
              LLM_RESULT_CACHE_PURPOSES.KNOWLEDGE_UPDATE,
              // No temperature: providers like the Kimi coding endpoint allow exactly
              // one value per thinking mode and answer HTTP 400 for anything else.
              // Das Budget waechst mit dem Bestand: der Aufruf gibt den ganzen
              // Textkoerper zurueck, ein fester Deckel von 3000 lief mit der
              // Datei aus dem Ruder (09.09.2026: 2752 bzw. 3121 Token allein
              // fuer den Bestand, beide Laeufe schlugen fehl).
              // Zeit und Menge gehoeren zusammen: der Standard von 30 s reicht
              // nur fuer eine kleine Datei. Fuer die gewachsenen lief derselbe
              // Aufruf seit dem 01.07.2026 in TimeoutError.
              {
                maxTokens: integrationBudget,
                timeoutMs: resolveKnowledgeUpdateTimeoutMs(integrationBudget),
                // Only results our own check accepts are cached or replayed. The cache
                // sees text only, so the check runs as for a complete answer (the cache
                // already drops results cut off by the token limit).
                validateResult: (text) => assessKnowledgeResult({ currentBody, updatedBody: text, stopReason: "stop" }).ok,
              },
              { agentId },
            ));
            const updated = typeof integration?.text === "string" ? stripOuterCodeFence(integration.text) : integration?.text;

            if (!updated) {
              return { content: [{ type: "text", text: "knowledge_update: LLM returned empty result." }] };
            }
            // Der Aufruf soll integrieren, nicht kuerzen, und die Antwort muss
            // vollstaendig sein: eine an der Token-Grenze gekappte Antwort wuerde
            // sonst ueber den Bestand geschrieben und die Karten zaehlten als
            // uebernommen (10./11.12.2026: Ausgabe == Budget, Datei endete auf
            // "- **2026-"). Nur die Klasse in die Zeile, keine Texte.
            const verdict = assessKnowledgeResult({
              currentBody,
              updatedBody: updated,
              stopReason: integration.stopReason,
              outputTokens: integration.usage?.outputTokens,
              maxTokens: integrationBudget,
            });
            if (!verdict.ok) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update verworfen (reason=${verdict.reason}) — Antwort ${updated.trim().length} Zeichen, Bestand ${currentBody.trim().length}; KNOWLEDGE.md bleibt unveraendert`);
              return { content: [{ type: "text", text: `knowledge_update: result discarded (reason=${verdict.reason}); KNOWLEDGE.md untouched, memories stay pending.` }] };
            }

            if (verdict.verifiable === false) {
              host.logger.warn("memory-lancedb-namespaced: knowledge_update — Host meldet weder stopReason noch Ausgabe-Token; Abschneiden nur ueber Zeilen- und Laengenpruefung erkennbar");
            }
            // Nur was im neuen Koerper steht, zaehlt als uebernommen.
            const { verified, missing } = verifyIntegratedMemories(updated, pendingTexts);
            const noteOnly = pendingTexts.length === 0;
            if (!noteOnly && verified.length === 0) {
              const { dropped } = markKnowledgePendingVerifyFailures(toolCtx.workspaceDir, missing.map(m => m.pendingKey).filter(Boolean));
              const droppedIds = missing.filter(m => dropped.includes(m.pendingKey)).map(m => m.id);
              if (droppedIds.length > 0) host.logger.warn(`memory-lancedb-namespaced: knowledge_update — nach wiederholten Fehlversuchen aus der Warteschlange genommen, nicht uebernommen: ${droppedIds.join(", ")}`);
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update verworfen (reason=memories-not-in-result) — ${missing.length} Erinnerungen nicht im Ergebnis, ${dropped.length} nach wiederholten Fehlversuchen aus der Warteschlange genommen; KNOWLEDGE.md bleibt unveraendert`);
              return { content: [{ type: "text", text: `knowledge_update: no memory found in the result (${missing.length} kept pending); KNOWLEDGE.md untouched.` }] };
            }
            const sourceMemoryIds = verified.map(m => m.id);
            const mergedSources = [...new Set([...oldSourceIds, ...sourceMemoryIds])];

            let finalBody = updated;

            // Compaction if >200 lines
            if (finalBody.split("\n").length > 200) {
              const { compacted, lines: compactedLines, verdict: compactionVerdict } = await runCompaction(finalBody);
              // The cards were verified against the text before compaction; the
              // compacted text must still show every one of them, otherwise a
              // card would be stamped and dequeued without being in the file.
              const lostByCompaction = compacted && compactionVerdict.ok
                ? verifyIntegratedMemories(compacted, verified).missing.length
                : 0;
              if (compacted && compactionVerdict.ok && compactedLines <= 150 && lostByCompaction === 0) {
                finalBody = compacted;
                host.logger.info(`memory-lancedb-namespaced: KNOWLEDGE.md compacted to ${compactedLines} lines`);
              } else if (lostByCompaction > 0 && compactedLines <= 150) {
                host.logger.warn(`memory-lancedb-namespaced: KNOWLEDGE.md compaction skipped: ${lostByCompaction} integrated memories missing from the compacted text`);
              } else {
                host.logger.warn(compactionVerdict.ok
                  ? `memory-lancedb-namespaced: KNOWLEDGE.md compaction skipped: result (${compactedLines} lines) not ≤150`
                  : `memory-lancedb-namespaced: KNOWLEDGE.md compaction skipped (reason=${compactionVerdict.reason})`);
              }
            }

            // Re-attach frontmatter (last_verified updated, source_memories merged)
            const finalContent = withFrontmatter(finalBody, { agentId, sourceMemoryIds: mergedSources, today });

            // Atomic write
            if (!existsSync(memDir)) mkdirSync(memDir, { recursive: true });
            writeFileAtomicSync(knowledgePath, finalContent);

            // Pending cleanup: under the KNOWLEDGE lock, briefly re-lock pending,
            // re-read current state, and subtract only successfully integrated keys.
            removeKnowledgePending(toolCtx.workspaceDir, verified.map(m => m.pendingKey).filter(Boolean));

            // Track promoted memories for dedupe (memoryId + contentHash)
            for (const m of verified) {
              recordKnowledgePromotion(toolCtx.workspaceDir, workspaceKey, agentId, m.id, computeContentHash(m), { at: runStartedAt });
            }
            // Cards the body does not show stay queued; after three misses they
            // leave the queue unstamped so one undigestible card cannot cost
            // tokens every night.
            let droppedCount = 0;
            if (missing.length > 0) {
              const { dropped } = markKnowledgePendingVerifyFailures(toolCtx.workspaceDir, missing.map(m => m.pendingKey).filter(Boolean));
              droppedCount = dropped.length;
              // Ids only (no texts), so a dropped card stays findable.
              const droppedIds = missing.filter(m => dropped.includes(m.pendingKey)).map(m => m.id);
              if (droppedIds.length > 0) host.logger.warn(`memory-lancedb-namespaced: knowledge_update — nach wiederholten Fehlversuchen aus der Warteschlange genommen, nicht uebernommen: ${droppedIds.join(", ")}`);
            }

            const lineCount = finalContent.split("\n").length;
            host.logger.info(`memory-lancedb-namespaced: knowledge_update erfolgreich (agent=${agentId}, promoted=${verified.length})`);
            if (missing.length > 0) {
              host.logger.warn(`memory-lancedb-namespaced: knowledge_update — ${missing.length} Erinnerungen nicht im Koerper gefunden (agent=${agentId}), ${droppedCount} nach wiederholten Fehlversuchen entfernt`);
            }
            const missingNote = missing.length > 0 ? `, ${missing.length} not found in body (kept pending)` : "";
            return { content: [{ type: "text", text: `KNOWLEDGE.md updated (${verified.length} memories integrated${missingNote}, ${lineCount} lines total).` }] };
          } catch (err) {
            // Die Ursache stand bisher nur im strukturierten Teil, der nicht
            // serialisiert wird — im Log blieb eine Meldung ohne Aussage, und
            // der Agent gab sie so an den Nutzer weiter. Am 09.09.2026 hat das
            // die Suche nach dem eigentlichen Fehler mehrfach in die Irre
            // gefuehrt. Klasse und Meldung gehoeren in die Zeile.
            // Nur die Klasse, niemals die Meldung: Provider-Fehler tragen
            // Prompt-Fragmente und Zugangsdaten, und genau das sichert
            // "Schicht 1.5 sanitizes provider failures in responses and logs"
            // zu. Die Klasse stand bisher nur im strukturierten Teil des
            // Log-Aufrufs, der nicht serialisiert wird — im Log blieb eine
            // Zeile ohne Aussage, und die Sammelformel "provider or file
            // operation unavailable" warf zwei verschiedene Ursachen
            // zusammen. Am 09.09.2026 hat das die Fehlersuche mehrfach in
            // die Irre gefuehrt.
            const errorClass = normalizedLlmErrorClass(err);
            host.logger.warn(`memory-lancedb-namespaced: knowledge_update failed (class=${errorClass})`);
            return { content: [{ type: "text", text: `knowledge_update failed (${errorClass}).` }] };
          } finally {
            // Release lock — only our own (a refused acquire holds nothing).
            try { knowledgeLock?.release(); } catch (_e) { dbg(_e); }
          }
          });
        },
      },
    ];
    return guardWorkspaceTools(workspaceTools, workspacePolicyGuard.decision(memoryCtx));
  };
}
