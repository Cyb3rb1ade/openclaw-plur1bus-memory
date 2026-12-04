import { formatReminderNudge } from "./reminder-nudge.js";
import { readPendingReminders, removeDeliveredPendingReminders } from "./reminder-pending.js";
import { findReminderRows, isActiveReminder, listDueReminders, nextTelegramAttemptAt, presentReminder } from "./reminder-store.js";
import { isReminderVisible, reminderVisibility } from "./reminder-visibility.js";
import { throwIfAborted } from "./abort.js";

const lastInfoAt = new Map();
const INFO_INTERVAL_MS = 60 * 60 * 1000;

function logDelivery(logger, agentId, withheld, delivered, now) {
  if (!withheld && !delivered) return;
  const message = `plur1bus-reminder: agent=${agentId} withheld=${withheld} delivered=${delivered}`;
  if (logger?.info && now - (lastInfoAt.get(agentId) ?? -Infinity) >= INFO_INTERVAL_MS) {
    lastInfoAt.set(agentId, now);
    logger.info(message);
  } else {
    logger?.debug?.(message);
  }
}

/**
 * Format and mark due reminders visible to an inbound user turn. Both prompt
 * paths share this gate and use the DB as authority for queued reminder IDs.
 * @param {object} db Agent's reminder store, with no table if it has not been created.
 * @param {object} args Turn context, workspace, locale, logger and optional abort signal.
 * @returns {Promise<string>} Reminder prompt block.
 */
export async function deliverReminderNudge(db, args) {
  const { agentId, workspaceDir, workspaceKey, signal, logger, lang, tone, timeZone, canDispatch } = args;
  const visibility = reminderVisibility(args);
  if (!visibility || !workspaceDir) return "";
  throwIfAborted(signal, "recall aborted");
  const now = Date.now();
  const accepts = (row) => !["dispatching", "pending_confirmation"].includes(row.reminderStatus)
    && !(nextTelegramAttemptAt(row) > 0 && canDispatch?.(agentId, row));
  let withheld = 0;
  const due = db.table ? await listDueReminders(db, agentId, workspaceKey, now, {
    visibility, logger,
    accepts: (row) => {
      if (!accepts(row)) return false;
      if (row.reminderDeliveryChannel === "telegram") return true;
      if (row.reminderStatus === "dispatched") return false;
      return row.reminderStatus !== "failed" || (row.nextDispatchAttemptAt > 0 && row.nextDispatchAttemptAt <= now);
    },
    recordWithheld: (count) => { withheld = count; },
  }) : [];
  const pending = await readPendingReminders(workspaceDir, workspaceKey, agentId);
  const queued = Object.entries(pending.pending || {});
  const byId = new Map(due.map((row) => [row.id, { row, shouldPresent: true }]));
  const pendingRows = db.table
    ? await findReminderRows(db, queued.map(([id]) => id).filter((id) => !byId.has(id)))
    : new Map();
  const pendingIds = new Set();
  for (const [id, entry] of queued) {
    const row = byId.get(id)?.row || pendingRows.get(id);
    const matchesQueue = row && row.memoryKind === "reminder"
      && row.storedBy === agentId && row.workspaceKey === workspaceKey && isActiveReminder(row);
    const reminder = row || entry;
    const remindAt = Number(reminder?.remindAt);
    if (!(remindAt > 0 && remindAt <= now)) continue;
    if ((row && !matchesQueue) || !isReminderVisible(row || {}, visibility)) {
      withheld++;
      continue;
    }
    // A queued nudge can be due while the dispatch job is still waiting
    // for the next webhook or host callback attempt. Keep that retry intact.
    if (row && (!accepts(row) || row.reminderStatus === "presented")) continue;
    const shouldPresent = Boolean(row && (row.reminderStatus !== "failed" || byId.has(id)));
    byId.set(id, { row: reminder, shouldPresent });
    pendingIds.add(id);
  }

  // A recall cancelled while reading the DB or pending queue has no reminder
  // side effects. Keep the final check adjacent to the writes.
  throwIfAborted(signal, "recall aborted");
  const ready = [];
  const delivered = [];
  const wasDelivered = (row) => row.reminderDeliveryChannel === "telegram" && row.reminderStatus === "dispatched";
  const presented = [...byId].filter(([, value]) => value.shouldPresent);
  const markPresented = async (writer) => {
    for (const [id, { row }] of presented) {
      throwIfAborted(signal, "recall aborted");
      try {
        const target = wasDelivered(row) ? delivered : ready;
        if (await presentReminder(writer, id, row.reminderStatus || null)) target.push(row);
      } catch {
        pendingIds.delete(id);
        logger?.warn?.("plur1bus-reminder: code=present_failed");
      }
    }
  };
  if (presented.length) {
    if (args.withWriteDb) await args.withWriteDb(markPresented);
    else await markPresented(db);
  }
  for (const { row, shouldPresent } of byId.values()) {
    if (!shouldPresent) ready.push(row);
  }
  throwIfAborted(signal, "recall aborted");
  if (pendingIds.size) {
    try {
      await removeDeliveredPendingReminders(workspaceDir, workspaceKey, agentId, pendingIds);
    } catch {
      logger?.warn?.("plur1bus-reminder: code=pending_removal_failed");
    }
  }
  logDelivery(logger, agentId, withheld, ready.length + delivered.length, now);
  return formatReminderNudge(ready, { lang, tone, delivered, timeZone });
}
