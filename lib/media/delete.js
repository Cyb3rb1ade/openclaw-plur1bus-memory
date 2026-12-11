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
 * Snapshots are never changed; `findSnapshotsHoldingMedia` lists the ones that still hold the medium.
 *
 * Retention: `purgeExpired` sends rows past `expiresAt` (and, with a retention period, rows older than it) through the same path;
 * `pruneArchive` deletes archive entries older than `mediaSpace.storage.archiveRetentionDays`, with an audit entry.
 *
 * Loaded only behind `mediaSpace.enabled` (dynamic `import()`); it starts no timer and no process.
 */

import {
  closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync,
  renameSync, rmdirSync, statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { securePath } from "../platform.js";
import { checkAccess, logAclViolation } from "../acl-middleware.js";
import { tryAcquireOptimizeLock } from "../optimize-file-lock.js";
import { appendDestructiveOpLog, resolveInside, safeAgentId, sqlString, safeUuid } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { markMediaRowDeleted } from "./queue.js";
import { findSnapshotsHoldingMedia } from "../snapshot/store-snapshot.js";
import { isSourceMessageId } from "../source-message-id.js";

/** Result states of one row (`results[].state`). */
export const MEDIA_DELETE_STATES = Object.freeze(["deleted", "not_found", "delete_incomplete", "error"]);
/** Name of the media archive directory below `<archiveDir>/<agentId>/`. */
export const MEDIA_ARCHIVE_SUBDIR = "media";
/** Schema tag of an archive entry. */
export const MEDIA_ARCHIVE_SCHEMA = "plur1bus.media-archive/1";

const TABLE_NAME = "memories";
const DAY_MS = 86_400_000;
const POSIX_MODES = process.platform !== "win32";
const MIN_TEXT_NEEDLE = 8;
const SCAN_CHUNK = 4 * 1024 * 1024;
const BLOB_FILE_RE = /^([0-9a-f]{64})\.[a-z0-9]{2,5}$/;
const ORPHAN_GRACE_MS = DAY_MS;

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
  writeFileSync(tmp, data, { mode: 0o600 });
  if (POSIX_MODES) securePath(tmp, { mode: 0o600 });
  const fd = openSync(tmp, constants.O_RDONLY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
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
 * image sent twice has the same vector and description) is left out: it stays in the data files legitimately and proves nothing.
 * @param {object[]} removed Deleted rows (`id`, `text`, `summary`, optional `vector`).
 * @param {{texts: Set<string>, vectors: Set<string>}} kept Texts and hex-encoded vector bytes of the remaining rows.
 * @returns {Array<{key: string, bytes: Buffer}>}
 */
function needlesFor(removed, kept) {
  const needles = [];
  for (const row of removed) {
    needles.push({ key: `id:${row.id}`, bytes: Buffer.from(String(row.id), "utf8") });
    for (const field of ["text", "summary"]) {
      const value = typeof row[field] === "string" ? row[field] : "";
      if (value.length >= MIN_TEXT_NEEDLE && !kept.texts.has(value)) needles.push({ key: `text:${row.id}`, bytes: Buffer.from(value, "utf8") });
    }
    if (row.vector) {
      const bytes = vectorBytes(row.vector);
      if (!kept.vectors.has(bytes.toString("hex"))) needles.push({ key: `vector:${row.id}`, bytes });
    }
  }
  return needles;
}

/**
 * Create the lifecycle manager (delete, retention, archive pruning) of a media space.
 * @param {object} options
 * @param {() => Promise<object>} options.getSpace Returns the media space (`lib/media/space.js`).
 * @param {string} options.baseDbPath Base database path (the optimizer lock lives below it).
 * @param {object|null} [options.logger] Optional logger.
 * @param {() => number} [options.now] Clock in ms.
 * @param {number} [options.lockWaitMs] How long to wait for the optimizer lock before answering `busy` (default 5000).
 * @param {(agentId: string, fn: () => Promise<unknown>) => Promise<unknown>} [options.withWorkerPaused] Runs `fn` while the media worker of the
 *   agent is paused (default: just runs it; the worker of B1-7 supplies the real one).
 * @param {(db: object, cutoff: Date) => Promise<unknown>} [options.optimize] Test seam, replaces `table.optimize({cleanupOlderThan})`.
 * @param {Function} [options.acquireLock] Test seam for the optimizer lock (default `tryAcquireOptimizeLock`).
 * @returns {{deleteMedia: Function, deleteBySourceMessage: Function, purgeExpired: Function, pruneArchive: Function, collectOrphanBlobs: Function, runCleanup: Function, retryIncomplete: Function}}
 */
export function createMediaLifecycle({
  getSpace, baseDbPath, logger = null, now = Date.now, lockWaitMs = 5000, withWorkerPaused = null,
  acquireLock = tryAcquireOptimizeLock, optimize = null,
}) {
  if (typeof getSpace !== "function") throw new TypeError("media lifecycle needs getSpace");
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("media lifecycle needs a base path");
  const chains = new Map();
  /** Needles (with vector bytes) of rows whose physical removal is not verified yet. Memory only, never written to disk. */
  const pendingNeedles = new Map();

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
   * Cleanup of old table versions and scan of the data files for the needles of the given rows.
   * @param {{space: object, agentId: string, rowIds: string[], needles: Array<{key: string, bytes: Buffer}>}} input
   */
  async function cleanupAndVerify({ space, agentId, needles }) {
    const tableDir = resolveInside(space.store.tablesRoot(agentId), agentId, `${TABLE_NAME}.lance`);
    const cutoff = new Date(now() + 1000);
    await space.store.withWriteDb(agentId, async (db) => {
      if (optimize) await optimize(db, cutoff);
      else await db.table.optimize({ cleanupOlderThan: cutoff });
    });
    const files = listFiles([join(tableDir, "data"), join(tableDir, "_indices")]);
    const found = scanFilesForNeedles(files, needles);
    return { scannedFiles: files.length, found: [...found].sort(), vectorChecked: needles.some((n) => n.key.startsWith("vector:")) };
  }

  /** Remove a blob unless a remaining row uses the same content-addressed file. */
  function removeBlob({ space, agentId, row, keepPaths }) {
    if (!row.blobPath) return "none";
    if (keepPaths.has(row.blobPath)) return "kept_shared";
    try {
      const removedFile = space.blobsFor(agentId).remove(row.blobPath);
      pruneEmptyShard(space.blobsFor(agentId).agentRoot, row.blobPath);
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

  /** Rewrite the table without `ids`; returns the removed raw rows (with vectors) and the blob paths that remain referenced. */
  async function rewriteWithout({ space, agentId, ids, backupPath }) {
    return space.store.withWriteDb(agentId, async (db) => {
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
        keepPaths: new Set(kept.map((row) => row.blobPath).filter((p) => typeof p === "string" && p)),
        remaining: kept.length,
      };
    });
  }

  function audit(workspaceDir, entry) {
    return appendDestructiveOpLog(workspaceDir, { ...entry, timestamp: new Date(now()).toISOString() });
  }

  /**
   * Hard-delete media rows: archive first, then row, vector and blob, then verify the data files (spec v2 12.1).
   * @param {object} params
   * @param {string} params.agentId
   * @param {string[]} params.ids Row ids (each validated with `safeUuid`).
   * @param {string} params.archiveDir Archive root (`<archiveDir>/<agentId>/media`).
   * @param {string} params.workspaceDir Workspace of the audit log (`.adaptive-learning/destructive-ops.jsonl`).
   * @param {object|null} [params.ctx] Request context for the ACL; a row the context may not see is answered as `not_found`.
   * @param {string} [params.source] Origin of the call, written to the audit entry (`media.delete`, `forget`, `forget-linked`, `retention`).
   * @param {string} [params.actor]
   * @param {string} [params.reason]
   * @param {{stateDir: string, snapshotsDir?: string}|null} [params.snapshots] When given, the result lists the snapshots that still hold the media.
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
  }) {
    if (!Array.isArray(ids)) throw new TypeError("deleteMedia needs an id list");
    const wanted = [...new Set(ids.map((id) => safeUuid(id)))];
    const space = await getSpace();
    const results = new Map();
    const eligible = [];
    for (const id of wanted) {
      const row = await space.store.getRow(agentId, id);
      if (!row) {
        results.set(id, { id, state: "not_found" });
        continue;
      }
      if (ctx) {
        const acl = checkAccess(ctx, row);
        if (!acl.allowed) {
          logAclViolation(ctx, row, acl.reason, workspaceDir ? join(workspaceDir, ".adaptive-learning", "acl-audit.jsonl") : undefined);
          results.set(id, { id, state: "not_found" }); // same answer as for a missing row: no existence oracle
          continue;
        }
      }
      eligible.push(row);
    }
    const finish = async (extra = {}) => {
      const list = wanted.map((id) => results.get(id));
      const done = list.filter((r) => r.state === "deleted" || r.state === "delete_incomplete");
      const holdingPaths = eligible.filter((r) => results.get(r.id)?.state !== "not_found").map((r) => r.blobPath).filter(Boolean);
      let snapshotList = null;
      if (snapshots && done.length > 0) {
        try {
          snapshotList = await findSnapshotsHoldingMedia({ stateDir: snapshots.stateDir, snapshotsDir: snapshots.snapshotsDir, agentId, blobPaths: holdingPaths });
        } catch (error) {
          safeWarn(logger, "media.delete.snapshots", error, { agentId });
          snapshotList = [];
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
      };
    };
    if (eligible.length === 0) return finish();

    const lock = await takeLock(agentId);
    if (!lock) {
      for (const row of eligible) results.set(row.id, { id: row.id, state: "delete_incomplete", reason: "busy", changed: false, sourceMessageId: row.sourceMessageId });
      return finish();
    }
    let backupPath = null;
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
      const ids = archived.map((a) => a.row.id);
      backupPath = join(dir, `rewrite-backup-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.jsonl`);
      let rewritten;
      try {
        rewritten = await paused(agentId, () => rewriteWithout({ space, agentId, ids, backupPath }));
      } catch (error) {
        safeWarn(logger, "media.delete.rewrite", error, { agentId });
        for (const { row, archivePath } of archived) results.set(row.id, { id: row.id, state: "error", reason: "rewrite_failed", archivePath, changed: false });
        return finish({ backupPath });
      }
      const removedById = new Map(rewritten.removed.map((row) => [row.id, row]));
      for (const row of rewritten.removed) pendingNeedles.set(row.id, rewritten.needles.filter((n) => n.key.endsWith(`:${row.id}`)));
      // The row is gone: leave a tombstone the seen-marker pruning never removes, so the worker does not take the medium again.
      for (const row of rewritten.removed) {
        try {
          markMediaRowDeleted(baseDbPath, agentId, row.id);
        } catch (error) {
          safeWarn(logger, "media.delete.tombstone", error, { agentId });
        }
      }
      await space.store.reopenReaders?.();
      const blobOutcome = new Map();
      for (const { row } of archived) {
        if (removedById.has(row.id)) blobOutcome.set(row.id, removeBlob({ space, agentId, row, keepPaths: rewritten.keepPaths }));
      }
      let verification;
      let verifyError = null;
      try {
        verification = await cleanupAndVerify({ space, agentId, needles: rewritten.needles });
      } catch (error) {
        verifyError = error;
        safeWarn(logger, "media.delete.cleanup", error, { agentId });
      }
      const clean = !verifyError && verification.found.length === 0;
      const blobFailed = new Set([...blobOutcome].filter(([, v]) => v === "failed").map(([k]) => k));
      let auditFailed = false;
      for (const { row, archivePath } of archived) {
        if (!removedById.has(row.id)) {
          results.set(row.id, { id: row.id, state: "not_found" });
          continue;
        }
        const complete = clean && !blobFailed.has(row.id);
        const rowFound = verification?.found.filter((key) => key.endsWith(`:${row.id}`)) ?? [];
        results.set(row.id, {
          id: row.id,
          state: complete ? "deleted" : "delete_incomplete",
          archivePath,
          blob: blobOutcome.get(row.id) ?? "none",
          sourceMessageId: row.sourceMessageId,
          ...(complete ? {} : { reason: verifyError ? "cleanup_failed" : rowFound.length > 0 ? "residue" : "blob_remove_failed", ...(rowFound.length > 0 ? { residue: rowFound.map((key) => key.split(":")[0]) } : {}) }),
          ...(verification ? { vectorChecked: verification.vectorChecked } : {}),
        });
        if (complete) pendingNeedles.delete(row.id);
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
          blob: blobOutcome.get(row.id) ?? "none",
          result: complete ? "deleted" : "delete_incomplete",
        });
        if (!ok) auditFailed = true;
      }
      if (!clean) persistPending({ dir, agentId, rows: [...removedById.values()] });
      else if (backupPath) removeBackup(backupPath);
      return finish({ backupPath: clean ? null : backupPath, auditFailed });
    } finally {
      lock.release();
    }
  }

  function removeBackup(path) {
    try {
      unlinkSync(path);
    } catch (error) {
      if (error?.code !== "ENOENT") safeWarn(logger, "media.delete.backup-remove", error);
    }
  }

  /** Persist what a later verification needs: ids and derived texts, never vectors. */
  function persistPending({ dir, agentId, rows }) {
    const path = join(dir, `pending-verify-${new Date(now()).toISOString().replace(/[:.]/g, "-")}.json`);
    writeFileAtomic(path, JSON.stringify({ schema: "plur1bus.media-pending/1", agentId, rows: rows.map((r) => ({ id: r.id, text: r.text || "", summary: r.summary || "" })) }, null, 2));
  }

  /**
   * Run the cleanup and verification again for rows whose physical removal was not complete (`delete_incomplete` after the rewrite).
   * Vector bytes are checked only for rows of this process; after a restart only the id and the derived text are.
   * @param {{agentId: string, archiveDir: string, workspaceDir: string}} params
   * @returns {Promise<{ok: boolean, checked: number, completed: string[], stillIncomplete: string[]}>}
   */
  function retryIncomplete({ agentId, archiveDir, workspaceDir }) {
    const agent = safeAgentId(agentId);
    return serial(agent, async () => {
      const space = await getSpace();
      const dir = mediaArchiveDir(archiveDir, agent);
      const pendingFiles = readdirSync(dir).filter((name) => /^pending-verify-.+\.json$/.test(name)).sort();
      const completed = [];
      const stillIncomplete = [];
      if (pendingFiles.length === 0) return { ok: true, checked: 0, completed, stillIncomplete };
      const lock = await takeLock(agent);
      if (!lock) return { ok: false, checked: 0, completed, stillIncomplete: [], busy: true };
      try {
        for (const name of pendingFiles) {
          const path = join(dir, name);
          const record = JSON.parse(readFileSync(path, "utf8"));
          const rows = (Array.isArray(record.rows) ? record.rows : []).filter((r) => typeof r?.id === "string");
          const keptTexts = await space.store.withReadDb(agent, async (db) => new Set((await db.table.query().select(["text", "summary"]).toArray()).flatMap((r) => [r.text, r.summary]).filter((v) => typeof v === "string")), new Set());
          const needles = rows.flatMap((row) => pendingNeedles.get(row.id) ?? needlesFor([row], { texts: keptTexts, vectors: new Set() }));
          const verification = await cleanupAndVerify({ space, agentId: agent, needles });
          if (verification.found.length === 0) {
            unlinkSync(path);
            for (const row of rows) {
              pendingNeedles.delete(row.id);
              completed.push(row.id);
              audit(workspaceDir, { event: "media.deleted", source: "media.delete.retry", agentId: agent, memoryId: row.id, result: "deleted", vectorChecked: verification.vectorChecked });
            }
            for (const leftover of readdirSync(dir).filter((n) => /^rewrite-backup-.+\.jsonl$/.test(n))) removeBackup(join(dir, leftover));
          } else {
            for (const row of rows) stillIncomplete.push(row.id);
          }
        }
      } finally {
        lock.release();
      }
      return { ok: stillIncomplete.length === 0, checked: completed.length + stillIncomplete.length, completed, stillIncomplete };
    });
  }

  /**
   * Delete every medium of one source message (linked forgetting, spec v2 12.1 step 7). A source id that is not a message id deletes nothing.
   * @param {{agentId: string, sourceMessageId: string} & Omit<Parameters<typeof deleteMedia>[0], "ids">} params
   * @returns {Promise<{ok: boolean, results: object[], snapshots: object[]|null, linkedText: object[]|null, backupPath: string|null}>}
   */
  async function deleteBySourceMessage({ sourceMessageId, ...rest }) {
    const agentId = safeAgentId(rest.agentId);
    if (!isSourceMessageId(sourceMessageId)) return { ok: true, results: [], snapshots: null, linkedText: null, backupPath: null };
    const space = await getSpace();
    const found = await space.store.withReadDb(agentId, async (db) => db.table.query().where(`sourceMessageId = ${sqlString(sourceMessageId)}`).select(["id"]).toArray(), []);
    return deleteMedia({ ...rest, agentId, ids: found.map((row) => row.id), source: rest.source ?? "forget-linked" });
  }

  /**
   * Delete rows past `expiresAt` and, with a retention period, rows older than it (spec v2 12.2). The period is
   * `olderThanDays` or `mediaSpace.storage.retentionDays`; without either only `expiresAt` counts.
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
    const rows = await space.store.withReadDb(agent, async (db) => db.table.query().where(clauses.join(" OR ")).select(["id"]).toArray(), []);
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
    // (`pending-verify-*`, `rewrite-backup-*`) and blob copies whose entry was never written or cannot be read.
    for (const name of readdirSync(dir)) {
      const leftover = /^(pending-verify-.+\.json|rewrite-backup-.+\.jsonl)$/.test(name) || (/\.blob\.[a-z0-9]{2,5}$/.test(name) && !referencedBlobs.has(name));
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
   * Remove blob files no row points to (left by a write that failed after the blob was stored). Files younger than the grace period stay,
   * because a write puts the blob before its row.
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
      const rows = await space.store.withReadDb(agent, async (db) => db.table.query().select(["blobPath"]).toArray(), []);
      const referenced = new Set(rows.map((row) => row.blobPath).filter(Boolean));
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

  return Object.freeze({ deleteMedia, deleteBySourceMessage, purgeExpired, pruneArchive, collectOrphanBlobs, runCleanup, retryIncomplete });
}
