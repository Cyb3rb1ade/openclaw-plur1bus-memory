import { formatReminderNudge } from "./reminder-nudge.js";
import { readPendingReminders, removeDeliveredPendingReminders, restorePendingNudges } from "./reminder-pending.js";
import { findReminderRows, listDueReminders, presentReminder, releaseReminderPresentation } from "./reminder-store.js";
import { isReminderVisible, reminderVisibility } from "./reminder-visibility.js";
import { throwIfAborted } from "./abort.js";
import { waitForTimeoutSettlement } from "./with-timeout.js";

import { reminderState, sameOccurrence, isReminderSending, trackPresentation } from "./reminder-lifecycle.js";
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
  const stateOf = (row, queued = false) => reminderState(row, { now, queued, canTelegram: canDispatch?.(agentId, row) });
  let withheld = 0;
  const due = db.table ? await listDueReminders(db, agentId, workspaceKey, now, {
    visibility, logger,
    accepts: row => ["present", "delivered"].includes(stateOf(row).local),
    recordWithheld: (count) => { withheld = count; },
  }) : [];
  const pending = await readPendingReminders(workspaceDir, workspaceKey, agentId);
  const queued = Object.entries(pending.pending || {});
  const byId = new Map(due.map(row => [row.id, { row, local: stateOf(row).local }]));
  const pendingRows = db.table
    ? await findReminderRows(db, queued.map(([id]) => id).filter((id) => !byId.has(id)))
    : new Map();
  const pendingIds = new Set();
  const retries = new Map();
  const closed = new Map();
  for (const [id, entry] of queued) {
    const row = byId.get(id)?.row || pendingRows.get(id);
    const owned = row?.memoryKind === "reminder" && row.storedBy === agentId && row.workspaceKey === workspaceKey;
    const reminder = row || entry;
    if ((row && !owned) || !isReminderVisible(row || {}, visibility) || entry.id !== id || !sameOccurrence(entry, reminder)) {
      withheld++;
      continue;
    }
    const state = row ? stateOf(row, true) : reminderState(entry, { now, queued: true, orphan: true });
    if (state.local === "hold") continue;
    if (state.local === "clean") closed.set(id, entry.remindAt);
    else {
      if (state.retain) retries.set(id, entry.remindAt);
      byId.set(id, { row: reminder, local: state.local });
    }
    pendingIds.add(id);
  }

  // A recall cancelled while reading the DB or pending queue has no reminder
  // side effects. Keep the final check adjacent to the writes.
  throwIfAborted(signal, "recall aborted");
  const ready = [];
  const delivered = [];
  const presented = [...byId].filter(([, value]) => ["present", "delivered"].includes(value.local));
  const claims = [];
  const reserved = [];
  const write = args.withWriteDb || (fn => fn(db));
  const markPresented = async (writer) => {
    for (const [id, { row, local }] of presented) {
      throwIfAborted(signal, "recall aborted");
      const release = trackPresentation(id);
      if (!release) {
        pendingIds.delete(id);
        continue;
      }
      reserved.push(release);
      try {
        const target = local === "delivered" ? delivered : ready;
        const prior = { id, stamp: Date.now(), remindAt: Number(row.remindAt),
          reminderStatus: row.reminderStatus || "", remindedAt: Number(row.remindedAt) || 0 };
        if (await presentReminder(writer, id, prior.reminderStatus || null, prior.stamp, prior.remindAt)) {
          claims.push(prior);
          target.push(row);
        } else pendingIds.delete(id);
      } catch (err) {
        await waitForTimeoutSettlement(err);
        pendingIds.delete(id);
        logger?.warn?.("plur1bus-reminder: code=present_failed");
      }
    }
  };
  let removed;
  try {
    if (presented.length) await write(markPresented);
    throwIfAborted(signal, "recall aborted");
    if (pendingIds.size) {
      const occurrences = new Map(closed);
      for (const id of pendingIds) {
        if (!closed.has(id)) occurrences.set(id, Number(byId.get(id).row.remindAt));
      }
      try {
        removed = await removeDeliveredPendingReminders(workspaceDir, workspaceKey, agentId, pendingIds, retries, occurrences,
          (id, current) => !isReminderSending(id) && current?.revision === pending.pending[id]?.revision);
      } catch {
        logger?.warn?.("plur1bus-reminder: code=pending_removal_failed");
      }
    }
    throwIfAborted(signal, "recall aborted");
    // Delivery without a DB presentation is owned by the atomic queue removal.
    for (const [id, { row, local }] of byId) {
      if (local === "queue" && removed?.has(id)) ready.push(row);
    }
    const block = formatReminderNudge(ready, { lang, tone, delivered, timeZone });
    logDelivery(logger, agentId, withheld, ready.length + delivered.length, now);
    return block;
  } catch (error) {
    if (removed) {
      const entries = queued.filter(([id]) => removed.has(id) && !closed.has(id));
      if (entries.length) await restorePendingNudges(workspaceDir, workspaceKey, agentId, entries, retries)
        .catch(() => logger?.warn?.("plur1bus-reminder: code=pending_restore_failed"));
    }
    if (claims.length) await write(async writer => {
      for (const prior of claims) {
        try {
          await releaseReminderPresentation(writer, prior);
        } catch {
          logger?.warn?.("plur1bus-reminder: code=presentation_release_failed");
        }
      }
    });
    throw error;
  } finally {
    for (const release of reserved) release();
  }
}
