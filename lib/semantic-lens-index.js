import { groupAddressingWeight, originRelation } from "./recall-context.js";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tokenize } from "./text-utils.js";
import { checkAccess } from "./acl-middleware.js";
import { canUseForAutomation } from "./critical-review.js";
import { stableIdentityHash } from "./memory-request-context.js";
import { isSafeAgentId } from "./sql-safety.js";
import { chunkGroupKey, createIncludedTextMatcher, isWholeOf, projectRecallEntry } from "./recall-pipeline.js";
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

/** `run.expired` is set at the timeout. From then on nothing is read, admitted or picked any more. */
async function selectLensMemories(baseMemories, options, config, run) {
  if (options.lookupDelayMs > 0) {
    await new Promise(resolve => setTimeout(resolve, options.lookupDelayMs));
    if (run.expired) return null;
  }
  const index = options.indexRecord?.index || options.index;
  if (!index) return { lensMemories: [], communities: [], reason: "missing_index" };
  const baseIds = new Set((baseMemories || []).map(memoryIdOf).filter(Boolean));
  const sources = (baseMemories || []).filter(memory => canUseForAutomation(memory?.entry ?? memory));
  const isIncluded = createIncludedTextMatcher((baseMemories || []).map(memory => memory?.entry ?? memory));
  const baseText = sources.map(extractText).filter(Boolean).join(" ");
  const baseTokens = significantTokenSet(baseText);
  const communities = distinctCommunities(sources, index, config.maxCommunities);
  if (communities.length === 0) return { lensMemories: [], communities, reason: "no_community_match" };

  const picked = [];
  const rowOf = new Map();
  const pickedIds = new Set(baseIds);
  const deferred = [];
  const foreign = entry => options.contextRequest && originRelation(entry, options.contextRequest) !== "sameChat";
  const foreignLimit = options.contextWeighting?.maxForeignPerBlock ?? Infinity;
  const foreignSources = sources.filter(item => foreign(item.entry ?? item)).length;

  const hasRoom = (kept, role) => kept.length < config.maxLensMemories
    && (role !== "bridge" || kept.filter(item => item.semanticLens.role === "bridge").length < config.maxBridgeMemories)
    && (role !== "faded" || kept.filter(item => item.semanticLens.role === "faded").length < config.maxFadedMemories);
  // A picked part can still give its place to the original.
  const canPick = (id, role) => Boolean(id && !pickedIds.has(id)
    && hasRoom(picked.filter(kept => !chunkGroupKey(rowOf.get(kept))), role));
  const pick = (id, candidate) => {
    const row = rowOf.get(candidate);
    if (pickedIds.has(id) || picked.some(kept => isWholeOf(rowOf.get(kept), row))) return;
    // An original takes the place of its parts that were picked before it.
    const rest = picked.filter(kept => !isWholeOf(row, rowOf.get(kept)));
    if (!hasRoom(rest, candidate.semanticLens.role)) return;
    if (foreign(candidate.entry) && foreignSources + rest.filter(kept => foreign(kept.entry)).length >= foreignLimit) return;
    pickedIds.add(id);
    const place = picked.findIndex(kept => !rest.includes(kept));
    rest.splice(place < 0 ? rest.length : place, 0, candidate);
    picked.splice(0, picked.length, ...rest);
  };

  run.finish = () => {
    for (const [id, candidate] of deferred.splice(0)) pick(id, candidate);
    return { lensMemories: [...picked], communities, reason: picked.length ? "applied" : "no_hydrated_candidates" };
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
    } catch (err) {
      // Fall back to hydrateMemory per ID below.
      options.logger?.debug?.(`semantic-lens: batch lookup of ${missingIds.length} row(s) failed: ${err?.code || err?.name || "error"}`);
    }
    if (run.expired) return null;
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
    if (run.expired || !canPick(id, role)) return;
    const entry = await hydrateMemory(id, effectiveOptions);
    if (run.expired) return;
    if (entry) run.checked++;
    if (entry && options.admitMemory && !options.admitMemory(entry)) return;
    // Index membership grants no access. Check hydrated rows before they
    // consume a slot, including when the caller used a batch lookup.
    if (!canUseForAutomation(entry) || (memoryIdOf(entry) && memoryIdOf(entry) !== id)) return;
    if (options.requestContext && !checkAccess(options.requestContext, entry).allowed) return;
    if (entry.expiresAt > 0 && entry.expiresAt <= Date.now()) return;
    if (options.exclusionReason?.(entry)) return;
    const row = { ...projectRecallEntry(entry), id };
    if (isIncluded(row)) return;
    const candidateText = extractText(entry);
    if (!hasSignificantTokenOverlap(candidateText, baseTokens)) return;
    const candidate = {
      entry: { ...entry, id: memoryIdOf(entry) || id },
      score: 0,
      source: "semantic_lens",
      semanticLens: { role, communityId },
    };
    rowOf.set(candidate, row);
    // Index candidates have no relevance scores; use the address factor as
    // priority before applying the existing quotas.
    const weight = groupAddressingWeight(entry, options.contextWeighting);
    if (weight < 1) {
      candidate.contextWeight = weight;
      deferred.push([id, candidate]);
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

  return run.expired ? null : run.finish();
}

/**
 * Append a few associative memories from a precomputed Semantic Lens index.
 * Normal recall remains primary. A timeout keeps the memories picked so far, an error returns base
 * memories unchanged.
 *
 * @param {Array} baseMemories Recall results shaped like {entry, score}
 * @param {object} options semanticLens config, index, logger and row lookup: `getMemoriesByIds(ids)` reads all
 *   candidates at once, `getMemoryById(id)` one. `admitMemory(row)` is asked for each row before it takes a slot.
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

  const run = { expired: false, checked: 0, finish: null };
  let timer = null;
  try {
    const result = await Promise.race([
      selectLensMemories(baseMemories, { ...options, indexRecord }, config, run),
      new Promise(resolve => {
        timer = setTimeout(() => {
          run.expired = true;
          resolve({ lensMemories: [], communities: [], ...run.finish?.(), timedOut: true, reason: "timeout" });
        }, config.timeoutMs);
      }),
    ]);
    if (result.timedOut) {
      options.logger?.debug?.(`semantic-lens: timeout after ${config.timeoutMs} ms, checked=${run.checked} kept=${result.lensMemories.length}`);
    }
    return {
      memories: result.lensMemories.length ? [...baseMemories, ...result.lensMemories] : baseMemories,
      lensMemories: result.lensMemories,
      communities: result.communities || [],
      timedOut: result.timedOut === true,
      reason: result.reason || "applied",
    };
  } catch (err) {
    options.logger?.debug?.(`semantic-lens: selection failed: ${err?.code || err?.name || "error"}`);
    return { memories: baseMemories, lensMemories: [], communities: [], timedOut: false, reason: "error" };
  } finally {
    clearTimeout(timer);
  }
}
