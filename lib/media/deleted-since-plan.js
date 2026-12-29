/**
 * lib/media/deleted-since-plan.js: write-ahead list of the media rows that were hard-deleted while a media migration is open
 * (design media-switch-design.md 4.5). The list holds ids only (mode 0600, atomic); the scrub of the target before the switch (package 13b) reads it.
 *
 * Loaded only behind `mediaSpace.enabled`, from `lib/media/delete.js`. It starts no timer and no process.
 */

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync, constants } from "node:fs";
import { dirname, join } from "node:path";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { securePath } from "../platform.js";
import { readMigrationStateFile } from "../reembedding/state-store.js";
import { resolveInside } from "../sql-safety.js";
import { mediaRegisterPaths } from "./generation-register.js";

/** Migration states in which a target generation can exist and a delete must be listed. */
export const OPEN_MIGRATION_STATES = Object.freeze([
  "planned", "confirmed", "running", "validating", "ready_to_switch", "switching", "rollback_planned", "rolling_back",
]);
/** Schema tag of the list file. */
export const DELETED_SINCE_PLAN_SCHEMA = "plur1bus.media-deleted-since-plan/1";

const POSIX_MODES = process.platform !== "win32";
const MIGRATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ROW_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

function listPath(baseDbPath, migrationId) {
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  return resolveInside(stateRoot, "deleted-since-plan", `${migrationId}.json`);
}

/** fsync a file (opened read-write: Windows refuses to flush a read-only handle) or, on POSIX, a directory (read-only). */
function fsyncPath(path, { directory = false } = {}) {
  const fd = openSync(path, directory ? constants.O_RDONLY : constants.O_RDWR);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * Ids of the media migrations that have not finished and so may own a target generation. Reads the state file only; creates nothing.
 * @param {{baseDbPath: string}} input
 * @returns {string[]}
 */
export function openMigrationIds({ baseDbPath }) {
  const { stateRoot } = mediaRegisterPaths(baseDbPath);
  const state = readMigrationStateFile(stateRoot);
  return Object.entries(state.migrations)
    .filter(([id, record]) => MIGRATION_ID_RE.test(id) && OPEN_MIGRATION_STATES.includes(record.state))
    .map(([id]) => id)
    .sort();
}

/**
 * Read the list of one migration.
 * @param {{baseDbPath: string, migrationId: string}} input
 * @returns {string[]} Row ids; empty without a file.
 */
export function readDeletedSincePlan(input) {
  return readRemovedSincePlan(input).ids;
}

/**
 * Both lists of one migration: `ids` were hard-deleted, `left` the delta took out of the target while the row stayed in the live room (its blob could
 * not be copied then). A `left` row may be copied again later; a file written before 7.29.5 has no such list.
 * @param {{baseDbPath: string, migrationId: string}} input
 * @returns {{ids: string[], left: string[]}}
 */
export function readRemovedSincePlan({ baseDbPath, migrationId }) {
  if (!MIGRATION_ID_RE.test(String(migrationId))) throw new TypeError("invalid migration id");
  let text;
  try {
    text = readFileSync(listPath(baseDbPath, migrationId), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return { ids: [], left: [] };
    throw error;
  }
  const parsed = JSON.parse(text);
  const list = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  return { ids: list(parsed?.ids), left: list(parsed?.left) };
}

/** Replace the list of one migration (atomic, mode 0600). */
function writeList({ baseDbPath, migrationId, ids, left, now }) {
  const path = listPath(baseDbPath, migrationId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (POSIX_MODES) securePath(dirname(path), { mode: 0o700 });
  const tmp = join(dirname(path), `${migrationId}.json.tmp-${process.pid}`);
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, JSON.stringify({ schema: DELETED_SINCE_PLAN_SCHEMA, migrationId, updatedAt: now(), ids: [...ids].sort(), ...(left.size > 0 ? { left: [...left].sort() } : {}) }), { mode: 0o600 });
    if (POSIX_MODES) securePath(tmp, { mode: 0o600 });
    fsyncPath(tmp);
    renameSync(tmp, path);
  });
  if (POSIX_MODES) fsyncPath(dirname(path), { directory: true });
}

/**
 * Write the ids into the list of every open migration, before the rows are deleted. A failure throws: the caller must not delete.
 * `left` takes the rows the delta removes from the target although they stay in the live room (see `readRemovedSincePlan`).
 * @param {{baseDbPath: string, ids: string[], left?: string[], now?: () => number}} input
 * @returns {{migrations: number}} Number of lists written (0 without an open migration).
 */
export function recordDeletedSincePlan({ baseDbPath, ids, left = [], now = Date.now }) {
  const wanted = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
  const wantedLeft = [...new Set(left.map(String))];
  for (const id of [...wanted, ...wantedLeft]) if (!ROW_ID_RE.test(id)) throw new TypeError("invalid media row id");
  if (wanted.length === 0 && wantedLeft.length === 0) return { migrations: 0 };
  const open = openMigrationIds({ baseDbPath });
  for (const migrationId of open) {
    const before = readRemovedSincePlan({ baseDbPath, migrationId });
    writeList({ baseDbPath, migrationId, ids: new Set([...before.ids, ...wanted]), left: new Set([...before.left, ...wantedLeft]), now });
  }
  return { migrations: open.length };
}

/**
 * Take ids back that were listed for a delete that removed nothing: such a row stays in the live room, and an entry left behind would keep it out of the
 * target, so every later switch would be refused with `row_count`. Ids of other deletes and the `left` list stay.
 * @param {{baseDbPath: string, ids: string[], now?: () => number}} input
 * @returns {{migrations: number}} Number of lists that held one of the ids.
 */
export function withdrawDeletedSincePlan({ baseDbPath, ids, now = Date.now }) {
  const gone = new Set((Array.isArray(ids) ? ids : []).map(String));
  if (gone.size === 0) return { migrations: 0 };
  let migrations = 0;
  for (const migrationId of openMigrationIds({ baseDbPath })) {
    const before = readRemovedSincePlan({ baseDbPath, migrationId });
    const kept = before.ids.filter((id) => !gone.has(id));
    if (kept.length === before.ids.length) continue;
    writeList({ baseDbPath, migrationId, ids: new Set(kept), left: new Set(before.left), now });
    migrations += 1;
  }
  return { migrations };
}
