/**
 * lib/media/space.js: the media space of one engine instance (spec v2 4.2, 11 and 8.2 package B1-4).
 *
 * Ties together the normalised `mediaSpace` config, the register of the media embedding space, the media store (`engine/store/media-db.js`)
 * and the blob copies (`lib/media/blob-store.js`). Everything is instance-scoped: nothing is registered in a module-global variable
 * (unlike the text space stamp in `lib/embedding-space.js`, which this module never touches).
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()` in `engine/create-engine.js`). Creating the space builds no pool, writes no
 * file and starts no timer; the store appears with the first `writeMedium`, after an administrator switched the space on.
 */

import { normalizeMediaSpaceConfig } from "./config.js";
import { createBlobStore } from "./blob-store.js";
import { createMediaStore } from "../../engine/store/media-db.js";
import { hasUnresolvedMigration, listTargetGenerations, resolveMediaRoots } from "./generation-register.js";
import { identityId } from "../providers/embedding-identity.js";
import { safeDebug } from "../safe-logging.js";

/**
 * Register of the media embedding space of one instance. After a re-embedding switch a derived index built in the old space counts
 * as stale. Own state per register; the text space (`lib/embedding-space.js`) is separate.
 * @returns {{set: Function, get: Function, stamp: Function, isStale: Function}}
 */
export function createMediaSpaceRegister() {
  let active = null;
  return Object.freeze({
    /**
     * @param {{space: string, switched?: boolean}|null} value Fingerprint or identity id of the active media space and whether a generation was switched to; null clears.
     */
    set(value) {
      active = value && typeof value.space === "string" && value.space ? Object.freeze({ space: value.space, switched: value.switched === true }) : null;
    },
    /** @returns {{space: string, switched: boolean}|null} */
    get: () => active,
    /** @returns {string|undefined} Stamp for a writer of a derived index, or undefined without a registration. */
    stamp: () => active?.space,
    /**
     * @param {unknown} stamp Stamp found in an index (absent on indexes from before the media space).
     * @returns {boolean} True when the index was built in another space (an unstamped one only after a switch).
     */
    isStale(stamp) {
      if (!active) return false;
      if (typeof stamp !== "string" || !stamp) return active.switched === true;
      return stamp !== active.space;
    },
  });
}

/**
 * Create the media space of an instance.
 * @param {object} options
 * @param {unknown} options.config Raw `mediaSpace` block (normalised here; an invalid block throws a TypeError naming the path).
 * @param {string} options.baseDbPath Base database path (`_media` lies below it).
 * @param {() => object|null} options.resolveIdentity Identity of the media embedding space (768 d); null fails closed on every store access.
 * @param {((operation: string) => void)|null} [options.writeGate] Maintenance gate: throws while a re-embedding freezes writes.
 * @param {object|null} [options.logger] Optional logger.
 * @param {Function} [options.PoolClass] Pool class for the media pools.
 * @param {(() => string|null)|null} [options.isSealed] Seal state of the engine handle: a non-empty return refuses the writers of the worker (`migration_switching`).
 * @param {boolean} [options.adoptStoredIdentity] See `createMediaStore`.
 * @returns {{config: object, register: object, store: object, blobsFor: Function, writeMedium: Function, readBlob: Function, activeSpaceId: Function, builtEpoch: Function, seal: Function, sealed: Function, shutdown: Function}}
 */
export function createMediaSpace({ config, baseDbPath, resolveIdentity, writeGate = null, logger = null, PoolClass, isSealed = null, adoptStoredIdentity = false }) {
  const normalized = normalizeMediaSpaceConfig(config);
  const register = createMediaSpaceRegister();
  // The room register (B1-13): tables follow it, blobs never do. Injected, so the store module imports nothing from lib/media.
  const roomRegister = {
    resolve: () => resolveMediaRoots({ baseDbPath }),
    unresolved: () => hasUnresolvedMigration({ baseDbPath }),
    targets: () => listTargetGenerations({ baseDbPath }),
  };
  const store = createMediaStore({ baseDbPath, resolveIdentity, writeGate, logger, register: roomRegister, isSealed, adoptStoredIdentity, ...(PoolClass ? { PoolClass } : {}) });
  try {
    // Pin the register now when it is readable; a damaged one throws its code on the first store access instead.
    store.pin();
  } catch (error) {
    safeDebug(logger, "media.space.register", error);
  }
  const blobStores = new Map();

  /**
   * Blob store of one agent (created on first use, creates no directory until a blob is written).
   * @param {string} agentId
   * @returns {ReturnType<typeof createBlobStore>}
   */
  function blobsFor(agentId) {
    let blobs = blobStores.get(agentId);
    if (!blobs) {
      blobs = createBlobStore({ baseDbPath, agentId, limits: normalized.blob, writeGate, logger });
      blobStores.set(agentId, blobs);
    }
    return blobs;
  }

  /**
   * Identity id of the media space, or null while none is configured. Does not touch the store.
   * @returns {string|null}
   */
  function activeSpaceId() {
    try {
      // The register's identity once a generation was switched, else the configured one.
      return identityId(store.activeIdentity());
    } catch (error) {
      safeDebug(logger, "media.space.identity", error);
      return null;
    }
  }

  /**
   * Write a medium: the gate is checked first, then the blob copy, then the row. A blob left behind by a failed row write is
   * content-addressed and harmless (the retention job collects orphans, B1-8).
   * @param {string} agentId
   * @param {{blob?: {bytes: Uint8Array, ext: string}|null, row: object}} input `row` holds the fields of `buildMediaEntry` (without agentId); without `blob` only the row is written.
   * @returns {Promise<{id: string, replaced: boolean, blobState: string, blobPath: string}>}
   */
  async function writeMedium(agentId, { blob = null, row }) {
    writeGate?.("media-write");
    // Sealed before the blob copy: a refused write leaves nothing behind.
    store.assertNotSealed("media-write");
    let blobFields = {};
    if (blob) {
      const put = blobsFor(agentId).put(blob);
      blobFields = { blobState: put.state, blobSha256: put.blobSha256, blobPath: put.blobPath, blobBytes: put.blobBytes };
    }
    // A retention period (`storage.retentionDays`) becomes `expiresAt` at capture (spec v2 12.2); the cleanup step removes the row afterwards.
    const days = normalized.storage?.retentionDays ?? null;
    const expiry = days !== null && !(Number.isFinite(row.expiresAt) && row.expiresAt > 0) ? { expiresAt: Date.now() + days * 86_400_000 } : {};
    const written = await store.putRow(agentId, { ...row, ...expiry, ...blobFields });
    return { ...written, blobState: blobFields.blobState ?? row.blobState ?? "ok", blobPath: blobFields.blobPath ?? row.blobPath ?? "" };
  }

  /**
   * Read the blob copy a row points to. Verified against its hash; null when the copy is missing.
   * @param {string} agentId
   * @param {{blobPath: string}} row A normalised media row.
   * @returns {Buffer|null}
   */
  function readBlob(agentId, row) {
    return row?.blobPath ? blobsFor(agentId).read(row.blobPath) : null;
  }

  /**
   * Close the pools. Idempotent.
   * @returns {Promise<void>}
   */
  async function shutdown() {
    blobStores.clear();
    await store.shutdown();
  }

  return Object.freeze({
    config: normalized, register, store, blobsFor, writeMedium, readBlob, activeSpaceId,
    /** @returns {number|null} Epoch of the room register this space was built with, or null while it was unreadable. */
    builtEpoch: () => store.builtEpoch(),
    /** @returns {string|null} Key of the room the store was built with; a restart is needed only when the register names another one (or the store is sealed). */
    builtRoom: () => store.builtRoom(),
    /** Seal writing (worker and re-embedding) until the next start; reads and hard deletes keep working. */
    seal: (reason) => store.seal(reason),
    /** @returns {boolean} */
    sealed: () => store.sealed(),
    shutdown,
  });
}
