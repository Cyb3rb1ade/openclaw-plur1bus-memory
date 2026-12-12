import { identityId } from "../providers/embedding-identity.js";
import { performance } from "node:perf_hooks";

import { embeddingTextForStoredMode, isContextualEmbeddingMode } from "../embedding-text.js";
import { stableNonVectorRowHash } from "./lance-backend.js";
import { createReembeddingPlan } from "./planner.js";
import {
  verifyMigrationConfirmation,
  verifyMigrationConfirmationBinding,
} from "./confirmation.js";

const DEFAULT_LIMITS = Object.freeze({
  // CPU-backed Transformers inference runs on the Gateway event loop. Keep a
  // single batch below OpenClaw's liveness window so status polling and the
  // operator WebSocket remain responsive during a migration.
  batchSize: 8,
  concurrency: 1,
  // One real provider batch can consume most of the Gateway liveness window.
  // Every further durable batch therefore requires an explicit resume RPC.
  maxBatchesPerOperation: 1,
  maxCalls: 100_000,
  maxBytes: 4 * 1024 * 1024 * 1024,
  deadlineMs: 60 * 60 * 1000,
});

function normalizeLimits(input = {}) {
  const limits = { ...DEFAULT_LIMITS, ...input };
  for (const [name, maximum] of [
    ["batchSize", 1_000],
    ["concurrency", 8],
    ["maxBatchesPerOperation", 1],
    ["maxCalls", 1_000_000],
    ["maxBytes", Number.MAX_SAFE_INTEGER],
    ["deadlineMs", 24 * 60 * 60 * 1000],
  ]) {
    if (!Number.isSafeInteger(limits[name]) || limits[name] < 1 || limits[name] > maximum) {
      throw new Error(`invalid reembedding limit: ${name}`);
    }
  }
  return Object.freeze(limits);
}

function cursorFor(record) {
  const cursor = record.cursor || {};
  return {
    tableIndex: Number.isSafeInteger(cursor.tableIndex) ? cursor.tableIndex : 0,
    offset: Number.isSafeInteger(cursor.offset) ? cursor.offset : 0,
    completedRows: Number.isSafeInteger(cursor.completedRows) ? cursor.completedRows : 0,
    providerCalls: Number.isSafeInteger(cursor.providerCalls) ? cursor.providerCalls : 0,
    bytes: Number.isSafeInteger(cursor.bytes) ? cursor.bytes : 0,
  };
}

function vectorValue(row) {
  if (Array.isArray(row?.vector)) return row.vector;
  if (ArrayBuffer.isView(row?.vector)) return Array.from(row.vector);
  if (row?.vector && typeof row.vector.toArray === "function") return Array.from(row.vector.toArray());
  return row?.vector;
}

function compareReadBack(sourceRows, targetRows, dimensions) {
  if (sourceRows.length !== targetRows.length) throw new Error("target readback row count mismatch");
  const targets = new Map(targetRows.map((row) => [row.id, row]));
  for (const source of sourceRows) {
    const target = targets.get(source.id);
    if (!target) throw new Error(`target readback missing row: ${source.id}`);
    if (stableNonVectorRowHash(source) !== stableNonVectorRowHash(target)) {
      throw new Error(`target readback metadata mismatch: ${source.id}`);
    }
    const vector = vectorValue(target);
    if (!Array.isArray(vector) || vector.length !== dimensions || vector.some((value) => !Number.isFinite(value))) {
      throw new Error(`target readback vector mismatch: ${source.id}`);
    }
  }
}

function policySnapshotId(value) {
  return value === undefined ? null : JSON.stringify(value);
}

/** Coordinate bounded, durable copy/readback/validation work. */
export function createReembeddingCoordinator({
  stateStore,
  backend,
  createTargetProvider,
  plannerDependencies = {},
  readPolicySnapshot,
  afterTargetWrite,
  runValidationProbes,
  egressGate = null,
  rowEmbedders = {},
  limits: rawLimits,
} = {}) {
  if (!stateStore || typeof stateStore.create !== "function" || typeof stateStore.transition !== "function") {
    throw new Error("reembedding state store is required");
  }
  if (!backend || typeof backend.inventoryActiveGeneration !== "function") throw new Error("reembedding backend is required");
  if (typeof createTargetProvider !== "function") throw new Error("target embedding provider factory is required");
  if (typeof runValidationProbes !== "function") throw new Error("reembedding validation probe capability is required");
  const limits = normalizeLimits(rawLimits);
  const now = typeof plannerDependencies.now === "function" ? plannerDependencies.now : Date.now;
  const monotonicNow = typeof plannerDependencies.monotonicNow === "function" ? plannerDependencies.monotonicNow : () => performance.now();
  let activeOperation = null;
  let shuttingDown = false;
  let provider = null;
  let providerPlanDigest = null;

  const exclusive = async (operation) => {
    if (shuttingDown) throw new Error("reembedding coordinator is shutting down");
    if (activeOperation) throw new Error("another reembedding coordinator operation is active");
    const promise = Promise.resolve().then(operation);
    activeOperation = promise;
    try {
      return await promise;
    } finally {
      if (activeOperation === promise) activeOperation = null;
    }
  };

  const assertSourceVersions = async (record) => {
    const inventory = await backend.inventoryActiveGeneration();
    if (!Array.isArray(inventory) || inventory.length !== 1 || inventory[0].generation !== record.source.generation) {
      throw new Error("reembedding source generation drift");
    }
    if ((inventory[0].configRevision ?? null) !== (record.source.configRevision ?? null)) {
      throw new Error("reembedding source config revision drift");
    }
    const actual = new Map(inventory[0].tables.map((table) => [table.tableId, String(table.version)]));
    for (const table of record.source.tables) {
      if (actual.get(table.tableId) !== String(table.version)) {
        throw new Error(`reembedding source version drift: ${table.tableId}`);
      }
    }
    if (typeof readPolicySnapshot === "function") {
      const current = policySnapshotId(await readPolicySnapshot());
      if (current !== (record.policyRevision ?? null)) throw new Error("reembedding workspace policy changed; explicit resume required");
    }
  };

  // 7.27.0: identity checks without the per-table version pin (the copy driver
  // follows source changes by delta passes instead of failing on them).
  const assertSourceIdentity = async (record, inventory) => {
    const current = inventory ?? await backend.inventoryActiveGeneration();
    if (!Array.isArray(current) || current.length !== 1 || current[0].generation !== record.source.generation) {
      throw new Error("reembedding source generation drift");
    }
    if ((current[0].configRevision ?? null) !== (record.source.configRevision ?? null)) {
      throw new Error("reembedding source config revision drift");
    }
    if (typeof readPolicySnapshot === "function") {
      const policy = policySnapshotId(await readPolicySnapshot());
      if (policy !== (record.policyRevision ?? null)) throw new Error("reembedding workspace policy changed; explicit resume required");
    }
    return current[0];
  };

  const stopHooks = new Set();

  const targetProvider = async (record) => {
    // 7.27.0: an own address needs its egress acknowledgement before any provider is created for it.
    egressGate?.assert(record.target.fingerprint, "the copy, validation and switch probes");
    if (provider && providerPlanDigest !== record.planDigest) {
      const staleProvider = provider;
      await staleProvider.shutdown?.();
      provider = null;
      providerPlanDigest = null;
    }
    if (!provider) {
      const candidate = await createTargetProvider({
        fingerprint: record.target.fingerprint,
        secretRef: record.target.secretRef,
      });
      if (!candidate || (typeof candidate.embedBatch !== "function" && typeof candidate.embedPassage !== "function" && typeof candidate.embed !== "function" && typeof candidate.embedMedia !== "function")) {
        const validationError = new Error("target embedding provider is invalid");
        try {
          await candidate?.shutdown?.();
        } catch (cleanupError) {
          throw new AggregateError(
            [validationError, cleanupError],
            "invalid target embedding provider cleanup failed",
          );
        }
        throw validationError;
      }
      provider = candidate;
      providerPlanDigest = record.planDigest;
    }
    if (providerPlanDigest !== record.planDigest) {
      throw new Error("target embedding provider is invalid");
    }
    return provider;
  };

  const embedRows = async (record, rows) => {
    const currentProvider = await targetProvider(record);
    // 7.27.0: the media space embeds from the blob copy, not from `row.text`; its embedder is injected (lib/media/reembed.js).
    if (record.space === "media") {
      const mediaEmbedder = rowEmbedders?.media;
      if (typeof mediaEmbedder !== "function") throw new Error("no row embedder for the media space");
      return mediaEmbedder({ record, rows, provider: currentProvider });
    }
    // 7.20.10: nach dem gespeicherten embeddingTextMode einbetten (clean-v1 →
    // bereinigter Text). Die Spalte selbst bleibt unverändert: sie geht in
    // stableNonVectorRowHash ein, und die Zielzeile soll weiter stimmen.
    // 7.25.3: Zeilen mit contextual-Etikett werden mit ihrem gespeicherten
    // Kontextkopf eingebettet. Fehlt er (7.24.0 bis 7.25.2 schrieben ihn
    // nicht), lässt er sich nicht rekonstruieren: das Etikett wird auf den
    // Nicht-Kontext-Modus herabgestuft, damit Etikett und Vektor passen.
    const inputs = rows.map((row) => {
      if (typeof row.text !== "string") throw new Error(`source row text is invalid: ${row.id}`);
      return embeddingTextForStoredMode(row.text, row.embeddingTextMode, { contextHeader: row.embeddingContextHeader });
    });
    const texts = inputs.map((input) => input.text);
    let vectors;
    if (typeof currentProvider.embedBatch === "function") {
      vectors = await currentProvider.embedBatch(texts, 3, { purpose: "reembedding" });
    } else {
      vectors = await Promise.all(texts.map((text) => (
        typeof currentProvider.embedPassage === "function"
          ? currentProvider.embedPassage(text, { purpose: "reembedding" })
          : currentProvider.embed(text, { purpose: "reembedding" })
      )));
    }
    if (!Array.isArray(vectors) || vectors.length !== rows.length) throw new Error("target embedding batch result mismatch");
    return rows.map((row, index) => ({
      ...row,
      vector: vectorValue({ vector: vectors[index] }),
      ...(isContextualEmbeddingMode(row.embeddingTextMode) && inputs[index].mode !== row.embeddingTextMode
        ? { embeddingTextMode: inputs[index].mode }
        : {}),
    }));
  };

  const ensureTarget = async (record) => {
    if (record.receipts?.targetCreated === true) return record;
    try {
      await backend.createQuarantinedGeneration({
        generation: record.target.generation,
        fingerprintId: record.target.fingerprintId,
        dimensions: record.target.fingerprint.dimensions,
        identity: record.target.identity,
        tables: record.source.tables,
        space: record.space ?? "text",
      });
    } catch (error) {
      if (!/already exists/i.test(String(error?.message)) || typeof backend.describeGeneration !== "function") throw error;
      const existing = await backend.describeGeneration(record.target.generation);
      if (
        !existing
        || existing.generation !== record.target.generation
        || existing.dimensions !== record.target.fingerprint.dimensions
        || (existing.fingerprintId && existing.fingerprintId !== record.target.fingerprintId)
        || (existing.identity && record.target.identity && identityId(existing.identity) !== identityId(record.target.identity))
      ) throw new Error("existing target generation does not match the migration plan");
    }
    return stateStore.update(record.id, {
      expectedRevision: record.revision,
      expectedState: "running",
      patch: { receipts: { ...(record.receipts || {}), targetCreated: true } },
    });
  };

  const runBatches = async (initialRecord, token) => {
    if (!verifyMigrationConfirmationBinding(token, initialRecord.confirmation)) {
      throw new Error("invalid or expired reembedding confirmation");
    }
    let record = initialRecord;
    if (record.receipts?.copy) throw new Error("reembedding migration is driver-managed; use the copy driver");
    await assertSourceVersions(record);
    record = await ensureTarget(record);
    const startedAt = monotonicNow();
    let cursor = cursorFor(record);
    let completedBatches = 0;
    for (let tableIndex = cursor.tableIndex; tableIndex < record.source.tables.length; tableIndex += 1) {
      const table = record.source.tables[tableIndex];
      let offset = tableIndex === cursor.tableIndex ? cursor.offset : 0;
      while (offset < table.rowCount) {
        if (monotonicNow() - startedAt > limits.deadlineMs) throw new Error("reembedding deadline exceeded");
        await assertSourceVersions(record);
        const rows = await backend.readSourceBatch(table.tableId, { offset, limit: limits.batchSize });
        if (!Array.isArray(rows) || rows.length === 0) throw new Error(`source batch ended before inventory count: ${table.tableId}`);
        if (cursor.providerCalls + 1 > limits.maxCalls) throw new Error("reembedding provider call budget exceeded");
        const batchBytes = Buffer.byteLength(JSON.stringify(rows));
        if (cursor.bytes + batchBytes > limits.maxBytes) throw new Error("reembedding byte budget exceeded");
        const migratedRows = await embedRows(record, rows);
        await backend.writeTargetBatch(record.target.generation, table.tableId, migratedRows);
        await afterTargetWrite?.({ record, table, rows: migratedRows });
        const readBack = await backend.readBackTargetRows(
          record.target.generation,
          table.tableId,
          rows.map((row) => row.id),
        );
        compareReadBack(rows, readBack, record.target.fingerprint.dimensions);
        offset += rows.length;
        cursor = {
          tableIndex,
          offset,
          completedRows: cursor.completedRows + rows.length,
          providerCalls: cursor.providerCalls + 1,
          bytes: cursor.bytes + batchBytes,
        };
        if (offset >= table.rowCount) cursor = { ...cursor, tableIndex: tableIndex + 1, offset: 0 };
        record = await stateStore.update(record.id, {
          expectedRevision: record.revision,
          expectedState: "running",
          patch: { cursor },
        });
        completedBatches += 1;
        if (
          completedBatches >= limits.maxBatchesPerOperation
          && cursor.tableIndex < record.source.tables.length
        ) return record;
      }
    }
    return stateStore.transition(record.id, "running", "validating", {
      expectedRevision: record.revision,
      patch: { cursor },
    });
  };

  const plan = (request) => exclusive(async () => {
    egressGate?.assert(request?.target?.fingerprint, "planning");
    const result = await createReembeddingPlan(request, {
      ...plannerDependencies,
      inventoryActiveGeneration: backend.inventoryActiveGeneration,
    });
    const policyRevision = typeof readPolicySnapshot === "function"
      ? policySnapshotId(await readPolicySnapshot())
      : null;
    const record = await stateStore.create({
      id: result.plan.id,
      state: "planned",
      planDigest: result.planDigest,
      confirmation: result.confirmation.persisted,
      source: result.plan.source,
      target: result.plan.target,
      cursor: cursorFor({}),
      receipts: { targetCreated: false, ...(result.plan.media ? { media: result.plan.media } : {}) },
      policyRevision,
      ...(result.plan.space !== "text" ? { space: result.plan.space } : {}),
    });
    return { ...result, record };
  });

  // 7.27.0: the same plan (including the provider probe) without a state record and without a usable token.
  const planPreview = (request) => exclusive(async () => {
    egressGate?.assert(request?.target?.fingerprint, "planning (the provider probe)");
    const result = await createReembeddingPlan(request, {
      ...plannerDependencies,
      inventoryActiveGeneration: backend.inventoryActiveGeneration,
    });
    return { plan: result.plan, planDigest: result.planDigest, dryRun: true };
  });

  const apply = ({ id, token } = {}) => exclusive(async () => {
    let record = stateStore.get(id);
    if (!record) throw new Error("reembedding migration not found");
    if (record.space === "media") throw Object.assign(new Error("media migrations run through the copy driver"), { code: "media_requires_driver" });
    const validConfirmation = record.state === "planned"
      ? verifyMigrationConfirmation(token, record.confirmation, now())
      : verifyMigrationConfirmationBinding(token, record.confirmation);
    if (!validConfirmation) throw new Error("invalid or expired reembedding confirmation");
    if (record.state === "planned") {
      record = await stateStore.transition(id, "planned", "confirmed", { expectedRevision: record.revision });
    }
    if (record.state === "confirmed") {
      record = await stateStore.transition(id, "confirmed", "running", {
        expectedRevision: record.revision,
        patch: { cursor: cursorFor(record), receipts: { ...(record.receipts || {}), targetCreated: false } },
      });
    }
    if (record.state !== "running") throw new Error(`reembedding apply requires planned, confirmed, or running state; found ${record.state}`);
    return runBatches(record, token);
  });

  const resume = ({ id, token } = {}) => exclusive(async () => {
    const record = stateStore.get(id);
    if (!record) throw new Error("reembedding migration not found");
    if (record.space === "media") throw Object.assign(new Error("media migrations run through the copy driver"), { code: "media_requires_driver" });
    if (!verifyMigrationConfirmationBinding(token, record.confirmation)) {
      throw new Error("invalid or expired reembedding confirmation");
    }
    if (record.state === "validating") return record;
    if (record.state !== "running") throw new Error(`reembedding resume requires running state; found ${record.state}`);
    return runBatches(record, token);
  });

  const validate = ({ id } = {}) => exclusive(async () => {
    let record = stateStore.get(id);
    if (!record) throw new Error("reembedding migration not found");
    if (record.state !== "validating") throw new Error(`reembedding validate requires validating state; found ${record.state}`);
    if (record.receipts?.copy) {
      // The copy driver follows source changes by delta passes; a hard version pin would always report drift here.
      throw new Error("reembedding migration is driver-managed; resume it with run or validate --catch-up");
    }
    await assertSourceVersions(record);
    const generation = await backend.validateGeneration(record.target.generation);
    const probes = await runValidationProbes({ record, backend, provider: await targetProvider(record) });
    if (!probes || probes.semanticRecall !== true) throw new Error("reembedding semantic recall validation failed");
    record = await stateStore.transition(id, "validating", "ready_to_switch", {
      expectedRevision: record.revision,
      patch: {
        receipts: {
          ...(record.receipts || {}),
          validation: { ...generation, ...probes },
        },
      },
    });
    return record;
  });

  const status = async (id) => stateStore.get(id);
  const shutdown = async () => {
    const errors = [];
    if (shuttingDown && !activeOperation && !provider) return;
    shuttingDown = true;
    for (const hook of stopHooks) {
      try { hook(); } catch (error) { errors.push(error); }
    }
    if (activeOperation) {
      try { await activeOperation; } catch (error) { errors.push(error); }
    }
    try { await provider?.shutdown?.(); } catch (error) { errors.push(error); }
    try { await backend.close?.(); } catch (error) { errors.push(error); }
    provider = null;
    providerPlanDigest = null;
    if (errors.length) throw new AggregateError(errors, "reembedding coordinator shutdown failed");
  };

  // 7.27.0: building blocks for lib/reembedding/copy-driver.js.
  const driverKit = Object.freeze({
    exclusive,
    embedRows,
    ensureTarget,
    targetProvider,
    assertSourceIdentity,
    onShutdown(hook) { stopHooks.add(hook); return () => stopHooks.delete(hook); },
  });

  return Object.freeze({ plan, planPreview, apply, resume, validate, status, shutdown, driverKit });
}
