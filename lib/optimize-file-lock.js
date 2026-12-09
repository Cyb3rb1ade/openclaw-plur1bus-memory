/**
 * lib/optimize-file-lock.js (7.25.3) — advisory, cross-process lock per table
 * for everything that rewrites a LanceDB table's files: the plugin's own
 * `optimizeTable` (fragment compactor, consolidate-daily, dashboard runner)
 * and external maintenance such as scripts/maintain-lancedb.mjs or an
 * operator's own `table.optimize({ cleanupOlderThan })` cron script.
 *
 * Measured on LanceDB 0.26 (docs/lancedb-maintenance-locking.md): two
 * processes that run optimize with a cleanup cutoff against one table while a
 * third reads and writes produce reader and writer errors (data files deleted
 * under an open scan, "Panic in async function", failed adds) and, once, a
 * duplicated row. One optimizer at a time only ever loses commit conflicts.
 *
 * The lock is not a kernel lock. It reuses lib/registry-lock.js (O_EXCL file,
 * nonce ownership, pid/host/time, stale takeover: age > staleMs and holder dead
 * or age > 10 x staleMs) and adds a heartbeat so a long native optimize is
 * never judged stale while its holder lives. File: `{basePath}/_optimize/.locks/<agentId>.lock`.
 * Writers and readers of the table are not blocked, only other optimizers.
 */

import { existsSync, mkdirSync, readFileSync, utimesSync } from "node:fs";
import { dirname } from "node:path";
import { tryAcquireOwnedLock } from "./registry-lock.js";
import { resolveInside, safeAgentId } from "./sql-safety.js";
import { safeDebug } from "./safe-logging.js";

export const OPTIMIZE_LOCK_STALE_MS = 120_000;
export const OPTIMIZE_LOCK_HEARTBEAT_MS = 30_000;

/**
 * @param {string} basePath LanceDB base directory (one sub-directory per agent).
 * @param {string} agentId
 * @returns {string} Absolute lock file path.
 */
export function optimizeLockPath(basePath, agentId) {
  return resolveInside(basePath, "_optimize", ".locks", `${safeAgentId(agentId)}.lock`);
}

/** Holder fields of an existing lock file, or null when gone or unreadable. */
function readHolder(lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return {
      pid: Number.isInteger(parsed.pid) ? parsed.pid : null,
      host: typeof parsed.host === "string" ? parsed.host : null,
      acquiredAt: Number.isFinite(Date.parse(parsed.acquiredAt)) ? Date.parse(parsed.acquiredAt) : Number.isFinite(parsed.acquiredAt) ? parsed.acquiredAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * One non-blocking attempt to take the table's optimize lock.
 *
 * @param {string} basePath
 * @param {string} agentId
 * @param {{staleMs?: number, heartbeatMs?: number, logger?: object, platform?: string, openSync?: Function}} [opts]
 *   `platform` and `openSync` are test hooks passed to `tryAcquireOwnedLock`.
 * @returns {{acquired: true, path: string, release: () => void}
 *   | {acquired: false, path: string, holder: {pid: number|null, host: string|null, acquiredAt: number|null}|null}
 *   | {acquired: false, path: string, error: string}}
 *   `error` means the lock could not be used (file system problem); callers fail open.
 */
export function tryAcquireOptimizeLock(basePath, agentId, opts = {}) {
  const lockPath = optimizeLockPath(basePath, agentId);
  const staleMs = Number(opts.staleMs ?? OPTIMIZE_LOCK_STALE_MS);
  const heartbeatMs = Math.max(1, Number(opts.heartbeatMs ?? OPTIMIZE_LOCK_HEARTBEAT_MS));
  let handle;
  try {
    const dir = dirname(lockPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    handle = tryAcquireOwnedLock(lockPath, { staleMs, platform: opts.platform, openSync: opts.openSync });
  } catch (err) {
    safeDebug(opts.logger, "optimize-file-lock.acquire", err);
    return { acquired: false, path: lockPath, error: String(err?.message || err) };
  }
  if (!handle) {
    // No lock file although the acquire reported "busy": nobody holds it, the
    // file system refuses us (e.g. permanent EPERM/EACCES on Windows). That is
    // not a foreign holder to wait for; callers fail open like for any other
    // file system problem.
    if (!existsSync(lockPath)) {
      safeDebug(opts.logger, "optimize-file-lock.acquire", new Error(`no lock file at ${lockPath} although the acquire was refused`));
      return { acquired: false, path: lockPath, error: "lock-unavailable" };
    }
    return { acquired: false, path: lockPath, holder: readHolder(lockPath) };
  }

  const beat = () => {
    try {
      // Refresh only a lock that still carries our nonce.
      const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
      if (parsed?.nonce === handle.nonce) {
        const now = new Date();
        utimesSync(lockPath, now, now);
      }
    } catch (err) {
      safeDebug(opts.logger, "optimize-file-lock.heartbeat", err);
    }
  };
  const timer = setInterval(beat, heartbeatMs);
  timer.unref?.();
  let released = false;
  return {
    acquired: true,
    path: lockPath,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      handle.release();
    },
  };
}

/**
 * Human-readable holder for log lines.
 *
 * @param {{pid: number|null, host: string|null, acquiredAt: number|null}|null|undefined} holder
 * @returns {string}
 */
export function describeOptimizeLockHolder(holder) {
  if (!holder) return "another process";
  const parts = [];
  if (holder.pid) parts.push(`pid ${holder.pid}`);
  if (holder.host) parts.push(`host ${holder.host}`);
  if (holder.acquiredAt) parts.push(`since ${new Date(holder.acquiredAt).toISOString()}`);
  return parts.length ? `another process (${parts.join(", ")})` : "another process";
}
