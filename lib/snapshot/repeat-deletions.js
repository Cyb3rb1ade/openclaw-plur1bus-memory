/**
 * lib/snapshot/repeat-deletions.js: close recorded deletions again in a store that may be older than them. A restored
 * snapshot (`reapply-tombstones.js`) and the return to the previous embedding generation (engine) share it.
 */

import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  cardFingerprint, contentFingerprint, isForgetApplied, listRegistryAgents, openForgetIntents, readRemovals, readTombstoneRegistry, tombstoneBlocksCapture,
} from "../tombstone.js";
import { createDbAdapter } from "../db-adapter.js";
import { findSharedPoolTableDirs } from "../fts-index-maintenance.js";
import { openExistingMemories } from "../providers/dimension-guard.js";
import { safeAgentId, safeUuid } from "../sql-safety.js";
import { parseMemoryTimestamp } from "../temporal-provenance.js";

const isDirectory = path => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * Whether a row was written after the deletion: the text was allowed again and stored on purpose. A new version and
 * an imported card keep the old `createdAt`, `versionCreatedAt` is their own time. An unknown time proves nothing.
 */
function writtenAfter(row, { deletedAt }) {
  const written = Math.max(...[row.createdAt, row.versionCreatedAt].map(time => parseMemoryTimestamp(time) ?? 0));
  return written > (parseMemoryTimestamp(deletedAt) ?? Infinity);
}

/** Rows that repeat a forgotten text would bring it back, see findBlockingTombstoneForCapture. */
function forgottenContent(agentId, tombstones) {
  const empty = contentFingerprint("");
  const byFingerprint = Map.groupBy(tombstones, tombstone => tombstone.contentFingerprint);
  return row => {
    const fingerprint = cardFingerprint(row);
    return fingerprint !== empty && (byFingerprint.get(fingerprint) ?? []).some(tombstone => !writtenAfter(row, tombstone) && tombstoneBlocksCapture(tombstone, {
      agentId, scope: row.scope, workspaceIdentity: row.workspaceId || row.workspaceKey, ownerUserId: row.ownerUserId,
    }));
  };
}

const FOLDER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * The folders that may hold the row an open `/forget` named, as `at` maps the paths of the live store.
 * Records up to 7.29.3 name no place, then every namespace and generation counts.
 */
function intentFolders(baseDbPath, agentId, op, at) {
  const holdsTable = folder => folder && isDirectory(join(folder, "memories.lance"));
  if (op.refs?.route) {
    const { generation = "", namespace = "" } = op.refs.route;
    if ([generation, namespace].some(part => part && !FOLDER_NAME.test(part))) return [];
    // A configured path can end in the writer namespace itself.
    const bases = generation ? [join(baseDbPath, "generations", generation)] : [baseDbPath, ...(namespace ? [dirname(baseDbPath)] : [])];
    return bases.map(base => at(join(base, namespace, agentId))).filter(holdsTable).slice(0, 1);
  }
  const below = path => {
    const folder = at(path);
    return folder && isDirectory(folder) ? readdirSync(folder).filter(name => FOLDER_NAME.test(name)).map(name => join(path, name)) : [];
  };
  const bases = [baseDbPath, ...below(join(baseDbPath, "generations"))];
  return [...new Set(bases.flatMap(base => [base, ...below(base)]).map(base => at(join(base, agentId))).filter(holdsTable))];
}

/**
 * Whether a `/forget` without a final record deleted its row: it is still running, or the process ended in between.
 * The registry line alone does not say so.
 * @returns {Promise<boolean|undefined>} Undefined when the row is not found or cannot be read
 */
async function forgetTookEffect(baseDbPath, agentId, op, at) {
  let found;
  try {
    for (const folder of intentFolders(baseDbPath, agentId, op, at)) {
      const { db, table } = await openExistingMemories(folder);
      try {
        const rows = await table.query().where(`id = "${safeUuid(op.memoryId)}"`).toArray();
        if (rows.length > 0 && rows.every(row => isForgetApplied(op, row, agentId))) return true;
        if (rows.length > 0) found = false;
      } finally {
        await table.close?.();
        await db.close?.();
      }
    }
  } catch {
    // The caller reports the card as unverified.
    return undefined;
  }
  return found;
}

/**
 * Delete media again with the hard path of the media space. It is loaded only
 * for a store with noted media deletions.
 */
async function reapplyMedia({ storePath, agentId, notes, report }) {
  const { createMediaSpace } = await import("../media/space.js");
  const { createMediaLifecycle } = await import("../media/delete.js");
  const warnings = [];
  const logger = { info() {}, warn: line => warnings.push(String(line)) };
  const space = createMediaSpace({ config: { enabled: true }, baseDbPath: storePath, resolveIdentity: () => null, adoptStoredIdentity: true, logger });
  const life = createMediaLifecycle({ getSpace: async () => space, baseDbPath: storePath, logger });
  let scratchDir;
  try {
    // On the same disk as the store: the rewrite keeps a copy of the other rows here.
    scratchDir = mkdtempSync(join(storePath, ".media-reapply-"));
    const { removed, absent, stillIncomplete } = await life.reapplyDeleted({ agentId, notes, scratchDir });
    for (const memoryId of removed) report.applied.push({ agent: agentId, memoryId });
    for (const memoryId of absent) report.notFound.push({ agent: agentId, memoryId });
    for (const memoryId of stillIncomplete) {
      report.errors.push({ agent: agentId, memoryId, error: `media deletion incomplete${warnings.length ? `: ${warnings.at(-1)}` : ""}` });
    }
  } catch (err) {
    report.errors.push({ agent: agentId, error: `media deletion failed: ${err?.message || String(err)}` });
  } finally {
    await space.shutdown();
    if (scratchDir) rmSync(scratchDir, { recursive: true, force: true });
  }
}

/**
 * Close every recorded deletion again in a store that may be older than it.
 * @param {object} options
 * @param {string} options.baseDbPath Configured store root, the registry lies next to it
 * @param {string} [options.storePath] Copy to reconcile
 * @param {() => {roots: string[], shared: string[]}} options.locate Folders of the private tables and of the shared pools to reconcile
 * @param {boolean} [options.withMedia] Repeat noted media deletions in `storePath` as well
 * @param {boolean} [options.apply]
 * @param {boolean} [options.repairTornTail]
 * @param {(path: string) => string|null} [options.previous] Where a folder of the live store is found as it was before the copy replaced it
 * @param {{takenAt: number, at: (path: string) => string|null}|null} [options.snapshot] When the copy was saved, and where it holds a folder of the live store
 * @returns {Promise<{ok: boolean, report: object}>} `report.withoutTable` names agents with recorded deletions that have no table here,
 *   `report.unverified` unfinished `/forget` calls that were closed although no store shows whether they deleted their card
 */
export async function repeatDeletions({ baseDbPath, storePath = baseDbPath, locate, withMedia = false, apply = false, repairTornTail = false, previous = path => path, snapshot = null }) {
  // Enumerate agents by registry filename.
  const agents = new Set(listRegistryAgents(baseDbPath));

  const report = {
    mode: apply ? "apply" : "dry-run",
    applied: [],
    alreadyTombstoned: [],
    notFound: [],
    errors: [],
    registryErrors: [],
    activeAfterReapply: [],
    withoutTable: [],
    unverified: [],
  };

  for (const agent of agents) {
    let safeAgent;
    try { safeAgent = safeAgentId(agent); } catch {
      report.registryErrors.push({ agent, error: "invalid registry filename" });
      continue;
    }
    // A staged restore must never repair the live registry.
    const readOptions = { repairTornTail: apply && repairTornTail };
    const registry = readTombstoneRegistry(baseDbPath, safeAgent, readOptions);
    const notes = readRemovals(baseDbPath, safeAgent, readOptions);
    let damaged = false;
    for (const source of [registry, notes]) {
      if (!source.ok) {
        report.registryErrors.push({ agent: safeAgent, error: `registry unreadable: ${source.readError}` });
        damaged = true;
      } else if (source.corruptLines > 0) {
        // A damaged record could hide a committed deletion.
        report.registryErrors.push({ agent: safeAgent, error: `corrupt registry lines: ${source.corruptLines}. A torn last line is repaired by scripts/reapply-tombstones.mjs --apply` });
        damaged = true;
      }
    }
    if (damaged) continue;
    const tombstones = registry.tombstones.filter((t) => t.status === "committed");
    for (const op of openForgetIntents(registry.tombstones)) {
      let applied = await forgetTookEffect(baseDbPath, safeAgent, op, previous);
      // On a new machine there is no previous store. A copy saved after the process ended shows the outcome as well.
      if (applied === undefined && Date.parse(op.deletedAt) < snapshot?.takenAt) applied = await forgetTookEffect(baseDbPath, safeAgent, op, snapshot.at);
      // A lost or damaged store must not bring the card back: the user asked for the deletion.
      if (applied === undefined) report.unverified.push({ agent: safeAgent, memoryId: op.memoryId });
      if (applied !== false) tombstones.push(op);
    }
    const own = notes.removals.filter(note => !note.shared && !note.media);
    const media = notes.removals.filter(note => note.media);
    const sharedIds = notes.removals.filter(note => note.shared).map(note => note.memoryId);
    if (!apply) {
      for (const { memoryId } of [...tombstones, ...notes.removals]) report.applied.push({ agent: safeAgent, memoryId, dryRun: true });
      continue;
    }
    if (media.length && withMedia && isDirectory(storePath)) await reapplyMedia({ storePath, agentId: safeAgent, notes: media, report });
    const ids = [...new Set([...tombstones, ...own].map(t => t.memoryId))];
    const earlierIds = [
      ...tombstones.flatMap(t => [t.previousVersion, ...(t.refs?.previousVersions ?? [])]),
      ...own.flatMap(note => note.previousVersions),
    ].filter(Boolean);
    if (!ids.length && !sharedIds.length) continue;
    const targets = [];
    try {
      const { roots, shared } = locate();
      if (ids.length) {
        const match = { isForgotten: forgottenContent(safeAgent, tombstones) };
        // An agent created after the snapshot, or removed long ago, has no
        // table in this copy. There is nothing to bring back to life.
        for (const root of roots) if (isDirectory(join(root, safeAgent))) targets.push({ root, table: safeAgent, ids, earlierIds, match });
      }
      if (sharedIds.length) {
        // Only the agent's own copies: the note proves no right to other rows.
        const match = { belongs: row => row.sourceAgentId === safeAgent };
        for (const dir of shared.flatMap(findSharedPoolTableDirs)) {
          targets.push({ root: dirname(dir), table: basename(dir), ids: sharedIds, earlierIds: [], match });
        }
      }
    } catch (err) {
      report.errors.push({ agent: safeAgent, error: err?.message || String(err) });
      continue;
    }
    const missing = (ids.length && !targets.some(target => target.ids === ids) ? ids.length : 0)
      + (sharedIds.length && !targets.some(target => target.ids === sharedIds) ? sharedIds.length : 0);
    if (missing) report.withoutTable.push({ agent: safeAgent, deletions: missing });
    const closed = new Set();
    const present = new Set();
    let failed = false;
    for (const target of targets) {
      const adapter = createDbAdapter({ basePath: target.root, registryRoot: baseDbPath, logger: { info() {}, warn() {} } });
      try {
        const close = () => adapter.closeDeletedVersions(target.table, target.ids, target.earlierIds, target.match);
        const result = await close();
        for (const memoryId of result?.closed ?? []) closed.add(memoryId);
        for (const memoryId of result?.present ?? []) present.add(memoryId);
        // Read the rows again: nothing deleted may be left open.
        for (const memoryId of (await close())?.closed ?? []) report.activeAfterReapply.push({ agent: safeAgent, memoryId });
      } catch (err) {
        failed = true;
        report.errors.push({ agent: safeAgent, error: err?.message || String(err) });
      } finally {
        await adapter.shutdown();
      }
    }
    if (failed) continue;
    for (const memoryId of new Set([...ids, ...sharedIds])) {
      const entry = { agent: safeAgent, memoryId };
      if (closed.delete(memoryId)) report.applied.push(entry);
      else if (present.has(memoryId)) report.alreadyTombstoned.push(entry);
      else report.notFound.push(entry);
    }
    for (const memoryId of closed) report.applied.push({ agent: safeAgent, memoryId });
  }
  const ok = !report.errors.length && !report.registryErrors.length && !report.activeAfterReapply.length;
  return { ok, report };
}
