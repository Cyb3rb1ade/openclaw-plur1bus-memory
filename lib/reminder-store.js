/**
 * lib/reminder-store.js
 * CRUD für Reminders als vollwertige LanceDB-Memories.
 * Nutzt zentrale Memory-Defaults via db.store(), nicht direktes table.add().
 */

import { randomUUID, createHash } from "node:crypto";
import { normalizeReminderSessionKey, isReminderVisible } from "./reminder-visibility.js";
import { safeUuid, safeTimestamp, safeUuidList, selectSafeUuids, sqlString } from "./sql-safety.js";

const TERMINAL_REMINDER_STATUSES = new Set(["acknowledged", "cancelled"]);
const OPEN_REMINDER_STATUSES = new Set(["scheduled", "due", "failed", "pending_confirmation", "pending", "dispatching"]);
const MAX_TELEGRAM_ATTEMPTS = 3;
const TELEGRAM_RETRY_MS = 120_000;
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

/** @returns {boolean} Whether a reminder is still active. */
export function isActiveReminder(row) {
  if (!row) return false;
  if (["archived", "deleted", "superseded"].includes(row.status)) return false;
  return !TERMINAL_REMINDER_STATUSES.has(row.reminderStatus || "scheduled");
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

  const existing = await db.table
    .query()
    .where(`${reminderScope(agentId, workspaceKey)} AND reminderKey = ${sqlString(reminderKey)}`)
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
    // When a question write times out, it can still commit. Let capture send or
    // cancel that row after settlement rather than leaving an unannounced question.
    const settlement = await opts.waitForQuestionWrite?.(error);
    if (settlement?.status !== "fulfilled") throw error;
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
    for (let offset = 0; ; offset += pageSize) {
      const q = selectNonVectorColumns(db, table.query().where(where).offset(offset).limit(pageSize));
      const page = await q.toArray();
      collect(page);
      if (page.length < pageSize) break;
    }
  }
  return { rows, withheld, scanned };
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
export async function listDueReminders(db, agentId, workspaceKey, now = Date.now(), delivery) {
  const safeNow = safeTimestamp(now);
  const hasChannel = db.schemaFieldNames?.has("reminderDeliveryChannel") !== false;
  const legacyDue = `reminderStatus = 'failed' AND nextDispatchAttemptAt > 0 AND nextDispatchAttemptAt <= ${safeNow}`;
  const legacyClause = hasChannel ? `(${legacyDue} AND ${legacyChannel})` : `(${legacyDue})`;
  // An authoritative read lease may still cache the pre-migration schema.
  // Read these two statuses regardless and check the channel in the rows.
  const telegramClause = delivery ? " OR reminderStatus IN ('dispatched', 'failed')" : "";
  const where = `${reminderScope(agentId, workspaceKey)} AND remindAt <= ${safeNow} AND remindAt > 0 AND (${unstartedStatus} OR ${legacyClause}${telegramClause})`;
  if (!delivery) return selectNonVectorColumns(db, db.table.query().where(where)).limit(50).toArray();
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
 * @param {{includeDelivered?: boolean}} [options] Defaults to the historical view for callers outside the command.
 * @returns {Promise<object[]>}
 */
export async function listReminders(db, agentId, workspaceKey, visibility, { includeDelivered = true } = {}) {
  const where = reminderScope(agentId, workspaceKey);
  if (!visibility) return selectNonVectorColumns(db, db.table.query().where(where)).limit(200).toArray();
  return (await visibleRows(db, where, visibility, 200,
    row => includeDelivered || OPEN_REMINDER_STATUSES.has(row.reminderStatus || "scheduled"))).rows;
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
    for (const row of batch) rows.set(row.id, row);
  }
  return rows;
}
function expectedReminderStatus(expected) {
  return expected ? `reminderStatus = ${reminderSqlString(expected)}` : "(reminderStatus IS NULL OR reminderStatus = '')";
}

/**
 * Mark a reminder presented, optionally only from the state read by the caller.
 * @param {object} db
 * @param {string} id
 * @param {string|null} [expected] Observed status. Pass null for a legacy default.
 * @returns {Promise<boolean>} True when the row was marked.
 */
export async function presentReminder(db, id, expected) {
  const predicate = expected === undefined
    ? "(reminderStatus IS NULL OR reminderStatus NOT IN ('acknowledged', 'cancelled', 'dispatching', 'pending_confirmation'))"
    : expectedReminderStatus(expected);
  const result = await db.table.update({ where: `id = ${sqlString(safeUuid(id))} AND ${predicate} AND ${liveStatus}`, values: {
    reminderStatus: "presented",
    remindedAt: Date.now(),
  }});
  return result?.rowsUpdated !== 0;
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
  const values = remindAt === null
    ? { reminderStatus: "cancelled", cancelledAt: safeTimestamp(now), reminderQuestionText: "" }
    : { reminderStatus: "scheduled", remindAt: safeTimestamp(remindAt), reminderQuestionText: "" };
  const result = await db.table.update({ where, values });
  return result?.rowsUpdated === 1;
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
  await db.table.update({ where, values: { reminderStatus: "cancelled", cancelledAt: safeTimestamp(now), reminderQuestionText: "" } });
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
      const firstAttempt = firstAttemptNotBefore > 0
        ? `(${unstartedStatus} AND remindAt >= ${safeTimestamp(firstAttemptNotBefore)})`
        : unstartedStatus;
      candidates.push(`(sessionKey IS NOT NULL AND sessionKey <> '' AND remindAt > 0 AND (${firstAttempt}${retry}))`);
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

/** Return the next potential Telegram attempt in ms, or zero if none is pending. */
export function nextTelegramAttemptAt(row, firstAttemptNotBefore = 0) {
  if (!isActiveReminder(row) || !row.sessionKey) return 0;
  const remindAt = Number(row.remindAt);
  if (!(remindAt > 0)) return 0;
  if (["scheduled", "due"].includes(row.reminderStatus || "scheduled")) {
    return remindAt >= firstAttemptNotBefore ? remindAt : 0;
  }
  if (row.reminderStatus === "failed" && row.reminderDeliveryChannel === "telegram"
      && Number(row.dispatchCount) < MAX_TELEGRAM_ATTEMPTS) {
    return Number(row.nextDispatchAttemptAt) || 0;
  }
  return 0;
}

/** Atomically claim a due row before the outbound adapter may send its message. */
export async function claimTelegramDispatch(db, row, now, firstAttemptNotBefore = 0) {
  const timestamp = safeTimestamp(now);
  const due = nextTelegramAttemptAt(row, firstAttemptNotBefore);
  if (!due || due > timestamp || db.schemaFieldNames?.has("reminderDeliveryChannel") === false) return null;
  const retry = row.reminderStatus === "failed";
  const channel = retry ? telegramChannel : legacyChannel;
  const count = retry ? Number(row.dispatchCount) + 1 : 1;
  const where = `id = ${sqlString(safeUuid(row.id))} AND ${liveStatus} AND ${expectedReminderStatus(row.reminderStatus)}`
    + ` AND memoryKind = 'reminder' AND storedBy = ${reminderSqlString(row.storedBy)} AND origin = 'dm'`
    + ` AND ${channel} AND sessionKey = ${reminderSqlString(row.sessionKey)} AND remindAt = ${safeTimestamp(Number(row.remindAt))}`
    + (row.ownerUserId ? ` AND ownerUserId = ${reminderSqlString(row.ownerUserId)}` : " AND (ownerUserId IS NULL OR ownerUserId = '')")
    + (retry ? ` AND nextDispatchAttemptAt = ${safeTimestamp(due)} AND dispatchCount = ${count - 1}` : "");
  const result = await db.table.update({ where, values: {
    reminderStatus: "dispatching",
    reminderDeliveryChannel: "telegram",
    dispatchCount: count,
    lastDispatchAttemptAt: timestamp,
    nextDispatchAttemptAt: 0,
    dispatchedAt: 0,
  } });
  return result?.rowsUpdated === 1 ? { id: row.id, count, timestamp } : null;
}

/** Record the result of the claimed Telegram attempt and return its next retry time, if any. */
export async function finishTelegramDispatch(db, claim, { sent, now }) {
  const timestamp = safeTimestamp(now);
  const next = !sent && claim.count < MAX_TELEGRAM_ATTEMPTS ? timestamp + TELEGRAM_RETRY_MS : 0;
  const where = `id = ${sqlString(safeUuid(claim.id))} AND reminderStatus = 'dispatching' AND ${telegramChannel}`
    + ` AND lastDispatchAttemptAt = ${safeTimestamp(claim.timestamp)} AND dispatchCount = ${claim.count}`;
  const result = await db.table.update({ where, values: {
    reminderStatus: sent ? "dispatched" : "failed",
    dispatchedAt: sent ? timestamp : 0,
    nextDispatchAttemptAt: next,
  } });
  return result?.rowsUpdated === 1 ? next : 0;
}

/**
 * Acknowledge: markiert als explizit erledigt (nur bei User/Agent-Bestätigung).
 * z.B. /plur1bus reminder done <id> oder Agent erkennt "erledigt".
 */
export async function acknowledgeReminder(db, id) {
  const safeId = safeUuid(id);
  await db.table.update({ where: `id = ${sqlString(safeId)}`, values: {
    reminderStatus: "acknowledged",
    acknowledgedAt: Date.now(),
  }});
}

/**
 * Cancel: markiert als abgebrochen.
 */
export async function cancelReminder(db, id) {
  const safeId = safeUuid(id);
  await db.table.update({ where: `id = ${sqlString(safeId)}`, values: {
    ...(db.schemaFieldNames?.has("reminderQuestionText") ? { reminderQuestionText: "" } : {}),
    reminderStatus: "cancelled",
    cancelledAt: Date.now(),
  }});
}

/**
 * Claim a due reminder for the legacy pending queue or webhook.
 * @returns {Promise<boolean>} Whether this job still owns the reminder.
 */
export async function markReminderPending(db, id, observed) {
  const safeId = safeUuid(id);
  const current = observed ?? (await db.table.query().where(`id = ${sqlString(safeId)}`).limit(1).toArray())[0];
  if (!current || current.reminderStatus === "pending_confirmation") return false;
  const result = await db.table.update({ where: `id = ${sqlString(safeId)} AND ${expectedReminderStatus(current.reminderStatus)} AND ${liveStatus}`, values: {
    reminderStatus: "pending",
    dispatchedAt: Date.now(),
    dispatchCount: Number(current.dispatchCount || 0) + 1,
  }});
  return result?.rowsUpdated !== 0;
}
