import { pickKnowledgePassages, selectQueryMatchedExcerpt } from "./knowledge-lexical.js";
import { identityId } from "./providers/embedding-identity.js";
import { isDerivedRecordAccessible } from "./neo-arch.js";
/**
 * lib/recall-pipeline.js — komplette Recall-Pipeline als orchestrator.
 *
 * Wird von Plugin (Auto-Recall in before_agent_start, manuelles
 * memory_recall) und vom Doctor (eval pipeline mode) genutzt. Alle
 * Recall-Komponenten an EINER Stelle:
 *
 *   Query → Embedding → LanceDB Vektorsuche → Importance-Boost
 *         → provider-aware Rerank (optional) → Inter-Result-Dedup
 *         → kombiniert mit Canonical-First (KNOWLEDGE.md)
 *         → Top-N Result-Pakete
 */

import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import {
  captureThenableSettlement,
  safeDebug,
  safeWarn,
  settleSafeWarning,
  trySafeWarn,
} from "./safe-logging.js";
import { distanceToScore, withTrueDistances } from "./score.js";
import { applyScopeDisambiguation, resolveScopeDisambiguationConfig } from "./subject-scope-anchors.js";
import { groupSpeakerBody, groupSpeakerFields, groupSpeakerKey, readAddressedToAgent } from "./group-speaker-context.js";
import {
  createRecallDecisionTrace,
  addTraceCandidate,
  addTraceDecision,
  addTraceGuard,
  addTraceStoreDecision,
  summarizeTrace,
  textPreview,
} from "./recall-decision-trace.js";
import { jaccardSimilarity, cosineSimilarityVec, generateSummary, tokenize } from "./text-utils.js";
import { deserializeEmotionalValence } from "./emotion.js";
import { readGraph, traverseGraph, mergeAssociativeResults, createGraphMetrics } from "./memory-graph.js";
import { buildGraphIndex, queryGraphIndex } from "./graph-index.js";
import { applyRecallBudget } from "./recall-budget.js";
import { safeUuidList, sqlString } from "./sql-safety.js";
import { comparableChunkText } from "./memory-chunking.js";
import { keepNewestRow, newestRows, rowVersionDifference } from "./memory-columns.js";
import { recordGraphRecallMetrics } from "./metrics.js";
import { classifyTemporalQuery, parseTemporalLegacy } from "./temporal-parser.js";
import { applyTemporalFilter, applyTemporalFilterSafe, temporalRangeFromAnchor } from "./temporal-filter.js";
import { checkAccess } from "./acl-middleware.js";
import { isAbortError, isCallerAbort, raceAbort, throwIfAborted } from "./abort.js";
import { rerankSignal } from "./providers/rerank-signal.js";
import { shouldRefineQuery, refineQuery } from "./query-refiner.js";
import { TimeoutError, withTimeout } from "./with-timeout.js";
import { epistemicScoreBoost, normalizeEpistemicStatus } from "./epistemic-status.js";
import { isPendingCriticalReview } from "./critical-review.js";
import { hasDisjointValidityWindows, isEntryValidAt } from "./valid-time.js";
import { describeError, describeText, shortHash } from "./log-redact.js";
import { writeFileAtomicSync } from "./atomic-file.js";
import { createQueryEchoMatcher, normalizeMemorySessionKey } from "./query-echo.js";
import { computeRecallQualityWeight, resolveQualityWeightingConfig } from "./recall-quality.js";
import { searchKeywordRecentFallback } from "./recall-keyword-fallback.js";
import { isSourceMessageId } from "./source-message-id.js";
import { mergeTurnParts, sameCaptureTurn, sameMessageBoundary } from "./recall-turn-merge.js";
import { toObservedAtMs } from "./temporal-provenance.js";
import { splitFrontmatter } from "./obsidian/frontmatter.js";
import { finishLexicalArm, normalizeLexicalArmConfig, startLexicalArm } from "./recall-lexical-arm.js";
import { evaluateAdaptiveRecallWidth, normalizeAdaptiveWidthConfig } from "./recall-adaptive-width.js";

// ─── Timeouts ──────────────────────────────────────────────────────────────

const LANCEDB_READ_TIMEOUT_MS = 10_000;
const QUERY_RELEVANCE_TIMEOUT_MS = 5_000;
const DEFAULT_MERGED_TRACE_DECISIONS = 200;
const GRAPH_ACL_MAX_INSPECTED_EDGES = 400;
const GRAPH_ACL_MAX_ENDPOINT_IDS = 200;
const GET_BY_IDS_IN_CHUNK_SIZE = 100;
const GET_BY_IDS_FALLBACK_BATCH_SIZE = 10;
const EMPTY_WORKSPACE_ALIASES = Object.freeze({
  paths: Object.freeze([]),
  aliases: Object.freeze([]),
});

function freezeRecallAclContext(ctx = null) {
  const workspaceIdentity = ctx?.workspaceIdentity ?? ctx?.workspaceId ?? null;
  return Object.freeze({
    agentId: ctx?.agentId ?? null,
    workspaceId: workspaceIdentity,
    workspaceIdentity,
    userPrincipal: ctx?.userPrincipal ?? null,
    workspaceAliases: ctx?.workspaceAliases ?? EMPTY_WORKSPACE_ALIASES,
    ...(ctx?.originGate ? { originGate: ctx.originGate } : {}),
  });
}

const DENY_ALL_RECALL_ACL_CONTEXT = freezeRecallAclContext();

/**
 * Project one persisted row into the recall entry shape without dropping ownership aliases.
 * @param {Object} row Persisted memory row.
 * @returns {Object} Recall entry used by all pipeline paths.
 */
/**
 * LanceDB liefert Int64-Spalten (expiresAt, validFrom, validUntil, updatedAt,
 * remindAt, …) als BigInt. Die Lebenszeit- und Zeitfenster-Pruefungen
 * vergleichen mit JavaScript-Zahlen; ein BigInt `0n` ist weder `0` noch vom
 * Typ "number" und galt deshalb als abgelaufen — jede Erinnerung fiel im
 * Lifecycle-Filter durch. Hier wird einmal zentral auf eine sichere Zahl
 * gebracht; nicht darstellbare oder unbrauchbare Werte werden zum Fallback.
 * @param {unknown} value
 * @param {number|null|undefined} fallback
 * @returns {number|null|undefined}
 */
export function toEpochNumber(value, fallback = 0) {
  if (typeof value === "bigint") {
    if (value < BigInt(Number.MIN_SAFE_INTEGER) || value > BigInt(Number.MAX_SAFE_INTEGER)) return fallback;
    return Number(value);
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : fallback;
  if (value == null) return fallback;
  // Fremde Typen (z. B. ein String "20000") bleiben unveraendert, damit die
  // nachgelagerten Pruefungen sie weiterhin als fehlerhaft verwerfen.
  return value;
}

/**
 * Project a raw memory row, including optional group attribution on legacy tables.
 * @param {object} row LanceDB memory row.
 * @returns {object} Recall entry.
 */
export function projectRecallEntry(row) {
  const addressedToAgent = readAddressedToAgent(row.addressedToAgent);
  const sourceMessageId = isSourceMessageId(row.sourceMessageId) ? row.sourceMessageId : "";
  const invalidSourceMessageId = row.invalidSourceMessageId === true
    || (!sourceMessageId && row.sourceMessageId != null && row.sourceMessageId !== "");
  return {
    id: row.id,
    text: row.text || "",
    summary: row.summary || "",
    scope: row.scope || "agent-private",
    storedBy: row.storedBy || "",
    agentId: row.agentId || "",
    workspaceKey: row.workspaceKey || "",
    workspaceId: row.workspaceId || "",
    ownerUserId: row.ownerUserId || "",
    sourceMemoryId: row.sourceMemoryId || "",
    sourceAgentId: row.sourceAgentId || "",
    shareIdempotencyKey: row.shareIdempotencyKey || "",
    shareProvenance: row.shareProvenance || "{}",
    status: row.status ?? null,
    origin: row.origin || "dm",
    category: row.category,
    importance: toEpochNumber(row.importance, 0.5),
    createdAt: toEpochNumber(row.createdAt, row.createdAt),
    sourceUrl: row.sourceUrl || "",
    evidenceQuote: row.evidenceQuote || "",
    emotionalValence: row.emotionalValence ?? "",
    emotionalIntensity: row.emotionalIntensity ?? 0,
    emotionalDominant: row.emotionalDominant || "neutral",
    retrievalCount: toEpochNumber(row.retrievalCount, 0),
    lastRetrievedAt: toEpochNumber(row.lastRetrievedAt, 0),
    memoryStrength: row.memoryStrength ?? 1,
    halfLifeDays: row.halfLifeDays ?? 30,
    lastStrengthenedAt: toEpochNumber(row.lastStrengthenedAt, 0),
    lastDynamicsAt: toEpochNumber(row.lastDynamicsAt, 0),
    memoryClass: row.memoryClass || "standard",
    neverForget: toEpochNumber(row.neverForget, 0),
    coreMemoryScore: row.coreMemoryScore ?? 0,
    coreMemoryReason: row.coreMemoryReason || "",
    versionNumber: toEpochNumber(row.versionNumber, 1),
    previousVersion: row.previousVersion || "",
    supersededBy: row.supersededBy || "",
    updateSource: row.updateSource || "",
    updateEvidence: row.updateEvidence || "",
    // Needed so a typed importance-v2 rollback can stay on the message boundary.
    importanceStatus: typeof row.importanceStatus === "string" ? row.importanceStatus : "",
    mergedFrom: row.mergedFrom == null || row.mergedFrom === "" ? "[]" : row.mergedFrom,
    reconsolidationConfidence: row.reconsolidationConfidence ?? 0,
    versionCreatedAt: toEpochNumber(row.versionCreatedAt, 0),
    updatedAt: toEpochNumber(row.updatedAt, 0),
    expiresAt: toEpochNumber(row.expiresAt, row.expiresAt),
    memoryKind: row.memoryKind ?? "memory",
    type: row.type || "",
    confirmed: toEpochNumber(row.confirmed, 0),
    confirmationStatus: row.confirmationStatus || "",
    reminderStatus: row.reminderStatus || "",
    reminderKey: row.reminderKey || "",
    remindAt: toEpochNumber(row.remindAt, 0),
    reminderTimezone: row.reminderTimezone || "",
    reminderRecurrence: row.reminderRecurrence || "",
    epistemicStatus: row.epistemicStatus || "",
    validFrom: toEpochNumber(row.validFrom, 0),
    validUntil: toEpochNumber(row.validUntil, 0),
    // Ohne diese beiden Felder lief die gesamte Teilstueck-Logik in
    // dedupResults ins Leere (Ganzes ersetzt Teile, Gruppendeckel).
    chunkGroupId: row.chunkGroupId || "",
    sourceTurnId: row.sourceTurnId || "",
    sourceMessageId,
    ...(invalidSourceMessageId ? { invalidSourceMessageId: true } : {}),
    // 7.20.10: für die Auto-Recall-Regeln (Assistenten-Behauptung, laufendes
    // Gespräch). Ältere Tabellen ohne die Spalten liefern "".
    sourceMessageRole: row.sourceMessageRole || "",
    ...(row.origin === "group" ? { ...groupSpeakerFields(row), embeddingTextMode: row.embeddingTextMode || "raw" } : {}),
    ...(addressedToAgent === null ? {} : { addressedToAgent }),
    sessionKey: row.sessionKey || "",
    // 7.21.2: Vertraulichkeit für die Herkunftsgewichtung (lib/recall-context.js).
    sensitivity: row.sensitivity || "",
    sensitivitySource: row.sensitivitySource || "",
  };
}

/**
 * Returns whether a projected memory is active, has a strictly live expiry,
 * and — when `validAt` is supplied — falls within its bi-temporal validity
 * window. `validAt` defaults to `null`: absent validAt means zero temporal
 * filtering, so every pre-Phase-2 2-arg call site is byte-for-byte
 * unaffected (see lib/valid-time.js's isEntryValidAt and plan §5a).
 *
 * @param {object} entry projected memory entry
 * @param {number} [now=Date.now()] System-Time instant used for TTL checks
 * @param {number|bigint|null} [validAt=null] optional Valid-Time instant
 * @returns {boolean} whether the entry passes status, trust, review, TTL and Valid-Time gates
 */
export function isRecallEntryLive(entry, now = Date.now(), validAt = null) {
  // Pending critical cards are still active so the authorized reviewer can
  // reach them. They must not enter any of the recall arms before review.
  return !isPendingCriticalReview(entry) && isCurrentMemoryRow(entry, now, validAt);
}

/** Lifecycle check for human corrections and deletions, including pending cards. */
export function isCurrentMemoryRow(entry, now = Date.now(), validAt = null) {
  if (!entry || (entry.status != null && entry.status !== "" && entry.status !== "active")) return false;
  if (normalizeEpistemicStatus(entry.epistemicStatus) === "invalidated") return false;
  const expiry = toEpochNumber(entry?.expiresAt, entry?.expiresAt);
  const liveExpiry = expiry == null
    || expiry === 0
    || (typeof expiry === "number" && Number.isFinite(expiry) && expiry > now);
  if (!liveExpiry) return false;
  if (!isEntryValidAt(entry, validAt)) return false;
  return true;
}

function validTimeVectorPredicate(validAt) {
  if (validAt == null) return null;
  const numericValidAt = Number(validAt);
  if (!Number.isSafeInteger(numericValidAt) || numericValidAt < 0) return null;
  return `(validFrom = 0 OR validFrom <= ${numericValidAt}) AND (validUntil = 0 OR validUntil > ${numericValidAt})`;
}

function isMissingValidTimeColumnError(error) {
  const message = String(error?.message ?? error ?? "");
  return /\bno\s+field\s+named\s+["']?(?:validFrom|validUntil)["']?(?:[.\s]|$)/i.test(message)
    || /\bcolumn\s+["']?(?:validFrom|validUntil)["']?\s+not\s+found\b/i.test(message)
    || /\bunknown\s+column\s+["']?(?:validFrom|validUntil)["']?(?:[.\s]|$)/i.test(message)
    || /\bno\s+such\s+field\s*:\s*["']?(?:validFrom|validUntil)["']?(?:[.\s]|$)/i.test(message);
}

async function runVectorSearchWithValidTimeFallback({
  dbTable,
  vector,
  validAt,
  fetchLimit,
  logger,
  timeoutLabel,
  signal = null,
}) {
  const initialQuery = withTrueDistances(dbTable.vectorSearch(vector), fetchLimit);
  const predicate = validTimeVectorPredicate(validAt);
  const canPushPredicate = predicate != null && typeof initialQuery?.where === "function";
  try {
    const query = canPushPredicate ? initialQuery.where(predicate) : initialQuery;
    return await withTimeout(
      raceAbort(query.limit(fetchLimit).toArray(), signal, "recall aborted"),
      LANCEDB_READ_TIMEOUT_MS,
      timeoutLabel,
    );
  } catch (error) {
    if (!canPushPredicate || !isMissingValidTimeColumnError(error)) throw error;
    safeWarn(logger, `${timeoutLabel}.legacy-valid-time-fallback`, error);
    return withTimeout(
      raceAbort(withTrueDistances(dbTable.vectorSearch(vector), fetchLimit).limit(fetchLimit).toArray(), signal, "recall aborted"),
      LANCEDB_READ_TIMEOUT_MS,
      `${timeoutLabel}.legacy-fallback`,
    );
  }
}

/** Stable provenance key shared by a private source and its workspace/user copies. */
export function canonicalMemoryOriginKey(entry) {
  if (!entry || typeof entry !== "object") return "";
  const sourceAgentId = String(entry.sourceAgentId || "").trim();
  const sourceMemoryId = String(entry.sourceMemoryId || "").trim();
  if (sourceAgentId && sourceMemoryId) return `${sourceAgentId}:${sourceMemoryId}`;
  const owner = String(entry.agentId || entry.storedBy || "").trim();
  const id = String(entry.id || "").trim();
  return owner && id ? `${owner}:${id}` : "";
}

const TEMPORAL_FILTER_MODES = new Set(["intent", "legacy", "off"]);

function normalizeTemporalFilterMode(mode) {
  return TEMPORAL_FILTER_MODES.has(mode) ? mode : "intent";
}

// Trace-Entscheidungen für Kandidaten, die der Zeitfilter entfernt hat.
function traceTemporalRejections(trace, beforeIds, before, results, reason) {
  if (!trace || results.length >= before) return;
  const afterIds = new Set(results.map(r => r.entry.id));
  for (const id of beforeIds) {
    if (!afterIds.has(id)) {
      addTraceDecision(trace, {
        memoryId: id,
        action: "rejection",
        stage: "temporal-filter",
        reason,
      });
    }
  }
}

function filterRecallCandidatesByLifecycle(candidates, now, trace, validAt = null) {
  return candidates.filter((candidate) => {
    const live = isRecallEntryLive(candidate.entry, now, validAt);
    if (!live && trace) {
      addTraceDecision(trace, {
        memoryId: candidate.entry?.id || "",
        action: "rejection",
        stage: "lifecycle",
        reason: "inactive or non-live expiry",
      });
    }
    return live;
  });
}

function filterRecallCandidatesByAcl(candidates, context, trace, logger, stage) {
  const aclCtx = context ?? DENY_ALL_RECALL_ACL_CONTEXT;
  const filtered = candidates.filter((r) => {
    const acl = checkAccess(aclCtx, r.entry);
    if (!acl.allowed) {
      const memoryId = r.entry?.id || "";
      logger?.info?.(`recall-pipeline: ACL denied for memory ${memoryId}: ${acl.reason}`);
      if (trace) {
        addTraceGuard(trace, { name: "acl", passed: false, reason: acl.reason, memoryId });
        addTraceDecision(trace, {
          memoryId,
          action: "rejection",
          stage,
          reason: acl.reason,
        });
      }
    }
    return acl.allowed;
  });
  if (filtered.length !== candidates.length) {
    logger?.info?.(`recall-pipeline: ACL filter removed ${candidates.length - filtered.length} memories at ${stage}`);
  }
  if (!aclCtx.originGate) return filtered;
  const shown = filtered.filter((r) => {
    if (aclCtx.originGate.admits(r.entry)) return true;
    if (trace) addTraceDecision(trace, { memoryId: r.entry?.id || "", action: "rejection", stage: "origin", reason: "withheld from this chat" });
    return false;
  });
  if (shown.length !== filtered.length) {
    logger?.info?.(`recall-pipeline: origin rules withheld ${filtered.length - shown.length} memories at ${stage}`);
  }
  return shown;
}

// ─── Associative Recall Opt-in (K1-02) ─────────────────────────────────────

/**
 * Assoziativer Recall ist nur aktiv, wenn sowohl der Continuity-Engine-
 * Hauptschalter als auch der assoziative Recall explizit enabled sind.
 */
export function computeUseAssociative(continuityEnabled, assocCfg = {}) {
  return continuityEnabled === true && assocCfg.enabled !== false;
}

/**
 * Emit one retrieval-ledger entry without letting callback or logger failures alter recall.
 * @param {{retrievalLogger?: Function|null, logger?: object|null, entry: object}} options Ledger callback and entry.
 * @returns {{ok: true, emitted: boolean, pending?: boolean, settlement?: Promise<object>}|{ok: false, error: unknown, loggingError: unknown|null, pending?: boolean, settlement?: Promise<object>}} Emission outcome.
 */
export function emitRetrievalLedger({ retrievalLogger = null, logger = null, entry } = {}) {
  if (typeof retrievalLogger !== "function") return { ok: true, emitted: false };
  try {
    const delivery = retrievalLogger(entry);
    const callbackSettlement = captureThenableSettlement(delivery);
    if (callbackSettlement) {
      const settlement = settleRetrievalLedgerCallback(callbackSettlement, logger);
      return { ok: true, emitted: true, pending: true, settlement };
    }
    return { ok: true, emitted: true };
  } catch (error) {
    const warning = warnRetrievalLoggerFailure(logger);
    if (warning.pending) {
      const settlement = settleRetrievalLedgerFailure(error, warning);
      return {
        ok: false,
        error,
        loggingError: null,
        pending: true,
        settlement,
      };
    }
    return {
      ok: false,
      error,
      loggingError: warning.ok ? null : warning.error,
    };
  }
}

async function settleRetrievalLedgerCallback(callbackSettlement, logger) {
  try {
    const callbackOutcome = await callbackSettlement;
    if (callbackOutcome.ok) return { ok: true, emitted: true };
    const warning = warnRetrievalLoggerFailure(logger);
    return await settleRetrievalLedgerFailure(callbackOutcome.error, warning);
  } catch (internalError) {
    return { ok: false, error: internalError, loggingError: null };
  }
}

function warnRetrievalLoggerFailure(logger) {
  return trySafeWarn(
    logger,
    "recall-pipeline.retrievalLogger",
    new Error("retrieval callback failed"),
  );
}

async function settleRetrievalLedgerFailure(error, warning) {
  try {
    const warningOutcome = await settleSafeWarning(warning);
    return {
      ok: false,
      error,
      loggingError: warningOutcome.ok ? null : warningOutcome.error,
    };
  } catch (internalError) {
    return { ok: false, error, loggingError: internalError };
  }
}

// ─── Importance-Boost ──────────────────────────────────────────────────────

/**
 * Re-sortiert Results nach `score * (1 + importance * boost)`.
 * Bei boost=0 (oder leerer results) → unverändert.
 */
export function applyImportanceBoost(results, boost) {
  if (!boost || boost <= 0) return results;
  const boosted = results.map(r => ({
    ...r,
    score: r.score + ((r.entry.importance ?? 0.5) - 0.5) * boost,
  }));
  boosted.sort((a, b) => b.score - a.score);
  return boosted;
}

// ─── Inter-Result-Dedup ────────────────────────────────────────────────────

/**
 * Wie viele Teilstuecke derselben Nachricht hoechstens in eine Trefferliste
 * duerfen.
 *
 * Sobald eine Nachricht in mehrere Vektoren aufgeteilt gespeichert wird
 * (lib/memory-chunking.js), passen auf eine Frage oft gleich mehrere ihrer
 * Teile. Ohne Deckel belegen sie drei der zwoelf Plaetze mit
 * zusammengehoerigem Inhalt und verdraengen genau die Vielfalt, die die
 * Aufteilung gewinnen soll. Zwei Plaetze lassen einer wirklich mehrteiligen
 * Antwort Raum, ohne die Liste zu fluten.
 */
export const DEFAULT_MAX_PER_GROUP = 2;

/**
 * Woran haengt eine Zeile, wenn sie Teil einer groesseren Nachricht ist?
 * `chunkGroupId` setzt die Aufteilung; `sourceTurnId` ist der bereits
 * vorhandene Herkunftsschluessel (bei 59 % der Produktionszeilen gefuellt und
 * bislang nirgends gelesen). Ohne beides gibt es keine Gruppe.
 */
export function chunkGroupKey(entry) {
  // Nur chunkGroupId: sourceTurnId steht fuer den ganzen Gespraechszug
  // (gemessen bis 26 Zeilen aus Nutzer- und Assistentennachrichten). Als
  // Gruppe haette der Deckel hoechstens zwei Erinnerungen je Zug durchgelassen.
  const key = entry?.chunkGroupId || "";
  return String(key).trim() || null;
}

// 7.18.16: Die Aufteilung speichert die Ursprungszeile zusaetzlich zu ihren
// Teilstuecken (keepWhole, lib/memory-chunking.js). Beide tragen dieselbe
// sourceTurnId; nur die Teile haben eine chunkGroupId.
function turnOf(entry) {
  const turn = String(entry?.sourceTurnId || "").trim();
  return turn || null;
}

function isChunkPart(entry) {
  return Boolean(chunkGroupKey(entry) && !entry.invalidSourceMessageId
    && (isSourceMessageId(entry.sourceMessageId) || turnOf(entry)));
}

function chunkQuotaKey(entry) {
  const group = chunkGroupKey(entry);
  return group && JSON.stringify([entry.sourceMessageId || "", turnOf(entry), group]);
}

/**
 * Whether two rows are the same captured message: parts of one split, or a part and its original.
 * @param {object} a @param {object} b @returns {boolean}
 */
export function isSameMessage(a, b) {
  const group = chunkGroupKey(a);
  if (group && group === chunkGroupKey(b) && sameMessageBoundary(a, b)
    && (!a.sourceMessageId || sameCaptureTurn(a, b))) return true;
  return isWholeOf(a, b) || isWholeOf(b, a);
}

/**
 * Match a chunk to its source text block. Unbound legacy rows require the same capture turn.
 * @param {object} whole Candidate original.
 * @param {object} part Captured chunk.
 * @returns {boolean} Whether the original covers this part in the same message context.
 */
export function isWholeOf(whole, part) {
  if (chunkGroupKey(whole) || !isChunkPart(part)) return false;
  if (!isSourceMessageId(part.sourceMessageId) && turnOf(whole) !== turnOf(part)) return false;
  if (!sameMessageBoundary(whole, part)) return false;
  const partText = comparableChunkText(groupSpeakerBody(part));
  return partText.length > 0 && comparableChunkText(groupSpeakerBody(whole)).includes(partText);
}

/**
 * One row per other message, for choosing neighbours: the anchor's own message
 * is no neighbour, and a stored original stands for its parts. Parts without an
 * original stay.
 * @param {object[]} entries Candidate rows.
 * @param {object} anchor Row the neighbours are chosen for.
 * @returns {object[]}
 */
export function rowsOfOtherMessages(entries, anchor) {
  const others = entries.filter(entry => !isSameMessage(anchor, entry));
  const wholes = others.filter(entry => !chunkGroupKey(entry));
  return others.filter(entry => !wholes.some(whole => isWholeOf(whole, entry)));
}

/**
 * A repeated sentence can belong to several whole text blocks of one transport message.
 * @param {object} part Captured chunk.
 * @param {Iterable<object>} wholes Eligible candidate rows.
 * @returns {object|null} The unique covering block, or null when unknown or ambiguous.
 */
export function uniqueCoveringWhole(part, wholes) {
  let match = null;
  for (const whole of wholes) {
    if (!isWholeOf(whole, part)) continue;
    if (match && match.id !== whole.id) return null;
    match = whole;
  }
  return match;
}

/**
 * Rows whose text is already part of a selected entry: turn parts merged into
 * it, and the stored parts of a selected original.
 * @param {Iterable<object>} entries Selected recall entries.
 * @returns {(entry: object) => boolean}
 */
export function createIncludedTextMatcher(entries) {
  const selected = [...entries].filter(Boolean);
  const mergedIds = new Set(selected.flatMap(entry => entry.mergedTurnPartIds ?? []));
  return entry => mergedIds.has(entry.id) || selected.some(whole => isWholeOf(whole, entry));
}

function isMissingMessageColumn(error) {
  const message = String(error?.message ?? error);
  return /\b(?:no field named|unknown column|no such (?:field|column):)\s*["']?sourceMessageId["']?(?:[.\s]|$)/i.test(message)
    || /\bcolumn\s+["']?sourceMessageId["']?\s+not found\b/i.test(message);
}

/**
 * Replace ranked chunks with unique, eligible originals while preserving their rank.
 * @param {Array<{entry: object, score: number}>} results Ranked recall results.
 * @param {object} dbTable Read-only memory table.
 * @param {{logger?: object, aclCtx?: object, now?: number, validAt?: number|bigint, strictReadErrors?: boolean}} [options]
 * @returns {Promise<Array>} Results with eligible originals, deduplicated by row ID.
 */
export async function expandChunkPartsToWholes(results, dbTable, { logger, aclCtx, now = Date.now(), validAt = null, strictReadErrors = false } = {}) {
  const parts = (results || []).map(r => r?.entry).filter(isChunkPart);
  if (!parts.length || typeof dbTable?.query !== "function") return results;
  const messageIds = new Set();
  const legacyTurns = new Set();
  for (const part of parts) {
    if (isSourceMessageId(part.sourceMessageId)) messageIds.add(part.sourceMessageId);
    else legacyTurns.add(turnOf(part));
  }
  const inSet = (column, values) => values.size ? column + " IN (" + [...values].map(sqlString).join(", ") + ")" : "";
  const legacy = inSet("sourceTurnId", legacyTurns);
  function read(predicate) {
    return withTimeout(
      dbTable.query().where(`(${predicate}) AND (chunkGroupId IS NULL OR chunkGroupId = '') AND (status IS NULL OR status = 'active' OR status = '')`).toArray(),
      LANCEDB_READ_TIMEOUT_MS,
      "recall-pipeline.small-to-big",
    );
  }
  let rows;
  try {
    try {
      rows = await read([inSet("sourceMessageId", messageIds), legacy].filter(Boolean).join(" OR "));
    } catch (error) {
      if (!messageIds.size || !isMissingMessageColumn(error)) throw error;
      if (!legacy) return results;
      rows = await read(legacy);
    }
  } catch (error) {
    if (strictReadErrors) throw error;
    safeDebug(logger, "recall-pipeline.small-to-big: keeping parts", error);
    return results;
  }
  const wholes = newestRows(rows.filter(row => !aclCtx || checkAccess(aclCtx, row).allowed)
    .map(projectRecallEntry).filter(row => isRecallEntryLive(row, now, validAt) && (!aclCtx?.originGate || aclCtx.originGate.admits(row))), () => true);
  const out = [];
  const seen = new Set();
  for (const result of results) {
    const whole = isChunkPart(result?.entry) ? uniqueCoveringWhole(result.entry, wholes) : null;
    const item = whole ? { ...result, entry: whole, chunkExpandedFrom: result.entry.id } : result;
    const id = item?.entry?.id;
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    out.push(item);
  }
  return out;
}

// ─── Auto-Recall-Regeln (7.20.10) ──────────────────────────────────────────
//
// Nur der automatische Recall vor jedem Turn setzt `autoRecallPolicy`
// (index.js, _autoRecallBaseParams). memory_recall, memory_search, der
// Host-Recall und der Messstand rufen die Pipeline ohne die Option auf und
// bekommen dieselbe Auswahl und Reihenfolge wie bis 7.20.9.
//
// Drei Aufgaben, alle nach Rerank und Small-to-Big, vor der Endkappung:
//   1. query-echo: Erinnerungen, die die aktuelle Anfrage nur wiederholen,
//      fallen weg (lib/query-echo.js).
//   2. session-echo: Erinnerungen aus dem laufenden Gespräch, die noch im
//      Kontext stehen (gleiche sessionKey, nach der letzten Kompaktierung),
//      fallen weg. Zeilen ohne sessionKey (Bestand vor 7.20.10) bleiben.
//   3. quality-weight: Endscore = (rerankScore ?? score) × Gewicht aus
//      lib/recall-quality.js, danach neu sortiert. score und rerankScore
//      bleiben unverändert; das Gewicht steht in `qualityWeight`, der
//      Endscore in `weightedScore` (mergeNamespaceRecallResults sortiert danach).
// Gespeichert, archiviert oder gelöscht wird dabei nichts.

const SESSION_ECHO_FALLBACK_WINDOW_MS = 6 * 60 * 60 * 1000;
const SESSION_CONTEXT_MESSAGE_ROLES = new Set(["user", "assistant", "toolResult", "bashExecution", "custom"]);

// Seit 7.20.10 in lib/query-echo.js (auch der Neo-Worker braucht ihn).
export { normalizeMemorySessionKey };

/**
 * Ab wann stehen Erinnerungen dieser Sitzung noch im Kontext? Maßgeblich ist
 * die letzte Kompaktierung (Nachricht mit role "compactionSummary" in
 * event.messages, deren timestamp). Liefert der Host keine, gelten die
 * letzten 6 Stunden. In beiden Fällen nie früher als die älteste Nachricht im
 * Kontext: nach /new oder einem Session-Reset bleibt der Schlüssel gleich,
 * der Kontext ist aber leer. Ein leeres messages-Array heißt: nichts im Kontext.
 *
 * @param {Array<object>|undefined} messages event.messages aus before_prompt_build
 * @param {{now?: number, fallbackWindowMs?: number}} [opts]
 * @returns {{since: number, basis: "compaction"|"window"|"empty"}}
 *   since in Epoch-ms; Erinnerungen mit createdAt >= since gelten als im Kontext.
 */
export function resolveSessionEchoCutoff(messages, { now = Date.now(), fallbackWindowMs = SESSION_ECHO_FALLBACK_WINDOW_MS } = {}) {
  const fallback = now - fallbackWindowMs;
  if (!Array.isArray(messages)) return { since: fallback, basis: "window" };
  if (messages.length === 0) return { since: now, basis: "empty" };
  let compactionAt = null;
  let oldestMessageAt = null;
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const at = toObservedAtMs(message.timestamp);
    if (at === undefined) continue;
    if (message.role === "compactionSummary") {
      if (compactionAt === null || at > compactionAt) compactionAt = at;
    } else if (SESSION_CONTEXT_MESSAGE_ROLES.has(message.role)) {
      if (oldestMessageAt === null || at < oldestMessageAt) oldestMessageAt = at;
    }
  }
  const base = compactionAt ?? fallback;
  const since = oldestMessageAt === null ? base : Math.max(base, oldestMessageAt);
  return { since, basis: compactionAt === null ? "window" : "compaction" };
}

/**
 * Baut die Regeln des Auto-Recalls für eine Anfrage. Ohne Optionen (null)
 * gibt es keine Regeln, und die Pipeline bleibt unverändert.
 *
 * @param {{query?: string, sessionKey?: string, sessionContextSince?: number,
 *   qualityWeighting?: {enabled?: boolean, floor?: number, staleAssistant?: boolean}|boolean,
 *   mergeTurnParts?: boolean, now?: number}|null|undefined} options
 *   7.21.1: `mergeTurnParts` legt Einträge desselben Zugs zusammen,
 *   `now` ist die Bezugszeit für das Alter (staleAssistant).
 * @returns {{exclusionReason: (entry: object) => ("query-echo"|"session-echo"|null),
 *   weigh: ((entry: object) => {weight: number, rules: string[]})|null}|null}
 */
export function createAutoRecallPolicy(options) {
  if (!options || typeof options !== "object") return null;
  const echoMatcher = typeof options.query === "string" ? createQueryEchoMatcher(options.query) : () => false;
  const sessionKey = normalizeMemorySessionKey(options.sessionKey);
  const since = Number.isFinite(options.sessionContextSince) ? options.sessionContextSince : null;
  const weighting = resolveQualityWeightingConfig(options.qualityWeighting);
  const policyNow = Number.isFinite(options.now) ? options.now : null;
  return {
    // 7.21.1 (recall.mergeTurnParts): Teile eines Zugs zusammenlegen.
    mergeTurnParts: options.mergeTurnParts === true,
    exclusionReason(entry) {
      if (!entry || typeof entry !== "object") return null;
      const text = typeof entry.text === "string" && entry.text ? entry.text : String(entry.summary || "");
      if (echoMatcher(text, { chunkPart: isChunkPart(entry) })) return "query-echo";
      if (sessionKey && since !== null && entry.sessionKey === sessionKey) {
        const createdAt = toObservedAtMs(entry.createdAt);
        if (createdAt !== undefined && createdAt >= since) return "session-echo";
      }
      return null;
    },
    weigh: weighting.enabled
      ? (entry) => computeRecallQualityWeight(entry, { floor: weighting.floor, staleAssistant: weighting.staleAssistant, now: policyNow ?? Date.now() })
      : null,
  };
}

/**
 * Wendet die Auto-Recall-Regeln auf eine Trefferliste an: Echos der Anfrage
 * und des laufenden Gesprächs fallen weg, die übrigen bekommen
 * `qualityWeight` und `weightedScore` = (rerankScore ?? score) × Gewicht und
 * werden danach absteigend sortiert (stabil). Ohne Regeln (null) kommt die
 * Liste unverändert zurück.
 *
 * @param {Array<{entry: object, score?: number, rerankScore?: number}>} results
 * @param {ReturnType<typeof createAutoRecallPolicy>} policy
 * @param {{trace?: Object, logger?: Object}} [opts]
 * @returns {Array} neue Liste
 */
export function applyAutoRecallPolicy(results, policy, { trace, logger } = {}) {
  if (!policy || !Array.isArray(results) || results.length === 0) return results;
  const kept = [];
  const removed = { "query-echo": 0, "session-echo": 0 };
  let downranked = 0;
  for (const r of results) {
    const reason = policy.exclusionReason(r?.entry);
    if (reason) {
      removed[reason]++;
      if (trace) {
        addTraceDecision(trace, {
          memoryId: r.entry.id,
          action: "rejection",
          stage: reason,
          reason: reason === "query-echo" ? "repeats the current prompt" : "same session, still in context",
        });
      }
      continue;
    }
    if (!policy.weigh) {
      kept.push(r);
      continue;
    }
    const { weight, rules } = policy.weigh(r.entry);
    const base = Number.isFinite(r.rerankScore) ? r.rerankScore : r.score;
    const weightedScore = Number.isFinite(base) ? base * weight : base;
    if (weight < 1) {
      downranked++;
      if (trace) {
        addTraceDecision(trace, {
          memoryId: r.entry.id,
          action: "downrank",
          stage: "quality-weight",
          reason: `weight ${weight.toFixed(2)} (${rules.join(", ")})`,
          finalScore: weightedScore,
        });
      }
    }
    kept.push({ ...r, qualityWeight: weight, weightedScore });
  }
  const out = policy.weigh
    ? kept
      .map((r, position) => ({ r, position }))
      .sort((a, b) => (normalizedRecallScore(b.r.weightedScore) - normalizedRecallScore(a.r.weightedScore)) || (a.position - b.position))
      .map(({ r }) => r)
    : kept;
  if (removed["query-echo"] + removed["session-echo"] + downranked > 0) {
    logger?.info?.(`recall-pipeline: auto-recall policy removed ${removed["query-echo"]} prompt echo(es) and ${removed["session-echo"]} session echo(es), downranked ${downranked}`);
  }
  return out;
}

/**
 * Keep the best-ranked recall entries, preserving distinct speakers and validity windows.
 * @param {Array<{entry: object, score?: number, source?: string}>} results Ranked recall results.
 * @param {number} maxOut Maximum number of results to retain.
 * @param {number} [jaccardThreshold=0.78] Text similarity threshold.
 * @param {{maxPerGroup?: number, admit?: (result: object, taken: object[]) => boolean}} [opts] Maximum parts from the
 *   same chunk group, and a last check before a result takes a place. A refused one suppresses nothing.
 * @returns {Array<{entry: object, score?: number, source?: string}>} Deduplicated ranked results.
 */
export function dedupResults(results, maxOut, jaccardThreshold = 0.78, { maxPerGroup = DEFAULT_MAX_PER_GROUP, admit = null } = {}) {
  if (maxOut <= 0) return [];
  const wholes = results.map(result => result.entry).filter(entry => !chunkGroupKey(entry));
  const matches = new Map();
  function covers(whole, part) {
    if (!isChunkPart(part) || chunkGroupKey(whole)) return false;
    if (!matches.has(part)) matches.set(part, uniqueCoveringWhole(part, wholes));
    return matches.get(part) === whole;
  }
  const out = [];
  const jeGruppe = new Map();
  const tokenSets = new Map();
  const tokenSetFor = (text) => {
    let set = tokenSets.get(text);
    if (!set) {
      set = tokenize(text);
      tokenSets.set(text, set);
    }
    return set;
  };
  const fastJaccard = (textA, textB) => {
    const setA = tokenSetFor(textA);
    const setB = tokenSetFor(textB);
    if (setA.size === 0 && setB.size === 0) return jaccardSimilarity(textA, textB);
    if (setA.size === 0 || setB.size === 0) return 0;
    let intersection = 0;
    const [small, large] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
    for (const token of small) if (large.has(token)) intersection++;
    return intersection / (setA.size + setB.size - intersection);
  };
  const count = (gruppe, delta) => {
    if (gruppe) jeGruppe.set(gruppe, (jeGruppe.get(gruppe) || 0) + delta);
  };
  for (const r of results) {
    // Ein Teilstueck, dessen ganze Ursprungszeile schon drin ist, bringt
    // nichts Neues: die Ursprungszeile enthaelt es.
    if (out.some((kept) => covers(kept.entry, r.entry))) continue;

    // Die Ursprungszeile ersetzt ihre bereits aufgenommenen Teilstuecke an
    // deren Platz. Bis 7.18.15 warf die Textentdopplung sie heraus, weil ihre
    // Zusammenfassung mit der des ersten Teilstuecks fast wortgleich ist: Ein
    // gespeichertes Rezept kam nur als "... 250 g Mehl" an.
    const parts = out.filter((kept) => covers(r.entry, kept.entry));
    if (parts.length > 0) {
      const position = out.indexOf(parts[0]);
      for (const part of parts) count(chunkQuotaKey(part.entry), -1);
      const rest = out.filter((kept) => !parts.includes(kept));
      rest.splice(Math.min(position, rest.length), 0, r);
      out.splice(0, out.length, ...rest);
      count(chunkQuotaKey(r.entry), 1);
      continue;
    }

    // Der Deckel steht VOR der Textpruefung: eine dritte Passage derselben
    // Nachricht faellt raus, auch wenn sie inhaltlich etwas anderes sagt.
    const gruppe = chunkQuotaKey(r.entry);
    if (gruppe && (jeGruppe.get(gruppe) || 0) >= maxPerGroup) continue;

    let isDup = false;
    const text = r.entry.summary || r.entry.text || "";
    const speakerKey = groupSpeakerKey(r.entry);
    for (const kept of out) {
      const a = r.entry;
      const b = kept.entry;
      if ((a.sourceMessageId || "") !== (b.sourceMessageId || "") || speakerKey !== groupSpeakerKey(b)) continue;
      if (fastJaccard(text, b.summary || b.text || "") < jaccardThreshold || hasDisjointValidityWindows(a, b)) continue;
      if (!sameMessageBoundary(a, a) || !sameMessageBoundary(b, b)) continue;
      if (a.sourceMessageId) {
        // Matching summaries can mask different values in intact original text blocks, including transport edits.
        if (!sameCaptureTurn(a, b) || !sameMessageBoundary(a, b) || a.text !== b.text
          || chunkGroupKey(a) !== chunkGroupKey(b)) continue;
      } else if (isWholeOf(a, b) || isWholeOf(b, a)) {
        // A unique coverage would already have been handled above. Retain the ambiguous piece.
        continue;
      }
      isDup = true;
      break;
    }
    if (!isDup && (!admit || admit(r, out))) {
      out.push(r);
      count(gruppe, 1);
    }
    if (out.length >= maxOut) break;
  }
  return out;
}

function isInTemporalWindow(item, window) {
  return Boolean(item?.entry) && applyTemporalFilter([item], { type: "range", from: window.from, to: window.to }).length > 0;
}

/**
 * 7.20.8: Ob ein Namensraum, der hart gefiltert hat (`temporalFilter.keptUnfiltered === false`),
 * nach der Pipeline noch eine Erinnerung im Fenster hat. Dann fallen in
 * mergeNamespaceRecallResults die Erinnerungen außerhalb des Fensters aus den
 * Namensräumen, die das Sicherheitsnetz ungefiltert ließ.
 *
 * @param {Array<{memories?: Array, temporalFilter?: {from: number, to: number, keptUnfiltered: boolean}}>} namespaceResults
 * @returns {boolean}
 */
export function namespaceTemporalFilterHit(namespaceResults) {
  return Array.isArray(namespaceResults) && namespaceResults.some((result) => (
    result?.temporalFilter?.keptUnfiltered === false
    && Array.isArray(result.memories)
    && result.memories.some((item) => isInTemporalWindow(item, result.temporalFilter))
  ));
}

/**
 * Merges completed same-agent namespace recalls into one globally capped result.
 * 7.20.8: Hat ein Namensraum hart gefiltert (`keptUnfiltered: false`) und
 * liegt nach der Pipeline noch mindestens eine seiner Erinnerungen im
 * Fenster, fallen in den Namensräumen, die das Sicherheitsnetz (7.12.41)
 * ungefiltert ließ (`temporalFilter.keptUnfiltered`), die Erinnerungen
 * außerhalb des Fensters weg — das Netz gilt für die Vereinigung, nicht je
 * Namensraum. Treffer im Fenster in einem ungefilterten Namensraum zählen
 * nicht: Sie kamen erst nach dem Filter dazu (Graph-Ausbreitung).
 *
 * @param {Array<{namespace?: string|null, canonical?: Array, memories?: Array, trace?: Object, temporalFilter?: {kind: string, from: number, to: number, keptUnfiltered: boolean}}>} namespaceResults
 * @param {{maxOut?: number, canonicalMaxItems?: number, canonicalOutsideLimit?: boolean, dedupEnabled?: boolean, dedupJaccard?: number, maxPerGroup?: number, trace?: Object, logger?: Object, temporalInWindow?: boolean, temporalRejected?: Array<{memoryId: string, namespace?: string|null}>}} [options={}]
 *   `temporalInWindow` ersetzt die Entscheidung aus `namespaceResults`
 *   (namespaceTemporalFilterHit), wenn der Aufrufer nur einen Teil der
 *   Namensräume übergibt (main: Vormischung je Embedding-Identität).
 *   `temporalRejected` sind die Treffer, die das Netz schon in einer
 *   Vormischung ohne Trace entfernt hat; sie gehen als Ablehnung (Stufe
 *   `temporal-filter`) in den Trace dieser Mischung.
 * @returns {{queryVector: Array|undefined, canonical: Array, memories: Array, trace: Object|undefined, temporalRejected: Array<{memoryId: string, namespace: string|null}>}}
 *   `temporalRejected`: was das Netz in dieser Mischung entfernt hat, dazu
 *   die übergebenen `options.temporalRejected`.
 */
export function mergeNamespaceRecallResults(namespaceResults, options = {}) {
  const results = Array.isArray(namespaceResults) ? namespaceResults : [];
  const maxOut = normalizeRecallLimit(options.maxOut);
  const canonicalMaxItems = Math.min(maxOut, normalizeRecallLimit(options.canonicalMaxItems, maxOut));
  const dedupEnabled = options.dedupEnabled !== false;
  const dedupJaccard = Number.isFinite(options.dedupJaccard) ? options.dedupJaccard : 0.78;
  const maxPerGroup = Number.isFinite(options.maxPerGroup) && options.maxPerGroup >= 1
    ? Math.floor(options.maxPerGroup)
    : DEFAULT_MAX_PER_GROUP;
  const trace = options.trace === undefined || options.trace === null ? undefined : options.trace;
  const decisionBuffer = trace ? createNamespaceDecisionBuffer(trace) : null;
  const queryVector = cloneNamespaceQueryVector(results);
  if (trace !== undefined && (typeof trace !== "object" || Array.isArray(trace))) {
    throw new TypeError("mergeNamespaceRecallResults trace must be an object");
  }

  if (trace) {
    replayNamespaceTraces(trace, results, decisionBuffer);
  }

  const canonicalCandidates = [];
  const memoryCandidates = [];
  let ordinal = 0;
  // 7.20.8: Sicherheitsnetz über alle Namensräume (siehe JSDoc). Maßgeblich
  // sind die Ergebnisse nach der Pipeline: Ein Namensraum, der gefiltert hat,
  // kann danach leer sein (Mindestscore, ACL) — dann bleibt alles stehen.
  // Nur Namensräume, die tatsächlich gefiltert haben, lösen das Netz aus: Ein
  // ungefilterter Namensraum hatte beim Filter nichts im Fenster; liegt dort
  // jetzt etwas, hat es die Graph-Ausbreitung über die alten Treffer
  // nachgeladen, und es darf diese nicht verdrängen.
  // main: Bei mehreren Embedding-Identitäten mischt runMergedNamespaceRecall
  // je Identität vor; die Entscheidung über alle Namensräume kommt dann als
  // options.temporalInWindow.
  const temporalInWindow = typeof options.temporalInWindow === "boolean"
    ? options.temporalInWindow
    : namespaceTemporalFilterHit(results);
  // main: Ablehnungen aus den Vormischungen je Identität (die ohne Trace
  // laufen) stehen im Trace vor den eigenen, wie bei einer Identität.
  const temporalRejected = [];
  for (const rejected of Array.isArray(options.temporalRejected) ? options.temporalRejected : []) {
    if (!rejected || typeof rejected !== "object" || typeof rejected.memoryId !== "string") continue;
    const namespace = normalizeRecallNamespace(rejected.namespace);
    temporalRejected.push({ memoryId: rejected.memoryId, namespace });
    recordNamespaceTemporalRejection(trace, decisionBuffer, rejected.memoryId, namespace);
  }
  let temporalOutside = 0;
  for (const result of results) {
    const namespace = normalizeRecallNamespace(result?.namespace);
    const sourceKind = normalizeSourceKind(result?.sourceKind, namespace);
    const canonical = Array.isArray(result?.canonical) ? result.canonical : [];
    for (const item of canonical) {
      if (!item || typeof item !== "object") continue;
      canonicalCandidates.push({
        item: cloneCanonicalForNamespace(item, namespace),
        namespace,
        ordinal: ordinal++,
      });
    }
    const memories = Array.isArray(result?.memories) ? result.memories : [];
    const fallbackWindow = temporalInWindow && result?.temporalFilter?.keptUnfiltered === true ? result.temporalFilter : null;
    for (const item of memories) {
      if (!item || typeof item !== "object" || !item.entry || typeof item.entry !== "object") continue;
      if (fallbackWindow && !isInTemporalWindow(item, fallbackWindow)) {
        temporalOutside++;
        temporalRejected.push({ memoryId: String(item.entry.id ?? ""), namespace });
        recordNamespaceTemporalRejection(trace, decisionBuffer, item.entry.id, namespace);
        continue;
      }
      memoryCandidates.push({
        item: cloneMemoryForNamespace(item, namespace),
        namespace,
        sourceKind,
        ordinal: ordinal++,
      });
    }
  }

  if (temporalOutside > 0) {
    options.logger?.info?.(`recall-pipeline: temporal filter across namespaces removed ${temporalOutside} results kept unfiltered by their namespace`);
  }

  canonicalCandidates.sort(compareRecallCandidate);
  const canonical = [];
  const canonicalKeys = new Set();
  for (const candidate of canonicalCandidates) {
    const key = canonicalContentKey(candidate.item);
    if (canonicalKeys.has(key)) {
      recordNamespaceDedup(trace, decisionBuffer, canonicalTraceId(candidate.item), candidate.namespace, "namespace-canonical-dedup", "duplicate canonical content");
      continue;
    }
    canonicalKeys.add(key);
    if (canonical.length >= canonicalMaxItems) {
      recordNamespaceDedup(trace, decisionBuffer, canonicalTraceId(candidate.item), candidate.namespace, "namespace-canonical-cap", "beyond global canonical cap");
      continue;
    }
    canonical.push(candidate.item);
  }

  const originWinners = new Map();
  const originUnique = [];
  for (const candidate of memoryCandidates) {
    const key = canonicalMemoryOriginKey(candidate.item.entry);
    if (!key) {
      originUnique.push(candidate);
      continue;
    }
    const winners = originWinners.get(key);
    if (!winners) {
      originWinners.set(key, [candidate]);
      continue;
    }
    const overlapping = winners.filter(existing => {
      const a = existing.item.entry;
      const b = candidate.item.entry;
      if ((a.sourceMessageId || "") !== (b.sourceMessageId || "") || hasDisjointValidityWindows(a, b)) return false;
      if (a.id === b.id) return true;
      if (!sameMessageBoundary(a, a) || !sameMessageBoundary(b, b)) return false;
      return !a.sourceMessageId || (sameCaptureTurn(a, b) && a.text === b.text);
    });
    if (overlapping.length === 0) {
      winners.push(candidate);
      continue;
    }
    const candidatePriority = sourcePriority(candidate.sourceKind);
    const replacesEveryOverlap = overlapping.every((existing) => {
      const existingPriority = sourcePriority(existing.sourceKind);
      return candidatePriority < existingPriority
        || (candidatePriority === existingPriority && compareRecallCandidate(candidate, existing) < 0);
    });
    if (!replacesEveryOverlap) {
      recordNamespaceDedup(
        trace,
        decisionBuffer,
        candidate.item.entry.id,
        candidate.namespace,
        "namespace-origin-dedup",
        `duplicate canonical origin ${key}`,
      );
      continue;
    }
    const overlappingSet = new Set(overlapping);
    originWinners.set(key, [
      ...winners.filter((existing) => !overlappingSet.has(existing)),
      candidate,
    ]);
    for (const rejected of overlapping) {
      recordNamespaceDedup(
        trace,
        decisionBuffer,
        rejected.item.entry.id,
        rejected.namespace,
        "namespace-origin-dedup",
        `duplicate canonical origin ${key}`,
      );
    }
  }
  originUnique.push(...Array.from(originWinners.values()).flat());
  originUnique.sort(compareRecallCandidate);
  const byId = new Map();
  const uniqueMemories = [];
  for (const candidate of originUnique) {
    const id = candidate.item.entry.id;
    if (typeof id !== "string" || id.length === 0) {
      uniqueMemories.push(candidate);
      continue;
    }
    if (byId.has(id)) {
      recordNamespaceDedup(trace, decisionBuffer, id, candidate.namespace, "namespace-id-dedup", "duplicate memory ID with a lower global score");
      continue;
    }
    byId.set(id, candidate);
    uniqueMemories.push(candidate);
  }

  // canonicalOutsideLimit (7.20.6, nur automatischer Recall): kanonische
  // Treffer kommen zusaetzlich zu maxOut Erinnerungen. Ohne die Option bleibt
  // maxOut die Gesamtzahl, wie es Werkzeuge mit festem limit erwarten.
  const memorySlots = options.canonicalOutsideLimit === true ? maxOut : Math.max(0, maxOut - canonical.length);
  const flat = uniqueMemories.map(({ item }) => item);
  const selected = dedupEnabled
    ? dedupResults(flat, memorySlots, dedupJaccard, { maxPerGroup })
    : flat.slice(0, memorySlots);
  const selectedSet = new Set(selected);
  for (const candidate of uniqueMemories) {
    if (!selectedSet.has(candidate.item)) {
      recordNamespaceDedup(trace, decisionBuffer, candidate.item.entry.id, candidate.namespace, "namespace-result-dedup", "duplicate or beyond global result cap");
    }
  }

  if (trace) {
    replayBufferedNamespaceDecisions(trace, decisionBuffer);
    summarizeTrace(trace);
  }
  return { queryVector, canonical, memories: selected, trace, temporalRejected };
}

function normalizeSourceKind(sourceKind, namespace) {
  if (sourceKind === "private" || sourceKind === "workspace" || sourceKind === "user") return sourceKind;
  if (namespace === "shared-workspace") return "workspace";
  if (namespace === "shared-user") return "user";
  return "private";
}

function sourcePriority(sourceKind) {
  return sourceKind === "private" ? 0 : sourceKind === "workspace" ? 1 : 2;
}

function cloneNamespaceQueryVector(results) {
  for (const result of results) {
    if (Array.isArray(result?.queryVector)) return result.queryVector.slice();
    if (ArrayBuffer.isView(result?.queryVector)) return Array.from(result.queryVector);
  }
  return undefined;
}

export function normalizeRecallLimit(value, fallback = 0) {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizeRecallNamespace(namespace) {
  if (typeof namespace !== "string") return null;
  return /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(namespace) ? namespace : null;
}

/**
 * Reihenfolge, wenn der Reranker ausfaellt: nach Vektorrelevanz, der
 * kombinierte Score (Staerke, Epistemik, Emotion) entscheidet nur bei
 * Gleichstand. Bis 7.20.5 bestimmte der kombinierte Score die Reihenfolge, und
 * dort wiegen `memoryStrength - 1` (bis -0,6 bei verfallenen Erinnerungen) und
 * der Epistemik-Abschlag (-0,15 fuer untrusted) schwerer als die Unterschiede
 * der Kosinus-Aehnlichkeit. `score` traegt danach die Relevanz, weil die
 * Namensraum-Zusammenfuehrung ohne rerankScore nach `score` sortiert; der
 * kombinierte Wert bleibt als `boostedScore` erhalten.
 *
 * @param {Array<{score: number, vectorScore?: number}>} items
 * @returns {Array} Neue Liste, nach Relevanz geordnet.
 */
export function relevanceFallbackOrder(items) {
  // Treffer ohne Vektorrelevanz (reine Graph-Treffer) tragen einen Score auf
  // der kombinierten Skala. Gedeckelt unter die beste Vektorrelevanz landen sie
  // nicht vor den Erinnerungen, von denen sie ausgingen.
  // Lexikalische Arm-Treffer erhalten bei Reranker-Fallback einen begrenzten
  // RRF-Anteil, damit exakte Schlüsselworttreffer nicht blind verdrängt werden.
  const vectorScores = (items || []).map((r) => r?.vectorScore).filter(Number.isFinite);
  const graphCeiling = vectorScores.length ? 0.85 * Math.max(...vectorScores) : Infinity;
  const lexicalRrfBonus = (r) => {
    if (r?.retrievalArm !== "lexical") return 0;
    const rank = Number.isFinite(r?.lexicalRank) ? Math.max(1, r.lexicalRank) : 15;
    return Math.min(0.12, 6 / (60 + rank));
  };
  const relevance = (r) => {
    const base = Number.isFinite(r?.vectorScore)
      ? r.vectorScore
      : (Number.isFinite(r?.score) ? Math.min(r.score, graphCeiling) : r?.score);
    const bonus = lexicalRrfBonus(r);
    return Number.isFinite(base) && bonus > 0 ? Math.min(1, base + bonus) : base;
  };
  return (items || [])
    .map((r, position) => ({ r, position, rel: relevance(r) }))
    .sort((a, b) => ((b.rel ?? -Infinity) - (a.rel ?? -Infinity)) || ((b.r.score ?? 0) - (a.r.score ?? 0)) || (a.position - b.position))
    .map(({ r, rel }) => ({ ...r, boostedScore: r.score, score: Number.isFinite(rel) ? rel : r.score }));
}

export function rerankScoreOf(hit, position, total) {
  const provided = hit?.relevance_score ?? hit?.score;
  return Number.isFinite(provided) ? provided : (total - position) / total;
}

function compareRecallCandidate(left, right) {
  const leftRerank = Number.isFinite(left.item.rerankScore);
  const rightRerank = Number.isFinite(right.item.rerankScore);
  if (leftRerank !== rightRerank) return leftRerank ? -1 : 1;
  // 7.20.10: Auto-Recall-Regeln haben einen Endscore gesetzt (Score nach dem
  // Rerank × Qualitätsgewicht). Nur wenn beide ihn tragen; sonst wie bisher.
  if (Number.isFinite(left.item.weightedScore) && Number.isFinite(right.item.weightedScore)) {
    const difference = right.item.weightedScore - left.item.weightedScore;
    return difference || left.ordinal - right.ordinal;
  }
  if (leftRerank) {
    const difference = right.item.rerankScore - left.item.rerankScore;
    return difference || left.ordinal - right.ordinal;
  }
  const scoreDifference = normalizedRecallScore(right.item.score) - normalizedRecallScore(left.item.score);
  return scoreDifference || left.ordinal - right.ordinal;
}

function normalizedRecallScore(score) {
  return Number.isFinite(score) ? score : Number.NEGATIVE_INFINITY;
}

function cloneMemoryForNamespace(memory, namespace) {
  return {
    ...memory,
    entry: { ...memory.entry },
    namespace,
  };
}

function cloneCanonicalForNamespace(canonical, namespace) {
  return { ...canonical, namespace };
}

function canonicalContentKey(canonical) {
  const heading = normalizeCanonicalText(canonical.heading);
  const text = normalizeCanonicalText(canonical.text);
  return `${heading}\u0000${text}`;
}

function normalizeCanonicalText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
}

function canonicalTraceId(canonical) {
  return `canonical:${textPreview(canonical.heading || canonical.text, 40)}`;
}

function recordNamespaceTemporalRejection(trace, decisionBuffer, memoryId, namespace) {
  if (!trace) return;
  bufferNamespaceDecision(decisionBuffer, "global", namespace, {
    memoryId: String(memoryId ?? ""),
    action: "rejection",
    stage: "temporal-filter",
    reason: "outside temporal range (a filtered namespace has results inside)",
    namespace: namespace ?? undefined,
  });
}

function recordNamespaceDedup(trace, decisionBuffer, memoryId, namespace, stage, reason) {
  if (!trace) return;
  bufferNamespaceDecision(decisionBuffer, "global", namespace, {
    memoryId: String(memoryId ?? ""),
    action: "deduped",
    stage,
    reason,
    namespace: namespace ?? undefined,
  });
}

function replayNamespaceTraces(masterTrace, namespaceResults, decisionBuffer) {
  const traceSources = [];
  for (const result of namespaceResults) {
    const childTrace = result?.trace;
    if (!childTrace || typeof childTrace !== "object" || childTrace === masterTrace) continue;
    traceSources.push({
      childTrace,
      namespace: normalizeRecallNamespace(result?.namespace),
    });
  }

  replayNamespaceTraceEntries(traceSources, "candidates", (candidate, namespace) => {
    addTraceCandidate(masterTrace, {
      id: candidate.id,
      summary: candidate.preview,
      source: candidate.source,
      score: candidate.score,
      vectorScore: candidate.vectorScore,
      importanceBoost: candidate.importanceBoost,
      emotionalBoost: candidate.emotionalBoost,
      strengthBoost: candidate.strengthBoost,
      graphBoost: candidate.graphBoost,
      graphDepth: candidate.graphDepth,
      category: candidate.category,
      status: candidate.status,
      scoreBreakdown: candidate.scoreBreakdown,
      temporal: candidate.temporal,
      namespace: namespace ?? undefined,
    });
  });
  replayNamespaceTraceEntries(traceSources, "decisions", (decision, namespace) => {
    bufferNamespaceDecision(decisionBuffer, "child", namespace, {
      memoryId: decision.memoryId,
      action: decision.action,
      stage: decision.stage,
      reason: decision.reason,
      finalScore: decision.finalScore,
      scoreBreakdown: decision.scoreBreakdown,
      temporal: decision.temporal,
      namespace: namespace ?? undefined,
    });
  });
  replayNamespaceTraceEntries(traceSources, "guards", (guard, namespace) => {
    addTraceGuard(masterTrace, {
      name: guard.name,
      passed: guard.passed,
      reason: guard.reason,
      memoryId: guard.memoryId,
      namespace: namespace ?? undefined,
    });
  });
  replayNamespaceTraceEntries(traceSources, "storeDecisions", (decision, namespace) => {
    addTraceStoreDecision(masterTrace, {
      memoryId: decision.memoryId,
      action: decision.action,
      reason: decision.reason,
      namespace: namespace ?? undefined,
    });
  });
}

function createNamespaceDecisionBuffer(trace) {
  const configuredLimit = trace.config?.maxDecisions;
  return {
    maxEntries: Number.isFinite(configuredLimit)
      ? Math.max(1, Math.floor(configuredLimit))
      : DEFAULT_MERGED_TRACE_DECISIONS,
    buckets: [],
  };
}

function bufferNamespaceDecision(buffer, phase, namespace, decision) {
  if (!buffer) return;
  const normalizedNamespace = normalizeRecallNamespace(namespace);
  let bucket = buffer.buckets.find(
    (candidate) => candidate.phase === phase && candidate.namespace === normalizedNamespace,
  );
  if (!bucket) {
    bucket = { phase, namespace: normalizedNamespace, entries: [] };
    buffer.buckets.push(bucket);
  }
  bucket.entries.push(decision);
  if (bucket.entries.length > buffer.maxEntries) {
    bucket.entries = bucket.entries.slice(-buffer.maxEntries);
  }
}

function replayBufferedNamespaceDecisions(masterTrace, buffer) {
  if (!buffer) return;
  const selected = fairTraceSuffix(buffer.buckets, buffer.maxEntries);
  for (const { entry } of selected) addTraceDecision(masterTrace, entry);
}

function replayNamespaceTraceEntries(traceSources, field, replayEntry) {
  const sources = traceSources.map(({ childTrace, namespace }) => ({
    entries: Array.isArray(childTrace[field]) ? childTrace[field] : [],
    namespace,
  }));
  forEachFairTraceEntry(sources, ({ entry, namespace }) => replayEntry(entry, namespace));
}

function fairTraceSuffix(sources, maxEntries) {
  const suffix = [];
  forEachFairTraceEntry(sources, (item) => {
    suffix.push(item);
    if (suffix.length > maxEntries) suffix.shift();
  });
  return suffix;
}

function forEachFairTraceEntry(sources, visit) {
  const maxLength = sources.reduce(
    (largest, source) => Math.max(largest, source.entries.length),
    0,
  );

  // Align each child at its newest edge. The trace helpers retain a capped
  // suffix, so saturated children receive slots round-robin without losing
  // the newest per-namespace entries or changing their internal order.
  for (let distanceFromEnd = maxLength; distanceFromEnd > 0; distanceFromEnd--) {
    for (const source of sources) {
      const index = source.entries.length - distanceFromEnd;
      if (index >= 0) visit({ entry: source.entries[index], namespace: source.namespace });
    }
  }
}

// ─── Canonical-First (KNOWLEDGE.md) ────────────────────────────────────────

const KNOWLEDGE_CACHE_FILE = "knowledge-cache.json";
const knowledgeCacheMemo = new Map(); // cachePath -> { ino, mtimeMs, size, data }

/**
 * Splittet KNOWLEDGE.md-Content in Sections per H1/H2/H3-Header.
 * Frontmatter wird gestrippt. Sections <30 Zeichen werden ignoriert.
 */
export function parseKnowledgeMd(content) {
  const lines = splitFrontmatter(content).body.split(/\r?\n/);
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = line.match(/^(#{1,3})\s+(.+)$/);
    if (m) {
      if (current && current.text.trim().length > 30) sections.push(current);
      current = { heading: m[2].trim(), text: line + "\n" };
    } else if (current) {
      current.text += line + "\n";
    }
  }
  if (current && current.text.trim().length > 30) sections.push(current);
  return sections;
}

function readKnowledgeCache(workspaceDir, logger) {
  try {
    const p = join(workspaceDir, ".adaptive-learning", KNOWLEDGE_CACHE_FILE);
    if (!existsSync(p)) {
      knowledgeCacheMemo.delete(p);
      return null;
    }
    const st = statSync(p);
    const memo = knowledgeCacheMemo.get(p);
    if (memo && memo.ino === st.ino && memo.mtimeMs === st.mtimeMs && memo.size === st.size) {
      return memo.data;
    }
    const data = JSON.parse(readFileSync(p, "utf8"));
    knowledgeCacheMemo.set(p, { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, data });
    if (knowledgeCacheMemo.size > 32) {
      const oldest = knowledgeCacheMemo.keys().next().value;
      knowledgeCacheMemo.delete(oldest);
    }
    return data;
  } catch (err) { safeWarn(logger, "readKnowledgeCache", err); }
  return null;
}

function writeKnowledgeCache(workspaceDir, cache, logger) {
  try {
    const dir = join(workspaceDir, ".adaptive-learning");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const p = join(dir, KNOWLEDGE_CACHE_FILE);
    writeFileAtomicSync(p, JSON.stringify(cache), { fsync: false }); // rebuildable cache
    try {
      const st = statSync(p);
      knowledgeCacheMemo.set(p, { ino: st.ino, mtimeMs: st.mtimeMs, size: st.size, data: cache });
    } catch { knowledgeCacheMemo.delete(p); }
  } catch (err) { safeWarn(logger, "writeKnowledgeCache", err); }
}

/**
 * Lädt KNOWLEDGE.md, parst Sections, embedded sie. Mtime-basierter Cache —
 * nur neu embedden wenn KNOWLEDGE.md sich geändert hat.
 * @param {string} workspaceDir Workspace root containing memory/KNOWLEDGE.md.
 * @param {Object} embeddings Embedding provider.
 * @param {Object} [logger] Bounded diagnostic logger.
 * @param {Object} [embeddingContext] Immutable request context for cache scoping.
 * @param {{persist?: boolean}} [options] `persist: false` embeds a stale or
 *   missing cache in memory only and never writes `.adaptive-learning`.
 * @returns {Promise<Array>} Embedded canonical chunks.
 */
export async function getKnowledgeChunks(workspaceDir, embeddings, logger, embeddingContext, { persist = true } = {}) {
  if (!workspaceDir) return [];
  const knowledgePath = join(workspaceDir, "memory", "KNOWLEDGE.md");
  if (!existsSync(knowledgePath)) return [];
  const stat = statSync(knowledgePath);
  const mtime = stat.mtimeMs;

  const cache = readKnowledgeCache(workspaceDir, logger);
  if (cache && cache.identityId === (embeddings.identity ? identityId(embeddings.identity) : "legacy") && cache.mtime === mtime && Array.isArray(cache.chunks) && cache.chunks.length > 0) {
    return cache.chunks;
  }

  const content = readFileSync(knowledgePath, "utf8");
  const sections = parseKnowledgeMd(content);
  if (sections.length === 0) return [];

  const chunks = [];
  let sectionFailed = false;
  if (typeof embeddings.embedBatch === "function" && sections.length > 1) {
    try {
      const texts = sections.map((sec) => sec.text.slice(0, 4000));
      const vectors = await embeddings.embedBatch(texts, 3, embeddingContext);
      if (Array.isArray(vectors) && vectors.length === sections.length && vectors.every((v) => v && v.length > 0)) {
        for (let i = 0; i < sections.length; i++) {
          chunks.push({ heading: sections[i].heading, text: sections[i].text, vector: vectors[i] });
        }
      }
    } catch {
      chunks.length = 0;
    }
  }
  if (chunks.length === 0) {
    for (const sec of sections) {
      if (embeddingContext?.signal?.aborted) return [];
      try {
        const vec = await embeddings.embed(sec.text.slice(0, 4000), embeddingContext);
        chunks.push({ heading: sec.heading, text: sec.text, vector: vec });
      } catch (e) {
        sectionFailed = true;
        logger?.warn?.(`recall-pipeline: knowledge embed failed for heading=${shortHash(sec.heading)}: ${describeError(e)}`);
      }
    }
  }
  // 7.18.28: Ein unvollständiger Satz wird nicht gecacht, sonst fehlt der
  // fehlgeschlagene Abschnitt bis zur nächsten Dateiänderung.
  if (persist && !sectionFailed) writeKnowledgeCache(workspaceDir, { mtime, chunks, identityId: embeddings.identity ? identityId(embeddings.identity) : "legacy" }, logger);
  return chunks;
}

/**
 * Mtime von KNOWLEDGE.md in Epoch-Millisekunden.
 *
 * Canonical-Sections sind keine DB-Zeilen und haben kein eigenes `createdAt`.
 * Als Alter dient deshalb der Änderungszeitpunkt der Datei. Bewusst ein eigener
 * `statSync` statt eines Felds im Chunk-Cache: der Cache persistiert Chunks, ein
 * zusätzliches Feld dort erzwänge eine Formatmigration für bestehende Caches.
 *
 * @param {string} workspaceDir Workspace root containing memory/KNOWLEDGE.md.
 * @returns {number} Epoch ms, oder 0 wenn die Datei fehlt/nicht lesbar ist.
 */
export function knowledgeMtimeMs(workspaceDir) {
  if (!workspaceDir) return 0;
  try {
    const knowledgePath = join(workspaceDir, "memory", "KNOWLEDGE.md");
    if (!existsSync(knowledgePath)) return 0;
    return statSync(knowledgePath).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Cosine-Match einer Query gegen alle KNOWLEDGE.md-Sections. Top-N mit
 * Score ≥ minScore.
 * @param {string} workspaceDir Workspace root containing canonical knowledge.
 * @param {Array<number>} queryVector Query embedding.
 * @param {Object} embeddings Embedding provider.
 * @param {number} minScore Minimum cosine score.
 * @param {number} topN Maximum canonical results.
 * @param {Object} [logger] Bounded diagnostic logger.
 * @param {Object} [embeddingContext] Immutable request context for cache scoping.
 * @param {{persist?: boolean, queryText?: string}} [options] Cache mode and optional original question for local passage selection.
 * @returns {Promise<Array>} Ranked canonical matches.
 */
export async function searchCanonical(
  workspaceDir,
  queryVector,
  embeddings,
  minScore,
  topN,
  logger,
  embeddingContext,
  options = {},
) {
  if (minScore > 1 || topN <= 0) return [];
  const chunks = await getKnowledgeChunks(workspaceDir, embeddings, logger, embeddingContext, options);
  if (chunks.length === 0) return [];
  const mtimeMs = knowledgeMtimeMs(workspaceDir);
  const scored = chunks.map(c => ({
    heading: c.heading,
    text: c.text,
    score: cosineSimilarityVec(queryVector, c.vector),
    mtimeMs,
  }));
  scored.sort((a, b) => b.score - a.score);
  return pickKnowledgePassages(scored, options.queryText, minScore, topN, async (literal) => {
    if (embeddingContext?.signal?.aborted) return null;
    try {
      const vector = await embeddings.embed(literal, embeddingContext);
      if (embeddingContext?.signal?.aborted || !vector?.length || vector.length !== queryVector?.length ||
          typeof vector.every !== "function" || !vector.every(Number.isFinite) ||
          vector.every(component => component === 0)) return null;
      return cosineSimilarityVec(queryVector, vector);
    } catch (error) {
      safeWarn(logger, "searchCanonical.verifyPassage", error);
      return null;
    }
  });
}

// ─── Komplette Pipeline ────────────────────────────────────────────────────

const RERANK_EXCERPT_MAX_CHARS = 1400;

/**
 * Prepare a memory's selected text for reranking without changing the recall entry.
 * @param {object} entry Projected recall entry with group attribution.
 * @param {string} text Full text or summary selected by the caller.
 * @param {"strip"|"keep"} [groupHeader] How to handle a metadata-derived group header.
 * @param {number} [maxWords] Generate a summary within this limit for full-text fallback.
 * @param {string} [query] Recall query; a long body is cut to the sentences that match it.
 * @param {number} [excerptMaxChars] Upper bound of the query-matched excerpt (default 1400); the pipeline passes the provider's effective document limit when that is smaller.
 * @returns {string} Text for the reranker.
 */
export function rerankerDocumentText(entry, text, groupHeader = "strip", maxWords, query = "", excerptMaxChars = RERANK_EXCERPT_MAX_CHARS) {
  const body = groupHeader === "keep" || entry.origin !== "group"
    ? text : groupSpeakerBody({ ...entry, text }, { allowEmbeddingModeFallback: false });
  if (body !== text && !body.trim()) return text;
  if (typeof query === "string" && query.trim() && body.length > 400) {
    const maxChars = Number.isFinite(excerptMaxChars) && excerptMaxChars > 0
      ? Math.min(RERANK_EXCERPT_MAX_CHARS, Math.floor(excerptMaxChars))
      : RERANK_EXCERPT_MAX_CHARS;
    const excerpt = selectQueryMatchedExcerpt({ ...entry, text: body }, query, maxChars);
    if (excerpt && excerpt.trim()) return excerpt;
  }
  return maxWords === undefined ? body : generateSummary(body, maxWords);
}

/**
 * Effective per-document character limit of a reranker for one query (the
 * provider's own `docCharLimit`); 0 when it has none or reports garbage.
 * @param {object} reranker
 * @param {string} query
 * @param {object} [logger]
 * @returns {number}
 */
function rerankerDocCharLimit(reranker, query, logger) {
  if (typeof reranker?.docCharLimit !== "function") return 0;
  try {
    const limit = reranker.docCharLimit(query);
    return Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
  } catch (err) {
    safeDebug(logger, "recall-pipeline.rerankerDocCharLimit", err);
    return 0;
  }
}

/**
 * Vollständige Recall-Pipeline. Ein einziger Funktionsaufruf für Plugin
 * Auto-Recall, manuelles memory_recall, und Doctor-Eval-Pipeline-Mode.
 *
 * @param {Object} opts
 * @param {string} opts.query — User-Query
 * @param {Object} opts.dbTable — LanceDB-Tabelle (.vectorSearch().limit().toArray() API)
 * @param {Object} opts.embeddings — { dim, embed(text) → Promise<vector> }
 * @param {string} opts.workspaceDir — für KNOWLEDGE.md-Lookup
 * @param {number} opts.topN — wie viele final injiziert werden (default 5)
 * @param {number} opts.recallMinScore — Schwelle für vector results (default 0.15)
 * @param {number} opts.importanceBoost — historisch; seit 19.09.2026 ohne Wirkung im Ranking (Default 0). Bedeutung wirkt stattdessen über die Kodierungs-Halbwertszeit auf `memoryStrength`.
 * @param {boolean} opts.dedupEnabled — Inter-Result-Dedup (default true)
 * @param {number} opts.dedupJaccard — Dedup-Schwelle (default 0.78)
 * @param {boolean} opts.canonicalEnabled — KNOWLEDGE.md-Lookup (default true)
 * @param {number} opts.canonicalMinScore — Schwelle für canonical (default 0.30)
 * @param {number} opts.canonicalMaxItems — max canonical items (default 2)
 * @param {Object} opts.reranker — optional Reranker mit .rerank(query, docs, topN)
 * @param {"strip"|"keep"} [opts.rerankerGroupHeader] — Gruppen-Kopf im Reranker-Dokument (Vorgabe "strip")
 * @param {number} opts.rerankCandidates — maximale Reranker-Eingabe (default 20; mindestens topN; 0/ungueltig ohne Kappung)
 * @param {number} opts.candidateTopK — initial ANN candidate limit, bounded to the request hard limit (default 40)
 * @param {number} opts.rerankerTimeoutMs — Timeout für Reranker-Aufruf (default 5000)
 * @param {boolean} opts.rerankerFallbackOnError — bei Reranker-Fehler/Timeout auf unrerankte Top-N fallbacken (default true)
 * @param {number} opts.summaryMaxWords — für generateSummary fallback (default 150)
 * @param {Object} opts.logger — { warn(msg), info(msg) }
 * @param {Object} opts.emotionalState — optional EmotionalState-Instanz für stimmungsabhängigen Recall
 * @param {string} opts.workspaceKey — Workspace-Key für Retrieval-Ledger
 * @param {string} opts.agentId — Agent-ID für Retrieval-Ledger
 * @param {string|null} opts.userPrincipal — canonical authenticated user principal for ACL.
 * @param {Function} opts.retrievalLogger — Callback(entry) für Retrieval-Ledger-Einträge
 * @returns {{queryVector: number[], canonical: Array, memories: Array}}
 */
// ─── Graph-Result Hydration ────────────────────────────────────────────────

/**
 * Lädt graph-only Treffer aus LanceDB nach und filtert inactive/superseded.
 * Verwirft Treffer ohne text/summary.
 *
 * Neu (K1-01): Graph-only Kandidaten werden nach dem Hydrate gegen den
 * Query-Vektor revalidiert. Bei zu schwacher Relevanz werden sie verworfen.
 * Der Threshold ist über graphConfig.graphHydrationRelevanceThreshold konfigurierbar.
 *
 * @param {Object} dbTable LanceDB table adapter.
 * @param {Array} results Recall candidates to hydrate.
 * @param {Object} logger Logger used for bounded diagnostics.
 * @param {{queryVector?: Array, embeddings?: Object, graphConfig?: Object, decisionTrace?: Object, strictReadErrors?: boolean, aclCtx?: Object|null, embeddingContext?: Object, now?: number, validAt?: number|bigint|null}} [opts]
 * @param {number} [opts.now=Date.now()] System-time instant used for lifecycle expiry checks.
 * @param {number|bigint|null} [opts.validAt=null] Optional valid-time instant used for historical filtering.
 * @returns {Promise<Array>} Hydrated active recall candidates.
 */
export async function hydrateGraphResults(dbTable, results, logger, opts = {}) {
  const {
    queryVector,
    embeddings,
    graphConfig = {},
    decisionTrace,
    strictReadErrors = false,
    aclCtx = null,
    embeddingContext,
    now = Date.now(),
    // Phase 2 — Bi-Temporal Memory. Default null: absent validAt means zero
    // temporal filtering (see plan §5b/§5's site-4/5 threading).
    validAt = null,
    prefetchedRowsById = null,
  } = opts;
  const requestAclCtx = freezeRecallAclContext(aclCtx);
  const relevanceThreshold = graphConfig.graphHydrationRelevanceThreshold ?? 0.25;
  const shouldRevalidate = queryVector && queryVector.length > 0 && embeddings;

  const graphOnly = results.filter(r => r.source === "graph" && (!r.entry?.text && !r.entry?.summary));
  if (graphOnly.length === 0) {
    const active = filterRecallCandidatesByLifecycle(results, now, decisionTrace, validAt);
    return filterRecallCandidatesByAcl(active, requestAclCtx, decisionTrace, logger, "graph-hydration-acl");
  }

  const ids = graphOnly.map(r => r.entry?.id).filter(Boolean);
  const hydratedMap = new Map();
  const missingIds = [];
  for (const id of ids) {
    if (prefetchedRowsById instanceof Map && prefetchedRowsById.has(id)) {
      hydratedMap.set(id, prefetchedRowsById.get(id));
    } else {
      missingIds.push(id);
    }
  }
  if (missingIds.length > 0) {
    const fetched = await getByIds(dbTable, missingIds, { strictReadErrors, logger, isUsable: (row) => isUsableRow(row, requestAclCtx, now, validAt) });
    for (const [id, row] of fetched) hydratedMap.set(id, row);
  }

  let hydrationMisses = 0;
  let belowThreshold = 0;
  const out = [];
  for (const r of results) {
    const isGraphOnly = r.source === "graph" && (!r.entry?.text && !r.entry?.summary);
    if (isGraphOnly) {
      const row = hydratedMap.get(r.entry?.id);
      if (!row) {
        hydrationMisses++;
        if (decisionTrace) {
          addTraceDecision(decisionTrace, {
            memoryId: r.entry?.id,
            action: "rejection",
            stage: "graph-hydration",
            reason: "hydration miss",
          });
        }
        continue;
      }
      const entry = projectRecallEntry(row);
      if (!isRecallEntryLive(entry, now, validAt)) {
        if (decisionTrace) {
          addTraceDecision(decisionTrace, {
            memoryId: row.id,
            action: "rejection",
            stage: "graph-hydration",
            reason: "inactive or non-live expiry",
          });
        }
        continue;
      }

      if (filterRecallCandidatesByAcl(
        [{ ...r, entry }],
        requestAclCtx,
        decisionTrace,
        logger,
        "graph-hydration-acl",
      ).length === 0) {
        continue;
      }

      if (shouldRevalidate) {
        try {
          const relevance = await computeQueryRelevance(
            row,
            queryVector,
            embeddings,
            embeddingContext,
          );
          if (relevance < relevanceThreshold) {
            belowThreshold++;
            if (decisionTrace) {
              addTraceDecision(decisionTrace, {
                memoryId: row.id,
                action: "rejection",
                stage: "graph-hydration",
                reason: `relevance ${relevance.toFixed(3)} below threshold ${relevanceThreshold}`,
              });
            }
            continue;
          }
        } catch (e) {
          logger?.warn?.(`recall-pipeline: graph hydration relevance check failed for ${row.id}: ${describeError(e)}`);
          if (decisionTrace) addTraceDecision(decisionTrace, {
            memoryId: row.id, action: "rejection", stage: "graph-hydration", reason: "relevance check failed",
          });
          continue;
        }
      }

      out.push({
        ...r,
        entry,
      });
    } else {
      if (isRecallEntryLive(r.entry, now, validAt)) {
        const allowed = filterRecallCandidatesByAcl(
          [r],
          requestAclCtx,
          decisionTrace,
          logger,
          "graph-hydration-acl",
        );
        if (allowed.length > 0) out.push(r);
      }
    }
  }

  if (belowThreshold > 0) {
    logger?.info?.(`recall-pipeline: graph hydration dropped ${belowThreshold} of ${graphOnly.length} below relevance ${relevanceThreshold}`);
  }
  if (hydrationMisses > 0) {
    trySafeWarn(
      logger,
      "recall-pipeline.graph-hydration",
      `missed ${hydrationMisses} of ${graphOnly.length} IDs`,
      { hydrationMisses, requestedIds: graphOnly.length },
    );
  }
  return out;
}

/**
 * Berechnet die Cosine-Ähnlichkeit zwischen einem hydrated Row und dem Query-Vektor.
 * Verwendet row.vector wenn vorhanden, sonst embeddet text/summary.
 */
async function computeQueryRelevance(row, queryVector, embeddings, embeddingContext) {
  let candidateVector = row.vector;
  if (!candidateVector || candidateVector.length !== queryVector.length) {
    const text = row.text || row.summary || "";
    try {
      candidateVector = await withTimeout(
        typeof embeddings.embed === "function"
          ? embeddings.embed(text, embeddingContext)
          : embeddings.embedQuery(text, embeddingContext),
        QUERY_RELEVANCE_TIMEOUT_MS,
        "recall-pipeline.computeQueryRelevance",
      );
    } catch (e) {
      if (e?.code === "ETIMEOUT") {
        return 0;
      }
      throw e;
    }
  }
  return cosineSimilarityVec(queryVector, candidateVector);
}

/** Whether a stored row passes the lifecycle, the ACL and the origin rules of this recall. */
function isUsableRow(row, aclCtx, now, validAt) {
  const entry = projectRecallEntry(row);
  return isRecallEntryLive(entry, now, validAt) && checkAccess(aclCtx, entry).allowed && !aclCtx?.originGate?.withholds(entry);
}

/**
 * All rows of `count` ids. More rows than ids mean that an id occurs more than
 * once. Only then a second read without a limit fetches what the first cut off.
 * @param {object} table LanceDB table
 * @param {string} where Predicate that matches exactly these ids
 * @param {number} count Number of ids
 * @returns {Promise<Array<object>>}
 */
export async function readRowsOfIds(table, where, count) {
  const rows = await table.query().where(where).limit(count + 1).toArray();
  return rows.length > count ? table.query().where(where).toArray() : rows;
}

/**
 * Collect rows by id. An id can occur more than once in a table: a usable row
 * then counts before an unusable one, and the newer version among equals.
 * @param {Map<string, object>} map
 * @param {object} row
 * @param {(row: object) => boolean} [isUsable]
 */
export function keepRowOfId(map, row, isUsable = (candidate) => isCurrentMemoryRow(candidate)) {
  keepNewestRow(map, row, isUsable);
}

/**
 * Robuster Batch-Lookup mehrerer IDs aus LanceDB.
 * Verwendet begrenzte IN-Chunks; Einzel-Lookups sind nur ein
 * Kompatibilitäts-Fallback für nicht unterstützte IN-Syntax/Legacy-IDs.
 * An id can occur more than once in a table; of its rows the newest usable one counts.
 */
async function getByIds(dbTable, ids, { strictReadErrors = false, logger, isUsable = () => true } = {}) {
  const cleanIds = [...new Set(ids)]
    .map(String)
    .filter(id => /^[a-zA-Z0-9-]+$/.test(id));
  if (cleanIds.length === 0) return new Map();

  const map = new Map();
  const keep = (row) => keepRowOfId(map, row, isUsable);
  const readDeadline = Date.now() + LANCEDB_READ_TIMEOUT_MS;
  const uuidIds = [];
  const legacyFallbackIds = [];
  for (const id of cleanIds) {
    if (safeUuidList([id], 1)) uuidIds.push(id);
    else legacyFallbackIds.push(id);
  }
  const fallbackChunks = [];
  let inReadTimedOut = false;

  for (let index = 0; index < uuidIds.length; index += GET_BY_IDS_IN_CHUNK_SIZE) {
    const chunk = uuidIds.slice(index, index + GET_BY_IDS_IN_CHUNK_SIZE);
    const requestedIds = new Set(chunk);
    const inClause = safeUuidList(chunk, GET_BY_IDS_IN_CHUNK_SIZE);
    const remainingMs = readDeadline - Date.now();
    if (remainingMs <= 0) {
      const timeout = new TimeoutError(
        "recall-pipeline.getByIds.in",
        LANCEDB_READ_TIMEOUT_MS,
        Promise.resolve(),
      );
      if (strictReadErrors) throw timeout;
      trySafeWarn(logger, "recall-pipeline.getByIds.in", timeout, { chunkSize: chunk.length });
      inReadTimedOut = true;
      break;
    }
    try {
      const rows = await withTimeout(
        readRowsOfIds(dbTable, `id IN (${inClause})`, chunk.length),
        remainingMs,
        "recall-pipeline.getByIds.in",
      );
      for (const row of rows) {
        if (row.id && requestedIds.has(row.id)) keep(row);
      }
    } catch (e) {
      if (e?.code === "ETIMEOUT") {
        if (strictReadErrors) throw e;
        trySafeWarn(logger, "recall-pipeline.getByIds.in", e, { chunkSize: chunk.length });
        inReadTimedOut = true;
        break;
      }
      if (isUnsupportedInQueryError(e)) {
        safeDebug(logger, "recall-pipeline.getByIds.in-unsupported", e, { chunkSize: chunk.length });
        fallbackChunks.push(chunk);
        continue;
      }
      if (strictReadErrors) throw e;
      trySafeWarn(logger, "recall-pipeline.getByIds.in", e, { chunkSize: chunk.length });
    }
  }

  if (inReadTimedOut) return map;

  if (legacyFallbackIds.length > 0) {
    safeDebug(
      logger,
      "recall-pipeline.getByIds.legacy-id-fallback",
      "IN lookup unavailable for non-UUID memory IDs",
      { lookupCount: legacyFallbackIds.length },
    );
    for (let index = 0; index < legacyFallbackIds.length; index += GET_BY_IDS_IN_CHUNK_SIZE) {
      fallbackChunks.push(legacyFallbackIds.slice(index, index + GET_BY_IDS_IN_CHUNK_SIZE));
    }
  }

  const fallbackIds = fallbackChunks.flat();
  if (fallbackIds.length > 0) {
    await readIdsIndividually(dbTable, fallbackIds, keep, {
      strictReadErrors,
      logger,
      deadline: readDeadline,
    });
  }
  return map;
}

function isUnsupportedInQueryError(error) {
  return error?.code === "ERR_UNSUPPORTED_IN_QUERY";
}

async function readIdsIndividually(dbTable, ids, keep, { strictReadErrors, logger, deadline }) {
  const failures = [];
  for (let index = 0; index < ids.length; index += GET_BY_IDS_FALLBACK_BATCH_SIZE) {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      failures.push(new TimeoutError(
        "recall-pipeline.getByIds.fallback",
        LANCEDB_READ_TIMEOUT_MS,
        Promise.resolve(),
      ));
      break;
    }
    const batch = ids.slice(index, index + GET_BY_IDS_FALLBACK_BATCH_SIZE);
    const settled = await Promise.allSettled(batch.map(async (id) => {
      const rows = await withTimeout(
        readRowsOfIds(dbTable, `id = ${sqlString(id)}`, 1),
        remainingMs,
        "recall-pipeline.getByIds.fallback",
      );
      for (const row of rows) if (row?.id === id) keep(row);
    }));
    const batchFailures = settled
      .filter((result) => result.status === "rejected")
      .map((result) => result.reason);
    failures.push(...batchFailures);
    if (batchFailures.some((error) => error?.code === "ETIMEOUT")) {
      break;
    }
  }
  if (failures.length === 0) return;
  if (strictReadErrors) throw combineStrictReadFailures(failures);
  trySafeWarn(logger, "recall-pipeline.getByIds.fallback", failures[0], {
    failedLookups: failures.length,
    requestedLookups: ids.length,
  });
}

function combineStrictReadFailures(failures) {
  // Fix round 2: a raceAbort rejection (its own fresh error per call — see
  // lib/abort.js) carries `.settlement` exactly like an ETIMEOUT error and
  // must combine the same way when several concurrent strict reads share one
  // caller signal.
  const timeoutFailures = failures.filter((error) => (
    (error?.code === "ETIMEOUT" || isAbortError(error))
    && error.settlement
    && typeof error.settlement.then === "function"
  ));
  if (timeoutFailures.length === 0) return failures[0];
  const primary = timeoutFailures[0];
  const settlements = [...new Set(timeoutFailures.map((error) => error.settlement))];
  if (settlements.length > 1) {
    primary.settlement = settleAllStrictReads(settlements);
  }
  return primary;
}

async function settleAllStrictReads(settlements) {
  const outcomes = await Promise.allSettled(settlements);
  const failed = outcomes.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  return outcomes.map((result) => result.value);
}

function selectReachableGraphEdges(graphEdges, seedIds, graphConfig) {
  const configuredDepth = Number.isFinite(graphConfig?.maxDepth)
    ? Math.max(0, Math.floor(graphConfig.maxDepth))
    : 2;
  const maxDepth = Math.min(configuredDepth, GRAPH_ACL_MAX_ENDPOINT_IDS);
  const reachableIds = new Set(seedIds.slice(0, GRAPH_ACL_MAX_ENDPOINT_IDS));
  // Build seed-first adjacency across all edges instead of slicing the oldest 400 edges first.
  const adjacency = new Map();
  for (const edge of graphEdges) {
    if (!edge?.source || !edge?.target) continue;
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, []);
    adjacency.get(edge.source).push(edge);
    if (!edge.directed) {
      if (!adjacency.has(edge.target)) adjacency.set(edge.target, []);
      adjacency.get(edge.target).push(edge);
    }
  }
  let frontier = [...reachableIds];
  let endpointCapReached = seedIds.length > GRAPH_ACL_MAX_ENDPOINT_IDS;
  const candidateEdges = [];
  const seenEdges = new Set();

  for (let depth = 0; depth < maxDepth && frontier.length > 0; depth++) {
    const nextFrontier = [];
    for (const currentId of frontier) {
      for (const edge of adjacency.get(currentId) || []) {
        const nextId = edge.source === currentId ? edge.target : edge.source;
        if (!reachableIds.has(nextId)) {
          if (reachableIds.size >= GRAPH_ACL_MAX_ENDPOINT_IDS) {
            endpointCapReached = true;
            continue;
          }
          reachableIds.add(nextId);
          nextFrontier.push(nextId);
        }
        if (!seenEdges.has(edge)) {
          seenEdges.add(edge);
          candidateEdges.push(edge);
        }
      }
    }
    frontier = nextFrontier;
  }

  const reachableEdges = candidateEdges.filter((edge) => (
    edge?.source
    && edge?.target
    && reachableIds.has(edge.source)
    && reachableIds.has(edge.target)
  ));
  reachableEdges.sort((a, b) => (Number(b?.strength) || 0) - (Number(a?.strength) || 0));
  const inspectionCapReached = reachableEdges.length > GRAPH_ACL_MAX_INSPECTED_EDGES;
  const edges = reachableEdges.slice(0, GRAPH_ACL_MAX_INSPECTED_EDGES);
  return {
    edges,
    endpointIds: [...reachableIds],
    capReached: inspectionCapReached || endpointCapReached,
    capReason: `selected ${edges.length}/${reachableEdges.length} reachable edges (from ${graphEdges.length} total) and ${reachableIds.size}/${GRAPH_ACL_MAX_ENDPOINT_IDS} endpoint IDs`,
  };
}

function traceGraphEndpointCap(decisionTrace, selected) {
  if (!decisionTrace || !selected.capReached) return;
  addTraceGuard(decisionTrace, {
    name: "graph_acl_endpoint_cap",
    passed: false,
    reason: selected.capReason,
  });
}

async function authorizeGraphEdges({
  dbTable,
  graphEdges,
  seedResults,
  graphConfig,
  aclCtx,
  decisionTrace,
  logger,
  strictReadErrors,
  now,
  // Phase 2 — Bi-Temporal Memory. Default null: absent validAt means zero
  // temporal filtering (see plan §5b/§5's site-4 threading).
  validAt = null,
  neoStore = null,
}) {
  const seedCount = Number.isFinite(graphConfig?.seedCount)
    ? Math.max(0, Math.floor(graphConfig.seedCount))
    : 5;
  const seedIds = seedResults
    .slice(0, seedCount)
    .map((result) => result.entry?.id)
    .filter(Boolean);
  const selected = selectReachableGraphEdges(graphEdges, seedIds, graphConfig);
  if (selected.edges.length === 0) {
    traceGraphEndpointCap(decisionTrace, selected);
    return { edges: selected.edges, rowsById: new Map() };
  }

  const episodeIds = [];
  const memoryIds = [];
  for (const endpointId of selected.endpointIds) {
    if (String(endpointId).startsWith("episode-")) episodeIds.push(endpointId);
    else memoryIds.push(endpointId);
  }
  const rowsById = memoryIds.length > 0
    ? await getByIds(dbTable, memoryIds, { strictReadErrors, logger, isUsable: (row) => isUsableRow(row, aclCtx, now, validAt) })
    : new Map();
  const allowedIds = new Set();

  if (episodeIds.length > 0 && neoStore && typeof neoStore.readEpisodes === "function") {
    try {
      const episodes = neoStore.readEpisodes(100, aclCtx) || [];
      const epById = new Map();
      for (const ep of episodes) {
        if (ep?.id) {
          epById.set(String(ep.id), ep);
          epById.set(`episode-${ep.id}`, ep);
        }
      }
      for (const epEndpointId of episodeIds) {
        const ep = epById.get(epEndpointId);
        if (ep && isDerivedRecordAccessible(ep, aclCtx)) {
          allowedIds.add(epEndpointId);
        } else if (decisionTrace) {
          addTraceDecision(decisionTrace, {
            memoryId: epEndpointId,
            action: "rejection",
            stage: "graph-endpoint-acl",
            reason: ep ? "episode acl denied" : "missing episode anchor",
          });
        }
      }
    } catch (err) {
      safeDebug(logger, "recall-pipeline.graph-episode-acl", err);
    }
  }

  for (const endpointId of memoryIds) {
    const row = rowsById.get(endpointId);
    if (!row) {
      logger?.info?.(`recall-pipeline: graph endpoint ${endpointId} denied: missing row`);
      if (decisionTrace) {
        addTraceDecision(decisionTrace, {
          memoryId: endpointId,
          action: "rejection",
          stage: "graph-endpoint-acl",
          reason: "missing endpoint row",
        });
      }
      continue;
    }
    const entry = projectRecallEntry(row);
    if (!isRecallEntryLive(entry, now, validAt)) {
      const reason = entry.status != null && entry.status !== "" && entry.status !== "active"
        ? `inactive status: ${entry.status}`
        : "non-live expiry";
      if (decisionTrace) {
        addTraceDecision(decisionTrace, {
          memoryId: endpointId,
          action: "rejection",
          stage: "graph-endpoint-acl",
          reason,
        });
      }
      continue;
    }
    const allowed = filterRecallCandidatesByAcl(
      [{ entry }],
      aclCtx,
      decisionTrace,
      logger,
      "graph-endpoint-acl",
    );
    if (allowed.length > 0) allowedIds.add(endpointId);
  }

  const authorizedEdges = selected.edges.filter((edge) => (
    allowedIds.has(edge.source) && allowedIds.has(edge.target)
  ));
  traceGraphEndpointCap(decisionTrace, selected);
  return { edges: authorizedEdges, rowsById };
}

/**
 * Runs the primary single-table recall pipeline.
 *
 * @param {Object} options Recall pipeline dependencies and limits.
 * @param {boolean} [options.strictReadErrors=false] Propagate read timeouts for coordinated multi-table recall.
 * @param {number|bigint|null} [options.validAt=null] Optional valid-time instant used for historical filtering.
 * @param {AbortSignal|null} [options.signal=null] Caller cancellation (PR-05).
 * @param {boolean} [options.readOnly=false] Persist nothing: the canonical cache is not written, graph metrics are not recorded (E5 Task 9).
 * @param {"intent"|"legacy"|"off"} [options.temporalFilterMode="intent"] Zeitfilter nach createdAt:
 *   "intent" filtert nur Fragen nach der Gesprächszeit (classifyTemporalQuery), "legacy" ist das
 *   Verhalten von 7.20.7 (A/B im Messstand), "off" parst keine Zeitangaben. Unbekannte Werte gelten als "intent".
 * @param {string} [options.timeZone] IANA zone of the calendar days in the time filter, default: system zone.
 * @param {{query?: string, sessionKey?: string, sessionContextSince?: number,
 *   qualityWeighting?: {enabled?: boolean, floor?: number}|boolean}|null} [options.autoRecallPolicy=null]
 *   7.20.10, nur Auto-Recall: Echos der Anfrage und des laufenden Gesprächs entfernen, Qualitätsgewicht
 *   anwenden (siehe createAutoRecallPolicy). Ohne die Option bleibt das Ergebnis wie bisher.
 * @param {string|null} [options.embeddingQuery=null] 7.20.10, nur Auto-Recall: Text, aus dem der
 *   Anfragevektor entsteht (Anfrage ohne Hüllen, lib/embedding-text.js). Rerank, Echo-Prüfung und
 *   alle anderen Stufen lesen weiter `query`. Leer oder fehlend: `query`.
 * @param {object|null} [options.lexicalArm=null] recall.lexicalArm (Standard aus): Volltext-Arm
 *   (lib/recall-lexical-arm.js). "shadow" rechnet und meldet nur (`lexical` im Ergebnis), "on" fügt
 *   die Zeilen nach der Vektorsuche, vor Zeitfilter und Scoring in die Kandidatenliste ein. Ohne
 *   Volltextindex auf `text` läuft nichts (eine Warnung je Tabelle).
 * @param {object|null} [options.adaptiveWidth=null] recall.adaptiveWidth (default off): selective
 *   post-rerank context widening (lib/recall-adaptive-width.js).
 * @returns {Promise<{queryVector: Array, canonical: Array, memories: Array, trace: Object|undefined,
 *   temporalFilter?: {kind: string, from: number, to: number, keptUnfiltered: boolean},
 *   lexical?: object, adaptiveWidth?: object}>}
 *   `temporalFilter` nur, wenn "intent" hart gefiltert hat (für mergeNamespaceRecallResults);
 *   `lexical` nur mit recall.lexicalArm shadow/on (Diagnose des Arms);
 *   `adaptiveWidth` nur mit recall.adaptiveWidth shadow/on (Diagnose der Verbreiterung).
 */
const EMBED_DEADLINE = Symbol("plur1bus.recall.embedDeadline");

/**
 * 7.21.1: Ersatz-Recall ohne Anfragevektor (Schlüsselwort + jüngste
 * Einträge) mit denselben Toren wie der Vektorweg: Lebenszyklus, ACL und die
 * Auto-Recall-Regeln (Echo, Qualitätsgewicht). Liefert die Form von
 * runRecallPipeline plus `fallback`.
 *
 * @param {object} args
 * @returns {Promise<{queryVector: null, canonical: [], memories: Array, trace: object|undefined, fallback: {kind: string, reason: string, keywords: number, scanned: number, errors: string[]}}>}
 */
async function runKeywordFallbackRecall({ dbTable, query, now, validAt, topN, deferFinalCap, hardCandidateLimit, recallPolicy, aclCtx, logger, signal, phaseTimer, reason, decisionTrace }) {
  phaseTimer?.start("keyword_fallback");
  const trace = decisionTrace && typeof decisionTrace === "object" ? decisionTrace : undefined;
  let found = { rows: [], keywords: [], errors: [] };
  try {
    // Höchstens bis kurz vor das harte Budget, sonst 2 s je Teilabfrage.
    const summary = phaseTimer?.summary?.();
    const remaining = Number.isFinite(summary?.hardTimeoutMs) && Number.isFinite(summary?.elapsedMs)
      ? summary.hardTimeoutMs - summary.elapsedMs - 150
      : 2_000;
    const usable = (row) => isUsableRow(row, aclCtx, now, validAt);
    found = await searchKeywordRecentFallback({ dbTable, query, now, signal, usable, timeoutMs: Math.min(2_000, Math.max(100, remaining)) });
  } catch (error) {
    if (isCallerAbort(signal, error)) throw error;
    found = { rows: [], keywords: [], errors: [String(error?.message || error).slice(0, 120)] };
  }
  let results = found.rows.map(({ row, score, via }) => ({ entry: projectRecallEntry(row), score, source: "fallback", fallbackVia: via }));
  results = filterRecallCandidatesByLifecycle(results, now, trace, validAt);
  results = filterRecallCandidatesByAcl(results, aclCtx, trace, logger, "fallback-acl");
  results = applyAutoRecallPolicy(results, recallPolicy, { trace, logger });
  if (recallPolicy?.mergeTurnParts) results = mergeTurnParts(results, { logger }).results;
  const limit = deferFinalCap ? hardCandidateLimit : Math.max(0, topN);
  results = results.slice(0, limit);
  phaseTimer?.end("keyword_fallback");
  const fallback = { kind: "keyword-recent", reason, keywords: found.keywords.length, scanned: found.rows.length, errors: found.errors };
  logger?.warn?.(`recall-pipeline: vector recall unavailable (${reason}), keyword/recent fallback returned ${results.length} of ${found.rows.length} rows (keywords=${found.keywords.length}${found.errors.length ? ` errors=${found.errors.length}` : ""})`);
  if (trace) {
    addTraceGuard(trace, { name: "keyword-fallback", passed: false, reason: `vector recall unavailable (${reason})` });
    summarizeTrace(trace);
  }
  return { queryVector: null, canonical: [], memories: results, trace, fallback };
}

// ─── Scope-Zweitarm (recall.scopeArm, default off, deterministic, ACL-filtered) ──

const SCOPE_ARM_CUE_RE = /\b(?:update|updated|revised|revisit|change|changed|switch|switched|replace|replaced|lock|locked|freeze|frozen|scope|decision|agreed|plan|fallback|instead|now|current|latest|aktuell|geändert|wechsel|entscheidung|beschluss|statt)\b/iu;

/**
 * Normalize recall.scopeArm config (default off).
 * @param {unknown} raw
 * @returns {Readonly<{enabled: boolean, maxScopes: number, maxCandidates: number, timeoutMs: number}>}
 */
export function normalizeScopeArmConfig(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const clamp = (v, fb, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.floor(Number(v)))) : fb);
  return Object.freeze({
    enabled: s.enabled === true,
    maxScopes: clamp(s.maxScopes, 2, 1, 4),
    maxCandidates: clamp(s.maxCandidates, 15, 1, 40),
    timeoutMs: clamp(s.timeoutMs, 300, 50, 3000),
  });
}

function queryTokensForScope(query) {
  return [...new Set(
    String(query || "")
      .toLowerCase()
      .split(/[^\p{L}\p{N}_-]+/u)
      .filter((t) => t.length >= 3),
  )];
}

/** Reranker slots a scope-arm candidate may hold at most (7.25.3). */
export const SCOPE_ARM_RERANK_RESERVE = 3;

// Fenster (ms) für den Rückfall ohne Vektor: neueste Zeilen des Scopes zuerst.
const SCOPE_ARM_RECENT_SPANS_MS = [30_000, 120_000, 900_000, 3_600_000, 21_600_000, 86_400_000, 604_800_000, 2_592_000_000, 34_560_000_000];

function isQueryVector(vector) {
  return (Array.isArray(vector) || ArrayBuffer.isView(vector)) && vector.length > 0;
}

/**
 * Deterministic secondary candidate arm scoped to the dominant sessionKey /
 * groupTitle scopes found in the top-3 vector/lexical hits. Performs no LLM
 * calls and gates every row through lifecycle and ACL checks.
 *
 * 7.25.3: with the query vector the scope is searched by similarity
 * (`vectorSearch` with the scope as prefilter). Without it, or when that read
 * fails, the newest rows of the scope are read in growing `createdAt`
 * windows. A plain unsorted `limit()` only ever saw the first rows.
 * @param {object} options
 * @param {object} options.dbTable LanceDB table.
 * @param {Array} options.seedResults Hits the scopes are derived from.
 * @param {string} options.query Query text.
 * @param {ArrayLike<number>} [options.vector] Query vector for the similarity read.
 * @param {object} options.config recall.scopeArm config.
 * @returns {Promise<{added: Array, scopes: string[]}>}
 */
export async function runScopeArm({
  dbTable,
  seedResults,
  query,
  vector = null,
  config,
  aclCtx,
  now = Date.now(),
  validAt = null,
  signal = null,
  logger = null,
}) {
  const cfg = normalizeScopeArmConfig(config);
  if (!cfg.enabled || !Array.isArray(seedResults) || seedResults.length === 0 || typeof dbTable?.query !== "function") {
    return { added: [], scopes: [] };
  }
  const topSeeds = seedResults.slice(0, 3);
  const scopeCounts = new Map();
  for (const r of topSeeds) {
    const sk = typeof r?.entry?.sessionKey === "string" ? r.entry.sessionKey.trim() : "";
    const gt = typeof r?.entry?.groupTitle === "string" ? r.entry.groupTitle.trim() : "";
    if (sk) scopeCounts.set(`sessionKey:${sk}`, { col: "sessionKey", value: sk, count: (scopeCounts.get(`sessionKey:${sk}`)?.count || 0) + 1 });
    else if (gt) scopeCounts.set(`groupTitle:${gt}`, { col: "groupTitle", value: gt, count: (scopeCounts.get(`groupTitle:${gt}`)?.count || 0) + 1 });
  }
  const scopes = [...scopeCounts.values()]
    .sort((a, b) => b.count - a.count)
    .slice(0, cfg.maxScopes);
  if (scopes.length === 0) return { added: [], scopes: [] };

  const existingIds = new Set(seedResults.map((r) => r?.entry?.id).filter(Boolean));
  const clauses = scopes.map((s) => `${s.col} = ${sqlString(s.value)}`);
  const predicate = `(${clauses.join(" OR ")}) AND (status IS NULL OR status = 'active' OR status = '')`;
  const fetchCap = Math.min(200, Math.max(60, cfg.maxCandidates * 6));
  const deadline = Date.now() + cfg.timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  let rows = [];
  let byVector = false;
  try {
    if (isQueryVector(vector) && typeof dbTable.vectorSearch === "function") {
      try {
        const validity = validTimeVectorPredicate(validAt);
        const read = (where) => withTimeout(
          withTrueDistances(dbTable.vectorSearch(vector), fetchCap).where(where).limit(fetchCap).toArray(),
          remaining(),
          "recall-pipeline.scopeArm",
        );
        try {
          rows = await read(validity ? `${predicate} AND ${validity}` : predicate);
        } catch (err) {
          if (!validity || !isMissingValidTimeColumnError(err)) throw err;
          safeWarn(logger, "recall-pipeline.scopeArm.legacy-valid-time-fallback", err);
          rows = await read(predicate);
        }
        byVector = Array.isArray(rows) && rows.length > 0;
      } catch (err) {
        if (isCallerAbort(signal, err)) throw err;
        safeDebug(logger, "recall-pipeline.scopeArm.vector", err);
        rows = [];
      }
    }
    if (!byVector && Date.now() < deadline) {
      // Rückfall: neueste Zeilen des Scopes, Fenster wachsen bis genug da sind.
      const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
      let best = null;
      for (const span of SCOPE_ARM_RECENT_SPANS_MS) {
        if (Date.now() >= deadline) break;
        const from = Math.floor(nowMs - span);
        if (!Number.isSafeInteger(from)) break;
        const got = await withTimeout(
          dbTable.query().where(`${predicate} AND createdAt >= ${Math.max(0, from)}`).limit(fetchCap).toArray(),
          remaining(),
          "recall-pipeline.scopeArm",
        );
        if (!Array.isArray(got)) break;
        if (got.length >= fetchCap) {
          // Abgeschnitten: die Auswahl wäre zufällig; das kleinere Fenster ist genauer.
          if (!best) best = got;
          break;
        }
        best = got;
        if (got.length >= cfg.maxCandidates * 2) break;
      }
      rows = best ?? [];
    }
  } catch (err) {
    if (isCallerAbort(signal, err)) throw err;
    safeDebug(logger, "recall-pipeline.scopeArm", err);
    return { added: [], scopes: scopes.map((s) => s.value) };
  }
  if (!Array.isArray(rows) || rows.length === 0) return { added: [], scopes: scopes.map((s) => s.value) };

  const qTokens = queryTokensForScope(query);
  const baseFloor = Math.max(0.15, (seedResults.at(-1)?.score ?? 0.25) * 0.95);
  const gated = filterRecallCandidatesByAcl(
    filterRecallCandidatesByLifecycle(
      newestRows(rows.filter((row) => row?.id && !existingIds.has(row.id)), (row) => isUsableRow(row, aclCtx, now, validAt))
        .map((row, position) => ({ entry: projectRecallEntry(row), score: baseFloor, source: "scope-arm", retrievalArm: "scope", position })),
      now,
      null,
      validAt,
    ),
    aclCtx,
    null,
    logger,
    "scope-arm-acl",
  );
  if (gated.length === 0) return { added: [], scopes: scopes.map((s) => s.value) };

  const scored = gated.map(({ position, ...item }) => {
    const textLower = String(item.entry?.text || item.entry?.summary || "").toLowerCase();
    let overlap = 0;
    for (const tok of qTokens) if (textLower.includes(tok)) overlap++;
    const cueBonus = SCOPE_ARM_CUE_RE.test(textLower) ? 1.5 : 0;
    const recency = Number(item.entry?.createdAt) || 0;
    return { item, rankScore: overlap * 2 + cueBonus, recency, order: byVector ? position : 0 };
  });
  scored.sort((a, b) => (b.rankScore - a.rankScore) || (a.order - b.order) || (b.recency - a.recency));
  const added = scored.slice(0, cfg.maxCandidates).map(({ item }) => item);
  return { added, scopes: scopes.map((s) => s.value) };
}

/**
 * Reranker input of at most `target` candidates. With `reserve > 0`, up to
 * `reserve` scope-arm candidates that would fall behind the cut replace the
 * weakest entries at its end, so the input never grows. Scope-arm, lexical-arm
 * and canonical entries are never displaced.
 * @param {Array} candidates Candidates in relevance order.
 * @param {number} target Maximum reranker input size.
 * @param {number} reserve Scope-arm slots to guarantee (0 = plain slice).
 * @returns {Array}
 */
export function selectRerankInput(candidates, target, reserve = 0) {
  const head = candidates.slice(0, target);
  if (!(reserve > 0) || candidates.length <= target) return head;
  const inHead = head.filter((r) => r?.retrievalArm === "scope").length;
  const waiting = candidates.slice(target).filter((r) => r?.retrievalArm === "scope");
  const need = Math.min(Math.max(0, reserve - inHead), waiting.length);
  if (need === 0) return head;
  const drop = new Set();
  for (let i = head.length - 1; i >= 0 && drop.size < need; i--) {
    const r = head[i];
    if (r?.retrievalArm === "scope" || r?.retrievalArm === "lexical" || r?.source === "canonical") continue;
    drop.add(i);
  }
  if (drop.size === 0) return head;
  return [...head.filter((_, i) => !drop.has(i)), ...waiting.slice(0, drop.size)];
}

/**
 * Merge seeds and scope-arm candidates under a total cap. The scope arm keeps
 * at least `reserve` of its own slots (never more than it produced); without a
 * cut this is plain concatenation.
 * @param {Array} seeds
 * @param {Array} added
 * @param {number} cap
 * @param {number} reserve
 * @returns {Array}
 */
export function mergeScopeArmResults(seeds, added, cap, reserve = SCOPE_ARM_RERANK_RESERVE) {
  if (seeds.length + added.length <= cap) return [...seeds, ...added];
  const slots = Math.min(added.length, Math.max(cap - seeds.length, Math.min(reserve, cap)));
  return [...seeds.slice(0, Math.max(0, cap - slots)), ...added.slice(0, slots)];
}

// ─── Post-Rerank Session-Nachbarschafts-Expansion (recall.neighborExpansion) ──

/**
 * Normalize recall.neighborExpansion config (default off).
 *
 * `timeoutMs` defaults to 400 ms (7.25.3, range 50-3000). Measured on a copy of
 * a 15,327-row table: a session query with a createdAt window costs 200-250 ms
 * as a full scan, one bundled query for 8 anchors of a session 140 ms, with
 * BTree indexes single queries take 55-120 ms and the bundled one stays near
 * 147 ms. 400 ms covers the bundled first round plus one extension round; the
 * former 1000 ms made every slow recall wait for sequential window reads.
 * @param {unknown} raw
 * @returns {Readonly<{enabled: boolean, window: 1|2, maxAnchorRecords: number, maxAddedRecords: number, timeoutMs: number}>}
 */
export function normalizeNeighborExpansionConfig(raw) {
  const s = raw && typeof raw === "object" ? raw : {};
  const clamp = (v, fb, min, max) => (Number.isFinite(Number(v)) ? Math.min(max, Math.max(min, Math.floor(Number(v)))) : fb);
  return Object.freeze({
    enabled: s.enabled === true,
    window: clamp(s.window, 1, 1, 2),
    maxAnchorRecords: clamp(s.maxAnchorRecords, 8, 1, 20),
    maxAddedRecords: clamp(s.maxAddedRecords, 12, 1, 30),
    timeoutMs: clamp(s.timeoutMs, 400, 50, 3000),
  });
}

// Zeitfenster (ms) um den Anker (7.25.3): erste Runde ±1 h, danach hoechstens
// zwei Erweiterungsrunden (±3 Tage, ±30 Tage), jede gebuendelt je Session.
const NEIGHBOR_ROUND_SPANS_MS = [3_600_000, 259_200_000, 2_592_000_000];
// Kleine Fenster fuer das Einzel-Nachlesen eines Ankers, wenn die gebuendelte
// erste Runde das Leselimit trifft (nur Fenster unterhalb der ersten Runde).
const NEIGHBOR_SMALL_SPANS_MS = [30_000, 300_000];
const NEIGHBOR_READ_CAP = 80;
const NEIGHBOR_LIVE_STATUS = "(status IS NULL OR status = 'active' OR status = '')";

const comparePivot = (aTime, aId, bTime, bId) => (aTime - bTime) || String(aId).localeCompare(String(bId));

/** Live, authorized, same-session rows of one query result (lifecycle + ACL as before). */
function authorizeNeighborRows(rows, sessionKey, { aclCtx, now, validAt, logger, recallPolicy, isIncluded }) {
  return filterRecallCandidatesByAcl(
    filterRecallCandidatesByLifecycle(
      newestRows(rows, (row) => isUsableRow(row, aclCtx, now, validAt))
        .map((row) => ({ entry: projectRecallEntry(row), score: 0, source: "neighbor" })),
      now,
      null,
      validAt,
    ),
    aclCtx,
    null,
    logger,
    "neighbor-expansion-acl",
  ).filter((item) => item.entry?.id
    && !recallPolicy?.exclusionReason(item.entry)
    && !isIncluded(item.entry)
    && String(item.entry.sessionKey || "").trim() === sessionKey
    && Number.isFinite(Number(item.entry.createdAt)));
}

/** Nearest `window` messages on each side of the anchor pivot (createdAt, id), nearest first. */
function pickNeighborsAround(items, state, window, span) {
  const inSpan = items.filter((item) => item.entry.id !== state.anchorId
    && Math.abs(Number(item.entry.createdAt) - state.at) <= span);
  const messages = new Set(rowsOfOtherMessages(inSpan.map((item) => item.entry), state.anchor));
  const near = inSpan.filter((item) => messages.has(item.entry));
  const before = near
    .filter((item) => comparePivot(Number(item.entry.createdAt), item.entry.id, state.at, state.anchorId) < 0)
    .sort((a, b) => comparePivot(Number(b.entry.createdAt), b.entry.id, Number(a.entry.createdAt), a.entry.id))
    .slice(0, window);
  const after = near
    .filter((item) => comparePivot(Number(item.entry.createdAt), item.entry.id, state.at, state.anchorId) > 0)
    .sort((a, b) => comparePivot(Number(a.entry.createdAt), a.entry.id, Number(b.entry.createdAt), b.entry.id))
    .slice(0, window);
  return { before, after };
}

/** Union of closed [lo, hi] intervals, sorted and merged where they touch. */
function mergeNeighborWindows(windows) {
  const sorted = [...windows].sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [lo, hi] of sorted) {
    const last = merged[merged.length - 1];
    if (last && lo <= last[1] + 1) last[1] = Math.max(last[1], hi);
    else merged.push([lo, hi]);
  }
  return merged;
}

/**
 * Reads the live, authorized rows around several anchors in a few bundled
 * queries instead of one growing-window loop per anchor (7.25.3).
 *
 * Round 1 issues exactly one query per sessionKey that covers all of its
 * anchors (OR of the ±1 h windows, read limit = anchors x 80). Up to two more
 * rounds (±3 days, ±30 days) are bundled the same way and only include anchors
 * that still lack `window` neighbours on a side. A query that hits its limit
 * is never used to pick neighbours (an unsorted `limit()` returns arbitrary
 * rows, not adjacent ones): its anchors keep their last complete result, and
 * in round 1 are re-read alone with the small windows (30 s, 5 min), keeping
 * the last complete one. A timeout keeps what was complete so far. `createdAt`
 * is compared as Number (the table returns Int64 as BigInt; projectRecallEntry
 * converts it).
 *
 * @param {Array<object>} anchors Anchors with `entry.sessionKey` and `entry.createdAt`.
 * @param {object} dbTable LanceDB table.
 * @param {{window: number}} cfg Normalized neighborExpansion config.
 * @param {object} ctx `{aclCtx, now, validAt, logger, deadline, recallPolicy, isIncluded}`.
 * @returns {Promise<Array<{before: Array, after: Array}|null>>} One entry per anchor, in order.
 */
async function readAnchorsNeighbors(anchors, dbTable, cfg, ctx) {
  const states = anchors.map((anchor) => {
    const at = anchor.entry.createdAt;
    const usable = typeof at === "number" && Number.isFinite(at) && at > 0;
    return {
      sessionKey: anchor.entry.sessionKey.trim(),
      at: usable ? at : 0,
      anchor: anchor.entry,
      anchorId: String(anchor.entry.id || ""),
      best: null,
      done: !usable,
    };
  });
  const enough = (best) => best && best.before.length >= cfg.window && best.after.length >= cfg.window;
  const query = (where, limit) => {
    const left = ctx.deadline - Date.now();
    if (left <= 0) throw new TimeoutError("recall-pipeline.neighborExpansion", 0);
    return withTimeout(dbTable.query().where(where).limit(limit).toArray(), left, "recall-pipeline.neighborExpansion");
  };
  const bounds = (state, span) => {
    const lo = Math.max(0, Math.floor(state.at - span));
    const hi = Math.ceil(state.at + span);
    return Number.isSafeInteger(lo) && Number.isSafeInteger(hi) ? [lo, hi] : null;
  };

  try {
    for (let round = 0; round < NEIGHBOR_ROUND_SPANS_MS.length; round++) {
      const span = NEIGHBOR_ROUND_SPANS_MS[round];
      const bySession = new Map();
      for (const state of states) {
        if (state.done || enough(state.best)) { state.done = true; continue; }
        if (!bounds(state, span)) { state.done = true; continue; }
        if (!bySession.has(state.sessionKey)) bySession.set(state.sessionKey, []);
        bySession.get(state.sessionKey).push(state);
      }
      if (bySession.size === 0) break;
      await Promise.all([...bySession.entries()].map(async ([sessionKey, group]) => {
        const limit = group.length * NEIGHBOR_READ_CAP;
        const windows = mergeNeighborWindows(group.map((state) => bounds(state, span)));
        const range = windows.map(([lo, hi]) => `(createdAt >= ${lo} AND createdAt <= ${hi})`).join(" OR ");
        const rows = await query(`sessionKey = ${sqlString(sessionKey)} AND (${range}) AND ${NEIGHBOR_LIVE_STATUS}`, limit);
        if (!Array.isArray(rows) || rows.length >= limit) {
          // Truncated: no neighbours from this set. Anchors keep their last complete result.
          if (round === 0) await readTruncatedAnchorsAlone(group, sessionKey, query, bounds, cfg, ctx);
          for (const state of group) state.done = true;
          return;
        }
        const items = authorizeNeighborRows(rows, sessionKey, ctx);
        for (const state of group) state.best = pickNeighborsAround(items, state, cfg.window, span);
      }));
    }
  } catch (err) {
    // A timeout keeps the last complete results; anything else (abort, table error) propagates.
    if (!(err instanceof TimeoutError)) throw err;
    safeDebug(ctx.logger, "recall-pipeline.neighborExpansion", err);
  }
  return states.map((state) => state.best);
}

/** Round-1 fallback for anchors whose bundled read hit the limit: small windows, one anchor at a time. */
async function readTruncatedAnchorsAlone(group, sessionKey, query, bounds, cfg, ctx) {
  await Promise.all(group.map(async (state) => {
    for (const span of NEIGHBOR_SMALL_SPANS_MS) {
      const range = bounds(state, span);
      if (!range) break;
      const rows = await query(
        `sessionKey = ${sqlString(sessionKey)} AND createdAt >= ${range[0]} AND createdAt <= ${range[1]} AND ${NEIGHBOR_LIVE_STATUS}`,
        NEIGHBOR_READ_CAP,
      );
      if (!Array.isArray(rows) || rows.length >= NEIGHBOR_READ_CAP) break;
      state.best = pickNeighborsAround(authorizeNeighborRows(rows, sessionKey, ctx), state, cfg.window, span);
      if (state.best.before.length >= cfg.window && state.best.after.length >= cfg.window) break;
    }
  }));
}

/**
 * Expands top post-rerank anchors with immediate ±window turns from the same
 * sessionKey (strictly lifecycle- and ACL-filtered).
 *
 * 7.25.3: the neighbours are read around each anchor's own `createdAt` (a
 * window predicate on the session, anchor as pivot), not from an unsorted
 * slice of the whole session. All anchors share one `timeoutMs` budget; an
 * anchor without a usable `createdAt` or without a complete read is skipped.
 * @param {Array} results Post-rerank results (anchors are the first ones).
 * @param {object} dbTable LanceDB table.
 * @param {object} options
 * @returns {Promise<{results: Array, addedCount: number}>}
 */
export async function expandSessionNeighbors(results, dbTable, {
  config,
  topN = Infinity,
  recallPolicy = null,
  aclCtx,
  now = Date.now(),
  validAt = null,
  signal = null,
  logger = null,
} = {}) {
  const cfg = normalizeNeighborExpansionConfig(config);
  if (!cfg.enabled || !Array.isArray(results) || results.length === 0 || typeof dbTable?.query !== "function") {
    return { results, addedCount: 0 };
  }
  const anchors = results
    .slice(0, cfg.maxAnchorRecords)
    .filter((r) => typeof r?.entry?.sessionKey === "string" && r.entry.sessionKey.trim());
  if (anchors.length === 0) return { results, addedCount: 0 };

  const deadline = Date.now() + cfg.timeoutMs;
  // Parts already contained in a shown result are its text, not its neighbours.
  const isIncluded = createIncludedTextMatcher([...anchors, ...results.slice(0, topN)].map((r) => r?.entry));
  let around;
  try {
    around = await readAnchorsNeighbors(anchors, dbTable, cfg, { aclCtx, now, validAt, logger, deadline, recallPolicy, isIncluded });
  } catch (err) {
    if (isCallerAbort(signal, err)) throw err;
    safeDebug(logger, "recall-pipeline.neighborExpansion", err);
    return { results, addedCount: 0 };
  }

  // The list can hold far more rows than are shown. A neighbour already among
  // them gets at least the value of a freshly read one, or the cut drops it.
  const baseOf = (r) => (Number.isFinite(r.rerankScore) ? r.rerankScore : r.score);
  const listed = new Map(results.filter((r) => r?.entry?.id)
    .flatMap((r) => [...(r.entry.mergedTurnPartIds ?? []), r.entry.id].map((id) => [id, r])));
  const seenIds = new Set();
  const added = [];
  for (const [index, anchor] of anchors.entries()) {
    if (added.length >= cfg.maxAddedRecords) break;
    const side = around[index];
    if (!side) continue;
    const baseScore = Number.isFinite(anchor.rerankScore) ? anchor.rerankScore : (Number.isFinite(anchor.score) ? anchor.score : 0.3);
    for (let dist = 1; dist <= cfg.window && added.length < cfg.maxAddedRecords; dist++) {
      for (const candidate of [side.before[dist - 1], side.after[dist - 1]]) {
        if (added.length >= cfg.maxAddedRecords) break;
        if (!candidate?.entry?.id) continue;
        const known = listed.get(candidate.entry.id);
        // A listed row can stand for several parts of its turn.
        const id = (known ?? candidate).entry.id;
        if (seenIds.has(id)) continue;
        const value = Math.max(0.01, baseScore * (1 - 0.05 * dist));
        if (known && !(baseOf(known) < value)) continue;
        seenIds.add(id);
        const { rerankScore: _rerankScore, weightedScore: _weightedScore, ...item } = known ?? candidate;
        added.push({
          ...item,
          score: value,
          ...(Number.isFinite(anchor.rerankScore) ? { rerankScore: value } : {}),
          source: "neighbor",
          neighborOf: anchor.entry.id,
        });
      }
    }
  }
  if (added.length === 0) return { results, addedCount: 0 };
  const eligible = applyAutoRecallPolicy(added, recallPolicy, { logger });
  const raised = new Map(eligible.filter((r) => listed.has(r.entry.id)).map((r) => [r.entry.id, r]));
  return {
    results: [...results.map((r) => raised.get(r?.entry?.id) ?? r), ...eligible.filter((r) => !listed.has(r.entry.id))],
    addedCount: eligible.length,
  };
}

export async function runRecallPipeline({
  query,
  dbTable,
  embeddings,
  workspaceDir = null,
  topN = 12,
  budget = topN,
  recallMinScore = 0.15,
  // Seit 19.09.2026 ohne Wirkung: Bedeutung wirkt über die Stärke, die sie
  // bei der Kodierung gesetzt hat, nicht als zweiter Aufschlag im Ranking.
  importanceBoost = 0,
  dedupEnabled = true,
  dedupJaccard = 0.78,
  canonicalEnabled = true,
  canonicalMinScore = 0.30,
  canonicalMaxItems = 5,
  reranker = null,
  rerankerGroupHeader,
  rerankCandidates = 20,
  candidateTopK = 40,
  rerankerTimeoutMs = 5000,
  rerankerFallbackOnError = true,
  summaryMaxWords = 150,
  logger = console,
  querySummarizer = null,
  emotionalState = null,
  graphEdges = [],
  associativeEnabled = true,
  graphConfig = {},
  workspaceKey = null,
  agentId = null,
  workspaceId = null,
  userPrincipal = null,
  memoryCtx = null,
  retrievalLogger = null,
  queryRefinerEnabled = false,
  strictReadErrors = false,
  decisionTrace = null,
  phaseTimer = null,
  softBudgetFallback = true,
  deferFinalCap = false,
  chunkSmallToBig = true,
  candidateHardLimit = 100,
  now = Date.now(),
  // Phase 2 — Bi-Temporal Memory. Default null, NOT now: absent validAt
  // means zero temporal filtering (byte-identical to pre-Phase-2 output),
  // not "filter at the current instant" (see plan §5b).
  validAt = null,
  signal = null,
  // E5 Task 9: the warm-only recall persists nothing — the canonical
  // KNOWLEDGE.md cache is not written and graph metrics are not recorded.
  readOnly = false,
  // 7.20.8: "intent" (Default) | "legacy" (7.20.7, nur Messstand) | "off".
  // Bewusst kein Config-Schlüssel; der Messstand übergibt den Wert direkt.
  temporalFilterMode = "intent",
  timeZone = undefined,
  // 7.20.10: nur der Auto-Recall setzt das (createAutoRecallPolicy). Ohne
  // die Option bleibt die Pipeline unverändert (memory_recall, Messstand).
  autoRecallPolicy = null,
  // 7.20.10: nur der Auto-Recall setzt das (cleanQueryForEmbedding).
  embeddingQuery = null,
  // 7.21.1: nur der Auto-Recall setzt das. embedDeadlineAt (Epoch-ms) begrenzt
  // das Warten auf den Anfragevektor; keywordFallback schaltet die Suche nach
  // Schlüsselwort und jüngsten Einträgen ein, wenn der Vektor nicht rechtzeitig
  // kommt oder das Embedding fehlschlägt (lib/recall-keyword-fallback.js).
  embedDeadlineAt = null,
  keywordFallback = false,
  embeddingUnavailable = false,
  // recall.lexicalArm (Standard aus): Volltext-Arm, siehe lib/recall-lexical-arm.js.
  lexicalArm = null,
  // recall.scopeDisambiguation (Standard an): kleiner Score-Bonus, wenn die
  // Anfrage einen Scope- oder Eigenschaftsanker nennt. Keine neuen Zeilen,
  // keine ACL- oder Herkunftsausnahme.
  scopeDisambiguation = undefined,
  // recall.adaptiveWidth (Standard aus): selektive Kontextverbreiterung, siehe lib/recall-adaptive-width.js.
  adaptiveWidth = null,
  deferAdaptiveWidth = false,
  // recall.scopeArm (Standard aus): deterministischer Scope-Zweitarm vor Reranker.
  scopeArm = null,
  // recall.neighborExpansion (Standard aus): Post-Rerank Session-Nachbarschaft (±1/±2).
  neighborExpansion = null,
  // Optionaler Neo-Store für Episode-Anker-Autorisierung im Memory-Graph.
  neoStore = null,
  // Optionaler gedeckelter bi-temporaler Soft-Boost (0..0.08) für nicht-harte intent.range.
  temporalSoftBoost = 0,
  // 7.26.0: Erlebnis-Stufe (lib/setup/experience-levels.js). Nur Maske: die
  // Stufe schaltet Zusaetze ab, nie eine Quelle ein, die der Aufrufer nicht
  // uebergeben hat. Ohne Gate oder ohne gewaehlte Stufe laeuft alles wie zuvor.
  experienceGate = null,
  // createOriginGate (lib/recall-context.js): withholds rows of other chats
  // wherever the ACL is checked.
  originGate = null,
}) {
  const requestAgentId = memoryCtx?.agentId ?? agentId;
  if (experienceGate) {
    const stage = (feature, present) => present && experienceGate.enabled(requestAgentId, feature, true);
    if (!stage("reranker", Boolean(reranker))) reranker = null;
    queryRefinerEnabled = stage("queryRefinement", queryRefinerEnabled);
    if (!stage("scopeArm", Boolean(scopeArm))) scopeArm = null;
    if (!stage("neighborExpansion", Boolean(neighborExpansion))) neighborExpansion = null;
  }
  const recallPolicy = createAutoRecallPolicy(autoRecallPolicy);
  const requestWorkspaceIdentity = memoryCtx?.workspaceIdentity ?? memoryCtx?.workspaceId ?? workspaceId;
  const requestUserPrincipal = memoryCtx?.userPrincipal ?? userPrincipal;
  const embeddingContext = Object.freeze(signal ? { agentId: requestAgentId, signal } : { agentId: requestAgentId });
  const aclCtx = freezeRecallAclContext({
    agentId: requestAgentId,
    workspaceId: requestWorkspaceIdentity,
    workspaceIdentity: requestWorkspaceIdentity,
    userPrincipal: requestUserPrincipal,
    workspaceAliases: memoryCtx?.workspaceAliases ?? EMPTY_WORKSPACE_ALIASES,
    originGate,
  });
  const adaptiveWidthConfig = adaptiveWidth ? normalizeAdaptiveWidthConfig(adaptiveWidth) : null;
  const adaptiveWidthOn = adaptiveWidthConfig?.mode === "on";
  const maxAllowedHardLimit = adaptiveWidthOn
    ? Math.min(120, Math.max(100, adaptiveWidthConfig.maxExpandedMemories))
    : 100;
  const requestedHardLimit = candidateHardLimit === 100 && adaptiveWidthOn
    ? maxAllowedHardLimit
    : normalizeRecallLimit(candidateHardLimit, maxAllowedHardLimit);
  const hardCandidateLimit = Math.min(maxAllowedHardLimit, Math.max(1, requestedHardLimit));
  const normalizedCandidateTopK = Math.min(
    hardCandidateLimit,
    Math.max(1, normalizeRecallLimit(candidateTopK, 40)),
  );
  // The multi-identity coordinator may already have exhausted all providers.
  if (keywordFallback && embeddingUnavailable) {
    throwIfAborted(signal, "recall aborted");
    return runKeywordFallbackRecall({
      dbTable, query, now, validAt, topN, deferFinalCap, hardCandidateLimit, recallPolicy, aclCtx, logger, signal, phaseTimer,
      reason: "embed-error", decisionTrace,
    });
  }
  // recall.lexicalArm: der Volltext-Arm startet hier, parallel zum Embedding.
  // Seine Zeilen laufen durch dieselben Lebenszyklus- und ACL-Tore wie die
  // Vektorzeilen und der Schlüsselwort-Rückfall; ohne Schalter läuft nichts.
  const lexicalConfig = lexicalArm ? normalizeLexicalArmConfig(lexicalArm) : null;
  const scopeCfg = resolveScopeDisambiguationConfig(scopeDisambiguation);
  const lexicalTask = lexicalConfig?.active
    ? startLexicalArm({
        dbTable,
        query: typeof embeddingQuery === "string" && embeddingQuery.trim() ? embeddingQuery : query,
        config: lexicalConfig,
        gate: (rows) => {
          const candidates = newestRows(rows, (row) => isUsableRow(row, aclCtx, now, validAt))
            .map((row) => ({ entry: projectRecallEntry(row), row }));
          const live = filterRecallCandidatesByLifecycle(candidates, now, null, validAt);
          return filterRecallCandidatesByAcl(live, aclCtx, null, logger, "lexical-acl");
        },
        signal,
        logger,
      })
    : null;
  let lexicalDiagnostics = null;
  phaseTimer?.start("embedding");
  // 1. Embedding — shorten long queries before calling the embedding API.
  // text-embedding-3-large has an 8191-token limit (German ≈ 4 chars/token → ~32 KB).
  // When the query exceeds that, summarize via LLM instead of hard-truncating so the
  // semantic meaning of long pasted documents / conversation threads is preserved.
  const EMBED_CHAR_LIMIT = 20000;
  const embedSource = typeof embeddingQuery === "string" && embeddingQuery.trim() ? embeddingQuery : query;
  let queryForEmbed = embedSource;
  if (embedSource.length > EMBED_CHAR_LIMIT) {
    if (typeof querySummarizer === "function") {
      try {
        queryForEmbed = await querySummarizer(embedSource);
        logger?.info?.(`recall-pipeline: summarized long query ${embedSource.length} → ${queryForEmbed.length} chars`);
      } catch (e) {
        logger?.warn?.(`recall-pipeline: querySummarizer failed, falling back to truncation: ${describeError(e)}`);
        queryForEmbed = embedSource.slice(-EMBED_CHAR_LIMIT);
      }
    } else {
      queryForEmbed = embedSource.slice(-EMBED_CHAR_LIMIT);
    }
  }
  const embedCall = () => (typeof embeddings.embedQuery === "function"
    ? embeddings.embedQuery(queryForEmbed, embeddingContext)
    : embeddings.embed(queryForEmbed, embeddingContext));
  let vector;
  if (keywordFallback) {
    // 7.21.1: Der Auto-Recall wartet nicht bis zum Ende des Budgets auf den
    // Vektor. Kommt er nicht bis embedDeadlineAt oder scheitert das
    // Embedding, sucht die Pipeline nach Schlüsselwort und jüngsten
    // Einträgen. Der Embedding-Aufruf läuft weiter und füllt den Cache.
    let fallbackReason = null;
    try {
      const pending = Promise.resolve().then(embedCall);
      const waitMs = Number.isFinite(embedDeadlineAt) ? Math.max(0, embedDeadlineAt - Date.now()) : null;
      if (waitMs === null) {
        vector = await pending;
      } else {
        let timer = null;
        const deadline = new Promise((resolve) => { timer = setTimeout(() => resolve(EMBED_DEADLINE), waitMs); });
        try {
          vector = await Promise.race([pending, deadline]);
        } finally {
          if (timer) clearTimeout(timer);
        }
        if (vector === EMBED_DEADLINE) {
          pending.catch((lateError) => logger?.debug?.(`recall-pipeline: late query embedding failed: ${describeError(lateError)}`));
          vector = null;
          fallbackReason = "embed-timeout";
        }
      }
    } catch (embedError) {
      if (isCallerAbort(signal, embedError)) throw embedError;
      logger?.warn?.(`recall-pipeline: query embedding failed, using keyword fallback: ${describeError(embedError)}`);
      vector = null;
      fallbackReason = "embed-error";
    }
    phaseTimer?.end("embedding");
    throwIfAborted(signal, "recall aborted");
    if (fallbackReason) {
      return runKeywordFallbackRecall({
        dbTable, query, now, validAt, topN, deferFinalCap, hardCandidateLimit, recallPolicy, aclCtx, logger, signal, phaseTimer,
        reason: fallbackReason,
        decisionTrace,
      });
    }
  } else {
    vector = await embedCall();
    phaseTimer?.end("embedding");
    throwIfAborted(signal, "recall aborted");
  }

  // Trace setup — kept cheap and entirely optional.
  let trace;
  if (decisionTrace === true) {
    trace = createRecallDecisionTrace({
      query,
      config: {
        recallMinScore,
        topN,
        budget,
        importanceBoost,
      },
    });
  } else if (decisionTrace && typeof decisionTrace === "object") {
    trace = decisionTrace;
  }

  // Canonical results are filled later; declare early so soft-budget fallback can
  // reference them safely even if it triggers before the canonical phase runs.
  let canonicalHits = [];
  // Ob der Scoring-Block unten schon gelaufen ist. Der Notausgang greift an
  // neun Stellen, vier davon VOR dem Scoring — dort muss er die Staerke
  // selbst verrechnen, danach waere es eine Doppelanwendung.
  let scoringApplied = false;

  // 7.20.8: Ergebnis des harten Zeitfilters (nur "intent") für den Merge über
  // Namensräume: { kind, from, to, keptUnfiltered }.
  let temporalFilterOutcome = null;
  // Zusatzfelder des Ergebnisses; ohne recall.lexicalArm nur temporalFilter (wie bisher).
  const temporalFilterField = () => ({
    ...(temporalFilterOutcome ? { temporalFilter: temporalFilterOutcome } : {}),
    ...(lexicalDiagnostics ? { lexical: lexicalDiagnostics } : {}),
  });

  // P8 — soft-budget fallback helper. Returns whatever is safe so far.
  function softBudgetPartial(currentList) {
    const remainingSlots = deferFinalCap
      ? hardCandidateLimit
      : Math.max(0, topN - canonicalHits.length);
    let partial = Array.isArray(currentList) ? currentList : [];
    // Zerfall und Gebrauch gelten auch unter Zeitdruck. Ohne das rangierte
    // der Notausgang allein nach Aehnlichkeit, und eine seit Monaten
    // unbenutzte Zeile stand gleichauf mit einer taeglich gebrauchten —
    // zwei Wege mit zwei Regeln. Vor dem Zuschneiden, damit die Auswahl
    // selbst schon die richtige ist und nicht nur ihre Reihenfolge.
    if (!scoringApplied && partial.length > 0) {
      partial = partial
        .map((r) => ({ ...r, score: r.score + ((r.entry?.memoryStrength ?? 1.0) - 1.0) }))
        .sort((a, b) => b.score - a.score);
    }
    // 7.20.10: auch der Notausgang zeigt kein Echo (er greift gerade bei
    // langsamen Turns) und gewichtet wie der normale Weg.
    partial = applyAutoRecallPolicy(partial, recallPolicy, { trace, logger });
    partial = deferFinalCap
      ? partial.slice(0, remainingSlots)
      : dedupEnabled
        ? dedupResults(partial, remainingSlots, dedupJaccard)
        : partial.slice(0, remainingSlots);
    partial = filterRecallCandidatesByAcl(partial, aclCtx, trace, logger, "soft-budget-acl");
    if (trace) {
      addTraceGuard(trace, {
        name: "soft-budget",
        passed: false,
        // 7.25.3: with the minimum-processing guarantee on, the reason
        // (queue vs. processing) is part of the guard; off keeps the old text.
        reason: phaseTimer?.summary?.()?.softBudgetFallback?.reason
          ? `soft_budget_fallback:${phaseTimer.summary().softBudgetFallback.reason}`
          : "soft_budget_fallback",
        phaseSummary: phaseTimer?.summary(),
      });
    }
    if (retrievalLogger && typeof retrievalLogger === "function") {
      emitRetrievalLedger({
        retrievalLogger,
        logger,
        entry: {
          agentId,
          workspaceKey,
          query,
          resultsCount: partial.length,
          selectedIds: partial.map((r) => r.entry.id),
        },
      });
    }
    if (trace) summarizeTrace(trace);
    return { queryVector: vector, canonical: canonicalHits, memories: partial, trace, ...temporalFilterField() };
  }

  function maybeSoftBudgetFallback(currentList) {
    if (!softBudgetFallback || !phaseTimer) return null;
    if (!phaseTimer.isSoftBudgetExceeded()) return null;
    // 7.25.3: reason (queue vs. processing) is counted and reported on the
    // timer summary; mock timers without the method keep working.
    phaseTimer.noteSoftBudgetFallback?.();
    return softBudgetPartial(currentList);
  }

  // 2. LanceDB Vektorsuche + paralleler Canonical-Start (beide hängen nur an `vector`)
  const canonicalPromise = (canonicalEnabled && workspaceDir)
    ? searchCanonical(
        workspaceDir,
        vector,
        embeddings,
        canonicalMinScore,
        canonicalMaxItems,
        logger,
        embeddingContext,
        { persist: !readOnly, queryText: embedSource },
      ).catch((e) => {
        logger?.warn?.(`recall-pipeline: canonical search failed: ${describeError(e)}`);
        return [];
      })
    : null;
  phaseTimer?.start("vector_search");
  const fetchLimit = validAt == null
    ? Math.min(
        hardCandidateLimit,
        Math.max(
          topN,
          normalizedCandidateTopK,
          reranker ? normalizeRecallLimit(rerankCandidates, 0) : 0,
          adaptiveWidthOn ? adaptiveWidthConfig.maxExpandedMemories : 0,
        ),
      )
    : hardCandidateLimit;
  // Rows the origin rules withhold take none of the `fetchLimit` places.
  const searchLimit = originGate ? hardCandidateLimit : fetchLimit;
  const toCandidates = (found) => {
    // An older version of an id can match better. It must not be shown or take a place.
    const candidates = newestRows(found, (row) => isUsableRow(row, aclCtx, now, validAt)).map(r => ({
      entry: projectRecallEntry(r),
      score: distanceToScore(r._distance),
      source: "vector",
    }));
    if (!originGate) return candidates;
    let places = fetchLimit;
    return candidates.filter(({ entry }) => places > 0 && (originGate.withholds(entry) || places-- > 0));
  };
  let rows = [];
  try {
    rows = await runVectorSearchWithValidTimeFallback({
      dbTable,
      vector,
      validAt,
      fetchLimit: searchLimit,
      logger,
      timeoutLabel: "recall-pipeline.vectorSearch",
      signal,
    });
  } catch (e) {
    if (e?.code === "ETIMEOUT") {
      if (strictReadErrors) throw e;
      logger?.warn?.(`recall-pipeline: vectorSearch timed out, treating as empty: ${describeError(e)}`);
    } else {
      throw e;
    }
  }
  let results = toCandidates(rows).filter(r => r.score >= recallMinScore);
  results = filterRecallCandidatesByLifecycle(results, now, trace, validAt);
  results = filterRecallCandidatesByAcl(results, aclCtx, trace, logger, "initial-acl");
  phaseTimer?.end("vector_search");
  const vectorSearchFallback = maybeSoftBudgetFallback(results);
  if (vectorSearchFallback) return vectorSearchFallback;

  if (trace) {
    for (const r of results) {
      addTraceCandidate(trace, {
        id: r.entry.id,
        source: "vector",
        score: r.score,
        vectorScore: r.score,
        summary: r.entry.summary || r.entry.text,
        category: r.entry.category,
        status: r.entry.status,
      });
    }
  }

  // 2.3 Query-Verfeinerung — wenn erste Suche zu schlecht/keine Treffer, zweite Suche mit erweiterter Query
  phaseTimer?.start("query_refinement");
  if (queryRefinerEnabled && shouldRefineQuery(results, recallMinScore)) {
    const refinedQueryText = refineQuery(query, results);
    logger?.info?.(`recall-pipeline: query refinement triggered "${describeText(query)}" → "${describeText(refinedQueryText)}"`);
    try {
      const refinedEmbed = typeof embeddings.embedQuery === "function"
        ? await embeddings.embedQuery(refinedQueryText, embeddingContext)
        : await embeddings.embed(refinedQueryText, embeddingContext);
      let refinedRows = [];
      try {
        refinedRows = await runVectorSearchWithValidTimeFallback({
          dbTable,
          vector: refinedEmbed,
          validAt,
          fetchLimit: searchLimit,
          logger,
          timeoutLabel: "recall-pipeline.vectorSearch.refined",
          signal,
        });
      } catch (e) {
        if (e?.code === "ETIMEOUT") {
          if (strictReadErrors) throw e;
          logger?.warn?.(`recall-pipeline: refined vectorSearch timed out, treating as empty: ${describeError(e)}`);
        } else {
          throw e;
        }
      }
      const refinedResults = toCandidates(refinedRows).filter(r => r.score >= recallMinScore);
      const liveRefinedResults = filterRecallCandidatesByLifecycle(refinedResults, now, trace, validAt);
      const authorizedRefinedResults = filterRecallCandidatesByAcl(
        liveRefinedResults,
        aclCtx,
        trace,
        logger,
        "refined-acl",
      );

      // Kombiniere beide Result-Sets, dedupliziert nach ID (besserer Score gewinnt)
      const combinedMap = new Map();
      for (const r of results) {
        combinedMap.set(r.entry.id, r);
      }
      for (const r of authorizedRefinedResults) {
        const existing = combinedMap.get(r.entry.id);
        const newer = existing && rowVersionDifference(r.entry, existing.entry)?.order;
        if (!existing || newer > 0 || (!newer && r.score > existing.score)) {
          combinedMap.set(r.entry.id, r);
        }
      }
      results = Array.from(combinedMap.values()).sort((a, b) => b.score - a.score);
      logger?.info?.(`recall-pipeline: refinement combined ${results.length} unique results (original ${results.length - authorizedRefinedResults.length + (authorizedRefinedResults.length > 0 ? 0 : 0)} + refined)`);
      if (trace) {
        addTraceGuard(trace, {
          name: "query-refinement",
          passed: true,
          reason: `refinement triggered; merged ${results.length} unique results`,
        });
      }
    } catch (e) {
      if (strictReadErrors && e?.code === "ETIMEOUT") throw e;
      logger?.warn?.(`recall-pipeline: query refinement failed, keeping original results: ${describeError(e)}`);
    }
  }
  phaseTimer?.end("query_refinement");
  const refinementFallback = maybeSoftBudgetFallback(results);
  if (refinementFallback) return refinementFallback;

  // 2.4 Volltext-Arm (recall.lexicalArm): nach der Vektorsuche, vor Zeitfilter
  // und Scoring. "on" ändert nur, welche Zeilen die fetchLimit Plätze belegen
  // (der Reranker sieht sie dann); "shadow" meldet nur, was dazugekommen wäre.
  if (lexicalTask) {
    phaseTimer?.start("lexical_arm");
    const outcome = await finishLexicalArm(lexicalTask, {
      queryVector: vector,
      vectorResults: results,
      limit: fetchLimit,
      config: lexicalConfig,
      sameMessage: isSameMessage,
      logger,
      hasReranker: Boolean(reranker),
    });
    phaseTimer?.end("lexical_arm");
    throwIfAborted(signal, "recall aborted");
    lexicalDiagnostics = outcome.diagnostics;
    const d = lexicalDiagnostics;
    logger?.info?.(`recall-pipeline: lexical arm mode=${d.mode} fusion=${d.fusion} terms=${d.terms} hits=${d.hits} gated=${d.gated} list=${d.list.length} added=${d.added.length} displaced=${d.displaced.length} ms=${d.ms}${d.timedOut ? " timed-out" : ""}${d.skipped ? ` skipped=${d.skipped}` : ""}${d.error ? " error" : ""}`);
    if (lexicalConfig.mode === "on") {
      results = outcome.results;
      if (trace) {
        for (const r of results) {
          if (r.retrievalArm !== "lexical") continue;
          addTraceCandidate(trace, {
            id: r.entry.id,
            source: "vector",
            score: r.score,
            vectorScore: r.score,
            summary: r.entry.summary || r.entry.text,
            category: r.entry.category,
            status: r.entry.status,
          });
        }
      }
    }
    if (trace) {
      addTraceGuard(trace, {
        name: "lexical-arm",
        passed: !d.timedOut && !d.error,
        reason: `${d.mode}: added ${d.added.length}, displaced ${d.displaced.length}${d.timedOut ? ", timed out" : ""}${d.skipped ? `, skipped (${d.skipped})` : ""}`,
      });
    }
    const lexicalFallback = maybeSoftBudgetFallback(results);
    if (lexicalFallback) return lexicalFallback;
  }

  // 2.4b Scope-Zweitarm (recall.scopeArm, default off): deterministische
  // Scope-Nachladung vor Reranking/Scoring, ACL-gefiltert, kein LLM.
  const scopeArmConfig = scopeArm ? normalizeScopeArmConfig(scopeArm) : null;
  if (scopeArmConfig?.enabled && results.length > 0) {
    phaseTimer?.start("scope_arm");
    const scopeOut = await runScopeArm({
      dbTable,
      seedResults: results,
      query,
      vector,
      config: scopeArmConfig,
      aclCtx,
      now,
      validAt,
      signal,
      logger,
    });
    phaseTimer?.end("scope_arm");
    throwIfAborted(signal, "recall aborted");
    if (scopeOut.added.length > 0) {
      const cap = Math.max(hardCandidateLimit, fetchLimit);
      results = mergeScopeArmResults(results, scopeOut.added, cap);
      logger?.info?.(`recall-pipeline: scope arm added ${scopeOut.added.length} candidate(s) across ${scopeOut.scopes.length} scope(s)`);
      if (trace) {
        addTraceGuard(trace, {
          name: "scope-arm",
          passed: true,
          reason: `added ${scopeOut.added.length} candidate(s) from ${scopeOut.scopes.length} scope(s)`,
        });
      }
    }
    const scopeArmFallback = maybeSoftBudgetFallback(results);
    if (scopeArmFallback) return scopeArmFallback;
  }

  // 2.5 Temporal Reasoning — wenn der Query einen Zeit-Anchor enthält, vor dem
  // Boost/Rerank filtern, damit weniger Kandidaten die teuren Schritte durchlaufen.
  phaseTimer?.start("temporal");
  // An explicit validAt is the authoritative Valid-Time selector. The legacy
  // query parser filters on System-Time createdAt and would otherwise apply a
  // second, contradictory year filter to historically valid rows.
  // Mit dem now der Pipeline, nicht der Systemzeit: Recall mit festem now
  // (Messstand, Wiederholung, Tests) lag sonst im falschen Zeitfenster.
  // 7.20.8: createdAt ist die Gesprächszeit. Hart gefiltert wird nur, wenn die
  // Anfrage nach ihr fragt („was haben wir gestern besprochen“); Ereigniszeit,
  // Kalenderangaben und Anker filtern nicht (Messstand: LOCOMO +3/−0, LME
  // +2/−0 ohne Filter; in Produktion war der Schnitt nur bei ~1 % berechtigt).
  const temporalMode = normalizeTemporalFilterMode(temporalFilterMode);
  // "legacy": 7.20.7 unverändert — nur für den A/B-Vergleich im Messstand.
  const temporal = validAt == null && temporalMode === "legacy" ? parseTemporalLegacy(query, now) : null;
  if (temporal && results.length > 0) {
    if (temporal.type === "anchor") {
      try {
        const resolved = await temporalRangeFromAnchor(
          temporal.referenceQuery,
          dbTable,
          embeddings,
          { strictReadErrors, embeddingContext, logger },
        );
        if (resolved) {
          const beforeIds = new Set(results.map(r => r.entry.id));
          const before = results.length;
          const safe = applyTemporalFilterSafe(results, resolved);
          results = safe.results;
          if (safe.dropped) {
            logger?.info?.(`recall-pipeline: temporal anchor "${describeText(temporal.referenceQuery)}" would remove all ${before} results — kept unfiltered`);
          } else {
            logger?.info?.(`recall-pipeline: temporal anchor "${describeText(temporal.referenceQuery)}" resolved to range (${before} → ${results.length})`);
          }
          traceTemporalRejections(trace, beforeIds, before, results, "outside resolved temporal range");
        }
      } catch (e) {
        if (strictReadErrors) throw e;
        logger?.warn?.(`recall-pipeline: temporal anchor resolution failed: ${describeError(e)}`);
      }
    } else {
      const beforeIds = new Set(results.map(r => r.entry.id));
      const before = results.length;
      const safe = applyTemporalFilterSafe(results, temporal);
      results = safe.results;
      if (safe.dropped) {
        // 7.12.41: Bernd 10.09.2026 21:42 — „bis heute" → Fenster „heute" → 39 → 0.
        logger?.info?.(`recall-pipeline: temporal filter would remove all ${before} results — kept unfiltered`);
      } else if (before !== results.length) {
        logger?.info?.(`recall-pipeline: temporal filter applied (${before} → ${results.length})`);
      }
      traceTemporalRejections(trace, beforeIds, before, results, "outside temporal range");
    }
  }
  // "intent": kein Anker-Lookup, kein Anfragetext im Log.
  let intent = null;
  if (validAt == null && temporalMode === "intent" && results.length > 0) {
    try {
      intent = classifyTemporalQuery(query, now, { timeZone: timeZone?.trim() || undefined });
    } catch (e) {
      // Der Klassifikator darf den Recall nie blockieren: dann eben ungefiltert.
      logger?.warn?.(`recall-pipeline: temporal classification failed, recall unfiltered: ${describeError(e)}`);
    }
  }
  if (intent?.mode === "hard") {
    const beforeIds = new Set(results.map(r => r.entry.id));
    const before = results.length;
    const safe = applyTemporalFilterSafe(results, { type: "range", from: intent.range.from, to: intent.range.to });
    results = safe.results;
    temporalFilterOutcome = { kind: intent.kind, from: intent.range.from, to: intent.range.to, keptUnfiltered: safe.dropped };
    if (safe.dropped) {
      logger?.info?.(`recall-pipeline: temporal filter would remove all ${before} results — kept unfiltered kind=${intent.kind}`);
    } else if (before !== results.length) {
      logger?.info?.(`recall-pipeline: temporal filter applied (${before} → ${results.length}) kind=${intent.kind}`);
    }
    traceTemporalRejections(trace, beforeIds, before, results, "outside temporal range");
  } else if (intent) {
    // Gegenprobe ohne zweiten Parser: wie viele Kandidaten lägen im Fenster.
    const inWindow = intent.range
      ? `, inWindow ${applyTemporalFilter(results, { type: "range", from: intent.range.from, to: intent.range.to }).length}/${results.length}`
      : "";
    logger?.info?.(`recall-pipeline: temporal phrase not used as filter (kind=${intent.kind}, reason=${intent.reason}${inWindow})`);
  }
  phaseTimer?.end("temporal");
  const temporalFallback = maybeSoftBudgetFallback(results);
  if (temporalFallback) return temporalFallback;

  // 3. Canonical-First (wurde parallel zu vector_search gestartet)
  phaseTimer?.start("canonical");
  canonicalHits = canonicalPromise ? await canonicalPromise : [];
  if (trace) {
    for (const hit of canonicalHits) {
      addTraceCandidate(trace, {
        id: `canonical:${textPreview(hit.heading, 40)}`,
        source: "canonical",
        score: hit.score,
        summary: hit.heading,
      });
      addTraceDecision(trace, {
        memoryId: `canonical:${textPreview(hit.heading, 40)}`,
        action: "inclusion",
        stage: "canonical",
        reason: "canonical KNOWLEDGE.md hit",
        finalScore: hit.score,
      });
    }
  }
  phaseTimer?.end("canonical");
  const canonicalFallback = maybeSoftBudgetFallback(results);
  if (canonicalFallback) return canonicalFallback;

  // 4. Single-Pass-Scoring: Emotional-, Strength- und Epistemic-Boost werden
  // in EINEM map + EINEM sort kombiniert statt in separaten map+sort-
  // Durchläufen (das Endergebnis ist identisch, da nur der finale Sort die
  // Reihenfolge bestimmt).
  phaseTimer?.start("scoring");
  let boosted = results;
  if (results.length > 0) {
    // 4a. Importance-Boost entfernt (19.09.2026): Bedeutung fließt seither
    // über die Kodierungs-Halbwertszeit in memoryStrength ein statt als
    // zweiter additiver Term hier. `applyImportance` bleibt fest auf false,
    // damit die Trace-Beschriftung unten ("boostParts") ohne weitere
    // Änderung korrekt bleibt.
    const applyImportance = false;
    boosted = results.map((r) => {
      let score = r.score;

      // 4b. Emotional boost — clamped to +/-10% so it acts as a tie-breaker
      if (emotionalState) {
        const rawValence = r.entry.emotionalValence;
        const valence = typeof rawValence === "string"
          ? deserializeEmotionalValence(rawValence)
          : (rawValence || {});
        // deserializeEmotionalValence liefert nur die 7 Dimensionen — die
        // gespeicherte Intensität separat anhängen, damit der Intensitäts-Term
        // in computeRecallBoost greift.
        if (valence && typeof valence === "object" && valence.emotionalIntensity === undefined) {
          valence.emotionalIntensity = r.entry.emotionalIntensity ?? 0;
        }
        const factor = emotionalState.computeRecallBoost(valence, r.entry.importance);
        score *= Math.min(Math.max(factor, 0.9), 1.1);
      }

      // 4c. Memory strength boost — additive minor nudge
      score += (r.entry.memoryStrength ?? 1.0) - 1.0;

      // 4d. Epistemic-status boost — additive, small (+/-0.4 max at the
      // extremes). Uses epistemicScoreBoost(), NOT normalizeEpistemicStatus(),
      // because scoring must treat legacy/absent as neutral (0), never as
      // "untrusted" — that fail-closed resolution is reserved for the
      // exclusion/legality checks (isRecallEntryLive above, transition
      // matrix), not for scoring existing legacy rows (see plan §4e).
      score += epistemicScoreBoost(r.entry.epistemicStatus);

      // 4e. Optionaler gedeckelter bi-temporaler Soft-Boost (+0.05..+0.08) für nicht-harte intent.range
      const softBoostVal = Number.isFinite(Number(temporalSoftBoost))
        ? Math.min(0.08, Math.max(0, Number(temporalSoftBoost)))
        : 0;
      if (softBoostVal > 0 && intent && intent.mode !== "hard" && intent.range) {
        const ts = toObservedAtMs(r.entry.createdAt);
        const vf = Number(r.entry.validFrom || 0);
        const vu = Number(r.entry.validUntil || 0);
        const inCreatedRange = Number.isFinite(ts) && ts >= intent.range.from && ts <= intent.range.to;
        const inValidRange = (vf > 0 || vu > 0)
          && (vf === 0 || vf <= intent.range.to)
          && (vu === 0 || vu > intent.range.from);
        if (inCreatedRange || inValidRange) {
          score += softBoostVal;
        }
      }

      // Die reine Vektorrelevanz bleibt fuer den Rueckfallweg ohne Reranker.
      return { ...r, vectorScore: Number.isFinite(r.vectorScore) ? r.vectorScore : r.score, score };
    });
    boosted.sort((a, b) => b.score - a.score);
    if (trace) {
      const boostParts = [];
      if (applyImportance) boostParts.push("importance");
      if (emotionalState) boostParts.push("emotion");
      boostParts.push("strength");
      boostParts.push("epistemic");
      addTraceGuard(trace, {
        name: "score-recompute",
        passed: true,
        reason: `${boostParts.join("/")} re-scoring applied`,
      });
      for (const r of boosted) {
        addTraceDecision(trace, {
          memoryId: r.entry.id,
          action: "inclusion",
          stage: "score-recompute",
          reason: "re-scored",
          finalScore: r.score,
        });
      }
    }
  }

    // 4.5 Statusfilter — Vector-Results bereits gefiltert, hier nur expliziter Check
  // (sicherstellen, dass keine superseded/tombstoned durchgerutscht sind)
  boosted = filterRecallCandidatesByLifecycle(boosted, now, trace, validAt);
  scoringApplied = true;
  phaseTimer?.end("scoring");
  const scoringFallback = maybeSoftBudgetFallback(boosted);
  if (scoringFallback) return scoringFallback;

  // 4.6 Assoziativer Spread (Memory-Graph)
  phaseTimer?.start("graph");
  let graphMetricsData = null;
  let authorizedGraphRows = null;
  if (associativeEnabled && graphEdges.length > 0 && boosted.length > 0) {
    const graphStart = Date.now();
    let authorizedGraphEdges = null;
    try {
      const authOutcome = await authorizeGraphEdges({
        dbTable,
        graphEdges,
        seedResults: boosted,
        graphConfig,
        aclCtx,
        decisionTrace: trace,
        logger,
        strictReadErrors,
        now,
        validAt,
        neoStore: neoStore ?? graphConfig?.neoStore ?? null,
      });
      authorizedGraphEdges = authOutcome.edges;
      authorizedGraphRows = authOutcome.rowsById;
    } catch (e) {
      if (strictReadErrors) {
        phaseTimer?.end("graph");
        throw e;
      }
      logger?.warn?.(`recall-pipeline: graph endpoint authorization failed: ${describeError(e)}`);
    }
    if (authorizedGraphEdges) {
      try {
        const indexEnabled = graphConfig?.graphIndex?.enabled !== false;
        const graphInput = indexEnabled
          ? queryGraphIndex(buildGraphIndex(authorizedGraphEdges))
          : authorizedGraphEdges;
        const { adjacency } = readGraph(graphInput);
        const associative = traverseGraph(boosted, adjacency, graphConfig, trace);
        const metrics = createGraphMetrics();
        metrics.computeDegreeStats(adjacency);
        metrics.traversalVisitedNodes = associative.length;
        metrics.associativeResultsAdded = associative.length;
        metrics.recallLatencyMs = Date.now() - graphStart;
        boosted = mergeAssociativeResults(
          boosted,
          associative,
          deferFinalCap ? hardCandidateLimit : Math.max(topN * 3, 20),
          trace,
        );
        logger?.info?.(`recall-pipeline: associative spread added ${associative.length} memories in ${metrics.recallLatencyMs}ms`);
        graphMetricsData = metrics;
      } catch (e) {
        logger?.warn?.(`recall-pipeline: associative spread failed: ${describeError(e)}`);
      }
    }
  }
  phaseTimer?.end("graph");
  const graphFallback = maybeSoftBudgetFallback(boosted);
  if (graphFallback) return graphFallback;

  // Persist graph recall metrics
  if (graphMetricsData && workspaceDir && !readOnly) {
    try {
      await recordGraphRecallMetrics(workspaceDir, {
        edgesTotal: graphEdges.length,
        recallLatencyMs: graphMetricsData.recallLatencyMs,
        associativeResultsAdded: graphMetricsData.associativeResultsAdded,
        traversalVisitedNodes: graphMetricsData.traversalVisitedNodes,
      });
    } catch (err) { safeWarn(logger, "recordGraphRecallMetrics", err); }
  }

  // 4.7 Graph-only Hydration — graph-basierte Treffer aus LanceDB nachladen
  // und gegen den Query-Vektor revalidieren (K1-01).
  phaseTimer?.start("graph_hydration");
  boosted = await hydrateGraphResults(dbTable, boosted, logger, {
    queryVector: vector,
    embeddings,
    graphConfig,
    decisionTrace: trace,
    strictReadErrors,
    aclCtx,
    embeddingContext,
    now,
    validAt,
    prefetchedRowsById: authorizedGraphRows,
  });
  phaseTimer?.end("graph_hydration");
  const hydrationFallback = maybeSoftBudgetFallback(boosted);
  if (hydrationFallback) return hydrationFallback;

  // 4.8 Recall budget — enforce tier caps before final dedup/rerank.
  // Canonical items are kept separate; episodic/associative share the remaining slots.
  const budgetFallback = maybeSoftBudgetFallback(boosted);
  if (budgetFallback) return budgetFallback;

  // 5. Provider-aware Rerank (optional) — mit Timeout und Fallback-Kontrolle
  phaseTimer?.start("rerank");
  // Last provider boundary: applies equally to the base reranker and optional adapters.
  boosted = filterRecallCandidatesByAcl(boosted, aclCtx, trace, logger, "provider-acl");
  let ordered = boosted;
  let rerankApplied = false;
  // 7.20.10: Mit Auto-Recall-Regeln behält der Rerank alle Kandidaten; die
  // Regeln entfernen Echos erst danach, und Nachrücker brauchen Platz.
  const keepAllRanked = deferFinalCap || Boolean(recallPolicy) || adaptiveWidthOn;
  const rerankStats = { calls: 0, documents: 0, chars: 0, tail: false, tailAttempted: false, tailSkipped: "", failed: false, reported: false, excerptMax: 0, docLimit: 0 };
  if (reranker && boosted.length > 1) {
    let rerankFallback = false;
    const reportRerankInput = () => {
      if (rerankStats.calls <= 0 || rerankStats.reported) return;
      rerankStats.reported = true;
      const tailState = rerankStats.tail ? "true" : (rerankStats.tailAttempted ? "failed" : (rerankStats.tailSkipped ? `skipped:${rerankStats.tailSkipped}` : "false"));
      const summary = `documents=${rerankStats.documents} chars=${rerankStats.chars} calls=${rerankStats.calls} tail=${tailState} failed=${rerankStats.failed} excerptMax=${rerankStats.excerptMax} docLimit=${rerankStats.docLimit} candidates=${boosted.length}`;
      logger?.info?.(`recall-pipeline: rerank input ${summary}`);
      if (trace) addTraceGuard(trace, { name: "rerank-input", passed: true, reason: summary });
      phaseTimer?.annotate?.("rerankInput", {
        documents: rerankStats.documents,
        chars: rerankStats.chars,
        calls: rerankStats.calls,
        tail: rerankStats.tail,
        failed: rerankStats.failed,
        excerptMax: rerankStats.excerptMax,
      });
    };
    try {
      const rerankCap = normalizeRecallLimit(rerankCandidates, 0);
      // 7.25.3: the first call is bounded by rerankCap exactly as with the
      // switch off. The adaptive tail beyond it is reranked in a second call
      // only when the decision needs it (see `tailNeeded` below).
      const stage1Target = Math.max(topN, rerankCap);
      const fullTarget = adaptiveWidthOn
        ? Math.max(topN, rerankCap, adaptiveWidthConfig.maxExpandedMemories)
        : stage1Target;
      // The scope arm keeps a bounded number of reserved slots in the first
      // call (selectRerankInput); without it this is the plain prefix.
      const rerankInput = rerankCap > 0
        ? selectRerankInput(boosted, stage1Target, scopeArmConfig?.enabled ? SCOPE_ARM_RERANK_RESERVE : 0)
        : boosted;
      // With reserved scope slots the first-stage input is no longer a prefix
      // of `boosted`; the adaptive tail takes the candidates not yet reranked.
      const stage1Members = new Set(rerankInput);
      const notInStage1 = boosted.filter((item) => !stage1Members.has(item));
      const providerDocLimit = rerankerDocCharLimit(reranker, query, logger);
      rerankStats.excerptMax = providerDocLimit > 0
        ? Math.min(RERANK_EXCERPT_MAX_CHARS, providerDocLimit)
        : RERANK_EXCERPT_MAX_CHARS;
      rerankStats.docLimit = providerDocLimit;
      const buildDocs = (items) => items.map(({ entry }) => {
        const hasLongerText = typeof entry.text === "string" && typeof entry.summary === "string"
          && entry.text.length > entry.summary.length && entry.text.length > 400;
        if (hasLongerText) {
          return rerankerDocumentText(entry, entry.text, rerankerGroupHeader, summaryMaxWords, query, rerankStats.excerptMax);
        }
        const summary = entry.summary && rerankerDocumentText(entry, entry.summary, rerankerGroupHeader);
        return summary || rerankerDocumentText(entry, entry.text || "", rerankerGroupHeader, summaryMaxWords, query, rerankStats.excerptMax);
      });
      const rerankLimit = keepAllRanked
        ? hardCandidateLimit
        : Math.max(topN, dedupEnabled ? topN * 2 : topN);
      const callReranker = async (docList, items, timeoutMs = rerankerTimeoutMs) => {
        const rerankAbort = rerankSignal(signal, timeoutMs);
        rerankStats.calls += 1;
        rerankStats.documents += docList.length;
        for (const doc of docList) {
          rerankStats.chars += providerDocLimit > 0 ? Math.min(doc.length, providerDocLimit) : doc.length;
        }
        let result;
        try {
          // "One timeout owner" means one timer, not no bound: a provider that
          // ignores its own signal is still cut off here, on the SAME
          // `rerankAbort` signal the provider was given — no second timer.
          result = await raceAbort(
            reranker.rerank(query, docList, rerankLimit, rerankAbort ? { signal: rerankAbort } : undefined),
            rerankAbort,
            "reranker timeout",
          );
        } catch (rerankError) {
          throwIfAborted(signal, "recall aborted");
          if (rerankAbort?.aborted) throw new Error("reranker timeout");
          throw rerankError;
        }
        const seen = new Set();
        return Array.isArray(result)
          ? result.filter(r => Number.isInteger(r?.index) && r.index >= 0 && r.index < items.length
            && !seen.has(r.index) && seen.add(r.index))
          : [];
      };
      const docs = buildDocs(rerankInput);
      const stage1Started = Date.now();
      const validRanked = await callReranker(docs, rerankInput);
      const stage1Ms = Date.now() - stage1Started;
      const hasProvidedScore = (r) => Number.isFinite(r?.relevance_score ?? r?.score);
      if (validRanked.length === 0 && reranker.emptyResultIsValid === true) {
        ordered = [];
      } else if (validRanked.length === 0) {
        rerankFallback = true;
        logger?.warn?.("recall-pipeline: reranker returned no valid indices, falling back to relevance order");
        ordered = relevanceFallbackOrder(boosted).slice(0, keepAllRanked ? hardCandidateLimit : topN);
      } else {
        let scored = validRanked.map((r, position) => ({
          item: rerankInput[r.index],
          score: rerankScoreOf(r, position, validRanked.length),
        }));
        if (adaptiveWidthOn && rerankCap > 0 && fullTarget > rerankInput.length && notInStage1.length > 0) {
          // Does the widening decision need scores beyond the cap? Only when
          // the tail is still above its floor at the last reranked position
          // (or there is no tail yet): then more candidates may qualify.
          let ceilingProbe = Infinity;
          const stage1Ordered = scored.map(({ item, score }) => {
            ceilingProbe = Math.min(ceilingProbe, score);
            return { ...item, rerankScore: ceilingProbe };
          });
          const probe = evaluateAdaptiveRecallWidth(stage1Ordered, topN, {
            ...adaptiveWidthConfig, mode: "on", minQualifyingTailCount: 1,
          });
          // With auto-recall rules the policy runs after the rerank and may drop
          // echoes or reweight, so the raw first-stage probe is only an
          // approximation: keep the full tail whenever it is available.
          const tailNeeded = Boolean(recallPolicy)
            || probe.reason === "no-tail-candidates"
            || (probe.triggered && probe.qualifyingTailCount >= stage1Ordered.length - topN);
          // The second call has its own timeout; skip it when the first call
          // already used more than half of the budget (worst case stays ~1.5x).
          // It is also skipped once the recall's soft budget is spent.
          const softBudgetSpent = phaseTimer?.isSoftBudgetExceeded?.() === true;
          const tailAffordable = !softBudgetSpent && !(rerankerTimeoutMs > 0 && stage1Ms > rerankerTimeoutMs / 2);
          if (tailNeeded && !tailAffordable) {
            rerankStats.tailSkipped = "timeout-budget";
          } else if (tailNeeded) {
            const tailInput = notInStage1.slice(0, fullTarget - rerankInput.length);
            rerankStats.tailAttempted = true;
            try {
              // The tail call never outlives the soft deadline of the recall.
              const softDeadline = Number(phaseTimer?.softDeadlineAt?.());
              const remainingMs = Number.isFinite(softDeadline) && softDeadline > 0 ? Math.max(1, softDeadline - Date.now()) : Infinity;
              const tailTimeoutMs = rerankerTimeoutMs > 0 ? Math.min(rerankerTimeoutMs, remainingMs) : remainingMs;
              const tailRanked = await callReranker(buildDocs(tailInput), tailInput, Number.isFinite(tailTimeoutMs) ? tailTimeoutMs : rerankerTimeoutMs);
              rerankStats.tail = true;
              const tailScored = tailRanked.map((r, position) => ({
                item: tailInput[r.index],
                score: rerankScoreOf(r, position, tailRanked.length),
              }));
              if (validRanked.every(hasProvidedScore) && tailRanked.every(hasProvidedScore)) {
                // Stable sort: on equal scores the first-stage entry stays ahead.
                scored = [...scored, ...tailScored].sort((x, y) => y.score - x.score);
              } else {
                // Positional substitute scores are only meaningful within one
                // call: append the tail behind the first stage instead of mixing.
                scored = [...scored, ...tailScored];
              }
            } catch (tailError) {
              throwIfAborted(signal, "recall aborted");
              safeWarn(logger, "recall-pipeline.tail rerank failed, keeping the first-stage ranking", tailError);
            }
          }
        }
        let ceiling = Infinity;
        ordered = scored.map(({ item, score }) => {
          ceiling = Math.min(ceiling, score);
          return { ...item, rerankScore: ceiling };
        });
        rerankApplied = true;
      }
    } catch (e) {
      rerankStats.failed = true;
      reportRerankInput();
      throwIfAborted(signal, "recall aborted");
      rerankFallback = true;
      if (rerankerFallbackOnError) {
        logger?.warn?.(`recall-pipeline: rerank failed/timeout, falling back to relevance order: ${describeError(e)}`);
        ordered = relevanceFallbackOrder(boosted).slice(0, keepAllRanked ? hardCandidateLimit : topN);
      } else {
        throw e;
      }
    }
    reportRerankInput();
    if (rerankFallback && trace) {
      addTraceGuard(trace, {
        name: "rerank",
        passed: false,
        reason: "reranker returned no valid indices or threw; falling back to relevance-ordered topN",
      });
    }
  } else if (reranker && boosted.length === 1) {
    // Ein einzelner Kandidat wird nicht gerankt. Damit er bei einem Ausfall in
    // anderen Namensraeumen auf derselben Skala liegt wie deren Rueckfall-
    // Ergebnis, traegt auch er die Relevanz als score (7.20.6-Review).
    ordered = relevanceFallbackOrder(boosted);
  }
  phaseTimer?.end("rerank");
  const rerankFallbackSoft = maybeSoftBudgetFallback(ordered);
  if (rerankFallbackSoft) return rerankFallbackSoft;

  // 6. Inter-Result-Dedup (Slot-Aufteilung: canonical priorisiert)
  // 5b. Budget-Kappung — NACH dem Reranking.
  //
  // Bis zum 20.09.2026 stand dieser Block VOR dem Rerank (Zeile 2012). Der
  // Reranker durfte damit nur umsortieren, was die Kappung uebrig liess, und
  // konnte eine Zeile von Platz 16 nicht mehr hereinholen — obwohl genau das
  // seine Aufgabe ist. Gemessen an 80 Benchmark-Fragen mit verfehltem Beleg:
  // Kappung nach dem Rerank findet 65 davon (81 %), Kappung davor 11 (14 %).
  //
  // Produktiv lief bereits die bessere Variante, weil index.js:882
  // `deferFinalCap: true` setzt und selbst kappt; jeder Direktaufruf bekam
  // stillschweigend die schwaechere. Die Kappung zu verschieben statt nur die
  // Vorgabe umzudrehen haelt den Vertrag der Funktion intakt: sie liefert
  // weiterhin hoechstens topN, und kein Aufrufer muss etwas aendern.
  // 5a. Small-to-Big: Teilstuecke durch ihre ganze Nachricht ersetzen, bevor
  // Budget und Entdopplung Plaetze vergeben. Gemessen an 100 LongMemEval-
  // Fragen mit Jev-Aufteilung: ohne diesen Schritt trugen die 15 Plaetze im
  // Schnitt nur 10 verschiedene Nachrichten.
  if (chunkSmallToBig && ordered.length > 0) {
    phaseTimer?.start("small_to_big");
    ordered = await expandChunkPartsToWholes(ordered, dbTable, { logger, aclCtx, now, validAt, strictReadErrors });
    phaseTimer?.end("small_to_big");
  }

  // 5a2. Auto-Recall-Regeln (7.20.10): Echos raus, Qualitätsgewicht, neu
  // sortiert — nach Rerank und Small-to-Big (das eingesetzte Ganze wird
  // geprüft), vor Budget und Endkappung, damit Nachrücker die Plätze füllen.
  if (recallPolicy) {
    ordered = applyAutoRecallPolicy(ordered, recallPolicy, { trace, logger });
    // 7.21.1: Teile desselben Zugs (gleiche sourceTurnId und Rolle) zu einem
    // Eintrag zusammenlegen, damit sie nicht mehrere Plätze belegen.
    if (recallPolicy.mergeTurnParts) ordered = mergeTurnParts(ordered, { logger }).results;
  }

  // Evaluate adaptiveWidth BEFORE applyScopeDisambiguation so raw post-rerank scores are inspected cleanly.
  let adaptiveWidthOutcome = null;
  if (adaptiveWidthConfig?.active && !deferAdaptiveWidth) {
    adaptiveWidthOutcome = evaluateAdaptiveRecallWidth(ordered, topN, adaptiveWidthConfig);
    logger?.info?.(`recall-pipeline: adaptive width mode=${adaptiveWidthOutcome.mode} triggered=${adaptiveWidthOutcome.triggered} widened=${adaptiveWidthOutcome.widened} topN=${topN}->${adaptiveWidthOutcome.effectiveTopN} maxPerGroup=${adaptiveWidthOutcome.effectiveMaxPerGroup} tail=${adaptiveWidthOutcome.qualifyingTailCount} ratio=${adaptiveWidthOutcome.tailRatio.toFixed(3)} reason=${adaptiveWidthOutcome.reason}`);
    if (trace) {
      addTraceGuard(trace, {
        name: "adaptive-width",
        passed: adaptiveWidthOutcome.triggered,
        reason: `${adaptiveWidthOutcome.mode}: ${adaptiveWidthOutcome.reason} (tail=${adaptiveWidthOutcome.qualifyingTailCount}, ratio=${adaptiveWidthOutcome.tailRatio.toFixed(3)}, effectiveTopN=${adaptiveWidthOutcome.effectiveTopN}, maxPerGroup=${adaptiveWidthOutcome.effectiveMaxPerGroup})`,
      });
    }
  }
  if (scopeCfg.enabled) ordered = applyScopeDisambiguation(ordered, query, scopeCfg);
  const effectiveTopN = adaptiveWidthOutcome ? adaptiveWidthOutcome.effectiveTopN : topN;
  const effectiveBudget = adaptiveWidthOutcome?.widened
    ? Math.max(budget, effectiveTopN)
    : budget;
  const effectiveMaxPerGroup = adaptiveWidthOutcome
    ? adaptiveWidthOutcome.effectiveMaxPerGroup
    : DEFAULT_MAX_PER_GROUP;

  phaseTimer?.start("budget");
  if (!deferFinalCap && effectiveBudget > 0 && ordered.length > 0) {
    const beforeBudget = ordered.map(r => r.entry.id);
    // Canonical items are kept separate from vector/graph results and prepended
    // by callers (e.g. index.js). Mixing them here would break the uniform
    // { entry, score, source } shape expected by dedup, ACL, and downstream formatters.
    const budgetResult = applyRecallBudget(ordered, { canonical: [], budget: effectiveBudget, preserveOrder: rerankApplied });
    ordered = budgetResult.selected;
    if (trace) {
      const selectedIds = new Set(ordered.map(r => r.entry.id));
      for (const id of beforeBudget) {
        if (!selectedIds.has(id)) {
          addTraceDecision(trace, {
            memoryId: id,
            action: "rejection",
            stage: "recall-budget",
            reason: "budget cap",
          });
        }
      }
    }
  }
  phaseTimer?.end("budget");

  phaseTimer?.start("dedup");
  const remainingSlots = deferFinalCap
    ? hardCandidateLimit
    : Math.max(0, effectiveTopN - canonicalHits.length);
  const beforeDedup = ordered.map(r => r.entry.id);
  ordered = deferFinalCap
    ? ordered.slice(0, remainingSlots)
    : dedupEnabled
      ? dedupResults(ordered, remainingSlots, dedupJaccard, { maxPerGroup: effectiveMaxPerGroup })
      : ordered.slice(0, remainingSlots);
  if (trace) {
    const afterDedupIds = new Set(ordered.map(r => r.entry.id));
    for (const id of beforeDedup) {
      if (!afterDedupIds.has(id)) {
        addTraceDecision(trace, {
          memoryId: id,
          action: "deduped",
          stage: "jaccard-dedup",
          reason: "duplicate or beyond slot limit",
        });
      }
    }
  }
  phaseTimer?.end("dedup");
  const dedupFallback = maybeSoftBudgetFallback(ordered);
  if (dedupFallback) return dedupFallback;

  // 6.2 Post-Rerank Session-Nachbarschafts-Expansion (recall.neighborExpansion, default off)
  const neighborCfg = neighborExpansion ? normalizeNeighborExpansionConfig(neighborExpansion) : null;
  if (neighborCfg?.enabled && ordered.length > 0) {
    phaseTimer?.start("neighbor_expansion");
    const expanded = await expandSessionNeighbors(ordered, dbTable, {
      config: neighborCfg,
      topN,
      recallPolicy,
      aclCtx,
      now,
      validAt,
      signal,
      logger,
    });
    ordered = expanded.results;
    phaseTimer?.end("neighbor_expansion");
    if (expanded.addedCount > 0) {
      logger?.info?.(`recall-pipeline: neighbor expansion added ${expanded.addedCount} adjacent turn(s) (window=±${neighborCfg.window})`);
      if (trace) {
        addTraceGuard(trace, {
          name: "neighbor-expansion",
          passed: true,
          reason: `added ${expanded.addedCount} neighbor(s) within ±${neighborCfg.window}`,
        });
      }
    }
    const neighborFallback = maybeSoftBudgetFallback(ordered);
    if (neighborFallback) return neighborFallback;
  }

  // 6.5 ACL-Filter — nur erlaubte Memories an den Agent zurückgeben
  phaseTimer?.start("acl");
  ordered = filterRecallCandidatesByAcl(ordered, aclCtx, trace, logger, "acl");
  phaseTimer?.end("acl");
  const aclFallback = maybeSoftBudgetFallback(ordered);
  if (aclFallback) return aclFallback;

  // 7. Retrieval-Ledger — nach finaler Selektion loggen
  phaseTimer?.start("finalize");
  if (retrievalLogger && typeof retrievalLogger === 'function') {
    emitRetrievalLedger({
      retrievalLogger,
      logger,
      entry: {
        agentId,
        workspaceKey,
        query,
        resultsCount: ordered.length,
        selectedIds: ordered.map(r => r.entry.id),
      },
    });
  }

  if (trace) {
    summarizeTrace(trace);
  }
  phaseTimer?.end("finalize");
  return {
    queryVector: vector,
    canonical: canonicalHits,
    memories: ordered,
    trace,
    ...temporalFilterField(),
    ...(adaptiveWidthOutcome ? { adaptiveWidth: adaptiveWidthOutcome } : {}),
  };
}
