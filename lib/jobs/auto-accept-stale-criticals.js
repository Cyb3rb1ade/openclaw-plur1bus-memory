/**
 * The former auto-accept-stale job is now a read-only backlog check.
 * An unanswered push never supplies a review decision. Keep its name for
 * existing schedules and both old exports for integrations.
 */
import { describeError } from "../log-redact.js";

/** Count the bounded set of stale critical cards without returning content. */
export async function countStaleCriticals(db, agent, opts = {}) {
  const { hours = 24, logger } = opts;
  const cutoffMs = Date.now() - hours * 3_600_000;
  if (typeof db?.findUnconfirmedCritical !== "function") {
    return { scanned: 0, pending: 0, note: "db method findUnconfirmedCritical missing" };
  }
  try {
    const rows = await db.findUnconfirmedCritical(agent, { olderThan: cutoffMs });
    const count = Array.isArray(rows) ? rows.length : 0;
    return { scanned: count, pending: count, cutoffMs, errors: 0 };
  } catch (err) {
    logger?.warn?.(`auto-accept-stale[${agent}]: findUnconfirmedCritical failed: ${describeError(err)}`);
    return { scanned: 0, pending: 0, cutoffMs, errors: 1, error: err.message };
  }
}

/** @deprecated Use countStaleCriticals. */
export async function expireStaleCriticals(db, agent, opts = {}) {
  return { expired: 0, ...await countStaleCriticals(db, agent, opts) };
}

/** @deprecated Use countStaleCriticals. */
export async function autoAcceptStale(db, agent, opts = {}) {
  return { autoAccepted: 0, ...await countStaleCriticals(db, agent, opts) };
}
