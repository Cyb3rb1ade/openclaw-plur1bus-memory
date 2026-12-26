import { tombstoneUniqueRow } from "../../lib/tombstone.js";
import { embeddingIdentity, identityId, identityError } from "../../lib/providers/embedding-identity.js";
/**
 * engine/store/memory-db.js — the per-agent LanceDB store (`MemoryDB`) and the epistemic-status / valid-time write helpers.
 *
 * Moved verbatim from index.js (engine extraction, step 9 part 1); index.js
 * imports what the host registration still uses and re-exports the public names.
 */

import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { distanceToScore, withTrueDistances } from "../../lib/score.js";
import { openRowPages } from "../../lib/table-scan.js";
import { normalizeImportanceStatus } from "../../lib/importance-status.js";
import { normalizeEpistemicStatus, transitionEpistemicStatus } from "../../lib/epistemic-status.js";
import { isGraphMemoryLive } from "../../lib/memory-graph.js";
import { canUseForAutomation, criticalRecallClause, isConfirmedValue, isWithheldFromRecall } from "../../lib/critical-review.js";
import { buildValidTimeClosePatch } from "../../lib/valid-time.js";
import { checkAccess } from "../../lib/acl-middleware.js";
import { appendDestructiveOpLog, resolveInside, safeStatus, safeTimestamp, safeUuid, sqlString } from "../../lib/sql-safety.js";
import { hasMessageProvenance, isSourceMessageId } from "../../lib/source-message-id.js";
import { coerceNewWriteEpistemicStatus } from "../../lib/epistemic-capture.js";
import { readEpistemicCutoff } from "../../lib/epistemic-cutoff.js";
import { withInventoryWrite, withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { assertCardWriteAllowed, isContentChangingUpdate, splitAgentDbPath } from "../../lib/tombstone-write-guard.js";
import { isNeoRecordAccessible, neoRevisionTimeMs } from "../../lib/neo-arch.js";
import { TimeoutError, waitForTimeoutSettlement, withTimeout } from "../../lib/with-timeout.js";
import { isAbortError } from "../../lib/abort.js";
import { safeDebug, settleSafeWarning } from "../../lib/safe-logging.js";
import { memoryColumns, ROW_VERSION_FIELDS } from "../../lib/memory-columns.js";
import { MIRROR_SOURCE_FIELDS } from "../../lib/obsidian/memory-note-writer.js";
import { GROUP_SPEAKER_FIELDS, groupSpeakerBody, groupSpeakerFields, groupSpeakerKey, readAddressedToAgent } from "../../lib/group-speaker-context.js";
import { deserializeEmotionalValence } from "../../lib/emotion.js";
import { resolveHalfLifeDays } from "../../lib/memory-dynamics.js";
import { PURGE_THROTTLE_MS, purgeThrottleMap } from "../runtime/debug-log.js";
import { TABLE_NAME } from "../runtime/constants.js";
import { getLanceDB } from "./lancedb-loader.js";
import { describeError, shortHash } from "../../lib/log-redact.js";
import { reportTableWrites } from "../../lib/lancedb-optimize.js";
import { withLineFeeds } from "../../lib/memory-merge-safety.js";
import { isCurrentMemoryRow, keepRowOfId, readRowsOfIds } from "../../lib/recall-pipeline.js";

// ============================================================================
// MemoryDB — pro Agent eine Instanz
// ============================================================================

const REINDEX_WRITE_THRESHOLD = 5000; // Rebuild ANN index every N writes (v6.2.1: increased from 500)
const REINDEX_MIN_ROWS = 256;         // Minimum rows before creating an index
const REINDEX_MIN_INTERVAL_MS = 3600000; // Max 1 reindex per hour (v6.2.1 P0-fix)
const MAX_SUB_VECTORS = 96;
const MAX_DIMENSIONS_PER_SUB_VECTOR = 64;

/**
 * Sub-vectors of the vector index, 0 for none. LanceDB refuses a count that does not divide the dimension
 * (1024, 512 and 256 are no multiples of 96). Each one is stored as a single byte: a dimension without a
 * large enough divisor would leave so little of the vector that the index misses the right rows.
 * Such a table is searched in full instead.
 */
function subVectorCount(dimension) {
  let count = Math.min(MAX_SUB_VECTORS, dimension);
  while (dimension % count !== 0) count--;
  return dimension / count <= MAX_DIMENSIONS_PER_SUB_VECTOR ? count : 0;
}

// Operation-level timeouts for LanceDB calls (P0 Performance-Audit K3).
const LANCEDB_READ_TIMEOUT_MS = 10_000;
const LANCEDB_WRITE_TIMEOUT_MS = 25_000;
// What `mirrorFilter` reads of a row.
const MIRROR_ACCESS_FIELDS = ["scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "ownerUserId", "type", "confirmed"];
const INIT_LATE_HANDLE_KIND = Symbol("MemoryDB.initLateHandleKind");
const MAX_BACKGROUND_LIFECYCLE_ERRORS = 50;

function logMemoryDbDebug(logger, scope, error, dbPath) {
  return safeDebug(logger, scope, error, { agent: basename(dbPath) });
}

// Only capture creates a direct message link. Rewrites detach it; other patches leave it alone.
function patchExistingRow(existing, patch) {
  const values = patch && typeof patch === "object" ? { ...patch } : {};
  delete values.sourceMessageId;
  if ("sourceMessageId" in existing && isContentChangingUpdate(existing, values)) values.sourceMessageId = "";
  return values;
}

function normalizeVectorValue(vector) {
  if (!vector || Array.isArray(vector) || typeof vector !== "object") return vector;
  if (ArrayBuffer.isView(vector)) return Array.from(vector);
  if (Array.isArray(vector.values)) return vector.values.slice();
  if (ArrayBuffer.isView(vector.values)) return Array.from(vector.values);
  if (typeof vector.toArray === "function") {
    const arr = vector.toArray();
    if (Array.isArray(arr)) return arr.slice();
    if (ArrayBuffer.isView(arr)) return Array.from(arr);
    if (arr && typeof arr[Symbol.iterator] === "function") return Array.from(arr);
  }
  if (Number.isInteger(vector.length) && vector.length >= 0 && typeof vector.get === "function") {
    return Array.from({ length: vector.length }, (_, index) => vector.get(index));
  }
  return vector;
}

/**
 * Turn a LanceDB vector (Arrow Vector, typed array or plain array) into a plain array.
 *
 * @param {unknown} vector
 * @returns {number[]|null} The vector, or null when absent or empty.
 */
export function plainScanVector(vector) {
  if (!vector) return null;
  let out = null;
  if (Array.isArray(vector)) out = vector;
  else if (ArrayBuffer.isView(vector)) out = Array.from(vector);
  else if (typeof vector.toArray === "function") out = Array.from(vector.toArray());
  return out && out.length > 0 ? out : null;
}

const EXTRA_FIELD_NAME_RE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const EXTRA_FIELD_VALUE_SQL_RE = /^(?:-?\d+(?:\.\d+)?|true|false|'[^'\\]*')$/;

/**
 * Validate the `extraFields` option of MemoryDB (7.27.0, media space only): columns that exist in a store beyond the text
 * schema. Each field is added by `addColumns` with its `valueSql` default on a fresh and on an existing table alike, and a row
 * written without it gets `sample` (a plain value of the column's type). Without the option the column list is unchanged.
 * @param {unknown} fields Option value; undefined or null mean none.
 * @returns {ReadonlyArray<Readonly<{name: string, valueSql: string, sample: string|number|boolean}>>} Frozen list.
 * @throws {TypeError} For a malformed or duplicate field.
 */
export function normalizeExtraFields(fields) {
  if (fields === undefined || fields === null) return Object.freeze([]);
  if (!Array.isArray(fields)) throw new TypeError("MemoryDB extraFields must be an array");
  const seen = new Set();
  const out = fields.map((field) => {
    const name = field?.name;
    if (typeof name !== "string" || !EXTRA_FIELD_NAME_RE.test(name)) throw new TypeError("MemoryDB extraFields name must be an identifier");
    if (seen.has(name)) throw new TypeError(`MemoryDB extraFields name is duplicated: ${name}`);
    seen.add(name);
    if (typeof field.valueSql !== "string" || !EXTRA_FIELD_VALUE_SQL_RE.test(field.valueSql)) {
      throw new TypeError(`MemoryDB extraFields ${name}: valueSql must be a number, true/false or a plain quoted string`);
    }
    const sample = field.sample;
    const kind = field.valueSql === "true" || field.valueSql === "false" ? "boolean" : field.valueSql.startsWith("'") ? "string" : "number";
    if (typeof sample !== kind) throw new TypeError(`MemoryDB extraFields ${name}: sample must be a ${kind}`);
    return Object.freeze({ name, valueSql: field.valueSql, sample });
  });
  return Object.freeze(out);
}

class MemoryDB {
  /**
   * @param {string} dbPath LanceDB agent path.
   * @param {number} vectorDim Vector dimension.
   * @param {object} [logger] Optional logger.
   * @param {{readOnly?: boolean, pathGuard?: (() => void), directoryCapability?: object|null, secureDirectoryRequired?: boolean, beforeLanceOperation?: ((operation: string, capability: object|null) => void), lancedbProvider?: (() => Promise<object>|object), halfLifeOverrides?: Record<string, number>, extraFields?: ReadonlyArray<{name: string, valueSql: string, sample: string|number|boolean}>}} [options] Non-mutating mode, trusted directory routing, an injectable DB provider for lifecycle tests, the configured recall.halfLifeDaysMap that search() resolves a row's missing halfLifeDays against, and extraFields (7.27.0 media space: columns beyond the text schema, default none; see normalizeExtraFields).
   */
  constructor(dbPath, vectorDim, logger = null, {
    readOnly = false,
    pathGuard = null,
    directoryCapability = null,
    secureDirectoryRequired = false,
    beforeLanceOperation = null,
    lancedbProvider = null,
    halfLifeOverrides = {},
    identity = null,
    registryRoot = null,
    recoverWrites = null,
    sensitivityStore = null,
    writeGate = null,
    onTableWrite = null,
    extraFields = [],
  } = {}) {
    if (writeGate !== null && typeof writeGate !== "function") {
      throw new TypeError("MemoryDB writeGate must be a function");
    }
    this.extraFields = normalizeExtraFields(extraFields);
    if (pathGuard !== null && typeof pathGuard !== "function") {
      throw new TypeError("MemoryDB pathGuard must be a function");
    }
    if (directoryCapability !== null && (
      typeof directoryCapability !== "object"
      || typeof directoryCapability.assertOpen !== "function"
      || typeof directoryCapability.close !== "function"
      || typeof directoryCapability.path !== "string"
    )) {
      throw new TypeError("MemoryDB directoryCapability must be a stable directory capability");
    }
    if (beforeLanceOperation !== null && typeof beforeLanceOperation !== "function") {
      throw new TypeError("MemoryDB beforeLanceOperation must be a function");
    }
    if (lancedbProvider !== null && typeof lancedbProvider !== "function") {
      throw new TypeError("MemoryDB lancedbProvider must be a function");
    }
    this.dbPath = dbPath;
    this.identity = identity ? embeddingIdentity(identity) : null;
    this.vectorDim = this.identity?.dimension ?? vectorDim;
    this.identityStatus = this.identity ? "configured" : "legacy";
    this.logger = logger;
    this.readOnly = readOnly === true;
    this.registryRoot = registryRoot;
    this.sensitivityStore = sensitivityStore;
    this.recoverWrites = recoverWrites;
    this.writeGate = writeGate;
    this.onTableWrite = onTableWrite;
    this.pathGuard = pathGuard;
    this.directoryCapability = directoryCapability;
    this.secureDirectoryRequired = secureDirectoryRequired === true;
    this.beforeLanceOperation = beforeLanceOperation;
    this.lancedbProvider = lancedbProvider;
    this.halfLifeOverrides = halfLifeOverrides && typeof halfLifeOverrides === "object" ? halfLifeOverrides : {};
    this.db = null;
    this.table = null;
    this.initPromise = null;
    this.shutdownPromise = null;
    this.pendingInitSettlements = new Set();
    this.pendingDebugSettlements = new Set();
    this.backgroundDiagnosticErrors = [];
    this.backgroundDiagnosticErrorOverflow = 0;
    this.initCleanupErrors = [];
    this.schemaFieldNames = null;
    this.confirmedIsNumeric = false;
    this.captureSourceIndex = null;
    this._writeCounter = 0;
    this._reindexing = false;
    this._reindexPromise = null;
    this._lastReindexAt = 0;
    // Only ever caches `true` (never `false`), so cross-process writes stay
    // immediately visible under readConsistencyInterval: 0.
    this._hasRowsKnownTrue = false;
    this._scalarIndexesEnsured = false;
    this.isShuttingDown = false;
    this.isShutdown = false;
  }

  async shutdown() {
    if (this.shutdownPromise) return this.shutdownPromise;
    if (this.isShutdown) return;
    this.isShuttingDown = true;
    const shutdownPromise = (async () => {
      const errors = [];
      const activeInit = this.initPromise;
      if (activeInit) {
        try {
          await activeInit;
        } catch (error) {
          errors.push(error);
          const logged = logMemoryDbDebug(this.logger, "MemoryDB.shutdown.activeInit", error, this.dbPath);
          const loggingOutcome = await settleSafeWarning(logged);
          if (!loggingOutcome.ok) errors.push(loggingOutcome.error);
        }
      }
      const activeReindex = this._reindexPromise;
      if (activeReindex) {
        try {
          await activeReindex;
        } catch (error) {
          errors.push(error);
          const logged = logMemoryDbDebug(this.logger, "MemoryDB.shutdown.activeReindex", error, this.dbPath);
          const loggingOutcome = await settleSafeWarning(logged);
          if (!loggingOutcome.ok) errors.push(loggingOutcome.error);
        }
      }
      await this._drainPendingInitSettlements("shutdown");
      await this._drainPendingDebugSettlements();
      errors.push(...this._drainMemoryDbDiagnosticErrors());
      errors.push(...this.initCleanupErrors);
      this.initCleanupErrors = [];
      errors.push(...await this._closeHandles("shutdown"));
      try {
        this.directoryCapability?.close();
      } catch (error) {
        errors.push(error);
      } finally {
        this.directoryCapability = null;
      }
      this.initPromise = null;
      this.isShutdown = true;
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `MemoryDB shutdown failed for ${this.dbPath} (${errors.length} lifecycle error${errors.length === 1 ? "" : "s"})`,
        );
      }
    })();
    this.shutdownPromise = shutdownPromise;
    try {
      return await shutdownPromise;
    } finally {
      this.isShuttingDown = false;
      if (this.shutdownPromise === shutdownPromise) this.shutdownPromise = null;
    }
  }

  async _acquireInitHandle(promise, label, kind, readOnly = this.readOnly) {
    try {
      return readOnly
        ? await this._read(promise, label)
        : await this._write(promise, label);
    } catch (error) {
      if (error instanceof TimeoutError && error.settlement) {
        error[INIT_LATE_HANDLE_KIND] = kind;
      }
      throw error;
    }
  }

  async _cleanupTimedOutInitHandles({
    rawStatus,
    rawValue,
    lateHandleKind,
    table,
    db,
  }) {
    const errors = [];
    const tables = new Set(table ? [table] : []);
    const connections = new Set(db ? [db] : []);
    let createdTable = null;

    if (rawStatus === "fulfilled") {
      if (lateHandleKind === "connection" && rawValue) connections.add(rawValue);
      if (lateHandleKind === "table" && rawValue) tables.add(rawValue);
      if (lateHandleKind === "created-table" && rawValue) {
        createdTable = rawValue;
        tables.add(rawValue);
      }
    }

    if (lateHandleKind === "created-table") {
      if (!createdTable && db) {
        try {
          const names = await db.tableNames();
          if (names.includes(TABLE_NAME)) {
            createdTable = await db.openTable(TABLE_NAME);
            tables.add(createdTable);
          }
        } catch (error) {
          errors.push(error);
        }
      }
      if (createdTable) {
        try {
          await createdTable.delete('id = "__schema__"');
        } catch (error) {
          errors.push(error);
        }
      }
    }

    for (const currentTable of tables) {
      try {
        if (typeof currentTable?.close === "function") await currentTable.close();
      } catch (error) {
        errors.push(error);
      }
    }
    for (const connection of connections) {
      try {
        if (typeof connection?.close === "function") await connection.close();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  _deferTimedOutInitCleanup(error) {
    if (!(error instanceof TimeoutError) || !error.settlement) return false;
    const rawSettlement = error.settlement;
    const lateHandleKind = error[INIT_LATE_HANDLE_KIND] || null;
    const table = this.table;
    const db = this.db;
    this.table = null;
    this.db = null;
    this.schemaFieldNames = null;
    this.confirmedIsNumeric = false;
    this.captureSourceIndex = null;

    const completion = (async () => {
      let rawStatus = "fulfilled";
      let rawValue;
      let rawError;
      try {
        rawValue = await rawSettlement;
      } catch (settlementError) {
        rawStatus = "rejected";
        rawError = settlementError;
      }
      const cleanupErrors = await this._cleanupTimedOutInitHandles({
        rawStatus,
        rawValue,
        lateHandleKind,
        table,
        db,
      });
      return { rawStatus, rawValue, rawError, cleanupErrors };
    })();
    const settlement = completion.then((outcome) => {
      if (outcome.rawError && outcome.cleanupErrors.length > 0) {
        throw new AggregateError(
          [outcome.rawError, ...outcome.cleanupErrors],
          `MemoryDB timed-out initialization and late cleanup failed for ${this.dbPath}`,
        );
      }
      if (outcome.cleanupErrors.length > 0) {
        throw new AggregateError(
          outcome.cleanupErrors,
          `MemoryDB timed-out initialization cleanup failed for ${this.dbPath}`,
        );
      }
      if (outcome.rawError) throw outcome.rawError;
      return outcome.rawValue;
    });
    settlement.then(
      () => {},
      (settlementError) => {
        this._trackMemoryDbDebug("MemoryDB.init.lateSettlement", settlementError);
      },
    );
    const record = { completion };
    this.pendingInitSettlements.add(record);
    completion.then(
      (outcome) => {
        if (outcome.cleanupErrors.length === 0) this.pendingInitSettlements.delete(record);
      },
      (completionError) => {
        this._trackMemoryDbDebug("MemoryDB.init.cleanupCompletion", completionError);
      },
    );
    error.settlement = settlement;
    return true;
  }

  _trackMemoryDbDebug(scope, error) {
    const outcome = logMemoryDbDebug(this.logger, scope, error, this.dbPath);
    if (!outcome.ok) {
      this._recordMemoryDbDiagnosticError(outcome.error);
      return;
    }
    if (!outcome.pending) return;
    let pending;
    pending = (async () => {
      try {
        const settled = await settleSafeWarning(outcome);
        if (!settled.ok) this._recordMemoryDbDiagnosticError(settled.error);
      } catch (settlementError) {
        this._recordMemoryDbDiagnosticError(settlementError);
      } finally {
        this.pendingDebugSettlements.delete(pending);
      }
    })();
    this.pendingDebugSettlements.add(pending);
  }

  async _drainPendingDebugSettlements() {
    await Promise.allSettled([...this.pendingDebugSettlements]);
  }

  _recordMemoryDbDiagnosticError(error) {
    if (this.backgroundDiagnosticErrors.length < MAX_BACKGROUND_LIFECYCLE_ERRORS) {
      this.backgroundDiagnosticErrors.push(error);
      return;
    }
    this.backgroundDiagnosticErrorOverflow += 1;
  }

  _drainMemoryDbDiagnosticErrors() {
    const errors = this.backgroundDiagnosticErrors.splice(0, this.backgroundDiagnosticErrors.length);
    if (this.backgroundDiagnosticErrorOverflow > 0) {
      errors.push(new Error(
        `MemoryDB background diagnostic failures omitted (${this.backgroundDiagnosticErrorOverflow})`,
      ));
      this.backgroundDiagnosticErrorOverflow = 0;
    }
    return errors;
  }

  async _drainPendingInitSettlements(context) {
    const records = [...this.pendingInitSettlements];
    if (records.length === 0) return [];
    const outcomes = await Promise.all(records.map((record) => record.completion));
    for (const record of records) this.pendingInitSettlements.delete(record);
    const cleanupErrors = outcomes.flatMap((outcome) => outcome.cleanupErrors);
    if (cleanupErrors.length > 0) {
      const aggregate = new AggregateError(
        cleanupErrors,
        `MemoryDB ${context} blocked by timed-out initialization cleanup for ${this.dbPath}`,
      );
      this.initCleanupErrors.push(aggregate);
      return [aggregate];
    }
    return [];
  }

  async _closeHandles(_context) {
    const errors = [];
    const table = this.table;
    const db = this.db;
    try {
      if (table && typeof table.close === "function") {
        // Close is lifecycle settlement, not an ordinary DB write. A timeout
        // wrapper cannot abort it and must not let cleanup/retry run ahead.
        await table.close();
      }
    } catch (error) {
      errors.push(error);
    }
    try {
      if (db && typeof db.close === "function") {
        await db.close();
      }
    } catch (error) {
      errors.push(error);
    } finally {
      this.table = null;
      this.db = null;
      this.schemaFieldNames = null;
      this.confirmedIsNumeric = false;
      this.captureSourceIndex = null;
      this._hasRowsKnownTrue = false;
      this._scalarIndexesEnsured = false;
    }
    return errors;
  }

  _read(promise, label) {
    return withTimeout(promise, LANCEDB_READ_TIMEOUT_MS, label);
  }

  _write(promise, label) {
    this.writeGate?.trackWrite?.(promise);
    return withTimeout(promise, LANCEDB_WRITE_TIMEOUT_MS, label);
  }

  _assertWritable(operation) {
    if (this.readOnly) {
      throw new Error(`MemoryDB.${operation} rejected: database is read-only`);
    }
    // 7.27.0: re-embedding freeze/switch; the gate throws a retryable migration_switching error.
    this.writeGate?.(operation);
  }

  _assertTrustedPath() {
    if (this.isShuttingDown || this.isShutdown) {
      throw new Error(`MemoryDB is ${this.isShutdown ? "shutdown" : "shutting down"}: ${this.dbPath}`);
    }
    this.pathGuard?.();
    this.directoryCapability?.assertOpen();
  }

  _lancePath() {
    if (this.directoryCapability) return this.directoryCapability.path;
    if (this.secureDirectoryRequired) {
      throw new Error(`secure directory capability is unavailable for ${this.dbPath}`);
    }
    return this.dbPath;
  }

  _beforeLancePathOperation(operation) {
    this.beforeLanceOperation?.(operation, this.directoryCapability);
  }

  async refreshSchemaFields() {
    this._assertTrustedPath();
    if (!this.table) return;
    const schema = await this._read(this.table.schema(), "MemoryDB.schema");
    const fields = Array.isArray(schema?.fields) ? schema.fields : [];
    const textField = fields.find((field) => field.name === "text");
    if (!textField?.type) {
      throw new Error(`MemoryDB ownership schema verification failed: authoritative text field missing for ${this.dbPath}`);
    }
    // Utf8 vs. LargeUtf8 are both valid Arrow string types; LanceDB promotes a
    // column to LargeUtf8 once written values exceed the 32-bit offset range,
    // which happens routinely for `text` (long memory content) but not for
    // short id columns. Requiring bit-identical DataTypes here rejected
    // legitimate tables where `text` had been promoted but `agentId`/
    // `workspaceId` correctly stayed Utf8 — both are string-family, so both
    // are acceptable ownership-column types.
    const STRING_TYPES = new Set(["Utf8", "LargeUtf8"]);
    if (!STRING_TYPES.has(String(textField.type))) {
      throw new Error(`MemoryDB ownership schema verification failed: authoritative text field is not a string type for ${this.dbPath}`);
    }
    if (!this.readOnly) {
      for (const fieldName of ["agentId", "workspaceId"]) {
        const field = fields.find((candidate) => candidate.name === fieldName);
        if (!field || !STRING_TYPES.has(String(field.type))) {
          throw new Error(`MemoryDB ownership schema verification failed: ${fieldName} must match text DataType for ${this.dbPath}`);
        }
      }
    }
    this.schemaFieldNames = new Set(fields.map(f => f.name));
    const confirmedField = fields.find((field) => field.name === "confirmed");
    this.confirmedIsNumeric = /^(?:Int|Uint|Float)/i.test(String(confirmedField?.type ?? ""));
  }

  normalizeEntryForTable(entry) {
    const normalized = { ...entry, id: entry.id || randomUUID() };
    // A row read from an older table carries BigInt (its added columns are Int64);
    // a Float64 column of the target table rejects that, while Int64 accepts a Number.
    for (const [key, value] of Object.entries(normalized)) {
      if (typeof value === "bigint") normalized[key] = Number(value);
    }
    if (
      normalized.vector &&
      !Array.isArray(normalized.vector) &&
      typeof normalized.vector === "object"
    ) {
      normalized.vector = normalizeVectorValue(normalized.vector);
    }
    if (!normalized.type) normalized.type = "memory";
    const confirmed = isConfirmedValue(normalized.confirmed);
    normalized.confirmed = this.confirmedIsNumeric ? (confirmed ? 1 : 0) : confirmed;
    // All schema column defaults — LanceDB requires every field present on insert.
    // These cover both partial entries (e.g. reminders) and base memory fields.
    if (normalized.summary == null) normalized.summary = "";
    if (normalized.origin == null) normalized.origin = "dm";
    if (normalized.mergedFrom == null) normalized.mergedFrom = "[]";
    if (normalized.expiresAt == null) normalized.expiresAt = 0;
    if (normalized.agentId == null) normalized.agentId = "";
    if (normalized.storedBy == null) normalized.storedBy = "";
    if (normalized.sourceTurnId == null) normalized.sourceTurnId = "";
    normalized.sourceMessageId = isSourceMessageId(normalized.sourceMessageId) ? normalized.sourceMessageId : "";
    if (normalized.sourceMessageId && this.schemaFieldNames && !this.schemaFieldNames.has("sourceMessageId")) {
      throw new Error("Cannot preserve message provenance: sourceMessageId column missing");
    }
    if (normalized.sourceMessageRole == null) normalized.sourceMessageRole = "";
    for (const field of GROUP_SPEAKER_FIELDS) normalized[field] ??= "";
    // A text column supports the three states even on single-row LanceDB writes.
    const addressed = readAddressedToAgent(normalized.addressedToAgent);
    normalized.addressedToAgent = addressed === null ? "" : String(addressed);
    if (normalized.sourceTimestamp == null) normalized.sourceTimestamp = 0;
    if (normalized.sourceUrl == null) normalized.sourceUrl = "";
    if (normalized.evidenceQuote == null) normalized.evidenceQuote = "";
    if (normalized.scope == null) normalized.scope = "agent-private";
    if (normalized.ownerUserId == null) normalized.ownerUserId = "";
    if (normalized.emotionalValence == null) normalized.emotionalValence = "";
    if (normalized.emotionalIntensity == null) normalized.emotionalIntensity = 0.0;
    if (normalized.emotionalDominant == null) normalized.emotionalDominant = "neutral";
    if (normalized.moodContextAtCapture == null) normalized.moodContextAtCapture = "";
    if (normalized.emotionStatus == null) normalized.emotionStatus = "final";
    normalized.importanceStatus = normalizeImportanceStatus(normalized.importanceStatus);
    if (normalized.replayCount == null) normalized.replayCount = 0;
    if (normalized.lastReplayed == null) normalized.lastReplayed = 0;
    if (normalized.retrievalCount == null) normalized.retrievalCount = 0;
    if (this.schemaFieldNames?.has("retrievalOperationId")) normalized.retrievalOperationId ??= "";
    if (this.schemaFieldNames?.has("sourceTextHash")) normalized.sourceTextHash ??= "";
    // Added by `migrate-legacy-shared --apply` as a non-nullable column, so every later row needs a value.
    if (this.schemaFieldNames?.has("legacyShareMigrationMarker")) normalized.legacyShareMigrationMarker ??= "{}";
    if (normalized.lastRetrievedAt == null) normalized.lastRetrievedAt = 0;
    if (normalized.memoryStrength == null) normalized.memoryStrength = 1.0;
    if (normalized.halfLifeDays == null) normalized.halfLifeDays = 30;
    if (normalized.lastStrengthenedAt == null) normalized.lastStrengthenedAt = 0;
    if (normalized.lastDynamicsAt == null) normalized.lastDynamicsAt = 0;
    if (normalized.memoryClass == null) normalized.memoryClass = "standard";
    if (normalized.neverForget == null) normalized.neverForget = 0;
    if (normalized.coreMemoryScore == null) normalized.coreMemoryScore = 0.0;
    if (normalized.coreMemoryReason == null) normalized.coreMemoryReason = "";
    if (normalized.versionNumber == null) normalized.versionNumber = 1;
    if (normalized.previousVersion == null) normalized.previousVersion = "";
    if (normalized.supersededBy == null) normalized.supersededBy = "";
    if (normalized.updateSource == null) normalized.updateSource = "";
    if (normalized.updateEvidence == null) normalized.updateEvidence = "";
    if (normalized.reconsolidationConfidence == null) normalized.reconsolidationConfidence = 0.0;
    if (normalized.status == null) normalized.status = "active";
    else if (normalized.status !== "") normalized.status = safeStatus(normalized.status);
    if (normalized.versionCreatedAt == null) normalized.versionCreatedAt = 0;
    if (normalized.updatedAt == null) normalized.updatedAt = 0;
    // createdAt war als einziges Zeitfeld ohne Default. Ein Writer, der es
    // vergisst, würde eine Zeile ohne Alter erzeugen, die im Recall dauerhaft
    // als age="unknown" erscheint. Jetzt-Zeitpunkt ist die einzig sinnvolle
    // Näherung für eine gerade entstehende Zeile.
    if (normalized.createdAt == null) normalized.createdAt = Date.now();
    if (normalized.workspaceId == null) normalized.workspaceId = "";
    if (normalized.workspaceKey == null) normalized.workspaceKey = "";
    if (normalized.memoryKind == null) normalized.memoryKind = "memory";
    if (normalized.reminderStatus == null) normalized.reminderStatus = "";
    if (normalized.reminderDeliveryChannel == null) normalized.reminderDeliveryChannel = "";
    if (normalized.remindAt == null) normalized.remindAt = 0;
    if (normalized.remindedAt == null) normalized.remindedAt = 0;
    if (normalized.dispatchedAt == null) normalized.dispatchedAt = 0;
    if (normalized.acknowledgedAt == null) normalized.acknowledgedAt = 0;
    if (normalized.cancelledAt == null) normalized.cancelledAt = 0;
    if (normalized.reminderKey == null) normalized.reminderKey = "";
    if (normalized.reminderQuestionText == null) normalized.reminderQuestionText = "";
    if (normalized.dispatchCount == null) normalized.dispatchCount = 0;
    if (normalized.lastDispatchAttemptAt == null) normalized.lastDispatchAttemptAt = 0;
    if (normalized.nextDispatchAttemptAt == null) normalized.nextDispatchAttemptAt = 0;
    if (normalized.epistemicStatus == null) normalized.epistemicStatus = "";
    if (normalized.epistemicStatusUpdatedAt == null) normalized.epistemicStatusUpdatedAt = 0;
    if (normalized.epistemicStatusActor == null) normalized.epistemicStatusActor = "";
    if (normalized.epistemicStatusReason == null) normalized.epistemicStatusReason = "";
    if (normalized.previousEpistemicStatus == null) normalized.previousEpistemicStatus = "";
    // Phase 2 — Bi-Temporal Memory. `0` = "no known bound in that direction",
    // never derived from createdAt/updatedAt (see lib/valid-time.js).
    if (normalized.validFrom == null) normalized.validFrom = 0;
    if (normalized.validUntil == null) normalized.validUntil = 0;
    // 7.20.10: LanceDB lehnt Appends ab, denen eine Spalte fehlt; Tabellen
    // ohne die Spalte filtert schemaFieldNames unten wieder heraus.
    if (normalized.sessionKey == null) normalized.sessionKey = "";
    // 7.20.10: Aus welchem Text der Vektor stammt (lib/embedding-text.js).
    // Ohne Angabe: der gespeicherte Text ("raw").
    if (normalized.embeddingTextMode == null || normalized.embeddingTextMode === "") normalized.embeddingTextMode = "raw";
    // 7.25.3: Kontextkopf der Einbettung; Tabellen ohne die Spalten filtert
    // schemaFieldNames unten wieder heraus.
    if (normalized.embeddingContextHeader == null) normalized.embeddingContextHeader = "";
    if (normalized.embeddingContextVersion == null) normalized.embeddingContextVersion = 0;
    // 7.21.2: Vertraulichkeit (lib/sensitivity.js); '' = nicht eingestuft.
    if (normalized.sensitivity == null) normalized.sensitivity = "";
    if (normalized.sensitivitySource == null) normalized.sensitivitySource = "";
    // 7.27.0: media-space columns (extraFields); empty for every text store.
    for (const field of this.extraFields) {
      if (normalized[field.name] == null) normalized[field.name] = field.sample;
    }
    if (!this.schemaFieldNames) return normalized;
    const filtered = {};
    for (const [key, value] of Object.entries(normalized)) {
      if (this.schemaFieldNames.has(key)) filtered[key] = value;
    }
    return filtered;
  }

  async init() {
    this._assertTrustedPath();
    if (this.initPromise) return this.initPromise;
    const generationPromise = (async () => {
      try {
        await this._drainPendingInitSettlements("retry");
        await this._drainPendingDebugSettlements();
        if (this.initCleanupErrors.length > 0) {
          throw new AggregateError(
            [...this.initCleanupErrors],
            `MemoryDB initialization blocked by prior cleanup failure for ${this.dbPath}`,
          );
        }
        this._assertTrustedPath();
        if (this.readOnly && this.secureDirectoryRequired && !this.directoryCapability) return false;
        if (this.readOnly && !this.secureDirectoryRequired && !existsSync(this.dbPath)) return false;
        const lancedb = this.lancedbProvider ? await this.lancedbProvider() : await getLanceDB();
        this._assertTrustedPath();
        this._beforeLancePathOperation("connect");
        const lancePath = this._lancePath();
        this.db = await this._acquireInitHandle(
          // Strong read consistency: without an interval a LanceDB table
          // object keeps the version it was opened with, so rows written
          // through another handle (memory_store in the gateway, another
          // process) stay invisible to it. On OpenClaw 2026.8.2 the gateway's
          // rem-dream reader missed three rows committed eight seconds
          // earlier for more than two minutes; a fresh process saw them
          // after 1.3 s. Zero checks the latest version on every read.
          lancedb.connect(lancePath, { readConsistencyInterval: 0 }),
          "MemoryDB.connect",
          "connection",
        );
      this._assertTrustedPath();
      const tables = await this._read(this.db.tableNames(), "MemoryDB.tableNames");
      if (tables.includes(TABLE_NAME)) {
        if (tables.includes("_embedding_identity")) {
          this._assertTrustedPath();
          this._beforeLancePathOperation("openTable");
          const metadata = await this._acquireInitHandle(
            this.db.openTable("_embedding_identity"),
            "MemoryDB.identity.open",
            "table",
            true,
          );
          let deferMetadataClose = false;
          try {
            const rows = await this._read(metadata.query().limit(2).toArray(), "MemoryDB.identity.read");
            if (rows.length !== 1) throw identityError("EMBEDDING_IDENTITY_MISMATCH", "invalid store identity record");
            const storedIdentity = embeddingIdentity(JSON.parse(rows[0].identity));
            if (this.identity && identityId(storedIdentity) !== identityId(this.identity)) throw identityError("EMBEDDING_IDENTITY_MISMATCH", "store identity differs; re-embedding migration required");
            this.identity = storedIdentity;
            this.vectorDim = storedIdentity.dimension;
            this.identityStatus = "verified";
          } catch (err) {
            if (err instanceof TimeoutError && err.settlement) {
              deferMetadataClose = true;
              const prevSettlement = err.settlement;
              err.settlement = (async () => {
                try {
                  return await prevSettlement;
                } finally {
                  await metadata.close?.();
                }
              })();
            }
            throw err;
          } finally {
            if (!deferMetadataClose) await metadata.close?.();
          }
        } else if (this.identity) {
          this.identityStatus = "legacy";
          this.logger?.warn?.("embedding.identity.legacy: store has no recorded identity; verify compatibility before migration");
        }
      }
      let createdTable = false;
      if (tables.includes(TABLE_NAME)) {
        this._assertTrustedPath();
        this._beforeLancePathOperation("openTable");
        this.table = await this._acquireInitHandle(
          this.db.openTable(TABLE_NAME),
          "MemoryDB.openTable",
          "table",
        );
        this._assertTrustedPath();
        if (this.identity) {
          const existingSchema = await this._read(this.table.schema(), "MemoryDB.identity.dimension");
          const dimension = existingSchema?.fields?.find(field => field.name === "vector")?.type?.listSize;
          if (dimension !== this.vectorDim) throw identityError("EMBEDDING_IDENTITY_MISMATCH", "store vector dimension differs; migration required");
        }
        if (this.readOnly) {
          await this.refreshSchemaFields();
          return true;
        }
        // Migrate: add missing columns
        // Statt eines großen try/catch: Schema einmal lesen, dann pro Spalte
        // einzeln migrieren. So verhindert ein Fehler bei einer Spalte nicht
        // die Migration der übrigen.
        const schema = await this._read(this.table.schema(), "MemoryDB.schema");

        if (schema) {
          const textField = schema.fields?.find((field) => field.name === "text");
          if (!textField?.type) {
            throw new Error(`MemoryDB ownership migration failed: authoritative text field missing for ${this.dbPath}`);
          }
          const allColumns = memoryColumns(textField.type, { media: this.extraFields.length > 0 });

          for (const col of allColumns) {
            const hasCol = schema.fields.some(f => f.name === col.name);
            if (hasCol) continue;
            this._assertWritable("addColumns");
            if (col.securityCritical) {
              const { securityCritical: _securityCritical, ...column } = col;
              await this._write(this.table.addColumns([column]), `MemoryDB.addColumns:${col.name}`);
              continue;
            }
            try {
              await this._write(this.table.addColumns([col]), `MemoryDB.addColumns:${col.name}`);
            } catch (e) {
              if (e instanceof TimeoutError) throw e;
              console.error(`[memory-lancedb-namespaced] migration error for column '${col.name}' in db=${shortHash(this.dbPath)}: ${describeError(e)}`);
            }
          }
          await this._ensureExtraColumns(new Set(allColumns.map((col) => col.name)));
        }
      } else if (this.readOnly) {
        const cleanupErrors = await this._closeHandles("read-only-missing-table");
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            cleanupErrors,
            `MemoryDB read-only missing-table cleanup failed for ${this.dbPath}`,
          );
        }
        return false;
      } else {
        this._assertWritable("createTable");
        this._assertTrustedPath();
        this._beforeLancePathOperation("createTable");
        createdTable = true;
        this.table = await this._acquireInitHandle(this.db.createTable(TABLE_NAME, [
          {
            id: "__schema__",
            type: "memory",
            confirmed: false,
            text: "",
            summary: "",
            origin: "dm",
            vector: Array(this.vectorDim).fill(0),
            importance: 0,
            category: "other",
            createdAt: 0,
            mergedFrom: "[]",
            expiresAt: 0,
            agentId: "",
            storedBy: "",
            sourceTurnId: "",
            sourceMessageId: "",
            sourceMessageRole: "",
            sourceTimestamp: 0,
            sourceUrl: "",
            evidenceQuote: "",
            scope: "agent-private",
            ownerUserId: "",
            emotionalValence: "",
            emotionalIntensity: 0,
            emotionalDominant: "neutral",
            moodContextAtCapture: "",
            emotionStatus: "final",
            importanceStatus: "final",
            replayCount: 0,
            lastReplayed: 0,
            retrievalCount: 0,
            ...(this.extraFields.length ? {} : { retrievalOperationId: "", sourceTextHash: "" }),
            lastRetrievedAt: 0,
            memoryStrength: 1.0,
            halfLifeDays: 180,
            lastStrengthenedAt: 0,
            lastDynamicsAt: 0,
            memoryClass: "standard",
            neverForget: 0,
            coreMemoryScore: 0.0,
            coreMemoryReason: "",
            versionNumber: 1,
            previousVersion: "",
            supersededBy: "",
            updateSource: "",
            updateEvidence: "",
            reconsolidationConfidence: 0.0,
            status: "active",
            versionCreatedAt: 0,
            updatedAt: 0,
            workspaceId: "",
            workspaceKey: "",
            memoryKind: "memory",
            reminderStatus: "",
            reminderDeliveryChannel: "",
            remindAt: 0,
            remindedAt: 0,
            dispatchedAt: 0,
            acknowledgedAt: 0,
            cancelledAt: 0,
            reminderKey: "",
            reminderQuestionText: "",
            dispatchCount: 0,
            lastDispatchAttemptAt: 0,
            nextDispatchAttemptAt: 0,
            // Phase 1 — Explicit Trust State (epistemicStatus). See
            // lib/epistemic-status.js for the enum/matrix; absent/'' means
            // "legacy, resolves conservatively" (see plan §5), never "trusted".
            epistemicStatus: "",
            epistemicStatusUpdatedAt: 0,
            epistemicStatusActor: "",
            epistemicStatusReason: "",
            previousEpistemicStatus: "",
            // Phase 2 — Bi-Temporal Memory (validFrom/validUntil). See
            // lib/valid-time.js for the semantics; `0` = "no known bound in
            // that direction", not the Unix epoch.
            validFrom: 0,
            ...groupSpeakerFields(),
            addressedToAgent: "",
            validUntil: 0,
            // 7.12.70 chunking; see the migration list above.
            chunkGroupId: "",
            sessionKey: "",
            embeddingTextMode: "raw",
            embeddingContextHeader: "",
            embeddingContextVersion: 0,
            sensitivity: "",
            sensitivitySource: "",
          },
        ]), "MemoryDB.createTable", "created-table", false);
        if (this.extraFields.length > 0) {
          const seedSchema = await this._read(this.table.schema(), "MemoryDB.createTable.schema");
          await this._ensureExtraColumns(new Set((seedSchema?.fields ?? []).map((field) => field.name)));
        }
        if (this.identity) {
          this._assertWritable("createTable");
          const metadata = await this._acquireInitHandle(
            this.db.createTable("_embedding_identity", [{ identity: JSON.stringify(this.identity), identityId: identityId(this.identity) }]),
            "MemoryDB.identity.create",
            "table",
            false,
          );
          await metadata.close?.();
          this.identityStatus = "verified";
        }
      }
        if (!this.readOnly) {
          this._assertTrustedPath();
          // A prior process may have stopped after table creation but before
          // deleting the bootstrap row. Check first so opening an existing
          // table during a maintenance freeze stays read-only and non-mutating.
          let needsBootstrapDelete = createdTable || typeof this.table.query !== "function";
          if (!needsBootstrapDelete) {
            const rows = await this._read(
              this.table.query().where('id = "__schema__"').limit(1).toArray(),
              "MemoryDB.checkSchemaRow",
            );
            needsBootstrapDelete = Array.isArray(rows) && rows.length > 0;
          }
          if (needsBootstrapDelete) {
            this._assertWritable("delete");
            await this._write(this.table.delete('id = "__schema__"'), "MemoryDB.deleteSchemaRow");
          }
        }
        await this.refreshSchemaFields();
        if (!this.readOnly && this.table) {
          await this.ensureScalarIndexes();
          if (this.onTableWrite) reportTableWrites(this.table, () => this.onTableWrite(this.dbPath));
        }
      } catch (error) {
        if (this._deferTimedOutInitCleanup(error)) throw error;
        const cleanupErrors = await this._closeHandles("failed-init");
        if (cleanupErrors.length > 0) {
          throw new AggregateError(
            [error, ...cleanupErrors],
            `MemoryDB initialization and cleanup failed for ${this.dbPath}`,
          );
        }
        throw error;
      }
    })();
    this.initPromise = generationPromise;
    try {
      const initialized = await generationPromise;
      if (initialized === false && this.initPromise === generationPromise) {
        // A read-only namespace may legitimately appear after this non-mutating
        // probe. Keep concurrent callers coalesced for this generation, but do
        // not turn an absent table into a process-lifetime negative cache.
        this.initPromise = null;
      }
      return initialized;
    } catch (error) {
      if (this.initPromise === generationPromise) this.initPromise = null;
      throw error;
    }
  }

  /**
   * Add the extraFields columns a table still lacks (7.27.0). One path for a fresh table and an existing one, so both end up
   * with the types of the `valueSql` defaults. A failure is not swallowed: a row without its columns cannot be stored.
   * @param {Set<string>} baseNames Names the text schema owns; an extra field must not collide with one.
   * @returns {Promise<void>}
   */
  async _ensureExtraColumns(baseNames) {
    if (this.extraFields.length === 0) return;
    for (const field of this.extraFields) {
      if (baseNames.has(field.name)) throw new TypeError(`MemoryDB extraFields name collides with a text column: ${field.name}`);
    }
    const schema = await this._read(this.table.schema(), "MemoryDB.extraFields.schema");
    const present = new Set((schema?.fields ?? []).map((field) => field.name));
    for (const field of this.extraFields) {
      if (present.has(field.name)) continue;
      this._assertWritable("addColumns");
      await this._write(this.table.addColumns([{ name: field.name, valueSql: field.valueSql }]), `MemoryDB.addColumns:${field.name}`);
    }
  }

  async ensureScalarIndexes() {
    if (this.readOnly || !this.table || this._scalarIndexesEnsured) return;
    if (typeof this.table.listIndices !== "function" || typeof this.table.createIndex !== "function") return;
    try {
      const lance = this.lancedbProvider ? await this.lancedbProvider() : await getLanceDB();
      const indexApi = lance?.Index;
      if (!indexApi) return;
      const existing = await this._read(this.table.listIndices(), "MemoryDB.scalarIndexes.list");
      const indices = Array.isArray(existing) ? existing : [];
      const hasColIndex = (col, type) => indices.some(
        (idx) => Array.isArray(idx?.columns) && idx.columns.length === 1 && idx.columns[0] === col
          && String(idx.indexType || "").toLowerCase() === type,
      );
      let allReady = true;
      if (this.schemaFieldNames?.has("id") && typeof indexApi.btree === "function" && !hasColIndex("id", "btree")) {
        try {
          this._assertWritable("createIndex");
          await this._write(this.table.createIndex("id", { config: indexApi.btree(), replace: false }), "MemoryDB.scalarIndexes.id");
        } catch (err) {
          if (err instanceof TimeoutError) throw err;
          allReady = false;
          this.logger?.debug?.(`memory-lancedb-namespaced: scalar index id not created: ${describeError(err)}`);
        }
      }
      if (this.schemaFieldNames?.has("memoryKind") && typeof indexApi.bitmap === "function" && !hasColIndex("memoryKind", "bitmap")) {
        try {
          this._assertWritable("createIndex");
          await this._write(this.table.createIndex("memoryKind", { config: indexApi.bitmap(), replace: false }), "MemoryDB.scalarIndexes.memoryKind");
        } catch (err) {
          if (err instanceof TimeoutError) throw err;
          allReady = false;
          this.logger?.debug?.(`memory-lancedb-namespaced: scalar index memoryKind not created: ${describeError(err)}`);
        }
      }
      if (allReady) this._scalarIndexesEnsured = true;
    } catch (err) {
      if (err instanceof TimeoutError) throw err;
      // Non-fatal: older tables/mocks without scalar index support continue with flat scans.
      this.logger?.debug?.(`memory-lancedb-namespaced: scalar index setup skipped: ${describeError(err)}`);
    }
  }

  async _hasAnyRows(opName) {
    if (this._hasRowsKnownTrue) return true;
    const count = await this._read(this.table.countRows(), opName);
    if (count > 0) {
      this._hasRowsKnownTrue = true;
      return true;
    }
    return false;
  }

  _prepareEntryForStore(entry, baseDbPath, agentId, cutoffState) {
    const text = typeof entry?.text === "string" ? entry.text.trim() : "";
    const summary = typeof entry?.summary === "string" ? entry.summary.trim() : "";
    if (!text && !summary) {
      throw new Error("store() rejected: entry text and summary are both empty — refusing to store a memory without content.");
    }
    if (entry && (entry.epistemicStatus == null || entry.epistemicStatus === "")) {
      entry.epistemicStatus = coerceNewWriteEpistemicStatus(entry.epistemicStatus);
    }
    // Seit 7.12.70 fuehrt die Tabelle die Spalte chunkGroupId. Fehlt sie in
    // einer geschriebenen Zeile, weicht der Append vom Schema ab und LanceDB
    // lehnt ihn ab ("Append with different schema: missing=[chunkGroupId]") —
    // und zwar fuer JEDEN Schreiber, nicht nur fuer das Capture. Acht Stellen
    // bauen Zeilen aus expliziten Feldlisten; der Standardwert gehoert deshalb
    // hierher, an dieselbe Stelle, an der schon epistemicStatus nachgezogen
    // wird. Leer heisst "nicht aufgeteilt"; wer eine Gruppe hat, behaelt sie.
    if (entry && entry.chunkGroupId == null) entry.chunkGroupId = "";
    if (
      (cutoffState.reason === "cutoff_missing_after_upgrade" || cutoffState.reason === "cutoff_read_error")
      && entry.epistemicStatus === "observed"
    ) {
      entry.epistemicStatus = "untrusted";
    }
    const guardContext = {
      baseDbPath,
      agentId: entry.agentId || entry.storedBy || agentId,
      text: text || summary,
      scope: entry.scope || "agent-private",
      workspaceIdentity: entry.workspaceId || entry.workspaceKey || "",
      ownerUserId: entry.ownerUserId || "",
    };
    let guard = assertCardWriteAllowed(guardContext);
    if (guard.allowed && entry.origin === "group") {
      const body = groupSpeakerBody(entry).trim();
      if (body && body !== text) guard = assertCardWriteAllowed({ ...guardContext, text: body });
    }
    if (!guard.allowed) {
      const error = new Error("tombstone_blocked");
      error.action = "tombstone_blocked";
      error.reason = "tombstone_blocked";
      throw error;
    }
    return this.normalizeEntryForTable(entry);
  }

  /** Run an optional synchronous source guard after recovery, immediately before the native insert. */
  async store(entry, { beforeInsert } = {}) {
    let insertStarted = false;
    try {
      this._assertWritable("store");
      await this.init();
      const { baseDbPath: physicalRoot, agentId } = splitAgentDbPath(this.dbPath);
      const baseDbPath = this.registryRoot || physicalRoot;
      await this.recoverWrites?.(this, agentId);
      const cutoffState = readEpistemicCutoff(baseDbPath);
      beforeInsert?.();
      const normalized = this._prepareEntryForStore(entry, baseDbPath, agentId, cutoffState);
      this._assertWritable("store");
      insertStarted = true;
      await this._write(this.table.add([normalized]), "MemoryDB.store");
    } catch (err) {
      if (!insertStarted && err && typeof err === "object") {
        try { err.preInsert = true; } catch { /* ignore frozen error */ }
      }
      throw err;
    }
    this._hasRowsKnownTrue = true;
    this._writeCounter++;
    if (this._writeCounter % REINDEX_WRITE_THRESHOLD === 0) {
      this._maybeReindex().catch((err) => {
        this.logger?.warn?.(`memory-lancedb-namespaced: reindex scheduling failed: ${describeError(err)}`);
      });
    }
  }

  async storeBatch(entries) {
    this._assertWritable("storeBatch");
    await this.init();
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const { baseDbPath: physicalRoot, agentId } = splitAgentDbPath(this.dbPath);
    const baseDbPath = this.registryRoot || physicalRoot;
    await this.recoverWrites?.(this, agentId);
    const cutoffState = readEpistemicCutoff(baseDbPath);
    const normalizedRows = entries.map((entry) => this._prepareEntryForStore(entry, baseDbPath, agentId, cutoffState));
    this._assertWritable("storeBatch");
    await this._write(this.table.add(normalizedRows), "MemoryDB.storeBatch");
    this._hasRowsKnownTrue = true;
    const prevBucket = Math.floor(this._writeCounter / REINDEX_WRITE_THRESHOLD);
    this._writeCounter += normalizedRows.length;
    const nextBucket = Math.floor(this._writeCounter / REINDEX_WRITE_THRESHOLD);
    if (nextBucket > prevBucket) {
      this._maybeReindex().catch((err) => {
        this.logger?.warn?.(`memory-lancedb-namespaced: reindex scheduling failed: ${describeError(err)}`);
      });
    }
    return entries;
  }

  /**
   * Lädt die letzten N Memories für Graph-Edge-Building.
   * @param {Object} opts
   * @param {number} opts.limit — max Rows (default 100)
   * @param {string} [opts.sessionId] — optional Session-ID für temporal Filter
   * @param {boolean} [opts.includeGlobalRecent] — auch session-übergreifende laden
   * @param {string[]} [opts.fields] — Felder, die benötigt werden
   */
  /**
   * where-Klausel für den Graph-Scan, gebaut aus dem LIVE-Schema.
   *
   * Eine feste Klausel bricht, sobald eine referenzierte Spalte fehlt, und der
   * `catch` unten liefert dann stilles `[]` — `recentExisting` bliebe leer und
   * buildEdgesForSession verbände neue Erinnerungen nur untereinander, nie mit
   * dem Bestand. `epistemicStatus` fehlt auf allen produktiven Tabellen, bis das
   * Release die Spalte migriert; im readOnly-Modus wird die Migration ohnehin
   * übersprungen (siehe init).
   *
   * `epistemicStatus` zusätzlich NULL-sicher: `!= 'invalidated'` allein ist in
   * SQL dreiwertig und verwürfe Zeilen ohne gesetzten Wert.
   */
  _buildRecentGraphWhere(now = Date.now()) {
    const felder = this.schemaFieldNames;
    const hat = (name) => !felder || felder.size === 0 || felder.has(name);
    const teile = [];
    if (hat("memoryKind")) teile.push("(memoryKind = 'memory' OR memoryKind IS NULL OR memoryKind = '')");
    if (hat("status")) teile.push("(status IS NULL OR status = 'active' OR status = '')");
    if (felder?.has("expiresAt") && Number.isSafeInteger(now)) teile.push(`(expiresAt IS NULL OR expiresAt = 0 OR expiresAt > ${now})`);
    if (hat("epistemicStatus")) teile.push("(epistemicStatus IS NULL OR epistemicStatus != 'invalidated')");
    return teile.length > 0 ? teile.join(" AND ") : "true";
  }

  async getRecentForGraph({ limit = 100, sessionId = "", includeGlobalRecent = true, fields = null, now = Date.now() } = {}) {
    await this.init();
    if (!this.table) return [];
    try {
      // LanceDB sortiert nicht. Bis 7.20.5 las diese Funktion die ersten
      // limit*2 Zeilen in Speicherreihenfolge — bei grossen Tabellen die
      // aeltesten — und sortierte erst danach. Jetzt: wachsende Zeitfenster
      // ueber createdAt, nur schlanke Spalten, bis genug Zeilen da sind.
      const felder = this.schemaFieldNames;
      const hat = (name) => !felder || felder.size === 0 || felder.has(name);
      // Mit fields nur diese Spalten (plus Sortier- und Textfelder); ohne fields
      // alle Spalten ausser dem Vektor, damit kein Aufrufer Besitzer- oder
      // Statusfelder verliert. Ist das Schema unbekannt, bleibt es beim alten,
      // kleinen Lesevorgang ohne Spaltenauswahl.
      const bekannt = felder && felder.size > 0;
      const spalten = Array.isArray(fields)
        ? [...new Set(["id", "createdAt", "text", "sessionId", "sessionKey", "sourceTurnId", "type", "confirmed", "status", "epistemicStatus", "memoryKind", "expiresAt", ...fields])].filter(hat)
        : bekannt ? [...felder].filter((name) => name !== "vector") : null;
      let rows = [];
      const grenze180 = Math.floor(now - 180 * 86_400_000);
      for (const tage of [7, 30, 180, null]) {
        // Der letzte Durchgang liest nur, was aelter als 180 Tage ist, und
        // haengt es an: sonst ersetzte er das 180-Tage-Ergebnis und verloere
        // bei mehr als 20 000 Zeilen genau die neuesten (7.20.6-Review).
        const rest = tage === null && hat("createdAt") && spalten;
        const where = !hat("createdAt")
          ? this._buildRecentGraphWhere(now)
          : rest
            ? `${this._buildRecentGraphWhere(now)} AND (createdAt < ${grenze180} OR createdAt IS NULL)`
            : tage === null
              ? this._buildRecentGraphWhere(now)
              : `${this._buildRecentGraphWhere(now)} AND createdAt >= ${Math.floor(now - tage * 86_400_000)}`;
        let query = this.table.query().where(where);
        if (spalten && typeof query.select === "function") query = query.select(spalten);
        const gelesen = await this._read(query.limit(spalten ? 20_000 : limit * 2).toArray(), "MemoryDB.getRecentForGraph");
        const eligible = gelesen.filter(row => isGraphMemoryLive(row, now));
        rows = rest ? [...rows, ...eligible] : eligible;
        if (!spalten || rows.length >= limit || tage === null || !hat("createdAt")) break;
      }

      // Sort by createdAt DESC
      rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));

      // If includeGlobalRecent: take top N regardless of session
      // If not: filter to same session first, fill rest with global
      const matchesSession = (r) => r.sessionId === sessionId || r.sessionKey === sessionId || r.sourceTurnId?.startsWith(sessionId);
      if (sessionId && !includeGlobalRecent) {
        rows = rows.filter(matchesSession);
      } else if (sessionId) {
        const sameSession = rows.filter(matchesSession);
        const other = rows.filter(r => !matchesSession(r));
        rows = [...sameSession, ...other].slice(0, limit);
      }

      rows = rows.slice(0, limit);

      const normalizeRowField = (field, value) => (field === "createdAt" && typeof value === "bigint" ? Number(value) : value);
      if (fields && Array.isArray(fields)) {
        return rows.map(r => {
          const obj = { id: r.id };
          for (const f of fields) {
            obj[f] = normalizeRowField(f, r[f]);
          }
          return obj;
        });
      }
      return rows.map(r => (typeof r.createdAt === "bigint" ? { ...r, createdAt: Number(r.createdAt) } : r));
    } catch (e) {
      await waitForTimeoutSettlement(e);
      // Nicht stumm: ein leeres Ergebnis hier bedeutet, dass der Graph-Aufbau
      // keine Bestandserinnerungen sieht — das darf nicht unbemerkt bleiben.
      this.logger?.warn?.(`memory-lancedb-namespaced: getRecentForGraph failed for db=${shortHash(this.dbPath)}: ${describeError(e)}`);
      return [];
    }
  }

  async _maybeReindex() {
    this._assertWritable("reindex");
    this._assertTrustedPath();
    if (this._reindexing || this.isShuttingDown || this.isShutdown) return;
    // v6.2.1 — Zeitbasiertes Intervall enforce (P0-Fix)
    if (Date.now() - this._lastReindexAt < REINDEX_MIN_INTERVAL_MS) return;
    this._reindexing = true;
    const run = (async () => {
      try {
        const count = await this._read(this.table.countRows(), "MemoryDB.countRows");
        if (count > 0) this._hasRowsKnownTrue = true;
        await this.ensureScalarIndexes();
        if (count < REINDEX_MIN_ROWS || this.isShuttingDown || this.isShutdown) return;
        const numSubVectors = subVectorCount(this.vectorDim);
        if (!numSubVectors) return;
        const lance = await getLanceDB();
        this._assertWritable("createIndex");
        try {
          await this._write(this.table.createIndex("vector", {
            config: lance.Index.hnswPq({ m: 16, efConstruction: 100, numSubVectors }),
            replace: true,
          }), "MemoryDB.createIndex");
        } catch (err) {
          // A large table takes longer than the write timeout. The build goes on, only its end counts.
          if ((await waitForTimeoutSettlement(err)).status !== "fulfilled") throw err;
        }
        // v6.2.1 — Counter reset nach erfolgreichem Reindex (P0-Fix)
        this._writeCounter = 0;
        this._lastReindexAt = Date.now();
      } catch (err) {
        await waitForTimeoutSettlement(err);
        // Non-fatal: falls back to flat scan if reindex fails
        this.logger?.warn?.(`memory-lancedb-namespaced: reindex failed; falling back to flat scan: ${describeError(err)}`);
      } finally {
        this._reindexing = false;
        if (this._reindexPromise === run) this._reindexPromise = null;
      }
    })();
    this._reindexPromise = run;
    return run;
  }

  async search(vector, limit = 5, minScore = 0.3) {
    await this.init();
    if (!(await this._hasAnyRows("MemoryDB.search.countRows"))) return [];
    const results = await this.vectorSearchActive(vector, limit);
    const mapped = results.map((r) => ({
      entry: {
        id: r.id,
        type: r.type || "memory",
        confirmed: isConfirmedValue(r.confirmed),
        text: r.text,
        summary: r.summary || "",
        origin: r.origin || "dm",
        sessionKey: r.sessionKey || "",
        sensitivity: r.sensitivity || "",
        sensitivitySource: r.sensitivitySource || "",
        sourceMessageRole: r.sourceMessageRole || "",
        ...(isSourceMessageId(r.sourceMessageId) ? { sourceMessageId: r.sourceMessageId } : {}),
        ...(r.origin === "group" ? {
          ...groupSpeakerFields(r),
          sourceTurnId: r.sourceTurnId || "", addressedToAgent: readAddressedToAgent(r.addressedToAgent),
          embeddingTextMode: r.embeddingTextMode || "raw",
        } : {}),
        category: r.category,
        importance: r.importance ?? 0.5,
        createdAt: r.createdAt,
        sourceUrl: r.sourceUrl || "",
        evidenceQuote: r.evidenceQuote || "",
        scope: r.scope || "agent-private",
        ownerUserId: r.ownerUserId || "",
        storedBy: r.storedBy || "",
        workspaceKey: r.workspaceKey || "",
        agentId: r.agentId || r.storedBy || "",
        workspaceId: r.workspaceId || r.workspaceKey || "",
        emotionalValence: deserializeEmotionalValence(r.emotionalValence),
        emotionalIntensity: r.emotionalIntensity ?? 0,
        emotionalDominant: r.emotionalDominant || "neutral",
        moodContextAtCapture: deserializeEmotionalValence(r.moodContextAtCapture),
        emotionStatus: r.emotionStatus || "final",
        replayCount: r.replayCount ?? 0,
        lastReplayed: r.lastReplayed ?? 0,
        retrievalCount: r.retrievalCount ?? 0,
        lastRetrievedAt: r.lastRetrievedAt ?? 0,
        memoryStrength: r.memoryStrength ?? 1.0,
        halfLifeDays: r.halfLifeDays ?? resolveHalfLifeDays(r.category, r.memoryClass, this.halfLifeOverrides),
        lastStrengthenedAt: r.lastStrengthenedAt ?? 0,
        lastDynamicsAt: r.lastDynamicsAt ?? 0,
        memoryClass: r.memoryClass || "standard",
        neverForget: r.neverForget ?? 0,
        coreMemoryScore: r.coreMemoryScore ?? 0.0,
        coreMemoryReason: r.coreMemoryReason || "",
        versionNumber: r.versionNumber ?? 1,
        previousVersion: r.previousVersion || "",
        supersededBy: r.supersededBy || "",
        updateSource: r.updateSource || "",
        updateEvidence: r.updateEvidence || "",
        reconsolidationConfidence: r.reconsolidationConfidence ?? 0.0,
        status: r.status || "active",
        versionCreatedAt: r.versionCreatedAt ?? 0,
        updatedAt: r.updatedAt ?? 0,
        memoryKind: r.memoryKind || "memory",
        reminderStatus: r.reminderStatus || "",
        remindAt: r.remindAt ?? 0,
        remindedAt: r.remindedAt ?? 0,
        dispatchedAt: r.dispatchedAt ?? 0,
        acknowledgedAt: r.acknowledgedAt ?? 0,
        cancelledAt: r.cancelledAt ?? 0,
        reminderKey: r.reminderKey || "",
        dispatchCount: r.dispatchCount ?? 0,
        lastDispatchAttemptAt: r.lastDispatchAttemptAt ?? 0,
        nextDispatchAttemptAt: r.nextDispatchAttemptAt ?? 0,
        epistemicStatus: r.epistemicStatus || "",
        validFrom: r.validFrom ?? 0,
        validUntil: r.validUntil ?? 0,
        importanceStatus: r.importanceStatus || "",
        chunkGroupId: r.chunkGroupId || "",
      },
      score: distanceToScore(r._distance),
    }));
    return mapped.filter((r) => r.score >= minScore);
  }

  // Grow only when a full page was rejected by the caller's ownership,
  // provenance or lifecycle checks. An exact match does not depend on ANN.
  async _storeCandidates(vector, accept, limit, threshold, page = {}) {
    // One request can reuse the duplicate search for the lower merge threshold.
    for (let size = page.size || 16; ; size *= 2) {
      if (page.size !== size) {
        page.rows = await this.vectorSearchActive(vector, size, page);
        page.size = size;
      }
      const rows = page.rows;
      const hits = rows.map(entry => ({ entry, score: distanceToScore(entry._distance) })).filter(accept);
      const more = page.more ?? (rows.length === size);
      const last = page.last ?? rows.at(-1);
      if (hits.length >= limit || !more || (last && distanceToScore(last._distance) < threshold)) return hits.slice(0, limit);
    }
  }

  /** Find duplicates, optionally filtering before the result limit. */
  async findSimilar(vector, text, threshold = 0.95, eligible = null, page) {
    await this.init();
    if (!(await this._hasAnyRows("MemoryDB.findSimilar.countRows"))) return [];
    if (eligible) {
      const lines = withLineFeeds(text);
      const column = lines.includes("\n") ? "replace(replace(text, '\r\n', '\n'), '\r', '\n')" : "text";
      const query = this.table.query().where(column + " = " + sqlString(lines, { escapeBackslashes: false }));
      if (this.schemaFieldNames?.size) query.select([...this.schemaFieldNames].filter(field => field !== "vector"));
      const rows = await this._read(query.toArray(), "MemoryDB.exactText");
      const exact = rows.map(entry => ({ entry, score: 1 })).filter(eligible);
      if (exact.length) return exact;
    }
    const near = hit => hit.score >= threshold || hit.entry.text === text;
    const unsafe = [];
    const hits = await this._storeCandidates(vector, hit => {
      if (!near(hit)) return false;
      if (!eligible || eligible(hit)) return true;
      if (unsafe.length < 10) unsafe.push(hit);
      return false;
    }, eligible ? 1 : 10, threshold, page);
    return hits.length ? hits : unsafe;
  }

  /** Read replay candidates in bounded pages. Group headers can differ between turns. */
  async findCaptureReplayRows(session, role, text, group, onPage) {
    const bodies = Array.isArray(text) ? text : [text];
    return this._captureReplayRows(session, role, bodies, body => group ? "ends_with(text, " + body + ")" : "text = " + body, onPage);
  }

  /**
   * Read the rows of a message that is stored shortened, by the hash of its full text. The stored text
   * can be a summary and differ from turn to turn. The hash is for this lookup only, never for output.
   */
  async findCaptureRowsBySourceText(session, role, hash) {
    await this.init();
    // A read-only table of an older release has no such column.
    if (!this.schemaFieldNames?.has("sourceTextHash")) return [];
    return this._captureReplayRows(session, role, [hash], value => "sourceTextHash = " + value);
  }

  /** `live` is false for a removed, replaced or withheld row: it still proves that its message was stored. */
  async _captureReplayRows(session, role, values, condition, onPage) {
    await this.init();
    if (!values.length) return [];
    // Lance treats backslashes literally in SQL strings.
    const literal = value => sqlString(value, { escapeBackslashes: false });
    const where = "sessionKey = " + literal(session) + " AND sourceMessageRole = " + literal(role)
      + " AND (" + values.map(value => condition(literal(value))).join(" OR ") + ")";
    const fields = [...this.schemaFieldNames].filter(field => field !== "vector");
    const result = [];
    const size = 256;
    const nextPage = openRowPages(() => this.table.query().where(where).select(fields), { read: pending => this._read(pending, "MemoryDB.captureReplay") });
    for (;;) {
      const rows = await nextPage(size);
      const found = rows.map(row => ({
        ...row,
        addressedToAgent: readAddressedToAgent(row.addressedToAgent),
        live: (!row.status || row.status === "active") && !isWithheldFromRecall(row)
          && row.epistemicStatus !== "invalidated" && !(Number(row.expiresAt) > 0 && Number(row.expiresAt) <= Date.now()),
      }));
      if (onPage) onPage(found);
      else result.push(...found);
      if (rows.length < size) return result;
    }
  }

  async _ensureCaptureSourceIndex() {
    const hasIndex = async () => (await this._read(this.table.listIndices(), "MemoryDB.captureSource.indices"))
      .some(index => index.columns.length === 1 && index.columns[0] === "sourceMessageId" && index.indexType.toLowerCase() === "btree");
    if (await hasIndex()) return;
    const lance = this.lancedbProvider ? await this.lancedbProvider() : await getLanceDB();
    this._assertWritable("createIndex");
    try {
      await this._write(this.table.createIndex("sourceMessageId", {
        config: lance.Index.btree(), replace: false,
      }), "MemoryDB.captureSource.createIndex");
    } catch (error) {
      // Another writable handle may have finished the same index concurrently.
      if (error instanceof TimeoutError || !(await hasIndex())) throw error;
    }
  }

  /**
   * Read all physical siblings of a captured original from this leased store.
   * @param {string} sourceMessageId Opaque conversation- or transcript-scoped key.
   * @returns {Promise<object[]>} Matching source rows with their text and capture attribution; vectors are omitted.
   */
  async findCaptureRowsBySourceMessageId(sourceMessageId) {
    if (!isSourceMessageId(sourceMessageId)) return [];
    await this.init();
    if (!this.schemaFieldNames?.has("sourceMessageId")) {
      if (this.readOnly) return [];
      throw new Error("Cannot verify message provenance: sourceMessageId column missing");
    }
    if (!this.readOnly) {
      const ready = this.captureSourceIndex ??= this._ensureCaptureSourceIndex();
      try {
        await ready;
      } catch (error) {
        if (this.captureSourceIndex === ready) {
          if (error instanceof TimeoutError && error.settlement) {
            const waiting = Promise.resolve(error.settlement).then(
              () => { if (this.captureSourceIndex === waiting) this.captureSourceIndex = null; },
              (settledErr) => {
                if (this.captureSourceIndex === waiting) this.captureSourceIndex = null;
                throw settledErr;
              },
            );
            waiting.catch(() => {});
            this.captureSourceIndex = waiting;
          } else {
            this.captureSourceIndex = null;
          }
        }
        throw error;
      }
    }
    this._assertTrustedPath();
    const fields = ["id", "text", "sourceMessageId", "sourceTurnId", "sourceMessageRole", "chunkGroupId",
      "sessionKey", "status", "origin", "addressedToAgent", "embeddingTextMode", "evidenceQuote", ...GROUP_SPEAKER_FIELDS];
    const rows = await this._read(this.table.query().where(`sourceMessageId = ${sqlString(sourceMessageId)}`)
      .select(fields.filter(field => this.schemaFieldNames.has(field))).toArray(), "MemoryDB.captureSource.rows");
    return rows.map(row => ({ ...row, addressedToAgent: readAddressedToAgent(row.addressedToAgent) }));
  }

  /** Return the best eligible manual source, including its raw ownership and retention fields. */
  async findMergeCandidate(vector, mergeThreshold, duplicateThreshold, eligible = null, page) {
    await this.init();
    if (!(await this._hasAnyRows("MemoryDB.findMergeCandidate.countRows"))) return null;
    const [best] = await this._storeCandidates(vector, hit => hit.score >= mergeThreshold && hit.score < duplicateThreshold
      && canUseForAutomation(hit.entry) && !hasMessageProvenance(hit.entry) && !groupSpeakerKey(hit.entry)
      && (!eligible || eligible(hit)), 1, mergeThreshold, page);
    return best || null;
  }

  async vectorSearchActive(vector, limit, page) {
    this._assertTrustedPath();
    const fetchLimit = Math.max(limit, Math.min(limit * 3, 100));
    try {
      const builder = withTrueDistances(this.table.vectorSearch(vector), limit);
      if (typeof builder.where === "function") {
        // (status = 'active' OR status IS NULL) parenthesized on its own —
        // AND binds tighter than OR in SQL, so appending the epistemicStatus
        // clause unparenthesized here would let an invalidated row with
        // status='active' through.
        const review = criticalRecallClause(this.schemaFieldNames);
        const where = "(status = 'active' OR status = '' OR status IS NULL) AND (epistemicStatus IS NULL OR epistemicStatus != 'invalidated')";
        const rows = await this._read(builder.where(review ? `${where} AND ${review}` : where).limit(limit).toArray(), "MemoryDB.vectorSearchActive");
        if (page) Object.assign(page, { more: rows.length === limit, last: rows.at(-1) });
        return rows.filter((row) => !isWithheldFromRecall(row));
      }
    } catch (err) {
      // Older LanceDB/query-builder surfaces and old schemas fall back here.
      // Timeouts must not be swallowed by the fallback path.
      if (err instanceof TimeoutError) throw err;
      this.logger?.debug?.(`memory-lancedb-namespaced: filtered vector search failed; filtering after the read: ${describeError(err)}`);
    }
    const rows = await this._read(withTrueDistances(this.table.vectorSearch(vector), fetchLimit).limit(fetchLimit).toArray(), "MemoryDB.vectorSearchActive.fallback");
    const active = rows.filter(row => (!row.status || row.status === "active") && !isWithheldFromRecall(row)
      && row.epistemicStatus !== "invalidated");
    if (page) Object.assign(page, { more: active.length > limit || rows.length === fetchLimit, last: active[limit - 1] ?? rows.at(-1) });
    return active.slice(0, limit);
  }

  /**
   * Audit-Recovery-Suche: findet bereits soft-deleted Zeilen (status="deleted").
   * Nur für die Idempotenz-/Audit-Recovery des memory_forget-Query-Pfads gedacht —
   * normale Suche verwendet ausschließlich vectorSearchActive. Bewertet
   * `_distance` exakt wie `search()` und filtert nach `minScore`. Liefert nur
   * IDs + Score, niemals Klartext gelöschter Inhalte.
   */
  async searchDeleted(vector, limit, minScore = 0.3) {
    this._assertTrustedPath();
    await this.init();
    if (!(await this._hasAnyRows("MemoryDB.searchDeleted.countRows"))) return [];
    const fetchLimit = Math.max(limit, Math.min(limit * 3, 100));
    let rows = null;
    try {
      const builder = withTrueDistances(this.table.vectorSearch(vector), limit);
      if (typeof builder.where === "function") {
        rows = await this._read(builder.where("status = 'deleted'").limit(limit).toArray(), "MemoryDB.searchDeleted");
      }
    } catch (err) {
      if (err instanceof TimeoutError) throw err;
      this.logger?.debug?.(`memory-lancedb-namespaced: filtered search of deleted rows failed; filtering after the read: ${describeError(err)}`);
    }
    if (rows === null) {
      rows = await this._read(withTrueDistances(this.table.vectorSearch(vector), fetchLimit).limit(fetchLimit).toArray(), "MemoryDB.searchDeleted.fallback");
    }
    return (rows || [])
      .filter((row) => row.status === "deleted")
      .map((row) => ({ id: row.id, score: distanceToScore(row._distance) }))
      .filter((r) => r.score >= minScore)
      .slice(0, limit);
  }

  /** @param {string} id @returns {string} Mutation key shared with the command adapter. */
  writeKey(id) {
    return `${this.registryRoot || dirname(this.dbPath)}:${id}`;
  }

  _inventoryWrite(run, removedIds) {
    const { agentId } = splitAgentDbPath(this.dbPath);
    return withInventoryWrite(this.registryRoot || dirname(this.dbPath), agentId, () => {
      // Scoped table batches use this lock directly, without _write.
      const pending = run();
      this.writeGate?.trackWrite?.(pending);
      return pending;
    }, removedIds);
  }

  async delete(id) {
    return withMemoryWriteLock([this.writeKey(id)], () => this._delete(id));
  }

  async _delete(id, expectedCount = 1) {
    this._assertWritable("delete");
    await this.init();
    // safeUuid wirft Error wenn id nicht exakt UUID-Format hat
    const safe = safeUuid(id);
    const where = `id = "${safe}"`;
    // A late preflight read alone must never count as a successful deletion.
    // Keep the entire operation, including verification, in one settlement.
    const deletion = async () => {
      if (expectedCount < 1 || Number(await this.table.countRows(where)) !== expectedCount) throw new Error("Missing or ambiguous deletion target");
      this._assertWritable("delete");
      const result = await this.table.delete(where);
      this._hasRowsKnownTrue = false;
      const verified = result?.rowsDeleted != null
        ? Number(result.rowsDeleted) === expectedCount : Number(await this.table.countRows(where)) === 0;
      if (!verified) throw new Error("Unexpected memory deletion count");
    };
    await this._inventoryWrite(() => this._write(deletion(), `MemoryDB.delete:${safe}`), () => this._mirrorSources(where));
  }

  /** What the mirror notes of these rows were made from. Read before a deletion. */
  _mirrorSources(where) {
    const fields = ["id", "text", ...MIRROR_SOURCE_FIELDS].filter((name) => this.schemaFieldNames?.has(name));
    return this._read(this.table.query().where(where).select(fields).toArray(), "MemoryDB.mirrorSources");
  }

  /**
   * Kanonischer Tombstone-Vorgang (soft-delete statt physischer Löschung).
   * Setzt `status="deleted"` und `epistemicStatus="invalidated"`; die Zeile
   * bleibt erhalten (Fingerprint/Audit), ist aber aus Active-Scans ausgeschlossen.
   *
   * @param {string} id
   * @param {object} [patch] zusätzliche Spaltenwerte
   * @returns {Promise<{ok: boolean, id: string, alreadyTombstoned?: boolean, notFound?: boolean}>}
   */
  async tombstone(id, patch = {}) {
    return withMemoryWriteLock([this.writeKey(id)], () => this._tombstone(id, patch));
  }

  async _tombstone(id, patch = {}) {
    this._assertWritable("tombstone");
    await this.init();
    const safe = safeUuid(id);
    return this._inventoryWrite(() => this._write(tombstoneUniqueRow(this.table, safe, row => {
      this._assertWritable("tombstone");
      return patchExistingRow(row, patch);
    }), "MemoryDB.tombstone:" + safe), [safe]);
  }

  async getById(id) {
    await this.init();
    const safe = safeUuid(id);
    return this._uniqueRow(safe, "MemoryDB.getById:");
  }

  async _uniqueRow(safe, label) {
    const rows = await this._read(this.table.query().where(`id = "${safe}"`).limit(2).toArray(), label + safe);
    if (rows?.length > 1) throw Object.assign(new Error("Ambiguous memory ID"), { code: "PLUR1BUS_AMBIGUOUS_ID" });
    return rows && rows.length > 0 ? rows[0] : null;
  }

  /** Of these memories, those that are gone or no longer active, with the row that is left. */
  async findRemoved(ids) {
    const rows = await this._newestRows(ids, MIRROR_SOURCE_FIELDS);
    return new Map(ids.filter((id) => !isCurrentMemoryRow(rows.get(id))).map((id) => [id, rows.get(id) ?? null]));
  }

  /** Of these memories, those that are active but that `mayMirror` keeps out of a vault. */
  async findWithheld(ids, mayMirror) {
    const rows = await this._newestRows(ids, MIRROR_ACCESS_FIELDS);
    return new Map([...rows].filter(([, row]) => isCurrentMemoryRow(row) && !mayMirror(row)));
  }

  // Every block is a scan of the table, so it is large and leaves the vectors out.
  async _newestRows(ids, extraFields) {
    if (await this.init() === false || !this.table) throw new Error("Memory store unavailable");
    const fields = [...new Set(["id", "status", "epistemicStatus", "expiresAt", ...extraFields, ...ROW_VERSION_FIELDS])]
      .filter((name) => this.schemaFieldNames?.has(name));
    const rows = new Map();
    for (let i = 0; i < ids.length; i += 2_000) {
      const inList = ids.slice(i, i + 2_000).map((id) => sqlString(safeUuid(id))).join(", ");
      const found = await this._read(this.table.query().where(`id IN (${inList})`).select(fields).toArray(), "MemoryDB.newestRows");
      for (const row of found) keepRowOfId(rows, row);
    }
    return rows;
  }

  /**
   * Batch lookup of memories by ID using chunked SQL `IN (...)` queries.
   * For reading only: of several rows with one ID the newest current one is returned,
   * while `getById` and every write refuse such an ID.
   * @param {string[]} ids
   * @returns {Promise<Map<string, object>>}
   */
  async getByIds(ids) {
    await this.init();
    const result = new Map();
    if (!this.table || !Array.isArray(ids) || ids.length === 0) return result;
    const safeIds = [];
    const seen = new Set();
    for (const raw of ids) {
      if (typeof raw !== "string" || !raw) continue;
      let safe;
      try {
        safe = safeUuid(raw);
      } catch {
        continue;
      }
      if (seen.has(safe)) continue;
      seen.add(safe);
      safeIds.push(safe);
    }
    if (safeIds.length === 0) return result;
    const CHUNK_SIZE = 50;
    for (let i = 0; i < safeIds.length; i += CHUNK_SIZE) {
      const chunk = safeIds.slice(i, i + CHUNK_SIZE);
      const inList = chunk.map((id) => sqlString(id)).join(", ");
      const rows = await this._read(
        readRowsOfIds(this.table, `id IN (${inList})`, chunk.length),
        `MemoryDB.getByIds:${chunk.length}`,
      );
      for (const row of rows || []) {
        if (row?.id) keepRowOfId(result, row);
      }
    }
    return result;
  }

  async update(id, patch, options) {
    return withMemoryWriteLock([this.writeKey(id)], () => this._update(id, patch, options));
  }

  async _update(id, patch, { signal, beforeCommit } = {}) {
    this._assertWritable("update");
    await this.init();
    const safe = safeUuid(id);
    const existing = await this._uniqueRow(safe, "MemoryDB.update.query:");
    if (!existing) throw new Error("Memory not found: " + id);
    const patchObject = patchExistingRow(existing, patch);
    if (isContentChangingUpdate(existing, patchObject)) {
      const { baseDbPath: physicalRoot, agentId } = splitAgentDbPath(this.dbPath);
      const baseDbPath = this.registryRoot || physicalRoot;
      await this.recoverWrites?.(this, agentId);
      const nextText = Object.hasOwn(patchObject, "text") ? patchObject.text : existing.text;
      const guardContext = {
        baseDbPath,
        agentId: existing.agentId || existing.storedBy || agentId,
        text: nextText || patchObject.summary || existing.summary || "",
        scope: existing.scope || "agent-private",
        workspaceIdentity: existing.workspaceId || existing.workspaceKey || "",
        ownerUserId: existing.ownerUserId || "",
      };
      let guard = assertCardWriteAllowed(guardContext);
      if (guard.allowed && (existing.origin === "group" || patchObject.origin === "group")) {
        const proposed = groupSpeakerBody({ ...existing, ...patchObject, text: guardContext.text });
        const body = (proposed === guardContext.text
          ? groupSpeakerBody({ ...existing, text: guardContext.text })
          : proposed).trim();
        if (body && body !== guardContext.text) guard = assertCardWriteAllowed({ ...guardContext, text: body });
      }
      if (!guard.allowed) {
        const error = new Error("tombstone_blocked");
        error.action = "tombstone_blocked";
        error.reason = "tombstone_blocked";
        throw error;
      }
    }
    // Statusvalidierung: unbekannte Statuswerte dürfen nie gespeichert werden.
    if (Object.hasOwn(patchObject, "status") && patchObject.status !== "") {
      patchObject.status = safeStatus(patchObject.status);
    }
    const commit = run => this._inventoryWrite(async () => {
      signal?.throwIfAborted();
      if (beforeCommit && !await beforeCommit(existing)) return false;
      signal?.throwIfAborted();
      this._assertWritable("update");
      await run();
    }, patchObject.status && patchObject.status !== "active" ? [safe] : undefined);
    // An adapter may have added the nullable receipt since this handle opened.
    // Never let schema filtering separate the counter from its receipt.
    if ("retrievalOperationId" in patchObject) {
      if (!this.schemaFieldNames?.has("retrievalOperationId")) await this.refreshSchemaFields();
      if (!this.schemaFieldNames.has("retrievalOperationId") || !this.schemaFieldNames.has("retrievalCount")) {
        throw new Error("Missing retrieval booking columns");
      }
    }
    const schemaFields = this.schemaFieldNames || new Set(Object.keys(existing));
    if (typeof this.table.update === "function") {
      const values = {};
      for (const [key, value] of Object.entries(patchObject)) {
        if (key === "id" || !schemaFields.has(key)) continue;
        if (key === "addressedToAgent") {
          const addressed = readAddressedToAgent(value);
          values[key] = addressed === null ? "" : String(addressed);
        } else if (key === "confirmed") {
          const confirmed = isConfirmedValue(value);
          values[key] = this.confirmedIsNumeric ? (confirmed ? 1 : 0) : confirmed;
        } else {
          values[key] = key === "vector" ? normalizeVectorValue(value) : value;
        }
      }
      if (Object.keys(values).length > 0) {
        return commit(() => this._write(
          Promise.resolve(this.table.update({ where: `id = "${safe}"`, values })).then(result => {
            if (result?.rowsUpdated !== undefined && Number(result.rowsUpdated) !== 1) throw new Error("Unexpected update count");
            return result;
          }),
          `MemoryDB.update.inPlace:${safe}`,
        ));
      }
      return;
    }

    const updated = { ...existing, ...patchObject, id: existing.id };
    const normalizedUpdated = this.normalizeEntryForTable(updated);
    // Keep the lock through the entire native operation. A timeout is not
    // evidence of insert failure and must never start a competing restore.
    const replace = async () => {
      signal?.throwIfAborted();
      const removed = await this.table.delete(`id = "${safe}"`);
      if (removed?.rowsDeleted !== undefined && Number(removed.rowsDeleted) !== 1) throw new Error("Unexpected replacement count");
      try {
        await this.table.add([normalizedUpdated]);
      } catch (addErr) {
        try {
          await this.table.add([this.normalizeEntryForTable(existing)]);
        } catch (restoreErr) {
          this.logger?.warn?.(`memory-lancedb-namespaced: MemoryDB.update restore failed id=${safe}`);
          throw new AggregateError(
            [addErr, restoreErr],
            `MemoryDB.update replacement and restore failed for ${safe}`,
          );
        }
        throw addErr;
      }
    };
    return commit(() => this._write(replace(), `MemoryDB.update.replace:${safe}`));
  }

  normalizeActiveScanRow(r, { withVectors = false } = {}) {
    return {
      id: r.id,
      type: r.type || "memory",
      confirmed: isConfirmedValue(r.confirmed),
      epistemicStatus: r.epistemicStatus || "",
      expiresAt: r.expiresAt ?? 0,
      // LanceDB liefert ein Arrow-Vector-Objekt, kein Array. Der frühere
      // Array.isArray-Test machte jeden Vektor zu null, die Link-Erkennung
      // übersprang deshalb seit Juni jede Zeile (processed 0, skipped 500).
      vector: withVectors ? plainScanVector(r.vector) : null,
      text: r.text || "",
      summary: r.summary || "",
      category: r.category || "",
      importance: r.importance ?? 0.5,
      createdAt: r.createdAt || "",
      scope: r.scope || "agent-private",
      agentId: r.agentId || "",
      storedBy: r.storedBy || "",
      workspaceId: r.workspaceId || "",
      workspaceKey: r.workspaceKey || "",
      memoryKind: r.memoryKind ?? "memory",
      ownerUserId: r.ownerUserId || "",
      status: r.status || "active",
      updatedAt: r.updatedAt ?? 0,
      versionCreatedAt: r.versionCreatedAt ?? 0,
      sourceTimestamp: r.sourceTimestamp ?? 0,
      // Carry protection flags and strength so GC honors neverForget/core/minMemoryStrength.
      neverForget: r.neverForget,
      memoryClass: r.memoryClass,
      ...(r.memoryStrength !== undefined && r.memoryStrength !== null && Number.isFinite(Number(r.memoryStrength))
        ? { memoryStrength: Number(r.memoryStrength) }
        : {}),
    };
  }

  // Scan-Spalten sind für Active- und Collectable-Scan identisch.
  _buildScanQuery(statusWhere, { withVectors = false, fields = null } = {}) {
    this._assertTrustedPath();
    let query = this.table.query().where(statusWhere);
    if (typeof query.select === "function") {
      // Vektoren nur auf Anforderung: der GC scannt bis zu 150 000 Zeilen und
      // braucht sie nicht, die Link-Erkennung schon.
      query = query.select(fields ? fields.filter((name) => this.schemaFieldNames?.has(name)) : [
        "id", "type", ...(withVectors ? ["vector"] : []), "text", "summary", "category", "importance", "createdAt",
        ...["confirmed", "epistemicStatus", "expiresAt", "memoryStrength"].filter((name) => this.schemaFieldNames?.has(name)),
        "scope", "agentId", "storedBy", "workspaceId", "workspaceKey", "memoryKind", "ownerUserId", "status",
        "updatedAt", "versionCreatedAt", "sourceTimestamp", "neverForget", "memoryClass",
      ]);
    }
    return query;
  }

  buildActiveScanQuery(options = {}) {
    // Fail-closed Whitelist: NUR "active" (oder legacy NULL/leer) gilt als aktiv.
    // Ein unbekannter/falsch geschriebener Status (z. B. "archvied") wird NICHT
    // als aktiv interpretiert. (Vorher: Negativliste != deleted/archived, die
    // jeden Tippfehler als aktiv durchließ.)
    //
    // `superseded` ist hier bewusst NICHT enthalten: Recall, Shared Search und
    // die Vault-Notizen sollen keine überholten Fassungen sehen. Der GC braucht
    // sie trotzdem — dafür gibt es buildCollectableScanQuery().
    return this._buildScanQuery("status IS NULL OR status = 'active' OR status = ''", options);
  }

  /**
   * Scan für die Garbage Collection: alles, was noch Platz belegt und noch nicht
   * archiviert oder getombsteint ist — also zusätzlich `superseded`.
   *
   * Muss mit der Sammelbarkeits-Definition in lib/garbage-collector.js
   * (alles außer "archived"/"deleted") übereinstimmen. Seit Forget nur noch
   * soft-deleted, ist dies der einzige Pfad, über den überholte Fassungen
   * überhaupt noch Archivkandidaten werden können.
   *
   * `fields` beschränkt den Scan auf diese Spalten (soweit vorhanden).
   */
  buildCollectableScanQuery({ fields = null } = {}) {
    return this._buildScanQuery("status IS NULL OR status = 'active' OR status = '' OR status = 'superseded'", { fields });
  }

  async *_scanBatches(buildQuery, label, options = {}) {
    await this.init();
    const batchSize = Math.max(1, Math.min(Number(options.batchSize || 500), 5000));
    let offset = 0;
    const nextPage = openRowPages(buildQuery, { read: pending => this._read(pending, `${label}:${offset}`) });
    while (true) {
      const rows = await nextPage(batchSize);
      if (!rows || rows.length === 0) break;
      yield rows.map((r) => this.normalizeActiveScanRow(r, { withVectors: options.withVectors === true }));
      if (rows.length < batchSize) break;
      offset += rows.length;
    }
  }

  async *scanActiveBatches(options = {}) {
    yield* this._scanBatches(() => this.buildActiveScanQuery({ withVectors: options.withVectors === true }), "MemoryDB.scanActiveBatches", options);
  }

  async *scanCollectableBatches(options = {}) {
    yield* this._scanBatches(() => this.buildCollectableScanQuery({ fields: options.fields }), "MemoryDB.scanCollectableBatches", options);
  }

  async scanActive(options = {}) {
    const rows = [];
    for await (const batch of this.scanActiveBatches(options)) {
      rows.push(...batch);
    }
    return rows;
  }

  async scanCollectable(options = {}) {
    const rows = [];
    for await (const batch of this.scanCollectableBatches(options)) {
      rows.push(...batch);
    }
    return rows;
  }

  async purgeExpired() {
    this._assertWritable("purgeExpired");
    await this.init();
    const now = safeTimestamp(Date.now());
    const protectedWhere = "(neverForget IS NULL OR neverForget = 0) AND (memoryClass IS NULL OR memoryClass != 'core')";
    const expired = `expiresAt > 0 AND expiresAt < ${now} AND ${protectedWhere}`;
    await this._inventoryWrite(() => {
      this._assertWritable("purgeExpired");
      return this._write(this.table.delete(expired), "MemoryDB.purgeExpired");
    }, () => this._mirrorSources(expired));
  }

  /**
   * Hot-path wrapper that skips purgeExpired() if it ran for this DB recently.
   * Used by before_prompt_build; explicit/admin calls still use purgeExpired().
   */
  purgeExpiredThrottled(logger) {
    try {
      this._assertWritable("purgeExpiredThrottled");
    } catch (error) {
      // A maintenance hold (re-embedding freeze) is expected and short: skip the purge quietly instead of a warning per prompt.
      if (error?.code === "migration_switching") return Promise.resolve();
      throw error;
    }
    const last = purgeThrottleMap.get(this.dbPath);
    if (last && Date.now() - last < PURGE_THROTTLE_MS) {
      return Promise.resolve();
    }
    purgeThrottleMap.set(this.dbPath, Date.now());
    return this.purgeExpired().catch(async (e) => {
      await waitForTimeoutSettlement(e);
      logger?.warn?.(`memory-lancedb-namespaced: purgeExpired failed: ${describeError(e)}`);
    });
  }
}

function pathEntryExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
    throw error;
  }
}

function deriveExpectedCanonicalTarget(path) {
  const missingParts = [];
  const absolutePath = resolve(path);
  let existingAncestor = absolutePath;
  while (!pathEntryExists(existingAncestor)) {
    const parent = dirname(existingAncestor);
    if (parent === existingAncestor) throw new Error(`No existing ancestor for DB path: ${path}`);
    missingParts.unshift(basename(existingAncestor));
    existingAncestor = parent;
  }
  const canonicalAncestor = realpathSync(existingAncestor);
  return {
    absolutePath,
    expectedTarget: missingParts.length > 0
      ? resolveInside(canonicalAncestor, ...missingParts)
      : canonicalAncestor,
  };
}

// Keep the checked row and the audited prior state current until update
// completes. MemoryDB.update re-enters this same per-card lock.
function applyAuditedRowPatch(db, id, opts, build) {
  return withMemoryWriteLock([db.writeKey?.(id) || id], async () => {
    const record = await db.getById(id);
    if (!record) return { ok: false, reason: "not_found" };
    const acl = checkAccess(opts.ctx, record);
    if (!acl.allowed) return { ok: false, reason: acl.reason };
    const { patch, audit, reason } = build(record);
    if (!patch) return { ok: false, reason };
    if (!appendDestructiveOpLog(opts.workspaceDir, {
      ...audit,
      memoryId: id,
      agentId: opts.ctx?.agentId || null,
      userPrincipal: opts.ctx?.userPrincipal || null,
      timestamp: new Date().toISOString(),
    })) return { ok: false, reason: "audit_unavailable" };
    await db.update(id, patch);
    return { ok: true, patch };
  });
}

/**
 * Applies an epistemic-status transition to a LanceDB memory row.
 *
 * Thin persistence adapter — the actual matrix/actor-tier/authorization
 * validation lives in transitionEpistemicStatus() (lib/epistemic-status.js).
 * This function only: (1) enforces the same fail-closed checkAccess() gate
 * every other memory mutation goes through, (2) persists via the existing
 * MemoryDB.update() in-place patch mechanism, (3) writes the existing
 * destructive-op audit log — no new authorization surface, no new audit file.
 *
 * @param {object} db MemoryDB instance (getById()/update()).
 * @param {string} id memory id
 * @param {string} nextStatus target epistemicStatus
 * @param {{ctx: object, actor: string, actorTier?: string, reason?: string, evidence?: string, authorized?: boolean, expectedStatus?: string, workspaceDir: string, now?: number}} opts
 * @returns {Promise<{ok: boolean, patch?: object, reason?: string}>}
 */
export async function applyEpistemicStatusToLanceDb(db, id, nextStatus, opts = {}) {
  return applyAuditedRowPatch(db, id, opts, (record) => {
    if (opts.expectedStatus !== undefined && normalizeEpistemicStatus(record.epistemicStatus) !== normalizeEpistemicStatus(opts.expectedStatus)) {
      return { reason: "stale" };
    }
    const patch = transitionEpistemicStatus(record, nextStatus, opts);
    return { patch, audit: {
      operation: "trust_transition",
      previousEpistemicStatus: patch.previousEpistemicStatus,
      newEpistemicStatus: patch.epistemicStatus,
      actor: patch.epistemicStatusActor,
      reason: patch.epistemicStatusReason,
      evidence: opts.evidence || "",
    } };
  });
}

/**
 * Closes an existing memory row's validity window (Phase 2 — Bi-Temporal
 * Memory) with a real, asserted boundary — NOT a version-chain edit (see
 * plan §0/§7a): "Firma A" stays `status: "active"`, only its `validUntil`
 * is set. Mirrors applyEpistemicStatusToLanceDb()'s structure exactly: same
 * fail-closed checkAccess() gate, same in-place MemoryDB.update() patch
 * mechanism, same destructive-op audit log (no new audit file).
 *
 * @param {object} db MemoryDB instance (getById()/update()).
 * @param {string} id memory id
 * @param {*} validUntil caller-asserted end-of-validity boundary (ISO date/ms/etc.)
 * @param {{ctx: object, actor: string, reason?: string, workspaceDir: string, now?: number}} opts
 * @returns {Promise<{ok: boolean, patch?: object, reason?: string}>}
 */
export async function applyValidTimeCloseToLanceDb(db, id, validUntil, opts = {}) {
  return applyAuditedRowPatch(db, safeUuid(id), opts, (record) => {
    const patch = buildValidTimeClosePatch(record, {
      validUntil,
      actor: opts.actor,
      reason: opts.reason,
      now: opts.now,
    });
    return { patch, audit: {
      operation: "validity_close",
      previousValidUntil: Number(record.validUntil || 0),
      newValidUntil: patch.validUntil,
      actor: opts.actor,
      reason: opts.reason || "",
    } };
  });
}

/**
 * Maps a canonical memory request ctx onto the requester shape
 * isNeoRecordAccessible() expects. Same field-precedence style as the
 * plugin-internal neoRequester(ctx, event) helper (workspaceKey preferred
 * over a bare workspaceId; this module-level function has no access to
 * that closure, so the mapping is duplicated rather than shared) — but NOT
 * an exact copy: this accepts the canonical memory-request-context shape
 * (ctx.workspaceIdentity, ctx.userPrincipal) that checkAccess() and
 * applyEpistemicStatusToLanceDb() already use, since that is the ctx shape
 * a symmetric caller of this function's LanceDB sibling would pass, not
 * the narrower ctx+event shape neoRequester() is tuned for.
 *
 * @param {object} [ctx]
 * @returns {{requesterAgentId: string, requesterWorkspaceKey: string, requesterOwnerId: string}}
 */
function deriveNeoRequesterFromCtx(ctx = {}) {
  return {
    requesterAgentId: typeof ctx?.agentId === "string" ? ctx.agentId.trim() : "",
    requesterWorkspaceKey: [ctx?.workspaceKey, ctx?.workspaceIdentity, ctx?.workspaceId]
      .find((value) => typeof value === "string" && value.trim()) || "",
    requesterOwnerId: [ctx?.ownerId, ctx?.userPrincipal, ctx?.userId]
      .find((value) => typeof value === "string" && value.trim()) || "",
  };
}

/**
 * Applies an epistemic-status transition to a NEO record (candidate or
 * behavior card), persisted the same way transitionRecordStatus() results
 * already are — an append to the NEO store's candidates/behavior-cards log.
 *
 * Fail-closed like its LanceDB sibling applyEpistemicStatusToLanceDb(): NEO
 * records use their own scope model (visibility.scope / origin.scope +
 * isNeoRecordAccessible()), not checkAccess(), so this calls that instead.
 * This function is not wired into any command handler yet (see plan §11/
 * final report) — the gate exists anyway, on the same "no unauthorized
 * mutation API, wired or not" principle as every other mutation path in
 * this file.
 *
 * @param {object} store NEO store (appendCandidateRevisions()/appendBehaviorCards()/appendEmbeddingQueue()).
 * @param {object} item current NEO record.
 * @param {string} nextStatus target epistemicStatus.
 * @param {{ctx?: object, actor: string, actorTier?: string, reason?: string, evidence?: string, authorized?: boolean, now?: number, isBehaviorCard?: boolean}} opts
 * @returns {{ok: boolean, updated?: object, reason?: string}}
 */
export function applyEpistemicStatusToNeo(store, item, nextStatus, opts = {}) {
  const requester = deriveNeoRequesterFromCtx(opts.ctx);
  if (!isNeoRecordAccessible(item, requester)) {
    return { ok: false, reason: "acl.denied" };
  }
  const patch = transitionEpistemicStatus(item, nextStatus, opts);
  // A metadata-only change needs a revision even with identical content.
  // Behavior cards use updatedAt to distinguish a revision from a duplicate.
  const updatedAt = new Date(Math.max(neoRevisionTimeMs(item), patch.epistemicStatusUpdatedAt)).toISOString();
  const updated = { ...item, ...patch, updatedAt };
  delete updated.embedding; // Hydrated sidecar vectors stay outside the journal.
  let appended;
  if (opts.isBehaviorCard) appended = store.appendBehaviorCards([updated]);
  else if (store.appendCandidateRevisions) appended = store.appendCandidateRevisions([updated])?.appended;
  else appended = store.appendCandidates([updated]);
  if (!Array.isArray(appended) || !appended.some(row => row.id === item.id && row.epistemicStatus === patch.epistemicStatus)) {
    return { ok: false, reason: "revision_not_written" };
  }
  store.appendEmbeddingQueue?.([updated]);
  return { ok: true, updated };
}

export { MAX_BACKGROUND_LIFECYCLE_ERRORS, waitForTimeoutSettlement, MemoryDB, pathEntryExists, deriveExpectedCanonicalTarget };
