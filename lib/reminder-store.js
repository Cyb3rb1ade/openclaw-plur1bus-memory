/**
 * lib/reminder-store.js
 * CRUD für Reminders als vollwertige LanceDB-Memories.
 * Nutzt zentrale Memory-Defaults via db.store(), nicht direktes table.add().
 */

import { randomUUID, createHash } from "node:crypto";
import { describeError } from "./log-redact.js";
import { normalizeReminderSessionKey, isReminderVisible } from "./reminder-visibility.js";
import { safeUuid, safeTimestamp, safeUuidList, selectSafeUuids, sqlString } from "./sql-safety.js";

const TERMINAL_REMINDER_STATUSES = new Set(["acknowledged", "cancelled"]);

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
 * @returns {Promise<object>}
 */
export async function saveReminder(db, opts) {
  const { text, remindAt, agentId, workspaceKey, source = "user", embeddings, initialStatus = "scheduled" } = opts;

  const sessionKey = normalizeReminderSessionKey(opts.sessionKey);
  const { origin = "dm", ownerUserId = "" } = opts;
  const id = safeUuid(randomUUID());
  const safeRemindAt = safeTimestamp(Number(remindAt));
  const reminderKey = buildReminderKey(agentId, workspaceKey, text, safeRemindAt, sessionKey, origin, ownerUserId);

  const existing = await db.table
    .query()
    .where(`${reminderScope(agentId, workspaceKey)} AND reminderKey = ${sqlString(reminderKey)}`)
    .limit(20)
    .toArray();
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

  // Store via centralized path (same as normal memories)
  await db.store(raw);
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

async function visibleRows(db, where, visibility, limit) {
  const { table, schemaFieldNames } = db;
  const hasSessionKey = schemaFieldNames?.has("sessionKey") !== false;
  const rows = [];
  let withheld = 0;
  let scanned = 0;
  const collect = (candidates) => {
    scanned += candidates.length;
    for (const row of candidates) {
      if (!isActiveReminder(row) || !isReminderVisible(row, visibility)) withheld++;
      else if (rows.length < limit) rows.push(row);
    }
  };
  if (hasSessionKey) {
    // Limit only once the shared session's sender and row state are checked.
    collect(await table.query().where(`${where} AND ${sessionFilter(visibility)}`).toArray());
  } else if (visibility.includeLegacy) {
    // A read-only open can see an old table without sessionKey. Read the
    // legacy rows in pages without asking the writer to migrate the table.
    const pageSize = 100;
    for (let offset = 0; ; offset += pageSize) {
      const page = await table.query().where(where).offset(offset).limit(pageSize).toArray();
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
 * @param {{visibility: object, logger?: object, recordWithheld: (count: number) => void}} [delivery]
 * @returns {Promise<object[]>}
 */
export async function listDueReminders(db, agentId, workspaceKey, now = Date.now(), delivery) {
  const safeNow = safeTimestamp(now);
  const where = `${reminderScope(agentId, workspaceKey)} AND remindAt <= ${safeNow} AND remindAt > 0 AND (reminderStatus IN ('scheduled', 'due') OR (reminderStatus = 'failed' AND nextDispatchAttemptAt > 0 AND nextDispatchAttemptAt <= ${safeNow}))`;
  if (!delivery) return db.table.query().where(where).limit(50).toArray();
  const { rows, withheld, scanned } = await visibleRows(db, where, delivery.visibility, 50);
  let outside = 0;
  try {
    if (typeof db.table.countRows === "function") {
      outside = Math.max(0, await db.table.countRows(where) - scanned);
    }
  } catch (error) {
    delivery.logger?.debug?.(`plur1bus-reminder: due count failed: ${describeError(error)}`);
  }
  delivery.recordWithheld(withheld + outside);
  return rows;
}

/**
 * List reminders for an agent and one or more workspace keys, optionally filtered for a chat.
 * @param {object} db
 * @param {string} agentId
 * @param {string|string[]} workspaceKey One key or a non-empty list of keys.
 * @param {object} [visibility]
 * @returns {Promise<object[]>}
 */
export async function listReminders(db, agentId, workspaceKey, visibility) {
  const where = reminderScope(agentId, workspaceKey);
  if (!visibility) return db.table.query().where(where).limit(200).toArray();
  return (await visibleRows(db, where, visibility, 200)).rows;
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
/**
 * Mark a reminder presented without reviving a concurrently cancelled or acknowledged row.
 * @param {object} db
 * @param {string} id
 * @returns {Promise<void>}
 */
export async function presentReminder(db, id) {
  const safeId = safeUuid(id);
  await db.table.update({ where: `id = ${sqlString(safeId)} AND (reminderStatus IS NULL OR reminderStatus NOT IN ('acknowledged', 'cancelled'))`, values: {
    reminderStatus: "presented",
    remindedAt: Date.now(),
  }});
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
    reminderStatus: "cancelled",
    cancelledAt: Date.now(),
  }});
}

/**
 * Mark as pending (wird vom Dispatch-Job aufgerufen).
 */
/**
 * Mark as pending (wird vom Dispatch-Job aufgerufen).
 * HINWEIS: dispatchCount-Update ist nicht atomisch bei concurrent dispatchern.
 * Für MVP akzeptabel; bei hoher Parallelität sollte DB-seitiges increment genutzt werden.
 */
export async function markReminderPending(db, id) {
  const safeId = safeUuid(id);
  const rows = await db.table.query().where(`id = ${sqlString(safeId)}`).limit(1).toArray();
  const current = rows[0];
  await db.table.update({ where: `id = ${sqlString(safeId)}`, values: {
    reminderStatus: "pending",
    dispatchedAt: Date.now(),
    dispatchCount: (current?.dispatchCount || 0) + 1,
  }});
}
