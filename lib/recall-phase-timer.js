/**
 * lib/recall-phase-timer.js — lightweight per-recall phase timer.
 *
 * Tracks elapsed wall-clock time per recall invocation and per phase.
 * No memory text, query text, prompts, or vectors are retained.
 */

import { trySafeWarn } from "./safe-logging.js";

const DEFAULT_SOFT_BUDGET_MS = 35_000;
const DEFAULT_HARD_TIMEOUT_MS = 45_000;
const MAX_COMPLETED_PHASES = 32;

function sanitizeError() {
  // Phase summaries can flow into traces and diagnostics. Arbitrary error
  // messages may contain the query, memory text, or credentials, so retain
  // only a fixed classification here.
  return "phase failed";
}

/**
 * Create a bounded recall phase tracker that retains no error payload text.
 * `startedAt` (a `Date.now()` timestamp) anchors the clock at the caller's
 * own start, so `elapsedMs()` and the soft budget count from it even before
 * the first `start()`; without it the clock starts at the first `start()`.
 * @param {{softBudgetMs?: number, hardTimeoutMs?: number, logger?: object|null, startedAt?: number}} [options] Timer configuration.
 * @returns {object} Recall phase timer API.
 */
export function createRecallPhaseTimer({
  softBudgetMs = DEFAULT_SOFT_BUDGET_MS,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  logger = null,
  startedAt = undefined,
} = {}) {
  const soft = Number.isFinite(softBudgetMs) && softBudgetMs > 0 ? softBudgetMs : DEFAULT_SOFT_BUDGET_MS;
  const hard = Number.isFinite(hardTimeoutMs) && hardTimeoutMs > 0 ? hardTimeoutMs : DEFAULT_HARD_TIMEOUT_MS;

  let firstStart = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : 0;
  let activePhaseValue = null;
  let phaseStart = 0;
  const completed = [];
  const errors = [];
  const annotations = {};

  function pushCompleted(entry) {
    completed.push(entry);
    if (completed.length > MAX_COMPLETED_PHASES) {
      completed.shift();
    }
  }

  return {
    start(phase) {
      if (typeof phase !== "string" || phase.length === 0) return;
      if (firstStart === 0) firstStart = Date.now();
      // If a phase was already open, close it with the time spent so far.
      // This prevents leaking an active phase when callers nest incorrectly.
      if (activePhaseValue !== null && activePhaseValue !== phase) {
        pushCompleted({ phase: activePhaseValue, ms: Math.max(0, Date.now() - phaseStart) });
      }
      activePhaseValue = phase;
      phaseStart = Date.now();
    },

    end(phase) {
      if (typeof phase !== "string" || phase.length === 0) return;
      if (activePhaseValue === null || activePhaseValue !== phase) return;
      const ms = Math.max(0, Date.now() - phaseStart);
      pushCompleted({ phase, ms });
      activePhaseValue = null;
      phaseStart = 0;
    },

    fail(phase, error) {
      if (typeof phase !== "string" || phase.length === 0) return;
      const record = {
        phase,
        at: new Date().toISOString(),
        error: sanitizeError(error),
      };
      errors.push(record);
      if (errors.length > MAX_COMPLETED_PHASES) errors.shift();
      if (activePhaseValue === phase) {
        activePhaseValue = null;
        phaseStart = 0;
      }
      const warning = trySafeWarn(
        logger,
        "recall-phase-timer",
        new Error(record.error),
        { phase },
      );
      return warning;
    },

    elapsedMs() {
      if (firstStart === 0) return 0;
      return Math.max(0, Date.now() - firstStart);
    },

    isSoftBudgetExceeded() {
      return this.elapsedMs() > soft;
    },

    activePhase() {
      return activePhaseValue;
    },

    /**
     * Record an already-measured phase duration directly, without a
     * start/end pair. Additive observability hook (Task 19 fix round): lets
     * a caller that ran its own nested timer (e.g. one child timer per
     * namespace in `runMergedNamespaceRecall`, kept separate from this timer
     * specifically to avoid interleaving corruption under concurrent
     * `Promise.allSettled` namespace reads) fold its finished phases back
     * into this timer's `completed` list once that nested work is done. Does
     * not touch `firstStart`/`activePhaseValue`/`elapsedMs()`.
     * @param {string} phase
     * @param {number} ms
     */
    record(phase, ms) {
      if (typeof phase !== "string" || phase.length === 0) return;
      pushCompleted({ phase, ms: Math.max(0, Number(ms) || 0) });
    },

    /**
     * Attach a small, content-free diagnostic object (counts, sizes) to this
     * recall. Shown in `summary().annotations` only once one exists.
     * @param {string} key
     * @param {object} value
     */
    annotate(key, value) {
      if (typeof key !== "string" || key.length === 0 || !value || typeof value !== "object") return;
      annotations[key] = { ...value };
    },

    summary() {
      return {
        elapsedMs: this.elapsedMs(),
        softBudgetMs: soft,
        hardTimeoutMs: hard,
        activePhase: activePhaseValue,
        completed: completed.slice(),
        errors: errors.slice(),
        exceededBudget: this.isSoftBudgetExceeded(),
        ...(Object.keys(annotations).length > 0 ? { annotations: { ...annotations } } : {}),
      };
    },
  };
}
