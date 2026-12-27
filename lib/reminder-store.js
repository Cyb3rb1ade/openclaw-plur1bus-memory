/**
 * lib/reminder-store.js
 * CRUD für Reminders als vollwertige LanceDB-Memories.
 * Nutzt zentrale Memory-Defaults via db.store(), nicht direktes table.add().
 */

import { waitForTimeoutSettlement } from "./with-timeout.js";
import { randomUUID, createHash } from "node:crypto";
import { normalizeReminderSessionKey, isReminderVisible } from "./reminder-visibility.js";
import { safeUuid, safeTimestamp, safeUuidList, selectSafeUuids, sqlString } from "./sql-safety.js";
import { keepRowOfId } from "./recall-pipeline.js";
import { openRowPages } from "./table-scan.js";

import { isActiveReminder, isReminderSending, reminderState, telegramReservation, deliveryResult, pendingReservation,
  EXTERNAL_STARTED, RESERVED, REJECTED, LOCAL_ONLY, questionResult } from "./reminder-lifecycle.js";
export { isActiveReminder, isReminderSending, reminderState };
export { trackReminderSend, isExternalReservation, nextTelegramAttemptAt } from "./reminder-lifecycle.js";

const unstartedStatus = "(reminderStatus IN ('scheduled', 'due') OR reminderStatus IS NULL OR reminderStatus = '')";
const telegramChannel = "reminderDeliveryChannel = 'telegram'";
const legacyChannel = "(reminderDeliveryChannel IS NULL OR reminderDeliveryChannel <> 'telegram')";
const questionFilter = "starts_with(reminderKey, 'ask:')";
const pendingQuestion = `reminderStatus = 'pending_confirmation' AND ${questionFilter}`;
const liveStatus = "(status IS NULL OR status NOT IN ('archived', 'deleted', 'superseded'))";

// LanceDB treats backslashes literally inside single-quoted strings.
const reminderSqlString = (value) => sqlString(value, { escapeBackslashes: false });

function buildReminderKey(agentId, workspaceKey, text, remindAt, sessionKey, origin, ownerUserId) {
  return createHash("sha256")
    .update(JSON.stringify([workspaceKey, agentId, text, remindAt, sessionKey, origin, ownerUserId]))
    .digest("hex")
    .slice(0, 32);
}

/**
 * Speichert einen Reminder mit vollständigen v6-Defaults.
 * Gibt einen bestehenden aktiven Reminder mit gleichem reminderKey zurück.
 * @param {object} db
 * @param {object} opts Reminder data with optional sessionKey, origin and proved ownerUserId.
 * @returns {Promise<object|null>} Null if the source question was already saved.
 */
export async function saveReminder(db, opts) {
  const { text, remindAt, agentId, workspaceKey, source = "user", embeddings, initialStatus = "scheduled" } = opts;

  const sessionKey = normalizeReminderSessionKey(opts.sessionKey);
  const { origin = "dm", ownerUserId = "" } = opts;
  const id = safeUuid(randomUUID());
  const safeRemindAt = safeTimestamp(Number(remindAt));
  const question = opts.question;
  const reminderKey = question ? `ask:${question.kind}:${question.key}`
    : buildReminderKey(agentId, workspaceKey, text, safeRemindAt, sessionKey, origin, ownerUserId);

  // Closed questions still consume the single-use source key.
  const active = question ? "" : ` AND ${liveStatus} AND (reminderStatus IS NULL OR reminderStatus NOT IN ('acknowledged', 'cancelled'))`;
  const existing = await db.table
    .query()
    .where(`${reminderScope(agentId, workspaceKey)} AND reminderKey = ${sqlString(reminderKey)}${active}`)
    .limit(20)
    .toArray();
  if (question && existing.length) return null;
  const activeExisting = existing
    .filter(isActiveReminder)
    .sort((a, b) => Number(a.createdAt ?? 0) - Number(b.createdAt ?? 0))[0];
  if (activeExisting) return activeExisting;

  // Embedding für vector search
  let vector = null;
  if (embeddings?.embedQuery) {
    vector = await embeddings.embedQuery(text);
  }

  const raw = {
    id,
    text,
    memoryKind: "reminder",
    category: "reminder",
    reminderStatus: initialStatus,
    remindAt: safeRemindAt,
    remindedAt: 0,
    dispatchedAt: 0,
    acknowledgedAt: 0,
    cancelledAt: 0,
    reminderKey,
    ...(question ? { reminderQuestionText: question.text } : {}),
    dispatchCount: 0,
    lastDispatchAttemptAt: 0,
    nextDispatchAttemptAt: 0,
    createdAt: Date.now(),
    sourceTimestamp: Date.now(),
    // Wurde bis 7.4.3 entgegengenommen, aber nie geschrieben — Reminder liessen
    // sich dadurch nicht ihrem Urheber zuordnen.
    source,
    origin,
    sessionKey,
    ownerUserId,
    sourceMessageRole: "user",
    storedBy: agentId,
    workspaceKey,
    importance: 0.9,
    memoryClass: "working",
    confirmed: true,
    status: "active",
    versionNumber: 1,
    memoryStrength: 1.0,
    halfLifeDays: 30,
    retrievalCount: 0,
    replayCount: 0,
    emotionalValence: "",
    emotionalIntensity: 0,
    emotionalDominant: "neutral",
    vector,
  };

  // Store via centralized path (same as normal memories).
  try {
    await db.store(raw);
  } catch (error) {
    // A confirmed late insert still needs to wake delivery or announce a question.
    const settlement = await opts.waitForQuestionWrite?.(error);
    if (error?.preInsert === true || error?.label !== "MemoryDB.store" || settlement?.status !== "fulfilled") throw error;
  }
  return raw;
}

function reminderScope(agentId, workspaceKey) {
  const workspaceFilter = Array.isArray(workspaceKey)
    ? `workspaceKey IN (${workspaceKey.map(reminderSqlString).join(", ")})`
    : `workspaceKey = ${reminderSqlString(workspaceKey)}`;
  return `memoryKind = 'reminder' AND storedBy = ${reminderSqlString(agentId)} AND ${workspaceFilter}`;
}

function sessionFilter({ sessionKey, includeLegacy }) {
  // New writes are canonical. The prefix also admits thread and heartbeat
  // suffixes for the JS gate to normalize, without matching other peer IDs.
  const key = reminderSqlString(sessionKey);
  const suffix = sessionKey + ":";
  return `(sessionKey = ${key} OR starts_with(sessionKey, ${reminderSqlString(suffix)})`
    + (includeLegacy ? " OR sessionKey IS NULL OR sessionKey = '')" : ")");
}

function selectNonVectorColumns(db, query) {
  if (!query || typeof query.select !== "function") return query;
  const fields = db?.schemaFieldNames;
  if (!(fields instanceof Set) || fields.size === 0) return query;
  const cols = [...fields].filter((name) => name !== "vector");
  return cols.length > 0 ? query.select(cols) : query;
}

async function visibleRows(db, where, visibility, limit, accepts = () => true) {
  const { table, schemaFieldNames } = db;
  if (schemaFieldNames?.has("sessionKey") === false) await db.refreshSchemaFields?.();
  const hasSessionKey = db.schemaFieldNames?.has("sessionKey") !== false;
  const rows = [];
  let withheld = 0;
  let scanned = 0;
  const collect = (candidates) => {
    scanned += candidates.length;
    for (const row of candidates) {
      if (!isActiveReminder(row) || !isReminderVisible(row, visibility)) withheld++;
      else if (rows.length < limit && accepts(row)) rows.push(row);
    }
  };
  if (hasSessionKey) {
    // Limit only once the shared session's sender and row state are checked.
    const q = selectNonVectorColumns(db, table.query().where(`${where} AND ${sessionFilter(visibility)}`));
    collect(await q.toArray());
  } else if (visibility.includeLegacy) {
    // A read-only open can see an old table without sessionKey. Read the
    // legacy rows in pages without asking the writer to migrate the table.
    const pageSize = 100;
    const nextPage = openRowPages(() => selectNonVectorColumns(db, table.query().where(where)));
    for (;;) {
      const page = await nextPage(pageSize);
      collect(page);
      if (page.length < pageSize) break;
    }
  }
  return { rows, withheld, scanned };
}

/** Recover local queue claims independently of the cap on new dispatches. */
export async function listPendingForQueue(db, agentId, workspaceKey, now) {
  const hasChannel = db.schemaFieldNames?.has("reminderDeliveryChannel") !== false;
  const where = `${reminderScope(agentId, workspaceKey)} AND ${liveStatus} AND reminderStatus = 'pending'`
    + ` AND remindAt > 0 AND remindAt <= ${safeTimestamp(now)}` + (hasChannel ? ` AND ${legacyChannel}` : "");
  const rows = await selectNonVectorColumns(db, db.table.query().where(where)).toArray();
  return rows.filter(row => reminderState(row, { now }).pending);
}

/**
 * List due reminders. For prompt delivery, scope the query to the
 * originating session before applying the cap.
 * @param {object} db
 * @param {string} agentId
 * @param {string} workspaceKey
 * @param {number} [now]
 * @param {{visibility: object, logger?: object, recordWithheld: (count: number) => void, accepts?: Function}} [delivery]
 * @returns {Promise<object[]>}
 */
export async function listDueReminders(db, agentId, workspaceKey, now = Date.now(), delivery, canDispatch) {
  const safeNow = safeTimestamp(now);
  const hasChannel = db.schemaFieldNames?.has("reminderDeliveryChannel") !== false;
  const legacyDue = db.schemaFieldNames?.has("dispatchedAt") === false ? "false"
    : `reminderStatus = 'failed' AND dispatchedAt = ${REJECTED} AND nextDispatchAttemptAt > 0 AND nextDispatchAttemptAt <= ${safeNow}`;
  const legacyClause = hasChannel ? `(${legacyDue} AND ${legacyChannel})` : `(${legacyDue})`;
  // An authoritative read lease may still cache the pre-migration schema.
  // Read these two statuses regardless and check the channel in the rows.
  const telegramClause = delivery ? " OR reminderStatus IN ('dispatched', 'failed')" : "";
  const where = `${reminderScope(agentId, workspaceKey)} AND remindAt <= ${safeNow} AND remindAt > 0 AND (${unstartedStatus} OR ${legacyClause}${telegramClause})`;
  if (!delivery) {
    const query = selectNonVectorColumns(db, db.table.query().where(`${where} AND ${liveStatus}`));
    const rows = await (canDispatch ? query : query.limit(50)).toArray();
    return rows.filter(row => reminderState(row, { now, canTelegram: canDispatch?.(agentId, row) }).external === "reserve").slice(0, 50);
  }
  // Fast-path: check countRows(where) first (bitmap-indexed on memoryKind).
  // When no due reminder exists at all (the common recall hot path), skip the
  // full row query completely; when due reminders exist, reuse totalDue instead
  // of running a second countRows(where) scan after visibleRows().
  let totalDue = null;
  try {
    if (typeof db.table.countRows === "function") {
      totalDue = await db.table.countRows(where);
      if (totalDue === 0) {
        delivery.recordWithheld(0);
        return [];
      }
    }
  } catch {
    delivery.logger?.debug?.("plur1bus-reminder: code=due_count_failed");
  }
  const { rows, withheld, scanned } = await visibleRows(db, where, delivery.visibility, 50, delivery.accepts);
  const outside = totalDue === null ? 0 : Math.max(0, totalDue - scanned);
  delivery.recordWithheld(withheld + outside);
  return rows;
}

/**
 * List reminders for an agent and one or more workspace keys, optionally filtered for a chat.
 * @param {object} db
 * @param {string} agentId
 * @param {string|string[]} workspaceKey One key or a non-empty list of keys.
 * @param {object} [visibility]
 * @param {{includeDelivered?: boolean, offset?: number, limit?: number}} [options] Defaults to the historical view for callers outside the command.
 * @returns {Promise<object[]>}
 */
export async function listReminders(db, agentId, workspaceKey, visibility, { includeDelivered = true, offset = 0, limit = 200 } = {}) {
  const where = reminderScope(agentId, workspaceKey);
  const rows = visibility
    ? (await visibleRows(db, where, visibility, Infinity,
      row => includeDelivered || reminderState(row).open)).rows
    : await selectNonVectorColumns(db, db.table.query().where(where)).toArray();
  rows.sort((a, b) => Number(a.remindAt || 0) - Number(b.remindAt || 0) || String(a.id).localeCompare(String(b.id)));
  return rows.slice(offset, offset + limit);
}

/**
 * Resolve pending IDs against the authoritative reminder table.
 * @param {object} db
 * @param {string[]} ids
 * @returns {Promise<Map<string, object>>}
 */
export async function findReminderRows(db, ids) {
  const rows = new Map();
  const validIds = selectSafeUuids(ids, ids.length);
  for (let offset = 0; offset < validIds.length; offset += 100) {
    const literals = safeUuidList(validIds.slice(offset, offset + 100));
    const batch = await db.table.query().where(`id IN (${literals})`).toArray();
    for (const row of batch) keepRowOfId(rows, row);
  }
  return rows;
}
function occurrenceWhere(remindAt) {
  return remindAt == null ? "" : ` AND remindAt = ${safeTimestamp(Number(remindAt))}`;
}

function expectedReminderStatus(expected) {
  return expected ? `reminderStatus = ${reminderSqlString(expected)}` : "(reminderStatus IS NULL OR reminderStatus = '')";
}

/**
 * Guard a reminder table update with the DB's write gate (readOnly / maintenance freeze)
 * and write timeout wrapper when backed by MemoryDB.
 * @param {object} db
 * @param {object} spec
 * @param {string} [label]
 */
export async function updateReminderTable(db, spec, label = "MemoryDB.reminder.update") {
  db._assertWritable?.("update");
  const op = db.table.update(spec);
  return typeof db._write === "function" ? db._write(op, label) : op;
}

// A late CAS may still need to wake the sender. Only its own native
// result can confirm the transition without issuing another write.
async function settledReminderUpdate(db, spec, label) {
  try {
    return await updateReminderTable(db, spec, label);
  } catch (error) {
    if (error?.label !== label) throw error;
    const settled = await waitForTimeoutSettlement(error);
    if (settled.status !== "fulfilled") throw error;
    return settled.value;
  }
}

/**
 * Mark a reminder presented, optionally only from the state read by the caller.
 * @param {object} db
 * @param {string} id
 * @param {string|null} [expected] Observed status. Pass null for a legacy default.
 * @param {number} [stamp] Timestamp used to identify this presentation.
 * @returns {Promise<boolean>} True when the row was marked.
 */
export async function presentReminder(db, id, expected, stamp = Date.now(), remindAt) {
  if (isReminderSending(id)) return false;
  const predicate = expected === undefined
    ? "(reminderStatus IS NULL OR reminderStatus NOT IN ('acknowledged', 'cancelled', 'dispatching', 'pending_confirmation'))"
    : expectedReminderStatus(expected);
  const available = db.schemaFieldNames?.has("dispatchedAt") === false ? ""
    : " AND (reminderStatus IS NULL OR reminderStatus <> 'pending' OR dispatchedAt IS NULL OR dispatchedAt NOT IN (-1, -2))";
  const result = await updateReminderTable(db, { where: `id = ${sqlString(safeUuid(id))} AND ${predicate} AND ${liveStatus}${available}${occurrenceWhere(remindAt)}`, values: {
    reminderStatus: "presented",
    remindedAt: stamp,
  }}, "MemoryDB.reminder.present").catch(async error => {
    const settled = await waitForTimeoutSettlement(error);
    if (error.label !== "MemoryDB.reminder.present" || settled.status !== "fulfilled"
        || Number(settled.value?.rowsUpdated) !== 1) throw error;
    return settled.value;
  });
  return result?.rowsUpdated !== 0;
}

/** Undo only our own presentation if recall stopped before handing off the nudge. */
export async function releaseReminderPresentation(db, prior) {
  const { id, stamp, remindAt, reminderStatus, remindedAt } = prior;
  const where = `id = ${sqlString(safeUuid(id))} AND reminderStatus = 'presented' AND remindedAt = ${safeTimestamp(stamp)}`
    + ` AND remindAt = ${safeTimestamp(remindAt)} AND ${liveStatus}`;
  try {
    await updateReminderTable(db, { where, values: { reminderStatus, remindedAt } }, "MemoryDB.reminder.release");
  } catch (error) {
    await waitForTimeoutSettlement(error);
    throw error;
  }
}

/**
 * Count question rows for this conversation in the preceding 24 hours, including closed rows.
 * @returns {Promise<number>}
 */
export async function countRecentReminderQuestions(db, agentId, sessionKey, now) {
  const cutoff = safeTimestamp(Math.max(0, now - 86_400_000));
  return db.table.countRows(`memoryKind = 'reminder' AND storedBy = ${reminderSqlString(agentId)}`
    + ` AND sessionKey = ${reminderSqlString(sessionKey)} AND ${questionFilter}`
    + ` AND createdAt > ${cutoff} AND createdAt <= ${safeTimestamp(now)}`);
}

/**
 * Read the durable source key and class of a question from its reminder row.
 * @returns {{kind: string, key: string}|null}
 */
export function reminderQuestionSource(row) {
  const match = /^ask:(request|plan):([0-9a-f]{64})$/.exec(row?.reminderKey ?? "");
  return match ? { kind: match[1], key: match[2] } : null;
}

/**
 * Resolve or close a question only if it is still pending. A null cutoff allows
 * the sender to cancel a failed outbound question, even after its expiry.
 * @returns {Promise<boolean>}
 */
export async function resolveReminderQuestion(db, row, { now, cutoff = null, remindAt = null }) {
  const fresh = cutoff === null ? "" : ` AND createdAt > ${safeTimestamp(cutoff)}`;
  const owner = row.ownerUserId ? `ownerUserId = ${reminderSqlString(row.ownerUserId)}`
    : "(ownerUserId IS NULL OR ownerUserId = '')";
  const where = `id = ${sqlString(safeUuid(row.id))} AND ${pendingQuestion} AND ${liveStatus}`
    + ` AND ${reminderScope(row.storedBy, row.workspaceKey)} AND origin = 'dm' AND ${owner}`
    + ` AND sessionKey = ${reminderSqlString(row.sessionKey)} AND reminderKey = ${reminderSqlString(row.reminderKey)}`
    + ` AND remindAt = ${safeTimestamp(Number(row.remindAt))}${fresh}`;
  const values = questionResult(safeTimestamp(now), remindAt === null ? null : safeTimestamp(remindAt));
  const result = await settledReminderUpdate(db, { where, values }, "MemoryDB.reminder.resolveQuestion");
  return Number(result?.rowsUpdated) === 1;
}

function expiryPredicate(cutoff) {
  return `${pendingQuestion} AND createdAt <= ${safeTimestamp(cutoff)}`;
}

/**
 * Close expired questions in one conditional update, without touching legacy confirmations.
 * @returns {Promise<void>}
 */
export async function expireReminderQuestions(db, agentId, now, cutoff) {
  const where = `memoryKind = 'reminder' AND storedBy = ${reminderSqlString(agentId)} AND ${liveStatus}`
    + ` AND ${expiryPredicate(cutoff)}`;
  await updateReminderTable(db, { where, values: questionResult(safeTimestamp(now), null) }, "MemoryDB.reminder.expireQuestions");
}

/** Read possible Telegram dispatches and expired questions across the agent's workspaces. */
export async function listTelegramDispatchCandidates(db, agentId, {
  delivery = true, expireBefore = null, firstAttemptNotBefore = 0,
} = {}) {
  const candidates = [];
  if ((delivery && db.schemaFieldNames?.has("sessionKey") === false)
    || (expireBefore !== null && db.schemaFieldNames?.has("reminderKey") === false)) {
    await db.refreshSchemaFields?.();
  }
  if (delivery) {
    if (db.schemaFieldNames?.has("sessionKey") !== false) {
      const retry = " OR (reminderStatus = 'failed' AND nextDispatchAttemptAt > 0)";
      const reserved = db.schemaFieldNames?.has("reminderDeliveryChannel") === false || db.schemaFieldNames?.has("dispatchedAt") === false
        ? "" : ` OR (reminderStatus = 'dispatching' AND ${telegramChannel} AND dispatchedAt = -1)`;
      const firstAttempt = firstAttemptNotBefore > 0
        ? `(${unstartedStatus} AND remindAt >= ${safeTimestamp(firstAttemptNotBefore)})`
        : unstartedStatus;
      candidates.push(`(sessionKey IS NOT NULL AND sessionKey <> '' AND remindAt > 0 AND (${firstAttempt}${retry}${reserved}))`);
    }
  }
  if (expireBefore !== null && db.schemaFieldNames?.has("reminderKey") !== false) {
    candidates.push(`(${expiryPredicate(expireBefore)})`);
  }
  if (!candidates.length) return [];
  const where = `memoryKind = 'reminder' AND storedBy = ${reminderSqlString(agentId)} AND ${liveStatus}`
    + ` AND (${candidates.join(" OR ")})`;
  return db.table.query().where(where).toArray();
}

/** Atomically claim a due row before the outbound adapter may send its message. */
export async function claimTelegramDispatch(db, row, now, firstAttemptNotBefore = 0) {
  const reservation = telegramReservation(row, safeTimestamp(now), firstAttemptNotBefore);
  if (!reservation || db.schemaFieldNames?.has("reminderDeliveryChannel") === false) return null;
  const { count, timestamp, due, retry, resume, values } = reservation;
  const route = `memoryKind = 'reminder' AND storedBy = ${reminderSqlString(row.storedBy)} AND origin = 'dm'`
    + ` AND sessionKey = ${reminderSqlString(row.sessionKey)} AND remindAt = ${safeTimestamp(Number(row.remindAt))}`
    + (row.ownerUserId ? ` AND ownerUserId = ${reminderSqlString(row.ownerUserId)}` : " AND (ownerUserId IS NULL OR ownerUserId = '')");
  // A stale pre-transport reservation can be resumed by competing workers.
  // Only beginTelegramTransport may consume it, once, on the original route.
  if (resume) return { id: row.id, count, timestamp, route, previous: { dispatchedAt: RESERVED } };
  const channel = retry ? telegramChannel : legacyChannel;
  const where = `id = ${sqlString(safeUuid(row.id))} AND ${liveStatus} AND ${expectedReminderStatus(row.reminderStatus)}`
    + ` AND ${route} AND ${channel}`
    + (retry ? ` AND dispatchedAt = ${REJECTED} AND nextDispatchAttemptAt = ${safeTimestamp(due)} AND dispatchCount = ${count - 1}` : "");
  const previous = {
    reminderStatus: row.reminderStatus || "scheduled",
    reminderDeliveryChannel: row.reminderDeliveryChannel || "",
    dispatchCount: Number(row.dispatchCount) || 0,
    lastDispatchAttemptAt: Number(row.lastDispatchAttemptAt) || 0,
    nextDispatchAttemptAt: Number(row.nextDispatchAttemptAt) || 0,
    dispatchedAt: Number(row.dispatchedAt) || 0,
  };
  const result = await settledReminderUpdate(db, { where, values }, "MemoryDB.reminder.claimTelegram");
  return Number(result?.rowsUpdated) === 1 ? { id: row.id, count, timestamp, route, previous } : null;
}

function telegramClaimWhere(claim) {
  return `id = ${sqlString(safeUuid(claim.id))} AND reminderStatus = 'dispatching' AND ${telegramChannel}`
    + ` AND lastDispatchAttemptAt = ${safeTimestamp(claim.timestamp)} AND dispatchCount = ${claim.count} AND ${claim.route}`;
}

/** Atomically order the transport start against cancellation of this exact claim. */
export async function beginTelegramTransport(db, claim) {
  const result = await settledReminderUpdate(db, {
    where: telegramClaimWhere(claim) + " AND dispatchedAt = -1 AND " + liveStatus,
    values: { dispatchedAt: 0 },
  }, "MemoryDB.reminder.beginTelegram");
  if (Number(result?.rowsUpdated) !== 1) return false;
  claim.transportClaimed = true;
  return true;
}

function telegramOutcomeWhere(claim) {
  return telegramClaimWhere(claim) + (claim.transportClaimed ? " AND dispatchedAt = 0" : " AND dispatchedAt = -1");
}

/** Only an attempt that never reached the transport can be rolled back. */
export function releaseTelegramClaim(db, claim, { neverSent = false } = {}) {
  if (claim.transportClaimed && !neverSent) return false;
  return updateReminderTable(db, {
    where: telegramOutcomeWhere(claim), values: claim.previous,
  }, "MemoryDB.reminder.releaseTelegram");
}

/** Record the result of the claimed Telegram attempt and return its next retry time, if any. */
export async function finishTelegramDispatch(db, claim, { sent, now }) {
  const values = deliveryResult("telegram", sent ? "sent" : "rejected", claim.count, safeTimestamp(now));
  const result = await settledReminderUpdate(db, { where: telegramOutcomeWhere(claim) + " AND " + liveStatus, values },
    "MemoryDB.reminder.finishTelegram");
  return Number(result?.rowsUpdated) === 1 ? values.nextDispatchAttemptAt : 0;
}

/**
 * Acknowledge: markiert als explizit erledigt (nur bei User/Agent-Bestätigung).
 * z.B. /plur1bus reminder done <id> oder Agent erkennt "erledigt".
 */
export async function acknowledgeReminder(db, id) {
  const safeId = safeUuid(id);
  await updateReminderTable(db, { where: `id = ${sqlString(safeId)}`, values: {
    reminderStatus: "acknowledged",
    acknowledgedAt: Date.now(),
  }}, "MemoryDB.reminder.acknowledge");
}

/**
 * Cancel: markiert als abgebrochen.
 * @param {object} db
 * @param {string} id
 * @param {{requireActive?: boolean}} [opts]
 * @returns {Promise<boolean>} True unless a conditional update matched zero rows.
 */
export async function cancelReminder(db, id, opts = {}) {
  const safeId = safeUuid(id);
  const activeReminderStatus = "(reminderStatus IS NULL OR reminderStatus NOT IN ('acknowledged', 'cancelled'))";
  const observed = opts.observed;
  const condition = observed ? occurrenceWhere(observed.remindAt) + " AND " + expectedReminderStatus(observed.reminderStatus)
    + (observed.dispatchedAt == null ? "" : " AND dispatchedAt = " + Number(observed.dispatchedAt)) : "";
  const where = opts.requireActive
    ? `id = ${sqlString(safeId)} AND memoryKind = 'reminder' AND ${liveStatus} AND ${activeReminderStatus}${condition}`
    : `id = ${sqlString(safeId)}`;
  const result = await settledReminderUpdate(db, { where, values: {
    ...(db.schemaFieldNames?.has("reminderQuestionText") ? { reminderQuestionText: "" } : {}),
    reminderStatus: "cancelled",
    cancelledAt: Date.now(),
  }}, "MemoryDB.reminder.cancel");
  return observed ? Number(result?.rowsUpdated) === 1 : Number(result?.rowsUpdated) !== 0;
}

/**
 * Claim a due reminder for the pending queue or the webhook, or resume an unsent claim.
 * @returns {Promise<object|null>} The claim, or null if this job does not own the reminder.
 */
export async function reservePendingReminder(db, current, { external = false, now = Date.now() } = {}) {
  const reservation = pendingReservation(current, external, now);
  if (!reservation) return null;
  const { values, claim, resume } = reservation;
  if (resume) return claim;
  const safeId = safeUuid(current.id);
  const where = `id = ${sqlString(safeId)} AND ${expectedReminderStatus(current.reminderStatus)} AND ${liveStatus}`
    + occurrenceWhere(current.remindAt)
    + (current.reminderStatus === "failed" ? ` AND dispatchedAt = ${REJECTED} AND nextDispatchAttemptAt = ${safeTimestamp(Number(current.nextDispatchAttemptAt))}` : "")
    + (current.dispatchCount == null ? "" : ` AND dispatchCount = ${safeTimestamp(Number(current.dispatchCount))}`);
  const result = await updateReminderTable(db, { where, values }, "MemoryDB.reminder.markPending");
  return Number(result?.rowsUpdated) === 0 ? null : claim;
}

/** Claim the send once, including after a crash between reservation and queueing. */
export async function beginExternalReminder(db, id, remindAt, { local = false, count } = {}) {
  const result = await settledReminderUpdate(db, {
    where: `id = ${sqlString(safeUuid(id))} AND reminderStatus = 'pending' AND dispatchedAt = -1`
      + occurrenceWhere(remindAt) + " AND " + liveStatus
      + (count == null ? "" : ` AND dispatchCount = ${safeTimestamp(count)}`),
    values: { dispatchedAt: local ? LOCAL_ONLY : EXTERNAL_STARTED },
  }, "MemoryDB.reminder.beginExternal");
  return Number(result?.rowsUpdated) === 1;
}

// Once delivery is confirmed, retry only this conditional local write.
function claimWhere(row) {
  return `id = ${sqlString(safeUuid(row.id))} AND reminderStatus = 'pending' AND remindAt = ${safeTimestamp(Number(row.remindAt))}`
    + (row.dispatchCount == null ? "" : ` AND dispatchCount = ${safeTimestamp(Number(row.dispatchCount))}`)
    + (row.dispatchedAt == null ? "" : ` AND dispatchedAt = ${Number(row.dispatchedAt)}`)
    + " AND " + liveStatus;
}

export async function commitDispatch(db, row, dispatchedAt) {
  const label = "MemoryDB.reminder.dispatched";
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await updateReminderTable(db, {
        where: claimWhere(row),
        values: deliveryResult("external", "sent", row.dispatchCount, dispatchedAt),
      }, label);
      if (Number(result?.rowsUpdated) === 0) throw new Error("Reminder claim no longer active");
      return;
    } catch (error) {
      const settled = await waitForTimeoutSettlement(error);
      if (error?.label === label && settled.status === "fulfilled" && Number(settled.value?.rowsUpdated) === 1) return;
      if (attempt || error?.code === "migration_switching") throw error;
    }
  }
}

export async function recordDispatchFailure(db, row) {
  const result = await updateReminderTable(db, {
    where: claimWhere(row),
    values: deliveryResult("external", "rejected", row.dispatchCount, Date.now()),
  }, "MemoryDB.reminder.failed");
  if (Number(result?.rowsUpdated) === 0) throw new Error("Reminder claim no longer active");
}
