/**
 * lib/fts-index-maintenance.js — keeps the full-text index of the lexical
 * recall arm (recall.lexicalArm) present on tables created after the deploy
 * (7.21.10).
 *
 * The recall never builds an index (lib/recall-lexical-arm.js). Until 7.21.9
 * only scripts/build-fts-index.mjs did, so a new agent table or a new shared
 * pool stayed without one and the arm skipped it. Now the nightly
 * consolidate-daily builds a missing index after the LanceDB optimize: on the
 * agent's own table inside the adapter's optimize lock (lib/db-adapter.js,
 * `ensureFtsIndex`), and here on the shared pools under
 * `<baseDbPath>/.plur1bus-shared/{users,workspaces}/<key>`. Both only while
 * the arm is in "shadow" or "on"; with the arm off nothing changes.
 *
 * Fail-open: a pool that cannot be opened or indexed is counted as failed and
 * retried the next night; nothing here throws into the job.
 */

import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";

import { buildLexicalFtsIndex } from "./recall-lexical-arm.js";
import { describeError } from "./log-redact.js";
import { SHARED_ROOT_SEGMENT } from "./shared-memory-pool.js";
import { waitForTimeoutSettlement, withTimeout } from "./with-timeout.js";

const SHARED_POOL_KINDS = Object.freeze(["users", "workspaces"]);
const TABLE_NAME = "memories";
const ENSURE_TIMEOUT_MS = 60_000;

/**
 * Whether the configuration wants the full-text index (lexical arm in
 * "shadow" or "on").
 *
 * @param {object} cfg plugin configuration
 * @returns {boolean}
 */
export function lexicalArmWantsIndex(cfg) {
  const mode = cfg?.recall?.lexicalArm?.mode;
  return mode === "shadow" || mode === "on";
}

/**
 * Whether the configuration wants BTree indexes on `sessionKey`/`createdAt`
 * (7.25.3): the targeted reads of recall.neighborExpansion and recall.scopeArm
 * filter on both columns.
 *
 * @param {object} cfg plugin configuration
 * @returns {boolean}
 */
export function recallArmsWantScalarIndexes(cfg) {
  const recall = cfg?.recall;
  return recall?.neighborExpansion?.enabled === true || recall?.scopeArm?.enabled === true;
}

/**
 * Table directories of the shared pools: `<base>/.plur1bus-shared/users/<key>`
 * and `.../workspaces/<key>` that contain `memories.lance`. Symlinked entries
 * and anything that resolves outside the base are skipped.
 *
 * @param {string} baseDbPath root of the namespaced LanceDB stores
 * @returns {string[]} real paths, sorted per kind
 */
export function findSharedPoolTableDirs(baseDbPath) {
  if (typeof baseDbPath !== "string" || !baseDbPath) return [];
  let baseReal;
  try {
    baseReal = realpathSync(baseDbPath);
  } catch {
    return [];
  }
  const out = [];
  for (const kind of SHARED_POOL_KINDS) {
    const kindDir = join(baseReal, SHARED_ROOT_SEGMENT, kind);
    let names;
    try {
      names = readdirSync(kindDir).sort();
    } catch {
      continue;
    }
    for (const name of names) {
      const dir = join(kindDir, name);
      try {
        const st = lstatSync(dir);
        if (st.isSymbolicLink() || !st.isDirectory()) continue;
        if (!existsSync(join(dir, `${TABLE_NAME}.lance`))) continue;
        const real = realpathSync(dir);
        if (!real.startsWith(baseReal + sep)) continue;
        out.push(real);
      } catch {
        // unreadable entry: skipped, the next night tries again
      }
    }
  }
  return out;
}

/**
 * Builds the full-text index on every shared pool table that lacks it.
 * Idempotent: a pool with an index is only counted as present.
 *
 * @param {{baseDbPath: string, lancedb?: object, logger?: object, timeoutMs?: number, writeGate?: Function|null}} opts
 *   `lancedb` defaults to `@lancedb/lancedb` (tests pass their own).
 * @returns {Promise<{checked: number, built: number, present: number, failed: number}>}
 */
export async function ensureSharedPoolFtsIndexes({ baseDbPath, lancedb = null, logger = null, timeoutMs = ENSURE_TIMEOUT_MS, writeGate = null } = {}) {
  const summary = { checked: 0, built: 0, present: 0, failed: 0 };
  const dirs = findSharedPoolTableDirs(baseDbPath);
  if (dirs.length === 0) return summary;
  let mod = lancedb;
  try {
    mod ??= await import("@lancedb/lancedb");
  } catch (error) {
    logger?.warn?.(`fts-index-maintenance: LanceDB not loadable, shared pools skipped: ${describeError(error)}`);
    summary.failed = dirs.length;
    return summary;
  }
  for (const dir of dirs) {
    summary.checked += 1;
    let db = null;
    let table = null;
    try {
      writeGate?.("createIndex");
      db = await withTimeout(mod.connect(dir, { readConsistencyInterval: 0 }), timeoutMs, "fts-index-maintenance.connect");
      table = await withTimeout(db.openTable(TABLE_NAME), timeoutMs, "fts-index-maintenance.openTable");
      writeGate?.("createIndex");
      const result = await withTimeout(buildLexicalFtsIndex(table, { Index: mod.Index }), timeoutMs, "fts-index-maintenance.build");
      summary[result.built ? "built" : "present"] += 1;
    } catch (error) {
      const settled = await waitForTimeoutSettlement(error);
      // The table is open, so only the build itself can have ended after its timeout.
      if (table && settled.status === "fulfilled") {
        summary[settled.value.built ? "built" : "present"] += 1;
        continue;
      }
      summary.failed += 1;
      logger?.warn?.(`fts-index-maintenance: shared pool ${dir.slice(dir.indexOf(SHARED_ROOT_SEGMENT))} not indexed: ${describeError(error)}`);
      if (settled.status === "fulfilled" && typeof settled.value?.close === "function") {
        if (!db) db = settled.value;
        else if (!table) table = settled.value;
      } else if (settled.status === "rejected") {
        logger?.debug?.(`fts-index-maintenance: timed-out operation settled with error: ${describeError(settled.error)}`);
      }
    } finally {
      try { table?.close?.(); } catch (error) { logger?.debug?.(`fts-index-maintenance: table close failed: ${describeError(error)}`); }
      try { db?.close?.(); } catch (error) { logger?.debug?.(`fts-index-maintenance: connection close failed: ${describeError(error)}`); }
    }
  }
  return summary;
}
