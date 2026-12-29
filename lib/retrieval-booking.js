import { createHash, randomUUID } from "node:crypto";
import { waitForTimeoutSettlement } from "./with-timeout.js";

// Only a digest of the physical store enters the receipt. The row ID and
// the previous count can be identical after a generation switch-back.
const storeKey = db => db?.dbPath ? createHash("sha256").update(db.dbPath).digest("hex") : undefined;
const countOf = row => Number(row.retrievalCount) || 0;

// Both NULL (upgraded rows) and "" (new rows) mean no previous booking.
// Undefined denotes an old table without the column.
function marker(row) {
  const value = row.retrievalOperationId;
  if (value === undefined) return undefined;
  if (value === null) return "";
  if (typeof value !== "string") throw new Error("Invalid retrieval operation field");
  return value;
}

/** Allocate one receipt per physical update, including coalesced selections. */
export function prepareRetrievalBooking(id, row, patch, db) {
  const previousOperation = marker(row);
  const operation = randomUUID();
  const intent = { id, operation, store: storeKey(db), before: countOf(row), after: patch.retrievalCount, through: patch.lastRetrievedAt };
  if (previousOperation === undefined) return { intent, patch };
  intent.previousOperation = previousOperation;
  return { intent, patch: { ...patch, retrievalOperationId: operation } };
}

/** Resolve an interrupted booking before allowing a subsequent counter write. */
export function bookingOutcome(row, intent, db, missingSharedProof = false) {
  if (intent.store && intent.store !== storeKey(db)) {
    return intent.operation && marker(row) === intent.operation ? true : null;
  }
  if (typeof intent.previousOperation === "string") {
    const current = marker(row);
    if (intent.operation && current === intent.operation) return true;
    if (current === intent.previousOperation && countOf(row) === intent.before) return false;
  } else {
    // Pre-upgrade journals (including shared receipts with an operation ID)
    // and unmigrated tables have no durable operation ID on the card.
    const count = countOf(row);
    if (count === intent.before) return false;
    if (!missingSharedProof && count === intent.after && Number(row.lastRetrievedAt) === intent.through) return true;
  }
  return null;
}

export function reinforcementCommitted(row, intent, db) {
  const committed = bookingOutcome(row, intent, db);
  if (committed === null) throw new Error("Ambiguous retrieval ledger checkpoint");
  return committed;
}

/** Write the counter and its receipt together under the caller's row lock. */
export async function writeRetrievalBooking(db, { intent, patch }, signal) {
  const { id } = intent;
  const beforeCommit = current => {
    if (countOf(current) !== intent.before || marker(current) !== intent.previousOperation) {
      throw new Error("Retrieval booking changed before commit");
    }
    return true;
  };
  return db.update(id, patch, { signal, beforeCommit });
}

/** A missing reply does not establish that the database rejected the write. */
export async function readBookingAfterFailure(db, intent, error) {
  await waitForTimeoutSettlement(error);
  const current = await db.getById(intent.id);
  if (!current) throw error;
  return reinforcementCommitted(current, intent, db);
}
