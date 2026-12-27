/**
 * engine/jobs/run-state-migration.js — PR-08 part 3 (spec 3.3 "Migration").
 *
 * The spec names runs.json; the code's file is each Neo store's
 * run-state.json, shared with other jobs' state. So: keep a one-time copy
 * (run-state.json.migrated), import this agent's REM completions as
 * completed ledger rows, and mark the file per agent. The file itself stays
 * for its other readers, and for a REM job that died before its ledger row.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { sweepKey } from "./job-registry.js";
import { describeError, shortHash } from "../../lib/log-redact.js";

export const MIGRATION_MARKER_KEY = "plur1busLedgerMigratedAt";
const MIGRATED_SUFFIX = ".migrated";

// The `.migrated` rollback copy keeps whatever bytes were present the FIRST
// time this ran against `path`, even if that first run saw a corrupt file
// (Review Focus 3) and a later run sees the same file repaired: the
// `existsSync(copy)` guard never overwrites an existing copy. This is by
// design — the copy exists to let an operator roll back to what
// `run-state.json` looked like before PLUR1BUS ever touched it, not to track
// its most recent state, so a later repair (of the corruption, or of
// anything else) intentionally does not refresh it.
function keepCopy(path, raw) {
  const copy = `${path}${MIGRATED_SUFFIX}`;
  if (!existsSync(copy)) writeFileSync(copy, raw);
}

/**
 * @param {{store: {paths?: {runs?: string}, writeRunState: (state: object) => unknown}, agentId: string, appendRow: (row: object) => void, clock: () => number, logger: {warn: (m: string) => void}}} options
 * @returns {{migrated: number, status: "absent"|"already"|"corrupt"|"migrated"}}
 */
export function migrateRunStateCompletions({ store, agentId, appendRow, clock, logger }) {
  const path = store?.paths?.runs;
  if (!path || !existsSync(path)) return { migrated: 0, status: "absent" };
  const raw = readFileSync(path, "utf8");
  let state;
  try {
    state = JSON.parse(raw);
  } catch (error) {
    logger.warn(`plur1bus jobs: run-state(${shortHash(path)}) is not valid JSON; REM completions not migrated (${describeError(error)})`);
    keepCopy(path, raw);
    return { migrated: 0, status: "corrupt" };
  }
  if (!state || typeof state !== "object" || Array.isArray(state)) {
    logger.warn(`plur1bus jobs: run-state(${shortHash(path)}) is not a JSON object; REM completions not migrated`);
    keepCopy(path, raw);
    return { migrated: 0, status: "corrupt" };
  }
  const marks = state[MIGRATION_MARKER_KEY] && typeof state[MIGRATION_MARKER_KEY] === "object" ? state[MIGRATION_MARKER_KEY] : {};
  if (Object.hasOwn(marks, agentId) && marks[agentId]) return { migrated: 0, status: "already" };
  keepCopy(path, raw);
  let migrated = 0;
  for (const [runKey, meta] of Object.entries(state.completed || {})) {
    if (!runKey.startsWith("rem:") || !runKey.includes(`:${agentId}:`)) continue;
    const parsed = Date.parse(meta?.completedAt);
    const at = Number.isFinite(parsed) ? parsed : clock();
    const counts = {};
    for (const field of ["patternsFound", "memoriesProcessed"]) {
      if (Number.isFinite(meta?.[field])) counts[field] = meta[field];
    }
    appendRow({
      runId: `migrated:${runKey}`,
      job: "rem-dream",
      phase: "rem",
      agentId,
      trigger: "cron",
      startedAt: at,
      finishedAt: at,
      durationMs: 0,
      outcome: "completed",
      reason: "migrated",
      attempt: 1,
      cost: { ms: 0 },
      counts,
      keys: [runKey],
      idempotencyKey: runKey,
      migrated: true,
      sweep: sweepKey(at),
      llmSession: false,
    });
    migrated += 1;
  }
  const stamp = new Date(clock()).toISOString();
  if (typeof store.updateRunState === "function") {
    store.updateRunState((current) => {
      const currentMarks = current[MIGRATION_MARKER_KEY] && typeof current[MIGRATION_MARKER_KEY] === "object"
        ? current[MIGRATION_MARKER_KEY] : {};
      return { ...current, [MIGRATION_MARKER_KEY]: { ...currentMarks, [agentId]: stamp } };
    });
  } else {
    store.writeRunState({ ...state, [MIGRATION_MARKER_KEY]: { ...marks, [agentId]: stamp } });
  }
  return { migrated, status: "migrated" };
}
