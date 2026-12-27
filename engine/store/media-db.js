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
import { lstatSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { securePath } from "../../lib/platform.js";
import { withMemoryWriteLock } from "../../lib/memory-write-lock.js";
import { embeddingIdentity } from "../../lib/providers/embedding-identity.js";
import { safeAgentId, safeUuid } from "../../lib/sql-safety.js";
import { safeWarn } from "../../lib/safe-logging.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";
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
 *
 * Tables and blobs have separate roots (B1-13): the tables root follows the room register (`options.register`, see `lib/media/generation-register.js`),
 * the blob root `<baseDbPath>/_media/<agentId>/blobs` never does. Without `register` the tables root is `<baseDbPath>/_media` as before. The store pins
 * the register at its first access (Variant A: a switch takes effect with the next start); `views()` reads it again on every call.
 * @param {object} options
 * @param {string} options.baseDbPath Base database path; the legacy stores live in `<baseDbPath>/_media/<agentId>`.
 * @param {() => object|null} options.resolveIdentity Identity of the media space (768 d) while no register names one. Without any identity every call fails closed with
 *   `media_identity_unavailable`: the store never falls back to the text identity or to a legacy (identity-less) store.
 * @param {((operation: string) => void)|null} [options.writeGate] Maintenance gate of the write pool (throws while closed).
 * @param {object|null} [options.logger] Optional logger.
 * @param {typeof AgentDbPool} [options.PoolClass] Pool class (default AgentDbPool).
 * @param {{resolve: () => object, unresolved: () => boolean, targets?: () => object[]}|null} [options.register] Room register: `resolve()` is `resolveMediaRoots`
 *   (throws `media_register_*`), `unresolved()` tells an undecided switch, `targets()` lists open target generations. Injected by `lib/media/space.js`, so this module imports nothing from `lib/media`.
 * @param {(() => string|null)|null} [options.isSealed] External seal state (the engine handle); a non-empty return seals writing.
 * @param {boolean} [options.adoptStoredIdentity] `views()` open the legacy room with the identity recorded in its store: a restore has no configured one.
 * @returns {{mediaRoot: string, tablesRoot: Function, withWriteDb: Function, withReadDb: Function, putRow: Function, getRow: Function, deleteRow: Function, hasStore: Function, reopenReaders: Function, views: Function, seal: Function, sealed: Function, builtEpoch: Function, shutdown: Function}}
 */
export function createMediaStore({ baseDbPath, resolveIdentity, writeGate = null, logger = null, PoolClass = AgentDbPool, register = null, isSealed = null, adoptStoredIdentity = false }) {
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("media store needs a base path");
  if (typeof resolveIdentity !== "function") throw new TypeError("media store needs an identity resolver");
  const mediaRoot = resolve(baseDbPath, MEDIA_STORE_DIRNAME);
  /** Pools by tables root: `{write, read}` each, built lazily. */
  const pools = new Map();
  let pinned = null;
  let sealedReason = null;

  function poolsOf(root) {
    let entry = pools.get(root);
    if (!entry) {
      entry = { write: null, read: null };
      pools.set(root, entry);
    }
    return entry;
  }

  function canonical(identity) {
    if (!identity) throw mediaError("media_identity_unavailable", "media embedding identity is not configured");
    const value = embeddingIdentity(identity);
    if (value.dimension !== MEDIA_VECTOR_DIM) throw mediaError("media_identity_dimension", `media embedding identity must have ${MEDIA_VECTOR_DIM} dimensions`);
    return value;
  }

  /** Identity of the configuration (no register): the resolver's, failing closed. */
  function configuredIdentity() {
    let identity;
    try {
      identity = resolveIdentity();
    } catch (error) {
      throw Object.assign(mediaError("media_identity_unavailable", "media embedding identity could not be resolved"), { cause: error });
    }
    return canonical(identity);
  }

  function options(identity, extra) {
    return { identityForStore: null, identity, extraFields: MEDIA_EXTRA_FIELDS, ...extra };
  }

  /** The register as pinned at the first access; an undecided switch refuses every access (retryable), a damaged register throws its own code. */
  function active() {
    if (register) {
      if (register.unresolved()) throw Object.assign(mediaError("media_register_unresolved", "media register switch is not decided yet"), { retryable: true });
      pinned ??= register.resolve();
      return { root: pinned.active.tablesRoot(), identity: () => (pinned.present ? canonical(pinned.active.identity()) : configuredIdentity()) };
    }
    return { root: mediaRoot, identity: configuredIdentity };
  }

  /** Whether `<root>/<agentId>` exists as a real directory below an existing root. Never creates anything. */
  function hasStoreAt(root, agentId) {
    const id = safeAgentId(agentId);
    for (const path of [root, resolve(root, id)]) {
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
  function tightenDirectories(root, agentId) {
    if (process.platform === "win32") return;
    for (const path of [root, resolve(root, safeAgentId(agentId))]) {
      // The pool creates the agent directory lazily on some platforms (macOS): create it private now instead of failing on a missing one.
      try {
        mkdirSync(path, { recursive: true, mode: 0o700 });
      } catch (error) {
        if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR" && error?.code !== "EEXIST") throw error;
      }
      let stat;
      try {
        stat = lstatSync(path);
      } catch (error) {
        if (error?.code === "ENOENT" || error?.code === "ENOTDIR") continue;
        throw error;
      }
      if (!stat.isSymbolicLink()) securePath(path, { mode: 0o700 });
    }
  }

  async function writeAt(root, identity, agentId, fn) {
    writeGate?.("media-store-open");
    const entry = poolsOf(root);
    entry.write ??= new PoolClass(root, MEDIA_VECTOR_DIM, logger, options(identity(), { writeGate }));
    return entry.write.withDb(agentId, async (db) => {
      tightenDirectories(root, agentId);
      const result = await fn(db);
      tightenDirectories(root, agentId);
      return result;
    });
  }

  async function readAt(root, identity, agentId, fn, emptyValue) {
    if (!hasStoreAt(root, agentId)) return emptyValue;
    const entry = poolsOf(root);
    entry.read ??= new PoolClass(root, MEDIA_VECTOR_DIM, logger, options(identity(), { readOnly: true }));
    return entry.read.withDb(agentId, async (db) => ((await db.init()) === false ? emptyValue : fn(db)));
  }

  async function reopenAt(root) {
    const entry = pools.get(root);
    const pool = entry?.read;
    if (entry) entry.read = null;
    if (pool) await pool.shutdown();
  }

  /** Shut both pools of a tables root and forget them (the files below it are about to be removed). */
  async function closeAt(root) {
    const entry = pools.get(root);
    if (!entry) return;
    pools.delete(root);
    await Promise.all([entry.write, entry.read].filter(Boolean).map((pool) => pool.shutdown()));
  }

  /** Tables root of an agent under the pinned register (the directory that holds `<agentId>/memories.lance`). */
  function tablesRoot(agentId) {
    safeAgentId(agentId);
    return active().root;
  }

  /** Whether the agent's store exists below the active tables root. Never creates anything. */
  function hasStore(agentId) {
    return hasStoreAt(active().root, agentId);
  }

  /**
   * Lease the agent's media DB for writing (creates the store on first use) while `fn` runs.
   * @param {string} agentId
   * @param {(db: object) => Promise<unknown>|unknown} fn
   * @returns {Promise<unknown>}
   */
  async function withWriteDb(agentId, fn) {
    const { root, identity } = active();
    return writeAt(root, identity, agentId, fn);
  }

  /**
   * Lease the agent's media DB read-only. A missing store (no directory, no table) reads as `emptyValue`; nothing is created.
   * @param {string} agentId
   * @param {(db: object) => Promise<unknown>|unknown} fn
   * @param {unknown} [emptyValue] Result for a missing store.
   * @returns {Promise<unknown>}
   */
  async function withReadDb(agentId, fn, emptyValue = null) {
    const { root, identity } = active();
    return readAt(root, identity, agentId, fn, emptyValue);
  }

  /** Throws `migration_switching` once sealed. Only the writers of the worker and of the re-embedding call it: a delete never does. */
  function assertNotSealed(operation = "media-write") {
    const reason = sealedReason ?? isSealed?.() ?? null;
    if (!reason) return;
    throw Object.assign(mediaError("migration_switching", `media write "${String(operation).slice(0, 40)}" refused: the media store is sealed until the next start`), { retryable: true });
  }

  /**
   * Seal the store for the writers of the worker and of the re-embedding until the next start. Reads and hard deletes keep working.
   * @param {string} [reason] Short code kept for diagnostics.
   */
  function seal(reason = "sealed") {
    sealedReason = typeof reason === "string" && reason ? reason : "sealed";
  }

  /** @returns {boolean} Whether writing is sealed. */
  function sealed() {
    return Boolean(sealedReason ?? isSealed?.());
  }

  /** @returns {number|null} Epoch of the register this store was built with (0 without a register file), or null before the first access. */
  function builtEpoch() {
    return pinned ? pinned.epoch : null;
  }

  /** @returns {string|null} Key of the room this store was built with (register present, generation, fingerprint): what a restart replaces; null before the first access. */
  function builtRoom() {
    return pinned ? `${pinned.present}|${pinned.active.generation}|${pinned.active.fingerprintId ?? ""}` : null;
  }

  /** Pin the register now (an error propagates with its code). Idempotent. */
  function pin() {
    active();
    return pinned?.epoch ?? 0;
  }

  async function settled(work, label) {
    try {
      return await work();
    } catch (error) {
      if (!error?.settlement || !error.label?.startsWith(label)) throw error;
      return error.settlement;
    }
  }

  // A deterministic ID alone is insufficient proof for a legacy collision.
  async function readVersions(db, id) {
    await db.init();
    return db._read(db.table.query().where('id = "' + safeUuid(id) + '"').toArray(), "media.versions");
  }

  /**
   * Write a row; an existing row with the same id is replaced (idempotent per spec 5.2 point 6). The id is derived from the
   * source message, index and original hash. Refused with `migration_switching` once sealed.
   * @param {string} agentId
   * @param {object} input Fields for `buildMediaEntry` (without `agentId`).
   * @returns {Promise<{id: string, replaced: boolean}>}
   */
  async function putRow(agentId, input) {
    assertNotSealed("media-put");
    const entry = buildMediaEntry({ ...input, agentId });
    return withWriteDb(agentId, db => withMemoryWriteLock([db.writeKey(entry.id)], async () => {
      assertNotSealed("media-put");
      const versions = await readVersions(db, entry.id);
      const binding = ["agentId", "storedBy", "mediaSha256", "sessionKey", "scope", "workspaceId", "workspaceKey", "ownerUserId"];
      if (versions.some(row => row.memoryKind !== "media" || (row.sourceMessageId && row.sourceMessageId !== entry.sourceMessageId)
        || binding.some(field => (row[field] || "") !== (entry[field] || "")))) {
        throw new Error("Ambiguous media ownership");
      }
      try {
        if (versions.length) await settled(() => db._delete(entry.id, versions.length), "MemoryDB.delete:");
        await settled(() => db.store(entry), "MemoryDB.store");
      } catch (error) {
        await waitForTimeoutSettlement(error);
        if (versions.length && !(await readVersions(db, entry.id)).length) {
          try {
            await settled(() => db.storeBatch(versions.map(row => ({ ...row, vector: Array.from(row.vector) }))), "MemoryDB.storeBatch");
          } catch (restoreError) {
            await waitForTimeoutSettlement(restoreError);
            safeWarn(logger, "media.store.restore", restoreError, { agentId });
          }
        }
        throw error;
      }
      return { id: entry.id, replaced: versions.length > 0 };
    }));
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
   * Delete one row if still present (the caller archives first, spec 12.1).
   * @param {string} agentId
   * @param {string} id
   * @returns {Promise<void>}
   */
  async function deleteRow(agentId, id) {
    const safe = safeUuid(id);
    // A generation view may already have removed this row. Keep the
    // existence check and strict single-row deletion under the same lock.
    await withWriteDb(agentId, (db) => withMemoryWriteLock([db.writeKey(safe)], async () => {
      if (await db.getById(safe)) await db.delete(safe);
    }));
  }

  /**
   * Drop the read-only pool of the active tables root so the next read opens the table afresh. A hard delete rewrites the table; no read handle may keep the old files.
   * @returns {Promise<void>}
   */
  async function reopenReaders() {
    await reopenAt(active().root);
  }

  /** A view of one generation: its own pools (by tables root, lazy, shared with the store), its own identity, nothing created by reading. */
  function viewOf({ generation, role, entry }) {
    const root = () => entry.tablesRoot();
    // An unmanaged legacy table carries its own identity on disk (maybe an older profile than the configured one): the view adopts the stored one.
    const identity = () => (entry.adoptStoredIdentity === true ? null : canonical(entry.identity()));
    return Object.freeze({
      generation, role,
      tablesRoot: root,
      identity,
      hasStore: (agentId) => hasStoreAt(root(), agentId),
      withWriteDb: (agentId, fn) => writeAt(root(), identity, agentId, fn),
      withReadDb: (agentId, fn, emptyValue = null) => readAt(root(), identity, agentId, fn, emptyValue),
      getRow: (agentId, id) => {
        const safe = safeUuid(id);
        return readAt(root(), identity, agentId, async (db) => normalizeMediaRow(await db.getById(safe)), null);
      },
      reopenReaders: () => reopenAt(root()),
      close: () => closeAt(root()),
    });
  }

  /**
   * The views a lookup or a delete has to cover: the active generation, the retained ones (previous, holder, rolledBack; not one that is already discarded)
   * and, with `includeTargets`, the open target generations on disk. Reads the register on every call (no cache); pools open lazily.
   * @param {{includeTargets?: boolean}} [input]
   * @returns {object[]} Views `{generation, role, tablesRoot, identity, hasStore, withWriteDb, withReadDb, reopenReaders}`.
   */
  function views({ includeTargets = false, includeLegacy = false } = {}) {
    if (!register) {
      const legacy = { tablesRoot: () => mediaRoot, identity: configuredIdentity };
      return [viewOf({ generation: "generation-active", role: "active", entry: legacy })];
    }
    if (register.unresolved()) throw Object.assign(mediaError("media_register_unresolved", "media register switch is not decided yet"), { retryable: true });
    const roots = register.resolve();
    const activeEntry = roots.present ? roots.active : { ...roots.active, identity: configuredIdentity, adoptStoredIdentity };
    const out = [viewOf({ generation: roots.active.generation, role: "active", entry: activeEntry })];
    for (const entry of roots.retained) {
      if (entry.discarding) continue;
      out.push(viewOf({ generation: entry.generation, role: entry.role, entry }));
    }
    if (includeTargets && typeof register.targets === "function") {
      for (const entry of register.targets()) out.push(viewOf({ generation: entry.generation, role: "target", entry }));
    }
    // A legacy table that no register entry names (the room moved on without keeping it) is still on disk: a hard delete has to reach it.
    if (includeLegacy && !out.some((view) => view.generation === "generation-active")) {
      out.push(viewOf({ generation: "generation-active", role: "legacy", entry: { tablesRoot: () => mediaRoot, identity: configuredIdentity, adoptStoredIdentity: true } }));
    }
    return out;
  }

  /**
   * Close every pool. Pools that were never built need no closing.
   * @returns {Promise<void>}
   */
  async function shutdown() {
    const all = [...pools.values()].flatMap((entry) => [entry.write, entry.read]).filter(Boolean);
    pools.clear();
    const results = await Promise.allSettled(all.map((pool) => pool.shutdown()));
    const failed = results.filter((result) => result.status === "rejected").map((result) => result.reason);
    if (failed.length > 0) throw new AggregateError(failed, "media store shutdown failed");
  }

  return Object.freeze({
    mediaRoot, tablesRoot, activeIdentity: () => active().identity(), withWriteDb, withReadDb, putRow, getRow, deleteRow, hasStore, reopenReaders, views, seal, sealed, assertNotSealed, builtEpoch, builtRoom, pin, shutdown,
  });
}
