/**
 * engine/jobs/rem-outcome.js — REM run semantics over the ledger (PR-08).
 *
 * A REM job runs one pass per ACL partition. The job is incomplete when any
 * partition produced a report without the narrative it was expected to
 * produce, or could not reach the model for its patterns
 * (lib/dreaming/rem-dream.js leaves that week open); completion is
 * keyed by the partition's runKey and read from the ledger, and from
 * run-state.json only for a job that never got to its ledger row.
 * `ledgerBackedCompletion` migrates the store it wraps once
 * per store (spec 3.3 "Migration") before consulting the ledger, so a week
 * already finished before the upgrade stays `already_processed` instead of
 * re-running.
 */

import { writeNeoPatiently } from "../../lib/neo-arch.js";
import { migrateRunStateCompletions } from "./run-state-migration.js";

/**
 * @param {Array<{scope: string, result: object}>} remRuns
 * @param {{narrativeExpected: boolean, dryRun: boolean}} options
 * @returns {{outcome: "completed"|"incomplete"|"skipped", reason?: string, pendingKeys: string[]}}
 */
export function remJobOutcome(remRuns, { narrativeExpected, dryRun }) {
  const pendingKeys = [];
  let completed = 0;
  let modelUnreachable = false;
  let firstSkipReason = null;
  for (const run of remRuns) {
    const result = run?.result;
    if (result?.report) {
      if (!dryRun && result.report.modelUnreachable) {
        modelUnreachable = true;
        pendingKeys.push(result.report.runKey);
      } else if (!dryRun && narrativeExpected && result.report.patternsFound !== 0 && !result.report.narrative) pendingKeys.push(result.report.runKey);
      else completed += 1;
    } else if (result?.skipped && firstSkipReason === null) {
      firstSkipReason = result.reason || "skipped";
    }
  }
  if (pendingKeys.length > 0) return { outcome: "incomplete", reason: modelUnreachable ? "model_unreachable" : "no_narrative", pendingKeys };
  if (completed > 0) return { outcome: "completed", pendingKeys };
  return { outcome: "skipped", reason: firstSkipReason || "no_partition", pendingKeys };
}

/**
 * @param {object} store Owner-bound Neo store (a frozen plain object).
 * @param {{hasCompletedKey: Function, isAbandonedKey: Function, noteAbandonedKey: Function, markCompletedKey: Function}} jobCtx
 * @returns {object} The same store with completion routed through the ledger.
 */
export function ledgerBackedCompletion(store, jobCtx) {
  jobCtx.migrateStore?.(store, migrateRunStateCompletions);
  return Object.freeze({
    ...store,
    hasCompletedRun: async (runKey, ...args) => {
      if (jobCtx.isAbandonedKey(runKey)) {
        jobCtx.noteAbandonedKey(runKey);
        return true;
      }
      if (jobCtx.hasCompletedKey(runKey)) return true;
      // The ledger row comes with the end of the job. A process that died before
      // it left the completion only here.
      if (await store.hasCompletedRun?.(runKey, ...args) !== true) return false;
      jobCtx.markCompletedKey(runKey);
      return true;
    },
    markRunCompleted: async (runKey, ...args) => {
      const result = await writeNeoPatiently(store, "markRunCompleted", runKey, ...args);
      // Last: the job repeats a run whose completion could not be written.
      jobCtx.markCompletedKey(runKey);
      return result;
    },
  });
}
