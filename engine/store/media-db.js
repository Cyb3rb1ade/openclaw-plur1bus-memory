/**
 * engine/store/media-db.js: the per-agent media store `{baseDbPath}/_media/<agentId>/` (spec v2 4.1 to 4.3).
 *
 * A LanceDB table `memories` of its own with 768-dimensional vectors, its own embedding identity (`_embedding_identity`) and the
 * media columns of `MEDIA_EXTRA_FIELDS` (MemoryDB `extraFields`). It is a second pool next to the text pools:
 *   - the write pool carries the maintenance gate (`writeGate`), so capture stops while a re-embedding switches;
 *   - the read pool is read-only: it never creates a directory or a table, and a missing store reads as empty.
 * Neither pool is built before it is used, and no store is created before the first row is written.
 *
 * This module is loaded only behind `mediaSpace.enabled` (dynamic `import()`); the text schema of `MemoryDB` stays untouched.
 */

import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { securePath } from "../../lib/platform.js";
import { embeddingIdentity } from "../../lib/providers/embedding-identity.js";
import { safeAgentId, safeUuid } from "../../lib/sql-safety.js";
import { safeWarn } from "../../lib/safe-logging.js";
import { AgentDbPool } from "./agent-db-pool.js";

/** Directory of the media stores below the base path (a leading `_` skips the text inventory, spec 4.1). */
export const MEDIA_STORE_DIRNAME = "_media";
/** Vector dimension of the media space (EmbeddingGemma, decision B-15). */
export const MEDIA_VECTOR_DIM = 768;
/** Modalities of a media row. */
export const MEDIA_MODALITIES = Object.freeze(["image", "audio"]);
/** Values of `derivedTextSource`. */
export const DERIVED_TEXT_SOURCES = Object.freeze(["host-transcript", "image-description", ""]);
/** Values of `blobState` (same list as `lib/media/blob-store.js`). */
export const MEDIA_BLOB_STATES = Object.freeze(["ok", "blob_missing", "too_large", "rejected"]);

/**
 * Columns of the media store beyond the text schema (spec 4.3). Defaults come from `valueSql`, so an older table gets them through
 * `addColumns`; code reading a row must still tolerate a missing column (`row.x ?? default`).
 */
export const MEDIA_EXTRA_FIELDS = Object.freeze([
  { name: "modality", valueSql: "''", sample: "" },
  { name: "mediaSha256", valueSql: "''", sample: "" },
  { name: "blobSha256", valueSql: "''", sample: "" },
  { name: "blobPath", valueSql: "''", sample: "" },
  { name: "blobState", valueSql: "'ok'", sample: "ok" },
  { name: "mime", valueSql: "''", sample: "" },
  { name: "blobBytes", valueSql: "0", sample: 0 },
  { name: "origBytes", valueSql: "0", sample: 0 },
  { name: "durationMs", valueSql: "0", sample: 0 },
  { name: "width", valueSql: "0", sample: 0 },
  { name: "height", valueSql: "0", sample: 0 },
  { name: "fingerprintId", valueSql: "''", sample: "" },
  { name: "derivedTextSource", valueSql: "''", sample: "" },
  { name: "derivedTextMachine", valueSql: "false", sample: false },
  { name: "hostRef", valueSql: "''", sample: "" },
].map((field) => Object.freeze(field)));

const NUMERIC_EXTRAS = Object.freeze(["blobBytes", "origBytes", "durationMs", "width", "height"]);
const HOST_REF_RE = /^(?:media:\/\/inbound\/[A-Za-z0-9._~-]{1,200})?$/;

function mediaError(code, message) {
  return Object.assign(new Error(message), { code });
}

/**
 * Deterministic row id (a UUID-shaped value, as `safeUuid` demands) from the source message, the position in its `media` array
 * and the hash of the original, so a repeated run overwrites instead of duplicating (spec 5.2 point 6).
 * @param {{sourceMessageId: string, index: number, mediaSha256: string}} parts
 * @returns {string}
 */
export function mediaRowId({ sourceMessageId, index, mediaSha256 }) {
  if (typeof sourceMessageId !== "string" || !sourceMessageId) throw new TypeError("media row id needs sourceMessageId");
  if (!Number.isSafeInteger(index) || index < 0) throw new TypeError("media row id needs a non-negative index");
  if (typeof mediaSha256 !== "string" || !/^[a-f0-9]{64}$/.test(mediaSha256)) throw new TypeError("media row id needs mediaSha256");
  const hex = createHash("sha256").update(`media-row\u0000${sourceMessageId}\u0000${index}\u0000${mediaSha256}`).digest("hex");
  const variant = ((Number.parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(18, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Build the identity of the media space: the text identity builder with the fixed dimension and the modality/preprocessing
 * folded into `prefixScheme` (V2-10), so the text profiles stay byte-identical.
 * @param {{provider: string, model: string, revision?: string, artifacts?: Array<{path: string, sha256: string}>, backend?: string, modalities?: string[], preprocessing?: object}} input
 * @returns {Readonly<object>} Frozen embedding identity with `dimension` 768.
 */
export function mediaEmbeddingIdentity({ modalities = [], preprocessing = {}, ...rest }) {
  return embeddingIdentity({
    normalization: "l2",
    pooling: "mean",
    ...rest,
    dimension: MEDIA_VECTOR_DIM,
    prefixScheme: JSON.stringify({ media: [...modalities].sort(), preprocessing }),
  });
}

function toNumber(value) {
  if (typeof value === "bigint") return Number(value);
  return typeof value === "number" ? value : 0;
}

/**
 * Convert a stored row for callers: Lance returns `int64` columns as BigInt, and a table written before a column existed
 * lacks it, so every extra field gets its default.
 * @param {object|null} row Row as read from the table.
 * @returns {object|null} Copy with plain numbers and defaults, or null.
 */
export function normalizeMediaRow(row) {
  if (!row) return null;
  const out = { ...row };
  for (const field of MEDIA_EXTRA_FIELDS) {
    if (out[field.name] == null) out[field.name] = field.sample;
  }
  for (const name of NUMERIC_EXTRAS) out[name] = toNumber(out[name]);
  for (const name of ["createdAt", "sourceTimestamp", "expiresAt", "updatedAt"]) {
    if (typeof out[name] === "bigint") out[name] = Number(out[name]);
  }
  return out;
}

/**
 * Build a complete store entry for a medium.
 * @param {object} input Fields of the row; `agentId`, `sessionKey`, `origin`, `sourceMessageId`, `index`, `mediaSha256`, `modality`, `vector` are required.
 * @returns {object} Entry for `MemoryDB.store`. `text` is the derived text and stays raw; without one, `summary` carries a
 *   technical label because MemoryDB refuses rows without text and summary.
 * @throws {TypeError} For a missing or invalid field.
 */
export function buildMediaEntry(input) {
  const agentId = safeAgentId(input?.agentId);
  if (!MEDIA_MODALITIES.includes(input.modality)) throw new TypeError("media entry modality must be image or audio");
  // Rows always carry sessionKey and origin so the legacy path of recall-context (own chat without sessionKey) never applies.
  for (const key of ["sessionKey", "origin"]) {
    if (typeof input[key] !== "string" || !input[key]) throw new TypeError(`media entry needs ${key}`);
  }
  if (!Array.isArray(input.vector) || input.vector.length !== MEDIA_VECTOR_DIM || !input.vector.every(Number.isFinite)) {
    throw new TypeError(`media entry vector must be ${MEDIA_VECTOR_DIM} finite numbers`);
  }
  const blobState = input.blobState ?? "ok";
  if (!MEDIA_BLOB_STATES.includes(blobState)) throw new TypeError("media entry blobState is invalid");
  const derivedTextSource = input.derivedTextSource ?? "";
  if (!DERIVED_TEXT_SOURCES.includes(derivedTextSource)) throw new TypeError("media entry derivedTextSource is invalid");
  const text = typeof input.text === "string" ? input.text : "";
  if (derivedTextSource === "" && text !== "") throw new TypeError("media entry text needs a derivedTextSource");
  const hostRef = input.hostRef ?? "";
  if (typeof hostRef !== "string" || !HOST_REF_RE.test(hostRef)) throw new TypeError("media entry hostRef must be media://inbound/<id> or empty, never a path");
  const id = mediaRowId({ sourceMessageId: input.sourceMessageId, index: input.index, mediaSha256: input.mediaSha256 });
  const now = Date.now();
  const num = (value) => (Number.isFinite(value) && value >= 0 ? Math.round(value) : 0);
  return {
    id,
    type: "memory",
    memoryKind: "media",
    scope: "agent-private",
    category: "other",
    importance: 0.5,
    text,
    summary: text === "" ? `[${input.modality}]` : "",
    vector: input.vector,
    agentId,
    storedBy: agentId,
    workspaceId: input.workspaceId ?? "",
    workspaceKey: input.workspaceKey ?? "",
    ownerUserId: input.ownerUserId ?? "",
    origin: input.origin,
    sessionKey: input.sessionKey,
    sourceMessageId: input.sourceMessageId,
    sourceTurnId: input.sourceTurnId ?? "",
    sourceMessageRole: input.sourceMessageRole ?? "",
    sourceTimestamp: num(input.sourceTimestamp),
    sensitivity: input.sensitivity ?? "",
    sensitivitySource: input.sensitivitySource ?? "",
    expiresAt: num(input.expiresAt),
    createdAt: now,
    updatedAt: now,
    status: "active",
    modality: input.modality,
    mediaSha256: input.mediaSha256,
    blobSha256: input.blobSha256 ?? "",
    blobPath: input.blobPath ?? "",
    blobState,
    mime: input.mime ?? "",
    blobBytes: num(input.blobBytes),
    origBytes: num(input.origBytes),
    durationMs: num(input.durationMs),
    width: num(input.width),
    height: num(input.height),
    fingerprintId: input.fingerprintId ?? "",
    derivedTextSource,
    derivedTextMachine: input.derivedTextMachine === true,
    hostRef,
  };
}

/**
 * Create the media store of an instance. Builds no pool and touches no file until a method needs one.
 * @param {object} options
 * @param {string} options.baseDbPath Base database path; the stores live in `<baseDbPath>/_media/<agentId>`.
 * @param {() => object|null} options.resolveIdentity Identity of the media space (768 d). Without one every call fails closed with
 *   `media_identity_unavailable`: the store never falls back to the text identity or to a legacy (identity-less) store.
 * @param {((operation: string) => void)|null} [options.writeGate] Maintenance gate of the write pool (throws while closed).
 * @param {object|null} [options.logger] Optional logger.
 * @param {typeof AgentDbPool} [options.PoolClass] Pool class (default AgentDbPool).
 * @returns {{mediaRoot: string, withWriteDb: Function, withReadDb: Function, putRow: Function, getRow: Function, deleteRow: Function, hasStore: Function, reopenReaders: Function, shutdown: Function}}
 */
export function createMediaStore({ baseDbPath, resolveIdentity, writeGate = null, logger = null, PoolClass = AgentDbPool }) {
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("media store needs a base path");
  if (typeof resolveIdentity !== "function") throw new TypeError("media store needs an identity resolver");
  const mediaRoot = resolve(baseDbPath, MEDIA_STORE_DIRNAME);
  let writePool = null;
  let readPool = null;

  function identityOrThrow() {
    let identity;
    try {
      identity = resolveIdentity();
    } catch (error) {
      throw Object.assign(mediaError("media_identity_unavailable", "media embedding identity could not be resolved"), { cause: error });
    }
    if (!identity) throw mediaError("media_identity_unavailable", "media embedding identity is not configured");
    const canonical = embeddingIdentity(identity);
    if (canonical.dimension !== MEDIA_VECTOR_DIM) throw mediaError("media_identity_dimension", `media embedding identity must have ${MEDIA_VECTOR_DIM} dimensions`);
    return canonical;
  }

  function options(identity, extra) {
    return { identityForStore: null, identity, extraFields: MEDIA_EXTRA_FIELDS, ...extra };
  }

  /** Whether `<base>/_media/<agentId>` exists as a real directory. Never creates anything. */
  function hasStore(agentId) {
    const id = safeAgentId(agentId);
    for (const path of [mediaRoot, resolve(mediaRoot, id)]) {
      let stat;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return false;
        throw error;
      }
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    return true;
  }

  /** The store directories are private to the process owner (the pool creates them with the default mode). */
  function tightenDirectories(agentId) {
    if (process.platform === "win32") return;
    for (const path of [mediaRoot, resolve(mediaRoot, safeAgentId(agentId))]) {
      if (!lstatSync(path).isSymbolicLink()) securePath(path, { mode: 0o700 });
    }
  }

  /**
   * Lease the agent's media DB for writing (creates the store on first use) while `fn` runs.
   * @param {string} agentId
   * @param {(db: object) => Promise<unknown>|unknown} fn
   * @returns {Promise<unknown>}
   */
  async function withWriteDb(agentId, fn) {
    writeGate?.("media-store-open");
    writePool ??= new PoolClass(mediaRoot, MEDIA_VECTOR_DIM, logger, options(identityOrThrow(), { writeGate }));
    return writePool.withDb(agentId, (db) => {
      tightenDirectories(agentId);
      return fn(db);
    });
  }

  /**
   * Lease the agent's media DB read-only. A missing store (no directory, no table) reads as `emptyValue`; nothing is created.
   * @param {string} agentId
   * @param {(db: object) => Promise<unknown>|unknown} fn
   * @param {unknown} [emptyValue] Result for a missing store.
   * @returns {Promise<unknown>}
   */
  async function withReadDb(agentId, fn, emptyValue = null) {
    if (!hasStore(agentId)) return emptyValue;
    readPool ??= new PoolClass(mediaRoot, MEDIA_VECTOR_DIM, logger, options(identityOrThrow(), { readOnly: true }));
    return readPool.withDb(agentId, async (db) => ((await db.init()) === false ? emptyValue : fn(db)));
  }

  /**
   * Write a row; an existing row with the same id is replaced (idempotent per spec 5.2 point 6). The id is derived from the
   * source message, index and original hash.
   * @param {string} agentId
   * @param {object} input Fields for `buildMediaEntry` (without `agentId`).
   * @returns {Promise<{id: string, replaced: boolean}>}
   */
  async function putRow(agentId, input) {
    const entry = buildMediaEntry({ ...input, agentId });
    return withWriteDb(agentId, async (db) => {
      const previous = await db.getById(entry.id);
      if (previous) await db.delete(entry.id);
      try {
        await db.store(entry);
      } catch (error) {
        if (previous) {
          try {
            await db.store(previous);
          } catch (restoreError) {
            safeWarn(logger, "media.store.restore", restoreError, { agentId });
          }
        }
        throw error;
      }
      return { id: entry.id, replaced: Boolean(previous) };
    });
  }

  /**
   * Read one row by id.
   * @param {string} agentId
   * @param {string} id
   * @returns {Promise<object|null>} Normalised row, or null (also for a missing store).
   */
  async function getRow(agentId, id) {
    const safe = safeUuid(id);
    return withReadDb(agentId, async (db) => normalizeMediaRow(await db.getById(safe)), null);
  }

  /**
   * Delete one row (the caller archives first, spec 12.1).
   * @param {string} agentId
   * @param {string} id
   * @returns {Promise<void>}
   */
  async function deleteRow(agentId, id) {
    const safe = safeUuid(id);
    await withWriteDb(agentId, (db) => db.delete(safe));
  }

  /**
   * Drop the read-only pool so the next read opens the table afresh. A hard delete rewrites the table; no read handle may keep the old files.
   * @returns {Promise<void>}
   */
  async function reopenReaders() {
    const pool = readPool;
    readPool = null;
    if (pool) await pool.shutdown();
  }

  /**
   * Close both pools. Pools that were never built need no closing.
   * @returns {Promise<void>}
   */
  async function shutdown() {
    const pools = [writePool, readPool].filter(Boolean);
    writePool = null;
    readPool = null;
    const results = await Promise.allSettled(pools.map((pool) => pool.shutdown()));
    const failed = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failed.length > 0) throw new AggregateError(failed, "media store shutdown failed");
  }

  return Object.freeze({ mediaRoot, withWriteDb, withReadDb, putRow, getRow, deleteRow, hasStore, reopenReaders, shutdown });
}
