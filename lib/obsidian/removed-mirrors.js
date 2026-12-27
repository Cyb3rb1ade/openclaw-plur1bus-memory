/**
 * Mirror notes of memories that left the live store. Every write that ends a
 * memory notes its ID next to the deletion registry before it runs; the bridge
 * then reads the row again and archives the note only if the memory is gone.
 */

import { appendFileSync, copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomicSync } from "../atomic-file.js";
import { describeError } from "../log-redact.js";
import { withRegistryLock } from "../registry-lock.js";
import { safeAgentId, safeUuid } from "../sql-safety.js";
import { tombstoneRegistryDir } from "../tombstone.js";
import { legacyMirrorProof } from "./memory-note-writer.js";

// Per store root: the bridge that decides whether to note, and the running services.
const watchers = new Map();
const listeners = new Map();

// Not `.jsonl` or `.removals.log`: those files hold deletions a restore repeats.
const pendingFile = (baseDbPath, agentId) => join(tombstoneRegistryDir(resolve(baseDbPath)), `${safeAgentId(agentId)}.mirrors.log`);
const LINE = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}) (\d+)(?: ([0-9a-f]{64}(?:,[0-9a-f]{64})*))?$/i;
const noteLine = (id, { at, proof }) => `\n${id} ${at}${proof ? ` ${proof}` : ""}`;

function readPending(file) {
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const pending = new Map();
  let damaged = false;
  for (const line of text.split("\n")) {
    const match = LINE.exec(line);
    // A second removal of the same memory no longer finds its text.
    if (match) pending.set(match[1], { at: Number(match[2]), proof: match[3] ?? pending.get(match[1])?.proof });
    else if (line) damaged = true;
  }
  return { pending, damaged };
}

function rewrite(file, pending) {
  if (pending.size) writeFileAtomicSync(file, [...pending].map(([id, note]) => noteLine(id, note)).join(""));
  else rmSync(file, { force: true });
}

/**
 * IDs whose mirror still has to be checked, with the time of the last note and,
 * for a deleted row, the proof of what an unstamped mirror of it contains.
 * A damaged file is set aside, its readable lines stay in use.
 * @param {string} baseDbPath
 * @param {string} agentId
 * @param {object} [logger]
 * @returns {Map<string, {at: number, proof?: string}>}
 */
export function pendingMirrorRemovals(baseDbPath, agentId, logger) {
  const file = pendingFile(baseDbPath, agentId);
  const seen = readPending(file);
  if (!seen.damaged) return seen.pending;
  // Another process may just have been writing the last line: look again under the lock.
  return withRegistryLock(`${file}.lock`, () => {
    const { pending, damaged } = readPending(file);
    if (damaged) {
      copyFileSync(file, `${file}.damaged`);
      rewrite(file, pending);
      logger?.warn?.(`plur1bus-obsidian-bridge: damaged mirror removal notes of agent=${agentId} set aside, ${pending.size} readable`);
    }
    return pending;
  });
}

// One line per ID: a cleanup ends thousands of rows one by one while others may still wait.
function notePending(baseDbPath, agentId, rows) {
  const file = pendingFile(baseDbPath, agentId);
  mkdirSync(dirname(file), { recursive: true });
  const at = Date.now();
  const text = rows.map(row => noteLine(row.id, { at, proof: row.text === undefined ? "" : legacyMirrorProof(row) })).join("");
  withRegistryLock(`${file}.lock`, () => appendFileSync(file, text));
}

/** Forget the given notes, except those renewed since they were read. */
export function settleMirrorRemovals(baseDbPath, agentId, settled) {
  if (!settled.length) return;
  const file = pendingFile(baseDbPath, agentId);
  withRegistryLock(`${file}.lock`, () => {
    const { pending } = readPending(file);
    for (const [id, { at }] of settled) if (pending.get(id)?.at === at) pending.delete(id);
    rewrite(file, pending);
  });
}

/**
 * Let a bridge decide which removals below a store root are noted. Without one
 * nothing is. The host also registers the plugin for a mere tool listing, so a
 * later bridge replaces the earlier one instead of adding to it. It stays after
 * a stop: removals until the next start are caught up.
 * @param {string} baseDbPath
 * @param {{concerns: (agentId: string) => boolean, logger?: object}} watcher
 */
export function watchMemoryRemovals(baseDbPath, watcher) {
  watchers.set(resolve(baseDbPath), watcher);
}

/**
 * Tell a running service about every noted removal below a store root.
 * @param {string} baseDbPath
 * @param {() => void} removed
 * @returns {() => void} Ends the notification.
 */
export function onMemoryRemoval(baseDbPath, removed) {
  const root = resolve(baseDbPath);
  if (!listeners.has(root)) listeners.set(root, new Set());
  listeners.get(root).add(removed);
  return () => {
    listeners.get(root)?.delete(removed);
    if (!listeners.get(root)?.size) listeners.delete(root);
  };
}

/**
 * Run a write that ends memories. The note comes first, so that a crash or a
 * late commit after a timeout cannot lose it; a write that fails leaves a note
 * about a live row, which has no effect. A failed note never stops the write.
 *
 * @param {string} root Store root
 * @param {string} agentId
 * @param {(string|object)[]|(() => Promise<(string|object)[]>)} removed IDs, or rows with
 *   `id`, `text` and `MIRROR_SOURCE_FIELDS` where the write deletes them and nobody can read them later
 * @param {() => Promise<unknown>} run
 * @returns {Promise<unknown>}
 */
export async function withMirrorRemoval(root, agentId, removed, run) {
  const watcher = watchers.get(resolve(root));
  let noted = false;
  try {
    if (watcher?.concerns(agentId)) {
      const rows = (typeof removed === "function" ? await removed() : removed).map(row => typeof row === "string" ? { id: row } : row);
      for (const { id } of rows) safeUuid(id);
      if (rows.length) notePending(root, agentId, rows);
      noted = rows.length > 0;
    }
  } catch (error) {
    watcher.logger?.warn?.(`plur1bus-obsidian-bridge: mirror removal not noted for agent=${agentId}: ${describeError(error)}`);
  }
  const result = await run();
  if (noted) for (const listener of listeners.get(resolve(root)) ?? []) listener();
  return result;
}
