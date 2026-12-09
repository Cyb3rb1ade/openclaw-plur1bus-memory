/**
 * lib/reminder-pending.js
 * Atomische Pending-Queue für Reminders pro Workspace+Agent.
 */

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
 * @returns {Promise<void>}
 */
export async function addPendingReminder(workspaceDir, workspaceKey, agentId, reminder) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await ensureDir(path);
  await atomicJsonUpdate(path, (data) => {
    if (!data.pending) data.pending = {};
    data.pending[reminder.id] = {
      id: reminder.id,
      text: reminder.text,
      remindAt: Number(reminder.remindAt),
      status: "pending",
      createdAt: Date.now(),
    };
    return data;
  });
}

/**
 * Remove only the delivered IDs from the latest queue snapshot.
 * @param {string} workspaceDir
 * @param {string} workspaceKey
 * @param {string} agentId
 * @param {Iterable<string>} reminderIds
 * @returns {Promise<void>}
 */
export async function removeDeliveredPendingReminders(workspaceDir, workspaceKey, agentId, reminderIds) {
  const path = pendingPath(workspaceDir, workspaceKey, agentId);
  await atomicJsonUpdate(path, (data) => {
    for (const id of reminderIds) delete data.pending?.[id];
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
