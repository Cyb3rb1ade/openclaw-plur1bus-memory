/**
 * Writer for the precomputed community index the Semantic Lens recall booster
 * reads (lib/semantic-lens-index.js). The engine publishes a private index;
 * the original vault export functions retain their Obsidian mutation gates.
 *
 * Until 7.20.3 nothing produced this file: the reader shipped in 6.6.0, the
 * three live indexes were generated once by hand on 2026-06-14, and the 6.8.7
 * changelog wrongly listed it as part of the nightly semantic discovery.
 *
 * The writer needs no searches of its own. The nightly discovery already stores
 * each memory's nearest neighbours in `link-index.json` (`entries[id].similar`);
 * those pairs are the edges of the graph clustered here.
 */
import { join } from "node:path";
import { atomicWriteText, atomicWriteTextAsync, canonicalVaultTarget } from "./obsidian/safe-paths.js";
import { embeddingSpaceStamp, isEmbeddingSpaceStale } from "./embedding-space.js";
import { lstat, readFile } from "node:fs/promises";
import { ensurePrivateDir, PRIVATE_FILE_MODE } from "./private-fs.js";
import { writeFileAtomic } from "./atomic-file.js";
import { semanticLensStorage } from "./semantic-lens-index.js";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";

// Work items (link entries, graph nodes, communities) between two pauses of an async build.
const LENS_YIELD_EVERY = 500;
import { mutationAllowed } from "./obsidian-mutation-policy.js";

const INDEX_PATH_REL = join(".plur1bus", "semantic-lens-index.json");
const MAX_ITERATIONS = 20;
const MAX_LABEL_VALUES = 5;

export const SEMANTIC_LENS_WRITER_DEFAULTS = Object.freeze({
  minCommunitySize: 2,
  maxRepresentatives: 3,
  maxBridges: 5,
  maxFaded: 3,
});

function ownerOf(record) {
  return String(record.agentId || record.storedBy || "");
}

function createdAtMs(record) {
  const n = Number(record.createdAt);
  return Number.isFinite(n) ? n : 0;
}

function importanceOf(record) {
  const n = Number(record.importance);
  return Number.isFinite(n) ? n : 0.5;
}

/**
 * Undirected adjacency over active memories, from the link index's neighbour lists.
 * Ids missing from `active` (archived, superseded, deleted since) are dropped.
 */
function* buildAdjacency(linkEntries, active) {
  const adjacency = new Map();
  const link = (a, b) => {
    if (!adjacency.has(a)) adjacency.set(a, new Set());
    adjacency.get(a).add(b);
  };
  let visited = 0;
  for (const [id, entry] of Object.entries(linkEntries || {})) {
    if (++visited % LENS_YIELD_EVERY === 0) yield;
    if (!active.has(id) || !Array.isArray(entry?.similar)) continue;
    for (const other of entry.similar) {
      if (typeof other !== "string" || other === id || !active.has(other)) continue;
      link(id, other);
      link(other, id);
    }
  }
  return adjacency;
}

/**
 * Deterministic community detection: the local-moving phase of Louvain. Each
 * memory starts alone and moves to the neighbouring community with the largest
 * modularity gain; nodes are visited in id order and ties keep the current
 * community, then the smaller id, so the same graph always yields the same
 * communities. (Plain label propagation with smallest-label ties merges two
 * groups joined by a single edge.)
 *
 * @returns {Map<string, string>} memory id -> community key
 */
function* detectCommunities(adjacency) {
  const nodes = [...adjacency.keys()].sort();
  let twoM = 0;
  for (const id of nodes) twoM += adjacency.get(id).size;
  const community = new Map(nodes.map((id) => [id, id]));
  if (twoM === 0) return community;
  const total = new Map(nodes.map((id) => [id, adjacency.get(id).size]));
  for (let round = 0; round < MAX_ITERATIONS; round++) {
    let moved = false;
    let visited = 0;
    for (const id of nodes) {
      if (++visited % LENS_YIELD_EVERY === 0) yield;
      const degree = adjacency.get(id).size;
      const current = community.get(id);
      total.set(current, total.get(current) - degree);
      const links = new Map();
      for (const neighbour of adjacency.get(id)) {
        const c = community.get(neighbour);
        links.set(c, (links.get(c) || 0) + 1);
      }
      const gain = (c) => (links.get(c) || 0) - ((total.get(c) || 0) * degree) / twoM;
      let best = current;
      let bestGain = gain(current);
      for (const c of [...links.keys()].sort()) {
        const g = gain(c);
        if (g > bestGain + 1e-12) {
          best = c;
          bestGain = g;
        }
      }
      total.set(best, (total.get(best) || 0) + degree);
      if (best !== current) {
        community.set(id, best);
        moved = true;
      }
    }
    if (!moved) break;
  }
  return community;
}

function distinctValues(values) {
  return [...new Set(values.filter(Boolean))].sort().slice(0, MAX_LABEL_VALUES);
}

/**
 * Build a Semantic Lens index (format version 1) from the link index and the active memories.
 *
 * Roles per community: representatives are the best connected members (then
 * most important); bridges are members with neighbours in other communities;
 * faded candidates are the oldest non-representative members by `createdAt`
 * (the scan carries no retrieval history, so "faded" means old, not unrecalled).
 *
 * @param {{linkIndex: {entries?: object}, records: Array<object>, workspaceId?: string, now?: Date, options?: object}} input
 * @returns {object} Index object as read by loadSemanticLensIndex, plus `stats`.
 */
export function buildSemanticLensIndex(input) {
  const steps = buildSemanticLensIndexSteps(input);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

/**
 * Same index as `buildSemanticLensIndex`, computed in slices: the build yields
 * to the event loop every `LENS_YIELD_EVERY` link entries / graph nodes /
 * communities (7.26.0; for a 13 MB link index the synchronous build alone was a
 * multi-second block in the nightly semantic-link job). The slices are plain
 * pauses of one deterministic computation, so the result is identical.
 *
 * @param {{linkIndex: {entries?: object}, records: Array<object>, workspaceId?: string, now?: Date, options?: object}} input
 * @returns {Promise<object>}
 */
export async function buildSemanticLensIndexAsync(input) {
  const steps = buildSemanticLensIndexSteps(input);
  let step = steps.next();
  while (!step.done) {
    await yieldToEventLoop();
    step = steps.next();
  }
  return step.value;
}

function* buildSemanticLensIndexSteps({ linkIndex, records, workspaceId = "", now = new Date(), options = {} }) {
  const cfg = { ...SEMANTIC_LENS_WRITER_DEFAULTS, ...options };
  const active = new Map();
  for (const record of records || []) {
    if (record?.id) active.set(String(record.id), record);
  }
  const adjacency = yield* buildAdjacency(linkIndex?.entries, active);
  const label = yield* detectCommunities(adjacency);

  const members = new Map();
  for (const [id, l] of label) {
    if (!members.has(l)) members.set(l, []);
    members.get(l).push(id);
  }

  const communities = {};
  const memoryToCommunity = {};
  let edgeCount = 0;
  for (const set of adjacency.values()) edgeCount += set.size;

  let communityVisits = 0;
  for (const ids of members.values()) {
    if (++communityVisits % LENS_YIELD_EVERY === 0) yield;
    if (ids.length < cfg.minCommunitySize) continue;
    ids.sort();
    // The smallest member id names the community, so the id survives nights
    // in which the rest of the membership changes.
    const communityId = `lens-${ids[0]}`;
    const inside = new Set(ids);
    const internalDegree = new Map();
    const externalDegree = new Map();
    for (const id of ids) {
      let internal = 0;
      let external = 0;
      for (const neighbour of adjacency.get(id)) {
        if (inside.has(neighbour)) internal++;
        else external++;
      }
      internalDegree.set(id, internal);
      externalDegree.set(id, external);
      memoryToCommunity[id] = communityId;
    }
    const representatives = [...ids]
      .sort((a, b) => internalDegree.get(b) - internalDegree.get(a)
        || importanceOf(active.get(b)) - importanceOf(active.get(a))
        || (a < b ? -1 : 1))
      .slice(0, cfg.maxRepresentatives);
    const representativeSet = new Set(representatives);
    const bridges = ids
      .filter((id) => externalDegree.get(id) > 0)
      .sort((a, b) => externalDegree.get(b) - externalDegree.get(a) || (a < b ? -1 : 1))
      .slice(0, cfg.maxBridges);
    const faded = ids
      .filter((id) => !representativeSet.has(id))
      .sort((a, b) => createdAtMs(active.get(a)) - createdAtMs(active.get(b))
        || importanceOf(active.get(a)) - importanceOf(active.get(b))
        || (a < b ? -1 : 1))
      .slice(0, cfg.maxFaded);
    const rows = ids.map((id) => active.get(id));
    communities[communityId] = {
      id: communityId,
      size: ids.length,
      representativeMemoryIds: representatives,
      bridgeMemoryIds: bridges,
      fadedCandidateMemoryIds: faded,
      labels: {
        category: distinctValues(rows.map((r) => r.category)),
        scope: distinctValues(rows.map((r) => r.scope || "agent-private")),
        agent: distinctValues(rows.map(ownerOf)),
      },
    };
  }

  return {
    version: 1,
    generatedAt: now.toISOString(),
    workspaceId: String(workspaceId || ""),
    memoryToCommunity,
    communities,
    stats: {
      memories: active.size,
      linkedMemories: adjacency.size,
      edges: edgeCount / 2,
      communities: Object.keys(communities).length,
      members: Object.keys(memoryToCommunity).length,
    },
  };
}

function withSpaceStamp(index) {
  const stamp = embeddingSpaceStamp();
  return stamp ? { ...index, embeddingSpace: stamp } : index;
}

/** The nightly job alone reads this checkpoint. An invalid file means a fresh build. */
export async function loadLensNeighbours(baseDbPath, requestContext) {
  const { linksPath, binding } = semanticLensStorage(baseDbPath, requestContext);
  try {
    if (!(await lstat(linksPath)).isFile()) return {};
    const data = JSON.parse(await readFile(linksPath, "utf8"));
    if (data?.version === 1 && data.binding === binding && !isEmbeddingSpaceStale(data.embeddingSpace)) {
      return data.entries || {};
    }
  } catch (err) {
    if (err.code !== "ENOENT" && !(err instanceof SyntaxError)) throw err;
  }
  return {};
}

/** Save the private checkpoint and publish the index only when the build is complete. */
export async function saveAgentLens({ baseDbPath, requestContext, entries, index, space }) {
  const { dir, path, linksPath, binding } = semanticLensStorage(baseDbPath, requestContext);
  ensurePrivateDir(dir);
  const publish = async (target, data) => {
    if (space !== embeddingSpaceStamp()) throw new Error("Semantic lens embedding space changed during build");
    await writeFileAtomic(target, JSON.stringify(withSpaceStamp({ ...data, binding })), { mode: PRIVATE_FILE_MODE });
  };
  await publish(linksPath, { version: 1, entries });
  if (index) await publish(path, index);
}

/**
 * Write the Lens index under the same gates as the link index.
 *
 * @param {string} vaultPath Workspace (vault) root; the reader resolves `<workspaceDir>/.plur1bus/`.
 * @param {object} index Result of buildSemanticLensIndex.
 * @param {{mutationPolicy?: object}} [options]
 * @returns {{written: boolean, path?: string, reason?: string}}
 */
export function saveSemanticLensIndex(vaultPath, index, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "semantic_index_write")
    || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { written: false, reason: "mutation_policy_denied" };
  }
  const indexPath = canonicalVaultTarget(vaultPath, join(vaultPath, INDEX_PATH_REL));
  if (!indexPath) return { written: false, reason: "symlink_blocked" };
  atomicWriteText(indexPath, JSON.stringify(withSpaceStamp(index)));
  return { written: true, path: indexPath };
}

/**
 * Asynchronous `saveSemanticLensIndex` (same gates, temp-file-and-rename via `fs/promises`).
 *
 * @param {string} vaultPath
 * @param {object} index
 * @param {{mutationPolicy?: object}} [options]
 * @returns {Promise<{written: boolean, path?: string, reason?: string}>}
 */
export async function saveSemanticLensIndexAsync(vaultPath, index, options = {}) {
  if (!mutationAllowed(options.mutationPolicy, "semantic_index_write")
    || !mutationAllowed(options.mutationPolicy, "vault_write")) {
    return { written: false, reason: "mutation_policy_denied" };
  }
  const indexPath = canonicalVaultTarget(vaultPath, join(vaultPath, INDEX_PATH_REL));
  if (!indexPath) return { written: false, reason: "symlink_blocked" };
  await atomicWriteTextAsync(indexPath, JSON.stringify(withSpaceStamp(index)));
  return { written: true, path: indexPath };
}
