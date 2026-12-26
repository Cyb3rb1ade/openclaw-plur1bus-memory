import { performance } from "node:perf_hooks";
import { setImmediate as nextTick } from "node:timers/promises";

import { embeddingTextForStoredMode, isContextualEmbeddingMode, reembeddedModeForRow } from "../embedding-text.js";
import { classifyProviderOutage } from "../provider-error.js";
import { redactError, safeDebug, safeWarn } from "../safe-logging.js";
import {
  confirmationRefused,
  verifyMigrationConfirmation,
  verifyMigrationConfirmationBinding,
} from "./confirmation.js";
import { migrationBatchBytes, stableNonVectorRowHash } from "./lance-backend.js";

/**
 * 7.27.0 re-embedding copy driver.
 *
 * Runs a migration as a resumable background job on top of the coordinator:
 * primary-key cursor, provider-typed batch size, throttling with event-loop
 * yields, pause/resume, persisted progress and ETA, delta passes instead of an
 * abort on source drift, a short freeze through the maintenance gate for the
 * last delta, streaming validation, and an end state for every failure.
 *
 * Nothing starts on its own: a caller has to invoke start() with the
 * migration's confirmation token.
 */

const LOCAL_PROVIDERS = new Set(["local-transformers", "local", "ollama", "llama-cpp", "llamacpp", "lmstudio"]);
const COPY_SCHEMA_VERSION = 1;
const GATE_REASON = "reembedding_copy";

const DEFAULTS = Object.freeze({
  localBatchSize: 8,
  remoteBatchSize: 64,
  localDutyCycle: 0.5,
  remoteDutyCycle: 1,
  minDelayMs: 0,
  freezeDeltaRows: 200,
  freezeMaxDeltaRows: 1_000,
  maxPasses: 30,
  maxFreezeAttempts: 3,
  // Hard cap for the whole time the gate is held (delta pass, validation, probes); the delta pass is released and retried on expiry, validation and probes fail with validation_timeout.
  freezeMaxMs: 5 * 60 * 1000,
  batchRetries: 2,
  retryDelayMs: 1_000,
  // A provider outage (an instance restarting, no candidate yet) is waited out up to this long per batch; it never counts as a failed batch.
  outageWaitMs: 10 * 60 * 1000,
  outageMaxDelayMs: 30_000,
  maxCalls: 1_000_000,
  maxBytes: Number.MAX_SAFE_INTEGER,
  deadlineMs: 24 * 60 * 60 * 1000,
  validationPageSize: 500,
  deleteBatchSize: 500,
});

class FreezeTimeoutError extends Error {
  constructor() {
    super("reembedding freeze time limit reached");
    this.name = "FreezeTimeoutError";
  }
}

class InterruptError extends Error {
  constructor(reason) {
    super(`reembedding copy interrupted: ${reason}`);
    this.name = "InterruptError";
    this.reason = reason;
  }
}

/** Codes of accessFailure(): the disk or the store refused a call, which says nothing about the copy. */
const ACCESS_FAILURES = new Set(["source_read_failed", "target_access_failed", "state_access_failed"]);

/** Closed instance codes that mean "not reachable right now", not "this batch is wrong". */
const OUTAGE_REASONS = new Set(["no-candidate", "busy", "transport", "timeout", "dns", "queue-full", "unavailable", "no-runtime"]);

/** The copy cannot finish now (the source never held still, the provider is out, the time of one run is over): stop with the progress kept, start() continues it. */
class CopyStoppedError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "CopyStoppedError";
    this.code = code;
  }
}

/**
 * Whether a failed provider call says nothing about the rows: the provider is out for now, or its account has no quota left.
 * @returns {{kind: "outage"|"quota", retryAfterMs: number}|null} null: this call would fail the same way again
 */
function providerOutage(error) {
  if (error?.code !== "EMBEDDER_UNAVAILABLE") return classifyProviderOutage(error);
  if (error.reason === "http-402") return { kind: "quota", retryAfterMs: 0 };
  return OUTAGE_REASONS.has(error.reason) || /^http-(408|429|5\d\d)$/.test(String(error.reason)) ? { kind: "outage", retryAfterMs: 0 } : null;
}

function providerStopped(outage, cause) {
  const detail = redactError(cause).message;
  const stopped = outage.kind === "quota"
    ? new CopyStoppedError("provider_quota_exhausted", `the embedding provider reports an exhausted quota or balance; top it up and continue the migration, copied rows are kept: ${detail}`)
    : new CopyStoppedError("provider_unavailable", `the embedding provider is not available; continue the migration later, copied rows are kept: ${detail}`);
  stopped.retryAfterMs = outage.retryAfterMs;
  stopped.cause = cause;
  return stopped;
}

class DriverError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "DriverError";
    this.code = code;
  }
}

function normalizeLimits(input = {}) {
  const limits = { ...DEFAULTS, ...input };
  for (const name of Object.keys(DEFAULTS)) {
    const value = limits[name];
    if (name.endsWith("DutyCycle")) {
      if (!(value > 0 && value <= 1)) throw new Error(`invalid reembedding driver limit: ${name}`);
    } else if (name === "minDelayMs" || name === "retryDelayMs") {
      if (!Number.isSafeInteger(value) || value < 0) throw new Error(`invalid reembedding driver limit: ${name}`);
    } else if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`invalid reembedding driver limit: ${name}`);
    }
  }
  if (limits.localBatchSize > 1_000 || limits.remoteBatchSize > 1_000) throw new Error("invalid reembedding driver limit: batchSize");
  return Object.freeze(limits);
}

function isLocalProvider(record) {
  return LOCAL_PROVIDERS.has(String(record.target?.fingerprint?.provider || ""));
}

function lowerBound(sortedIds, lastId) {
  if (!lastId) return 0;
  let low = 0;
  let high = sortedIds.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (sortedIds[mid] <= lastId) low = mid + 1; else high = mid;
  }
  return low;
}

function emptyChanges() {
  return { copied: 0, replaced: 0, deleted: 0, skipped: 0 };
}

function changeCount(changes) {
  return changes.copied + changes.replaced + changes.deleted;
}

function sameEmbeddingInput(source, target, space = "text") {
  // 7.27.0: a media vector comes from the blob copy, not from the text next to it.
  if (space === "media") return source.blobSha256 === target.blobSha256 && source.modality === target.modality;
  // Compared as the provider gets it: a label that only names the default (a column added since the copy) or was downgraded changes nothing.
  const inputOf = (row) => embeddingTextForStoredMode(row.text, row.embeddingTextMode, { contextHeader: row.embeddingContextHeader }).text;
  return source.text === target.text && inputOf(source) === inputOf(target);
}

function vectorOk(row, dimensions) {
  const vector = row?.vector;
  return Array.isArray(vector) && vector.length === dimensions && vector.every((value) => Number.isFinite(value));
}

function defaultSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); resolve(); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Create the copy driver.
 * @param {object} deps coordinator (with driverKit), stateStore, backend, maintenanceGate and runValidationProbes are required; now, monotonicNow, sleep, limits, logger are optional.
 * @returns {object} start, pause, catchUp, status, verifySourceUnchanged, catchUpForSwitch, whenIdle, stop.
 */
export function createCopyDriver({
  coordinator,
  stateStore,
  backend,
  maintenanceGate,
  runValidationProbes,
  egressGate = null,
  now = Date.now,
  monotonicNow = () => performance.now(),
  sleep = defaultSleep,
  limits: rawLimits,
  logger = null,
} = {}) {
  const kit = coordinator?.driverKit;
  if (!kit) throw new Error("reembedding coordinator with driverKit is required");
  if (!stateStore || typeof stateStore.transition !== "function") throw new Error("reembedding state store is required");
  if (!backend || typeof backend.listSourceIds !== "function") throw new Error("reembedding backend with delta support is required");
  if (!maintenanceGate || typeof maintenanceGate.enter !== "function" || typeof maintenanceGate.exit !== "function") {
    throw new Error("PLUR1BUS maintenance gate is required");
  }
  if (typeof runValidationProbes !== "function") throw new Error("reembedding validation probe capability is required");
  const limits = normalizeLimits(rawLimits);

  let job = null;
  let activeId = null;
  let controller = null;
  let pauseRequested = false;

  // Switch catch-ups run without a job; each has its own controller so a gateway stop reaches it.
  const catchUpControllers = new Set();
  kit.onShutdown(() => {
    controller?.abort(new Error("shutdown"));
    for (const own of catchUpControllers) own.abort(new Error("shutdown"));
  });

  const interruptIfNeeded = (ctx) => {
    // An ephemeral (switch catch-up) context has no job: a stale pause flag or aborted controller of an earlier job
    // must not stop it; only its own shutdown signal, the freeze cap and the deadline do.
    if (ctx.ephemeral) {
      if (ctx.signal?.aborted) throw new InterruptError("stopped");
    } else {
      if (pauseRequested) throw new InterruptError("paused");
      if (controller?.signal.aborted) throw new InterruptError("stopped");
    }
    if (ctx.freezeUntilMono && monotonicNow() >= ctx.freezeUntilMono) throw new FreezeTimeoutError();
    if (monotonicNow() - ctx.startedMono > limits.deadlineMs) throw new CopyStoppedError("deadline_exceeded", "the time limit of one run is over");
  };

  /**
   * Bound a read-only step that runs behind the gate (validation, probes) by the freeze deadline.
   * The step cannot be cancelled; once the cap is hit the gate is released and a late result or error is only logged.
   */
  const withinFreezeCap = async (ctx, label, work) => {
    const remaining = ctx.freezeUntilMono ? ctx.freezeUntilMono - monotonicNow() : Infinity;
    const timeoutError = () => new DriverError("validation_timeout", `${label} exceeded the freeze limit of ${limits.freezeMaxMs} ms`);
    if (remaining <= 0) throw timeoutError();
    const task = Promise.resolve().then(work);
    if (!Number.isFinite(remaining)) return task;
    let timer = null;
    const cap = new Promise((_, reject) => {
      timer = setTimeout(() => reject(timeoutError()), remaining);
      timer.unref?.();
    });
    try {
      return await Promise.race([task, cap]);
    } finally {
      clearTimeout(timer);
      task.catch((error) => safeDebug(logger, `reembedding ${label} ended after the freeze cap`, error));
    }
  };

  const persist = async (ctx, copyPatch) => {
    ctx.copy = { ...ctx.copy, ...copyPatch, updatedAt: now() };
    // The switch catch-up keeps its progress in memory; the record only changes once it succeeded.
    if (ctx.ephemeral) return ctx.record;
    ctx.record = await stateStore.update(ctx.id, {
      expectedRevision: ctx.record.revision,
      expectedState: "running",
      patch: {
        receipts: { ...(ctx.record.receipts || {}), copy: ctx.copy },
        // Legacy-shaped cursor so status readers keep working; the driver's own
        // cursor (tableIndex, lastId) lives in receipts.copy.
        cursor: {
          tableIndex: ctx.copy.tableIndex,
          offset: 0,
          completedRows: ctx.copy.rowsWritten,
          providerCalls: ctx.copy.providerCalls,
          bytes: ctx.copy.bytes,
        },
      },
    });
    return ctx.record;
  };

  const initialCopy = () => ({
    schemaVersion: COPY_SCHEMA_VERSION,
    phase: "copy",
    pass: 0,
    passActive: false,
    tableIndex: 0,
    lastId: "",
    passRowsDone: 0,
    passRowsTotal: 0,
    changes: emptyChanges(),
    history: [],
    paused: false,
    interrupted: false,
    rowsPerSec: 0,
    etaMs: null,
    rowsWritten: 0,
    providerCalls: 0,
    bytes: 0,
    freezeAttempts: 0,
    freezeMs: null,
    startedAt: now(),
    updatedAt: now(),
  });

  const signalOf = (ctx) => (ctx.ephemeral ? ctx.signal : controller?.signal);

  /** A retry pause behind the switch gate never runs past the freeze cap. */
  const retrySleepMs = (ctx, delay) => (ctx.freezeUntilMono
    ? Math.max(0, Math.min(delay, ctx.freezeUntilMono - monotonicNow()))
    : delay);

  const deltaRead = async (ctx, label, work) => {
    if (!ctx.freezeUntilMono) return work();
    try {
      return await withinFreezeCap(ctx, label, work);
    } catch (error) {
      if (error instanceof DriverError && error.code === "validation_timeout") throw new FreezeTimeoutError();
      throw error;
    }
  };

  const embedWithinFreezeCap = (ctx, rows) => deltaRead(ctx, "embedding", () => kit.embedRows(ctx.record, rows));

  const embedWithRetry = async (ctx, rows) => {
    // An outage has its own count and its own clock, which includes the calls that fail slowly.
    let outages = 0;
    let outageSince = null;
    let attempt = 0;
    for (;;) {
      interruptIfNeeded(ctx);
      const calledAt = monotonicNow();
      try {
        // Behind the switch gate a hanging provider call must not hold writers past the freeze cap.
        return ctx.freezeUntilMono ? await embedWithinFreezeCap(ctx, rows) : await kit.embedRows(ctx.record, rows);
      } catch (error) {
        if (error instanceof FreezeTimeoutError) throw error;
        const outage = providerOutage(error);
        if (outage?.kind === "quota") throw providerStopped(outage, error);
        // Behind the gate an outage only gets the regular retries: the wait happens after the gate is released.
        if (outage && !ctx.freezeUntilMono) {
          const left = limits.outageWaitMs - (monotonicNow() - (outageSince ??= calledAt));
          if (left <= 0) throw providerStopped(outage, error);
          const backoff = Math.min(limits.outageMaxDelayMs, Math.max(limits.retryDelayMs, 1) * 2 ** Math.min(outages, 10));
          outages += 1;
          safeWarn(logger, "reembedding waiting for the embedding provider", error);
          await sleep(Math.min(left, Math.max(backoff, outage.retryAfterMs)), signalOf(ctx));
          continue;
        }
        if (attempt >= limits.batchRetries) {
          if (outage) throw providerStopped(outage, error);
          // An unreadable copy of a medium stops the run like an unreadable source table.
          if (ACCESS_FAILURES.has(error?.code)) throw error;
          const failure = new DriverError("provider_error", `embedding failed after ${attempt + 1} attempts: ${redactError(error).message}`);
          failure.cause = error;
          throw failure;
        }
        safeWarn(logger, "reembedding batch retry", error);
        await sleep(retrySleepMs(ctx, limits.retryDelayMs * 2 ** attempt), signalOf(ctx));
        attempt += 1;
      }
    }
  };

  const verifyReadBack = async (ctx, tableId, written) => {
    const back = await deltaRead(ctx, "readback", () => backend.readBackTargetRows(ctx.record.target.generation, tableId, written.map((row) => row.id)));
    const byId = new Map(back.map((row) => [row.id, row]));
    for (const row of written) {
      const target = byId.get(row.id);
      if (!target) throw new DriverError("readback_failed", `target readback missing row: ${row.id}`);
      if (stableNonVectorRowHash(target) !== stableNonVectorRowHash(row)) {
        throw new DriverError("readback_failed", `target readback metadata mismatch: ${row.id}`);
      }
      if (!vectorOk(target, ctx.record.target.fingerprint.dimensions)) {
        throw new DriverError("readback_failed", `target readback vector mismatch: ${row.id}`);
      }
    }
  };

  // Vectors of the last block until the target holds it, at most one block: a repeated write takes them instead of paying again.
  let unwritten = null;
  const withVectorOf = (row, from, space) => ({
    ...row,
    vector: from.vector,
    ...(space === "media" ? { fingerprintId: from.fingerprintId } : {}),
    ...(isContextualEmbeddingMode(row.embeddingTextMode) ? { embeddingTextMode: reembeddedModeForRow(row) } : {}),
  });

  /** Reconcile one chunk of source ids with the target generation. */
  const processChunk = async (ctx, tableId, chunk, targetSet) => {
    const generation = ctx.record.target.generation;
    const sourceRows = await deltaRead(ctx, "source rows", () => backend.readSourceRowsByIds(tableId, chunk, { withVector: false }));
    const inTarget = chunk.filter((id) => targetSet.has(id));
    const targetRows = inTarget.length ? await deltaRead(ctx, "target rows", () => backend.readBackTargetRows(generation, tableId, inTarget)) : [];
    const targetById = new Map(targetRows.map((row) => [row.id, row]));
    const stats = emptyChanges();
    const embedRowsList = [];
    const embedKind = new Map();
    const reuse = [];
    const embedded = [];
    const space = ctx.record.space;
    const enqueue = (row, kind) => {
      const paid = unwritten?.id === ctx.id && unwritten.tableId === tableId ? unwritten.rows.get(row.id) : null;
      if (paid && sameEmbeddingInput(row, paid, space)) embedded.push(withVectorOf(row, paid, space));
      else embedRowsList.push(row);
      embedKind.set(row.id, kind);
    };
    for (const row of sourceRows) {
      const target = targetById.get(row.id);
      if (!target) {
        enqueue(row, "add");
      } else if (stableNonVectorRowHash(row) === stableNonVectorRowHash(target) && vectorOk(target, ctx.record.target.fingerprint.dimensions)) {
        stats.skipped += 1;
      } else if (sameEmbeddingInput(row, target, ctx.record.space) && vectorOk(target, ctx.record.target.fingerprint.dimensions)) {
        reuse.push(withVectorOf(row, target, space));
      } else {
        enqueue(row, "replace");
      }
    }
    let providerCalls = 0;
    let batchBytes = 0;
    const adds = [];
    const replaces = [...reuse];
    if (embedRowsList.length) {
      if (ctx.copy.providerCalls + 1 > limits.maxCalls) throw new DriverError("budget_exceeded", "reembedding provider call budget exceeded");
      batchBytes = migrationBatchBytes(embedRowsList);
      if (ctx.copy.bytes + batchBytes > limits.maxBytes) throw new DriverError("budget_exceeded", "reembedding byte budget exceeded");
      embedded.push(...await embedWithRetry(ctx, embedRowsList));
      providerCalls = 1;
      unwritten = { id: ctx.id, tableId, rows: new Map(embedded.map((row) => [row.id, row])) };
    }
    for (const row of embedded) (embedKind.get(row.id) === "add" ? adds : replaces).push(row);
    if (adds.length) await backend.writeTargetBatch(generation, tableId, adds);
    if (replaces.length) await backend.replaceTargetRows(generation, tableId, replaces);
    const written = [...adds, ...replaces];
    if (written.length) await verifyReadBack(ctx, tableId, written);
    unwritten = null;
    stats.copied = adds.length;
    stats.replaced = replaces.length;
    return { stats, providerCalls, batchBytes };
  };

  const assertTablesStable = (ctx, inventory) => {
    const expected = ctx.record.source.tables.map((table) => table.tableId).sort();
    const actual = inventory.tables.map((table) => table.tableId).sort();
    if (expected.length !== actual.length || expected.some((id, index) => id !== actual[index])) {
      throw new DriverError("source_table_set_changed", "the set of source tables changed during the migration");
    }
  };

  /** One pass over every table: copy missing rows, refresh changed rows, drop deleted rows. */
  const runPass = async (ctx, { frozen = false } = {}) => {
    const inventory = await deltaRead(ctx, "source inventory", () => kit.assertSourceIdentity(ctx.record));
    assertTablesStable(ctx, inventory);
    const versionsAtStart = new Map(inventory.tables.map((table) => [table.tableId, String(table.version)]));
    const rowsTotal = inventory.tables.reduce((sum, table) => sum + table.rowCount, 0);
    if (!ctx.copy.passActive) {
      await persist(ctx, {
        pass: ctx.copy.pass + 1,
        passActive: true,
        phase: frozen ? "freeze" : (ctx.copy.pass === 0 ? "copy" : "delta"),
        tableIndex: 0,
        lastId: "",
        passRowsDone: 0,
        passRowsTotal: rowsTotal,
        changes: emptyChanges(),
        passStartedAt: now(),
      });
    }
    const generation = ctx.record.target.generation;
    const batchSize = limits[isLocalProvider(ctx.record) ? "localBatchSize" : "remoteBatchSize"];
    const duty = limits[isLocalProvider(ctx.record) ? "localDutyCycle" : "remoteDutyCycle"];
    const tables = ctx.record.source.tables;

    for (let tableIndex = ctx.copy.tableIndex; tableIndex < tables.length; tableIndex += 1) {
      const tableId = tables[tableIndex].tableId;
      const { ids: sourceIds } = await deltaRead(ctx, "source ids", () => backend.listSourceIds(tableId));
      const targetIds = await deltaRead(ctx, "target ids", () => backend.listTargetIds(generation, tableId));
      const targetSet = new Set(targetIds);
      const pending = sourceIds.slice(lowerBound(sourceIds, tableIndex === ctx.copy.tableIndex ? ctx.copy.lastId : ""));
      for (let start = 0; start < pending.length; start += batchSize) {
        interruptIfNeeded(ctx);
        const chunk = pending.slice(start, start + batchSize);
        const startedAt = monotonicNow();
        const { stats, providerCalls, batchBytes } = await processChunk(ctx, tableId, chunk, targetSet);
        // Yield before and after throttling so status polling and the operator
        // socket stay responsive while a local model keeps the CPU busy.
        await nextTick();
        const workMs = Math.max(monotonicNow() - startedAt, 1);
        // Behind the gate writers are blocked anyway: no duty-cycle pause while the freeze clock runs.
        const delayMs = frozen ? 0 : Math.max(limits.minDelayMs, duty < 1 ? Math.round(workMs * (1 - duty) / duty) : 0);
        if (delayMs > 0) await sleep(delayMs, controller?.signal);
        const totalMs = Math.max(monotonicNow() - startedAt, 1);
        const instantRate = (chunk.length * 1000) / totalMs;
        const rowsPerSec = ctx.copy.rowsPerSec > 0 ? ctx.copy.rowsPerSec * 0.7 + instantRate * 0.3 : instantRate;
        const passRowsDone = ctx.copy.passRowsDone + chunk.length;
        const remaining = Math.max(ctx.copy.passRowsTotal - passRowsDone, 0);
        const changes = {
          copied: ctx.copy.changes.copied + stats.copied,
          replaced: ctx.copy.changes.replaced + stats.replaced,
          deleted: ctx.copy.changes.deleted,
          skipped: ctx.copy.changes.skipped + stats.skipped,
        };
        await persist(ctx, {
          tableIndex,
          lastId: chunk[chunk.length - 1],
          passRowsDone,
          changes,
          rowsPerSec,
          etaMs: rowsPerSec > 0 ? Math.round((remaining / rowsPerSec) * 1000) : null,
          rowsWritten: ctx.copy.rowsWritten + stats.copied + stats.replaced,
          providerCalls: ctx.copy.providerCalls + providerCalls,
          bytes: ctx.copy.bytes + batchBytes,
          paused: false,
          interrupted: false,
        });
      }
      // Rows deleted in the source disappear from the derived target generation.
      const sourceSet = new Set(sourceIds);
      const stale = (await deltaRead(ctx, "target ids", () => backend.listTargetIds(generation, tableId))).filter((id) => !sourceSet.has(id));
      for (let start = 0; start < stale.length; start += limits.deleteBatchSize) {
        interruptIfNeeded(ctx);
        const part = stale.slice(start, start + limits.deleteBatchSize);
        await backend.deleteTargetRows(generation, tableId, part);
        await persist(ctx, { changes: { ...ctx.copy.changes, deleted: ctx.copy.changes.deleted + part.length } });
      }
      await persist(ctx, { tableIndex: tableIndex + 1, lastId: "" });
    }
    const changes = ctx.copy.changes;
    const history = [...ctx.copy.history, {
      pass: ctx.copy.pass,
      frozen,
      changes: changeCount(changes),
      skipped: changes.skipped,
      at: now(),
    }].slice(-20);
    await persist(ctx, { passActive: false, tableIndex: 0, lastId: "", history, etaMs: 0 });
    return { changes: changeCount(changes), detail: changes, versionsAtStart };
  };

  /** Freeze writes, apply the last delta, validate, and hand the migration to the switch step. */
  const freezeAndFinish = async (ctx) => {
    if (ctx.copy.freezeAttempts >= limits.maxFreezeAttempts) {
      const refused = ctx.freezeRefusal;
      if (refused) throw new CopyStoppedError(refused.code, refused.message);
      throw new CopyStoppedError("source_not_quiescent", "the source kept changing during the freeze");
    }
    await persist(ctx, { phase: "freeze", freezeAttempts: ctx.copy.freezeAttempts + 1 });
    const frozenAt = monotonicNow();
    try {
      await maintenanceGate.enter({ reason: GATE_REASON, migrationId: ctx.id, timeoutMs: limits.freezeMaxMs });
      ctx.freezeRefusal = null;
    } catch (error) {
      // Native writes still running, or another switch holding the gate: both pass. Counts as one freeze attempt.
      ctx.freezeRefusal = {
        code: error?.code === "reembedding_writes_pending" ? error.code : "maintenance_gate_unavailable",
        message: `maintenance gate unavailable: ${redactError(error).message}`,
      };
      safeWarn(logger, "reembedding freeze refused by the maintenance gate", error);
      return false;
    }
    let done = false;
    let primary = null;
    ctx.freezeUntilMono = frozenAt + limits.freezeMaxMs;
    // A native write to the quarantined target cannot be cancelled. Release
    // source writers on time but serialize the retry behind its settlement.
    let releasing;
    const release = () => releasing ??= Promise.resolve().then(() =>
      maintenanceGate.exit({ reason: GATE_REASON, migrationId: ctx.id }));
    const watchdog = setTimeout(() => {
      ctx.freezeUntilMono = -1;
      release().catch(error => safeWarn(logger, "reembedding freeze gate exit failed", error));
    }, Math.max(0, ctx.freezeUntilMono - monotonicNow()));
    watchdog.unref?.();
    try {
      let last;
      try {
        last = await runPass(ctx, { frozen: true });
      } catch (error) {
        // Writers must not stay blocked for long: release the gate and let the loop catch up unfrozen.
        if (error instanceof FreezeTimeoutError) {
          safeWarn(logger, "reembedding freeze released", error);
          return false;
        }
        throw error;
      }
      if (last.changes > limits.freezeMaxDeltaRows) return false;
      const inventory = await withinFreezeCap(ctx, "final inventory", () => backend.inventoryActiveGeneration());
      const finalTables = inventory[0].tables;
      for (const table of finalTables) {
        if (last.versionsAtStart.get(table.tableId) !== String(table.version)) return false;
      }
      const generation = ctx.record.target.generation;
      for (const table of finalTables) {
        await backend.updateGenerationSource(generation, table.tableId, { version: table.version, rowCount: table.rowCount });
      }
      const source = {
        ...ctx.record.source,
        tables: ctx.record.source.tables.map((table) => {
          const current = finalTables.find((item) => item.tableId === table.tableId);
          return { ...table, version: String(current.version), rowCount: current.rowCount, estimatedBytes: current.estimatedBytes };
        }),
      };
      ctx.copy = { ...ctx.copy, phase: "validate", updatedAt: now() };
      ctx.record = await stateStore.transition(ctx.id, "running", "validating", {
        expectedRevision: ctx.record.revision,
        patch: { source, receipts: { ...(ctx.record.receipts || {}), copy: ctx.copy } },
      });
      let validation;
      let probes;
      try {
        validation = await withinFreezeCap(ctx, "validation", () => backend.validateGenerationStreaming(generation, { pageSize: limits.validationPageSize }));
        probes = await withinFreezeCap(ctx, "validation probes", async () => runValidationProbes({ record: ctx.record, backend, provider: await kit.targetProvider(ctx.record) }));
      } catch (error) {
        if (error instanceof DriverError && error.code === "validation_timeout") throw error;
        const outage = providerOutage(error);
        if (outage || ACCESS_FAILURES.has(error?.code)) {
          // The copy is complete; only the check is missing. Back to running, so the next freeze or the next start repeats it.
          ctx.copy = { ...ctx.copy, phase: "delta", updatedAt: now() };
          ctx.record = await stateStore.transition(ctx.id, "validating", "running", {
            expectedRevision: ctx.record.revision,
            patch: { receipts: { ...(ctx.record.receipts || {}), copy: ctx.copy } },
          });
          throw outage ? providerStopped(outage, error) : error;
        }
        throw new DriverError("validation_failed", `validation failed: ${redactError(error).message}`);
      }
      if (monotonicNow() >= ctx.freezeUntilMono) throw new DriverError("validation_timeout", "reembedding validation exceeded the freeze limit");
      if (!probes || probes.semanticRecall !== true) throw new DriverError("validation_failed", "reembedding semantic recall validation failed");
      const freezeMs = Math.round(monotonicNow() - frozenAt);
      ctx.copy = { ...ctx.copy, phase: "ready", freezeMs, updatedAt: now() };
      ctx.record = await stateStore.transition(ctx.id, "validating", "ready_to_switch", {
        expectedRevision: ctx.record.revision,
        patch: {
          receipts: {
            ...(ctx.record.receipts || {}),
            copy: ctx.copy,
            validation: { ...validation, ...probes, freezeMs, finalDeltaRows: last.changes },
          },
        },
      });
      done = true;
      return true;
    } catch (error) {
      if (error instanceof CopyStoppedError && error.code === "provider_unavailable") {
        safeWarn(logger, "reembedding freeze released", error);
        ctx.freezeRefusal = {
          code: error.code,
          message: error.message,
          waitMs: Math.min(limits.outageWaitMs, Math.max(limits.outageMaxDelayMs, error.retryAfterMs)),
        };
        return false;
      }
      primary = error;
      throw error;
    } finally {
      clearTimeout(watchdog);
      ctx.freezeUntilMono = 0;
      try {
        await release();
      } catch (exitError) {
        if (primary) safeWarn(logger, "reembedding freeze gate exit failed", exitError);
        else if (!done) throw exitError;
        else safeWarn(logger, "reembedding freeze gate exit failed", exitError);
      }
    }
  };

  const copyLoop = async (ctx) => {
    let passes = 0;
    while (true) {
      interruptIfNeeded(ctx);
      passes += 1;
      const stats = await runPass(ctx, { frozen: false });
      if (stats.changes <= limits.freezeDeltaRows && await freezeAndFinish(ctx)) return;
      if (passes >= limits.maxPasses) {
        throw new CopyStoppedError("delta_not_converging", `the source kept changing: ${passes} passes without a small delta`);
      }
      if (ctx.freezeRefusal?.waitMs && ctx.copy.freezeAttempts < limits.maxFreezeAttempts) {
        await sleep(ctx.freezeRefusal.waitMs, signalOf(ctx));
        ctx.freezeRefusal.waitMs = 0;
      }
    }
  };

  const failRecord = async (id, error) => {
    const code = error?.code && typeof error.code === "string" && /^[a-z_]+$/.test(error.code) ? error.code : "copy_failed";
    const message = redactError(error).message.slice(0, 300);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const record = stateStore.get(id);
      if (!record || (record.state !== "running" && record.state !== "validating")) return record;
      try {
        return await stateStore.transition(id, record.state, "failed", {
          expectedRevision: record.revision,
          patch: {
            error: { code, message, at: now() },
            receipts: { ...(record.receipts || {}), ...(record.receipts?.copy ? { copy: { ...record.receipts.copy, phase: "failed", passActive: false } } : {}) },
          },
        });
      } catch (stateError) {
        if (stateError?.code !== "reembedding_revision_conflict") {
          safeWarn(logger, "reembedding failed-state write failed", stateError);
          return null;
        }
      }
    }
    return null;
  };

  const markInterrupted = async (ctx, reason, stopped = null) => {
    const stoppedError = stopped && { code: stopped.code, message: redactError(stopped).message.slice(0, 300), at: now() };
    try {
      const current = stateStore.get(ctx.id);
      if (!current || !["running", "validating"].includes(current.state) || !current.receipts?.copy) return;
      await stateStore.update(ctx.id, {
        expectedRevision: current.revision,
        expectedState: current.state,
        patch: {
          receipts: {
            ...current.receipts,
            // A stop after the last freeze attempt grants the next start fresh attempts.
            copy: { ...current.receipts.copy, paused: reason === "paused", interrupted: true, ...(stopped ? { freezeAttempts: 0 } : {}), updatedAt: now() },
          },
          ...(stopped ? { error: stoppedError } : {}),
        },
      });
    } catch (error) {
      safeWarn(logger, "reembedding interrupt state write failed", error);
      try {
        if (stopped) stateStore.noteUnsavedError?.(ctx.id, stoppedError);
      } catch (readError) {
        safeWarn(logger, "reembedding interrupt state read failed", readError);
      }
    }
  };

  const bindingOk = (record, token) => (record.state === "planned"
    ? verifyMigrationConfirmation(token, record.confirmation, now())
    : verifyMigrationConfirmationBinding(token, record.confirmation));

  const launch = ({ id, token, reopen = false }) => {
    if (job) return Promise.reject(new Error("a reembedding copy job is already running"));
    let settle;
    const started = new Promise((resolve, reject) => { settle = { resolve, reject }; });
    const localController = new AbortController();
    controller = localController;
    pauseRequested = false;
    activeId = id;
    const current = kit.exclusive(async () => {
      let record = stateStore.get(id);
      if (!record) throw new Error("reembedding migration not found");
      if (!bindingOk(record, token)) throw confirmationRefused();
      // 7.27.0: nothing starts, and no state changes, while an own address lacks its egress acknowledgement.
      egressGate?.assert(record.target?.fingerprint, "the copy");
      // 7.27.0: a process that died after the freeze left the migration in validating (the gate was only in memory).
      // Resume it like a catch-up: the copy progress stays, a fresh delta pass and a new freeze with validation follow.
      const resumeValidating = record.state === "validating" && Boolean(record.receipts?.copy);
      if (reopen || resumeValidating) {
        if (!resumeValidating && record.state !== "ready_to_switch") throw new Error("catch-up requires a ready_to_switch copy-driver migration");
        if (!record.receipts?.copy) throw new Error("catch-up requires a ready_to_switch copy-driver migration");
        record = await stateStore.transition(id, record.state, "running", {
          expectedRevision: record.revision,
          patch: { error: null, receipts: { ...record.receipts, copy: { ...record.receipts.copy, phase: "delta", passActive: false, freezeAttempts: 0, paused: false, interrupted: false } } },
        });
      } else {
        if (record.state === "planned") record = await stateStore.transition(id, "planned", "confirmed", { expectedRevision: record.revision });
        if (record.state === "confirmed") {
          record = await stateStore.transition(id, "confirmed", "running", {
            expectedRevision: record.revision,
            patch: {
              cursor: { tableIndex: 0, offset: 0, completedRows: 0, providerCalls: 0, bytes: 0 },
              receipts: { ...(record.receipts || {}), targetCreated: false },
            },
          });
        }
        if (record.state !== "running") throw new Error(`reembedding copy requires planned, confirmed, or running state; found ${record.state}`);
        if (!record.receipts?.copy && (record.cursor?.completedRows ?? 0) > 0) {
          throw new Error("reembedding migration has legacy batch progress; finish it with the coordinator");
        }
        const stale = record.receipts?.copy;
        if (record.error || stale?.paused || stale?.interrupted) {
          record = await stateStore.update(id, {
            expectedRevision: record.revision,
            expectedState: "running",
            // The marks of the last stop go before the start is reported: `run --wait` ends on `paused`.
            patch: { error: null, ...(stale ? { receipts: { ...record.receipts, copy: { ...stale, paused: false, interrupted: false } } } : {}) },
          });
        }
      }
      const ctx = { id, record, copy: record.receipts?.copy || null, startedMono: monotonicNow() };
      if (!ctx.copy) {
        ctx.copy = initialCopy();
        ctx.record = await stateStore.update(id, {
          expectedRevision: record.revision,
          expectedState: "running",
          patch: { receipts: { ...(record.receipts || {}), copy: ctx.copy } },
        });
      }
      settle.resolve({ id, state: ctx.record.state });
      try {
        await kit.assertSourceIdentity(ctx.record);
        ctx.record = await kit.ensureTarget(ctx.record);
        ctx.copy = ctx.record.receipts?.copy || ctx.copy;
        await copyLoop(ctx);
      } catch (error) {
        if (error instanceof InterruptError) {
          await markInterrupted(ctx, error.reason);
        } else if (error instanceof CopyStoppedError) {
          safeWarn(logger, "reembedding copy stopped; start it again", error);
          await markInterrupted(ctx, "stopped", error);
        } else if (ACCESS_FAILURES.has(error?.code) || error?.code === "reembedding_duplicate_ids") {
          safeWarn(logger, "reembedding copy stopped on its files; start it again", error);
          await markInterrupted(ctx, "files", error);
        } else {
          safeWarn(logger, "reembedding copy failed", error);
          await failRecord(id, error);
        }
      }
    }).catch((error) => { settle.reject(error); }).finally(() => {
      if (job === current) { job = null; activeId = null; controller = null; pauseRequested = false; }
    });
    job = current;
    return started;
  };

  /**
   * Start or continue a migration as a background job (planned, confirmed,
   * running, paused or interrupted). Resolves once the job is running.
   */
  const start = ({ id, token } = {}) => launch({ id, token });

  /** Reopen a ready_to_switch migration to pull in writes made after validation. */
  const catchUp = ({ id, token } = {}) => launch({ id, token, reopen: true });

  /** Pause at the next batch boundary; the migration stays running and start() continues it. */
  const pause = async ({ id } = {}) => {
    if (job && activeId === id) {
      pauseRequested = true;
      controller?.abort(new Error("pause"));
      await job;
    } else {
      const record = stateStore.get(id);
      if (record?.state === "running" && record.receipts?.copy) {
        await stateStore.update(id, {
          expectedRevision: record.revision,
          expectedState: "running",
          patch: { receipts: { ...record.receipts, copy: { ...record.receipts.copy, paused: true, updatedAt: now() } } },
        });
      }
    }
    return stateStore.get(id);
  };

  /** Stop the running job without a state change (restart-safe interruption). */
  const stop = async () => {
    controller?.abort(new Error("stop"));
    if (job) await job;
  };

  const status = (id) => {
    const record = stateStore.get(id);
    if (!record) return null;
    const copy = record.receipts?.copy || null;
    const percent = copy && copy.passRowsTotal > 0
      ? Math.min(100, Math.round((copy.passRowsDone / copy.passRowsTotal) * 100))
      : (record.state === "ready_to_switch" || record.state === "completed" ? 100 : 0);
    return {
      record,
      active: job !== null && activeId === id,
      progress: copy ? {
        phase: copy.phase,
        pass: copy.pass,
        percent,
        rowsDone: copy.passRowsDone,
        rowsTotal: copy.passRowsTotal,
        rowsPerSec: Math.round(copy.rowsPerSec * 100) / 100,
        etaMs: copy.etaMs,
        paused: copy.paused === true,
        changes: copy.changes,
        freezeMs: copy.freezeMs,
      } : null,
    };
  };

  /** Check identity and version pins even for a single-batch migration without a copy receipt. */
  const sourceChangedTables = async (record) => {
    const inventory = await kit.assertSourceIdentity(record, await backend.inventoryActiveGeneration());
    const actual = new Map(inventory.tables.map((table) => [table.tableId, String(table.version)]));
    const changed = record.source.tables
      .filter((table) => actual.get(table.tableId) !== String(table.version))
      .map((table) => table.tableId);
    if (actual.size !== record.source.tables.length) changed.push("*");
    return changed;
  };

  /** Strict hook for createReembeddingSwitchRuntime: refuse a switch when the source moved after validation. */
  const verifySourceUnchanged = async (record) => {
    const changed = await sourceChangedTables(record);
    if (changed && changed.length) {
      const error = new Error("reembedding source changed since validation; run a catch-up before switching");
      error.code = "reembedding_source_changed";
      throw error;
    }
  };

  const retryable = (code, message, cause) => {
    const error = new Error(message);
    error.code = code;
    error.retryable = true;
    if (cause) error.cause = cause;
    return error;
  };

  /**
   * 7.27.0: hook for the switch, called while the switch holds the maintenance gate. Writes since the validated
   * freeze are pulled into the target (same delta logic, identity and dimension checks and read-back as the freeze),
   * the delta rows are checked, and the record gets the new source versions. Bounded by freezeMaxMs from here on:
   * past it nothing changes in the record (it stays ready_to_switch) and a retryable error is thrown.
   * @returns {Promise<object>} the (possibly updated) record the switch has to continue with
   */
  const catchUpForSwitch = async (record) => {
    // The switch holds the gate from here on: the cap counts from this call, inventory included.
    const startedAt = monotonicNow();
    const freezeUntilMono = startedAt + limits.freezeMaxMs;
    let changed;
    try {
      changed = await withinFreezeCap({ freezeUntilMono }, "source inventory", () => sourceChangedTables(record));
    } catch (error) {
      if (error instanceof DriverError && error.code === "validation_timeout") {
        throw retryable("reembedding_catchup_timeout", `the switch catch-up exceeded the freeze limit of ${limits.freezeMaxMs} ms; the migration stays ready_to_switch, switch again`, error);
      }
      throw error;
    }
    if (changed.length === 0) return record;
    if (!record.receipts?.copy) {
      throw Object.assign(new Error("reembedding source changed since validation; plan a new migration"), { code: "reembedding_source_changed" });
    }
    if (job) throw retryable("reembedding_catchup_busy", "a reembedding copy job is running; stop it or wait before switching");
    const own = new AbortController();
    catchUpControllers.add(own);
    try {
      return await kit.exclusive(async () => {
        const ctx = {
          id: record.id,
          record,
          copy: { ...record.receipts.copy, passActive: false, freezeAttempts: 0 },
          startedMono: startedAt,
          freezeUntilMono,
          ephemeral: true,
          signal: own.signal,
        };
        let last;
        let finalTables;
        try {
          last = await runPass(ctx, { frozen: true });
          interruptIfNeeded(ctx);
          if (last.changes > limits.freezeMaxDeltaRows) {
            throw retryable("reembedding_catchup_too_large", `${last.changes} rows changed since validation (limit ${limits.freezeMaxDeltaRows} behind the gate); run a catch-up (validate --catch-up) and switch again`);
          }
          const inventory = await deltaRead(ctx, "final inventory", () => backend.inventoryActiveGeneration());
          finalTables = inventory[0].tables;
          for (const table of finalTables) {
            if (last.versionsAtStart.get(table.tableId) !== String(table.version)) {
              throw retryable("reembedding_source_changed", "the source changed again during the switch catch-up; switch again");
            }
          }
          // Delta rows were checked on write (read-back of metadata and vector); the sets must also agree in size.
          const generation = record.target.generation;
          for (const table of finalTables) {
            interruptIfNeeded(ctx);
            const targetCount = (await deltaRead(ctx, "target count", () => backend.listTargetIds(generation, table.tableId))).length;
            if (targetCount !== table.rowCount) {
              throw new DriverError("validation_failed", `target generation has ${targetCount} rows in ${table.tableId}, source has ${table.rowCount}`);
            }
          }
          interruptIfNeeded(ctx);
          for (const table of finalTables) {
            await backend.updateGenerationSource(generation, table.tableId, { version: table.version, rowCount: table.rowCount });
          }
        } catch (error) {
          if (error instanceof FreezeTimeoutError) {
            throw retryable("reembedding_catchup_timeout", `the switch catch-up exceeded the freeze limit of ${limits.freezeMaxMs} ms; the migration stays ready_to_switch, switch again`, error);
          }
          if (error?.retryable === true) throw error;
          if (error instanceof InterruptError) {
            throw retryable("reembedding_catchup_stopped", "the switch catch-up was stopped by a shutdown; the migration stays ready_to_switch, switch again", error);
          }
          // Permanent failures (budget, changed table set, row-count mismatch) would fail the same way again: not retryable.
          // So would a damaged target table: the switch ends the migration (switch-runtime.js).
          if (error instanceof DriverError || error?.code === "target_damaged") throw error;
          throw retryable("reembedding_catchup_failed", `switch catch-up failed: ${redactError(error).message}`, error);
        }
        const source = {
          ...record.source,
          tables: record.source.tables.map((table) => {
            const current = finalTables.find((item) => item.tableId === table.tableId);
            return { ...table, version: String(current.version), rowCount: current.rowCount, estimatedBytes: current.estimatedBytes };
          }),
        };
        return stateStore.update(record.id, {
          expectedRevision: record.revision,
          expectedState: "ready_to_switch",
          patch: {
            source,
            receipts: {
              ...record.receipts,
              copy: { ...ctx.copy, phase: "ready", passActive: false, updatedAt: now() },
              switchCatchUp: { at: now(), rows: last.changes, changes: last.detail, ms: Math.round(monotonicNow() - startedAt) },
            },
          },
        });
      });
    } finally {
      catchUpControllers.delete(own);
    }
  };

  const whenIdle = async () => { if (job) await job; };

  return Object.freeze({ start, catchUp, pause, stop, status, verifySourceUnchanged, catchUpForSwitch, whenIdle });
}
