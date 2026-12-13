/**
 * engine/runtime/semantic-discovery.js — semantic-link discovery batching and its per-run statistics.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { discoverObsidianWorkspaces } from "../../lib/obsidian-bridge.js";
import { discoverSemanticLinks } from "../../lib/obsidian/semantic-link-discoverer.js";
import { writeMemoryNotesAsync } from "../../lib/obsidian/memory-note-writer.js";
import { mutationAllowed } from "../../lib/obsidian-mutation-policy.js";
import { loadLinkIndexAsync } from "../../lib/obsidian/link-index.js";
import { buildSemanticLensIndexAsync, loadLensNeighbours, saveAgentLens, saveSemanticLensIndexAsync } from "../../lib/semantic-lens-writer.js";
import { createHash } from "node:crypto";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { checkAccess } from "../../lib/acl-middleware.js";
import { canUseForAutomation } from "../../lib/critical-review.js";
import { safeWarn } from "../../lib/safe-logging.js";
import { embeddingSpaceStamp } from "../../lib/embedding-space.js";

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
 */
export async function refreshAgentLens({ db, baseDbPath, requestContext, maxPerRun = 500, logger = db.logger ?? console }) {
  const space = embeddingSpaceStamp();
  const previous = await loadLensNeighbours(baseDbPath, requestContext);
  const entries = Object.create(null);
  const records = [];
  const active = new Set();
  const changed = new Set();
  const reused = new Set();
  const now = Date.now();
  let processed = 0, errors = 0, deferred = 0;
  for await (const batch of db.scanActiveBatches({ batchSize: 250, withVectors: true })) {
    for (const row of batch) {
      if (!indexable(row, requestContext, now) || !row.vector?.length) continue;
      const { id, category, importance, createdAt, vector } = row;
      active.add(id);
      records.push({ id, category, importance, createdAt, agentId: requestContext.agentId });
      const hash = createHash("sha256").update(Float32Array.from(vector)).digest("hex");
      const prior = previous[id];
      if (prior?.hash === hash && !prior.retry && Array.isArray(prior.similar)) {
        entries[id] = { hash, similar: prior.similar };
        reused.add(id);
        continue;
      }
      if (prior && prior.hash !== hash) changed.add(id);
      if (processed + errors >= maxPerRun) { deferred++; continue; }
      try {
        const hits = await db.search(vector, 15, 0.78);
        const similar = hits.map(hit => hit.entry)
          .filter(other => indexable(other, requestContext, now) && other.id !== id)
          .slice(0, 5).map(other => other.id);
        entries[id] = { hash, similar };
        processed++;
      } catch (error) {
        safeWarn(logger, "semantic-lens.search", typeof error === "string" ? new Error(error) : error);
        // A failed search must be retried, never cached as an empty match.
        errors++;
      }
    }
    await yieldToEventLoop();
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
  const index = complete ? await buildSemanticLensIndexAsync({ linkIndex: { entries }, records }) : null;
  await saveAgentLens({ baseDbPath, requestContext, entries, index, space });
  return { written: true, complete, processed, errors, deferred, unchanged: reused.size, ...index?.stats };
}

function semanticDiscoveryStats() {
  return {
    processed: 0,
    skipped: 0,
    unchanged: 0,
    errors: 0,
    indexUpdated: false,
    blocked: false,
    batchAborted: false,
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
  return discoverObsidianWorkspaces(rawConfig, { workspace: workspaceAgentId });
}

async function runSemanticDiscoveryBatches({ db, semVaultCfg, pool, logger, defaultAgentId, mutationPolicy, exportLens = true }) {
  const discoveryCfg = semVaultCfg?.graphLinks?.semanticDiscovery || {};
  const batchSize = Math.max(1, Math.min(Number(discoveryCfg.batchSize || 500), 5000));
  let remaining = Math.max(1, Number(discoveryCfg.maxPerRun || 500));
  const total = semanticDiscoveryStats();
  if (!mutationAllowed(mutationPolicy, "semantic_index_write")
    || !mutationAllowed(mutationPolicy, "vault_write")) {
    return { ...total, blocked: true, reason: "bound_confirmation_required" };
  }

  const scanBatches = typeof db.scanActiveBatches === "function"
    ? db.scanActiveBatches({ batchSize, withVectors: true })
    : (async function* fallbackScan() { yield await db.scanActive({ withVectors: true }); })();

  // 7.26.0: the link index (13-15 MB on the big workspaces) is read once per
  // run and shared by all batches; each batch still saves it when dirty.
  const linkIndex = await loadLinkIndexAsync(semVaultCfg.vaultPath);

  for await (const lancedbRecords of scanBatches) {
    if (!Array.isArray(lancedbRecords) || lancedbRecords.length === 0) continue;
    await writeMemoryNotesAsync(semVaultCfg, lancedbRecords, { logger, mutationPolicy });
    const result = await discoverSemanticLinks(semVaultCfg, lancedbRecords, {
      linkIndex,
      db,
      pool,
      logger,
      defaultAgentId,
      maxPerRun: remaining,
      mutationPolicy,
      confirm: true,
    });
    addSemanticDiscoveryStats(total, result);
    // Nur Suchen verbrauchen das Budget. Unveränderte Zeilen kosten einen
    // Hash-Vergleich; zählten sie mit, endete jeder Lauf im ersten, längst
    // indexierten Batch und neue Erinnerungen kämen nie in den Link-Index.
    const consumed = (result.processed || 0) + (result.errors || 0);
    remaining -= Math.max(consumed, 0);
    if (result.batchAborted || remaining <= 0) break;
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
    logger?.warn?.(`plur1bus-semantic: lens index build failed: ${err?.message || String(err)}`);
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
