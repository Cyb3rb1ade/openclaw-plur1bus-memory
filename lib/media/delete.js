/**
 * lib/media/delete.js: hard delete, retention and cleanup of the media space (spec v2 12.1 and 12.2, decisions B-5, B-6, O-28).
 *
 * `/forget` on a text row is a tombstone; a medium is removed for good. The order per call, under the maintenance gate, the per-agent
 * optimizer lock and (when a worker exists) a paused worker:
 *   1. ACL (before any success message), then the archive: row metadata, derived text, hashes and a COPY of the blob file.
 *   2. The remaining rows are written to a backup JSONL (a crash in the next step must not lose rows), then the table is rewritten
 *      without the rows (`createTable(..., {mode: "overwrite"})`). `table.delete` plus `optimize` is not enough: measured, the data file
 *      keeps text and vector bytes, the deletion lives only in a deletion vector.
 *   3. The blob file goes (unless another row still points to the same content-addressed file), empty shard directories are removed.
 *   4. `table.optimize({cleanupOlderThan})` drops the old table versions, then the data files are scanned for the row id, the derived
 *      text and the 3,072 vector bytes of every deleted row. A finding, a busy lock or an error is `delete_incomplete`, never success.
 *   5. An audit entry per row (`appendDestructiveOpLog`).
 * Snapshots are never changed; `findSnapshotsHoldingMedia` lists the ones that still hold the medium. A note next to the text tombstones,
 * written before the removal, lets a restore delete the medium again (`reapplyDeleted`).
 *
 * Retention: `purgeExpired` sends rows past `expiresAt` (and, with a retention period, rows older than it) through the same path;
 * `pruneArchive` deletes archive entries older than `mediaSpace.storage.archiveRetentionDays`, with an audit entry.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()`); it starts no timer and no process.
 */

import {
  closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { removeTmpOnErrorSync } from "../atomic-file.js";
import { securePath } from "../platform.js";
import { checkAccess, logAclViolation } from "../acl-middleware.js";
import { tryAcquireOptimizeLock } from "../optimize-file-lock.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId, sqlString, safeUuid } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { listMediaJobs, markMediaJobDeleted, markMediaMessageForgotten, markMediaRowDeleted, mediaJobId, removeMediaJob } from "./queue.js";
import { mediaRowId } from "../../engine/store/media-db.js";
import { generationDirectoryExists } from "./generation-register.js";
import { findSnapshotsHoldingMedia } from "../snapshot/store-snapshot.js";
import { isSourceMessageId } from "../source-message-id.js";
import { recordDeletedSincePlan, withdrawDeletedSincePlan } from "./deleted-since-plan.js";
import { recordRemoval } from "../tombstone.js";

/** Result states of one row (`results[].state`). */
export const MEDIA_DELETE_STATES = Object.freeze(["deleted", "not_found", "delete_incomplete", "error"]);
/** Name of the media archive directory below `<archiveDir>/<agentId>/`. */
export const MEDIA_ARCHIVE_SUBDIR = "media";
/** Schema tag of an archive entry. */
export const MEDIA_ARCHIVE_SCHEMA = "plur1bus.media-archive/1";

const TABLE_NAME = "memories";
/** How many array positions of a message are tried when the job id of a deleted row is derived. */
const JOB_INDEX_SEARCH = 64;
/** The only entries `removeLegacyTables` removes below `_media/<agent>`. */
const LEGACY_TABLE_NAMES = Object.freeze(["memories.lance", "_embedding_identity.lance"]);
const DAY_MS = 86_400_000;
const POSIX_MODES = process.platform !== "win32";
const MIN_TEXT_NEEDLE = 8;
const SCAN_CHUNK = 4 * 1024 * 1024;
const BLOB_FILE_RE = /^([0-9a-f]{64})\.[a-z0-9]{2,5}$/;
const ORPHAN_GRACE_MS = DAY_MS;
const PENDING_FILE_RE = /^pending-verify-.+\.json$/;
/** A linked delete that did not finish: the text is forgotten, the media of its message are not. One file per source message, or per memory while its message is unknown. */
const LINKED_FILE_RE = /^pending-linked-(?:(msg-[a-f0-9]{64})|([0-9a-f-]{36}))\.json$/i;

function mediaError(code, message) {
  return Object.assign(new Error(message), { code });
}

function bigintSafe(_key, value) {
  return typeof value === "bigint" ? String(value) : value;
}

/** Convert Arrow vectors and nested values of a table row into plain values `createTable` accepts; BigInt and Date stay. */
function plain(value) {
  if (value === null || value === undefined || typeof value !== "object") return value;
  if (value instanceof Date || value instanceof Uint8Array) return value;
  if (Array.isArray(value) || typeof value[Symbol.iterator] === "function") return Array.from(value, plain);
  const out = {};
  for (const [key, inner] of Object.entries(value)) out[key] = plain(inner);
  return out;
}

function ensurePrivateDir(path) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (POSIX_MODES) securePath(path, { mode: 0o700 });
}

function writeFileAtomic(path, data) {
  const tmp = `${path}.tmp-${process.pid}`;
  removeTmpOnErrorSync(tmp, () => {
    writeFileSync(tmp, data, { mode: 0o600 });
    if (POSIX_MODES) securePath(tmp, { mode: 0o600 });
    const fd = openSync(tmp, constants.O_RDWR);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  });
}

/**
 * Directory of the media archive of one agent: `<archiveDir>/<agentId>/media`. Created on demand with mode 0o700.
 * @param {string} archiveDir The archive root (the same one `/forget` uses).
 * @param {string} agentId
 * @returns {string} Absolute path.
 */
export function mediaArchiveDir(archiveDir, agentId) {
  if (typeof archiveDir !== "string" || !archiveDir) throw new TypeError("media archive needs an archive directory");
  const agent = safeAgentId(agentId);
  ensurePrivateDir(archiveDir);
  const agentDir = resolveInside(archiveDir, agent);
  ensurePrivateDir(agentDir);
  const dir = resolveInside(agentDir, MEDIA_ARCHIVE_SUBDIR);
  ensurePrivateDir(dir);
  return dir;
}

/**
 * Scan files for byte sequences (chunked, with overlap, so a needle across a chunk border is found).
 * @param {string[]} files Absolute paths.
 * @param {Array<{key: string, bytes: Buffer}>} needles
 * @returns {Set<string>} Keys of the needles that occur in at least one file.
 */
export function scanFilesForNeedles(files, needles) {
  const found = new Set();
  const live = needles.filter((n) => n.bytes.length > 0);
  if (live.length === 0) return found;
  const overlap = Math.max(...live.map((n) => n.bytes.length)) - 1;
  const buffer = Buffer.allocUnsafe(SCAN_CHUNK + overlap);
  for (const file of files) {
    const fd = openSync(file, constants.O_RDONLY);
    try {
      let carry = 0;
      for (;;) {
        const read = readSync(fd, buffer, carry, SCAN_CHUNK, null);
        if (read === 0) break;
        const view = buffer.subarray(0, carry + read);
        for (const needle of live) {
          if (!found.has(needle.key) && view.indexOf(needle.bytes) !== -1) found.add(needle.key);
        }
        carry = Math.min(overlap, view.length);
        view.copy(buffer, 0, view.length - carry, view.length);
      }
    } finally {
      closeSync(fd);
    }
  }
  return found;
}

/** All regular files below the given directories (a missing directory counts as empty; symlinks are skipped). */
function listFiles(dirs) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) out.push(path);
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

function vectorBytes(vector) {
  const values = Array.from(vector ?? [], Number);
  return Buffer.from(new Float32Array(values).buffer);
}

/**
 * Needles of deleted rows: the id, the derived text and the vector bytes. A text or vector that a remaining row also holds (the same
 * image sent twice has the same vector and description), also as a part of a longer text, is left out: it stays in the data files
 * legitimately and proves nothing.
 * @param {object[]} removed Deleted rows (`id`, `text`, `summary`, optional `vector`).
 * @param {{texts: Set<string>, vectors: Set<string>}} kept Texts and hex-encoded vector bytes of the remaining rows.
 * @returns {Array<{key: string, bytes: Buffer}>}
 */
function needlesFor(removed, kept) {
  const needles = [];
  const keptText = (value) => kept.texts.has(value) || [...kept.texts].some((text) => text.includes(value));
  for (const row of removed) {
    needles.push({ key: `id:${row.id}`, bytes: Buffer.from(String(row.id), "utf8") });
    for (const field of ["text", "summary"]) {
      const value = typeof row[field] === "string" ? row[field] : "";
      if (value.length >= MIN_TEXT_NEEDLE && !keptText(value)) needles.push({ key: `text:${row.id}`, field, bytes: Buffer.from(value, "utf8") });
    }
    if (row.vector) {
      const bytes = vectorBytes(row.vector);
      if (!kept.vectors.has(bytes.toString("hex"))) needles.push({ key: `vector:${row.id}`, bytes });
    }
  }
  return needles;
}

/** Views of the space a hard delete has to reach: active, retained, open targets and an unmanaged legacy table; only a view whose directory is gone is skipped. */
function deleteViews(space, baseDbPath) {
  const store = space.store;
  if (typeof store.views !== "function") return [Object.freeze({ ...store, generation: "generation-active", role: "active" })];
  const seen = new Set();
  const out = [];
  for (const view of store.views({ includeTargets: true, includeLegacy: true })) {
    let root;
    try {
      root = view.tablesRoot();
    } catch (error) {
      // Only a generation whose directory is really gone drops out. One that exists but cannot be resolved may hold rows: fail closed.
      if (!generationDirectoryExists(baseDbPath, view.generation)) {
        safeDebug(null, "media.delete.view", error);
        continue;
      }
      throw error;
    }
    if (seen.has(root)) continue;
    seen.add(root);
    out.push(view);
  }
  return out;
}

const BLOB_RANK = { failed: 4, removed: 3, kept_shared: 2, missing: 1, none: 0 };
let pendingSeq = 0;

/**
 * Create the lifecycle manager (delete, retention, archive pruning) of a media space.
 * Since 7.27.0 a hard delete reaches every view in which a row can physically stand (active, retained, open target generations,
 * unmanaged legacy tables); retention (`purgeExpired`) looks at the active view only (decision B1-13-4).
 * @param {object} options
 * @param {() => Promise<object>} options.getSpace Returns the media space (`lib/media/space.js`).
 * @param {string} options.baseDbPath Base database path (the optimizer lock lives below it).
 * @param {object|null} [options.logger] Optional logger.
 * @param {() => number} [options.now] Clock in ms.
 * @param {number} [options.lockWaitMs] How long to wait for the optimizer lock before answering `busy` (default 5000).
 * @param {(agentId: string, fn: () => Promise<unknown>) => Promise<unknown>} [options.withWorkerPaused] Runs `fn` while the media worker of the
 *   agent is paused (default: just runs it; the worker of B1-7 supplies the real one).
 * @param {(db: object, cutoff: Date) => Promise<unknown>} [options.optimize] Test seam, replaces `table.optimize({cleanupOlderThan})`.
 * @param {{messagesOf: (agentId: string, memory: {id: string}) => Promise<string[]>, holdsMedia: (agentId: string, sourceMessageId: string) => Promise<boolean>}|null} [options.textMemories]
 *   The text memories of a message (`engine/memory-ops/write.js`): a linked delete, also a repeated one, leaves the media alone while one of them lives.
 * @param {Function} [options.acquireLock] Test seam for the optimizer lock (default `tryAcquireOptimizeLock`).
 * @returns {{withSourceRead: Function, deleteMedia: Function, deleteBySourceMessage: Function, deferLinked: Function, mediaOfMessage: Function, purgeExpired: Function, pruneArchive: Function, collectOrphanBlobs: Function, runCleanup: Function, retryIncomplete: Function, reapplyDeleted: Function, removeLegacyTables: Function, removeUnreferencedBlobs: Function}}
 */
export function createMediaLifecycle({
  getSpace, baseDbPath, logger = null, now = Date.now, lockWaitMs = 5000, withWorkerPaused = null,
  acquireLock = tryAcquireOptimizeLock, optimize = null, textMemories = null,
}) {
  if (typeof getSpace !== "function") throw new TypeError("media lifecycle needs getSpace");
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("media lifecycle needs a base path");
  const chains = new Map();
  /** Needles (with vector bytes) of rows whose physical removal is not verified yet, keyed `viewId:kind:id`. Memory only, never written to disk. */
  const pendingNeedles = new Map();
  /** Key of a remembered needle: text and summary of one row share the needle key `text:<id>`, so the field is part of the map key. */
  const needleSlot = (generation, needle) => `${generation}:${needle.key}:${needle.field ?? ""}`;
  /** Forget every remembered needle of a row in a generation. */
  const dropNeedles = (generation, id) => {
    for (const suffix of [`id:${id}:`, `text:${id}:text`, `text:${id}:summary`, `vector:${id}:`]) pendingNeedles.delete(`${generation}:${suffix}`);
  };

  function serial(agentId, fn) {
    const previous = chains.get(agentId) ?? Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => undefined, () => undefined);
    chains.set(agentId, tail);
    tail.then(() => { if (chains.get(agentId) === tail) chains.delete(agentId); });
    return run;
  }

  const paused = (agentId, fn) => (withWorkerPaused ? withWorkerPaused(agentId, fn) : fn());

  async function takeLock(agentId) {
    const deadline = now() + Math.max(0, lockWaitMs);
    for (;;) {
      const taken = acquireLock(baseDbPath, `media-${agentId}`, { logger });
      if (taken.acquired) return taken;
      if (taken.error) throw mediaError("media_lock_unavailable", `optimizer lock could not be used: ${taken.error}`);
      if (now() >= deadline) return null;
      await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    }
  }

  /** Write the archive entry of a row and copy its blob into the archive. */
  async function archiveRow({ space, agentId, row, dir, source, actor, reason }) {
    const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
    const base = `${stamp}-${row.id}`;
    const { vector: _vector, ...meta } = row;
    let blob = null;
    let blobNote = "none";
    if (row.blobPath) {
      let bytes = null;
      try {
        bytes = space.readBlob(agentId, row);
      } catch (error) {
        if (error?.code !== "media_blob_hash") throw Object.assign(mediaError("media_archive_failed", "blob could not be read for the archive"), { cause: error });
        blobNote = "corrupt"; // the copy no longer matches its hash: it is not worth archiving, the row still goes
      }
      if (bytes) {
        const ext = String(row.blobPath).split(".").pop();
        const file = `${base}.blob.${ext}`;
        try {
          writeFileAtomic(join(dir, file), bytes);
        } catch (error) {
          throw Object.assign(mediaError("media_archive_failed", "blob copy into the media archive failed"), { cause: error });
        }
        blob = { file, sha256: row.blobSha256, bytes: bytes.byteLength };
        blobNote = "copied";
      } else if (blobNote === "none") {
        blobNote = "missing";
      }
    }
    const record = {
      schema: MEDIA_ARCHIVE_SCHEMA,
      archivedAt: new Date(now()).toISOString(),
      archivedAtMs: now(),
      source,
      actor,
      reason,
      row: meta,
      blob,
      blobNote,
    };
    const path = join(dir, `${base}.json`);
    writeFileAtomic(path, JSON.stringify(record, bigintSafe, 2));
    return path;
  }

  /**
   * Cleanup of old table versions of one view and scan of its data files for the needles of the given rows.
   * @param {{view: object, agentId: string, needles: Array<{key: string, bytes: Buffer}>}} input
   */
  async function cleanupAndVerify({ view, agentId, needles }) {
    const tableDir = resolveInside(view.tablesRoot(), agentId, `${TABLE_NAME}.lance`);
    const cutoff = new Date(now() + 1000);
    await view.withWriteDb(agentId, async (db) => {
      await db.init();
      if (optimize) await optimize(db, cutoff);
      else await db.table.optimize({ cleanupOlderThan: cutoff });
    });
    const files = listFiles([join(tableDir, "data"), join(tableDir, "_indices")]);
    const found = scanFilesForNeedles(files, needles);
    return { scannedFiles: files.length, found: [...found].sort(), vectorChecked: needles.some((n) => n.key.startsWith("vector:")) };
  }

  /**
   * Drop the read handles of a view after its rewrite. The next read opens the table afresh also when closing the old pool fails (it reports late
   * errors of earlier reads too), and the rewrite stands either way: the scan of the data files decides whether the removal is complete.
   */
  async function reopenReaders(view, agentId) {
    try {
      await view.reopenReaders();
    } catch (error) {
      safeWarn(logger, "media.delete.reopen-readers", error, { agentId });
    }
  }

  /** Remove a blob file unless a row of any view still uses the same content-addressed file. */
  function removeBlob({ space, agentId, blobPath, keepPaths }) {
    if (!blobPath) return "none";
    if (keepPaths.has(blobPath)) return "kept_shared";
    try {
      const removedFile = space.blobsFor(agentId).remove(blobPath);
      pruneEmptyShard(space.blobsFor(agentId).agentRoot, blobPath);
      return removedFile ? "removed" : "missing";
    } catch (error) {
      safeWarn(logger, "media.delete.blob-remove", error, { agentId });
      return "failed";
    }
  }

  function pruneEmptyShard(agentRoot, blobPath) {
    const shard = resolveInside(agentRoot, blobPath.split("/").slice(0, 2).join("/"));
    try {
      rmdirSync(shard);
    } catch (error) {
      if (error?.code !== "ENOTEMPTY" && error?.code !== "ENOENT") safeDebug(logger, "media.delete.shard", error);
    }
  }

  /** Blob paths that any row of any view names, read fresh. Throws when a view cannot be read: the caller then keeps every blob. */
  async function referencedBlobPaths(views, agentId) {
    const referenced = new Set();
    for (const view of views) {
      const rows = await view.withReadDb(agentId, async (db) => db.table.query().select(["blobPath"]).toArray(), []);
      for (const row of rows) if (typeof row.blobPath === "string" && row.blobPath) referenced.add(row.blobPath);
    }
    return referenced;
  }

  /** Rewrite the table of one view without `ids`; returns the removed raw rows (with vectors), the needles and what remains. */
  async function rewriteWithout({ view, agentId, ids, backupPath }) {
    return view.withWriteDb(agentId, async (db) => {
      await db.init(); // a pool built by this process has not opened the table yet
      const table = db.table;
      const schema = await table.schema();
      const rows = await table.query().toArray();
      const drop = new Set(ids);
      const kept = [];
      const removed = [];
      for (const row of rows) (drop.has(row.id) ? removed : kept).push(row);
      // A row from `toArray()` is an Arrow struct proxy (itself iterable): read it by field name, never by iteration.
      const names = schema.fields.map((field) => field.name);
      const toPlain = (row) => Object.fromEntries(names.map((name) => [name, plain(row[name])]));
      const keptPlain = kept.map(toPlain);
      writeFileAtomic(backupPath, keptPlain.map((row) => JSON.stringify(row, bigintSafe)).join("\n") + (keptPlain.length > 0 ? "\n" : ""));
      try {
        db.table = await db.db.createTable(TABLE_NAME, keptPlain, { mode: "overwrite", schema });
      } catch (error) {
        try {
          db.table = await db.db.openTable(TABLE_NAME);
        } catch (reopenError) {
          safeWarn(logger, "media.delete.reopen", reopenError, { agentId });
        }
        throw Object.assign(mediaError("media_rewrite_failed", "media table rewrite failed"), { cause: error });
      }
      db._hasRowsKnownTrue = false;
      db._scalarIndexesEnsured = false;
      db.captureSourceIndex = null;
      try {
        await db.ensureScalarIndexes();
        db._lastReindexAt = 0;
        await db._maybeReindex();
      } catch (error) {
        safeWarn(logger, "media.delete.reindex", error, { agentId });
      }
      const keptInfo = { texts: new Set(), vectors: new Set() };
      for (const row of kept) {
        if (typeof row.text === "string") keptInfo.texts.add(row.text);
        if (typeof row.summary === "string") keptInfo.texts.add(row.summary);
        if (row.vector) keptInfo.vectors.add(vectorBytes(row.vector).toString("hex"));
      }
      return {
        removed: removed.map(toPlain),
        needles: needlesFor(removed.map(toPlain), keptInfo),
        keptTexts: keptInfo.texts,
        remaining: kept.length,
      };
    });
  }

  function audit(workspaceDir, entry) {
    return appendDestructiveOpLog(workspaceDir, { ...entry, timestamp: new Date(now()).toISOString() });
  }

  const blobPathsOf = (copies) => [...new Set(copies.map((copy) => copy.row.blobPath).filter(Boolean))];

  /** Copies of one id in every view, active view first. */
  async function findCopies(views, agentId, id) {
    const copies = [];
    for (const view of views) {
      const row = await view.getRow(agentId, id);
      if (row) copies.push({ view, row });
    }
    return copies;
  }

  /**
   * Hard-delete media rows: archive first, then row, vector and blob in every view that holds the row, then verify the data files (spec v2 12.1, design 4.4).
   * @param {object} params
   * @param {string} params.agentId
   * @param {string[]} params.ids Row ids (each validated with `safeUuid`).
   * @param {string} params.archiveDir Archive root (`<archiveDir>/<agentId>/media`).
   * @param {string} params.workspaceDir Workspace of the audit log (`.adaptive-learning/destructive-ops.jsonl`).
   * @param {object|null} [params.ctx] Request context for the ACL; a row the context may not see is answered as `not_found`.
   * @param {string} [params.source] Origin of the call, written to the audit entry (`media.delete`, `forget`, `forget-linked`, `retention`).
   * @param {string} [params.actor]
   * @param {string} [params.reason]
   * @param {{stateDir: string, snapshotsDir?: string}|null} [params.snapshots] When given, the result lists the snapshots that still hold the media (null when they could not be read).
   * @param {((q: {agentId: string, sourceMessageId: string}) => Promise<string[]>)|null} [params.findLinkedText] Finds text rows of the same source message; the result lists their ids.
   * @returns {Promise<{ok: boolean, code?: string, results: object[], snapshots: object[]|null, linkedText: object[]|null, backupPath: string|null}>}
   *   `ok` is true only when every requested row is `deleted` or `not_found`. `delete_incomplete` means: not completely deleted, retry.
   */
  function deleteMedia(params) {
    const agentId = safeAgentId(params?.agentId);
    return serial(agentId, () => deleteMediaUnlocked({ ...params, agentId }));
  }

  async function deleteMediaUnlocked({
    agentId, ids, archiveDir, workspaceDir, ctx = null, source = "media.delete", actor = "", reason = "", snapshots = null, findLinkedText = null,
    onlyGenerations = null, exceptGenerations = null,
  }) {
    if (!Array.isArray(ids)) throw new TypeError("deleteMedia needs an id list");
    const wanted = [...new Set(ids.map((id) => safeUuid(id)))];
    const space = await getSpace();
    const allViews = deleteViews(space, baseDbPath);
    // `onlyGenerations` limits where rows are looked for and rewritten (the discard of one old generation must not touch a live copy of the same id);
    // `exceptGenerations` is the opposite: every view but these (the discard of an old generation reaches every other generation that can hold the row, B1-13-3,
    // and spares the live room). Blob references are always read over every view.
    const views = allViews
      .filter((view) => !Array.isArray(onlyGenerations) || onlyGenerations.includes(view.generation))
      .filter((view) => !Array.isArray(exceptGenerations) || !exceptGenerations.includes(view.generation));
    const results = new Map();
    const eligible = [];
    /** id -> copies in the views (active view first). */
    const copiesById = new Map();
    for (const id of wanted) {
      const copies = await findCopies(views, agentId, id);
      if (copies.length === 0) {
        results.set(id, { id, state: "not_found" });
        continue;
      }
      const row = copies[0].row;
      if (ctx) {
        const acl = checkAccess(ctx, row);
        if (!acl.allowed) {
          logAclViolation(ctx, row, acl.reason, workspaceDir ? join(workspaceDir, ".adaptive-learning", "acl-audit.jsonl") : undefined);
          results.set(id, { id, state: "not_found" }); // same answer as for a missing row: no existence oracle
          continue;
        }
      }
      eligible.push(row);
      copiesById.set(id, copies);
    }
    const finish = async (extra = {}) => {
      const list = wanted.map((id) => results.get(id));
      const done = list.filter((r) => r.state === "deleted" || r.state === "delete_incomplete");
      const holdingPaths = [...new Set(eligible.filter((r) => results.get(r.id)?.state !== "not_found").flatMap((r) => copiesById.get(r.id).map((c) => c.row.blobPath)).filter(Boolean))];
      let snapshotList = null;
      if (snapshots && done.length > 0) {
        try {
          snapshotList = await findSnapshotsHoldingMedia({ stateDir: snapshots.stateDir, snapshotsDir: snapshots.snapshotsDir, agentId, blobPaths: holdingPaths });
        } catch (error) {
          safeWarn(logger, "media.delete.snapshots", error, { agentId }); // null: unknown, not "no snapshot holds it"
        }
      }
      let linkedText = null;
      if (typeof findLinkedText === "function" && done.length > 0) {
        linkedText = [];
        for (const row of eligible) {
          if (!isSourceMessageId(row.sourceMessageId)) continue;
          try {
            for (const textId of await findLinkedText({ agentId, sourceMessageId: row.sourceMessageId })) linkedText.push({ id: textId, sourceMessageId: row.sourceMessageId });
          } catch (error) {
            safeWarn(logger, "media.delete.linked-text", error, { agentId });
          }
        }
      }
      const incomplete = list.find((r) => r.state === "delete_incomplete" || r.state === "error");
      return {
        ok: !incomplete && extra.auditFailed !== true,
        ...(incomplete ? { code: incomplete.state } : extra.auditFailed ? { code: "storage" } : {}),
        results: list,
        snapshots: snapshotList,
        linkedText,
        backupPath: extra.backupPath ?? null,
        ...(extra.unlogged?.length ? { unlogged: extra.unlogged } : {}),
      };
    };
    if (eligible.length === 0) return finish();

    const lock = await takeLock(agentId);
    if (!lock) {
      for (const row of eligible) results.set(row.id, { id: row.id, state: "delete_incomplete", reason: "busy", changed: false, sourceMessageId: row.sourceMessageId });
      return finish();
    }
    let backupPath = null;
    let pendingPath = null;
    try {
      const dir = mediaArchiveDir(archiveDir, agentId);
      const archived = [];
      for (const row of eligible) {
        try {
          const archivePath = await archiveRow({ space, agentId, row, dir, source, actor, reason });
          archived.push({ row, archivePath });
        } catch (error) {
          safeWarn(logger, "media.delete.archive", error, { agentId });
          results.set(row.id, { id: row.id, state: "error", reason: "archive_failed", changed: false });
        }
      }
      if (archived.length === 0) return finish();
      const archivedIds = archived.map((a) => a.row.id);
      // Write-ahead, before anything is removed: the list of ids deleted while a migration is open (the scrub of the target reads it),
      // the note a restore starts from, and the pending record a verification after a crash starts from.
      const noted = new Set();
      try {
        recordDeletedSincePlan({ baseDbPath, ids: archivedIds, now });
        for (const { row } of archived) {
          // A row that lives on in a view this call spares is not a deleted medium.
          if ((await findCopies(allViews.filter((view) => !views.includes(view)), agentId, row.id)).length > 0) continue;
          noted.add(row.id);
          recordRemoval(baseDbPath, agentId, {
            memoryId: row.id, source, media: { sourceMessageId: row.sourceMessageId || "", mediaSha256: row.mediaSha256 || "", blobPaths: blobPathsOf(copiesById.get(row.id)) },
          });
        }
        pendingPath = persistPending({ dir, agentId, rows: archived.map(({ row }) => ({ row, copies: copiesById.get(row.id) })) });
      } catch (error) {
        safeWarn(logger, "media.delete.write-ahead", error, { agentId });
        withdrawWriteAhead({ agentId, dir, ids: archivedIds, noted, source });
        for (const { row, archivePath } of archived) results.set(row.id, { id: row.id, state: "error", reason: "write_ahead_failed", archivePath, changed: false });
        return finish();
      }
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
      const viewOutcomes = new Map(); // generation -> {view, ids, rewritten}|{view, ids, failed: true}
      const blobOutcome = new Map(); // id -> outcome
      let keepComputeFailed = false;
      await paused(agentId, async () => {
        for (const view of views) {
          const viewIds = archivedIds.filter((id) => copiesById.get(id).some((c) => c.view === view));
          if (viewIds.length === 0) continue;
          const path = join(dir, `rewrite-backup-${stamp}-${view.generation}.jsonl`);
          backupPath ??= path;
          try {
            const rewritten = await rewriteWithout({ view, agentId, ids: viewIds, backupPath: path });
            viewOutcomes.set(view.generation, { view, ids: viewIds, rewritten });
            await reopenReaders(view, agentId);
          } catch (error) {
            safeWarn(logger, "media.delete.rewrite", error, { agentId });
            viewOutcomes.set(view.generation, { view, ids: viewIds, failed: true });
          }
        }
        // The blobs go with the pause held and keepPaths computed after the rewrites: no worker write can add a reference in between.
        let keepPaths = null;
        try {
          keepPaths = await referencedBlobPaths(allViews, agentId);
        } catch (error) {
          keepComputeFailed = true;
          safeWarn(logger, "media.delete.keep-paths", error, { agentId });
        }
        for (const { row } of archived) {
          const copies = copiesById.get(row.id);
          const stillThere = copies.some((c) => viewOutcomes.get(c.view.generation)?.failed);
          if (stillThere) continue;
          const paths = blobPathsOf(copies);
          let outcome = "none";
          for (const blobPath of paths) {
            const one = keepPaths ? removeBlob({ space, agentId, blobPath, keepPaths }) : "failed";
            if (BLOB_RANK[one] > BLOB_RANK[outcome]) outcome = one;
          }
          blobOutcome.set(row.id, outcome);
        }
      });
      const removedIds = new Set();
      for (const outcome of viewOutcomes.values()) {
        if (outcome.failed) continue;
        for (const row of outcome.rewritten.removed) removedIds.add(row.id);
        for (const needle of outcome.rewritten.needles) pendingNeedles.set(needleSlot(outcome.view.generation, needle), needle);
      }
      const failedIds = new Set([...viewOutcomes.values()].filter((o) => o.failed).flatMap((o) => o.ids));
      // The row is gone: leave a tombstone the seen-marker pruning never removes, so the worker does not take the medium again.
      // A tombstone that cannot be written leaves the row delete_incomplete, so the pending record stays and the retry writes it.
      const tombstoneFailed = new Set();
      for (const id of removedIds) {
        if (failedIds.has(id)) continue;
        try {
          writeTombstones(agentId, id, copiesById.get(id)[0].row);
        } catch (error) {
          tombstoneFailed.add(id);
          safeWarn(logger, "media.delete.tombstone", error, { agentId });
        }
      }
      const verifications = new Map(); // generation -> {found, vectorChecked}|{error}
      let verifyError = null;
      for (const outcome of viewOutcomes.values()) {
        if (outcome.failed) continue;
        try {
          verifications.set(outcome.view.generation, await cleanupAndVerify({ view: outcome.view, agentId, needles: outcome.rewritten.needles }));
        } catch (error) {
          verifyError = error;
          verifications.set(outcome.view.generation, { error: true, found: [] });
          safeWarn(logger, "media.delete.cleanup", error, { agentId });
        }
      }
      let auditFailed = false;
      const unlogged = [];
      let allClean = true;
      for (const { row, archivePath } of archived) {
        const copies = copiesById.get(row.id);
        if (failedIds.has(row.id)) {
          allClean = false;
          results.set(row.id, { id: row.id, state: "error", reason: "rewrite_failed", archivePath, changed: copies.some((c) => viewOutcomes.get(c.view.generation) && !viewOutcomes.get(c.view.generation).failed) });
          continue;
        }
        if (!removedIds.has(row.id)) {
          results.set(row.id, { id: row.id, state: "not_found" });
          continue;
        }
        const rowFound = [];
        let rowVerifyError = false;
        for (const copy of copies) {
          const verification = verifications.get(copy.view.generation);
          if (!verification) continue;
          if (verification.error) rowVerifyError = true;
          for (const key of verification.found) if (key.endsWith(`:${row.id}`)) rowFound.push(key.split(":")[0]);
        }
        const blob = blobOutcome.get(row.id) ?? "none";
        const complete = !rowVerifyError && rowFound.length === 0 && blob !== "failed" && !tombstoneFailed.has(row.id);
        if (!complete) allClean = false;
        const vectorChecked = [...verifications.values()].some((v) => v.vectorChecked);
        results.set(row.id, {
          id: row.id,
          state: complete ? "deleted" : "delete_incomplete",
          archivePath,
          blob,
          generations: copies.map((c) => c.view.generation),
          sourceMessageId: row.sourceMessageId,
          ...(complete ? {} : { reason: rowVerifyError ? "cleanup_failed" : rowFound.length > 0 ? "residue" : tombstoneFailed.has(row.id) ? "tombstone_failed" : "blob_remove_failed", ...(rowFound.length > 0 ? { residue: [...new Set(rowFound)] } : {}) }),
          ...(verifications.size > 0 ? { vectorChecked } : {}),
        });
        if (complete) {
          for (const copy of copies) dropNeedles(copy.view.generation, row.id);
        }
        const ok = audit(workspaceDir, {
          event: "media.deleted",
          source,
          agentId,
          memoryId: row.id,
          modality: row.modality,
          sourceMessageId: row.sourceMessageId || "",
          actor,
          reason,
          archivePath,
          blob,
          views: copies.length,
          generations: copies.map((c) => c.view.generation),
          result: complete ? "deleted" : "delete_incomplete",
        });
        if (!ok) auditFailed = true;
        // Of an incomplete delete the retry writes a line of its own.
        if (!ok && complete) unlogged.push(row.id);
      }
      if (keepComputeFailed) allClean = false;
      // A row whose rewrite failed everywhere changed nothing: it is not for the retry to delete later (that needs a new admin command).
      const untouched = new Set(archived.map(({ row }) => row.id).filter((id) => results.get(id)?.state === "error" && results.get(id)?.changed === false));
      if (untouched.size > 0) {
        dropFromPending(pendingPath, untouched);
        withdrawWriteAhead({ agentId, dir, ids: [...untouched], noted, source });
      }
      if (allClean && !verifyError) {
        removeBackup(pendingPath);
        for (const outcome of viewOutcomes.values()) removeBackup(join(dir, `rewrite-backup-${stamp}-${outcome.view.generation}.jsonl`));
      }
      return finish({ backupPath: allClean && !verifyError ? null : backupPath, auditFailed, unlogged });
    } finally {
      lock.release();
    }
  }

  /**
   * Take the write-ahead entries of rows that were not removed back: a restore must not delete them later, and an open migration must keep them.
   * A row an open pending record still names stays noted and listed: the retry removes it later.
   */
  function withdrawWriteAhead({ agentId, dir, ids, noted, source }) {
    let stay;
    try {
      stay = pendingIds(dir);
    } catch (error) {
      safeWarn(logger, "media.delete.write-ahead-withdraw", error, { agentId });
      return;
    }
    const back = ids.filter((id) => !stay.has(id));
    try {
      withdrawDeletedSincePlan({ baseDbPath, ids: back, now });
    } catch (error) {
      safeWarn(logger, "media.delete.write-ahead-withdraw", error, { agentId });
    }
    for (const id of back) {
      if (!noted.has(id)) continue;
      try {
        recordRemoval(baseDbPath, agentId, { memoryId: id, source, restored: true });
      } catch (error) {
        safeWarn(logger, "media.delete.note-withdraw", error, { agentId });
      }
    }
  }

  /** Ids of the rows whose removal is still open, from every pending record of the agent; throws when a record cannot be read. */
  function pendingIds(dir) {
    const ids = new Set();
    for (const name of readdirSync(dir)) {
      if (!PENDING_FILE_RE.test(name)) continue;
      const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
      for (const row of Array.isArray(record.rows) ? record.rows : []) ids.add(row?.id);
    }
    return ids;
  }

  /** Remove rows from the pending record; an empty record is deleted. */
  function dropFromPending(path, ids) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8"));
      const rows = (Array.isArray(record.rows) ? record.rows : []).filter((row) => !ids.has(row.id));
      if (rows.length === 0) unlinkSync(path);
      else writeFileAtomic(path, JSON.stringify({ ...record, rows }, null, 2));
    } catch (error) {
      safeWarn(logger, "media.delete.pending-drop", error);
    }
  }

  /** The row tombstone (the worker) and the job tombstone (intake) of a deleted medium; throws when either cannot be written. */
  function writeTombstones(agentId, id, row) {
    markMediaRowDeleted(baseDbPath, agentId, id);
    markJobTombstone(agentId, row);
  }

  /** Tombstone by job id for intake: the index of the medium is found by matching the row id (the row does not store it). */
  function markJobTombstone(agentId, row) {
    if (typeof row?.sourceMessageId !== "string" || !row.sourceMessageId || !row.mediaSha256) return;
    for (let index = 0; index < JOB_INDEX_SEARCH; index += 1) {
      let candidate;
      try {
        candidate = mediaRowId({ sourceMessageId: row.sourceMessageId, index, mediaSha256: row.mediaSha256 });
      } catch (error) {
        safeDebug(logger, "media.delete.job-tombstone", error);
        return;
      }
      if (candidate === row.id) {
        markMediaJobDeleted(baseDbPath, agentId, mediaJobId(agentId, row.sourceMessageId, index));
        return;
      }
    }
  }

  function removeBackup(path) {
    try {
      unlinkSync(path);
    } catch (error) {
      if (error?.code !== "ENOENT") safeWarn(logger, "media.delete.backup-remove", error);
    }
  }

  /** Persist what a later verification needs, before the rewrite: ids and derived texts per view, never vectors. Returns the file path. */
  function persistPending({ dir, agentId, rows }) {
    pendingSeq += 1;
    const path = join(dir, `pending-verify-${new Date(now()).toISOString().replace(/[:.]/g, "-")}-${process.pid}-${pendingSeq}.json`);
    const entries = rows.map(({ row, copies }) => ({
      id: row.id,
      text: row.text || "",
      summary: row.summary || "",
      sourceMessageId: row.sourceMessageId || "",
      mediaSha256: row.mediaSha256 || "",
      blobPaths: row.blobPaths ?? blobPathsOf(copies),
      views: copies.map((c) => ({ view: c.view.generation, text: c.row.text || "", summary: c.row.summary || "" })),
    }));
    writeFileAtomic(path, JSON.stringify({ schema: "plur1bus.media-pending/2", agentId, rows: entries }, null, 2));
    return path;
  }

  /**
   * Run the cleanup and verification again, per view, for rows whose physical removal was not complete (a delete that left residue, or one
   * that crashed after its write-ahead record). A row that still stands in a view is rewritten out of it first. Vector bytes are checked only
   * for rows of this process; after a restart only the id and the derived text are.
   * @param {{agentId: string, archiveDir: string, workspaceDir: string}} params
   * @returns {Promise<{ok: boolean, checked: number, completed: string[], stillIncomplete: string[]}>}
   */
  async function retryIncomplete({ agentId, archiveDir, workspaceDir }) {
    const agent = safeAgentId(agentId);
    const linked = await retryLinked({ agentId: agent, archiveDir, workspaceDir });
    const verified = await verifyPending({ agentId: agent, archiveDir, workspaceDir });
    return { ...verified, ok: verified.ok && linked.ok, checked: verified.checked + linked.checked,
      completed: [...linked.completed, ...verified.completed], stillIncomplete: [...new Set([...linked.stillIncomplete, ...verified.stillIncomplete])] };
  }

  /** Repeat the linked deletes that did not finish. A medium whose row left the table but was not verified is a case for the pending records. */
  async function retryLinked({ agentId, archiveDir, workspaceDir }) {
    const dir = mediaArchiveDir(archiveDir, agentId);
    const completed = [];
    const stillIncomplete = [];
    for (const name of readdirSync(dir).sort()) {
      const [, message, memoryId] = LINKED_FILE_RE.exec(name) ?? [];
      if (!message && !memoryId) continue;
      const { actor } = linkedRecord(join(dir, name), agentId);
      let messages = [message];
      if (memoryId) {
        try {
          if (!textMemories) throw new Error("text memories unavailable");
          messages = await textMemories.messagesOf(agentId, { id: memoryId });
        } catch (error) {
          safeWarn(logger, "media.delete.linked-messages", error, { agentId });
          stillIncomplete.push(memoryId);
          continue;
        }
      }
      for (const sourceMessageId of messages) {
        const outcome = await deleteBySourceMessage({ agentId, sourceMessageId, archiveDir, workspaceDir, source: "forget-linked", actor, reason: "retry" });
        completed.push(...outcome.results.filter((row) => row.state === "deleted").map((row) => row.id));
        if (!outcome.ok) stillIncomplete.push(...outcome.results.length ? outcome.results.filter((row) => row.state !== "deleted" && row.state !== "not_found").map((row) => row.id) : [sourceMessageId]);
      }
      // What did not finish has a record of its message by now.
      if (memoryId) rmSync(join(dir, name), { force: true });
    }
    return { ok: stillIncomplete.length === 0, checked: completed.length + stillIncomplete.length, completed, stillIncomplete };
  }

  function verifyPending({ agentId: agent, archiveDir, workspaceDir }) {
    return serial(agent, async () => {
      const space = await getSpace();
      const dir = mediaArchiveDir(archiveDir, agent);
      const pendingFiles = readdirSync(dir).filter((name) => PENDING_FILE_RE.test(name)).sort();
      const completed = [];
      const stillIncomplete = [];
      if (pendingFiles.length === 0) return { ok: true, checked: 0, completed, stillIncomplete };
      const lock = await takeLock(agent);
      if (!lock) return { ok: false, checked: 0, completed, stillIncomplete: [], busy: true };
      try {
        const views = deleteViews(space, baseDbPath);
        const viewById = new Map(views.map((view) => [view.generation, view]));
        for (const name of pendingFiles) {
          const path = join(dir, name);
          const record = JSON.parse(readFileSync(path, "utf8"));
          const rows = (Array.isArray(record.rows) ? record.rows : []).filter((r) => typeof r?.id === "string");
          // Schema 1 has no per-view data: every view is checked with the row's own texts. An empty list names no view.
          const entriesOf = (row) => (Array.isArray(row.views)
            ? row.views.filter((v) => typeof v?.view === "string").map((v) => ({ view: v.view, text: v.text || "", summary: v.summary || "" }))
            : views.map((view) => ({ view: view.generation, text: row.text || "", summary: row.summary || "" })));
          const incompleteIds = new Set();
          const jobs = new Map(); // generation -> [{id, text, summary}]
          for (const row of rows) {
            for (const entry of entriesOf(row)) {
              if (!viewById.has(entry.view)) continue; // the view is gone (discarded): nothing left to check
              if (!jobs.has(entry.view)) jobs.set(entry.view, []);
              jobs.get(entry.view).push({ id: row.id, text: entry.text, summary: entry.summary });
            }
          }
          let vectorChecked = false;
          const rewriteFailed = new Set();
          for (const [generation, items] of jobs) {
            const view = viewById.get(generation);
            try {
              const present = [];
              for (const item of items) if (await view.getRow(agent, item.id)) present.push(item.id);
              if (present.length > 0) {
                // A crash between the write-ahead record and the rewrite: finish the rewrite, then verify.
                const backup = join(dir, `rewrite-backup-retry-${new Date(now()).toISOString().replace(/[:.]/g, "-")}-${generation}.jsonl`);
                recordDeletedSincePlan({ baseDbPath, ids: present, now });
                await paused(agent, () => rewriteWithout({ view, agentId: agent, ids: present, backupPath: backup }));
                await reopenReaders(view, agent);
              }
              const vectorNeedle = (id) => pendingNeedles.get(`${generation}:vector:${id}:`);
              // Read afresh: the same picture or text may have come in again since the delete.
              const columns = ["text", "summary", ...(items.some((item) => vectorNeedle(item.id)) ? ["vector"] : [])];
              const keptRows = await view.withReadDb(agent, async (db) => db.table.query().select(columns).toArray(), []);
              const kept = {
                texts: new Set(keptRows.flatMap((r) => [r.text, r.summary]).filter((v) => typeof v === "string")),
                vectors: new Set(keptRows.filter((r) => r.vector).map((r) => vectorBytes(r.vector).toString("hex"))),
              };
              const needles = [];
              for (const item of items) {
                const derived = needlesFor([item], kept);
                for (const needle of derived) needles.push(pendingNeedles.get(needleSlot(generation, needle)) ?? needle);
                const vector = vectorNeedle(item.id);
                if (vector && !kept.vectors.has(vector.bytes.toString("hex"))) needles.push(vector);
              }
              const verification = await cleanupAndVerify({ view, agentId: agent, needles });
              vectorChecked ||= verification.vectorChecked;
              for (const key of verification.found) incompleteIds.add(key.slice(key.indexOf(":") + 1));
            } catch (error) {
              safeWarn(logger, "media.delete.retry", error, { agentId: agent });
              for (const item of items) {
                incompleteIds.add(item.id);
                rewriteFailed.add(item.id);
              }
            }
          }
          // The tombstones of every row of the record, also of one whose row was already gone before the crash (the delete died before writing them).
          for (const row of rows) {
            if (rewriteFailed.has(row.id)) continue;
            try {
              writeTombstones(agent, row.id, row);
            } catch (error) {
              safeWarn(logger, "media.delete.tombstone", error, { agentId: agent });
              incompleteIds.add(row.id);
            }
          }
          // The blob copy of a row that left every view goes too: the delete died before it, or could not remove the file.
          const withBlob = rows.filter((row) => !rewriteFailed.has(row.id) && Array.isArray(row.blobPaths) && row.blobPaths.length > 0);
          if (withBlob.length > 0) {
            await paused(agent, async () => {
              let keepPaths = null;
              try {
                keepPaths = await referencedBlobPaths(views, agent);
              } catch (error) {
                safeWarn(logger, "media.delete.keep-paths", error, { agentId: agent });
              }
              for (const row of withBlob) {
                const outcomes = row.blobPaths.map((blobPath) => (keepPaths ? removeBlob({ space, agentId: agent, blobPath, keepPaths }) : "failed"));
                if (outcomes.includes("failed")) incompleteIds.add(row.id);
              }
            });
          }
          const done = rows.filter((row) => !incompleteIds.has(row.id));
          for (const row of done) {
            for (const generation of jobs.keys()) dropNeedles(generation, row.id);
            completed.push(row.id);
            audit(workspaceDir, { event: "media.deleted", source: "media.delete.retry", agentId: agent, memoryId: row.id, result: "deleted", vectorChecked });
          }
          for (const row of rows) if (incompleteIds.has(row.id)) stillIncomplete.push(row.id);
          if (incompleteIds.size === 0) {
            unlinkSync(path);
            for (const leftover of readdirSync(dir).filter((n) => /^rewrite-backup-.+\.jsonl$/.test(n))) removeBackup(join(dir, leftover));
          } else if (done.length > 0) {
            writeFileAtomic(path, JSON.stringify({ ...record, rows: rows.filter((row) => incompleteIds.has(row.id)) }, null, 2));
          }
        }
      } finally {
        lock.release();
      }
      return { ok: stillIncomplete.length === 0, checked: completed.length + stillIncomplete.length, completed, stillIncomplete };
    });
  }

  /**
   * Repeat recorded hard deletes in a store that may be older than them (a restored snapshot): row, blob copy and tombstones, over every view and
   * with the verification of `retryIncomplete`. Nothing is archived again. Creates no table and no blob directory.
   * @param {{agentId: string, notes: Array<{memoryId: string, media: {sourceMessageId?: string, mediaSha256?: string, blobPaths?: string[]}}>, scratchDir: string}} params
   *   `scratchDir` holds derived texts and kept rows meanwhile; the caller removes it.
   * @returns {Promise<{removed: string[], absent: string[], stillIncomplete: string[]}>} `absent` rows stood in no view; `stillIncomplete` needs another run.
   */
  async function reapplyDeleted({ agentId, notes, scratchDir }) {
    const agent = safeAgentId(agentId);
    const views = deleteViews(await getSpace(), baseDbPath);
    const rows = [];
    for (const { memoryId, media } of notes) {
      const id = safeUuid(memoryId);
      const copies = await findCopies(views, agent, id);
      rows.push({ row: { id, sourceMessageId: media.sourceMessageId, mediaSha256: media.mediaSha256, blobPaths: [...new Set([...(media.blobPaths ?? []), ...blobPathsOf(copies)])] }, copies });
    }
    persistPending({ dir: mediaArchiveDir(scratchDir, agent), agentId: agent, rows });
    const retry = await retryIncomplete({ agentId: agent, archiveDir: scratchDir, workspaceDir: scratchDir });
    const present = new Set(rows.filter(({ copies }) => copies.length > 0).map(({ row }) => row.id));
    return {
      removed: retry.completed.filter((id) => present.has(id)),
      absent: retry.completed.filter((id) => !present.has(id)),
      stillIncomplete: retry.busy ? rows.map(({ row }) => row.id) : retry.stillIncomplete,
    };
  }

  /** Waiting jobs of one source message. A job that runs right now is still among them. */
  const jobsOfMessage = (agentId, sourceMessageId) => listMediaJobs(baseDbPath, agentId, { limit: Infinity, logger }).filter((job) => job.sourceMessageId === sourceMessageId);

  /** Ids of the media of one source message in every view. */
  async function rowsOfMessage(agentId, sourceMessageId) {
    const found = new Set();
    for (const view of deleteViews(await getSpace(), baseDbPath)) {
      const rows = await view.withReadDb(agentId, async (db) => db.table.query().where(`sourceMessageId = ${sqlString(sourceMessageId)}`).select(["id"]).toArray(), []);
      for (const row of rows) found.add(row.id);
    }
    return [...found];
  }

  /**
   * The media that came with one source message: stored rows and jobs that still wait for the worker. Changes nothing.
   * @param {{agentId: string, sourceMessageId: string}} params
   * @returns {Promise<{ids: string[], queued: number}>} Throws when the media cannot be read.
   */
  async function mediaOfMessage({ agentId, sourceMessageId }) {
    const agent = safeAgentId(agentId);
    if (!isSourceMessageId(sourceMessageId)) return { ids: [], queued: 0 };
    // Queue first: the worker writes the row before it removes the job.
    const queued = jobsOfMessage(agent, sourceMessageId).length;
    return { ids: await rowsOfMessage(agent, sourceMessageId), queued };
  }

  /**
   * Take the media of a forgotten message out of the queue and keep intake from offering them again. Waits for the worker only when the message has a job:
   * the one that runs then either wrote its row, which the caller finds, or is dropped here.
   */
  async function dropJobsOfMessage(agentId, sourceMessageId) {
    markMediaMessageForgotten(baseDbPath, agentId, sourceMessageId);
    if (jobsOfMessage(agentId, sourceMessageId).length === 0) return 0;
    return paused(agentId, async () => {
      let dropped = 0;
      for (const job of jobsOfMessage(agentId, sourceMessageId)) {
        markMediaJobDeleted(baseDbPath, agentId, job.id);
        if (removeMediaJob(baseDbPath, agentId, job.id)) dropped += 1;
      }
      return dropped;
    });
  }

  /**
   * Delete every medium of one source message in every view (linked forgetting, spec v2 12.1 step 7), also one that still waits in the queue.
   * A source id that is not a message id deletes nothing.
   * The text is already forgotten and names the message no longer, so a delete that does not finish is kept for `retryIncomplete` (`retry: true`).
   * `dropped` counts the media taken out of the queue; `unchecked` says that the stored media could not be looked up, so there may be none.
   * `held`: another memory of the message lives, nothing is deleted; `media` are the ones that stay, null when they could not be looked up.
   * @param {{agentId: string, sourceMessageId: string} & Omit<Parameters<typeof deleteMedia>[0], "ids">} params
   * @returns {Promise<{ok: boolean, code?: string, retry?: true, unchecked?: true, held?: true, media?: {ids: string[], queued: number}|null, dropped: number, results: object[], snapshots: object[]|null, linkedText: object[]|null, backupPath: string|null}>}
   */
  async function deleteBySourceMessage({ sourceMessageId, ...rest }) {
    const agentId = safeAgentId(rest.agentId);
    if (!isSourceMessageId(sourceMessageId)) return { ok: true, dropped: 0, results: [], snapshots: null, linkedText: null, backupPath: null };
    let outcome;
    let failure = null;
    let dropped = 0;
    let ids = null;
    try {
      // Before the queue is touched: a check that fails must leave everything to the retry, which checks again.
      if (await textMemories?.holdsMedia(agentId, sourceMessageId)) {
        const media = await mediaOfMessage({ agentId, sourceMessageId }).catch((error) => { safeWarn(logger, "media.delete.linked-kept", error, { agentId }); return null; });
        outcome = { ok: true, held: true, media, dropped, results: [], snapshots: null, linkedText: null, backupPath: null };
      } else {
        dropped = await dropJobsOfMessage(agentId, sourceMessageId);
        ids = await rowsOfMessage(agentId, sourceMessageId);
        outcome = { ...await deleteMedia({ ...rest, agentId, ids, source: rest.source ?? "forget-linked" }), dropped };
      }
    } catch (error) {
      failure = error;
      safeWarn(logger, "media.delete.linked", error, { agentId });
      outcome = { ok: false, code: "storage", ...(ids ? {} : { unchecked: true }), dropped, results: [], snapshots: null, linkedText: null, backupPath: null };
    }
    try {
      if (outcome.ok) {
        const path = join(rest.archiveDir, agentId, MEDIA_ARCHIVE_SUBDIR, `pending-linked-${sourceMessageId}.json`);
        // The rows an earlier attempt deleted without a line in the log are gone, only the record still names them.
        const missing = existsSync(path) ? linkedRecord(path, agentId).unlogged.filter((memoryId) => !audit(rest.workspaceDir, {
          event: "media.deleted", source: "media.delete.retry", agentId, memoryId, sourceMessageId, actor: rest.actor, result: "deleted",
        })) : [];
        if (missing.length === 0) {
          rmSync(path, { force: true });
          return outcome;
        }
        writeFileAtomic(path, JSON.stringify({ ...linkedRecord(path, agentId), unlogged: missing }));
        return { ...outcome, ok: false, code: "storage", retry: true };
      }
      recordLinked({ agentId, archiveDir: rest.archiveDir, actor: rest.actor, unlogged: outcome.unlogged, sourceMessageId });
    } catch (error) {
      safeWarn(logger, "media.delete.linked-record", error, { agentId });
      if (failure) throw failure;
      return outcome;
    }
    return { ...outcome, retry: true };
  }

  /** The record of a linked delete that did not finish. `unlogged` are the media that are deleted but miss their line in the log. */
  function linkedRecord(path, agentId) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8"));
      return { ...record, actor: String(record.actor || ""), unlogged: (Array.isArray(record.unlogged) ? record.unlogged : []).filter((id) => typeof id === "string") };
    } catch (error) {
      safeWarn(logger, "media.delete.linked-read", error, { agentId });
      return { actor: "", unlogged: [] };
    }
  }

  /** Keep a linked delete for `retryIncomplete`, by the source message or, while that is unknown, by the memory. Throws when it cannot be written. */
  function recordLinked({ agentId, archiveDir, actor, unlogged = [], ...key }) {
    const path = join(mediaArchiveDir(archiveDir, agentId), `pending-linked-${key.sourceMessageId ?? key.memoryId}.json`);
    const known = existsSync(path) ? linkedRecord(path, agentId) : null;
    // An existing file keeps its age unless it learns something new, so what never completes ends with the archive period.
    if (known && unlogged.every((id) => known.unlogged.includes(id))) return;
    const open = [...new Set([...known?.unlogged ?? [], ...unlogged])];
    writeFileAtomic(path, JSON.stringify({ schema: "plur1bus.media-linked/1", agentId, ...key, actor: known?.actor || actor || "", ...(open.length > 0 ? { unlogged: open } : {}) }));
  }

  /**
   * Leave the media of a forgotten memory to `retryIncomplete`, because the messages it came from could not be read.
   * @param {{agentId: string, memoryId: string, archiveDir: string, actor?: string}} params
   * @returns {{ok: false, unchecked: true, retry: true, results: object[]}} Throws when the record cannot be written.
   */
  function deferLinked({ agentId, memoryId, archiveDir, actor }) {
    recordLinked({ agentId: safeAgentId(agentId), archiveDir, actor, memoryId: safeUuid(memoryId) });
    return { ok: false, unchecked: true, retry: true, results: [] };
  }

  /**
   * Delete rows past `expiresAt` and, with a retention period, rows older than it (spec v2 12.2). The period is
   * `olderThanDays` or `mediaSpace.storage.retentionDays`; without either only `expiresAt` counts. Only the active view takes part:
   * rows left behind in a retained generation are deleted by an admin command only (B-11, decision B1-13-4). A selected id is then
   * deleted in every view that holds it.
   * @param {{agentId: string, archiveDir: string, workspaceDir: string, olderThanDays?: number|null}} params
   * @returns {Promise<{ok: boolean, selected: number, results: object[]}>}
   */
  async function purgeExpired({ agentId, archiveDir, workspaceDir, olderThanDays = null }) {
    const agent = safeAgentId(agentId);
    const space = await getSpace();
    const days = olderThanDays ?? space.config?.storage?.retentionDays ?? null;
    if (days !== null && !(Number.isFinite(days) && days > 0)) throw new RangeError("olderThanDays must be a positive number");
    const current = now();
    const clauses = [`(expiresAt > 0 AND expiresAt < ${Math.floor(current)})`];
    if (days !== null) clauses.push(`createdAt < ${Math.floor(current - days * DAY_MS)}`);
    // The active view as the register says now, not the pinned root: after a switch and before the restart the pinned root is the kept generation.
    const activeView = deleteViews(space, baseDbPath).find((view) => view.role === "active") ?? space.store;
    const rows = await activeView.withReadDb(agent, async (db) => db.table.query().where(clauses.join(" OR ")).select(["id"]).toArray(), []);
    if (rows.length === 0) return { ok: true, selected: 0, results: [] };
    const outcome = await deleteMedia({ agentId: agent, ids: rows.map((row) => row.id), archiveDir, workspaceDir, source: "retention", reason: days === null ? "expired" : `older than ${days} days` });
    return { ok: outcome.ok, selected: rows.length, results: outcome.results };
  }

  /**
   * Delete media archive entries older than `mediaSpace.storage.archiveRetentionDays` (entry and blob copy), with an audit entry.
   * Does nothing while the media space has no archive retention (disabled space).
   * @param {{agentId: string, archiveDir: string, workspaceDir: string, retentionDays?: number|null}} params
   * @returns {Promise<{ok: boolean, pruned: string[], failed: string[], retentionDays: number|null}>}
   */
  async function pruneArchive({ agentId, archiveDir, workspaceDir, retentionDays = undefined }) {
    const agent = safeAgentId(agentId);
    const space = await getSpace();
    const days = retentionDays === undefined ? space.config?.effective?.archiveRetentionDays ?? null : retentionDays;
    if (days === null) return { ok: true, pruned: [], failed: [], retentionDays: null };
    if (!(Number.isFinite(days) && days > 0)) throw new RangeError("archive retention must be a positive number of days");
    const dir = mediaArchiveDir(archiveDir, agent);
    const cutoff = now() - days * DAY_MS;
    const pruned = [];
    const failed = [];
    const referencedBlobs = new Set();
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".json") || /^pending-verify-/.test(name)) continue;
      const path = join(dir, name);
      let record = null;
      try {
        record = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        safeDebug(logger, "media.archive.read", error);
      }
      if (record?.schema !== MEDIA_ARCHIVE_SCHEMA) continue;
      if (record.blob?.file) referencedBlobs.add(String(record.blob.file));
      const at = Number.isFinite(record.archivedAtMs) ? record.archivedAtMs : statSync(path).mtimeMs;
      if (at >= cutoff) continue;
      try {
        if (record.blob?.file && /^[A-Za-z0-9._-]+$/.test(record.blob.file)) {
          const blobPath = resolveInside(dir, record.blob.file);
          if (existsSync(blobPath)) unlinkSync(blobPath);
        }
        unlinkSync(path);
        referencedBlobs.delete(String(record.blob?.file ?? ""));
        pruned.push(String(record.row?.id ?? name));
      } catch (error) {
        safeWarn(logger, "media.archive.prune", error, { agentId: agent });
        failed.push(String(record.row?.id ?? name));
      }
    }
    // Leftovers that no archive entry covers age out with the same period: the plaintext of a delete that was not verified
    // (`pending-verify-*`, `rewrite-backup-*`), linked deletes that never finished (`pending-linked-*`), blob copies whose entry was never written or cannot be read, and temporary files of a crash.
    for (const name of readdirSync(dir)) {
      const leftover = /^(pending-(?:verify|linked)-.+\.json|rewrite-backup-.+\.jsonl)$|\.tmp-\d+$/.test(name) || (/\.blob\.[a-z0-9]{2,5}$/.test(name) && !referencedBlobs.has(name));
      if (!leftover) continue;
      const path = join(dir, name);
      try {
        if (statSync(path).mtimeMs >= cutoff) continue;
        unlinkSync(path);
        pruned.push(name);
      } catch (error) {
        safeWarn(logger, "media.archive.prune", error, { agentId: agent });
        failed.push(name);
      }
    }
    if (pruned.length > 0 || failed.length > 0) {
      const ok = audit(workspaceDir, { event: "media.archive.pruned", source: "retention", agentId: agent, retentionDays: days, pruned, failed });
      if (!ok) failed.push("audit");
    }
    return { ok: failed.length === 0, pruned, failed, retentionDays: days };
  }

  /**
   * Remove blob files no row of any view points to (left by a write that failed after the blob was stored). The referenced set is the union of the
   * active, retained and open target views and unmanaged legacy tables, so blobs of rows left behind in a kept generation survive. A view that cannot
   * be read removes nothing. Files younger than the grace period stay, because a write puts the blob before its row.
   * @param {{agentId: string, workspaceDir: string, graceMs?: number}} params
   * @returns {Promise<{ok: boolean, removed: string[], failed: string[]}>}
   */
  function collectOrphanBlobs({ agentId, workspaceDir, graceMs = ORPHAN_GRACE_MS }) {
    const agent = safeAgentId(agentId);
    return serial(agent, async () => {
      const space = await getSpace();
      const blobs = space.blobsFor(agent);
      let root;
      try {
        root = join(blobs.agentRoot, "blobs");
      } catch (error) {
        if (error?.code === "ENOENT") return { ok: true, removed: [], failed: [] };
        throw error;
      }
      if (!existsSync(root)) return { ok: true, removed: [], failed: [] };
      let referenced;
      try {
        referenced = await referencedBlobPaths(deleteViews(space, baseDbPath), agent);
      } catch (error) {
        safeWarn(logger, "media.orphan.views", error, { agentId: agent });
        return { ok: false, removed: [], failed: ["views"] };
      }
      const removed = [];
      const failed = [];
      for (const file of listFiles([root])) {
        const parts = file.slice(root.length + 1).split(/[\\/]/);
        if (parts.length !== 2 || !BLOB_FILE_RE.test(parts[1])) continue;
        const rel = `blobs/${parts[0]}/${parts[1]}`;
        if (referenced.has(rel) || now() - lstatSync(file).mtimeMs < graceMs) continue;
        try {
          blobs.remove(rel);
          pruneEmptyShard(blobs.agentRoot, rel);
          removed.push(rel);
        } catch (error) {
          safeWarn(logger, "media.orphan.remove", error, { agentId: agent });
          failed.push(rel);
        }
      }
      if (removed.length > 0 || failed.length > 0) audit(workspaceDir, { event: "media.orphans.removed", source: "retention", agentId: agent, removed, failed });
      return { ok: failed.length === 0, removed, failed };
    });
  }

  /**
   * Scrub rows out of one view that is not live (a migration target before the switch, design 4.5): rewrite its table without `ids`, which also drops
   * rows that were only deleted logically, then scan the data files for the ids and the texts and vectors of the removed rows. Serialised against
   * hard deletes of the agent and under the optimizer lock. Nothing is archived or tombstoned: a target is derived from the live room.
   * @param {{view: object, agentId: string, ids: string[], scratchDir: string}} params `scratchDir` takes the backup of the kept rows while the rewrite runs.
   * @returns {Promise<{ok: boolean, code?: string, removed: number, residue: string[]}>}
   */
  function scrubView({ view, agentId, ids, scratchDir }) {
    const agent = safeAgentId(agentId);
    const wanted = [...new Set((Array.isArray(ids) ? ids : []).map((id) => safeUuid(id)))];
    return serial(agent, async () => {
      if (wanted.length === 0 || !view.hasStore(agent)) return { ok: true, removed: 0, residue: [] };
      const lock = await takeLock(agent);
      if (!lock) return { ok: false, code: "busy", removed: 0, residue: [] };
      try {
        ensurePrivateDir(scratchDir);
        const backupPath = join(scratchDir, `scrub-${agent}-${now()}.jsonl`);
        const rewritten = await rewriteWithout({ view, agentId: agent, ids: wanted, backupPath });
        await reopenReaders(view, agent);
        // Rows that were already gone logically have no row to take needles from: their ids are the needle.
        const needles = [...rewritten.needles, ...wanted.map((id) => ({ key: `id:${id}`, bytes: Buffer.from(id, "utf8") }))];
        const verification = await cleanupAndVerify({ view, agentId: agent, needles });
        const residue = [...new Set(verification.found.map((key) => key.slice(key.indexOf(":") + 1)).filter(Boolean))];
        if (residue.length === 0) rmSync(backupPath, { force: true });
        return residue.length === 0 ? { ok: true, removed: rewritten.removed.length, residue: [] } : { ok: false, code: "residue", removed: rewritten.removed.length, residue };
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Write the archive entries of rows that are about to leave a view for good without deleting the medium (the discard of a rolled-back generation):
   * metadata, derived text and a copy of the blob; no tombstone, the blob stays where it is. Audit entry per row.
   * @param {{agentId: string, view: object, ids: string[], archiveDir: string, workspaceDir: string, source?: string, actor?: string, reason?: string}} params
   * @returns {Promise<{ok: boolean, archived: number, failed: string[]}>}
   */
  function archiveRows({ agentId, view, ids, archiveDir, workspaceDir, source = "media.reembed.discard", actor = "", reason = "" }) {
    const agent = safeAgentId(agentId);
    return serial(agent, async () => {
      const space = await getSpace();
      const dir = mediaArchiveDir(archiveDir, agent);
      let archived = 0;
      const failed = [];
      for (const id of [...new Set(ids.map((value) => safeUuid(value)))]) {
        const row = await view.getRow(agent, id);
        if (!row) continue;
        try {
          const archivePath = await archiveRow({ space, agentId: agent, row, dir, source, actor, reason });
          archived += 1;
          if (!audit(workspaceDir, { event: "media.archived", source, agentId: agent, memoryId: id, modality: row.modality, actor, reason, archivePath, generation: view.generation })) failed.push(id);
        } catch (error) {
          safeWarn(logger, "media.archive-rows", error, { agentId: agent });
          failed.push(id);
        }
      }
      return { ok: failed.length === 0, archived, failed };
    });
  }

  /**
   * Remove the legacy tables of an agent (`memories.lance`, `_embedding_identity.lance` below `_media/<agent>`) once the generation that used them is
   * discarded. Never touches `blobs/` or any other file. Refused while the legacy room is active, still retained (not `discarding`) or still pinned by this process (`restart_required`).
   * The audit entry is written first; a failed audit refuses the removal.
   * @param {{agentId: string, workspaceDir: string, reason?: string, actor?: string}} params
   * @returns {Promise<{ok: boolean, code?: string, removed: string[]}>} `removed` lists the table names.
   */
  function removeLegacyTables({ agentId, workspaceDir, reason = "", actor = "" }) {
    const agent = safeAgentId(agentId);
    return serial(agent, async () => {
      const space = await getSpace();
      const inUse = (space.store.views?.() ?? []).some((view) => view.generation === "generation-active");
      if (inUse) return { ok: false, code: "legacy_in_use", removed: [] };
      const legacy = space.store.views({ includeLegacy: true }).find((view) => view.role === "legacy");
      if (!legacy) return { ok: false, code: "legacy_in_use", removed: [] };
      // Until the restart after a switch the store still reads the legacy tables (Variant A): they cannot go while this process uses them.
      if (space.store.tablesRoot(agent) === legacy.tablesRoot()) return { ok: false, code: "restart_required", removed: [] };
      const agentDir = resolveInside(legacy.tablesRoot(), agent);
      const present = LEGACY_TABLE_NAMES.filter((name) => existsSync(resolveInside(agentDir, name)));
      if (present.length === 0) return { ok: true, removed: [] };
      const lock = await takeLock(agent);
      if (!lock) return { ok: false, code: "busy", removed: [] };
      try {
        if (!audit(workspaceDir, { event: "media.legacy.removed", source: "discard", agentId: agent, actor, reason, tables: present })) return { ok: false, code: "storage", removed: [] };
        return await paused(agent, async () => {
          await legacy.close();
          const removed = [];
          let failed = false;
          for (const name of present) {
            try {
              rmSync(resolveInside(agentDir, name), { recursive: true, force: true });
              removed.push(name);
            } catch (error) {
              failed = true;
              safeWarn(logger, "media.legacy.remove", error, { agentId: agent });
            }
          }
          return failed ? { ok: false, code: "delete_incomplete", removed } : { ok: true, removed };
        });
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Remove the named blob files that no row of any remaining view points to (after the discard of a rolled-back generation: the archive holds a copy of every
   * row that only that generation had). Same reference rule as the hard delete: the union of the active, retained and open target views and unmanaged legacy
   * tables is read fresh; a view that cannot be read keeps every blob. Under the optimizer lock with the worker paused; one audit entry per call.
   * @param {{agentId: string, blobPaths: string[], workspaceDir: string, source?: string, actor?: string, reason?: string}} params
   * @returns {Promise<{ok: boolean, removed: string[], kept: number, failed: string[]}>}
   */
  function removeUnreferencedBlobs({ agentId, blobPaths, workspaceDir, source = "media.reembed.discard-rolledback", actor = "", reason = "" }) {
    const agent = safeAgentId(agentId);
    const wanted = [...new Set((Array.isArray(blobPaths) ? blobPaths : []).filter((path) => typeof path === "string" && path))];
    return serial(agent, async () => {
      if (wanted.length === 0) return { ok: true, removed: [], kept: 0, failed: [] };
      const lock = await takeLock(agent);
      if (!lock) return { ok: false, removed: [], kept: wanted.length, failed: wanted };
      try {
        const space = await getSpace();
        return await paused(agent, async () => {
          let keepPaths;
          try {
            keepPaths = await referencedBlobPaths(deleteViews(space, baseDbPath), agent);
          } catch (error) {
            safeWarn(logger, "media.blobs.keep-paths", error, { agentId: agent });
            return { ok: false, removed: [], kept: wanted.length, failed: wanted };
          }
          const removed = [];
          const failed = [];
          let kept = 0;
          for (const blobPath of wanted) {
            const outcome = removeBlob({ space, agentId: agent, blobPath, keepPaths });
            if (outcome === "removed") removed.push(blobPath);
            else if (outcome === "failed") failed.push(blobPath);
            else kept += 1;
          }
          if (removed.length > 0 || failed.length > 0) audit(workspaceDir, { event: "media.blobs.removed", source, agentId: agent, actor, reason, removed, failed });
          return { ok: failed.length === 0, removed, kept, failed };
        });
      } finally {
        lock.release();
      }
    });
  }

  /**
   * The cleanup step of the retention job: expired rows, then the archive, then orphan blobs. Every part audits itself.
   * @param {{agentId: string, archiveDir: string, workspaceDir: string}} params
   * @returns {Promise<{ok: boolean, retry: object, purge: object, archive: object, orphans: object}>}
   */
  async function runCleanup({ agentId, archiveDir, workspaceDir }) {
    // A delete that left residue is verified again first; what cannot be completed ages out with the archive period (pruneArchive).
    const retry = await retryIncomplete({ agentId, archiveDir, workspaceDir });
    const purge = await purgeExpired({ agentId, archiveDir, workspaceDir });
    const archive = await pruneArchive({ agentId, archiveDir, workspaceDir });
    const orphans = await collectOrphanBlobs({ agentId, workspaceDir });
    return { ok: purge.ok && archive.ok && orphans.ok && (retry.ok || retry.busy === true), retry, purge, archive, orphans };
  }

  // A hard delete rewrites the table and prunes the files of its previous version.
  // Keep the version alive from checkout through the last batch of a source query.
  function withSourceRead(agentId, read) {
    return serial(safeAgentId(agentId), read);
  }

  return Object.freeze({ withSourceRead, deleteMedia, deleteBySourceMessage, deferLinked, mediaOfMessage, purgeExpired, pruneArchive, collectOrphanBlobs, runCleanup, retryIncomplete, reapplyDeleted, removeLegacyTables, scrubView, archiveRows, removeUnreferencedBlobs });
}
