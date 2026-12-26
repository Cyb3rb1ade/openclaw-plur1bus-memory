// Phase 7 - Memory Dynamics Maintenance.
// Processes retrieval ledger events and applies daily decay.

import { createHash, randomUUID } from "node:crypto";
import { bookingOutcome, prepareRetrievalBooking, writeRetrievalBooking, reinforcementCommitted, readBookingAfterFailure } from "../retrieval-booking.js";
import { applyRetrievalReinforcement, applyDailyDecay, computeDecayedStrength, isCoreMemory } from "../memory-dynamics.js";
import { withMemoryWriteLock } from "../memory-write-lock.js";
import { safeUuid } from "../sql-safety.js";
import { withTimeout, TimeoutError, waitForTimeoutSettlement } from "../with-timeout.js";
import { describeError } from "../log-redact.js";
import { openRowPages } from "../table-scan.js";
import { writeNeoPatiently } from "../neo-arch.js";
import { canUseForAutomation, criticalRecallClause } from "../critical-review.js";

const DEFAULT_LOGGER = { info() {}, warn() {}, error() {} };
const LEDGER_TAIL_LIMIT = 50_000;

function withJobTimeout(promise, label, timeoutMs, logger = DEFAULT_LOGGER) {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return withTimeout(promise, timeoutMs, label).catch((err) => {
    if (err instanceof TimeoutError) {
      logger.warn?.(`${label}: timed out after ${timeoutMs}ms`);
      throw err;
    }
    throw err;
  });
}

// Several rows with one id refuse every write. Like a foreign row, such an id
// stays unwritable, so waiting for it would hold up the journal for good.
const isUnwritable = error => ["PLUR1BUS_ACL_DENIED", "PLUR1BUS_AMBIGUOUS_ID"].includes(error?.code);

function isValidMemoryId(id) {
  try {
    safeUuid(id);
    return true;
  } catch {
    return false;
  }
}

// Only the matching native write can establish success after a timeout.
async function committedAfterTimeout(error, id) {
  const settled = await waitForTimeoutSettlement(error);
  if (settled.status !== "fulfilled" || error.preInsert) return false;
  const count = settled.value?.rowsUpdated;
  return (count === undefined || Number(count) === 1)
    && [`MemoryDB.update.inPlace:${id}`, `MemoryDB.update.replace:${id}`].includes(error.label);
}

const receiptKey = value => createHash("sha256").update(value).digest("hex");

/** Bind a feedback event before handing its database work to a volatile queue.
 * Only IDs enter the owner journal. No prompts or user messages are copied.
 */
export function queueRetrievalFeedback(store, { agentId, workspaceKey = agentId, eventId, id, timestamp = Date.now() }) {
  if (!isValidMemoryId(id) || !agentId || !eventId) throw new Error("Invalid retrieval feedback");
  const stateKey = ledgerStateKey(agentId, workspaceKey);
  const key = receiptKey(JSON.stringify([stateKey, eventId, id]));
  store.updateRunState(state => {
    const progress = ((state.memoryDynamics ??= {})[stateKey] ??= {});
    const queue = progress.feedbackQueue ??= [];
    if (!progress.completedFeedback?.includes(key) && !queue.some(entry => entry.id === key)) {
      queue.push({ id: key, timestamp, selectedIds: [id] });
    }
    return state;
  });
}

/** Drain durable feedback through the same recovery and receipt protocol as retrievals.
 * @param {object} db Database bound to the target partition
 * @param {object} store Physical journal
 * @param {string} agentId Agent recording feedback
 * @param {string} [workspaceKey] Logical ledger partition, private by default
 * @returns {Promise<void>}
 */
export async function drainRetrievalFeedback(db, store, agentId, workspaceKey = agentId) {
  const result = await processRetrievalLedger(db, store, { agentId, workspaceKey, feedbackOnly: true });
  if (result.failed) throw new Error("Feedback reinforcement failed");
}

/** Apply feedback, journaling positive events under the logical key used by maintenance.
 * @param {object} db Database bound to the target partition
 * @param {string} id Card ID
 * @param {string} feedback Positive or negative feedback
 * @param {object} [store] Physical journal
 * @param {string} [eventId] Identity of the feedback event across retries
 * @param {string} [workspaceKey] Logical ledger partition, private by default
 * @returns {Promise<unknown>}
 */
export function updateFeedbackDynamics(db, id, feedback, store, eventId = randomUUID(), workspaceKey) {
  if (feedback === "positive" && store) {
    const agentId = store.aclBindings?.agentId;
    queueRetrievalFeedback(store, { agentId, workspaceKey, eventId, id });
    return drainRetrievalFeedback(db, store, agentId, workspaceKey);
  }
  // Negative feedback never moves the counter. Standalone callers without
  // a journal still use the same guarded counter write.
  return withMemoryWriteLock(db.writeKey ? [db.writeKey(id)] : [], async () => {
    const row = await db.getById(id);
    if (!row) return;
    const now = Date.now();
    if (feedback === "positive") {
      return writeRetrievalBooking(db, prepareRetrievalBooking(id, row, applyRetrievalReinforcement(row, now), db));
    }
    await db.update(id, {
      memoryStrength: Math.max(0.01, (row.memoryStrength ?? 1.0) * 0.8),
      lastDynamicsAt: Math.max(Number(row.lastDynamicsAt) || 0, now),
    });
  });
}

// Reserve in the shared file before publishing the local intent. Retain
// the previous batch until the replacement local checkpoint is durable.
// A reservation with no local intent never authorizes a table write.
function reserveSharedBoosts(receipts, owner, intents, rows, previous, db) {
  const cards = new Map(intents.map(({ id }) => [receiptKey(id), rows.get(id)]));
  return writeNeoPatiently(receipts, "updateRunState", state => {
    for (const [key, batch] of Object.entries(state)) {
      for (const prior of batch) {
        if (key === owner && !previous.some(item => item.operation === prior.operation)) continue;
        const row = cards.get(prior.card);
        if (row && prior.committed === undefined) prior.committed = reinforcementCommitted(row, prior, db);
      }
    }
    const keep = new Set(previous.map(intent => intent.operation));
    state[owner] = [
      ...(state[owner] ?? []).filter(item => keep.has(item.operation)),
      ...intents.map(({ id, operation, previousOperation, store, before, after, through }) => ({
        card: receiptKey(id), operation, previousOperation, store, before, after, through,
      })),
    ];
    return state;
  });
}

// Decay can change strength meanwhile, but never changes retrieval counts.
async function recoverReinforcements(db, intents, applied, receipts, owner) {
  const shared = receipts?.readRunStateStrict() ?? {};
  const byOperation = new Map((shared[owner] ?? []).map(item => [item.operation, item]));
  const held = [];
  for (const intent of intents) {
    const { id, selections, operation } = intent;
    const receipt = receipts && operation ? byOperation.get(operation) : intent;
    let committed = receipt?.committed;
    if (committed === undefined) {
      let row;
      try {
        row = await db.getById(id);
      } catch (error) {
        if (isUnwritable(error)) continue;
        throw error;
      }
      if (!row) continue;
      committed = bookingOutcome(row, intent, db, !receipt);
    }
    if (committed === null) held.push(intent);
    if (!committed) continue;
    for (const [token, positions] of selections) {
      applied.set(token, [...new Set([...(applied.get(token) ?? []), ...positions])]);
    }
  }
  return { held, shared };
}

// The cross-journal check is repeated while persisting the reservation.
// Preflight isolates an unknown outcome to its own physical row.
function pendingByCard(batches, owner, shared) {
  const pending = new Map();
  for (const [key, batch] of Object.entries(batches)) {
    if (key === owner) continue;
    for (const intent of (shared ? batch : batch.pendingReinforcements ?? [])) {
      if (intent.committed !== undefined) continue;
      const card = shared ? intent.card : intent.id;
      if (!pending.has(card)) pending.set(card, []);
      pending.get(card).push(intent);
    }
  }
  return pending;
}

async function readLedgerWindow(neoStore, { agentId = null, workspaceKey = null, batchSize = 100, dryRun = false, feedbackOnly = false }) {
  const state = dryRun ? readRunState(neoStore)
    : (neoStore.readRunStateStrict ?? neoStore.readRunState)?.call(neoStore) ?? {};
  if (!state || typeof state !== "object" || Array.isArray(state)
      || (Object.hasOwn(state, "memoryDynamics") && (!state.memoryDynamics
        || typeof state.memoryDynamics !== "object" || Array.isArray(state.memoryDynamics)))) {
    throw new Error("Invalid retrieval ledger state");
  }
  const stateKey = ledgerStateKey(agentId, workspaceKey);
  const priorWatermark = getLedgerWatermarkFromState(state, stateKey);
  const priorPendingEntry = getPendingLedgerEntryFromState(state, stateKey);
  const progress = state?.memoryDynamics?.[stateKey];
  if (progress !== undefined && (!progress || typeof progress !== "object" || Array.isArray(progress))) {
    throw new Error("Invalid retrieval ledger progress");
  }
  // A legacy timestamp alone means the whole millisecond was processed.
  const boundary = Array.isArray(progress?.completedAtWatermark) ? new Set(progress.completedAtWatermark) : null;
  const applied = new Map(progress?.partialReinforcements ?? []);
  const intents = progress?.pendingReinforcements ?? [];
  const ledger = feedbackOnly ? [] : await neoStore.readRetrievalLedger(LEDGER_TAIL_LIMIT);
  const entries = (Array.isArray(ledger) ? ledger : [])
    .filter((entry) => matchesLedgerScope(entry, agentId, workspaceKey))
    .filter((entry) => ledgerTimestamp(entry) > priorWatermark
      || (boundary && ledgerTimestamp(entry) === priorWatermark && !boundary.has(ledgerEntryKey(entry))))
    .sort((a, b) => ledgerTimestamp(a) - ledgerTimestamp(b))
    .slice(0, batchSize);

  const deferred = new Map(progress?.deferredReinforcements ?? []);
  const feedback = new Set((progress?.feedbackQueue ?? []).slice(0, batchSize));
  if (!feedbackOnly) entries.unshift(...deferred.values());
  entries.unshift(...feedback);
  return { entries, deferred, feedback, state, stateKey, priorWatermark, priorPendingEntry, boundary, applied, intents, progress };
}

export async function hasPendingRetrievals(neoStore, opts) {
  const { entries, intents } = await readLedgerWindow(neoStore, { ...opts, batchSize: 1 });
  return entries.length > 0 || intents.length > 0;
}

async function processRetrievalLedgerWork(db, neoStore, opts) {
  const window = await readLedgerWindow(neoStore, opts);
  const ids = new Set();
  for (const entry of window.entries) {
    if (Array.isArray(entry.selectedIds)) {
      for (const id of entry.selectedIds) if (isValidMemoryId(id)) ids.add(id);
    }
  }
  // Different journals can refer to the same physical user card. Reserve
  // every affected row together before reading or calculating any boost.
  const keys = db.writeKey
    ? [...ids, ...window.intents.map(item => item.id)].map(id => db.writeKey(id)) : [];
  return withMemoryWriteLock(keys, () => applyLedgerWindow(db, neoStore, opts, window, [...ids]));
}

async function applyLedgerWindow(db, neoStore, opts, window, prefetchIds) {
  const { maxUpdates = Infinity, logger = DEFAULT_LOGGER, dryRun = false, signal = null } = opts;
  const { entries, state, stateKey, priorWatermark, priorPendingEntry, boundary, applied, intents, progress } = window;
  if (signal?.aborted) return { processed: 0, failed: 0, watermark: priorWatermark, skipped: true, reason: "timeout" };
  let completedAtWatermark = boundary ?? new Set();
  const { receipts } = opts;
  const owner = receipts && receiptKey(stateKey);
  const { held, shared } = await recoverReinforcements(db, intents, applied, receipts, owner);
  const blocked = new Set(held.map(item => item.id));
  const other = pendingByCard(receipts ? shared : state.memoryDynamics ?? {}, receipts ? owner : stateKey, !!receipts);
  const { deferred, feedback } = window;
  const completedFeedback = [];

  let processed = 0;
  let failed = held.length ? 1 : 0;
  let skippedInvalidIds = 0;
  let updated = 0;
  let truncated = false;
  const maxValidUpdates = Number.isFinite(Number(maxUpdates))
    ? Math.max(0, Math.floor(Number(maxUpdates)))
    : Infinity;
  let maxProcessedTimestamp = priorWatermark;
  let pendingEntry = priorPendingEntry;
  let progressChanged = intents.length > 0;

  // Coalesce repeated reinforcements for the same memoryId into a single
  // db.update() while preserving exact per-entry watermark and cap semantics.
  const rowCache = new Map();
  const pendingUpdates = new Map();
  const entryPlans = [];
  let plannedUpdated = 0;

  if (typeof db.getByIds === "function" && prefetchIds.length > 0) {
    try {
      const prefetched = await db.getByIds(prefetchIds);
      if (prefetched instanceof Map) {
        for (const id of prefetchIds) {
          rowCache.set(id, prefetched.get(id) ?? null);
        }
      }
    } catch (err) {
      await waitForTimeoutSettlement(err);
      // Fall back to per-ID getById below so errors map to the exact entry.
    }
  }
  if (signal?.aborted) return { processed: 0, failed: 0, watermark: priorWatermark, skipped: true, reason: "timeout" };

  let planFailedEntryIndex = -1;
  entries:
  for (let entryIndex = 0; entryIndex < entries.length; entryIndex++) {
    if (signal?.aborted) return { processed: 0, failed: 0, watermark: priorWatermark, skipped: true, reason: "timeout" };
    const entry = entries[entryIndex];
    const timestamp = ledgerTimestamp(entry);
    const entryKey = ledgerEntryKey(entry);
    const token = JSON.stringify([timestamp, entryKey]);
    const written = new Set(applied.get(token) ?? []);
    const delayed = [];
    const selectedIds = Array.isArray(entry.selectedIds) ? entry.selectedIds.filter(Boolean) : [];
    const startIndex = pendingEntry?.entryKey === entryKey && pendingEntry?.timestamp === timestamp
      ? Math.min(Math.max(0, Number(pendingEntry.nextSelectedIndex) || 0), selectedIds.length)
      : 0;
    let entryFailed = false;
    let entryTruncated = false;
    let entryInvalidIds = 0;
    let entryUpdatedCount = 0;
    let nextSelectedIndex = startIndex;

    for (let index = startIndex; index < selectedIds.length; index++) {
      if (signal?.aborted) return { processed: 0, failed: 0, watermark: priorWatermark, skipped: true, reason: "timeout" };
      const memoryId = selectedIds[index];
      if (!isValidMemoryId(memoryId)) {
        entryInvalidIds++;
        nextSelectedIndex = index + 1;
        continue;
      }
      if (written.has(index)) {
        nextSelectedIndex = index + 1;
        continue;
      }
      if (plannedUpdated >= maxValidUpdates) {
        entryTruncated = true;
        nextSelectedIndex = index;
        break;
      }
      try {
        let baseRow;
        const existingPlan = pendingUpdates.get(memoryId);
        if (existingPlan) {
          baseRow = existingPlan.latestRow;
        } else if (rowCache.has(memoryId)) {
          baseRow = rowCache.get(memoryId);
        } else {
          baseRow = await db.getById(memoryId);
          rowCache.set(memoryId, baseRow ?? null);
        }
        if (!baseRow) {
          logger?.warn?.(`[dynamics] memory ${memoryId} missing for ledger entry ${entry.id}`);
          nextSelectedIndex = index + 1;
          continue;
        }
        const foreign = other.get(receipts ? receiptKey(memoryId) : memoryId);
        if (blocked.has(memoryId) || foreign?.some(prior => bookingOutcome(baseRow, prior, db) === null)) {
          failed = 1;
          delayed[index] = memoryId;
          nextSelectedIndex = index + 1;
          continue;
        }
        const status = baseRow.status || "active";
        if (status !== "active" || !canUseForAutomation(baseRow)) {
          logger?.info?.(`[dynamics] memory ${memoryId} is ${status}, skipping reinforcement`);
          nextSelectedIndex = index + 1;
          continue;
        }
        const patch = applyRetrievalReinforcement(baseRow, timestamp || Date.now());
        const nextRow = { ...baseRow, ...patch };
        if (existingPlan) {
          existingPlan.latestRow = nextRow;
          existingPlan.patch = { ...existingPlan.patch, ...patch };
          if (!existingPlan.snapshotsByEntry.has(entryIndex)) existingPlan.snapshotsByEntry.set(entryIndex, []);
          existingPlan.snapshotsByEntry.get(entryIndex).push(index);
        } else {
          const snapshotsByEntry = new Map([[entryIndex, [index]]]);
          pendingUpdates.set(memoryId, {
            firstEntryIndex: entryIndex,
            latestRow: nextRow,
            patch,
            snapshotsByEntry,
          });
        }
        plannedUpdated++;
        entryUpdatedCount++;
        nextSelectedIndex = index + 1;
        if (plannedUpdated >= maxValidUpdates && nextSelectedIndex < selectedIds.length) {
          entryTruncated = true;
          break;
        }
      } catch (err) {
        // Old journals can reference a different partition. Advance only
        // past deterministic denials, never past a transient read failure.
        if (isUnwritable(err)) {
          entryInvalidIds++;
          nextSelectedIndex = index + 1;
          continue;
        }
        await waitForTimeoutSettlement(err);
        entryFailed = true;
        planFailedEntryIndex = entryIndex;
        logger?.warn?.(`[dynamics] failed to reinforce memory ${memoryId}: ${describeError(err)}`);
        break;
      }
    }

    entryPlans.push({
      entryIndex,
      delayed,
      entryKey,
      token,
      written,
      timestamp,
      entryFailed,
      entryTruncated,
      entryInvalidIds,
      entryUpdatedCount,
      nextSelectedIndex,
    });
    if (entryFailed || entryTruncated) break entries;
  }

  let writeFailedEntryIndex = planFailedEntryIndex;
  if (!dryRun) {
    if (pendingUpdates.size) {
      // Persist one intent batch before any table writes. A failed checkpoint
      // leaves it available for reconciliation on the next run.
      const pendingReinforcements = Array.from(pendingUpdates, ([id, plan]) => {
        plan.booking = prepareRetrievalBooking(id, rowCache.get(id), plan.patch, db);
        return {
          ...plan.booking.intent,
          selections: Array.from(plan.snapshotsByEntry, ([i, positions]) => [entryPlans[i].token, positions]),
        };
      });
      if (receipts) await reserveSharedBoosts(receipts, owner, pendingReinforcements, rowCache, intents, db);
      await writeLedgerProgress(neoStore, state, stateKey, {
        watermark: priorWatermark, completedAtWatermark: progress?.completedAtWatermark,
        partialReinforcements: [...applied], pendingEntry: priorPendingEntry, pendingReinforcements: [...held, ...pendingReinforcements],
        db, sharedRows: receipts ? null : new Map(pendingReinforcements.map(({ id }) => [id, rowCache.get(id)])),
      });
    }
    for (const [memoryId, plan] of pendingUpdates.entries()) {
      if (writeFailedEntryIndex !== -1 && plan.firstEntryIndex >= writeFailedEntryIndex) break;
      if (signal?.aborted) {
        writeFailedEntryIndex = plan.firstEntryIndex;
        break;
      }
      try {
        await writeRetrievalBooking(db, plan.booking, signal);
      } catch (err) {
        // A twin refused the write, so nothing was booked. Go on without it.
        if (err?.code === "PLUR1BUS_AMBIGUOUS_ID") {
          logger?.warn?.(`[dynamics] memory ${memoryId} is ambiguous, skipping reinforcement`);
          continue;
        }
        // If the read itself fails, leave the durable intents untouched.
        const { intent } = plan.booking;
        const committed = await committedAfterTimeout(err, memoryId) || await readBookingAfterFailure(db, intent, err);
        if (!committed) {
          writeFailedEntryIndex = plan.firstEntryIndex;
          logger?.warn?.(`[dynamics] failed to reinforce memory ${memoryId}: ${describeError(err)}`);
          break;
        }
      }
      // A coalesced write covers selections in later entries as well.
      for (const [entryIndex, indices] of plan.snapshotsByEntry) {
        for (const index of indices) entryPlans[entryIndex].written.add(index);
      }
    }
  }

  for (const plan of entryPlans) {
    if (writeFailedEntryIndex !== -1 && plan.entryIndex >= writeFailedEntryIndex) {
      failed = 1;
      if (plan.written.size) {
        applied.set(plan.token, [...plan.written]);
        progressChanged = true;
      }
      continue;
    }
    skippedInvalidIds += plan.entryInvalidIds;
    updated += plan.entryUpdatedCount;
    const feedbackEntry = feedback.has(entries[plan.entryIndex]);
    const retry = deferred.has(plan.token);
    if (feedbackEntry) {
      if (plan.entryTruncated) { truncated = true; break; }
      if (!plan.delayed.length) {
        completedFeedback.push(plan.entryKey);
        applied.delete(plan.token);
        progressChanged = true;
      }
      continue;
    }
    if (plan.entryTruncated) {
      if (plan.written.size) applied.set(plan.token, [...plan.written]);
      truncated = true;
      pendingEntry = {
        entryKey: plan.entryKey,
        timestamp: plan.timestamp,
        nextSelectedIndex: plan.delayed.length ? plan.delayed.findIndex(Boolean) : plan.nextSelectedIndex,
      };
      progressChanged = true;
      break;
    }
    applied.delete(plan.token);
    // Keep only IDs and original selection positions, never the prompt.
    // A held row can then resume even after its source journal rotated.
    if (plan.delayed.length) {
      deferred.set(plan.token, {
        id: plan.entryKey, timestamp: plan.timestamp,
        selectedIds: Array.from(plan.delayed, id => id ?? "-"),
      });
    } else deferred.delete(plan.token);
    if (pendingEntry?.entryKey === plan.entryKey && pendingEntry.timestamp === plan.timestamp) pendingEntry = null;
    progressChanged = true;
    if (retry) continue;
    processed++;
    if (plan.timestamp > maxProcessedTimestamp) completedAtWatermark = new Set();
    completedAtWatermark.add(plan.entryKey);
    progressChanged = true;
    maxProcessedTimestamp = Math.max(maxProcessedTimestamp, plan.timestamp);
    if (pendingEntry) {
      pendingEntry = null;
      progressChanged = true;
    }
  }

  if (!dryRun && (maxProcessedTimestamp > priorWatermark || progressChanged)) {
    await writeLedgerProgress(neoStore, state, stateKey, {
      watermark: maxProcessedTimestamp,
      completedAtWatermark: boundary || maxProcessedTimestamp > priorWatermark ? [...completedAtWatermark] : undefined,
      partialReinforcements: [...applied],
      pendingEntry, pendingReinforcements: held, deferred, completedFeedback,
    });
    if (receipts && (intents.length || pendingUpdates.size)) {
      await writeNeoPatiently(receipts, "updateRunState", current => {
        const keep = new Set(held.map(item => item.operation));
        const retained = (current[owner] ?? []).filter(item => keep.has(item.operation));
        if (retained.length) current[owner] = retained;
        else delete current[owner];
        return current;
      });
    }
  }

  return {
    processed,
    failed,
    skippedInvalidIds,
    updated,
    truncated,
    watermark: maxProcessedTimestamp,
    pendingLedgerEntry: pendingEntry || undefined,
    dryRun,
  };
}

export async function processRetrievalLedger(db, neoStore, opts = {}) {
  const {
    agentId = null,
    workspaceKey = null,
    logger = DEFAULT_LOGGER,
    timeoutMs = null,
  } = opts;

  if (!db || typeof db.getById !== "function" || typeof db.update !== "function") {
    return { processed: 0, failed: 0, watermark: getLedgerWatermark(neoStore, agentId, workspaceKey), skipped: true, reason: "missing_db_api" };
  }
  if (!neoStore || typeof neoStore.readRetrievalLedger !== "function") {
    return { processed: 0, failed: 0, watermark: 0, skipped: true, reason: "missing_neo_store" };
  }

  const controller = new AbortController();
  const onParentAbort = () => controller.abort(opts.signal?.reason);
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort(opts.signal.reason);
    else opts.signal.addEventListener("abort", onParentAbort, { once: true });
  }
  try {
    return await withJobTimeout(
      // Concurrent captures and daily runs must not read the same checkpoint twice.
      withMemoryWriteLock(neoStore.paths?.retrievalLedger ? ["retrieval:" + neoStore.paths.retrievalLedger] : [],
        () => processRetrievalLedgerWork(db, neoStore, { ...opts, signal: controller.signal })),
      "processRetrievalLedger",
      timeoutMs,
      logger,
    );
  } catch (err) {
    if (err instanceof TimeoutError) {
      controller.abort(new TimeoutError(err.label, err.timeoutMs));
      await waitForTimeoutSettlement(err);
      return { processed: 0, failed: 0, watermark: 0, skipped: true, reason: "timeout", timeoutMs };
    }
    controller.abort(err);
    await waitForTimeoutSettlement(err);
    throw err;
  } finally {
    opts.signal?.removeEventListener?.("abort", onParentAbort);
  }
}

function normalizeDecayPartition(partition) {
  if (!partition || typeof partition !== "object") return null;
  const scope = partition.scope || "agent-private";
  if (!["agent-private", "workspace", "user"].includes(scope)) return null;
  const agentId = partition.agentId ? String(partition.agentId) : "";
  const workspaceIdentity = partition.workspaceIdentity ? String(partition.workspaceIdentity) : "";
  const ownerUserId = partition.ownerUserId ? String(partition.ownerUserId) : "";
  if (scope === "agent-private" && !agentId) return null;
  if (scope === "workspace" && !workspaceIdentity) return null;
  if (scope === "user" && !ownerUserId) return null;
  return { scope, agentId, workspaceIdentity, ownerUserId };
}

async function readTableFields(table) {
  if (typeof table?.schema !== "function") return null;
  try {
    const schema = await table.schema();
    return Array.isArray(schema?.fields) ? schema.fields.map((field) => field?.name).filter(Boolean) : null;
  } catch (_) {
    return null;
  }
}

function sqlLiteral(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

// Spiegelt buildCompactionWhere (memory-compaction.js): Scope plus Besitzer-
// Praedikat. Ohne Schema-Information werden alle Spalten angenommen.
function decayPartitionWhere(partition, fields) {
  const has = (name) => (fields instanceof Map || fields instanceof Set)
    ? fields.has(name)
    : (!Array.isArray(fields) || fields.includes(name));
  const clauses = [];
  if (has("scope")) clauses.push(`scope = ${sqlLiteral(partition.scope)}`);
  if (partition.scope === "agent-private") {
    const predicates = [];
    if (has("agentId")) predicates.push(`agentId = ${sqlLiteral(partition.agentId)}`);
    if (has("storedBy")) predicates.push(`storedBy = ${sqlLiteral(partition.agentId)}`);
    if (predicates.length > 0) clauses.push(`(${predicates.join(" OR ")})`);
  } else if (partition.scope === "workspace") {
    const predicates = [];
    if (has("workspaceId")) predicates.push(`workspaceId = ${sqlLiteral(partition.workspaceIdentity)}`);
    if (has("workspaceKey")) predicates.push(`workspaceKey = ${sqlLiteral(partition.workspaceIdentity)}`);
    if (predicates.length > 0) clauses.push(`(${predicates.join(" OR ")})`);
  } else if (partition.scope === "user") {
    if (has("ownerUserId")) clauses.push(`ownerUserId = ${sqlLiteral(partition.ownerUserId)}`);
    if (partition.agentId) {
      const agent = sqlLiteral(partition.agentId);
      if (has("agentId") && has("storedBy")) {
        clauses.push(`(agentId = ${agent} OR ((agentId IS NULL OR agentId = '') AND storedBy = ${agent}))`);
      } else if (has("agentId")) clauses.push(`agentId = ${agent}`);
      else if (has("storedBy")) clauses.push(`storedBy = ${agent}`);
      else clauses.push("1 = 0");
    }
  }
  return clauses.join(" AND ");
}

// Wie isLegacyCompactionRow (memory-compaction.js): eine agent-private Zeile
// ohne Besitzer gehoert der Tabelle des Agenten (Legacy-Zeilen vor dem ACL-
// Stempel). Die Where-Klausel bleibt strikt; hinter einem Guard erreichen
// solche Zeilen den Filter ohnehin nicht.
function rowInDecayPartition(row, partition) {
  const scope = row?.scope || "agent-private";
  if (scope !== partition.scope) return false;
  if (scope === "agent-private") {
    const owner = row.agentId || row.storedBy || "";
    return owner === "" || owner === partition.agentId;
  }
  if (scope === "workspace") return (row.workspaceId || row.workspaceKey || "") === partition.workspaceIdentity;
  return (row.ownerUserId || "") === partition.ownerUserId
    && (!partition.agentId || (row.agentId || row.storedBy) === partition.agentId);
}

export async function applyDailyDecayToAll(db, opts = {}) {
  const {
    batchSize = 100,
    maxRows = Infinity,
    logger = DEFAULT_LOGGER,
    dryRun = false,
    signal = null,
  } = opts;

  if (!db?.table?.query || typeof db.update !== "function") {
    return { decayed: 0, errors: 0, skipped: true, reason: "missing_db_api", dryRun };
  }
  // 7.12.29: Der Scan blieb bisher ungefiltert (ganze Tabelle). Hinter einem
  // partitionsgebundenen Guard fiel er bei der ersten Fremd-Scope-Zeile
  // (Traeume im user-Scope, alte workspace-Zeilen) mit "ACL denied for query"
  // komplett aus — bei allen Agenten, taeglich. Jetzt wird die Partition als
  // Where-Klausel gepusht und zusaetzlich je Zeile geprueft.
  const partition = normalizeDecayPartition(opts.partition);
  const fields = await readTableFields(db.table);
  const whereClause = partition ? decayPartitionWhere(partition, fields) : "";
  let useWhere = Boolean(whereClause);

  let decayed = 0;
  let errors = 0;
  let skippedInvalidIds = 0;
  let truncated = false;
  let deadlineHit = false;
  let nextCursorId = null;
  const cursorId = typeof opts.cursorId === "string" ? opts.cursorId : null;
  // 7.12.46: Zeitbudget — jedes Update kostet live 1-2 s, 300 Zeilen duerfen
  // die Konsolidierung nicht sprengen. Nach Ablauf bleibt der Cursor auf der
  // letzten verarbeiteten Zeile, der Rest folgt in der naechsten Nacht.
  const deadlineAt = Number.isFinite(Number(opts.deadlineMs)) && Number(opts.deadlineMs) > 0 ? Date.now() + Number(opts.deadlineMs) : null;
  const maxValidUpdates = Number.isFinite(Number(maxRows))
    ? Math.max(0, Math.floor(Number(maxRows)))
    : Infinity;
  const now = Date.now();

  try {
    const eligibleRows = [];
    const afterCursorRows = [];
    const wrapRows = [];
    const useBoundedSelection = Number.isFinite(maxValidUpdates);
    let eligibleCount = 0;
    let offset = 0;
    const openScan = () => openRowPages(() => {
      const query = db.table.query();
      return useWhere && typeof query.where === "function" ? query.where(whereClause) : query;
    });
    let nextPage = openScan();
    while (true) {
      if (signal?.aborted) {
        truncated = true;
        break;
      }
      let rows;
      try {
        rows = await nextPage(batchSize);
      } catch (queryError) {
        await waitForTimeoutSettlement(queryError);
        // Ein Where, das die Tabelle nicht versteht, faellt auf den JS-Filter
        // zurueck; eine ACL-Ablehnung ist dagegen endgueltig.
        if (useWhere && offset === 0 && queryError?.code !== "PLUR1BUS_ACL_DENIED") {
          logger?.debug?.(`[dynamics] decay where clause rejected, scanning without pushdown: ${describeError(queryError)}`);
          useWhere = false;
          nextPage = openScan();
          continue;
        }
        throw queryError;
      }
      if (!Array.isArray(rows) || rows.length === 0) break;

      for (const row of rows) {
        if (row.id === "__schema__") continue;
        if (partition && !rowInDecayPartition(row, partition)) continue;
        if (!isValidMemoryId(row.id)) {
          skippedInvalidIds++;
          continue;
        }
        const status = row.status || "active";
        if (status !== "active" || !canUseForAutomation(row)) continue;
        if (isCoreMemory(row)) continue;
        eligibleCount++;
        if (useBoundedSelection) {
          const rowId = String(row.id);
          if (cursorId && rowId <= cursorId) {
            insertSmallestById(wrapRows, row, maxValidUpdates);
          } else {
            insertSmallestById(afterCursorRows, row, maxValidUpdates);
          }
        } else {
          eligibleRows.push(row);
        }
      }

      if (rows.length < batchSize) break;
      offset += rows.length;
    }

    const decayRows = useBoundedSelection
      ? [...afterCursorRows, ...wrapRows].slice(0, maxValidUpdates)
      : eligibleRows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const startIndex = !useBoundedSelection && cursorId
      ? Math.max(0, decayRows.findIndex((row) => String(row.id) > cursorId))
      : 0;
    const normalizedStartIndex = startIndex === -1 ? 0 : startIndex;
    const maxAttempts = Math.min(maxValidUpdates, decayRows.length);
    truncated = maxAttempts < eligibleCount;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (signal?.aborted) {
        truncated = true;
        break;
      }
      if (deadlineAt !== null && Date.now() >= deadlineAt) {
        truncated = true;
        deadlineHit = true;
        break;
      }
      const row = decayRows[(normalizedStartIndex + attempt) % decayRows.length];

      try {
        await withMemoryWriteLock(db.writeKey ? [db.writeKey(row.id)] : [], async () => {
          const current = !dryRun && db.getById ? await db.getById(row.id) : row;
          if (!current || signal?.aborted || (partition && !rowInDecayPartition(current, partition))
              || (current.status || "active") !== "active" || !canUseForAutomation(current) || isCoreMemory(current)
              || Number(current.lastDynamicsAt) > now || Number(current.lastStrengthenedAt) > now) return;
          if (!dryRun) await db.update(row.id, applyDailyDecay(current, now), { signal });
          decayed++;
        });
      } catch (err) {
        if (await committedAfterTimeout(err, row.id)) decayed++;
        else {
          errors++;
          logger?.warn?.(`[dynamics] failed to decay memory ${row.id}: ${describeError(err)}`);
        }
      }
      nextCursorId = row.id;
    }
  } catch (err) {
    await waitForTimeoutSettlement(err);
    errors++;
    logger?.error?.(`[dynamics] failed to fetch rows for decay: ${describeError(err)}`);
  }

  return { decayed, errors, skippedInvalidIds, truncated, deadlineHit, cursorId, nextCursorId, dryRun };
}

/**
 * 7.12.47: Decay als EIN Update-Statement statt je Zeile.
 *
 * Bis 7.12.46 lief der Decay Zeile fuer Zeile (`db.update(id, patch)` = ein
 * LanceDB-Commit je Zeile, live 0,6-1,5 s): mit Deckel 300 und 120 s Budget
 * schaffte main ~80 Zeilen je Nacht, ein Durchgang ueber 9385 Zeilen haette
 * vier Monate gedauert. LanceDB kann `update({ where, valuesSql })` mit
 * SQL-Ausdruecken — dieselbe Vergessenskurve S = S0 * 0.5^(elapsed/halfLife)
 * in einem Commit. Ohne CASE (in Lance nicht erlaubt): GREATEST(0, elapsed)
 * laesst Zeilen mit Zeitstempel in der Zukunft unveraendert (0.5^0 = 1),
 * COALESCE(..., now) faengt fehlende Zeitstempel ab. Ausgeschlossen wie im
 * Zeilenpfad: fremde Partition, nicht-aktive, Kern-Erinnerungen (memoryClass
 * core / neverForget), Nicht-UUID-IDs (Dokument-Fakten mit Hash-IDs).
 */
export function buildBatchDecaySql({ partition = null, fields = null, now = Date.now() } = {}) {
  const has = (name) => !fields || fields.has(name);
  const nowMs = Math.floor(Number(now));
  // Alles explizit DOUBLE: gemischte Int64/Float64-Vergleiche (NULLIF, =)
  // lehnt DataFusion ab, SIGN/CASE kennt Lance nicht. Juengster gueltiger
  // Zeitstempel = Maximum der drei Spalten (lastDynamicsAt ≥ lastStrengthenedAt
  // ≥ createdAt, wenn gesetzt). Sind alle 0/NULL, ist der Abstand riesig und
  // die Staerke faellt auf 0,01 — genau wie im Zeilenpfad (firstValidTimestamp
  // liefert 0). Zeitstempel in der Zukunft: GREATEST(0, …) → unveraendert.
  const dbl = (column) => `CAST(COALESCE(${column}, 0) AS DOUBLE)`;
  const tsColumns = ["lastDynamicsAt", "lastStrengthenedAt", "createdAt"].filter(has).map(dbl);
  const ts = tsColumns.length > 1 ? `GREATEST(${tsColumns.join(", ")})` : (tsColumns[0] || "0.0");
  const elapsed = `GREATEST(0.0, ${nowMs}.0 - ${ts})`;
  const halfLife = has("halfLifeDays") ? "GREATEST(1.0, CAST(COALESCE(halfLifeDays, 30) AS DOUBLE))" : "30.0";
  const s0 = has("memoryStrength") ? "LEAST(1.0, GREATEST(0.01, CAST(COALESCE(memoryStrength, 1.0) AS DOUBLE)))" : "1.0";
  const strength = `LEAST(1.0, GREATEST(0.01, ${s0} * power(0.5, ${elapsed} / (${halfLife} * 86400000.0))))`;

  const normalized = normalizeDecayPartition(partition);
  const clauses = [];
  const partitionWhere = normalized ? decayPartitionWhere(normalized, fields) : "";
  if (partitionWhere) clauses.push(`(${partitionWhere})`);
  if (has("status")) clauses.push("(status IS NULL OR status = 'active' OR status = '')");
  const review = criticalRecallClause(fields);
  if (review) clauses.push(review);
  if (fields?.has("epistemicStatus")) clauses.push("(epistemicStatus IS NULL OR epistemicStatus NOT IN ('disputed', 'invalidated'))");
  if (has("memoryClass")) clauses.push("(memoryClass IS NULL OR memoryClass <> 'core')");
  if (has("neverForget")) {
    // Spaltentyp entscheidet ueber das Literal: Int64 (live) vs. Boolean —
    // ein Boolean-Literal auf einer Zahlenspalte lehnt DataFusion ab.
    const type = fields instanceof Map ? String(fields.get("neverForget") || "") : "";
    clauses.push(/bool/i.test(type) ? "(neverForget IS NULL OR neverForget = false)" : "(neverForget IS NULL OR neverForget = 0)");
  }
  clauses.push("id LIKE '________-____-____-____-____________'");
  clauses.push("id <> '__schema__'");
  return {
    where: clauses.join(" AND "),
    valuesSql: { memoryStrength: strength, lastDynamicsAt: String(nowMs) },
    now: nowMs,
  };
}

const BATCH_DECAY_ACL_COLUMNS = ["id", "scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "ownerUserId", "status"];
// Every statement scans the whole table, so keep their number small.
const BATCH_DECAY_CHUNK = 4096;

// Lance parses "a + b + c" recursively; thousands of flat terms overflow its stack.
function balancedSum(terms) {
  if (terms.length === 1) return terms[0];
  const half = terms.length >> 1;
  return `(${balancedSum(terms.slice(0, half))} + ${balancedSum(terms.slice(half))})`;
}

/**
 * Fuehrt den Batch-Decay aus. Wirft, wenn er nicht moeglich ist — der Aufrufer
 * faellt dann auf den Zeilenpfad (applyDailyDecayToAll) zurueck. Scheitert ein
 * Statement, bleiben die vorigen gueltig: errors 1, truncated true.
 * @returns {Promise<{mode:"batch", decayed:number, errors:number, skippedInvalidIds?:number, truncated:boolean, deadlineHit?:boolean, ms:number, dryRun:boolean}>}
 */
export async function applyDailyDecayBatch(db, opts = {}) {
  const { logger = DEFAULT_LOGGER, dryRun = false, now = Date.now(), signal = null } = opts;
  if (!db?.table?.query || typeof db.table.update !== "function") {
    throw new Error("batch decay unavailable: table.update missing");
  }
  const throwIfAborted = () => {
    if (signal?.aborted) throw signal.reason ?? new Error("batch decay aborted");
  };
  throwIfAborted();
  let fields = null;
  try {
    const schema = typeof db.table.schema === "function" ? await db.table.schema() : null;
    // Map Name → Typ (String), damit buildBatchDecaySql Literale typgerecht waehlt.
    if (schema?.fields) fields = new Map(schema.fields.map((f) => [f.name, String(f.type?.toString?.() ?? f.type ?? "")]));
  } catch (error) {
    await waitForTimeoutSettlement(error);
    throw error;
  }
  throwIfAborted();
  const partition = normalizeDecayPartition(opts.partition);
  const sql = buildBatchDecaySql({ partition, fields, now });
  if (partition && !decayPartitionWhere(partition, fields)) {
    throw new Error("batch decay unavailable: partition not expressible as where clause");
  }
  const startedAt = Date.now();
  // Read only access checks and curve inputs. Never load text or vectors.
  const inputs = ["memoryStrength", "halfLifeDays", "lastDynamicsAt", "lastStrengthenedAt", "createdAt"];
  const columns = [...BATCH_DECAY_ACL_COLUMNS, ...inputs].filter(c => !fields || fields.has(c));
  let countQuery = db.table.query().where(sql.where);
  if (typeof countQuery.select === "function") countQuery = countQuery.select(columns);
  // Materialize a single projected snapshot before the first update.
  // Paging a changing predicate would skip rows already shifted forward.
  const snapshot = await countQuery.toArray();
  // No write can address one of two rows with the same ID. Leave them out, or
  // a single pair would hold up the decay of the whole partition.
  const seen = new Set();
  const unwritable = new Set();
  for (const { id } of snapshot) {
    if (!isValidMemoryId(id) || seen.has(id)) unwritable.add(id);
    seen.add(id);
  }
  if (unwritable.size) logger?.info?.(`[dynamics] batch decay skipped ids=${unwritable.size}`);
  const matching = snapshot.filter(row => !unwritable.has(row.id)
    && !(Number(row.lastDynamicsAt) > now || Number(row.lastStrengthenedAt) > now));
  throwIfAborted();
  let decayed = matching.length;
  if (!dryRun && decayed > 0) {
    // Lance may evaluate assignments in either order. Take the decay factors
    // from the snapshot, so that one commit can set both values.
    // A row still matches while nothing its factor depends on has changed. One
    // key per row keeps that check a hash lookup; a term per row would compare
    // every table row with the whole chunk, in every statement.
    const keyInputs = inputs.filter(col => col !== "memoryStrength" && columns.includes(col));
    // Whole numbers look the same in SQL and JS. A half-life has fractions.
    // TRY_CAST: a NaN in some other row must not fail the statement.
    const keyScale = col => col === "halfLifeDays" ? 1_000_000 : 1;
    const keySql = `concat(id${keyInputs.map(col => `, ':', CAST(TRY_CAST(${col} * ${keyScale(col)}.0 AS BIGINT) AS STRING)`).join("")})`;
    const strengthSql = "LEAST(1.0, GREATEST(0.01, CAST(COALESCE(memoryStrength, 1.0) AS DOUBLE)))";
    let committed = 0;
    for (let offset = 0; offset < matching.length; offset += BATCH_DECAY_CHUNK) {
      const chunk = matching.slice(offset, offset + BATCH_DECAY_CHUNK);
      const factors = [];
      const keys = [];
      for (const row of chunk) {
        if (inputs.some(col => row[col] != null && !Number.isFinite(Number(row[col])))) throw new Error("invalid decay input");
        // Lance SQL lacks CASE. Exactly one UUID matches each guarded row.
        factors.push(`CAST(id = ${sqlLiteral(row.id)} AS INT) * ${computeDecayedStrength({ ...row, memoryStrength: 1 }, now)}`);
        // concat() skips NULL, as the empty string does here.
        keys.push(sqlLiteral([row.id, ...keyInputs.map(col => row[col] == null ? "" : BigInt(Math.trunc(Number(row[col]) * keyScale(col))))].join(":")));
      }
      try {
        throwIfAborted();
        const result = await db.table.update({
          where: `(${sql.where}) AND ${keySql} IN (${keys.join(", ")})`,
          valuesSql: {
            memoryStrength: `LEAST(1.0, GREATEST(0.01, ${strengthSql} * ${balancedSum(factors)}))`,
            lastDynamicsAt: sql.valuesSql.lastDynamicsAt,
          },
        }, { signal });
        committed += Number(result?.rowsUpdated ?? chunk.length);
      } catch (err) {
        await waitForTimeoutSettlement(err);
        logger?.warn?.(`[dynamics] batch decay interrupted rows=${committed}: ${describeError(err)}`);
        return { mode: "batch", decayed: committed, errors: 1, truncated: true, ms: Date.now() - startedAt, dryRun };
      }
    }
    decayed = committed;
  }
  const ms = Date.now() - startedAt;
  logger?.info?.(`[dynamics] batch decay ${dryRun ? "(dry-run) " : ""}rows=${decayed} ms=${ms}`);
  return { mode: "batch", decayed, errors: 0, skippedInvalidIds: unwritable.size, truncated: false, deadlineHit: false, ms, dryRun };
}

function insertSmallestById(rows, row, limit) {
  if (!Number.isFinite(limit) || limit <= 0) return;
  rows.push(row);
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  if (rows.length > limit) rows.pop();
}

function matchesLedgerScope(entry, agentId, workspaceKey) {
  if (agentId && entry.agentId !== agentId) return false;
  if (workspaceKey && entry.workspaceKey !== workspaceKey) return false;
  return true;
}

function ledgerTimestamp(entry) {
  const direct = Number(entry?.timestamp);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const parsed = Number(new Date(entry?.createdAt || 0));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function ledgerEntryKey(entry) {
  if (entry?.id) return String(entry.id);
  const selectedIds = Array.isArray(entry?.selectedIds) ? entry.selectedIds.join(",") : "";
  return `${ledgerTimestamp(entry)}:${selectedIds}`;
}

function ledgerStateKey(agentId, workspaceKey) {
  return `${agentId || "all"}:${workspaceKey || "all"}`;
}

function readRunState(neoStore) {
  if (!neoStore || typeof neoStore.readRunState !== "function") return {};
  try {
    return neoStore.readRunState() || {};
  } catch {
    return {};
  }
}

function getLedgerWatermark(neoStore, agentId, workspaceKey) {
  return getLedgerWatermarkFromState(readRunState(neoStore), ledgerStateKey(agentId, workspaceKey));
}

function getLedgerWatermarkFromState(state, stateKey) {
  return Number(state?.memoryDynamics?.[stateKey]?.lastRetrievalLedgerProcessedAt || 0);
}

function getPendingLedgerEntryFromState(state, stateKey) {
  const pending = state?.memoryDynamics?.[stateKey]?.pendingRetrievalLedgerEntry;
  if (!pending || typeof pending !== "object") return null;
  const entryKey = String(pending.entryKey || "");
  const timestamp = Number(pending.timestamp || 0);
  const nextSelectedIndex = Number(pending.nextSelectedIndex || 0);
  if (!entryKey || !Number.isFinite(timestamp) || timestamp <= 0) return null;
  return {
    entryKey,
    timestamp,
    nextSelectedIndex: Number.isFinite(nextSelectedIndex) && nextSelectedIndex > 0
      ? Math.floor(nextSelectedIndex)
      : 0,
  };
}

function writeLedgerProgress(neoStore, state, stateKey, { watermark, completedAtWatermark, partialReinforcements, pendingEntry, pendingReinforcements, sharedRows, deferred, db, completedFeedback }) {
  if (!neoStore) return;
  const apply = (current) => {
    // Workspace and private rows share a journal per physical store. Settle older intents for
    // these rows atomically with the new intent, before changing any counts.
    if (sharedRows) {
      for (const [key, progress] of Object.entries(current.memoryDynamics || {})) {
        if (key === stateKey) continue;
        for (const intent of progress.pendingReinforcements || []) {
          if (intent.committed === undefined && sharedRows.has(intent.id)) {
            intent.committed = reinforcementCommitted(sharedRows.get(intent.id), intent, db);
          }
        }
      }
    }
    const previous = current.memoryDynamics?.[stateKey] || {};
    const nextEntry = {
      ...previous,
      lastRetrievalLedgerProcessedAt: watermark,
      completedAtWatermark,
      partialReinforcements,
    };
    if (completedFeedback?.length) {
      const completed = new Set(completedFeedback);
      nextEntry.feedbackQueue = (previous.feedbackQueue ?? []).filter(entry => !completed.has(entry.id));
      nextEntry.completedFeedback = [...(previous.completedFeedback ?? []), ...completed].slice(-LEDGER_TAIL_LIMIT);
    }
    if (deferred?.size) nextEntry.deferredReinforcements = [...deferred];
    else if (deferred) delete nextEntry.deferredReinforcements;
    if (pendingReinforcements?.length) nextEntry.pendingReinforcements = pendingReinforcements;
    else delete nextEntry.pendingReinforcements;
    if (pendingEntry) {
      nextEntry.pendingRetrievalLedgerEntry = pendingEntry;
    } else {
      delete nextEntry.pendingRetrievalLedgerEntry;
    }
    return {
      ...current,
      memoryDynamics: {
        ...(current.memoryDynamics || {}),
        [stateKey]: nextEntry,
      },
    };
  };
  if (typeof neoStore.updateRunState === "function") {
    return writeNeoPatiently(neoStore, "updateRunState", apply);
  }
  if (typeof neoStore.writeRunState === "function") {
    return neoStore.writeRunState(apply(state));
  }
}
