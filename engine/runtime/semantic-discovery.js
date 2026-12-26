/**
 * engine/runtime/semantic-discovery.js — semantic-link discovery batching and its per-run statistics.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { discoverObsidianWorkspaces, materializableMemoryRecords } from "../../lib/obsidian-bridge.js";
import { discoverSemanticLinks } from "../../lib/obsidian/semantic-link-discoverer.js";
import { mirrorFilter, openVaultRun, writeMemoryNotesAsync } from "../../lib/obsidian/memory-note-writer.js";
import { mutationAllowed } from "../../lib/obsidian-mutation-policy.js";
import { loadLinkIndexAsync, updateLinkIndex } from "../../lib/obsidian/link-index.js";
import { buildSemanticLensIndexAsync, loadLensNeighbours, saveAgentLens, saveSemanticLensIndexAsync } from "../../lib/semantic-lens-writer.js";
import { isSafeUuid } from "../../lib/sql-safety.js";
import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { checkAccess } from "../../lib/acl-middleware.js";
import { canUseForAutomation } from "../../lib/critical-review.js";
import { rowVersionDifference } from "../../lib/memory-columns.js";
import { maxDistanceFor, nearestNeighbours, QUERIES_PER_PASS, VECTOR_SCAN_BATCH } from "../../lib/nearest-neighbours.js";
import { safeWarn } from "../../lib/safe-logging.js";
import { describeError } from "../../lib/log-redact.js";
import { embeddingSpaceStamp } from "../../lib/embedding-space.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";

// The Gateway call behind the nightly job gives up after 540 s
// (FEATURE_CRON_TIMEOUT_MS). Both parts end well before that and leave the rest
// to the next run. The first pass of a run always finishes, so that a large
// table or a loaded machine only slows the build down.
const SEMANTIC_LINKS_BUDGET_MS = 420_000;
const LENS_BUDGET_MS = 180_000;
const LENS_MIN_SCORE = 0.78;

const vectorBatches = (db) => db.scanActiveBatches({ batchSize: VECTOR_SCAN_BATCH, withVectors: true });

/** The part of the job's time that one of `left` remaining workspaces may use. */
export function semanticLinksShare(startedAt, left, now = Date.now()) {
  return Math.max(30_000, (startedAt + SEMANTIC_LINKS_BUDGET_MS - now) / left);
}

// Cron has an agent identity, never a user's authority. The engine hydrates
// Lens results from this same private table; do not mix in shared namespaces.
function indexable(row, requestContext, now) {
  return row?.id && (row.scope || "agent-private") === "agent-private"
    && !row.ownerUserId
    && (!(row.workspaceId || row.workspaceKey) || checkAccess(requestContext, { ...row, scope: "workspace" }).allowed)
    && (!row.memoryKind || row.memoryKind === "memory")
    && (!row.status || row.status === "active")
    && !(row.expiresAt > 0 && row.expiresAt <= now)
    && canUseForAutomation(row) && checkAccess(requestContext, row).allowed;
}

/**
 * Build the private Lens from the vectors already in LanceDB. Scan active IDs on
 * every run to retire removals even when the search budget is exhausted. Cache
 * neighbour IDs by vector digest so subsequent runs progress through large DBs.
 * Do not import a vault link index: it may cover another agent or embedding.
 *
 * `maxPerRun` and `budgetMs` bound a run; what they leave open is `deferred`.
 */
export async function refreshAgentLens({
  db, baseDbPath, requestContext, maxPerRun = 5000, budgetMs = LENS_BUDGET_MS, clock = Date.now, logger = db.logger ?? console,
}) {
  const startedAt = clock();
  const space = embeddingSpaceStamp();
  const previous = await loadLensNeighbours(baseDbPath, requestContext);
  const entries = Object.create(null);
  const active = new Map();
  const changed = new Set();
  const reused = new Set();
  const now = Date.now();
  const digest = (vector) => createHash("sha256").update(vector).digest("hex");
  const perPass = Math.min(QUERIES_PER_PASS, maxPerRun);
  let processed = 0, errors = 0;
  // The first vectors to search for. Each later pass collects those of the next one.
  let queries = new Map();
  for await (const batch of vectorBatches(db)) {
    for (const row of batch) {
      if (!indexable(row, requestContext, now) || !row.vector?.length) continue;
      const { id, category, importance, createdAt, updatedAt } = row;
      // Of several rows with one ID the newest counts.
      if (active.has(id) && !(rowVersionDifference(row, active.get(id))?.order > 0)) continue;
      const vector = Float32Array.from(row.vector);
      const hash = digest(vector);
      active.set(id, { id, category, importance, createdAt, updatedAt, agentId: requestContext.agentId, hash });
      const prior = previous[id];
      if (prior?.hash === hash && !prior.retry && Array.isArray(prior.similar)) queries.delete(id);
      else if (queries.has(id) || queries.size < perPass) queries.set(id, vector);
    }
    await yieldToEventLoop();
  }
  const open = new Set();
  let deferred = 0;
  for (const { id, hash } of active.values()) {
    const prior = previous[id];
    if (prior?.hash === hash && !prior.retry && Array.isArray(prior.similar)) {
      entries[id] = { hash, similar: prior.similar };
      reused.add(id);
      continue;
    }
    if (prior && prior.hash !== hash) changed.add(id);
    if (queries.has(id) || open.size < maxPerRun) open.add(id);
    else deferred++;
  }
  let passMs = 0;
  while (queries.size) {
    const passStartedAt = clock();
    if (passMs && passStartedAt - startedAt + passMs > budgetMs) {
      deferred += open.size;
      break;
    }
    const next = new Map();
    try {
      const found = await nearestNeighbours({
        batches: vectorBatches(db), queries, limit: 5, maxDistance: maxDistanceFor(LENS_MIN_SCORE),
        accept: (row, vector) => {
          // Rows written since the first pass wait for the next run.
          if (!indexable(row, requestContext, now) || active.get(row.id)?.hash !== digest(vector)) return false;
          if (next.size < perPass && open.has(row.id) && !queries.has(row.id)) next.set(row.id, vector);
          return true;
        },
      });
      for (const [id, similar] of found) {
        entries[id] = { hash: active.get(id).hash, similar };
        open.delete(id);
        processed++;
      }
    } catch (error) {
      await waitForTimeoutSettlement(error);
      safeWarn(logger, "semantic-lens.search", typeof error === "string" ? new Error(error) : error);
      // A failed search must be retried, never cached as an empty match.
      errors = queries.size;
      deferred += open.size - errors;
      break;
    }
    passMs = clock() - passStartedAt;
    queries = next;
  }
  for (const [id, links] of Object.entries(entries)) {
    // Old incoming edges are invalid too if a target vector changed. Refresh
    // affected sources next time and drop stale edges before publishing.
    const current = links.similar.filter(other => active.has(other) && !(reused.has(id) && changed.has(other)));
    if (current.length !== links.similar.length) links.retry = true;
    links.similar = current;
  }
  // Only the checkpoint advances on a partial run. Readers keep the last
  // complete index (or the legacy workspace fallback) until publication.
  const complete = deferred === 0 && errors === 0;
  const index = complete ? await buildSemanticLensIndexAsync({ linkIndex: { entries }, records: [...active.values()] }) : null;
  await saveAgentLens({ baseDbPath, requestContext, entries, index, space });
  return { written: true, complete, processed, errors, deferred, unchanged: reused.size, ...index?.stats };
}

function semanticDiscoveryStats() {
  return {
    processed: 0,
    skipped: 0,
    unchanged: 0,
    errors: 0,
    mirrorErrors: 0,
    indexUpdated: false,
    blocked: false,
    batchAborted: false,
    deferred: 0,
    deadlineHit: false,
  };
}

function addSemanticDiscoveryStats(total, result = {}) {
  total.processed += result.processed || 0;
  total.skipped += result.skipped || 0;
  total.unchanged += result.unchanged || 0;
  total.errors += result.errors || 0;
  total.indexUpdated = total.indexUpdated || result.indexUpdated === true;
  total.blocked = total.blocked || result.blocked === true;
  total.batchAborted = total.batchAborted || result.batchAborted === true;
  if (result.reason && !total.reason) total.reason = result.reason;
  return total;
}

/**
 * Select the configured Obsidian workspaces owned by a cron's triggering agent.
 *
 * @param {object} rawConfig
 * @param {string} agentId
 * @returns {Array<object>}
 */
export function selectSemanticDiscoveryWorkspaces(rawConfig = {}, agentId) {
  const workspaceAgentId = typeof agentId === "string" ? agentId.trim() : "";
  if (!workspaceAgentId) return [];
  return discoverObsidianWorkspaces(rawConfig, { agentId: workspaceAgentId });
}

/**
 * Take the entries of this agent's removed memories out of the link index. A row
 * in its own table proves that a memory is its own; other entries can belong to
 * another agent of the vault.
 */
async function dropRemovedEntries(db, linkIndex, active, { vaultPath, mayMirror, mutationPolicy }) {
  const ids = Object.keys(linkIndex.entries).filter((id) => !active.has(id) && isSafeUuid(id));
  if (!ids.length || typeof db.findRemoved !== "function") return {};
  const removed = [...await db.findRemoved(ids)].filter(([, row]) => row).map(([id]) => id);
  removed.push(...(await db.findWithheld(ids, mayMirror)).keys());
  if (!removed.length) return {};
  const { written, reason } = await updateLinkIndex(vaultPath, (entries) => {
    for (const id of removed) delete entries[id];
    return entries;
  }, { mutationPolicy });
  return written ? { indexUpdated: true } : { blocked: true, reason };
}

async function runSemanticDiscoveryBatches({
  db, semVaultCfg, pool, logger, defaultAgentId, mutationPolicy, workspaceAliases, exportLens = true,
  budgetMs = SEMANTIC_LINKS_BUDGET_MS - LENS_BUDGET_MS, clock = Date.now,
}) {
  const startedAt = clock();
  const discoveryCfg = semVaultCfg?.graphLinks?.semanticDiscovery || {};
  const batchSize = Math.max(1, Math.min(Number(discoveryCfg.batchSize || 500), 5000));
  let remaining = Math.max(1, Number(discoveryCfg.maxPerRun || 500));
  const total = semanticDiscoveryStats();
  if (!mutationAllowed(mutationPolicy, "semantic_index_write")
    || !mutationAllowed(mutationPolicy, "vault_write")) {
    return { ...total, blocked: true, reason: "bound_confirmation_required" };
  }

  const mayMirror = mirrorFilter({ agentId: semVaultCfg.agentId || defaultAgentId, workspaceId: semVaultCfg.workspaceKey, workspaceAliases });
  const scanBatches = typeof db.scanActiveBatches === "function"
    ? db.scanActiveBatches({ batchSize, withVectors: true })
    : (async function* fallbackScan() { yield await db.scanActive({ withVectors: true }); })();

  let passMs = 0;
  const findNeighbours = async (records, { limit, minScore }) => {
    const passStartedAt = clock();
    if (passMs && passStartedAt - startedAt + passMs > budgetMs) {
      total.deadlineHit = true;
      total.deferred += records.length;
      return new Map();
    }
    const found = await nearestNeighbours({
      batches: vectorBatches(db), limit, maxDistance: maxDistanceFor(minScore),
      queries: new Map(records.map(({ id, vector }) => [id, Float32Array.from(vector)])),
      accept: (row) => (!row.status || row.status === "active") && mayMirror(row),
    });
    passMs = clock() - passStartedAt;
    return found;
  };

  // 7.26.0: the link index (13-15 MB on the big workspaces) is loaded once
  // per run and shared by all batches. A batch with changes adds them to the
  // file as it is then: another agent of the vault can have written meanwhile.
  const linkIndex = await loadLinkIndexAsync(semVaultCfg.vaultPath);
  const discover = async (records, options = {}) => {
    const result = await discoverSemanticLinks(semVaultCfg, records, {
      linkIndex,
      db,
      ...(typeof db.scanActiveBatches === "function" ? { findNeighbours } : {}),
      pool,
      logger,
      defaultAgentId,
      mayMirror,
      maxPerRun: remaining,
      mutationPolicy,
      confirm: true,
      ...options,
    });
    addSemanticDiscoveryStats(total, result);
    return result;
  };
  const active = new Set();
  let stopped = false;

  for await (const batch of scanBatches) {
    const lancedbRecords = Array.isArray(batch) ? batch.filter(mayMirror) : [];
    if (lancedbRecords.length === 0) continue;
    for (const { id } of lancedbRecords) active.add(id);
    const vaultRun = openVaultRun(semVaultCfg.vaultPath);
    let mirror;
    try {
      await vaultRun.enter();
      mirror = await writeMemoryNotesAsync(semVaultCfg, materializableMemoryRecords(lancedbRecords, { preserveOrder: true }), {
        logger, mutationPolicy, agentId: semVaultCfg.agentId || defaultAgentId, workspaceKey: semVaultCfg.workspaceKey,
        archived: vaultRun.archived, canContinue: () => clock() - startedAt < budgetMs,
      });
    } finally {
      vaultRun.close();
    }
    total.mirrorErrors += mirror.errors;
    total.errors += mirror.errors;
    const result = await discover(lancedbRecords);
    // Nur Suchen verbrauchen das Budget. Unveränderte Zeilen kosten einen
    // Hash-Vergleich; zählten sie mit, endete jeder Lauf im ersten, längst
    // indexierten Batch und neue Erinnerungen kämen nie in den Link-Index.
    const consumed = (result.processed || 0) + (result.errors || 0);
    remaining -= Math.max(consumed, 0);
    if (result.batchAborted || remaining <= 0 || clock() - startedAt >= budgetMs) {
      stopped = true;
      total.deadlineHit ||= !result.batchAborted && remaining > 0;
      break;
    }
  }

  // Only a complete scan tells which memories are gone. New and changed ones and
  // their notes come first; what is left of this run goes to the links to removed ones.
  if (!stopped && typeof db.scanActiveBatches === "function") {
    try {
      const stale = new Set(Object.keys(linkIndex.entries).filter((id) => active.has(id)
        && linkIndex.entries[id].similar?.some((other) => !active.has(other))));
      // Another scan for their vectors and one for the search have to fit into the time.
      const elapsedMs = clock() - startedAt;
      if (stale.size && elapsedMs + 2 * (passMs || elapsedMs) > budgetMs) {
        total.deadlineHit = true;
        total.deferred += stale.size;
      } else if (stale.size) {
        const wanted = Math.min(stale.size, remaining, QUERIES_PER_PASS);
        const records = [];
        for await (const batch of vectorBatches(db)) {
          records.push(...batch.filter((row) => stale.has(row.id) && row.vector?.length && mayMirror(row)).slice(0, wanted - records.length));
          if (records.length >= wanted) break;
        }
        total.deferred += stale.size - records.length;
        await discover(records, { refresh: true });
      }
      addSemanticDiscoveryStats(total, await dropRemovedEntries(db, linkIndex, active, { vaultPath: semVaultCfg.vaultPath, mayMirror, mutationPolicy }));
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger?.warn?.(`plur1bus-semantic: link index cleanup failed: ${describeError(err)}`);
      total.errors++;
    }
  }

  // Only explicit vault exports retain this legacy copy. Engine jobs publish
  // the authoritative private Lens independently of the vault.
  if (!exportLens) return total;
  // Die Semantic Lens liest ihre Communities aus semantic-lens-index.json; der
  // Index wird aus den Nachbarlisten von link-index.json gebaut, also nach der
  // Erkennung. Ein Fehler hier darf die Erkennung nicht scheitern lassen.
  try {
    total.lens = await writeSemanticLensForVault({ db, semVaultCfg, batchSize, defaultAgentId, mutationPolicy });
  } catch (err) {
    await waitForTimeoutSettlement(err);
    logger?.warn?.(`plur1bus-semantic: lens index build failed: ${describeError(err)}`);
    total.lens = { written: false, reason: "error" };
  }

  return total;
}

/**
 * Rebuild `.plur1bus/semantic-lens-index.json` for one vault from its link index
 * and the currently active memories (scanned without vectors).
 *
 * @returns {Promise<{written: boolean, reason?: string, communities: number, members: number, edges: number}>}
 */
async function writeSemanticLensForVault({ db, semVaultCfg, batchSize, defaultAgentId, mutationPolicy }) {
  const records = [];
  const keep = (row) => records.push({
    id: row.id,
    category: row.category,
    scope: row.scope,
    agentId: row.agentId,
    storedBy: row.storedBy,
    importance: row.importance,
    createdAt: row.createdAt,
  });
  if (typeof db.scanActiveBatches === "function") {
    for await (const batch of db.scanActiveBatches({ batchSize })) for (const row of batch || []) keep(row);
  } else {
    for (const row of await db.scanActive()) keep(row);
  }
  const index = await buildSemanticLensIndexAsync({
    linkIndex: await loadLinkIndexAsync(semVaultCfg.vaultPath),
    records,
    workspaceId: semVaultCfg.workspaceId || defaultAgentId || "",
  });
  const saved = await saveSemanticLensIndexAsync(semVaultCfg.vaultPath, index, { mutationPolicy });
  return {
    written: saved.written,
    ...(saved.reason ? { reason: saved.reason } : {}),
    communities: index.stats.communities,
    members: index.stats.members,
    edges: index.stats.edges,
  };
}

export { runSemanticDiscoveryBatches };
