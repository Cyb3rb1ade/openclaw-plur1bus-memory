/**
 * lib/reminder-pending.js
 * Atomische Pending-Queue für Reminders pro Workspace+Agent.
 */

import { sameOccurrence } from "./reminder-lifecycle.js";
import { randomUUID } from "node:crypto";
import { readFile, access, mkdir, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { writeFileAtomic } from "./atomic-file.js";
import { atomicJsonUpdate } from "./atomic-json.js";
import { resolveInside, safeAgentId } from "./sql-safety.js";

function safePathSegment(seg) {
  // Sanitize workspaceKey and agentId for filesystem use
  return seg.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
}

function pendingPath(workspaceDir, workspaceKey, agentId) {
  const safeWs = safePathSegment(workspaceKey);
  const safeAgent = safeAgentId(agentId);
  return resolveInside(workspaceDir, ".adaptive-learning", "reminders", safeWs, safeAgent, "pending-reminders.json");
}

async function ensureDir(path) {
  const dir = dirname(path);
  try {
    await access(dir);
  } catch {
    await mkdir(dir, { recursive: true });
  }
}

export async function readPendingReminders(workspaceDir, workspaceKey, agentId) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  try {
    await access(path);
    const data = await readFile(path, "utf8");
    return JSON.parse(data);
  } catch { return {}; }
}

export async function writePendingReminders(workspaceDir, workspaceKey, agentId, data) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await ensureDir(path);
  await writeFileAtomic(path, JSON.stringify(data, null, 2));
}

/**
 * Queue a dispatched reminder, using the same file queue as prompt delivery.
 * @param {string} workspaceDir
 * @param {string} workspaceKey
 * @param {string} agentId
 * @param {object} reminder
 * @returns {Promise<boolean>} False when chat already delivered this occurrence.
 */
export async function addPendingReminder(workspaceDir, workspaceKey, agentId, reminder) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await ensureDir(path);
  const result = await atomicJsonUpdate(path, (data) => {
    if (sameOccurrence(data.presented?.[reminder.id], reminder)) return data;
    if (!data.pending) data.pending = {};
    data.pending[reminder.id] = {
      id: reminder.id,
      text: reminder.text,
      remindAt: Number(reminder.remindAt),
      status: "pending",
      revision: randomUUID(),
      createdAt: Date.now(),
    };
    return data;
  });
  return sameOccurrence(result.pending?.[reminder.id], reminder);
}

/** Retain a confirmed delivery while the database is unavailable. */
export async function recordPendingReceipt(workspaceDir, workspaceKey, agentId, id, dispatchedAt, remindAt) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await atomicJsonUpdate(path, data => {
    const receipt = [data.pending?.[id], data.presented?.[id]].find(entry => sameOccurrence(entry, { remindAt }));
    if (receipt) receipt.dispatchedAt = dispatchedAt;
    return data;
  });
}

/**
 * Remove only the delivered IDs from the latest queue snapshot.
 * @param {string} workspaceDir
 * @param {string} workspaceKey
 * @param {string} agentId
 * @param {Iterable<string>} reminderIds
 * @param {Map<string,number>} retries Chat receipts for outstanding external deliveries.
 * @param {Map<string,number>} occurrences Expected pending timestamps.
 * @param {Function} [canRemove] Recheck the observed revision under the queue lock.
 * @returns {Promise<Set<string>>} IDs removed by this call.
 */
export async function removeDeliveredPendingReminders(workspaceDir, workspaceKey, agentId, reminderIds, retries = new Map(), occurrences = new Map(), canRemove) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  const removed = new Set();
  await atomicJsonUpdate(path, (data) => {
    for (const id of reminderIds) {
      if (canRemove && !canRemove(id, data.pending?.[id])) continue;
      if (occurrences.has(id) && (data.pending?.[id]?.id !== id || data.pending[id].remindAt !== occurrences.get(id))) continue;
      if (retries.has(id)) {
        const remindAt = retries.get(id);
        if (data.pending?.[id]?.remindAt !== remindAt) continue;
        const { dispatchedAt, revision } = data.pending[id];
        (data.presented ??= {})[id] = { remindAt, revision, ...(dispatchedAt ? { dispatchedAt } : {}) };
      }
      if (data.pending?.[id]) removed.add(id);
      delete data.pending?.[id];
    }
    return data;
  });
  return removed;
}

/** Restore removed entries without replacing a newer occurrence or dispatch receipt. */
export async function restorePendingNudges(workspaceDir, workspaceKey, agentId, entries, retries) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await atomicJsonUpdate(path, data => {
    for (const [id, entry] of entries) {
      if (data.pending?.[id]) continue;
      const receipt = data.presented?.[id];
      if (receipt) {
        if (receipt.remindAt !== retries.get(id) || receipt.revision !== entry.revision) continue;
        delete data.presented[id];
      } else if (retries.has(id)) continue;
      (data.pending ??= {})[id] = receipt?.dispatchedAt ? { ...entry, dispatchedAt: receipt.dispatchedAt } : entry;
    }
    return data;
  });
}

/** Clean up only a confirmed occurrence, without creating an empty queue. */
export async function removeClosedReminder(workspaceDir, workspaceKey, agentId, row) {
  if (!workspaceDir || !workspaceKey || !row?.id) return;
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  try { await access(path); } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await atomicJsonUpdate(path, data => {
    const entry = data.pending?.[row.id];
    if (entry?.id === row.id && sameOccurrence(entry, row)) delete data.pending[row.id];
    if (sameOccurrence(data.presented?.[row.id], row)) delete data.presented[row.id];
    return data;
  });
}

/**
 * Remove one reminder from the queue.
 * @param {string} workspaceDir
 * @param {string} workspaceKey
 * @param {string} agentId
 * @param {string} reminderId
 * @returns {Promise<void>}
 */
export async function removePendingReminder(workspaceDir, workspaceKey, agentId, reminderId) {
  await ensureDir(pendingPath(workspaceDir, workspaceKey, agentId));
  await removeDeliveredPendingReminders(workspaceDir, workspaceKey, agentId, [reminderId]);
}

export async function clearPendingReminders(workspaceDir, workspaceKey, agentId) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  try {
    await access(path);
    await unlink(path);
  } catch { /* ignore */ }
}
