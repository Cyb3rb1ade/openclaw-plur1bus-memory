import { groupAddressingWeight } from "./recall-context.js";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tokenize } from "./text-utils.js";
import { checkAccess } from "./acl-middleware.js";
import { canUseForAutomation } from "./critical-review.js";
import { stableIdentityHash } from "./memory-request-context.js";
import { isSafeAgentId } from "./sql-safety.js";
import { getActiveEmbeddingSpace, isEmbeddingSpaceStale } from "./embedding-space.js";

export const DEFAULT_SEMANTIC_LENS_CONFIG = Object.freeze({
  // Opt-out like every other PLUR1BUS feature.
  enabled: true,
  maxLensMemories: 3,
  maxBridgeMemories: 2,
  maxFadedMemories: 1,
  maxCommunities: 2,
  timeoutMs: 50,
  cacheTtlMs: 30_000,
});

const indexCache = new Map();

// Tokens too generic to count as thematic overlap evidence.
const GENERIC_TOKENS = new Set([
  "api", "project", "memory", "recall", "test", "user", "bot", "agent", "openclaw", "plur1bus",
]);
const MIN_SIGNIFICANT_OVERLAP = 2;

function toPositiveInt(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function memoryIdOf(memory) {
  return String(
    memory?.entry?.memory_id ??
    memory?.entry?.memoryId ??
    memory?.entry?.id ??
    memory?.memory_id ??
    memory?.memoryId ??
    memory?.id ??
    "",
  ).trim();
}

function extractText(memory) {
  const entry = memory?.entry ?? memory;
  if (!entry || typeof entry !== "object") return "";
  return [entry.text, entry.summary, entry.display].filter(Boolean).join(" ");
}

function significantTokenSet(text) {
  const raw = tokenize(text);
  return new Set([...raw].filter(t => !GENERIC_TOKENS.has(t)));
}

function hasSignificantTokenOverlap(candidateText, baseTokenSet, minOverlap = MIN_SIGNIFICANT_OVERLAP) {
  const candidateTokens = significantTokenSet(candidateText);
  if (candidateTokens.size === 0 || baseTokenSet.size === 0) return false;
  let overlap = 0;
  for (const token of candidateTokens) {
    if (baseTokenSet.has(token)) {
      overlap++;
      if (overlap >= minOverlap) return true;
    }
  }
  return false;
}

function normalizeIndex(raw) {
  if (!raw || raw.version !== 1) return null;
  if (!raw.memoryToCommunity || typeof raw.memoryToCommunity !== "object") return null;
  if (!raw.communities || typeof raw.communities !== "object") return null;
  return raw;
}

function lensBinding(context) {
  if (!isSafeAgentId(context?.agentId)) return null;
  return stableIdentityHash(JSON.stringify([context.agentId, context.workspaceIdentity || ""]));
}

// The old vault writer set workspaceId to the configured workspace or, in
// its absence, the triggering agent. Check it even on a cache hit: the same
// legacy file can be reached by two different agents sharing a workspace.
function matchesLensOwner(index, binding, context) {
  if (index.binding !== binding) return false;
  if (binding || !context || !index.workspaceId) return true;
  return index.workspaceId === context.agentId
    || checkAccess(context, { scope: "workspace", workspaceId: index.workspaceId }).allowed;
}

/**
 * The engine owns one private index per agent and canonical workspace. Neither
 * the Obsidian vault nor a caller-provided workspace path is a write target.
 * The neighbours checkpoint is read only by the background job.
 */
export function semanticLensStorage(baseDbPath, requestContext) {
  if (!baseDbPath) throw new Error("Missing semantic lens storage root");
  const binding = lensBinding(requestContext);
  if (!binding) throw new Error("Missing semantic lens agent binding");
  const dir = join(baseDbPath, "_semantic-lens");
  const dirStat = lstatSync(dir, { throwIfNoEntry: false });
  if (dirStat && !dirStat.isDirectory()) throw new Error("Invalid semantic lens directory");
  return { binding, dir, path: join(dir, binding + ".json"), linksPath: join(dir, binding + ".links.json") };
}

function resolveIndexPath({ baseDbPath, requestContext, workspaceDir, indexPath } = {}) {
  if (baseDbPath) {
    const storage = semanticLensStorage(baseDbPath, requestContext);
    if (lstatSync(storage.path, { throwIfNoEntry: false })) return storage;
    // Upgrade compatibility until the first nightly build. Never fall back
    // from an invalid, mismatched or stale private index to an older copy.
  } else if (indexPath) return { path: indexPath };
  if (!workspaceDir) return null;
  const dir = join(workspaceDir, ".plur1bus");
  if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return null;
  return { path: join(dir, "semantic-lens-index.json") };
}

export function clearSemanticLensIndexCache() {
  indexCache.clear();
}

export function resolveSemanticLensConfig(config = {}) {
  return {
    enabled: config.enabled !== false,
    maxLensMemories: toPositiveInt(config.maxLensMemories, DEFAULT_SEMANTIC_LENS_CONFIG.maxLensMemories),
    maxBridgeMemories: toPositiveInt(config.maxBridgeMemories, DEFAULT_SEMANTIC_LENS_CONFIG.maxBridgeMemories),
    maxFadedMemories: toPositiveInt(config.maxFadedMemories, DEFAULT_SEMANTIC_LENS_CONFIG.maxFadedMemories),
    maxCommunities: toPositiveInt(config.maxCommunities, DEFAULT_SEMANTIC_LENS_CONFIG.maxCommunities),
    timeoutMs: toPositiveInt(config.timeoutMs, DEFAULT_SEMANTIC_LENS_CONFIG.timeoutMs),
    cacheTtlMs: toPositiveInt(config.cacheTtlMs, DEFAULT_SEMANTIC_LENS_CONFIG.cacheTtlMs),
  };
}

/**
 * Load a precomputed semantic-lens index with mtime/TTL cache.
 *
 * @param {{baseDbPath?: string, requestContext?: object, workspaceDir?: string, indexPath?: string, cacheTtlMs?: number, nowMs?: number}} options
 * @returns {{index: object, path: string, mtimeMs: number}|null}
 */
export function loadSemanticLensIndex(options = {}) {
  try {
    const target = resolveIndexPath(options);
    if (!target) return null;
    const { path, binding } = target;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) return null;
    const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
    const cacheTtlMs = toPositiveInt(options.cacheTtlMs, DEFAULT_SEMANTIC_LENS_CONFIG.cacheTtlMs);
    const cached = indexCache.get(path);
    if (cached && cached.ino === stat.ino
        && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
      if (!matchesLensOwner(cached.record.index, binding, options.requestContext)) return null;
      if (nowMs - cached.loadedAtMs > cacheTtlMs) cached.loadedAtMs = nowMs;
      return cached.record;
    }
    const parsed = normalizeIndex(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed || !matchesLensOwner(parsed, binding, options.requestContext)) return null;
    const record = { index: parsed, path, mtimeMs: stat.mtimeMs };
    indexCache.set(path, { ino: stat.ino, mtimeMs: stat.mtimeMs, size: stat.size, loadedAtMs: nowMs, record });
    return record;
  } catch (_err) {
    return null;
  }
}

function distinctCommunities(baseMemories, index, limit) {
  const out = [];
  const seen = new Set();
  for (const memory of baseMemories || []) {
    const id = memoryIdOf(memory);
    if (!id) continue;
    const communityId = index.memoryToCommunity?.[id];
    if (!communityId || seen.has(communityId) || !index.communities?.[communityId]) continue;
    seen.add(communityId);
    out.push(communityId);
    if (out.length >= limit) break;
  }
  return out;
}

async function hydrateMemory(id, options) {
  if (options.memoryById instanceof Map && options.memoryById.has(id)) return options.memoryById.get(id);
  if (options.memoryById && typeof options.memoryById === "object" && options.memoryById[id]) return options.memoryById[id];
  if (typeof options.getMemoryById === "function") return await options.getMemoryById(id);
  return null;
}

async function selectLensMemories(baseMemories, options, config) {
  if (options.lookupDelayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, options.lookupDelayMs));
  }
  const index = options.indexRecord?.index || options.index;
  if (!index) return { lensMemories: [], communities: [], reason: "missing_index" };
  const baseIds = new Set((baseMemories || []).map(memoryIdOf).filter(Boolean));
  const sources = (baseMemories || []).filter(memory => canUseForAutomation(memory?.entry ?? memory));
  const baseText = sources.map(extractText).filter(Boolean).join(" ");
  const baseTokens = significantTokenSet(baseText);
  const communities = distinctCommunities(sources, index, config.maxCommunities);
  if (communities.length === 0) return { lensMemories: [], communities, reason: "no_community_match" };

  const picked = [];
  const pickedIds = new Set(baseIds);
  const deferred = [];
  let bridgeCount = 0;
  let fadedCount = 0;

  const canPick = (id, role) => Boolean(id && !pickedIds.has(id) && picked.length < config.maxLensMemories
    && (role !== "bridge" || bridgeCount < config.maxBridgeMemories)
    && (role !== "faded" || fadedCount < config.maxFadedMemories));
  const pick = (id, candidate) => {
    const { role } = candidate.semanticLens;
    if (!canPick(id, role)) return;
    pickedIds.add(id);
    if (role === "bridge") bridgeCount++;
    if (role === "faded") fadedCount++;
    picked.push(candidate);
  };

  const prefetchedById = new Map();
  const missingIds = [];
  const seenMissingIds = new Set();
  for (const communityId of communities) {
    const community = index.communities[communityId] || {};
    for (const list of [community.bridgeMemoryIds, community.representativeMemoryIds, community.fadedCandidateMemoryIds]) {
      for (const id of list || []) {
        if (!id || baseIds.has(id) || seenMissingIds.has(id)) continue;
        if (options.memoryById instanceof Map && options.memoryById.has(id)) continue;
        if (options.memoryById && typeof options.memoryById === "object" && !(options.memoryById instanceof Map) && options.memoryById[id]) continue;
        seenMissingIds.add(id);
        missingIds.push(id);
      }
    }
  }
  const batchHydrate = typeof options.getMemoriesByIds === "function"
    ? options.getMemoriesByIds
    : (typeof options.db?.getByIds === "function" ? (ids) => options.db.getByIds(ids) : null);
  if (missingIds.length > 0 && batchHydrate) {
    try {
      const batch = await batchHydrate(missingIds);
      if (batch instanceof Map) {
        for (const [id, entry] of batch.entries()) prefetchedById.set(id, entry);
      } else if (batch && typeof batch === "object") {
        for (const [id, entry] of Object.entries(batch)) prefetchedById.set(id, entry);
      }
    } catch {
      // Fall back to hydrateMemory per ID below.
    }
  }
  const effectiveOptions = prefetchedById.size > 0
    ? {
        ...options,
        getMemoryById: async (id) => (
          prefetchedById.has(id)
            ? prefetchedById.get(id)
            : (typeof options.getMemoryById === "function" ? await options.getMemoryById(id) : null)
        ),
      }
    : options;

  const tryPick = async (id, role, communityId) => {
    if (!canPick(id, role)) return;
    const entry = await hydrateMemory(id, effectiveOptions);
    // Index membership grants no access. Check hydrated rows before they
    // consume a slot, including when the caller used a batch lookup.
    if (!canUseForAutomation(entry) || (memoryIdOf(entry) && memoryIdOf(entry) !== id)) return;
    if (options.requestContext && !checkAccess(options.requestContext, entry).allowed) return;
    if (entry.expiresAt > 0 && entry.expiresAt <= Date.now()) return;
    const candidateText = extractText(entry);
    if (!hasSignificantTokenOverlap(candidateText, baseTokens)) return;
    const candidate = {
      entry: { ...entry, id: memoryIdOf(entry) || id },
      score: 0,
      source: "semantic_lens",
      semanticLens: { role, communityId },
    };
    // Index candidates have no relevance scores; use the address factor as
    // priority before applying the existing quotas.
    const weight = groupAddressingWeight(entry, options.contextWeighting);
    if (weight < 1) {
      deferred.push([id, { ...candidate, contextWeight: weight }]);
    } else {
      pick(id, candidate);
    }
  };

  for (const communityId of communities) {
    const community = index.communities[communityId] || {};
    for (const id of community.bridgeMemoryIds || []) await tryPick(id, "bridge", communityId);
    for (const id of community.representativeMemoryIds || []) await tryPick(id, "representative", communityId);
    for (const id of community.fadedCandidateMemoryIds || []) await tryPick(id, "faded", communityId);
    if (picked.length >= config.maxLensMemories) break;
  }

  for (const [id, candidate] of deferred) pick(id, candidate);

  return { lensMemories: picked, communities, reason: picked.length ? "applied" : "no_hydrated_candidates" };
}

/**
 * Append a few associative memories from a precomputed Semantic Lens index.
 * Normal recall remains primary; timeout/error returns base memories unchanged.
 *
 * @param {Array} baseMemories Recall results shaped like {entry, score}
 * @param {object} options semanticLens config, index, and small ID hydration callback/map
 * @returns {Promise<{memories:Array,lensMemories:Array,communities:Array,timedOut:boolean,reason:string}>}
 */
export async function applySemanticLensToRecall(baseMemories = [], options = {}) {
  const config = resolveSemanticLensConfig(options.semanticLens || options.config || {});
  if (!config.enabled) {
    return { memories: baseMemories, lensMemories: [], communities: [], timedOut: false, reason: "disabled" };
  }
  const indexRecord = options.indexRecord || (
    options.index ? { index: options.index } : loadSemanticLensIndex({
      baseDbPath: options.baseDbPath,
      requestContext: options.requestContext,
      workspaceDir: options.workspaceDir,
      indexPath: options.indexPath,
      cacheTtlMs: config.cacheTtlMs,
    })
  );
  // Callers supplying a cached indexRecord must meet the same binding as a
  // fresh load. Unbound, legacy v1 indexes contain only hints to hydrate.
  const binding = indexRecord?.index?.binding;
  if (!indexRecord?.index || (binding !== undefined && (!binding || binding !== lensBinding(options.requestContext)))) {
    return { memories: baseMemories, lensMemories: [], communities: [], timedOut: false, reason: "missing_index" };
  }
  // 7.27.0: checked outside the mtime cache; an index of another embedding space gives base recall until rebuilt.
  if (isEmbeddingSpaceStale(indexRecord.index.embeddingSpace, options.embeddingSpace ?? getActiveEmbeddingSpace())) {
    return { memories: baseMemories, lensMemories: [], communities: [], timedOut: false, reason: "stale_index" };
  }

  const work = selectLensMemories(baseMemories, { ...options, indexRecord }, config);
  try {
    const result = await Promise.race([
      work,
      new Promise(resolve => setTimeout(() => resolve({ timedOut: true }), config.timeoutMs)),
    ]);
    if (result?.timedOut) {
      return { memories: baseMemories, lensMemories: [], communities: [], timedOut: true, reason: "timeout" };
    }
    return {
      memories: [...baseMemories, ...(result.lensMemories || [])],
      lensMemories: result.lensMemories || [],
      communities: result.communities || [],
      timedOut: false,
      reason: result.reason || "applied",
    };
  } catch (_err) {
    return { memories: baseMemories, lensMemories: [], communities: [], timedOut: false, reason: "error" };
  }
}
