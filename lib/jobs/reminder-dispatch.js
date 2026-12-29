/**
 * lib/jobs/reminder-dispatch.js
 * Cron-Job: prüft fällige Reminders, schreibt Pending-Queue, optional Delivery.
 */

import { acquireJobLock, releaseJobLock, JOB_LOCK_HARD_CEILING_FACTOR } from "../job-lock.js";
import { checkJobRateLimit, recordJobRun } from "../job-rate-limit.js";
import { beginExternalReminder, listDueReminders, listPendingForQueue, reservePendingReminder, presentReminder, trackReminderSend, commitDispatch, recordDispatchFailure } from "../reminder-store.js";
import { addPendingReminder, readPendingReminders, recordPendingReceipt, removeClosedReminder } from "../reminder-pending.js";
import { reminderState, sameOccurrence, transportOutcome } from "../reminder-lifecycle.js";
import { fetchWithTimeout } from "../fetch-with-timeout.js";
import { join } from "node:path";
import { describeError } from "../log-redact.js";
import { waitForTimeoutSettlement } from "../with-timeout.js";

const JOB_KEY = "reminder-dispatch";
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_LOCK_STALE_MS = 2 * 60 * 1000; // reminder dispatch should recover quickly

export async function runReminderDispatch(db, agentId, opts = {}) {
  const {
    workspaceDir,
    workspaceKey,
    logger = { info: () => {}, warn: () => {} },
    deliveryMode = "pending_only",
    webhookUrl = null,
    dryRun = false,
    callApi = null, // optional host callback function
    lockStaleMs = DEFAULT_LOCK_STALE_MS,
  } = opts;

  const timestamp = new Date().toISOString();

  if (!workspaceDir || !workspaceKey) {
    return { timestamp, agentId, skipped: true, reason: "missing_workspace" };
  }

  if ((deliveryMode === "host_callback" && typeof callApi !== "function")
      || (deliveryMode === "webhook" && !webhookUrl)
      || !["host_callback", "webhook", "pending_only"].includes(deliveryMode)) {
    return { timestamp, agentId, skipped: true, reason: "delivery_unavailable", dispatched: 0, failed: 1 };
  }

  // Rate limit
  const statePath = join(workspaceDir, "run-state.json");
  const rateLimit = checkJobRateLimit(JOB_KEY, agentId, workspaceKey, DEFAULT_INTERVAL_MS, statePath);
  if (!rateLimit.allowed) {
    return { timestamp, agentId, skipped: true, reason: "rate_limited", remainingMs: rateLimit.remainingMs };
  }

  // Lock
  const lockPath = join(workspaceDir, "locks", `${JOB_KEY}-${agentId}.lock`);
  let lockAcquired = null;
  try {
    lockAcquired = acquireJobLock(lockPath, { staleMs: lockStaleMs, hardCeilingMs: lockStaleMs * JOB_LOCK_HARD_CEILING_FACTOR });
  } catch (lockErr) {
    return { timestamp, agentId, skipped: true, reason: "lock_held" };
  }

  try {
    if (db && typeof db.init === "function") {
      await db.init();
    }

    const now = Date.now();
    const external = deliveryMode !== "pending_only";
    const resumable = [];
    const clearReceipt = row => removeClosedReminder(workspaceDir, workspaceKey, agentId, row)
      .catch(() => logger.warn?.(`${JOB_KEY}[${agentId}]: receipt cleanup failed id=${row.id}`));
    if (external || !dryRun) {
      const queue = await readPendingReminders(workspaceDir, workspaceKey, agentId);
      const pending = { ...queue.presented, ...queue.pending };
      if (external || Object.values(pending).some(item => item?.dispatchedAt > 0)) {
        const claimed = await listPendingForQueue(db, agentId, workspaceKey, now);
        for (const row of claimed) {
          const receipt = pending[row.id];
          if (receipt?.dispatchedAt > 0 && sameOccurrence(receipt, row)) {
            if (!dryRun) {
              await commitDispatch(db, row, receipt.dispatchedAt);
              if (sameOccurrence(queue.presented?.[row.id], row)) await clearReceipt(row);
            }
          } else if (external && reminderState(row, { now }).external === "resume") {
            resumable.push(row);
          }
        }
      }
    }
    const due = await listDueReminders(db, agentId, workspaceKey, now, undefined,
      deliveryMode === "pending_only" ? opts.canDispatchReminder : undefined);
    const candidates = [...resumable, ...due].slice(0, 50);
    if (dryRun) {
      return { timestamp, agentId, skipped: false, dispatched: 0, planned: candidates.length, failed: 0, deliveryMode, dryRun };
    }
    const dispatched = [];
    const failed = [];
    let migrationSwitching = false;

    for (const r of candidates) {
      let outcome = "local";
      let releaseSend;
      try {
        const claim = await reservePendingReminder(db, r, { external, now });
        if (!claim) continue;
        const { remindAt, dispatchCount: count } = claim;
        const queued = await addPendingReminder(workspaceDir, workspaceKey, agentId, r);
        if (!queued && !external) {
          if (await presentReminder(db, r.id, "pending", Date.now(), remindAt)) await clearReceipt(r);
          continue;
        }
        if (external) {
          releaseSend = trackReminderSend(r.id);
          if (!releaseSend || !await beginExternalReminder(db, r.id, remindAt, { count })) continue;
        }

        // Optional delivery
        if (deliveryMode === "webhook" && webhookUrl) {
          const resp = await fetchWithTimeout(webhookUrl, {
            method: "POST", redirect: "manual",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              agentId,
              workspaceKey,
              reminder: { id: r.id, text: r.text, remindAt },
              timestamp: new Date().toISOString(),
            }),
          }, 10_000, { returnHttpErrors: true });
          outcome = transportOutcome(resp, deliveryMode);
        }

        if (deliveryMode === "host_callback" && callApi) {
          const receipt = await callApi({ type: "reminder", agentId, reminder: { ...r, remindAt } });
          outcome = transportOutcome(receipt, deliveryMode);
        }

        if (outcome === "sent") {
          const dispatchedAt = Date.now();
          try {
            await commitDispatch(db, claim, dispatchedAt);
            if (!queued) await clearReceipt(r);
          } catch (error) {
            await recordPendingReceipt(workspaceDir, workspaceKey, agentId, r.id, dispatchedAt, remindAt);
            throw error;
          }
        } else if (outcome === "rejected") {
          await recordDispatchFailure(db, claim);
        }

        if (external && outcome !== "sent") failed.push({ id: r.id, error: "delivery_" + outcome });
        else dispatched.push({ id: r.id, textLen: String(r.text ?? "").length, remindAt, deliveryOk: outcome === "sent" });
      } catch (err) {
        await waitForTimeoutSettlement(err);
        failed.push({ id: r.id, error: describeError(err) });
        logger.warn?.(`${JOB_KEY}[${agentId}]: dispatch failed for ${r.id}: ${describeError(err)}`);
        if (err?.code === "migration_switching") {
          migrationSwitching = true;
          break;
        }
        // An exception is never proof of rejection. The durable reservation
        // or transport-start marker determines recovery on the next run.
      } finally {
        releaseSend?.();
      }
    }

    if (!dryRun && !migrationSwitching) {
      if (deliveryMode === "pending_only") {
        const claimed = await listPendingForQueue(db, agentId, workspaceKey, now);
        if (claimed.length) {
          const queued = await readPendingReminders(workspaceDir, workspaceKey, agentId);
          for (const row of claimed) {
            const waiting = sameOccurrence(queued.pending?.[row.id], row) || await addPendingReminder(workspaceDir, workspaceKey, agentId, row);
            // Switching to local delivery consumes the same reservation,
            // but only once the queue entry is durable.
            if (reminderState(row, { now }).external === "resume"
                && !await beginExternalReminder(db, row.id, Number(row.remindAt), { local: true, count: Number(row.dispatchCount) })) continue;
            if (!waiting && await presentReminder(db, row.id, "pending", Date.now(), row.remindAt)) await clearReceipt(row);
          }
        }
      }
      await recordJobRun(JOB_KEY, agentId, workspaceKey, statePath);
    }

    return {
      timestamp,
      agentId,
      skipped: false,
      dispatched: dispatched.length,
      failed: failed.length,
      details: dispatched,
      deliveryMode,
      dryRun,
    };
  } catch (err) {
    await waitForTimeoutSettlement(err);
    throw err;
  } finally {
    if (lockAcquired) releaseJobLock(lockAcquired);
  }
}
