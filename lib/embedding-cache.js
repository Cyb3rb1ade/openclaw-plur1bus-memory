/**
 * lib/embedding-cache.js
 *
 * v2 embedding cache: in-memory LRU+TTL plus optional persistent SQLite backend,
 * request coalescing, hit-rate metrics, and byte-size limits with TTL/LRU eviction.
 */

import { identityId } from "./providers/embedding-identity.js";
import { hash as cryptoHash } from "node:crypto";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { safeAgentId, resolveInside } from "./sql-safety.js";
import { securePath } from "./platform.js";
import { safeDebug, safeWarn } from "./safe-logging.js";

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_TTL_MS = 300_000;
const CACHE_VERSION = "v2-exact";
const DEFAULT_MAX_BYTES_AGENT = 1 * 1024 * 1024 * 1024;
const DEFAULT_MAX_BYTES_SHARED = 5 * 1024 * 1024 * 1024;
const PERSIST_METADATA_BYTES = 256;
const SOFT_LIMIT_RATIO = 0.9;
const SQLITE_CLEANUP_BATCH_SIZE = 8;
const SQLITE_CLEANUP_MAX_ROWS = 256;
const SQLITE_CHECKPOINT_BUSY_TIMEOUT_MS = 50;
const SQLITE_CHECKPOINT_MAX_ATTEMPTS = 64;
const DB_RETRY_BASE_MS = 100;
const DB_RETRY_MAX_MS = 1_000;
const ACCESS_TOUCH_THROTTLE_MS = 60_000;
const GET_DB_IN_CHUNK_SIZE = 64;
const BINARY_F64_MAGIC = Buffer.from([0x46, 0x36, 0x34, 0x00]); // "F64\0"

/**
 * Encode a numeric vector as a compact, bit-identical IEEE-754 Float64 BLOB.
 * @param {number[]|ArrayLike<number>} vector
 * @returns {Buffer}
 */
export function encodeVectorBlob(vector) {
  const len = vector.length;
  const buf = Buffer.allocUnsafe(4 + len * 8);
  BINARY_F64_MAGIC.copy(buf, 0);
  for (let i = 0; i < len; i++) {
    buf.writeDoubleLE(vector[i], 4 + i * 8);
  }
  return buf;
}

/**
 * Decode a stored vector BLOB, supporting both binary Float64 ("F64\0") and
 * legacy UTF-8 JSON arrays transparently.
 * @param {Buffer|Uint8Array|ArrayBufferView} raw
 * @returns {number[]}
 */
export function decodeVectorBlob(raw) {
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  if (
    buf.byteLength >= 4
    && buf[0] === 0x46 && buf[1] === 0x36 && buf[2] === 0x34 && buf[3] === 0x00
    && (buf.byteLength - 4) % 8 === 0
  ) {
    const count = (buf.byteLength - 4) / 8;
    const out = new Array(count);
    for (let i = 0; i < count; i++) {
      out[i] = buf.readDoubleLE(4 + i * 8);
    }
    return out;
  }
  return JSON.parse(buf.toString("utf8"));
}

/**
 * Preserve the exact provider input, including casing and whitespace.
 * @param {unknown} text
 * @returns {string}
 */
function normalizeText(text) {
  return String(text ?? "");
}

/**
 * SHA-256 Hex-Hash eines Strings.
 * @param {string} value
 * @returns {string}
 */
function sha256Hex(value) {
  return cryptoHash("sha256", value, "hex");
}

/**
 * Baue den persistierten/volatile Cache-Key und seinen Hash.
 * @param {Object} parts
 * @param {string} parts.provider
 * @param {string} parts.model
 * @param {number} parts.dimensions
 * @param {string} parts.scopeId
 * @param {string} parts.cacheVersion
 * @param {string} parts.textHash
 * @returns {{ key: string, keyHash: string }}
 */
function buildKey({ provider, model, dimensions, scopeId, cacheVersion, textHash, identityHash = "legacy" }) {
  const key = `${provider}\x00${model}\x00${dimensions}\x00${scopeId}\x00${cacheVersion}\x00${identityHash}\x00${textHash}`;
  return { key, keyHash: sha256Hex(key) };
}

/**
 * Sichere Verzeichnis-/Dateinamen für eine Scope-ID.
 * @param {string} scopeId
 * @returns {string}
 */
function sanitizeScopeDir(scopeId) {
  try {
    return safeAgentId(scopeId);
  } catch {
    return `scope-${sha256Hex(scopeId).slice(0, 24)}`;
  }
}

/**
 * Erzeugt eine neue Embedding-Cache-Instanz.
 *
 * @param {Object} [options]
 * @param {number} [options.maxEntries=128]
 * @param {number} [options.ttlMs=300000]
 * @param {boolean} [options.enabled=true]
 * @param {boolean} [options.coalesce=true]
 * @param {boolean} [options.persist=false]
 * @param {boolean} [options.persistDebug=false] Store the plain text of every entry as well
 * @param {boolean} [options.metrics=false]
 * @param {"agent"|"shared"} [options.scope="agent"]
 * @param {number} [options.maxBytes]
 * @param {string} [options.cacheBasePath]
 * @param {string} [options.provider]
 * @param {string} [options.model]
 * @param {number} [options.dimensions]
 * @param {Object} [options.logger]
 * @param {(path: string, options: {mode: number}) => unknown} [options.secureFile] Restricts a file to the owner
 * @returns {Object}
 */
export function createEmbeddingCache({
  maxEntries = DEFAULT_MAX_ENTRIES,
  ttlMs = DEFAULT_TTL_MS,
  enabled = true,
  coalesce = true,
  persist = false,
  persistDebug = false,
  metrics = false,
  scope = "agent",
  maxBytes,
  cacheBasePath,
  provider: defaultProvider = "legacy",
  model: defaultModel = "legacy",
  dimensions: defaultDimensions = 0,
  identity: defaultIdentity = null,
  logger,
  secureFile = securePath,
} = {}) {
  /** @type {Map<string, { vector: number[], expiryTime: number }>} */
  const map = new Map();
  /** @type {Map<string, number>} */
  const expiryMap = new Map();
  /** @type {Map<string, Promise<Map<string, number[]>>>} */
  const inflight = new Map();

  const metricsState = {
    requests: 0,
    hits: 0,
    memoryHits: 0,
    persistHits: 0,
    misses: 0,
    coalesced: 0,
    persistWrites: 0,
    persistWriteSkipped: 0,
    errors: 0,
  };

  /** @type {Map<string, import("node:sqlite").DatabaseSync>} */
  const dbByPath = new Map();
  /** @type {Map<string, object>} */
  const stmtsByPath = new Map();
  /** @type {Map<string, string>} */
  const dbPathByScope = new Map();
  /** @type {Map<string, Promise<{database: import("node:sqlite").DatabaseSync, dbPath: string}|null>>} */
  const dbOpenByPath = new Map();
  let finalized = false;
  /** @type {Map<string, {failures: number, retryAt: number}>} */
  const dbFailureByPath = new Map();
  let sqliteModule = null;

  function sweepExpired() {
    const now = Date.now();
    for (const [key, expiryTime] of expiryMap) {
      if (expiryTime <= now) {
        map.delete(key);
        expiryMap.delete(key);
      }
    }
  }

  function _resolveScopeId(options = {}) {
    if (options.scopeId) return options.scopeId;
    if (scope === "shared") return "shared";
    return options.agentId || "default";
  }

  function _resolveMaxBytes(options = {}) {
    if (options.maxBytes !== undefined) return options.maxBytes;
    if (maxBytes !== undefined) return maxBytes;
    if (scope === "shared") return DEFAULT_MAX_BYTES_SHARED;
    return DEFAULT_MAX_BYTES_AGENT;
  }

  function _resolveDbPath(options = {}) {
    if (!cacheBasePath) return null;
    const scopeId = _resolveScopeId(options);
    const cachedPath = dbPathByScope.get(scopeId);
    if (cachedPath) return cachedPath;
    const dirName = sanitizeScopeDir(scopeId);
    try {
      // resolveInside() realpath()s the base directory, so a configured but
      // not-yet-created cacheBasePath threw ENOENT here and silently turned
      // embeddingCachePersist into a no-op. The caller asked for a persistent
      // cache, so the directory is ours to create.
      mkdirSync(cacheBasePath, { recursive: true, mode: 0o700 });
      const resolved = resolveInside(cacheBasePath, "embedding-cache-v2", `${dirName}.db`);
      dbPathByScope.set(scopeId, resolved);
      return resolved;
    } catch (err) {
      safeWarn(logger, "embedding-cache", err, { scope: "resolveDbPath" });
      return null;
    }
  }

  function _getStmts(database, dbPath) {
    let stmts = stmtsByPath.get(dbPath);
    if (stmts) return stmts;
    stmts = {
      deleteByKey: database.prepare("DELETE FROM embeddings WHERE key_hash = ?"),
      touchAccessed: database.prepare("UPDATE embeddings SET accessed_at = ? WHERE key_hash = ?"),
      selectPrevious: database.prepare("SELECT * FROM embeddings WHERE key_hash = ?"),
      deleteExpired: database.prepare(`
        DELETE FROM embeddings
        WHERE key_hash IN (
          SELECT key_hash
          FROM embeddings
          WHERE expires_at <= ?
          ORDER BY expires_at ASC, accessed_at ASC, created_at ASC
          LIMIT ?
        )
      `),
      upsert: database.prepare(`
        INSERT INTO embeddings
          (key_hash, provider, model, dimensions, scope_id, cache_version, text_hash, vector, debug_text, created_at, accessed_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key_hash) DO UPDATE SET
          provider=excluded.provider,
          model=excluded.model,
          dimensions=excluded.dimensions,
          scope_id=excluded.scope_id,
          cache_version=excluded.cache_version,
          vector=excluded.vector,
          text_hash=excluded.text_hash,
          debug_text=excluded.debug_text,
          created_at=excluded.created_at,
          accessed_at=excluded.accessed_at,
          expires_at=excluded.expires_at
      `),
      checkpoint: database.prepare("PRAGMA wal_checkpoint(TRUNCATE)"),
      busyTimeout: database.prepare("PRAGMA busy_timeout"),
    };
    stmtsByPath.set(dbPath, stmts);
    return stmts;
  }

  function _fileSize(path, scopeName) {
    if (!path || !existsSync(path)) return 0;
    try {
      return statSync(path).size;
    } catch (err) {
      safeDebug(logger, "embedding-cache", err, { scope: scopeName, path });
      return 0;
    }
  }

  function _dbSize(targetDbPath) {
    if (!targetDbPath) return 0;
    return _fileSize(targetDbPath, "dbSize")
      + _fileSize(`${targetDbPath}-wal`, "dbSizeWal")
      + _fileSize(`${targetDbPath}-shm`, "dbSizeShm");
  }

  // The rows can hold the plain text (persistDebug). SQLite gives later -wal and -shm files the mode of the database.
  function _restrictFiles(targetDbPath) {
    for (const path of [targetDbPath, `${targetDbPath}-wal`, `${targetDbPath}-shm`]) {
      try {
        if (existsSync(path)) secureFile(path, { mode: 0o600 });
      } catch (err) {
        safeWarn(logger, "embedding-cache", err, { scope: "restrictFiles" });
      }
    }
  }

  async function _openDb(targetDbPath) {
    let database;
    try {
      if (!sqliteModule) {
        sqliteModule = await import("node:sqlite");
      }
      if (finalized) return null;
      mkdirSync(dirname(targetDbPath), { recursive: true });
      database = new sqliteModule.DatabaseSync(targetDbPath);
      database.exec("PRAGMA busy_timeout=5000;");
      const autoVacuum = Number(database.prepare("PRAGMA auto_vacuum").get()?.auto_vacuum ?? 0);
      if (autoVacuum !== 2) {
        database.exec("PRAGMA auto_vacuum=INCREMENTAL;");
        database.exec("VACUUM;");
      }
      database.exec("PRAGMA journal_mode=WAL;");
      database.exec(`
        CREATE TABLE IF NOT EXISTS embeddings (
          key_hash TEXT PRIMARY KEY,
          provider TEXT NOT NULL,
          model TEXT NOT NULL,
          dimensions INTEGER NOT NULL,
          scope_id TEXT NOT NULL,
          cache_version TEXT NOT NULL,
          text_hash TEXT NOT NULL,
          vector BLOB NOT NULL,
          debug_text TEXT,
          created_at INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_embeddings_expires ON embeddings(expires_at);
        CREATE INDEX IF NOT EXISTS idx_embeddings_accessed ON embeddings(accessed_at);
      `);
      _restrictFiles(targetDbPath);
      dbByPath.set(targetDbPath, database);
      dbFailureByPath.delete(targetDbPath);
      return { database, dbPath: targetDbPath };
    } catch (err) {
      if (database) {
        try {
          database.close();
        } catch (closeErr) {
          safeDebug(logger, "embedding-cache", closeErr, { scope: "ensureDbClose", dbPath: targetDbPath });
        }
      }
      const previousFailures = dbFailureByPath.get(targetDbPath)?.failures ?? 0;
      const failures = previousFailures + 1;
      const retryDelay = failures === 1
        ? 0
        : Math.min(DB_RETRY_BASE_MS * (2 ** Math.min(failures - 2, 10)), DB_RETRY_MAX_MS);
      dbFailureByPath.set(targetDbPath, { failures, retryAt: Date.now() + retryDelay });
      safeWarn(logger, "embedding-cache", err, { scope: "ensureDb", dbPath: targetDbPath });
      return null;
    }
  }

  async function _ensureDb(options = {}) {
    if (!persist || finalized) return null;
    const targetDbPath = _resolveDbPath(options);
    if (!targetDbPath) return null;
    const cached = dbByPath.get(targetDbPath);
    if (cached) return { database: cached, dbPath: targetDbPath };

    const failure = dbFailureByPath.get(targetDbPath);
    if (failure && Date.now() < failure.retryAt) return null;
    const pending = dbOpenByPath.get(targetDbPath);
    if (pending) return pending;

    const openPromise = _openDb(targetDbPath);
    dbOpenByPath.set(targetDbPath, openPromise);
    try {
      return await openPromise;
    } finally {
      if (dbOpenByPath.get(targetDbPath) === openPromise) {
        dbOpenByPath.delete(targetDbPath);
      }
    }
  }

  function _getMemory(keyHash, now) {
    const entry = map.get(keyHash);
    if (!entry) return undefined;
    if (entry.expiryTime <= now) {
      map.delete(keyHash);
      expiryMap.delete(keyHash);
      return undefined;
    }
    map.delete(keyHash);
    map.set(keyHash, entry);
    return entry.vector;
  }

  function _setMemory(keyHash, vector, expiryTime) {
    map.set(keyHash, { vector, expiryTime });
    expiryMap.set(keyHash, expiryTime);
    while (map.size > maxEntries) {
      const first = map.keys().next().value;
      if (first === undefined) break;
      map.delete(first);
      expiryMap.delete(first);
    }
  }

  async function _getDbMany(keyHashes, now, options = {}) {
    const found = new Map();
    if (keyHashes.length === 0) return found;
    const handle = await _ensureDb(options);
    if (!handle || finalized) return found;
    const { database, dbPath } = handle;
    const stmts = _getStmts(database, dbPath);
    const expiredKeys = [];
    const keysToTouch = [];
    try {
      for (let i = 0; i < keyHashes.length; i += GET_DB_IN_CHUNK_SIZE) {
        const chunk = keyHashes.slice(i, i + GET_DB_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const rows = database.prepare(
          `SELECT key_hash, vector, accessed_at, expires_at FROM embeddings WHERE key_hash IN (${placeholders})`,
        ).all(...chunk);
        for (const row of rows) {
          if (row.expires_at <= now) {
            expiredKeys.push(row.key_hash);
            continue;
          }
          if (now - Number(row.accessed_at ?? 0) >= ACCESS_TOUCH_THROTTLE_MS) {
            keysToTouch.push(row.key_hash);
          }
          found.set(row.key_hash, {
            vector: decodeVectorBlob(row.vector),
            expiresAt: Number(row.expires_at),
          });
        }
      }
      if (expiredKeys.length > 0) {
        for (const keyHash of expiredKeys) stmts.deleteByKey.run(keyHash);
      }
      if (keysToTouch.length > 0) {
        for (const keyHash of keysToTouch) stmts.touchAccessed.run(now, keyHash);
      }
      return found;
    } catch (err) {
      safeWarn(logger, "embedding-cache", err, { scope: "getDb", keyCount: keyHashes.length });
      return found;
    }
  }

  function _deleteExpiredBatch(handle, now) {
    const deletion = _getStmts(handle.database, handle.dbPath).deleteExpired.run(now, SQLITE_CLEANUP_MAX_ROWS);
    return Number(deletion.changes ?? 0);
  }

  function _hasCheckpointBudget(handle, checkpointBudget, requiredAttempts) {
    const { dbPath } = handle;
    if (checkpointBudget.attempts + requiredAttempts > SQLITE_CHECKPOINT_MAX_ATTEMPTS) {
      safeWarn(logger, "embedding-cache", "checkpoint_budget_exhausted", {
        dbPath,
        checkpointAttempts: checkpointBudget.attempts,
      });
      return false;
    }
    return true;
  }

  function _checkpoint(handle, checkpointBudget) {
    const { database, dbPath } = handle;
    if (!_hasCheckpointBudget(handle, checkpointBudget, 1)) return false;
    checkpointBudget.attempts += 1;
    const result = _getStmts(database, dbPath).checkpoint.get();
    if (Number(result?.busy ?? 0) === 0) return true;
    safeWarn(logger, "embedding-cache", "checkpoint_busy", {
      dbPath,
      checkpointAttempts: checkpointBudget.attempts,
      logFrames: Number(result?.log ?? 0),
      checkpointedFrames: Number(result?.checkpointed ?? 0),
    });
    return false;
  }

  function _compactAndMeasure(handle, checkpointBudget) {
    const { database, dbPath } = handle;
    if (!_hasCheckpointBudget(handle, checkpointBudget, 2)) {
      return { currentBytes: _dbSize(dbPath), checkpointBlocked: true };
    }
    const previousBusyTimeout = Number(
      _getStmts(database, dbPath).busyTimeout.get()?.timeout ?? 5_000,
    );
    database.exec(`PRAGMA busy_timeout=${SQLITE_CHECKPOINT_BUSY_TIMEOUT_MS};`);
    try {
      if (!_checkpoint(handle, checkpointBudget)) {
        return { currentBytes: _dbSize(dbPath), checkpointBlocked: true };
      }
      database.exec("PRAGMA incremental_vacuum;");
      const checkpointBlocked = !_checkpoint(handle, checkpointBudget);
      return { currentBytes: _dbSize(dbPath), checkpointBlocked };
    } finally {
      try {
        database.exec(`PRAGMA busy_timeout=${previousBusyTimeout};`);
      } catch (err) {
        safeDebug(logger, "embedding-cache", err, { scope: "restoreBusyTimeout", dbPath });
      }
    }
  }

  function _deleteLruBatch(database, batchSize, protectedAt) {
    if (protectedAt !== undefined) {
      return Number(database.prepare(`
        DELETE FROM embeddings
        WHERE key_hash IN (
          SELECT key_hash
          FROM embeddings
          WHERE accessed_at < ?
          ORDER BY accessed_at ASC, created_at ASC
          LIMIT ?
        )
      `).run(protectedAt, batchSize).changes ?? 0);
    }
    return Number(database.prepare(`
      DELETE FROM embeddings
      WHERE key_hash IN (
        SELECT key_hash
        FROM embeddings
        WHERE key_hash NOT IN (
          SELECT key_hash
          FROM embeddings
          ORDER BY accessed_at DESC, created_at DESC
          LIMIT 1
        )
        ORDER BY accessed_at ASC, created_at ASC
        LIMIT ?
      )
    `).run(batchSize).changes ?? 0);
  }

  function _trimToSize(handle, targetBytes, checkpointBudget, removedRows = 0, protectedAt) {
    const { database } = handle;
    let compacted = _compactAndMeasure(handle, checkpointBudget);
    let { currentBytes } = compacted;
    if (compacted.checkpointBlocked) {
      return { currentBytes, removedRows, checkpointBlocked: true };
    }
    while (currentBytes > targetBytes && removedRows < SQLITE_CLEANUP_MAX_ROWS) {
      if (!_hasCheckpointBudget(handle, checkpointBudget, 2)) {
        return { currentBytes, removedRows, checkpointBlocked: true };
      }
      const batchSize = Math.min(SQLITE_CLEANUP_BATCH_SIZE, SQLITE_CLEANUP_MAX_ROWS - removedRows);
      const changedRows = _deleteLruBatch(database, batchSize, protectedAt);
      if (changedRows <= 0) break;
      removedRows += changedRows;
      compacted = _compactAndMeasure(handle, checkpointBudget);
      currentBytes = compacted.currentBytes;
      if (compacted.checkpointBlocked) {
        return { currentBytes, removedRows, checkpointBlocked: true };
      }
    }
    return { currentBytes, removedRows, checkpointBlocked: false };
  }

  function _serializedRows(rows, metadata) {
    const uniqueRows = new Map();
    for (const row of rows) {
      const debugText = metadata.storeDebug && row.normalized ? row.normalized : null;
      const vectorBuffer = encodeVectorBlob(row.vector);
      const byteSize = vectorBuffer.byteLength
        + Buffer.byteLength(row.keyHash, "utf8")
        + Buffer.byteLength(metadata.provider, "utf8")
        + Buffer.byteLength(metadata.model, "utf8")
        + Buffer.byteLength(metadata.scopeId, "utf8")
        + Buffer.byteLength(CACHE_VERSION, "utf8")
        + Buffer.byteLength(row.textHash, "utf8")
        + (debugText === null ? 0 : Buffer.byteLength(debugText, "utf8"))
        + PERSIST_METADATA_BYTES;
      uniqueRows.set(row.keyHash, { ...row, debugText, vectorBuffer, byteSize });
    }
    return [...uniqueRows.values()];
  }

  function _skipPersistRows(rows, reason, details) {
    metricsState.persistWriteSkipped += rows.length;
    safeWarn(logger, "embedding-cache", reason, {
      ...details,
      skippedRows: rows.length,
    });
  }

  function _runTransaction(database, operation) {
    database.exec("BEGIN IMMEDIATE;");
    try {
      operation();
      database.exec("COMMIT;");
    } catch (err) {
      try {
        database.exec("ROLLBACK;");
      } catch (rollbackErr) {
        safeWarn(logger, "embedding-cache", rollbackErr, { scope: "persistTransactionRollback" });
      }
      throw err;
    }
  }

  function _restorePreviousRows(database, persistedRows, previousRows) {
    const remove = database.prepare("DELETE FROM embeddings WHERE key_hash = ?");
    const restore = database.prepare(`
      INSERT INTO embeddings
        (key_hash, provider, model, dimensions, scope_id, cache_version, text_hash, vector, debug_text, created_at, accessed_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    _runTransaction(database, () => {
      for (const row of persistedRows) {
        remove.run(row.keyHash);
        const previous = previousRows.get(row.keyHash);
        if (!previous) continue;
        restore.run(
          previous.key_hash,
          previous.provider,
          previous.model,
          previous.dimensions,
          previous.scope_id,
          previous.cache_version,
          previous.text_hash,
          Buffer.from(previous.vector),
          previous.debug_text,
          previous.created_at,
          previous.accessed_at,
          previous.expires_at,
        );
      }
    });
  }

  async function _persistSet(rows, options = {}) {
    const handle = await _ensureDb(options);
    if (!handle || finalized || rows.length === 0) return;
    const { database, dbPath } = handle;

    const now = Date.now();
    const expiry = now + ttlMs;
    const scopeId = _resolveScopeId(options);
    const provider = options.provider || defaultProvider;
    const model = options.model || defaultModel;
    const dimensions = options.dimensions ?? defaultDimensions;
    const storeDebug = options.persistDebug ?? persistDebug;

    try {
      const persistedRows = _serializedRows(rows, { provider, model, scopeId, storeDebug });
      const incomingBytes = persistedRows.reduce((total, row) => total + row.byteSize, 0);
      const checkpointBudget = { attempts: 0 };
      const limit = Number(_resolveMaxBytes(options));
      if (!Number.isFinite(limit) || limit <= 0 || incomingBytes >= limit) {
        _skipPersistRows(persistedRows, "persist_write_skipped_size_limit", {
          dbSize: _dbSize(dbPath),
          incomingBytes,
          maxBytes: limit,
        });
        return;
      }

      let removedRows = _deleteExpiredBatch(handle, now);
      let currentDbSize = _dbSize(dbPath);
      const softTarget = Math.floor(limit * SOFT_LIMIT_RATIO);
      if (currentDbSize + incomingBytes > softTarget || currentDbSize > softTarget) {
        const capacityTarget = Math.max(0, Math.min(softTarget, limit - incomingBytes));
        const trimmed = _trimToSize(handle, capacityTarget, checkpointBudget, removedRows);
        currentDbSize = trimmed.currentBytes;
        removedRows = trimmed.removedRows;
      }
      if (currentDbSize + incomingBytes > limit) {
        _skipPersistRows(persistedRows, "persist_write_skipped_size_limit", {
          dbSize: currentDbSize,
          incomingBytes,
          maxBytes: limit,
        });
        return;
      }

      const stmts = _getStmts(database, dbPath);
      const needsRollbackBackup = currentDbSize + incomingBytes > softTarget || currentDbSize > softTarget;
      const previousRows = needsRollbackBackup ? new Map() : null;
      if (previousRows) {
        for (const row of persistedRows) {
          previousRows.set(row.keyHash, stmts.selectPrevious.get(row.keyHash));
        }
      }
      const insert = stmts.upsert;
      _runTransaction(database, () => {
        for (const row of persistedRows) {
          insert.run(
            row.keyHash,
            provider,
            model,
            dimensions,
            scopeId,
            CACHE_VERSION,
            row.textHash,
            row.vectorBuffer,
            row.debugText,
            now,
            now,
            expiry,
          );
        }
      });

      currentDbSize = _dbSize(dbPath);
      if (currentDbSize <= limit && currentDbSize > softTarget) {
        const trimmed = _trimToSize(handle, softTarget, checkpointBudget, removedRows, now);
        currentDbSize = trimmed.currentBytes;
        removedRows = trimmed.removedRows;
      }
      if (currentDbSize > limit) {
        _restorePreviousRows(database, persistedRows, previousRows || new Map());
        const rolledBack = _compactAndMeasure(handle, checkpointBudget);
        _skipPersistRows(persistedRows, "persist_write_rolled_back_size_limit", {
          dbSize: rolledBack.currentBytes,
          attemptedDbSize: currentDbSize,
          incomingBytes,
          maxBytes: limit,
        });
        return;
      }
      metricsState.persistWrites += persistedRows.length;
    } catch (err) {
      safeWarn(logger, "embedding-cache", err, { scope: "persistSet", rowCount: rows.length });
    }
  }

  async function _computeBatch(batch, options, computeMissing) {
    const texts = batch.map((m) => m.text);
    let vectors;
    try {
      vectors = await computeMissing(texts);
    } catch (err) {
      metricsState.errors++;
      throw err;
    }

    const now = Date.now();
    const expiry = now + ttlMs;
    const resultMap = new Map();
    const toPersist = [];

    for (let i = 0; i < batch.length; i++) {
      const vector = vectors[i];
      const item = batch[i];
      resultMap.set(item.keyHash, vector);
      if (vector !== undefined) {
        _setMemory(item.keyHash, vector, expiry);
        toPersist.push({
          keyHash: item.keyHash,
          textHash: item.textHash,
          normalized: item.normalized,
          vector,
        });
      }
    }

    if (toPersist.length > 0 && options.persist !== false) {
      await _persistSet(toPersist, options);
    }
    return resultMap;
  }

  function _keyPartsFor(options = {}) {
    return {
      provider: options.provider || defaultProvider,
      model: options.model || defaultModel,
      dimensions: options.dimensions ?? defaultDimensions,
      scopeId: _resolveScopeId(options),
      cacheVersion: CACHE_VERSION,
      identityHash: options.identity ? identityId(options.identity) : (defaultIdentity ? identityId(defaultIdentity) : "legacy"),
    };
  }

  /**
   * Lädt einen Batch von Embeddings. Berechnet fehlende Einträge via
   * `computeMissing`, sofern angegeben, und füllt Cache + Persistenz.
   *
   * @param {string[]} texts
   * @param {Object} [options]
   * @param {string} [options.provider]
   * @param {string} [options.model]
   * @param {number} [options.dimensions]
   * @param {string} [options.agentId]
   * @param {string} [options.scopeId]
   * @param {boolean} [options.persist] `false` makes this call memory-only:
   *   the persistent tier is neither read (its lookup refreshes access times
   *   and purges expired rows, and its first open creates the database) nor
   *   written. The warm-only recall embeds this way (E5 ruling R26).
   * @param {Function} [computeMissing]
   * @returns {Promise<number[][]>}
   */
  async function getMany(texts, options = {}, computeMissing) {
    if (!enabled) {
      if (!computeMissing) return new Array(texts.length).fill(undefined);
      return computeMissing(texts);
    }

    const now = Date.now();
    const keyParts = _keyPartsFor(options);
    const normalized = texts.map(normalizeText);
    const textHashes = normalized.map(sha256Hex);
    const keyHashes = textHashes.map((textHash) => buildKey({ ...keyParts, textHash }).keyHash);
    const results = new Array(texts.length);
    const missing = [];
    const memMissIndices = [];
    const uniqueDbLookupKeys = [];
    const seenDbLookupKeys = new Set();

    for (let i = 0; i < texts.length; i++) {
      metricsState.requests++;
      const memVector = _getMemory(keyHashes[i], now);
      if (memVector !== undefined) {
        results[i] = memVector;
        metricsState.hits++;
        metricsState.memoryHits++;
        continue;
      }
      memMissIndices.push(i);
      if (persist && options.persist !== false && !seenDbLookupKeys.has(keyHashes[i])) {
        seenDbLookupKeys.add(keyHashes[i]);
        uniqueDbLookupKeys.push(keyHashes[i]);
      }
    }

    const dbHits = persist && options.persist !== false && uniqueDbLookupKeys.length > 0
      ? await _getDbMany(uniqueDbLookupKeys, now, options)
      : null;

    for (const i of memMissIndices) {
      const keyHash = keyHashes[i];
      const stored = dbHits?.get(keyHash);
      if (stored !== undefined) {
        results[i] = stored.vector;
        _setMemory(keyHash, stored.vector, stored.expiresAt);
        metricsState.hits++;
        metricsState.persistHits++;
        continue;
      }
      metricsState.misses++;
      missing.push({
        index: i,
        keyHash,
        textHash: textHashes[i],
        normalized: normalized[i],
        text: texts[i],
      });
    }

    if (missing.length === 0 || !computeMissing) {
      _maybeLogMetrics();
      return results;
    }

    if (coalesce) {
      const toCompute = [];
      const queuedKeys = new Set();
      const keyPromises = new Map();
      for (const m of missing) {
        const existing = inflight.get(m.keyHash);
        if (existing) {
          keyPromises.set(m.keyHash, existing);
          metricsState.coalesced++;
        } else if (queuedKeys.has(m.keyHash)) {
          metricsState.coalesced++;
        } else {
          queuedKeys.add(m.keyHash);
          toCompute.push(m);
        }
      }

      if (toCompute.length > 0) {
        let resolveBatch;
        let rejectBatch;
        const batchPromise = new Promise((res, rej) => {
          resolveBatch = res;
          rejectBatch = rej;
        });
        for (const m of toCompute) {
          inflight.set(m.keyHash, batchPromise);
          keyPromises.set(m.keyHash, batchPromise);
        }
        _computeBatch(toCompute, options, computeMissing)
          .then(resolveBatch, rejectBatch)
          .finally(() => {
            for (const m of toCompute) {
              inflight.delete(m.keyHash);
            }
          });
      }

      await Promise.all(
        missing.map((m) =>
          keyPromises
            .get(m.keyHash)
            .then((vecMap) => {
              const vec = vecMap.get(m.keyHash);
              if (vec !== undefined) {
                results[m.index] = vec;
              }
            })
            .catch((err) => {
              metricsState.errors++;
              throw err;
            })
        )
      );
    } else {
      const computed = await computeMissing(missing.map((m) => m.text));
      const now2 = Date.now();
      const expiry = now2 + ttlMs;
      const toPersist = [];
      for (let i = 0; i < missing.length; i++) {
        const vec = computed[i];
        const m = missing[i];
        results[m.index] = vec;
        if (vec !== undefined) {
          _setMemory(m.keyHash, vec, expiry);
          toPersist.push({ keyHash: m.keyHash, textHash: m.textHash, normalized: m.normalized, vector: vec });
        }
      }
      if (toPersist.length > 0 && options.persist !== false) await _persistSet(toPersist, options);
    }

    _maybeLogMetrics();
    return results;
  }

  /**
   * Schreibt mehrere Einträge in den Cache.
   *
   * @param {Array<{text: string, vector: number[], key?: string}>} entries
   * @param {Object} [options]
   */
  async function setMany(entries, options = {}) {
    if (!enabled || entries.length === 0) return;
    const now = Date.now();
    const expiry = now + ttlMs;
    const keyParts = _keyPartsFor(options);
    const toPersist = [];

    for (const entry of entries) {
      const normalized = normalizeText(entry.text);
      const textHash = sha256Hex(normalized);
      const keyHash = entry.key || buildKey({ ...keyParts, textHash }).keyHash;
      _setMemory(keyHash, entry.vector, expiry);
      toPersist.push({
        keyHash,
        textHash,
        normalized,
        vector: entry.vector,
      });
    }
    await _persistSet(toPersist, options);
  }

  /**
   * Legacy-Getter für einzelne Einträge.
   * @param {string} agentId
   * @param {string} normalizedQuery
   * @param {string} modelVersion
   * @returns {{ vector: number[] } | undefined}
   */
  function get(agentId, normalizedQuery, modelVersion) {
    const normalized = normalizeText(normalizedQuery);
    const textHash = sha256Hex(normalized);
    const { keyHash } = buildKey({
      provider: defaultProvider,
      model: modelVersion,
      dimensions: defaultDimensions,
      scopeId: agentId,
      cacheVersion: CACHE_VERSION,
      identityHash: defaultIdentity ? identityId(defaultIdentity) : "legacy",
      textHash,
    });
    const now = Date.now();
    const mem = _getMemory(keyHash, now);
    if (mem !== undefined) return { vector: mem };
    return undefined;
  }

  /**
   * Legacy-Setter für einzelne Einträge.
   * @param {string} agentId
   * @param {string} normalizedQuery
   * @param {string} modelVersion
   * @param {number[]} vector
   */
  function set(agentId, normalizedQuery, modelVersion, vector) {
    const normalized = normalizeText(normalizedQuery);
    const textHash = sha256Hex(normalized);
    const { keyHash } = buildKey({
      provider: defaultProvider,
      model: modelVersion,
      dimensions: defaultDimensions,
      scopeId: agentId,
      cacheVersion: CACHE_VERSION,
      identityHash: defaultIdentity ? identityId(defaultIdentity) : "legacy",
      textHash,
    });
    _setMemory(keyHash, vector, Date.now() + ttlMs);
    _persistSet([{ keyHash, textHash, normalized, vector }], { agentId }).catch((err) =>
      safeDebug(logger, "embedding-cache", err, { scope: "legacy-set" })
    );
  }

  function clear() {
    map.clear();
    expiryMap.clear();
  }

  /**
   * Closes SQLite handles. A final provider shutdown also blocks late writes from re-opening them.
   */
  function close({ final = false } = {}) {
    if (final) finalized = true;
    for (const [dbPath, database] of dbByPath) {
      try {
        database.close();
      } catch (err) {
        safeDebug(logger, "embedding-cache", err, { scope: "close", dbPath });
      }
    }
    dbByPath.clear();
    stmtsByPath.clear();
    dbPathByScope.clear();
    dbFailureByPath.clear();
  }

  function getMetrics() {
    return { ...metricsState, hitRate: metricsState.requests ? metricsState.hits / metricsState.requests : 0 };
  }

  function _maybeLogMetrics() {
    if (!metrics || !logger || typeof logger.debug !== "function") return;
    const m = getMetrics();
    logger.debug(`[embedding-cache] metrics: requests=${m.requests} hits=${m.hits}(${m.hitRate.toFixed(2)}) memory=${m.memoryHits} persist=${m.persistHits} misses=${m.misses} coalesced=${m.coalesced}`);
  }

  return {
    get,
    set,
    getMany,
    setMany,
    clear,
    close,
    getMetrics,
    get size() {
      sweepExpired();
      return map.size;
    },
  };
}
