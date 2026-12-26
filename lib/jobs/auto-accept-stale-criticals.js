/**
 * lib/jobs/auto-accept-stale-criticals.js
 *
 * Daily job behind the legacy schedule name `auto-accept-stale`.
 *
 * A critical card that nobody answers within 24 hours lapses to a plain note
 * (7.16.10 behaviour, kept in 7.28.0): the classifier's guess is dropped, the
 * card itself stays active and recallable. This is the same write as a manual
 * reject (`confirmed=1`, `type="note"`) and never deletes. Until it lapses, a
 * pending critical card stays out of recall (see `lib/critical-review.js`).
 * An unanswered push is never treated as an accept.
 */
import { describeError } from "../log-redact.js";
import { TimeoutError, waitForTimeoutSettlement } from "../with-timeout.js";

const HOUR_MS = 3_600_000;

async function readStale(db, agent, hours, logger, label) {
  const cutoffMs = Date.now() - hours * HOUR_MS;
  if (typeof db?.findUnconfirmedCritical !== "function") {
    return { cutoffMs, rows: [], note: "db method findUnconfirmedCritical missing" };
  }
  try {
    const rows = await db.findUnconfirmedCritical(agent, { olderThan: cutoffMs });
    return { cutoffMs, rows: Array.isArray(rows) ? rows : [] };
  } catch (err) {
    await waitForTimeoutSettlement(err);
    logger?.warn?.(`${label}[${agent}]: findUnconfirmedCritical failed: ${describeError(err)}`);
    return { cutoffMs, rows: [], error: describeError(err) };
  }
}

/**
 * Count the bounded set of stale critical cards without returning content.
 *
 * @param {object} db - db adapter with findUnconfirmedCritical
 * @param {string} agent - agent id
 * @param {{hours?: number, logger?: object}} [opts]
 * @returns {Promise<object>} counts of scanned and pending cards
 */
export async function countStaleCriticals(db, agent, opts = {}) {
  const { hours = 24, logger } = opts;
  const { cutoffMs, rows, note, error } = await readStale(db, agent, hours, logger, "auto-accept-stale");
  if (note) return { scanned: 0, pending: 0, note };
  if (error !== undefined) return { scanned: 0, pending: 0, cutoffMs, errors: 1, error };
  return { scanned: rows.length, pending: rows.length, cutoffMs, errors: 0 };
}

/**
 * Let unconfirmed critical cards lapse to plain notes after `hours` hours.
 * Each write is bound to the card's current critical type, so a card that a
 * human decided or edited in the meantime is skipped, never overwritten.
 *
 * @param {object} db - db adapter with findUnconfirmedCritical and markCriticalRejected
 * @param {string} agent - agent id
 * @param {{hours?: number, logger?: object}} [opts]
 * @returns {Promise<object>} counts of scanned, expired, skipped and failed cards
 */
export async function expireStaleCriticals(db, agent, opts = {}) {
  const { hours = 24, logger } = opts;
  const { cutoffMs, rows, note, error } = await readStale(db, agent, hours, logger, "expire-stale-criticals");
  if (note) return { expired: 0, scanned: 0, pending: 0, note };
  if (error !== undefined) return { expired: 0, scanned: 0, pending: 0, cutoffMs, errors: 1, error };
  if (typeof db.markCriticalRejected !== "function") {
    return { expired: 0, scanned: rows.length, pending: rows.length, cutoffMs, errors: 0, note: "db method markCriticalRejected missing" };
  }

  let expired = 0;
  let skipped = 0;
  const errors = [];
  for (const card of rows) {
    try {
      const result = await db.markCriticalRejected(agent, card.id, card.type);
      if (result && result.ok === false) {
        if (result.error === "not_pending") { skipped += 1; continue; }
        throw new Error(result.error || "markCriticalRejected returned ok=false");
      }
      expired += 1;
    } catch (err) {
      const settled = await waitForTimeoutSettlement(err);
      const isWriteTimeout = err instanceof TimeoutError
        && typeof err.label === "string"
        && err.label.startsWith("db-adapter.markCriticalRejected:");
      if (isWriteTimeout && settled?.status === "fulfilled") {
        const late = settled.value;
        if (Number(late?.rowsUpdated) === 0 || (late && late.ok === false && late.error === "not_pending")) {
          skipped += 1;
          continue;
        }
        if (!late || late.ok !== false) {
          expired += 1;
          continue;
        }
      }
      logger?.warn?.(`expire-stale-criticals[${agent}]: markCriticalRejected failed for ${card.id}: ${describeError(err)}`);
      errors.push({ id: card.id, error: describeError(err) });
    }
  }

  return {
    expired,
    skipped,
    scanned: rows.length,
    pending: rows.length - expired - skipped,
    cutoffMs,
    errors: errors.length,
    errorDetails: errors.slice(0, 5),
  };
}

/** @deprecated Never accepts. Kept for integrations; only counts. Use expireStaleCriticals. */
export async function autoAcceptStale(db, agent, opts = {}) {
  return { autoAccepted: 0, ...await countStaleCriticals(db, agent, opts) };
}
