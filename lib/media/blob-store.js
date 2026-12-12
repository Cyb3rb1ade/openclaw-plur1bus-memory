/**
 * lib/media/blob-store.js: file copies of media in the agent's media store (spec v2 4.1 and 4.4, decision B-4).
 *
 * Layout: `{baseDbPath}/_media/<agentId>/blobs/<sha256[0:2]>/<sha256>.<ext>`, directories 0o700, files 0o600. The name is the
 * sha256 of the stored bytes, computed here from the bytes and never taken from the caller. A file becomes visible only after it
 * was written completely (temporary file in the same directory, then `rename`). Every path component below `_media` is checked with
 * `lstat`: a symlink anywhere is refused. Nothing is created before the first `put` (the store is never created by a read), and a
 * write is refused while the maintenance gate is closed, before any byte reaches the disk.
 *
 * This module is loaded only behind `mediaSpace.enabled` (dynamic `import()`); it starts no timer and no process.
 */

import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, unlinkSync, utimesSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import { securePath } from "../platform.js";
import { resolveInside, safeAgentId } from "../sql-safety.js";
import { safeDebug, safeWarn } from "../safe-logging.js";

/** Directory of all media stores below the base path. Names starting with `_` skip the text inventory (spec 4.1). */
export const MEDIA_ROOT_DIRNAME = "_media";
/** File extensions the store accepts (lower case, without dot). Anything else is refused. */
export const BLOB_EXTENSIONS = Object.freeze(["jpg", "png", "webp", "ogg", "mp3", "wav", "flac"]);
/** States a stored medium can have (column `blobState`). */
export const BLOB_STATES = Object.freeze(["ok", "blob_missing", "too_large", "rejected"]);

const EXTENSION_ALIASES = Object.freeze({ jpeg: "jpg", jpe: "jpg", oga: "ogg", opus: "ogg" });
const BLOB_PATH_RE = /^blobs\/([0-9a-f]{2})\/([0-9a-f]{64})\.([a-z0-9]{2,5})$/;
const NOFOLLOW = typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0;
const POSIX_MODES = process.platform !== "win32";

/**
 * SHA-256 of a buffer as lower-case hex.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Normalise a file extension against the allowlist.
 * @param {unknown} ext With or without a leading dot, any case.
 * @returns {string|null} The canonical extension, or null when it is not allowed.
 */
export function normalizeBlobExtension(ext) {
  if (typeof ext !== "string") return null;
  const lower = ext.replace(/^\./, "").toLowerCase();
  const canonical = EXTENSION_ALIASES[lower] ?? lower;
  return BLOB_EXTENSIONS.includes(canonical) ? canonical : null;
}

function blobError(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Refuse a component that is a symlink or not a directory/file as expected. Missing components return false. */
function assertPlainEntry(path, { directory }) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
  if (stat.isSymbolicLink()) throw blobError("media_blob_symlink", "media store refuses a symlink in its path");
  if (directory ? !stat.isDirectory() : !stat.isFile()) throw blobError("media_blob_path", "media store path component has an unexpected type");
  return true;
}

function ensurePlainDirectory(path) {
  if (assertPlainEntry(path, { directory: true })) return;
  mkdirSync(path, { mode: 0o700 });
  if (POSIX_MODES) securePath(path, { mode: 0o700 });
}

/**
 * Create the blob store of one agent. Nothing is read or created until a method is called.
 * @param {object} options
 * @param {string} options.baseDbPath Base database path (`_media` lies directly below it). Must exist when the first blob is written.
 * @param {string} options.agentId Agent id (validated with `safeAgentId`).
 * @param {{maxBlobBytes: number|null, maxStoreBytes: number|null}} options.limits Operating limits; `null` refuses writes.
 * @param {((operation: string) => void)|null} [options.writeGate] Throws while writes must not happen (maintenance gate).
 * @param {object|null} [options.logger] Optional logger.
 * @returns {{agentRoot: string, put: Function, read: Function, remove: Function, usageBytes: Function}} The store.
 */
export function createBlobStore({ baseDbPath, agentId, limits, writeGate = null, logger = null }) {
  if (typeof baseDbPath !== "string" || !baseDbPath) throw new TypeError("blob store needs a base path");
  const id = safeAgentId(agentId);
  if (writeGate !== null && typeof writeGate !== "function") throw new TypeError("blob store writeGate must be a function");
  let usage = null;

  /** Paths are computed from the real base path at call time, so a base that appears later is handled. */
  function locate() {
    const realBase = realpathSync(baseDbPath);
    const mediaRoot = resolve(realBase, MEDIA_ROOT_DIRNAME);
    return { realBase, mediaRoot, agentRoot: resolve(mediaRoot, id) };
  }

  function ensureAgentRoot() {
    const { mediaRoot, agentRoot } = locate();
    ensurePlainDirectory(mediaRoot);
    ensurePlainDirectory(agentRoot);
    return agentRoot;
  }

  /** Validate a stored relative path and return its absolute path; throws for anything that is not a blob path of this store. */
  function resolveBlobPath(blobPath) {
    const match = typeof blobPath === "string" ? BLOB_PATH_RE.exec(blobPath) : null;
    if (!match || match[1] !== match[2].slice(0, 2) || !normalizeBlobExtension(match[3]) || normalizeBlobExtension(match[3]) !== match[3]) {
      throw blobError("media_blob_path", "not a media blob path");
    }
    const { mediaRoot, agentRoot } = locate();
    if (!assertPlainEntry(mediaRoot, { directory: true }) || !assertPlainEntry(agentRoot, { directory: true })) return null;
    if (!assertPlainEntry(join(agentRoot, "blobs"), { directory: true })) return null;
    if (!assertPlainEntry(join(agentRoot, "blobs", match[1]), { directory: true })) return null;
    assertPlainEntry(join(agentRoot, blobPath), { directory: false }); // a link is named as such before resolveInside reports a traversal
    return { absolute: resolveInside(agentRoot, blobPath), sha256: match[2] };
  }

  function scanUsage() {
    let total = 0;
    let agentRoot;
    try {
      ({ agentRoot } = locate());
    } catch (error) {
      if (error?.code === "ENOENT") return 0;
      throw error;
    }
    const walk = (dir) => {
      let names;
      try {
        names = readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        if (error?.code === "ENOENT") return;
        throw error;
      }
      for (const entry of names) {
        const next = join(dir, entry.name);
        if (entry.isDirectory()) walk(next);
        else if (entry.isFile()) total += lstatSync(next).size;
      }
    };
    walk(join(agentRoot, "blobs"));
    return total;
  }

  /**
   * Bytes of all blobs of this agent (counted once per process, then kept up to date by put and remove).
   * @returns {number}
   */
  function usageBytes() {
    if (usage === null) usage = scanUsage();
    return usage;
  }

  /**
   * Store a copy. An existing copy with the same content is kept as it is.
   * @param {{bytes: Uint8Array, ext: string}} input Bytes of the copy and its extension (allowlist `BLOB_EXTENSIONS`).
   * @returns {{state: "ok"|"too_large", blobSha256: string, blobPath: string, blobBytes: number, reason?: string}} `too_large` writes nothing
   *   (over `maxBlobBytes`, or the store would pass `maxStoreBytes`); the hash is still returned.
   * @throws {Error} `media_limits_missing` while a limit is null, `media_blob_ext` for an extension outside the allowlist, the gate's error
   *   while writes are closed, `media_blob_symlink` for a symlink in the path.
   */
  function put({ bytes, ext }) {
    writeGate?.("media-blob-write");
    if (!(bytes instanceof Uint8Array)) throw new TypeError("blob bytes must be a Buffer or Uint8Array");
    const extension = normalizeBlobExtension(ext);
    if (!extension) throw blobError("media_blob_ext", "media blob extension is not allowed");
    if (!Number.isSafeInteger(limits?.maxBlobBytes) || !Number.isSafeInteger(limits?.maxStoreBytes)) {
      throw blobError("media_limits_missing", "blob.maxBlobBytes and blob.maxStoreBytes must be set before a blob is written");
    }
    const blobSha256 = sha256Hex(bytes);
    const blobBytes = bytes.byteLength;
    if (blobBytes > limits.maxBlobBytes) return { state: "too_large", blobSha256, blobPath: "", blobBytes, reason: "blob_limit" };
    const blobPath = `blobs/${blobSha256.slice(0, 2)}/${blobSha256}.${extension}`;
    const agentRoot = ensureAgentRoot();
    const blobsDir = join(agentRoot, "blobs");
    const shardDir = join(blobsDir, blobSha256.slice(0, 2));
    ensurePlainDirectory(blobsDir);
    ensurePlainDirectory(shardDir);
    const finalExists = assertPlainEntry(join(agentRoot, blobPath), { directory: false });
    const finalPath = resolveInside(agentRoot, blobPath);
    if (finalExists) {
      if (sha256Hex(readFileSync(finalPath)) === blobSha256) {
        // The file may be an old orphan the cleanup is about to collect: a write that reuses it renews its age, so the grace period protects the row about to be written.
        const stamp = new Date();
        utimesSync(finalPath, stamp, stamp);
        return { state: "ok", blobSha256, blobPath, blobBytes };
      }
      // A file with this name but other content is damaged: it is replaced below, its size leaves the count.
      usage = null; // the counter may not know the damaged file's size: count again, then drop it
      usage = usageBytes() - lstatSync(finalPath).size;
    } else if (usageBytes() + blobBytes > limits.maxStoreBytes) {
      return { state: "too_large", blobSha256, blobPath: "", blobBytes, reason: "store_limit" };
    }
    const tempPath = join(shardDir, `.tmp-${randomBytes(8).toString("hex")}`);
    let fd = null;
    try {
      fd = openSync(tempPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | NOFOLLOW, 0o600);
      if (POSIX_MODES) securePath(tempPath, { mode: 0o600, fd });
      let offset = 0;
      while (offset < blobBytes) offset += writeSync(fd, bytes, offset, blobBytes - offset);
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tempPath, finalPath);
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch (closeError) { safeDebug(logger, "media.blob.close", closeError); }
      }
      try {
        unlinkSync(tempPath);
      } catch (cleanupError) {
        if (cleanupError?.code !== "ENOENT") safeWarn(logger, "media.blob.temp-cleanup", cleanupError);
      }
      throw error;
    }
    usage = usageBytes() + blobBytes;
    return { state: "ok", blobSha256, blobPath, blobBytes };
  }

  /**
   * Read a copy and verify its hash (the file name).
   * @param {string} blobPath Relative path as stored in `blobPath`.
   * @returns {Buffer|null} The bytes, or null when the file (or the store) is missing.
   * @throws {Error} `media_blob_path` for a malformed path, `media_blob_symlink` for a symlink, `media_blob_hash` when the content changed.
   */
  function read(blobPath) {
    const located = resolveBlobPath(blobPath);
    if (!located || !assertPlainEntry(located.absolute, { directory: false })) return null;
    const fd = openSync(located.absolute, constants.O_RDONLY | NOFOLLOW);
    let bytes;
    try {
      bytes = readFileSync(fd);
    } finally {
      closeSync(fd);
    }
    if (sha256Hex(bytes) !== located.sha256) throw blobError("media_blob_hash", "media blob content differs from its hash");
    return bytes;
  }

  /**
   * Remove a copy (the caller archives first, spec 12.1). A missing file is not an error.
   * @param {string} blobPath Relative path as stored in `blobPath`.
   * @returns {boolean} True when a file was removed.
   */
  function remove(blobPath) {
    writeGate?.("media-blob-remove");
    const located = resolveBlobPath(blobPath);
    if (!located || !assertPlainEntry(located.absolute, { directory: false })) return false;
    const size = lstatSync(located.absolute).size;
    unlinkSync(located.absolute);
    if (usage !== null) usage = Math.max(0, usage - size);
    return true;
  }

  return Object.freeze({ get agentRoot() { return locate().agentRoot; }, put, read, remove, usageBytes });
}
