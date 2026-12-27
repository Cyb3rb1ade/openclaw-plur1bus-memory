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
const DEFAULT_SAFETY_MARGIN_MS = 2_000;

/**
 * Soft-budget minimum processing time as a share of the soft budget.
 * @param {number} softBudgetMs Soft budget in ms.
 * @param {number} ratio Share 0..1; 0 or invalid switches the guarantee off.
 * @returns {number} Minimum processing ms (0 = off).
 */
export function minProcessingFromRatio(softBudgetMs, ratio) {
  if (!Number.isFinite(softBudgetMs) || softBudgetMs <= 0) return 0;
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.round(softBudgetMs * Math.min(1, ratio));
}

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
 *
 * Soft deadline (7.25.3): the clock stays honest (`elapsedMs()` counts from
 * `startedAt`, queue wait included), but the soft budget guarantees a minimum
 * processing time from the moment the recall got its scheduler slot
 * (`markProcessingStart`): deadline = max(startedAt + softBudgetMs,
 * slotAt + minProcessingMs), capped at startedAt + hardTimeoutMs -
 * safetyMarginMs, and never below startedAt + softBudgetMs. With
 * `minProcessingMs` 0 (default) or without a slot mark the deadline is the
 * old startedAt + softBudgetMs. The hard timeout is enforced by the scheduler
 * regardless.
 * @param {{softBudgetMs?: number, hardTimeoutMs?: number, logger?: object|null, startedAt?: number, minProcessingMs?: number, safetyMarginMs?: number, processingStartedAt?: number, softDeadlineAt?: number, onSoftBudgetFallback?: Function}} [options] Timer configuration.
 * `softDeadlineAt` / `processingStartedAt` let a child timer share the outer
 * recall's deadline and slot time; `onSoftBudgetFallback(info)` is called once
 * when a fallback is noted.
 * @returns {object} Recall phase timer API.
 */
export function createRecallPhaseTimer({
  softBudgetMs = DEFAULT_SOFT_BUDGET_MS,
  hardTimeoutMs = DEFAULT_HARD_TIMEOUT_MS,
  logger = null,
  startedAt = undefined,
  minProcessingMs = 0,
  safetyMarginMs = DEFAULT_SAFETY_MARGIN_MS,
  processingStartedAt = undefined,
  softDeadlineAt = undefined,
  onSoftBudgetFallback = null,
} = {}) {
  const soft = Number.isFinite(softBudgetMs) && softBudgetMs > 0 ? softBudgetMs : DEFAULT_SOFT_BUDGET_MS;
  const hard = Number.isFinite(hardTimeoutMs) && hardTimeoutMs > 0 ? hardTimeoutMs : DEFAULT_HARD_TIMEOUT_MS;

  let firstStart = Number.isFinite(startedAt) && startedAt > 0 ? startedAt : 0;
  let slotAt = Number.isFinite(processingStartedAt) && processingStartedAt > 0 ? processingStartedAt : 0;
  const minProcessing = Number.isFinite(minProcessingMs) && minProcessingMs > 0 ? minProcessingMs : 0;
  const margin = Number.isFinite(safetyMarginMs) && safetyMarginMs >= 0
    ? Math.min(safetyMarginMs, Math.floor(hard / 4))
    : Math.min(DEFAULT_SAFETY_MARGIN_MS, Math.floor(hard / 4));
  const explicitDeadline = Number.isFinite(softDeadlineAt) && softDeadlineAt > 0 ? softDeadlineAt : 0;
  let fallbackNote = null;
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

    /**
     * Time a further step may take so that the recall still returns before the
     * hard timeout. The safety margin is left for the work after that step.
     * @returns {number} Milliseconds, 0 or less when no time is left.
     */
    remainingMs() {
      return hard - margin - this.elapsedMs();
    },

    /**
     * Mark the moment the recall got its scheduler slot (end of queue wait).
     * @param {number} [at] Timestamp, default now.
     */
    markProcessingStart(at = Date.now()) {
      if (slotAt === 0 && Number.isFinite(at) && at > 0) slotAt = at;
    },

    /**
     * Absolute soft deadline (epoch ms), or 0 before the clock started.
     * @returns {number}
     */
    softDeadlineAt() {
      if (explicitDeadline > 0) return explicitDeadline;
      if (firstStart === 0) return 0;
      const base = firstStart + soft;
      if (minProcessing <= 0 || slotAt === 0) return base;
      const capped = Math.min(slotAt + minProcessing, firstStart + hard - margin);
      return Math.max(base, capped);
    },

    isSoftBudgetExceeded() {
      if (firstStart === 0) return false;
      if (explicitDeadline === 0 && minProcessing <= 0) return this.elapsedMs() > soft;
      return Date.now() > this.softDeadlineAt();
    },

    /**
     * Record that the soft budget forced the similarity-only fallback, once
     * per recall. Reason "queue": the queue wait had eaten into the soft
     * budget and the minimum processing guarantee extended the deadline, so
     * the fallback came after that grace; "processing": the recall's own work
     * ran past the plain soft budget.
     * @returns {{reason: string, queueWaitMs: number, processingMs: number, deadlineMs: number}}
     */
    noteSoftBudgetFallback() {
      if (fallbackNote) return fallbackNote;
      const now = Date.now();
      const deadline = this.softDeadlineAt();
      const base = firstStart + soft;
      fallbackNote = {
        reason: slotAt > 0 && deadline > base ? "queue" : "processing",
        queueWaitMs: slotAt > 0 && firstStart > 0 ? Math.max(0, slotAt - firstStart) : 0,
        processingMs: slotAt > 0 ? Math.max(0, now - slotAt) : 0,
        deadlineMs: firstStart > 0 ? Math.max(0, deadline - firstStart) : 0,
      };
      if (typeof onSoftBudgetFallback === "function") {
        try { onSoftBudgetFallback(fallbackNote); } catch (error) {
          trySafeWarn(logger, "recall-phase-timer.onSoftBudgetFallback", error, {});
        }
      }
      return fallbackNote;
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
        // Only present when the minimum-processing guarantee is configured.
        ...(minProcessing > 0 || explicitDeadline > 0 ? {
          softDeadlineAt: this.softDeadlineAt(),
          processingStartedAt: slotAt,
          minProcessingMs: minProcessing,
          queueWaitMs: slotAt > 0 && firstStart > 0 ? Math.max(0, slotAt - firstStart) : 0,
        } : {}),
        ...(fallbackNote && (minProcessing > 0 || explicitDeadline > 0) ? { softBudgetFallback: { ...fallbackNote } } : {}),
      };
    },
  };
}
