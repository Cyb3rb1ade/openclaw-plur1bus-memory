import { createHash } from "node:crypto";
import { CRITICAL_TYPES } from "./acl-middleware.js";
import { isConfirmedValue } from "./critical-review.js";

/** Hash a JSON value for a protected receipt. */
export const receiptDigest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Hash the identity, content and binding a store has written. */
export const rowDigest = row => receiptDigest([row.id, row.text, row.type || "memory", isConfirmedValue(row.confirmed), row.sessionKey || "",
  row.scope || "agent-private", row.agentId || row.storedBy, row.workspaceId || row.workspaceKey || "", row.ownerUserId || "",
  row.sourceUrl || "", row.evidenceQuote || "", Number(row.expiresAt || 0), Number(row.validFrom || 0), Number(row.validUntil || 0)]);

// A store writes ordinary rows as unconfirmed "memory". Classification and
// the owner's decision may change only these two fields afterwards.
const CLASSIFIED = new Set(["fakt", "note", ...CRITICAL_TYPES]);

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const VALID_TIME = /^valid-time:-?\d+:-?\d+$/;

// A merge records the replaced row and its validity bounds. Anything else,
// including unreadable lineage, proves neither an insert nor a merge.
function hasLineage(row, merge) {
  let sources = [];
  try {
    if (row.mergedFrom) sources = JSON.parse(row.mergedFrom);
  } catch {
    return false;
  }
  if (!Array.isArray(sources)) return false;
  if (!merge) return sources.length === 0;
  return sources.some(value => VALID_TIME.test(value)) && (merge === true ? UUID.test(sources[0]) : sources.includes(merge));
}

/**
 * Return the row as the store wrote it, or null without proof. A result
 * other than the given row shows that it was classified or decided since.
 * Never authorize a deletion, merge or promotion with that historical view.
 *
 * @param {Object|null} row - Current table row.
 * @param {{hash: string, merge?: boolean|string}} proof - Recorded digest; merge
 *   names the replaced row, or is true if only the kind of write is known.
 * @returns {Object|null}
 */
export function recordedRow(row, { hash, merge = false }) {
  if (!row || !hash || (row.memoryKind && row.memoryKind !== "memory") || !hasLineage(row, merge)) return null;
  if (rowDigest(row) === hash) return row;
  if (!CLASSIFIED.has(row.type)) return null;
  const original = { ...row, type: "memory", confirmed: false };
  return rowDigest(original) === hash ? original : null;
}
