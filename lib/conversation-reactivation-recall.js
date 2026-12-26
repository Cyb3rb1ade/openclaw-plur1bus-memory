/**
 * lib/conversation-reactivation-recall.js
 *
 * Conversation Reactivation Recall (CRR) — additive post-recall hook.
 * Runs after normal recall and appends a small <memory-reactivation> block
 * when the conversation appears to resume after an idle gap or compaction.
 *
 * Hard constraints:
 * - additive only (never replaces normal recall)
 * - never writes workspace/memory/tag/graph/semantic-lens data
 * - hard timeout enforced by caller
 * - silent fallback on any error
 */

import { tokenize } from "./text-utils.js";
import { normalizeEpistemicStatus } from "./epistemic-status.js";
import { canUseForAutomation } from "./critical-review.js";
import { renderPromptMemoryAttrs } from "./prompt-memory-fields.js";
import {
  sanitizeMemoryContextAttribute,
  sanitizeMemoryTextForPrompt,
} from "./memory-context-sanitize.js";
import {
  addTraceCandidate,
  addTraceDecision,
  addTraceGuard,
  summarizeTrace,
} from "./recall-decision-trace.js";
import { groupAddressingWeight, originRelation } from "./recall-context.js";
import { chunkGroupKey, isWholeOf, projectRecallEntry } from "./recall-pipeline.js";
import { buildRecallSafetyPreamble, buildValidTimeAttributes } from "./relevant-memory-context.js";
import { buildTemporalProvenance } from "./temporal-provenance.js";
import { escapeMemoryText } from "./neo-arch.js";
import { loadSemanticLensIndex as loadSemanticLensIndexRaw } from "./semantic-lens-index.js";
import { isEmbeddingSpaceStale } from "./embedding-space.js";
import { checkAccess } from "./acl-middleware.js";
import {
  canonicalGraphOwnership,
  filterGraphEdgesForRequest,
  isGraphMemoryLive,
} from "./memory-graph.js";
import { safeDebug } from "./safe-logging.js";
import { withTimeout } from "./with-timeout.js";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describeError } from "./log-redact.js";

const DEFAULT_IDLE_THRESHOLD_MS = 45 * 60 * 1000;
const DEFAULT_COOLDOWN_MS = 30 * 60 * 1000;
const DEFAULT_TIMEOUT_MS = 50;
const DEFAULT_FADED_THRESHOLD = 0.25;

// Tokens that are too generic to serve as evidence of thematic overlap.
// Associations may suggest; direct evidence must assert.
const GENERIC_TOKENS = new Set([
  "api", "project", "memory", "recall", "test", "user", "bot", "agent", "openclaw", "plur1bus",
]);

const MIN_SIGNIFICANT_OVERLAP = 2;

// Hard safety caps — config values cannot exceed these.
const HARD_MAX_REACTIVATION_MEMORIES = 3;
const HARD_MAX_FADED_REACTIVATION_MEMORIES = 1;
const HARD_MAX_OPEN_THREADS = 3;
const HARD_MAX_COMMUNITIES = 2;

// Hydration budget for community candidates that are not already present in the
// semantic-lens memoryMap. This keeps CRR under its tight caller timeout and
// prevents a large remote index from triggering a flood of DB lookups.
const MAX_COMMUNITY_HYDRATIONS = 6;

// Faded candidates of the lens index, read with one query. The read gives up
// this long before the caller's deadline, so that the memories selected until
// then still reach the prompt.
const MAX_FADED_HYDRATIONS = 12;
const FADED_READ_RESERVE_MS = 20;

const OPEN_THREAD_CATEGORIES = new Set(["project", "plan", "goal", "task", "decision"]);

const EMPTY_WORKSPACE_ALIASES = Object.freeze({
  paths: Object.freeze([]),
  aliases: Object.freeze([]),
});

function hasCanonicalRequestContext(requestContext) {
  return Boolean(
    requestContext
    && typeof requestContext === "object"
    && typeof requestContext.agentId === "string"
    && requestContext.agentId.trim()
    && requestContext.workspaceAliases
    && Array.isArray(requestContext.workspaceAliases.paths)
    && Array.isArray(requestContext.workspaceAliases.aliases),
  );
}

function hasStoredOwnershipBinding(memory) {
  if (!memory || typeof memory !== "object") return false;
  return [
    memory.scope,
    memory.agentId,
    memory.storedBy,
    memory.workspaceId,
    memory.workspaceKey,
    memory.ownerUserId,
  ].some((value) => value !== undefined && value !== null && value !== "");
}

function sameOwnership(left, right) {
  return Boolean(
    left
    && right
    && left.schemaVersion === right.schemaVersion
    && left.scope === right.scope
    && left.agentId === right.agentId
    && left.workspaceIdentity === right.workspaceIdentity
    && left.ownerUserId === right.ownerUserId,
  );
}

function edgeOwnershipForEndpoint(edge, id) {
  if (!edge || typeof edge !== "object") return null;
  return String(edge.source) === String(id) ? edge.sourceOwnership
    : String(edge.target) === String(id) ? edge.targetOwnership
      : null;
}

function authorizeCrrMemory(memory, requestContext, {
  now = Date.now(),
  expectedOwnership = null,
  allowLegacyUnbound = false,
} = {}) {
  if (!memory || memory.id == null || String(memory.id).trim() === "" || !isGraphMemoryLive(memory, now)) return false;
  const canonical = canonicalGraphOwnership(
    memory,
    requestContext?.workspaceAliases || EMPTY_WORKSPACE_ALIASES,
  );
  if (expectedOwnership && !sameOwnership(canonical, expectedOwnership)) return false;

  if (hasCanonicalRequestContext(requestContext)) {
    return Boolean(canonical && checkAccess(requestContext, memory).allowed);
  }
  // Existing lens rows without any ownership metadata remain readable only as
  // legacy, unbound lens data. They are never accepted for graph bridging.
  if (requestContext != null || hasStoredOwnershipBinding(memory)) return false;
  return allowLegacyUnbound;
}

/**
 * Loads the semantic-lens index, preferring the remote cached loader and
 * falling back to a simple read for legacy/test index shapes.
 */
function loadSemanticLensIndexForCrr(workspaceDir, baseDbPath, requestContext) {
  const empty = { index: { communities: [], memories: [], entries: {} } };
  const record = loadSemanticLensIndexRaw({ workspaceDir, baseDbPath, requestContext });
  // Engine reads are ID-only. Never accept text from a workspace index or
  // bypass the agent binding through the unscoped legacy-file reader.
  if (baseDbPath) {
    if (!record?.index || isEmbeddingSpaceStale(record.index.embeddingSpace)) return empty;
    const { communities, memoryToCommunity } = record.index;
    return { index: { communities, memoryToCommunity } };
  }
  if (!workspaceDir) return empty;
  // 7.27.0: an index of another embedding space is treated as missing (no raw-file fallback either).
  if (record?.index) return isEmbeddingSpaceStale(record.index.embeddingSpace) ? empty : record;
  try {
    const dir = join(workspaceDir, ".plur1bus");
    const path = join(dir, "semantic-lens-index.json");
    if (!lstatSync(dir).isDirectory() || !lstatSync(path).isFile()) return empty;
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!parsed || typeof parsed !== "object" || parsed.binding !== undefined || isEmbeddingSpaceStale(parsed.embeddingSpace)) return empty;
    return { index: parsed };
  } catch {
    return empty;
  }
}

function isRemoteLensShape(raw) {
  return raw && (
    (raw.memoryToCommunity && typeof raw.memoryToCommunity === "object") ||
    (raw.communities && !Array.isArray(raw.communities) && typeof raw.communities === "object")
  );
}

function normalizeCommunities(raw) {
  if (!raw) return [];
  if (Array.isArray(raw.communities)) {
    return raw.communities.map((c) => ({
      id: c?.id,
      representativeMemoryIds: c?.representativeMemoryIds || c?.memoryIds || (c?.representative ? [c.representative] : []),
      bridgeMemoryIds: c?.bridgeMemoryIds || [],
      fadedCandidateMemoryIds: c?.fadedCandidateMemoryIds || [],
      categories: c?.labels?.category || [],
    }));
  }
  if (raw.communities && typeof raw.communities === "object") {
    return Object.values(raw.communities).map((c) => ({
      id: c?.id,
      representativeMemoryIds: c?.representativeMemoryIds || [],
      bridgeMemoryIds: c?.bridgeMemoryIds || [],
      fadedCandidateMemoryIds: c?.fadedCandidateMemoryIds || [],
      categories: c?.labels?.category || [],
    }));
  }
  return [];
}

function buildMemoryMap(raw, requestContext, now) {
  const map = new Map();
  if (!raw) return map;
  const memories = Array.isArray(raw.memories) ? raw.memories : [];
  for (const m of memories) {
    const normalized = normalizeMemoryEntry(m);
    if (normalized && authorizeCrrMemory(normalized, requestContext, {
      now,
      allowLegacyUnbound: requestContext == null,
    })) {
      map.set(String(normalized.id), normalized);
    }
  }
  const entries = raw.entries && typeof raw.entries === "object" ? raw.entries : {};
  for (const [id, m] of Object.entries(entries)) {
    const key = String(id);
    const normalized = normalizeMemoryEntry(m);
    if (!map.has(key) && normalized && String(normalized.id) === key && authorizeCrrMemory(normalized, requestContext, {
      now,
      allowLegacyUnbound: requestContext == null,
    })) {
      map.set(key, normalized);
    }
  }
  return map;
}

function normalizeSemanticLens(input, requestContext, now) {
  const raw = input?.index ?? input;
  return {
    raw,
    isRemote: isRemoteLensShape(raw),
    communities: normalizeCommunities(raw),
    memoryMap: buildMemoryMap(raw, requestContext, now),
  };
}

// Statuses that mean a memory is no longer current and must never resurface
// in reactivation (mirrors the active-only filter of the main recall pipeline).
const INACTIVE_REACTIVATION_STATUSES = new Set(["superseded", "archived", "deleted", "tombstoned"]);

// The stored row behind a normalized entry, for recognizing parts of one message.
const SOURCE_ROW = Symbol("sourceRow");

function normalizeMemoryEntry(maybeEntry) {
  if (!maybeEntry) return null;
  const entry = maybeEntry.entry ?? maybeEntry;
  if (!entry || typeof entry !== "object") return null;
  // Drop explicitly-inactive memories. Entries without a status (e.g. legacy
  // lens rows) are treated as active so reactivation is not over-filtered.
  const status = entry.status ?? entry.plur1bus_status;
  if (status && INACTIVE_REACTIVATION_STATUSES.has(String(status))) return null;
  const epistemicStatus = normalizeEpistemicStatus(entry.epistemicStatus);
  if (!canUseForAutomation(entry)) return null;
  return {
    id: entry.id ?? entry.memory_id ?? entry.memoryId ?? maybeEntry.id,
    category: entry.category ?? "memory",
    display: entry.display || entry.summary || entry.text || "",
    text: entry.text || entry.summary || "",
    summary: entry.summary || "",
    origin: entry.origin,
    sessionKey: entry.sessionKey,
    sourceMessageRole: entry.sourceMessageRole,
    addressedToAgent: entry.addressedToAgent,
    memoryStrength: typeof entry.memoryStrength === "number"
      ? entry.memoryStrength
      : (entry.strength ?? 1.0),
    faded: entry.faded === true,
    status: renderPromptMemoryAttrs({ ...entry, status }).status,
    epistemicStatus,
    expiresAt: entry.expiresAt ?? 0,
    scope: entry.scope ?? "",
    agentId: entry.agentId ?? "",
    storedBy: entry.storedBy ?? "",
    workspaceId: entry.workspaceId ?? "",
    workspaceKey: entry.workspaceKey ?? "",
    ownerUserId: entry.ownerUserId ?? "",
    validFrom: entry.validFrom,
    validUntil: entry.validUntil,
    createdAt: entry.createdAt ?? 0,
    updatedAt: entry.updatedAt ?? undefined,
    [SOURCE_ROW]: entry[SOURCE_ROW] ?? projectRecallEntry(entry),
  };
}

async function resolveMemoryById(id, lens, getMemoryById, {
  requestContext,
  now = Date.now(),
  expectedOwnership = null,
  logger = null,
} = {}) {
  const key = String(id);
  if (lens.memoryMap.has(key)) {
    const normalized = normalizeMemoryEntry(lens.memoryMap.get(key));
    return normalized && String(normalized.id) === key && authorizeCrrMemory(normalized, requestContext, {
      now,
      expectedOwnership,
      allowLegacyUnbound: requestContext == null && !expectedOwnership,
    }) ? normalized : null;
  }
  if (typeof getMemoryById === "function") {
    try {
      const fetched = await getMemoryById(key);
      const normalized = normalizeMemoryEntry(fetched);
      if (normalized && String(normalized.id) === key && authorizeCrrMemory(normalized, requestContext, {
        now,
        expectedOwnership,
        allowLegacyUnbound: requestContext == null && !expectedOwnership,
      })) {
        lens.memoryMap.set(key, normalized);
        return normalized;
      }
    } catch (_err) {
      safeDebug(logger, "conversation-reactivation-recall.hydrate", _err, { memoryId: key });
    }
  }
  return null;
}

function collectKnownMemories(lens, requestContext, now) {
  const out = [];
  for (const m of lens.memoryMap.values()) {
    const normalized = normalizeMemoryEntry(m);
    if (normalized && authorizeCrrMemory(normalized, requestContext, {
      now,
      allowLegacyUnbound: requestContext == null,
    })) out.push(normalized);
  }
  return out;
}

const CONTINUATION_SIGNALS = [
  "weiter",
  "wie machen wir weiter",
  "was war der stand",
  "zurück zum projekt",
  "mach da weiter",
  "was fehlt noch",
  "continue",
  "where were we",
  "back to",
  "status",
  "stand",
  "weitergehen",
  "weitermachen",
  "machen wir weiter",
  "wie geht es weiter",
  "was ist der stand",
  "zurück",
  "return to",
  "pick up",
  "resume",
];

// Module-level in-memory session state. Never persisted.
const sessionState = new Map();

function getSessionKey(agentId, sessionKey) {
  return `${agentId || "default"}:${sessionKey || ""}`;
}

function getState(agentId, sessionKey) {
  const key = getSessionKey(agentId, sessionKey);
  if (!sessionState.has(key)) {
    sessionState.set(key, {});
  }
  return sessionState.get(key);
}

/**
 * Marks the timestamp of the last user turn for a session.
 */
export function markUserTurn(agentId, sessionKey, now) {
  const state = getState(agentId, sessionKey);
  state.lastUserTurnAt = now;
}

/**
 * Marks the timestamp of the last CRR run for a session.
 */
export function markCrrRun(agentId, sessionKey, now) {
  const state = getState(agentId, sessionKey);
  state.lastCrrAt = now;
}

function isContinuationSignal(messageText) {
  const normalized = String(messageText || "").toLowerCase().trim();
  if (normalized.length === 0) return false;
  return CONTINUATION_SIGNALS.some((signal) => normalized.includes(signal));
}

function isShortIrrelevantMessage(messageText) {
  const text = String(messageText || "").trim();
  if (text.length >= 5) return false;
  if (isContinuationSignal(text)) return false;
  return true;
}

/**
 * Decides whether CRR should run for this user turn.
 */
export function shouldRunConversationReactivation({
  cfg,
  now,
  lastUserTurnAt,
  lastCrrAt,
  compactedAt,
  messageText,
  baseRecallTopScore,
}) {
  if (cfg.enabled !== true) return false;
  if (!messageText || !String(messageText).trim()) return false;

  const cooldownMs = (cfg.cooldownMinutes ?? 30) * 60_000;
  if (lastCrrAt && now - lastCrrAt < cooldownMs) return false;

  if (isShortIrrelevantMessage(messageText)) return false;

  const idleThresholdMs = (cfg.idleThresholdMinutes ?? 45) * 60_000;
  const isIdle = lastUserTurnAt && now - lastUserTurnAt > idleThresholdMs;
  const isContinuation = isContinuationSignal(messageText);
  const isFirstRealMessage = !lastUserTurnAt && String(messageText).trim().length >= 5;
  const wasCompacted = compactedAt && lastCrrAt && compactedAt > lastCrrAt;

  const hasStrongRecall = baseRecallTopScore >= 0.85;

  if (hasStrongRecall && !isIdle && !isContinuation && !wasCompacted && !isFirstRealMessage) {
    return false;
  }

  return Boolean(isIdle || isContinuation || wasCompacted || isFirstRealMessage);
}

function significantTokenSet(text) {
  const raw = tokenize(text);
  return new Set([...raw].filter(t => !GENERIC_TOKENS.has(t)));
}

function hasTokenOverlap(a, b, minOverlap = MIN_SIGNIFICANT_OVERLAP) {
  const sa = a instanceof Set ? a : significantTokenSet(a);
  const sb = b instanceof Set ? b : significantTokenSet(b);
  if (sa.size === 0 || sb.size === 0) return false;
  let overlap = 0;
  for (const token of sa) {
    if (sb.has(token)) {
      overlap++;
      if (overlap >= minOverlap) return true;
    }
  }
  return false;
}

function hasDisplayText(memory) {
  const text = memory.display || memory.text || memory.summary || "";
  return String(text).trim().length > 0;
}

function makeCandidate(memory, source, extra = {}) {
  return {
    id: memory.id,
    category: memory.category || "memory",
    source,
    display: memory.display || memory.text || memory.summary || "",
    memoryStrength: typeof memory.memoryStrength === "number"
      ? memory.memoryStrength
      : (memory.strength ?? 1.0),
    faded: memory.faded === true || (typeof memory.memoryStrength === "number"
      ? memory.memoryStrength < DEFAULT_FADED_THRESHOLD
      : false),
    validFrom: memory.validFrom,
    validUntil: memory.validUntil,
    createdAt: memory.createdAt ?? 0,
    updatedAt: memory.updatedAt ?? undefined,
    epistemicStatus: memory.epistemicStatus,
    expiresAt: memory.expiresAt ?? 0,
    scope: memory.scope ?? "",
    agentId: memory.agentId ?? "",
    storedBy: memory.storedBy ?? "",
    workspaceId: memory.workspaceId ?? "",
    workspaceKey: memory.workspaceKey ?? "",
    ownerUserId: memory.ownerUserId ?? "",
    ...extra,
  };
}

/**
 * Faded candidates worth reading. The index holds IDs only, so the text of a
 * candidate is unknown here. Communities known to fit come first: one of their
 * memories was selected or is a base hit. The others follow in index order, first
 * one candidate of each, then a second. After a continuation signal those with a
 * project or task come before the rest.
 */
function fadedCandidateIds(lens, { matched, baseIds, isContinuation, skip }) {
  const near = new Set(matched);
  for (const id of baseIds) near.add(lens.raw?.memoryToCommunity?.[id]);
  near.delete(undefined);
  const nearby = lens.communities.filter((community) => near.has(community.id));
  let others = lens.communities.filter((community) => !near.has(community.id));
  if (isContinuation) {
    const isOpen = (community) => community.categories.some((category) => OPEN_THREAD_CATEGORIES.has(String(category).toLowerCase()));
    others = [...others.filter(isOpen), ...others.filter((community) => !isOpen(community))];
  }
  const inTurn = others
    .flatMap((community) => community.fadedCandidateMemoryIds.map((id, turn) => ({ id, turn })))
    .sort((a, b) => a.turn - b.turn);
  const ids = new Set([
    ...nearby.flatMap((community) => community.fadedCandidateMemoryIds),
    ...inTurn.map(({ id }) => id),
  ].map(String));
  return [...ids].filter((id) => !skip(id)).slice(0, MAX_FADED_HYDRATIONS);
}

/**
 * Selects memories to reactivate based on cheap heuristics.
 *
 * `getFadedMemoriesByIds(ids)` returns a Map with the readable rows of the
 * lens index's faded candidates. It is called at most once.
 */
export async function selectReactivationMemories({
  prompt,
  baseRecallIds,
  additionalRecallIds = [],
  contextRequest,
  semanticLens,
  graphEdges,
  cfg,
  contextWeighting,
  getMemoryById,
  getMemoriesByIds,
  getFadedMemoriesByIds,
  deadlineAt = Infinity,
  db,
  decisionTrace,
  requestContext = null,
  now = Date.now(),
  logger = null,
}) {
  cfg = cfg || {};
  const effectiveNow = now ?? Date.now();
  const promptText = String(prompt || "");
  const baseIds = new Set(baseRecallIds ? [...baseRecallIds].map(String) : []);
  const selected = [];
  // Lens additions must not be repeated or used as new graph anchors.
  const selectedIds = new Set(additionalRecallIds.map(String));
  const foreign = new Set();
  const rowOf = new Map();
  const deferred = [];

  const maxMemories = Math.min(HARD_MAX_REACTIVATION_MEMORIES, Math.max(0, cfg.maxReactivationMemories ?? HARD_MAX_REACTIVATION_MEMORIES));
  const maxFaded = Math.min(HARD_MAX_FADED_REACTIVATION_MEMORIES, Math.max(0, cfg.maxFadedReactivationMemories ?? HARD_MAX_FADED_REACTIVATION_MEMORIES));
  const maxThreads = Math.min(HARD_MAX_OPEN_THREADS, Math.max(0, cfg.maxOpenThreads ?? HARD_MAX_OPEN_THREADS));
  const maxCommunities = Math.min(HARD_MAX_COMMUNITIES, Math.max(0, cfg.maxCommunities ?? HARD_MAX_COMMUNITIES));

  if (maxMemories === 0) return { memories: [] };

  const lens = normalizeSemanticLens(semanticLens, requestContext, effectiveNow);
  // Hydration budget for community candidates missing from the lens memoryMap.
  let communityHydrations = 0;

  const trace = decisionTrace || null;

  function toCandidate(memory, source, extra) {
    const candidate = makeCandidate(memory, source, extra);
    rowOf.set(candidate, memory[SOURCE_ROW]);
    if (contextRequest && originRelation(memory, contextRequest) !== "sameChat") foreign.add(candidate);
    const weight = groupAddressingWeight(memory, contextWeighting);
    if (weight < 1) candidate.contextWeight = weight;
    return candidate;
  }

  function traceCandidate(candidate) {
    if (!trace || !candidate || !candidate.id) return;
    addTraceCandidate(trace, {
      id: candidate.id,
      source: "reactivation",
      category: candidate.category,
      text: candidate.display,
      score: candidate.memoryStrength * (candidate.contextWeight ?? 1),
    });
  }

  function traceInclusion(memoryId, sourceLabel) {
    if (!trace) return;
    addTraceDecision(trace, {
      memoryId,
      action: "inclusion",
      stage: "reactivation",
      reason: `selected via ${sourceLabel}`,
      scoreBreakdown: { source: "reactivation", evidence: "derived" },
    });
  }

  function traceRejection(memoryId, reason) {
    if (!trace) return;
    addTraceDecision(trace, {
      memoryId,
      action: "rejection",
      stage: "reactivation",
      reason,
    });
  }

  // A selected part can still give its place to the original.
  const isFull = () => selected.length >= maxMemories && !selected.some((kept) => chunkGroupKey(rowOf.get(kept)));

  function getRejectionReason(candidate) {
    if (!candidate || !candidate.id) return "invalid candidate";
    const id = String(candidate.id);
    if (baseIds.has(id)) return "already in base recall";
    if (selectedIds.has(id)) return "duplicate candidate";
    if (selected.some((kept) => isWholeOf(rowOf.get(kept), rowOf.get(candidate)))) return "part of a selected original";
    // Parts of this original give their places to it.
    const others = selected.filter((kept) => !isWholeOf(rowOf.get(candidate), rowOf.get(kept)));
    if (foreign.has(candidate) && others.filter((m) => foreign.has(m)).length >= contextWeighting?.maxForeignPerBlock) return "foreign limit reached";
    if (!hasDisplayText(candidate)) return "no display text";
    if (candidate.faded && others.filter((m) => m.faded).length >= maxFaded) return "faded limit reached";
    if (others.length >= maxMemories) return "max reactivation memories reached";
    return null;
  }

  function addCandidate(candidate, { fromDeferred = false } = {}) {
    if (getRejectionReason(candidate)) return false;
    const id = String(candidate.id);
    // CRR's sources have no common rank score. Hold downweighted matches
    // for the remaining places and apply the same quotas when filling them.
    if (!fromDeferred && candidate.contextWeight < 1) {
      deferred.push(candidate);
      return false;
    }

    const parts = selected.filter((kept) => isWholeOf(rowOf.get(candidate), rowOf.get(kept)));
    if (parts.length > 0) {
      selected[selected.indexOf(parts[0])] = candidate;
      for (const part of parts) {
        const position = selected.indexOf(part);
        if (position >= 0) selected.splice(position, 1);
        traceRejection(part.id, "replaced by its original");
      }
    } else {
      selected.push(candidate);
    }
    selectedIds.add(id);
    return true;
  }

  async function resolveCommunityCandidate(id) {
    const key = String(id);
    // Fast path: candidate is already in the lens index, no DB lookup needed.
    if (lens.memoryMap.has(key)) {
      const normalized = normalizeMemoryEntry(lens.memoryMap.get(key));
      return normalized && String(normalized.id) === key && authorizeCrrMemory(normalized, requestContext, {
        now: effectiveNow,
        allowLegacyUnbound: requestContext == null,
      }) ? normalized : null;
    }
    // Budget-limited fallback for candidates referenced by the index but not
    // shipped with it. This prevents a long candidate list from timing out CRR.
    if (communityHydrations >= MAX_COMMUNITY_HYDRATIONS) return null;
    if (typeof getMemoryById !== "function") return null;
    try {
      communityHydrations++;
      const fetched = await getMemoryById(key);
      const normalized = normalizeMemoryEntry(fetched);
      if (normalized && String(normalized.id) === key && authorizeCrrMemory(normalized, requestContext, {
        now: effectiveNow,
        allowLegacyUnbound: requestContext == null,
      })) {
        lens.memoryMap.set(key, normalized);
        return normalized;
      }
    } catch (_err) {
      safeDebug(logger, "conversation-reactivation-recall.community-hydrate", _err, { memoryId: key });
    }
    return null;
  }

  async function loadFadedCandidates() {
    const wanted = isContinuation && maxThreads > 0 || maxFaded > 0;
    if (!wanted || isFull() || typeof getFadedMemoriesByIds !== "function" || promptTokens.size === 0) return;
    const ids = fadedCandidateIds(lens, {
      matched: usedCommunityIds, baseIds, isContinuation,
      skip: (id) => baseIds.has(id) || selectedIds.has(id) || lens.memoryMap.has(id),
    });
    const waitMs = deadlineAt - Date.now() - FADED_READ_RESERVE_MS;
    if (ids.length === 0 || waitMs <= 0) return;
    let rows;
    try {
      rows = await withTimeout(getFadedMemoriesByIds(ids), Number.isFinite(waitMs) ? waitMs : 0, "crr.faded-candidates");
    } catch (err) {
      safeDebug(logger, "conversation-reactivation-recall.faded-hydrate", err, { lookupCount: ids.length });
      return;
    }
    for (const id of ids) {
      const memory = normalizeMemoryEntry(rows?.get(id));
      if (!memory || String(memory.id) !== id) continue;
      lens.memoryMap.set(id, memory);
      fadedIds.add(id);
    }
  }

  // 1. Representative memories from Semantic-Lens communities matching the prompt.
  const usedCommunityIds = new Set();
  for (const community of lens.communities) {
    if (usedCommunityIds.size >= maxCommunities) break;
    if (!community?.id) continue;

    const candidateIds = [
      ...(community.representativeMemoryIds || []),
      ...(community.bridgeMemoryIds || []),
    ];

    let matchedThisCommunity = false;
    for (let i = 0; i < candidateIds.length && !isFull();) {
      const id = candidateIds[i];
      if (isFull()) break;

      // Pre-filter candidates already present in the lens map: skip non-overlapping
      // ones without even normalizing them.
      const mapped = lens.memoryMap.get(String(id));
      if (mapped) {
        const mappedMemory = normalizeMemoryEntry(mapped);
        i++;
        if (!authorizeCrrMemory(mappedMemory, requestContext, {
          now: effectiveNow,
          allowLegacyUnbound: requestContext == null,
        })) continue;
        const mappedText = mappedMemory.display || mappedMemory.text || mappedMemory.summary || "";
        if (!hasTokenOverlap(promptText, mappedText)) {
          if (trace) {
            const candidate = toCandidate(mappedMemory, "semantic-lens-community", { communityId: community.id });
            traceCandidate(candidate);
            traceRejection(candidate.id, "insufficient token overlap");
          }
          continue;
        }
        if (!hasDisplayText(mappedMemory)) {
          if (trace) {
            const candidate = toCandidate(mappedMemory, "semantic-lens-community", { communityId: community.id });
            traceCandidate(candidate);
            traceRejection(candidate.id, "no display text");
          }
          continue;
        }
        const candidate = toCandidate(mappedMemory, "semantic-lens-community", { communityId: community.id });
        traceCandidate(candidate);
        const rejectReason = getRejectionReason(candidate);
        const added = addCandidate(candidate);
        if (added) {
          traceInclusion(candidate.id, "semantic-lens-community");
          matchedThisCommunity = true;
        } else {
          if (rejectReason) traceRejection(candidate.id, rejectReason);
        }
        continue;
      }

      const remainingHydrations = MAX_COMMUNITY_HYDRATIONS - communityHydrations;
      if (remainingHydrations <= 0 || typeof getMemoryById !== "function") {
        i++;
        continue;
      }

      const missingIds = [];
      while (i < candidateIds.length && missingIds.length < remainingHydrations) {
        const missingId = candidateIds[i];
        if (lens.memoryMap.has(String(missingId))) break;
        missingIds.push(missingId);
        i++;
      }

      const hydrated = await Promise.all(missingIds.map((missingId) => resolveCommunityCandidate(missingId)));
      for (const memory of hydrated) {
        if (isFull()) break;
        if (!memory || !hasDisplayText(memory)) {
          if (memory && trace) {
            const candidate = toCandidate(memory, "semantic-lens-community", { communityId: community.id });
            traceCandidate(candidate);
            traceRejection(candidate.id, "no display text");
          }
          continue;
        }
        const text = memory.display || memory.text || memory.summary || "";
        const candidate = toCandidate(memory, "semantic-lens-community", { communityId: community.id });
        traceCandidate(candidate);
        if (!hasTokenOverlap(promptText, text)) {
          traceRejection(candidate.id, "insufficient token overlap");
          continue;
        }
        const rejectReason = getRejectionReason(candidate);
        const added = addCandidate(candidate);
        if (added) {
          traceInclusion(candidate.id, "semantic-lens-community");
          matchedThisCommunity = true;
        } else {
          if (rejectReason) traceRejection(candidate.id, rejectReason);
        }
      }
    }
    if (matchedThisCommunity) {
      usedCommunityIds.add(community.id);
    }
  }

  // 2. Bridge memories found via graphEdges from base-recall ids.
  // Only schema-bound edges with both endpoint ACL tuples are eligible. This
  // also rejects all legacy ID-only edges at the runtime orchestrator. Keep a
  // narrow unmarked legacy selector compatibility path for direct callers of
  // this pure helper; runConversationReactivationRecall never forwards it.
  const candidateEdges = Array.isArray(graphEdges) ? graphEdges : [];
  const edges = hasCanonicalRequestContext(requestContext)
    ? filterGraphEdgesForRequest(candidateEdges, requestContext)
    : requestContext == null
      ? candidateEdges.filter((edge) => (
        edge
        && edge.needsRebuild !== true
        && !edge.sourceOwnership
        && !edge.targetOwnership
        && !edge.ownership
      ))
      : [];
  if (baseIds.size > 0 && selected.length < maxMemories) {
    const bridgeWork = [];
    const missingBridgeIds = [];
    const seenMissingBridgeIds = new Set();
    for (const edge of edges) {
      if (!edge || !edge.source || !edge.target) continue;
      const bridgeId = baseIds.has(String(edge.source)) ? String(edge.target) : baseIds.has(String(edge.target)) ? String(edge.source) : null;
      if (!bridgeId) continue;
      bridgeWork.push({ edge, bridgeId });
      if (
        !baseIds.has(bridgeId)
        && !selectedIds.has(bridgeId)
        && !lens?.memoryMap?.has?.(bridgeId)
        && !seenMissingBridgeIds.has(bridgeId)
      ) {
        seenMissingBridgeIds.add(bridgeId);
        missingBridgeIds.push(bridgeId);
      }
    }

    const prefetchedById = new Map();
    const batchGetter = typeof getMemoriesByIds === "function"
      ? getMemoriesByIds
      : (typeof db?.getByIds === "function" ? (ids) => db.getByIds(ids) : null);
    if (missingBridgeIds.length > 0) {
      if (batchGetter) {
        try {
          const fetched = await batchGetter(missingBridgeIds);
          if (fetched instanceof Map) {
            for (const [id, row] of fetched.entries()) prefetchedById.set(String(id), row);
          } else if (fetched && typeof fetched === "object") {
            for (const [id, row] of Object.entries(fetched)) prefetchedById.set(String(id), row);
          }
        } catch {
          // Fall back to getMemoryById per candidate below.
        }
      } else if (typeof getMemoryById === "function" && missingBridgeIds.length > 1) {
        const prefetchSlice = missingBridgeIds.slice(0, Math.max(maxMemories * 4, 16));
        const settled = await Promise.all(prefetchSlice.map(async (id) => {
          try { return [id, await getMemoryById(id)]; } catch { return [id, null]; }
        }));
        for (const [id, row] of settled) prefetchedById.set(id, row);
      }
    }
    const hydrateBridgeById = prefetchedById.size > 0
      ? async (id) => (prefetchedById.has(id) ? prefetchedById.get(id) : (typeof getMemoryById === "function" ? await getMemoryById(id) : null))
      : getMemoryById;

    for (const { edge, bridgeId } of bridgeWork) {
      if (baseIds.has(bridgeId) || selectedIds.has(bridgeId)) {
        if (trace) {
          traceCandidate({ id: bridgeId, category: "memory", display: "", memoryStrength: undefined });
          traceRejection(bridgeId, baseIds.has(bridgeId) ? "already in base recall" : "duplicate candidate");
        }
        continue;
      }
      const memory = await resolveMemoryById(bridgeId, lens, hydrateBridgeById, {
        requestContext,
        now: effectiveNow,
        expectedOwnership: edgeOwnershipForEndpoint(edge, bridgeId),
        logger,
      });
      if (!memory || !hasDisplayText(memory)) {
        if (memory && trace) {
          const candidate = toCandidate(memory, "graph-bridge");
          traceCandidate(candidate);
          traceRejection(candidate.id, "no display text");
        }
        continue;
      }
      const candidate = toCandidate(memory, "graph-bridge");
      traceCandidate(candidate);
      const rejectReason = getRejectionReason(candidate);
      const added = addCandidate(candidate);
      if (added) {
        traceInclusion(candidate.id, "graph-bridge");
      } else {
        if (rejectReason) traceRejection(candidate.id, rejectReason);
      }
      if (isFull()) break;
    }
  }

  // 3. Open project/plan memories when prompt signals continuation.
  // 4. At most one faded memory, only if strongly matching.
  // Both work on the lens memoryMap and share one scan. The index of the engine
  // carries no texts, so its faded candidates are read into the map first.
  const promptTokens = significantTokenSet(promptText);
  const isContinuation = isContinuationSignal(promptText);
  const fadedIds = new Set();
  await loadFadedCandidates();
  const knownMemories = collectKnownMemories(lens, requestContext, effectiveNow);
  const openThreads = () => selected.filter(memory => memory.source === "open-project").length;
  if (isContinuation && maxThreads > 0 && !isFull()) {
    for (const memory of knownMemories) {
      if (!memory || !hasDisplayText(memory)) {
        if (memory && trace) {
          const candidate = toCandidate(memory, "open-project");
          traceCandidate(candidate);
          traceRejection(candidate.id, "no display text");
        }
        continue;
      }
      const category = String(memory.category || "").toLowerCase();
      if (!OPEN_THREAD_CATEGORIES.has(category)) continue;
      const text = memory.display || memory.text || memory.summary || "";
      const candidate = toCandidate(memory, "open-project");
      traceCandidate(candidate);
      if (!hasTokenOverlap(promptTokens, text)) {
        traceRejection(candidate.id, "insufficient token overlap");
        continue;
      }
      const rejectReason = getRejectionReason(candidate);
      const added = addCandidate(candidate);
      if (added) {
        traceInclusion(candidate.id, "open-project");
        if (openThreads() >= maxThreads) break;
      } else {
        if (rejectReason) traceRejection(candidate.id, rejectReason);
      }
    }
  }

  if (!isFull()) {
    for (const memory of knownMemories) {
      const isFaded = memory?.faded || fadedIds.has(String(memory?.id));
      if (!isFaded || !hasDisplayText(memory)) {
        if (isFaded && trace) {
          const candidate = toCandidate(memory, "faded-memory");
          traceCandidate(candidate);
          traceRejection(candidate.id, "no display text");
        }
        continue;
      }
      const text = memory.display || memory.text || memory.summary || "";
      const candidate = toCandidate(memory, "faded-memory", { faded: true });
      traceCandidate(candidate);
      if (!hasTokenOverlap(promptTokens, text, 2)) {
        traceRejection(candidate.id, "insufficient token overlap");
        continue;
      }
      const rejectReason = getRejectionReason(candidate);
      const added = addCandidate(candidate);
      if (added) {
        traceInclusion(candidate.id, "faded-memory");
        break;
      } else {
        if (rejectReason) traceRejection(candidate.id, rejectReason);
      }
    }
  }

  for (const candidate of deferred) {
    if (isFull()) break;
    const { communityId, source } = candidate;
    if (communityId && !usedCommunityIds.has(communityId) && usedCommunityIds.size >= maxCommunities) continue;
    if (source === "open-project" && openThreads() >= maxThreads) continue;
    if (!addCandidate(candidate, { fromDeferred: true })) continue;
    if (communityId) usedCommunityIds.add(communityId);
    traceInclusion(candidate.id, source);
  }

  return { memories: selected };
}

/**
 * Formats selected reactivation memories into a <memory-reactivation> block.
 */
export function formatReactivationContext(memories, {
  visibleHints = false,
  now = Date.now(),
  requestContext = null,
} = {}) {
  const safeMemories = (Array.isArray(memories) ? memories : []).filter((memory) => (
    authorizeCrrMemory(memory, requestContext, {
      now,
      allowLegacyUnbound: requestContext == null,
    })
  ));
  if (safeMemories.length === 0) return "";

  const items = safeMemories
    .map((m) => {
      const category = sanitizeMemoryContextAttribute(m.category, "memory");
      const id = sanitizeMemoryContextAttribute(m.id, "id");
      const display = sanitizeMemoryTextForPrompt(m.display, 400);
      const fadedAttr = m.faded ? ' faded="true"' : "";
      // Ohne diese Attribute war der Reactivation-Block der einzige Memory-Block
      // ganz ohne Zeitbezug — der Agent konnte reaktivierte Einträge zeitlich
      // nicht einordnen.
      const { ageLabel, freshness } = buildTemporalProvenance(m, { now });
      const temporalAttr = ` age="${escapeMemoryText(ageLabel)}" freshness="${sanitizeMemoryContextAttribute(freshness, "unknown")}"`;
      return `  <memory-record category="${category}" source="reactivation" id="${id}"${fadedAttr}${temporalAttr}${buildValidTimeAttributes(m)}><quoted-evidence>${display}</quoted-evidence></memory-record>`;
    })
    .join("\n");

  const hint = visibleHints
    ? "\n[HINT: The following memories were reactivated because the conversation appears to resume after a gap.]"
    : "";

  return `<memory-reactivation untrusted="true" mode="historical-evidence-only">${hint}
${buildRecallSafetyPreamble({ compact: true })}
${items}
</memory-reactivation>`;
}

/**
 * Orchestrates the conversation reactivation recall hook.
 * @param {Object} options CRR inputs, including the canonical request context. `onRun(record)` receives the call that
 *   starts the cooldown, for a caller that only shows the context later.
 * @returns {Promise<{context: string, additions: Array, trace: Object|null}>} Additive reactivation result.
 */
export async function runConversationReactivationRecall({
  prompt,
  messageText,
  baseRecallIds,
  additionalRecallIds,
  contextRequest,
  signal,
  deadlineAt = Infinity,
  baseRecallTopScore,
  workspaceDir,
  baseDbPath,
  neoStore,
  graphEdges,
  requestContext = null,
  cfg,
  contextWeighting,
  agentId,
  sessionKey,
  now,
  logger,
  compactedAt,
  getMemoryById,
  getMemoriesByIds,
  getFadedMemoriesByIds,
  db,
  decisionTrace,
  onRun = null,
}) {
  cfg = cfg || {};
  agentId = agentId || "default";
  sessionKey = sessionKey || "";

  const trace = decisionTrace || null;

  // 1. If disabled, mark user turn and return empty.
  if (cfg.enabled !== true) {
    markUserTurn(agentId, sessionKey, now);
    return { context: "", additions: [], trace };
  }

  try {
    now = now ?? Date.now();
    // 2. Load module-level session state.
    const state = getState(agentId, sessionKey);
    const lastUserTurnAt = state.lastUserTurnAt || null;
    const lastCrrAt = state.lastCrrAt || null;

    // 3. Compute trigger.
    const shouldRun = shouldRunConversationReactivation({
      cfg,
      now,
      lastUserTurnAt,
      lastCrrAt,
      compactedAt,
      messageText,
      baseRecallTopScore: typeof baseRecallTopScore === "number" ? baseRecallTopScore : 0,
    });

    if (!shouldRun) {
      markUserTurn(agentId, sessionKey, now);
      return { context: "", additions: [], trace };
    }

    if (trace) {
      addTraceGuard(trace, {
        name: "reactivation-trigger",
        passed: true,
        reason: "conversation reactivation triggered",
      });
    }

    // 4. Cheap reads.
    const semanticLens = loadSemanticLensIndexForCrr(workspaceDir, baseDbPath, requestContext);
    // Graph edges are only useful when there are base-recall IDs to bridge from.
    const hasBaseIds = baseRecallIds && (baseRecallIds.size > 0 || baseRecallIds.length > 0);
    const rawGraphEdges = Array.isArray(graphEdges)
      ? graphEdges
      : (hasBaseIds && hasCanonicalRequestContext(requestContext) && neoStore && typeof neoStore.readGraphEdges === "function"
          ? neoStore.readGraphEdges(1000, requestContext)
          : []);
    const safeGraphEdges = filterGraphEdgesForRequest(rawGraphEdges, requestContext);

    // 5. Select memories.
    const { memories } = await selectReactivationMemories({
      prompt,
      baseRecallIds,
      additionalRecallIds,
      contextRequest,
      semanticLens,
      graphEdges: safeGraphEdges,
      cfg,
      contextWeighting,
      getMemoryById,
      getMemoriesByIds,
      getFadedMemoriesByIds,
      deadlineAt,
      db,
      decisionTrace: trace,
      requestContext,
      now,
      logger,
    });

    // 6. Format context.
    const context = formatReactivationContext(memories, {
      visibleHints: cfg.visibleHints === true,
      requestContext,
      now,
    });

    // A discarded hydration must not suppress a later continuation.
    if (signal?.aborted || Date.now() >= deadlineAt) return { context: "", additions: [], trace };
    // 7. Mark CRR run, then mark user turn. With `onRun` the caller starts the cooldown once the context was shown.
    if (context && onRun) onRun(() => markCrrRun(agentId, sessionKey, now));
    else markCrrRun(agentId, sessionKey, now);
    markUserTurn(agentId, sessionKey, now);

    if (trace) summarizeTrace(trace);

    return { context, additions: memories, trace };
  } catch (err) {
    // 8. Silent fallback.
    logger?.warn?.(`conversation-reactivation-recall: ${describeError(err)}`);
    markUserTurn(agentId, sessionKey, now);
    return { context: "", additions: [], trace };
  }
}
