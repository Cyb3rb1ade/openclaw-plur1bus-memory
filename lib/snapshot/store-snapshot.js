/**
 * lib/snapshot/store-snapshot.js — Node port of the store snapshot step
 * (spec A.3 step 6, ruling HM1-R8).
 *
 * A snapshot is a directory `<stateDir>/memory/.snapshots/plur1bus-<UTC
 * yyyymmddTHHMMSSZ>-<label>/` holding `store/` (the resolved baseDbPath),
 * `memory/_archive`, `memory/run-state.json`, `memory/merge-proposals.jsonl`
 * (each when present) and `snapshot.json` (schema `plur1bus.snapshot/1`, a
 * SHA-256 per file). Live folders outside the store, which the caller names,
 * follow in `places/<key>/`, a spare copy of the deletion registry in
 * `registry/`. Never the vault, never config or credentials.
 *
 * LanceDB tables are copied in the order data, `_indices`, `_deletions`,
 * `_transactions`, other entries, `_versions` last. Afterwards the newest
 * source manifest must be unchanged and every data/transaction file the copied
 * newest manifest names must exist in the copy; otherwise (or on `ENOENT`
 * mid-copy) the table is copied again, three tries, then `source-busy`.
 *
 * The module imports only `node:` builtins so the installer bundle can carry
 * it (HM1-R20). The bash installer's `*.tar.gz` snapshots are listed as
 * `legacy-tar` and never pruned or restored here.
 */

import { createHash } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import { uptime } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const SNAPSHOT_SCHEMA = "plur1bus.snapshot/1";
export const MAX_SNAPSHOTS = 5;
/**
 * Top-level names of the media space inside the store (media store with blobs, its job queue, and the re-embedding state with the generations).
 * `storage.snapshot: false` leaves them out. Index 0 stays `_media`: `findSnapshotsHoldingMedia` uses it as the path prefix.
 */
export const MEDIA_SNAPSHOT_NAMES = Object.freeze(["_media", ".media-queue", "_media-reembedding"]);

/**
 * The store names a snapshot leaves out for a plugin config: the media space when it is enabled and `mediaSpace.storage.snapshot` is `false`.
 * @param {object|null|undefined} pluginConfig The plugin's config block.
 * @returns {string[]} `MEDIA_SNAPSHOT_NAMES` or an empty list (default: nothing is excluded).
 */
export function mediaSnapshotExclusions(pluginConfig) {
  const block = pluginConfig?.mediaSpace;
  return block && block.enabled === true && block.storage?.snapshot === false ? [...MEDIA_SNAPSHOT_NAMES] : [];
}

const TABLE_TRIES = 3;
const DISK_FACTOR = 1.1;
const TABLE_ORDER = ["data", "_indices", "_deletions", "_transactions"];
const SNAPSHOT_PREFIX = "plur1bus-";
const STAGING_RE = /^plur1bus-.+\.tmp-(\d+)$/;
/** A copy next to the store, folder or side file that is restored. */
const RESTORE_STAGING_RE = /^\.plur1bus\.restore-(\d+)(?:-\d+)?$/;
/** Exists while a restore moves folders. Both restore tools use this name, each in its own snapshots directory. */
const UNFINISHED_NAME = ".restore-unfinished";
const U64_MAX = (1n << 64n) - 1n;
const WIN_RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const WIN_RETRY_MS = 10_000;

/** A refusal the caller can act on; `reason` is machine-readable. */
export class SnapshotError extends Error {
  /**
   * @param {"source-busy"|"insufficient-disk"|"digest-mismatch"|"not-found"|"unsafe-path"} reason
   * @param {string} message
   */
  constructor(reason, message) {
    super(message);
    this.name = "SnapshotError";
    this.reason = reason;
  }
}

/** Internal: a table copy saw the source move under it. */
class TableMoved extends Error {}

// ─── small helpers ──────────────────────────────────────────────────────────

/** @param {number} ms @returns {string} UTC yyyymmddTHHMMSSZ */
function utcStamp(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** @param {unknown} label @returns {string} a filesystem-safe ASCII label */
function slugLabel(label) {
  const slug = String(label ?? "")
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/, "");
  return slug || "snapshot";
}

const norm = (p) => (process.platform === "win32" ? p.toLowerCase() : p);

/** @returns {boolean} true when `child` is `parent` or lies inside it. */
function isWithin(child, parent) {
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

const toPosix = (p) => p.split(sep).join("/");

async function exists(fs, p) {
  try {
    await fs.lstat(p);
    return true;
  } catch (e) {
    if (e?.code === "ENOENT") return false;
    throw e;
  }
}

/** Run `fn`, on Windows retrying EPERM/EBUSY/EACCES with backoff for up to 10 s (spec B.5). */
async function withWinRetry(fn) {
  const start = Date.now();
  let delay = 50;
  for (;;) {
    try {
      return await fn();
    } catch (e) {
      if (process.platform !== "win32" || !WIN_RETRY_CODES.has(e?.code) || Date.now() - start > WIN_RETRY_MS) throw e;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 1000);
    }
  }
}

async function removeTree(fs, p) {
  await withWinRetry(() => fs.rm(p, { recursive: true, force: true }));
}

async function fsyncDir(fs, p) {
  if (process.platform === "win32") return; // directories cannot be opened for fsync on Windows
  const fh = await fs.open(p, "r");
  try {
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Hash a file and fsync it in one pass. @returns {Promise<{bytes: number, sha256: string}>} */
async function hashAndSync(fs, p, { sync = true } = {}) {
  const fh = await fs.open(p, sync ? "r+" : "r");
  try {
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(1 << 20);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      hash.update(buf.subarray(0, bytesRead));
      bytes += bytesRead;
    }
    if (sync) await fh.sync();
    return { bytes, sha256: hash.digest("hex") };
  } finally {
    await fh.close();
  }
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/** Remove staging dirs left by a run that was killed (its pid is gone). */
async function sweepStaleStaging(fs, root, pattern = STAGING_RE) {
  let names;
  try {
    names = await fs.readdir(root);
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  for (const name of names) {
    const m = pattern.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid !== process.pid && !isPidAlive(pid)) await removeTree(fs, join(root, name));
  }
}

/** The snapshots directory: `snapshotsDir` when given (ruling F18, Hermes host mode keeps its own), else `<stateDir>/memory/.snapshots`. */
const snapshotsRoot = (stateDir, snapshotsDir) => (snapshotsDir ? resolve(snapshotsDir) : join(resolve(stateDir), "memory", ".snapshots"));

// ─── path safety ────────────────────────────────────────────────────────────

/**
 * Resolve a source path. A symlink is followed only when it resolves inside
 * its own parent directory; otherwise `unsafe-path`.
 * @returns {Promise<{path: string, isDir: boolean} | null>} null when absent
 */
async function resolveSource(fs, p) {
  let st;
  try {
    st = await fs.lstat(p);
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  if (!st.isSymbolicLink()) return { path: p, isDir: st.isDirectory() };
  const real = await fs.realpath(p);
  const parentReal = await fs.realpath(dirname(p));
  if (!isWithin(real, parentReal) || norm(real) === norm(parentReal)) {
    throw new SnapshotError("unsafe-path", `${p} is a symlink that resolves outside its parent directory`);
  }
  const target = await fs.stat(real);
  return { path: real, isDir: target.isDirectory() };
}

/**
 * Top-level entries of a store set to `<stateDir>/memory` that are no part of
 * it: the snapshots and the deletion registry of the default store. They are
 * neither saved nor replaced.
 */
const FOREIGN_NAMES = Object.freeze([".snapshots", "_tombstones"]);

/** What lies in `<stateDir>/memory` next to the default store: the archive of forgotten and merged memories, and two files. */
const ARCHIVE_NAME = "_archive";
const MEMORY_NAMES = Object.freeze([ARCHIVE_NAME, "run-state.json", "merge-proposals.jsonl"]);

/**
 * Refuse a baseDbPath equal to or containing stateDir, inside the snapshots root, or containing it. With `mayHoldSnapshots`
 * the snapshots may lie directly in the store. `foreign` then names its entries that are no part of it.
 */
async function assertSafeBase(fs, stateDir, baseDbPath, snapshotsDir, mayHoldSnapshots = false) {
  const stateAbs = resolve(stateDir);
  const baseAbs = resolve(baseDbPath);
  const snapAbs = snapshotsDir ? resolve(snapshotsDir) : null;
  const pairs = [[stateAbs, baseAbs, snapAbs]];
  let foreign = null;
  try {
    pairs.push([await fs.realpath(stateAbs), await fs.realpath(baseAbs), snapAbs ? await realOrSelf(fs, snapAbs) : null]);
  } catch (e) {
    if (e?.code !== "ENOENT") throw e;
  }
  for (const [s, b, snap] of pairs) {
    if (isWithin(s, b)) throw new SnapshotError("unsafe-path", `baseDbPath ${baseDbPath} is or contains the state dir`);
    const snapRoot = snap ?? join(s, "memory", ".snapshots");
    if (isWithin(b, snapRoot)) throw new SnapshotError("unsafe-path", `baseDbPath ${baseDbPath} lies inside the snapshots directory`);
    if (isWithin(snapRoot, b)) {
      if (!mayHoldSnapshots || relative(b, snapRoot) !== FOREIGN_NAMES[0]) throw new SnapshotError("unsafe-path", `baseDbPath ${baseDbPath} contains the snapshots directory`);
      // The memory side files have copies of their own in the snapshot.
      foreign = norm(b) === norm(join(s, "memory")) ? [...FOREIGN_NAMES, ...MEMORY_NAMES] : [...FOREIGN_NAMES];
    }
  }
  return { stateAbs, baseAbs, foreign };
}

/** realpath of `p`, or `p` itself while it does not exist yet (a snapshots dir created on first use). */
async function realOrSelf(fs, p) {
  try {
    return await fs.realpath(p);
  } catch (e) {
    if (e?.code === "ENOENT") return p;
    throw e;
  }
}

function assertSafeId(id) {
  if (typeof id !== "string" || !id.startsWith(SNAPSHOT_PREFIX) || basename(id) !== id || id.includes("..") || /[\\/]/.test(id) || STAGING_RE.test(id)) {
    throw new SnapshotError("unsafe-path", `invalid snapshot id ${JSON.stringify(id)}`);
  }
}

// ─── LanceDB manifest reading ───────────────────────────────────────────────

/** @returns {bigint | null} the table version a `_versions` file name stands for */
function manifestVersion(name) {
  const m = /^(\d+)\.manifest$/.exec(name);
  if (!m) return null;
  const n = BigInt(m[1]);
  // V2 naming scheme: zero-padded 20 digits holding u64::MAX - version.
  return m[1].length === 20 ? U64_MAX - n : n;
}

/** @returns {Promise<{name: string, sha256: string, bytes: Buffer} | null>} */
async function newestManifest(fs, tableDir) {
  let names;
  try {
    names = await fs.readdir(join(tableDir, "_versions"));
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
  let best = null;
  let bestVersion = -1n;
  for (const name of names) {
    const v = manifestVersion(name);
    if (v !== null && v > bestVersion) {
      best = name;
      bestVersion = v;
    }
  }
  if (!best) return null;
  const bytes = await fs.readFile(join(tableDir, "_versions", best));
  return { name: best, sha256: createHash("sha256").update(bytes).digest("hex"), bytes };
}

const REF_CHAR = new Uint8Array(256);
for (const c of "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-./") REF_CHAR[c.charCodeAt(0)] = 1;

/**
 * File names a manifest references, found as protobuf length-delimited strings
 * ending in `.lance` (data files, relative to `data/`) or `.txn` (relative to
 * `_transactions/`). Deletion and index files are named by numbers/UUID bytes;
 * they are covered by the unchanged-manifest check instead.
 * @param {Buffer} buf
 * @returns {Array<{dir: string, name: string}>}
 */
function manifestReferences(buf) {
  const out = new Map();
  for (const [ext, dir] of [[".lance", "data"], [".txn", "_transactions"]]) {
    let from = 0;
    for (;;) {
      const at = buf.indexOf(ext, from, "latin1");
      if (at < 0) break;
      from = at + 1;
      const end = at + ext.length;
      let found = null;
      for (let s = at - 1; s >= 1 && REF_CHAR[buf[s]]; s--) {
        const len = end - s;
        const one = buf[s - 1] === len && len < 128;
        const two = s >= 2 && len >= 128 && (buf[s - 2] & 0x80) !== 0 && ((buf[s - 2] & 0x7f) | (buf[s - 1] << 7)) === len;
        if (one || two) found = buf.toString("latin1", s, end);
      }
      if (found && !found.startsWith("/") && !found.split("/").includes("..")) out.set(`${dir}/${found}`, { dir, name: found });
    }
  }
  return [...out.values()];
}

// ─── copying ────────────────────────────────────────────────────────────────

/** Collect every regular file below `dir` (symlinks skipped). */
async function listTree(fs, dir, acc = [], skip = null) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (skip?.has(p)) continue;
    if (e.isDirectory()) await listTree(fs, p, acc, skip);
    else if (e.isFile()) acc.push(p);
  }
  return acc;
}

async function sizeOf(fs, p, skip = null) {
  let total = 0;
  for (const f of await listTree(fs, p, [], skip)) {
    try {
      total += (await fs.stat(f)).size;
    } catch (e) {
      if (e?.code !== "ENOENT") throw e;
    }
  }
  return total;
}

/** What the plugin keeps from other users, with everything below. */
const SHARED_POOLS_NAME = ".plur1bus-shared";
const PRIVATE_NAMES = new Set([SHARED_POOLS_NAME, ...MEDIA_SNAPSHOT_NAMES]);
const PRIVATE_MODE = 0o700;

/** The rights of a folder that can still be filled, null when there is none. */
async function folderRights(fs, dir) {
  const st = await fs.stat(dir).catch((e) => {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
    throw e;
  });
  return st?.isDirectory() ? (st.mode & 0o777) | PRIVATE_MODE : null;
}

class Copier {
  /**
   * @param {typeof nodeFs} fs
   * @param {string} stagingDir
   * @param {Set<string>|null} [skip]
   * @param {{live?: string|null, saved?: string|null, securePools?: (dir: string) => unknown}} [rights]
   *   Folders whose rights new ones below `stagingDir` get: exactly those of `live`, else those of `saved` as far as the umask allows.
   */
  constructor(fs, stagingDir, skip = null, { live = null, saved = null, securePools } = {}) {
    this.fs = fs;
    this.stagingDir = stagingDir;
    this.live = live;
    this.saved = saved;
    this.securePools = securePools;
    /** @type {Set<string>} Folders known to exist. */
    this.folders = new Set();
    /** @type {Set<string>|null} Absolute source paths that are not copied (excluded store entries). */
    this.skip = skip;
    /** @type {string[]} Symbolic links, which are not followed. */
    this.links = [];
    /** @type {Map<string, {path: string, bytes: number, sha256: string}>} */
    this.files = new Map();
  }

  /** Create `dst` with its missing parents. A folder without a counterpart is for the owner alone. */
  async mkdir(dst, like = null) {
    if (this.folders.has(dst)) return;
    const rel = relative(this.stagingDir, dst);
    if (rel) await this.mkdir(dirname(dst));
    else await this.fs.mkdir(dirname(dst), { recursive: true });
    const isPrivate = [basename(this.stagingDir), ...rel.split(sep)].some((name) => PRIVATE_NAMES.has(name));
    const rightsOf = async (dir) => (dir && !isPrivate ? folderRights(this.fs, dir) : null);
    const exact = await rightsOf(like ?? (this.live && join(this.live, rel)));
    const mode = exact ?? (await rightsOf(this.saved && join(this.saved, rel))) ?? PRIVATE_MODE;
    // Undefined for a folder that is there already.
    const created = await this.fs.mkdir(dst, { recursive: true, mode });
    if (created && exact !== null) await this.fs.chmod(dst, exact);
    if (created && basename(dst) === SHARED_POOLS_NAME) await this.securePools?.(dst);
    this.folders.add(dst);
  }

  /** Copy one file to `dst` (absolute, inside staging) and record its hash. */
  async copyFile(src, dst) {
    await this.mkdir(dirname(dst));
    await this.fs.copyFile(src, dst);
    const { bytes, sha256 } = await hashAndSync(this.fs, dst);
    const rel = toPosix(relative(this.stagingDir, dst));
    this.files.set(rel, { path: rel, bytes, sha256 });
  }

  forget(dstPrefix) {
    const prefix = `${toPosix(relative(this.stagingDir, dstPrefix))}/`;
    for (const key of [...this.files.keys()]) if (key.startsWith(prefix)) this.files.delete(key);
    for (const dir of [...this.folders]) if (isWithin(dir, dstPrefix)) this.folders.delete(dir);
  }

  /** Copy a plain directory tree; LanceDB table directories get the consistent copy. */
  async copyDir(src, dst) {
    await this.mkdir(dst, src);
    let entries;
    try {
      entries = await this.fs.readdir(src, { withFileTypes: true });
    } catch (e) {
      if (e?.code === "ENOENT") return; // vanished, nothing to keep
      throw e;
    }
    for (const e of entries) {
      const s = join(src, e.name);
      const d = join(dst, e.name);
      if (this.skip?.has(s)) continue;
      if (e.isSymbolicLink()) {
        this.links.push(s);
        continue;
      }
      if (e.isDirectory()) {
        if (await isTableDir(this.fs, s)) await this.copyTable(s, d);
        else await this.copyDir(s, d);
      } else if (e.isFile()) {
        try {
          await this.copyFile(s, d);
        } catch (err) {
          if (err?.code !== "ENOENT") throw err; // a plain file that vanished is simply not part of the snapshot
        }
      }
    }
  }

  /** Copy one entry of a table dir; ENOENT propagates so the table restarts. */
  async copyTableEntry(s, d) {
    const st = await this.fs.lstat(s);
    if (st.isSymbolicLink()) {
      if (!this.links.includes(s)) this.links.push(s);
    } else if (st.isDirectory()) {
      await this.mkdir(d, s);
      for (const name of await this.fs.readdir(s)) await this.copyTableEntry(join(s, name), join(d, name));
    } else if (st.isFile()) {
      await this.copyFile(s, d);
    }
  }

  /** LanceDB-consistent table copy with retry (HM1-R8, Review Focus 2). */
  async copyTable(src, dst) {
    let lastCause = "";
    for (let attempt = 1; attempt <= TABLE_TRIES; attempt++) {
      this.forget(dst);
      await removeTree(this.fs, dst);
      try {
        const head = await newestManifest(this.fs, src);
        await this.mkdir(dst, src);
        const names = await this.fs.readdir(src);
        const ordered = [
          ...TABLE_ORDER.filter((n) => names.includes(n)),
          ...names.filter((n) => !TABLE_ORDER.includes(n) && n !== "_versions").sort(),
          ...(names.includes("_versions") ? ["_versions"] : []),
        ];
        for (const name of ordered) await this.copyTableEntry(join(src, name), join(dst, name));
        const after = await newestManifest(this.fs, src);
        if (head?.name !== after?.name || head?.sha256 !== after?.sha256) throw new TableMoved("the newest manifest changed during the copy");
        const copied = await newestManifest(this.fs, dst);
        if (copied?.name !== head?.name || copied?.sha256 !== head?.sha256) throw new TableMoved("the copied newest manifest differs from the source");
        if (copied) {
          for (const ref of manifestReferences(copied.bytes)) {
            if (!(await exists(this.fs, join(dst, ref.dir, ...ref.name.split("/"))))) {
              throw new TableMoved(`${ref.dir}/${ref.name} named by the newest manifest is missing`);
            }
          }
        }
        return;
      } catch (e) {
        if (e instanceof TableMoved) lastCause = e.message;
        else if (e?.code === "ENOENT") lastCause = `a file vanished during the copy (${e.path ?? "unknown"})`;
        else throw e;
      }
    }
    this.forget(dst);
    await removeTree(this.fs, dst);
    throw new SnapshotError("source-busy", `table ${src} kept changing during ${TABLE_TRIES} copy attempts: ${lastCause}`);
  }
}

async function isTableDir(fs, dir) {
  try {
    return (await fs.stat(join(dir, "_versions"))).isDirectory();
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return false;
    throw e;
  }
}

async function nearestExistingDir(fs, dir) {
  let d = dir;
  for (;;) {
    if (await exists(fs, d)) return d;
    const up = dirname(d);
    if (up === d) return d;
    d = up;
  }
}

async function freeBytes(fs, dir) {
  const st = await fs.statfs(dir);
  return Number(st.bavail) * Number(st.bsize);
}

async function writeJsonAtomic(fs, path, value) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fh = await fs.open(tmp, "w", 0o600);
  try {
    await fh.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  await withWinRetry(() => fs.rename(tmp, path));
}

/** Validate the names of `excludeStoreNames`: plain top-level entry names, no separators, no dot segments. */
function normalizeExcludedNames(names) {
  if (!Array.isArray(names)) throw new TypeError("excludeStoreNames must be an array");
  const out = [];
  for (const name of names) {
    if (typeof name !== "string" || !name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
      throw new SnapshotError("unsafe-path", `invalid store entry name ${JSON.stringify(name)}`);
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

const REGISTRY_DEST = "registry";

/** Where a snapshot keeps a live folder outside the store. */
function placeDest(key) {
  if (typeof key !== "string" || !key.split("/").every((part) => /^[A-Za-z0-9._-]+$/.test(part) && !/^\.+$/.test(part))) {
    throw new SnapshotError("unsafe-path", `invalid place ${JSON.stringify(key)}`);
  }
  return `places/${key}`;
}

/** The files of a deletion registry, none without one. */
async function deletionRecords(fs, registryDir) {
  try {
    return (await fs.readdir(registryDir)).filter(isDeletionRecord).sort();
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
}

/**
 * The manifest of a finished snapshot.
 * @param {{stateDir: string, id: string, snapshotsDir?: string, fsImpl?: typeof nodeFs}} opts
 * @returns {Promise<{dir: string, manifest: object}>}
 */
export async function readSnapshotManifest({ stateDir, id, snapshotsDir, fsImpl }) {
  assertSafeId(id);
  const dir = join(snapshotsRoot(stateDir, snapshotsDir), id);
  let manifest;
  try {
    manifest = JSON.parse(await (fsImpl ?? nodeFs).readFile(join(dir, "snapshot.json"), "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new SnapshotError("not-found", `snapshot ${id} not found`);
    if (e instanceof SyntaxError) throw new SnapshotError("digest-mismatch", `snapshot.json of ${id} is not valid JSON`);
    throw e;
  }
  if (manifest?.schema !== SNAPSHOT_SCHEMA || !Array.isArray(manifest.files)) {
    throw new SnapshotError("digest-mismatch", `snapshot.json of ${id} is not a ${SNAPSHOT_SCHEMA} manifest`);
  }
  return { dir, manifest };
}

// ─── public API ─────────────────────────────────────────────────────────────

/**
 * Take a verified snapshot of the store and the memory side files.
 * @param {{stateDir: string, baseDbPath: string, label?: string, pluginVersion?: string, now?: () => number, maxKeep?: number, fsImpl?: typeof nodeFs, snapshotsDir?: string, excludeStoreNames?: string[], live?: object|null, configured?: boolean}} opts
 *   `snapshotsDir` (ruling F18) replaces `<stateDir>/memory/.snapshots` in every function of this module.
 *   `excludeStoreNames` (7.27.0, `mediaSpace.storage.snapshot: false`): top-level names of the store that are not copied, normally `MEDIA_SNAPSHOT_NAMES`.
 *   Default none: without it the snapshot is exactly what it was before. The names are recorded in `snapshot.json` as `excluded`.
 * A prune failure after the snapshot is in place does not fail the create; it
 * is returned in `warnings`. So are places that do not exist and symbolic links, which are not followed.
 * `live` (`{places: Array<{key, path}>, activeGeneration, registryDir}`) describes the configured store that `baseDbPath` names, see
 * `configuredLiveData` in lib/store-location.js: `places` are saved as well, `registryDir` is the deletion registry. `configured: false` marks the copy of a store at some other place. Its path says nothing about where it belongs, and the memory side files are not part of it.
 * @returns {Promise<{id: string, dir: string, baseDbPath: string, bytes: number, files: number, pruned: string[], warnings: string[]}>}
 */
export async function createSnapshot({ stateDir, baseDbPath, label, pluginVersion, now = Date.now, maxKeep = MAX_SNAPSHOTS, fsImpl, snapshotsDir, excludeStoreNames = [], live = null, configured = live ? true : undefined }) {
  const fs = fsImpl ?? nodeFs;
  assertMaxKeep(maxKeep);
  const excluded = normalizeExcludedNames(excludeStoreNames);
  const { stateAbs, baseAbs, foreign } = await assertSafeBase(fs, stateDir, baseDbPath, snapshotsDir, Boolean(live));
  const memoryDir = join(stateAbs, "memory");

  const store = await resolveSource(fs, baseAbs);
  if (!store || !store.isDir) throw new SnapshotError("not-found", `store directory ${baseAbs} does not exist`);
  const sources = [{ src: store.path, dest: "store", isDir: true }];
  const skip = new Set([...excluded, ...(foreign ?? [])].map((name) => join(store.path, name)));
  for (const rel of configured === false ? [] : MEMORY_NAMES) {
    const wantDir = rel === ARCHIVE_NAME;
    const r = await resolveSource(fs, join(memoryDir, rel));
    if (r && r.isDir === wantDir) sources.push({ src: r.path, dest: `memory/${rel}`, isDir: wantDir });
  }
  const warnings = [];
  const places = [];
  for (const { key, path, link } of live?.places ?? []) {
    if (!(await exists(fs, path))) {
      warnings.push(`the configured folder ${path} (${key}) does not exist, the snapshot does not hold it`);
      continue;
    }
    const src = await fs.realpath(path);
    if (!(await fs.stat(src)).isDirectory()) throw new SnapshotError("unsafe-path", `the configured folder ${path} (${key}) is no directory`);
    sources.push({ src, dest: placeDest(key), isDir: true });
    places.push({ key, path, ...(link ? { link } : {}) });
  }
  for (const name of live ? await deletionRecords(fs, live.registryDir) : []) {
    sources.push({ src: join(live.registryDir, name), dest: `${REGISTRY_DEST}/${name}`, isDir: false });
  }

  const root = snapshotsRoot(stateAbs, snapshotsDir);
  await fs.mkdir(dirname(root), { recursive: true });
  await fs.mkdir(root, { recursive: true, mode: PRIVATE_MODE });
  await sweepStaleStaging(fs, root);

  let bytesToCopy = 0;
  for (const s of sources) bytesToCopy += s.isDir ? await sizeOf(fs, s.src, s.dest === "store" ? skip : null) : (await fs.stat(s.src)).size;
  const free = await freeBytes(fs, root);
  if (free < DISK_FACTOR * bytesToCopy) {
    throw new SnapshotError("insufficient-disk", `need ${Math.ceil(DISK_FACTOR * bytesToCopy)} bytes free under ${root}, have ${free}`);
  }

  const createdMs = now();
  const baseId = `${SNAPSHOT_PREFIX}${utcStamp(createdMs)}-${slugLabel(label)}`;
  let id = baseId;
  for (let k = 2; (await exists(fs, join(root, id))) || (await exists(fs, join(root, `${id}.tmp-${process.pid}`))); k++) id = `${baseId}-${k}`;
  const finalDir = join(root, id);
  const staging = `${finalDir}.tmp-${process.pid}`;

  let result;
  try {
    const copier = new Copier(fs, staging, skip);
    await copier.mkdir(join(staging, "store"), store.path);
    for (const s of sources) {
      const dst = join(staging, ...s.dest.split("/"));
      if (s.isDir) {
        if (s.dest === "store" && (await isTableDir(fs, s.src))) await copier.copyTable(s.src, dst);
        else await copier.copyDir(s.src, dst);
      } else {
        try {
          await copier.copyFile(s.src, dst);
        } catch (e) {
          if (e?.code !== "ENOENT") throw e;
        }
      }
    }
    const files = [...copier.files.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const bytes = files.reduce((n, f) => n + f.bytes, 0);
    const manifest = {
      schema: SNAPSHOT_SCHEMA,
      id,
      createdAt: new Date(createdMs).toISOString(),
      label: label === undefined || label === null ? null : String(label),
      pluginVersion: pluginVersion ?? null,
      baseDbPath: baseAbs,
      stateDir: stateAbs,
      contents: sources.map((s) => s.dest),
      ...(configured === undefined ? {} : { configured }),
      ...(live ? { activeGeneration: live.activeGeneration ?? null, places } : {}),
      ...(excluded.length > 0 ? { excluded } : {}),
      bytes,
      fileCount: files.length,
      files,
    };
    await writeJsonAtomic(fs, join(staging, "snapshot.json"), manifest);
    await fsyncDir(fs, staging);
    await withWinRetry(() => fs.rename(staging, finalDir));
    result = { bytes, files: files.length };
    if (copier.links.length > 0) {
      warnings.push(`${copier.links.length} symbolic links were not followed, the snapshot does not hold their targets: ${copier.links.slice(0, 5).join(", ")}${copier.links.length > 5 ? ", ..." : ""}`);
    }
  } catch (e) {
    await removeTree(fs, staging);
    throw e;
  }
  // The snapshot is complete from here on; nothing below may fail the create.
  let pruned = [];
  try {
    await fsyncDir(fs, root);
  } catch (e) {
    warnings.push(`fsync of ${root} failed: ${e?.message ?? String(e)}`);
  }
  try {
    pruned = await pruneInternal(fs, stateAbs, maxKeep, id, snapshotsDir);
  } catch (e) {
    warnings.push(`pruning old snapshots failed: ${e?.message ?? String(e)}`);
  }
  return { id, dir: finalDir, baseDbPath: baseAbs, bytes: result.bytes, files: result.files, pruned, warnings };
}

/**
 * List Node snapshots and the bash installer's legacy tarballs, newest first.
 * @param {{stateDir: string, snapshotsDir?: string}} opts
 * @returns {Promise<Array<{id: string, kind: "snapshot"|"legacy-tar", createdAt: string, label?: string, bytes: number}>>}
 */
export async function listSnapshots({ stateDir, snapshotsDir }) {
  return listInternal(nodeFs, resolve(stateDir), snapshotsDir);
}

/**
 * List what `backup-snapshot.sh` and `restore-snapshot.sh` keep in `<stateDir>/.snapshots`, newest first. Only those scripts restore it.
 * @param {{stateDir: string}} opts
 * @returns {Promise<Array<{id: string, kind: "shell", createdAt: string}>>}
 */
export async function listShellSnapshots({ stateDir }) {
  const root = join(resolve(stateDir), ".snapshots");
  const out = [];
  let entries;
  try {
    entries = await nodeFs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e?.code === "ENOENT") return out;
    throw e;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    try {
      out.push({ id: e.name, kind: /** @type {const} */ ("shell"), createdAt: (await nodeFs.stat(join(root, e.name, "manifest.json"))).mtime.toISOString() });
    } catch (err) {
      if (err?.code !== "ENOENT") throw err; // without a manifest it is not a finished snapshot
    }
  }
  return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
}

/** Paths of the media files of an agent in a snapshot of `backup-snapshot.sh`, named as in `snapshot.json`. */
async function shellMediaPaths(stateAbs, id, agentId) {
  const store = join(stateAbs, ".snapshots", id, "memory", "lancedb-namespaced");
  const paths = [];
  for (const dir of [join(MEDIA_SNAPSHOT_NAMES[0], agentId), join(MEDIA_SNAPSHOT_NAMES[2], "media-space", "generations")]) {
    if (await exists(nodeFs, join(store, dir))) paths.push(...(await listTree(nodeFs, join(store, dir))).map((p) => `store/${toPosix(relative(store, p))}`));
  }
  return paths;
}

/**
 * Snapshots that still hold a medium of the media space (spec v2 12.1 step 6). A hard delete never changes a snapshot; this lists the ones
 * that keep the copy so the administrator can decide, also those of `backup-snapshot.sh`. Reads `snapshot.json`, or the file names of a snapshot without one; nothing is modified.
 * @param {{stateDir: string, snapshotsDir?: string, agentId: string, blobPaths?: string[]}} opts `blobPaths` are the `blobPath` values
 *   (relative to the agent's media store) of the deleted rows.
 * @returns {Promise<Array<{id: string, kind: "snapshot"|"legacy-tar"|"shell", createdAt: string, holds: Array<"blob"|"table"|"unknown">}>>}
 *   Newest first, those of `backup-snapshot.sh` last. `table` means the media table of the agent is in the snapshot (it may still hold the row's text and vector, also in old
 *   table versions); `blob` that a listed blob file is; `unknown` for a legacy tarball that is not inspected. A snapshot without any is left out.
 */
export async function findSnapshotsHoldingMedia({ stateDir, snapshotsDir, agentId, blobPaths = [] }) {
  if (typeof agentId !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(agentId)) throw new SnapshotError("unsafe-path", "invalid agent id");
  const stateAbs = resolve(stateDir);
  const root = snapshotsRoot(stateAbs, snapshotsDir);
  const prefix = `store/${MEDIA_SNAPSHOT_NAMES[0]}/${agentId}/`;
  // Generation tables of the re-embedding: store/_media-reembedding/media-space/generations/<generation>/.../<agentId>/memories.lance/...
  const generationPrefix = `store/${MEDIA_SNAPSHOT_NAMES[2]}/media-space/generations/`;
  const holdsGenerationTable = (path) => {
    if (!path.startsWith(generationPrefix)) return false;
    const parts = path.slice(generationPrefix.length).split("/");
    const at = parts.indexOf(agentId, 1);
    return at > 0 && parts[at + 1] === "memories.lance" && parts.length > at + 2;
  };
  const wanted = new Set((Array.isArray(blobPaths) ? blobPaths : []).filter((p) => typeof p === "string").map((p) => `${prefix}${p}`));
  const out = [];
  for (const item of [...await listInternal(nodeFs, stateAbs, snapshotsDir), ...await listShellSnapshots({ stateDir: stateAbs })]) {
    if (item.kind === "legacy-tar") {
      out.push({ id: item.id, kind: item.kind, createdAt: item.createdAt, holds: ["unknown"] });
      continue;
    }
    let paths;
    try {
      paths = item.kind === "shell" ? await shellMediaPaths(stateAbs, item.id, agentId)
        : JSON.parse(await nodeFs.readFile(join(root, item.id, "snapshot.json"), "utf8"))?.files;
    } catch (e) {
      if (e?.code === "ENOENT" || e instanceof SyntaxError) continue; // vanished or damaged: nothing it can be said to hold
      throw e;
    }
    const holds = new Set();
    for (const entry of Array.isArray(paths) ? paths : []) {
      const path = typeof entry === "string" ? entry : typeof entry?.path === "string" ? entry.path : "";
      if (holdsGenerationTable(path)) holds.add("table");
      if (!path.startsWith(prefix)) continue;
      if (wanted.has(path)) holds.add("blob");
      if (path.startsWith(`${prefix}memories.lance/`)) holds.add("table");
    }
    if (holds.size > 0) out.push({ id: item.id, kind: item.kind, createdAt: item.createdAt, holds: [...holds].sort() });
  }
  return out;
}

async function listInternal(fs, stateAbs, snapshotsDir) {
  const root = snapshotsRoot(stateAbs, snapshotsDir);
  let entries;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch (e) {
    if (e?.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const e of entries) {
    if (e.isDirectory() && e.name.startsWith(SNAPSHOT_PREFIX) && !STAGING_RE.test(e.name)) {
      let m;
      try {
        m = JSON.parse(await fs.readFile(join(root, e.name, "snapshot.json"), "utf8"));
      } catch (err) {
        if (err?.code === "ENOENT" || err instanceof SyntaxError) continue; // not a finished snapshot
        throw err;
      }
      if (m?.schema !== SNAPSHOT_SCHEMA) continue;
      const item = { id: e.name, kind: /** @type {const} */ ("snapshot"), createdAt: String(m.createdAt), bytes: Number(m.bytes) || 0 };
      if (typeof m.label === "string") item.label = m.label;
      out.push(item);
    } else if (e.isFile() && e.name.endsWith(".tar.gz")) {
      const st = await fs.stat(join(root, e.name));
      out.push({ id: e.name, kind: /** @type {const} */ ("legacy-tar"), createdAt: st.mtime.toISOString(), bytes: st.size });
    }
  }
  out.sort((a, b) => (a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1));
  return out;
}

/**
 * Re-hash every file against snapshot.json; extra, missing or changed files
 * are `digest-mismatch`.
 * @param {{dir: string}} opts
 * @returns {Promise<{id: string, files: number, bytes: number}>}
 */
export async function verifySnapshot({ dir }) {
  const fs = nodeFs;
  let manifest;
  try {
    manifest = JSON.parse(await fs.readFile(join(dir, "snapshot.json"), "utf8"));
  } catch (e) {
    if (e?.code === "ENOENT" || e?.code === "ENOTDIR") throw new SnapshotError("not-found", `no snapshot at ${dir}`);
    if (e instanceof SyntaxError) throw new SnapshotError("digest-mismatch", `snapshot.json in ${dir} is not valid JSON`);
    throw e;
  }
  if (manifest?.schema !== SNAPSHOT_SCHEMA || !Array.isArray(manifest.files)) {
    throw new SnapshotError("digest-mismatch", `snapshot.json in ${dir} is not a ${SNAPSHOT_SCHEMA} manifest`);
  }
  await verifyTree(fs, dir, manifest.files, (p) => p !== "snapshot.json");
  return { id: basename(dir), files: manifest.files.length, bytes: Number(manifest.bytes) || 0 };
}

/** Compare the files below `dir` (filtered) with manifest entries. */
async function verifyTree(fs, dir, entries, include, prefix = "") {
  const expected = new Map();
  for (const f of entries) {
    if (typeof f?.path !== "string" || !f.path.startsWith(prefix)) continue;
    expected.set(f.path.slice(prefix.length), f);
  }
  const actual = [];
  const walk = async (d) => {
    for (const e of await fs.readdir(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        const rel = toPosix(relative(dir, p));
        if (!include(rel)) continue;
        if (!e.isFile()) throw new SnapshotError("digest-mismatch", `${rel} is not a regular file`);
        actual.push(rel);
      }
    }
  };
  await walk(dir);
  for (const rel of actual) if (!expected.has(rel)) throw new SnapshotError("digest-mismatch", `${prefix}${rel} is not listed in snapshot.json`);
  for (const [rel, f] of expected) {
    let got;
    try {
      got = await hashAndSync(fs, join(dir, ...rel.split("/")), { sync: false });
    } catch (e) {
      if (e?.code === "ENOENT") throw new SnapshotError("digest-mismatch", `${prefix}${rel} is missing`);
      throw e;
    }
    if (got.sha256 !== f.sha256 || got.bytes !== f.bytes) throw new SnapshotError("digest-mismatch", `${prefix}${rel} does not match its SHA-256`);
  }
}

/**
 * Compare the live store with a snapshot's `store/` manifest entries (HM1-R-F2): the same set of regular files
 * (symlinks are skipped, as the snapshot copy skips them), each with the recorded size and SHA-256. Read-only.
 * `unchanged: false` carries the first difference found in `detail`. Refusals (`not-found`, `unsafe-path`,
 * `digest-mismatch` for an unreadable manifest) throw a SnapshotError; the caller then restores as before.
 * @param {{stateDir: string, baseDbPath: string, id: string, fsImpl?: typeof nodeFs, snapshotsDir?: string}} opts
 * @returns {Promise<{unchanged: boolean, detail: string, files: number}>}
 */
export async function compareStoreWithSnapshot({ stateDir, baseDbPath, id, fsImpl, snapshotsDir }) {
  const fs = fsImpl ?? nodeFs;
  assertSafeId(id);
  const { baseAbs, foreign } = await assertSafeBase(fs, stateDir, baseDbPath, snapshotsDir, true);
  const { manifest } = await readSnapshotManifest({ stateDir, id, snapshotsDir, fsImpl });
  // A snapshot of the whole store also covers a directory in it, such as the active writer.
  const savedBase = typeof manifest.baseDbPath === "string" && manifest.configured !== false ? await realOrSelf(fs, manifest.baseDbPath) : null;
  const requested = await realOrSelf(fs, baseAbs);
  const inner = savedBase && isWithin(requested, savedBase) ? toPosix(relative(savedBase, requested)) : "";
  const prefix = inner ? `store/${inner}/` : "store/";
  const expected = new Map();
  for (const f of manifest.files) {
    if (typeof f?.path === "string" && f.path.startsWith(prefix)) expected.set(f.path.slice(prefix.length), f);
  }
  const differs = (detail) => ({ unchanged: false, detail, files: expected.size });
  const live = await resolveSource(fs, baseAbs);
  if (!live) return differs(`no store at ${baseAbs}`);
  if (!live.isDir) return differs(`${baseAbs} is not a directory`);
  const leftOut = inner ? [] : [...(Array.isArray(manifest.excluded) ? manifest.excluded.filter((n) => typeof n === "string") : []), ...(foreign ?? [])];
  const skipLive = new Set(leftOut.map((name) => join(live.path, name)));
  const actual = (await listTree(fs, live.path, [], skipLive)).map((p) => toPosix(relative(live.path, p)));
  for (const rel of actual) if (!expected.has(rel)) return differs(`store/${rel} is new since the snapshot`);
  if (actual.length !== expected.size) {
    const have = new Set(actual);
    const gone = [...expected.keys()].find((rel) => !have.has(rel));
    return differs(`store/${gone} is gone since the snapshot`);
  }
  for (const [rel, f] of expected) {
    let got;
    try {
      got = await hashAndSync(fs, join(live.path, ...rel.split("/")), { sync: false });
    } catch (e) {
      if (e?.code === "ENOENT") return differs(`store/${rel} is gone since the snapshot`);
      throw e;
    }
    if (got.bytes !== f.bytes || got.sha256 !== f.sha256) return differs(`store/${rel} changed since the snapshot`);
  }
  return { unchanged: true, detail: `all ${expected.size} store files match snapshot ${id}`, files: expected.size };
}

/**
 * Does this file in `_tombstones` hold recorded deletions? See lib/tombstone.js.
 * @param {string} name File name
 * @returns {boolean}
 */
export const isDeletionRecord = name => /\.(?:jsonl|removals\.log)$/.test(name);

/** Name the first causes by agent and memory ID. */
function reconciliationDetail(report) {
  const causes = [
    ...(report?.registryErrors ?? []).map(e => `${e.agent}: ${e.error}`),
    ...(report?.errors ?? []).map(e => `${e.agent}${e.memoryId ? `/${e.memoryId}` : ""}: ${e.error}`),
    ...(report?.activeAfterReapply ?? []).map(e => `${e.agent}/${e.memoryId}: still active`),
  ];
  if (causes.length === 0) return "";
  return ` (${causes.slice(0, 5).join("; ")}${causes.length > 5 ? `; ${causes.length - 5} more` : ""})`;
}

/** Refuse unless every file system involved has 1.1 x the bytes free that go there. */
async function assertRestoreSpace(fs, units, files) {
  const needed = new Map();
  for (const { dest, target } of units) {
    const dir = await nearestExistingDir(fs, dirname(target));
    const { dev } = await fs.stat(dir);
    const bytes = files.filter((f) => typeof f?.path === "string" && (f.path === dest || f.path.startsWith(`${dest}/`))).reduce((n, f) => n + (Number(f.bytes) || 0), 0);
    const entry = needed.get(dev) ?? { dir, bytes: 0 };
    entry.bytes += bytes;
    needed.set(dev, entry);
  }
  for (const { dir, bytes } of needed.values()) {
    const free = await freeBytes(fs, dir);
    if (free < DISK_FACTOR * bytes) {
      throw new SnapshotError("insufficient-disk", `need ${Math.ceil(DISK_FACTOR * bytes)} bytes free under ${dir}, have ${free}`);
    }
  }
}

/** Is there an entry at this path? A file in the place of one of its folders counts, too. */
async function isTaken(fs, path) {
  try {
    return await exists(fs, path);
  } catch (e) {
    if (e?.code === "ENOTDIR") return true;
    throw e;
  }
}

/**
 * Copy the files of `from` that `to` does not have to `staging`.
 * @returns {Promise<{names: string[], present: number}>} Relative paths, and how many files stay as they are
 */
async function stageMissing(fs, from, to, staging) {
  const names = [];
  let present = 0;
  const copier = new Copier(fs, staging, null, { live: to, saved: from });
  await copier.mkdir(staging);
  for (const file of await listTree(fs, from)) {
    const name = relative(from, file);
    if (await isTaken(fs, join(to, name))) {
      present += 1;
      continue;
    }
    await copier.copyFile(file, join(staging, name));
    names.push(name);
  }
  return { names, present };
}

/** Move the staged files to their free places. Every rename is noted in `moves`. */
async function moveMissing(fs, staging, to, names, moves) {
  const folders = new Copier(fs, to, null, { saved: staging });
  for (const name of names) {
    const [from, target] = [join(staging, name), join(to, name)];
    await folders.mkdir(dirname(target));
    await withWinRetry(() => fs.rename(from, target));
    moves.push([from, target]);
  }
  for (const dir of new Set(names.map((name) => dirname(join(to, name))))) await fsyncDir(fs, dir);
}

/**
 * Add the archived memories of a snapshot to the live archive. A live file
 * always stays: archives written after the snapshot are the only copy of what
 * was forgotten or merged since then. `restoreSnapshot` follows the same rule.
 * @param {{from: string, to: string, fsImpl?: typeof nodeFs}} opts
 * @returns {Promise<{added: number, present: number}>}
 */
export async function addMissingFiles({ from, to, fsImpl }) {
  const fs = fsImpl ?? nodeFs;
  const target = (await exists(fs, to)) ? await fs.realpath(to) : resolve(to);
  const staging = join(dirname(target), `.plur1bus.restore-${process.pid}`);
  await sweepStaleStaging(fs, dirname(target), RESTORE_STAGING_RE);
  await removeTree(fs, staging);
  try {
    const { names, present } = await stageMissing(fs, from, target, staging);
    await moveMissing(fs, staging, target, names, []);
    return { added: names.length, present };
  } finally {
    await removeTree(fs, staging);
  }
}

const unfinishedNote = (stateAbs, snapshotsDir) => join(snapshotsRoot(stateAbs, snapshotsDir), UNFINISHED_NAME);

/**
 * Refuse to save what a killed restore left behind: it would pass for a good snapshot.
 * @param {{stateDir: string, snapshotsDir?: string, fsImpl?: typeof nodeFs}} opts
 * @returns {Promise<void>}
 */
export async function assertNoUnfinishedRestore({ stateDir, snapshotsDir, fsImpl }) {
  const stateAbs = resolve(stateDir);
  for (const [note, tool] of [[unfinishedNote(stateAbs, snapshotsDir), "snapshot-store.mjs"], [join(stateAbs, ".snapshots", UNFINISHED_NAME), "restore-snapshot.sh"]]) {
    if (await exists(fsImpl ?? nodeFs, note)) {
      throw new SnapshotError("unfinished-restore", `A restore with scripts/${tool} did not finish, or still runs. The store may be incomplete, so nothing was saved. Run that restore again first`);
    }
  }
}

/** The name itself, or with the first number that is free. */
async function freePath(fs, path) {
  let free = path;
  for (let k = 2; await exists(fs, free); k++) free = `${path}-${k}`;
  return free;
}

/** Write down where every live folder goes and what comes back out of it, for `undoUnfinishedRestore`. */
async function noteUnfinished(fs, note, id, units) {
  const partial = join(dirname(note), ".unfinished.tmp");
  const moved = units.filter(({ aside }) => aside).map(({ dest, target, aside, keep, previous, carry }) => ({ dest, target, aside, keep, previous, carry }));
  await fs.writeFile(partial, JSON.stringify({ id, pid: process.pid, startedAt: Date.now(), units: moved }), { mode: 0o600 });
  await hashAndSync(fs, partial);
  await withWinRetry(() => fs.rename(partial, note));
  await fsyncDir(fs, dirname(note));
}

/**
 * Undo a restore of this module that was killed while it moved folders: the
 * replaced folders go back to their places, with the links and media that had
 * left them already. What the killed restore had put there is kept next to them,
 * a gateway may have written to it. Can be killed itself and run again.
 * `restoreSnapshot` calls it. Who looks for the live folders before that calls it first.
 * Refuses while that restore still runs, and after a killed `restore-snapshot.sh`,
 * which only that script can finish.
 * @param {{stateDir: string, snapshotsDir?: string, fsImpl?: typeof nodeFs}} opts
 * @returns {Promise<{id: string, restored: string[], kept: string[]}|null>} null when no restore is unfinished
 */
export async function undoUnfinishedRestore({ stateDir, snapshotsDir, fsImpl }) {
  const fs = fsImpl ?? nodeFs;
  const stateAbs = resolve(stateDir);
  const note = unfinishedNote(stateAbs, snapshotsDir);
  let done = null;
  if (await exists(fs, note)) {
    let plan;
    try {
      plan = JSON.parse(await fs.readFile(note, "utf8"));
      if (!Array.isArray(plan?.units)) throw new SyntaxError("no folders named");
    } catch (e) {
      throw new SnapshotError("unfinished-restore", `An earlier restore did not finish, and its note ${note} is unreadable (${e?.message ?? String(e)}). What was there before it is in the .pre-restore- folders next to the store. Put them back by hand and remove the note`);
    }
    // After a reboot, and in a container, the number may belong to another process.
    const sameBoot = plan.startedAt > Date.now() - uptime() * 1000;
    if (sameBoot && plan.pid !== process.pid && Number.isInteger(plan.pid) && isPidAlive(plan.pid)) {
      throw new SnapshotError("unfinished-restore", `Another restore still runs (process ${plan.pid}). If that process is no restore, remove "pid" from ${note}`);
    }
    done = { id: plan.id, restored: [], kept: [] };
    for (const unit of [...plan.units].reverse()) await undoUnit(fs, unit, done);
    for (const { target } of plan.units) await fsyncDir(fs, dirname(target));
    await fs.rm(note, { force: true });
  }
  if (await exists(fs, join(stateAbs, ".snapshots", UNFINISHED_NAME))) {
    throw new SnapshotError("unfinished-restore", "A restore with scripts/restore-snapshot.sh did not finish. Run that script again first, it knows where the previous state is");
  }
  return done;
}

async function undoUnit(fs, { dest, target, aside, keep, previous, carry }, done) {
  // Without this folder the live one never left its place.
  if (!(await exists(fs, aside))) return;
  const move = (from, to) => withWinRetry(() => fs.rename(from, to));
  if (await exists(fs, target)) {
    // Not in its old folder any more: it was carried over.
    for (const name of carry) {
      const [from, to] = [join(target, name), join(aside, name)];
      if ((await isTaken(fs, dirname(to))) && !(await isTaken(fs, to)) && (await exists(fs, from))) await move(from, to);
    }
    // The copy got the live receipts at once, and may have newer ones by now.
    if (dest === "store" && (await isTaken(fs, dirname(join(aside, RECEIPTS_DIR))))) await keepGeneratedReceipts({ from: target, to: aside, fsImpl: fs });
    const kept = await freePath(fs, `${aside}-unfinished`);
    if (!keep) {
      await move(target, kept);
      done.kept.push(kept);
    } else {
      const stays = async (name) => keep.includes(name) || RESTORE_STAGING_RE.test(name) || (previous.includes(name) && !(await exists(fs, join(aside, name))));
      const put = [];
      for (const name of await fs.readdir(target)) if (!(await stays(name))) put.push(name);
      if (put.length > 0) {
        await fs.mkdir(kept, { mode: PRIVATE_MODE });
        for (const name of put) {
          await move(join(target, name), join(kept, name));
          // A side file of `<stateDir>/memory` that was kept a moment ago.
          done.kept = done.kept.map((path) => (path === join(target, name) ? join(kept, name) : path));
        }
        done.kept.push(kept);
      }
    }
  }
  if (keep) {
    for (const name of await fs.readdir(aside)) await move(join(aside, name), join(target, name));
    await fs.rmdir(aside);
  } else {
    await move(aside, target);
  }
  done.restored.push(target);
}

/** Move the staged folder in and the live one aside. Every rename is noted in `moves` as soon as it is done. */
async function swapIn(fs, unit, moves) {
  const { target, staged, keep } = unit;
  if (unit.missing) return moveMissing(fs, staged, target, unit.missing.names, moves);
  const move = async (from, to) => {
    await withWinRetry(() => fs.rename(from, to));
    moves.push([from, to]);
  };
  if (unit.live) {
    const { aside } = unit;
    if (keep) await fs.mkdir(aside, { mode: PRIVATE_MODE });
    unit.preRestorePath = aside;
    if (keep) {
      for (const name of unit.previous) await move(join(target, name), join(aside, name));
    } else {
      await move(target, aside);
    }
  }
  if (unit.live && keep) for (const name of await fs.readdir(staged)) await move(join(staged, name), join(target, name));
  else await move(staged, target);
}

/** Take the noted renames back. Throws when the previous state cannot be restored completely. */
async function undoMoves(fs, units, moves, cause) {
  try {
    for (const [from, to] of moves.reverse()) await withWinRetry(() => fs.rename(to, from));
    for (const { keep, preRestorePath } of units) if (keep && preRestorePath) await fs.rmdir(preRestorePath);
  } catch (rollbackError) {
    const aside = units.map((unit) => unit.preRestorePath).filter(Boolean);
    const err = new Error(
      `restore failed (${cause?.message ?? String(cause)}) and moving the previous store back failed too (${rollbackError?.message ?? String(rollbackError)}); the previous store is at ${aside.join(", ")}`,
      { cause },
    );
    err.name = "RestoreRollbackError";
    Object.assign(err, { rollbackError, preRestorePath: aside[0] });
    throw err;
  }
}

/** Relative paths of all symbolic links below `dir`, without the entries of `dir` named in `skip`. */
async function listLinks(fs, dir, skip = [], base = dir, acc = []) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    if (skip.includes(e.name)) continue;
    if (e.isSymbolicLink()) acc.push(relative(base, join(dir, e.name)));
    else if (e.isDirectory()) await listLinks(fs, join(dir, e.name), [], base, acc);
  }
  return acc;
}

/**
 * Let the staged copies have the links of the live folders while the deletions
 * are applied: an agent or namespace may be a link to another folder. Each one
 * leads to the copy of its target, never into the live store. One to a folder
 * that is not restored is left out. The caller removes them before the swap.
 * A snapshot holds files only, so the folder around a link may be missing.
 * @returns {Promise<string[]>} The links created
 */
async function addStagedLinks(fs, units) {
  const folders = [];
  for (const unit of units) if (unit.live && !unit.memoryFile) folders.push({ ...unit, real: await fs.realpath(unit.target) });
  const added = [];
  for (const { target, staged, keep } of folders) {
    const copier = new Copier(fs, staged, null, { live: target });
    for (const name of await listLinks(fs, target, keep ?? undefined)) {
      const link = join(staged, name);
      if (await isTaken(fs, link)) continue;
      const real = await realOrSelf(fs, join(target, name));
      const folder = folders.find((candidate) => isWithin(real, candidate.real));
      const copy = folder && join(folder.staged, relative(folder.real, real));
      // LanceDB and the pools are folders. A dangling link stays out as well.
      if (!copy || copy === link || !(await fs.stat(copy).catch((e) => {
        if (e?.code === "ENOENT" || e?.code === "ENOTDIR") return null;
        throw e;
      }))?.isDirectory()) continue;
      await copier.mkdir(dirname(link));
      await fs.symlink(copy, link, "junction");
      added.push(link);
    }
  }
  return added;
}

/** Digests that prove which vault files the plugin wrote, see `generatedReceipt` in lib/obsidian/record-writer.js. */
const RECEIPTS_DIR = join(".plur1bus-authority", "generated");
const RECEIPT_RE = /^[0-9a-f]{64}$/;

/**
 * Keep the live receipts of a store that is replaced. They describe the files
 * in the vaults, which a restore leaves alone: older receipts would make the
 * plugin take its own files for edited ones. Those of the snapshot only fill
 * gaps. A vault that is restored as well brings the receipts of its files along.
 * @param {{from: string, to: string, vault?: {path: string, previous: string}|null, fsImpl?: typeof nodeFs}} opts
 *   `from` is the replaced store, `to` the restored one, `vault.previous` the copy of the replaced vault
 * @returns {Promise<number>} Receipts kept
 */
export async function keepGeneratedReceipts({ from, to, vault = null, fsImpl }) {
  const fs = fsImpl ?? nodeFs;
  const source = join(from, RECEIPTS_DIR);
  // Behind a link they are not replaced.
  if (!(await isTaken(fs, source)) || (await fs.realpath(source)) !== join(await fs.realpath(from), RECEIPTS_DIR)) return 0;
  const restored = new Set();
  if (vault) {
    const root = await realOrSelf(fs, vault.path);
    for (const dir of [vault.path, vault.previous]) {
      if (!(await exists(fs, dir))) continue;
      for (const file of await listTree(fs, dir)) restored.add(createHash("sha256").update(join(root, relative(dir, file))).digest("hex"));
    }
  }
  const copier = new Copier(fs, to, null, { live: from });
  let kept = 0;
  for (const e of await fs.readdir(source, { withFileTypes: true })) {
    if (!e.isFile() || !RECEIPT_RE.test(e.name) || restored.has(e.name)) continue;
    await copier.copyFile(join(source, e.name), join(to, RECEIPTS_DIR, e.name));
    kept += 1;
  }
  return kept;
}

const parsed = (line) => {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
};

/** Each line with the time of its record. One without a time counts as old as the line before it. */
function timed(lines) {
  let last = -Infinity;
  return lines.map((line) => {
    const record = parsed(line);
    const time = new Date(record?.at ?? record?.deletedAt ?? NaN).getTime();
    if (!Number.isNaN(time)) last = time;
    return { line, time: last };
  });
}

/**
 * The longest common subsequence of two files as pairs of positions. An equal
 * line can stand in a file twice on purpose, so a set of lines would not do.
 */
function commonLines(a, b) {
  const positions = Map.groupBy(b.keys(), (index) => b[index].line);
  const ends = [];
  for (const [i, { line }] of a.entries()) {
    for (const j of (positions.get(line) ?? []).toReversed()) {
      // Searched from the end: that is where the next line of a file in order belongs.
      const at = ends.findLastIndex((end) => end.j < j) + 1;
      ends[at] = { i, j, before: ends[at - 1] };
    }
  }
  const pairs = [];
  for (let end = ends.at(-1); end; end = end.before) pairs.push(end);
  return pairs.reverse();
}

/** Both files in one by time, each in its own order. The saved line goes first when the times are equal. */
function mergeRecords(saved, live) {
  const merged = [];
  let i = 0;
  let j = 0;
  for (const next of [...commonLines(saved, live), { i: saved.length, j: live.length }]) {
    while (i < next.i || j < next.j) {
      merged.push(j >= next.j || (i < next.i && saved[i].time <= live[j].time) ? saved[i++] : live[j++]);
    }
    if (i < saved.length) merged.push(saved[i]);
    i += 1;
    j += 1;
  }
  return merged.map(({ line }) => line);
}

/**
 * Put back the deletion records that the live registry does not hold: its file
 * is gone, `repair-tombstones.mjs` wrote a new one with what it could prove, or
 * it is older than the snapshot. The last record of a card decides, so they go
 * in by time. Lines the reader would refuse stay out, one of them would stop
 * the restore and block every capture of the agent.
 * @param {{from: string, to: string, isRecord?: (name: string, record: object) => boolean, fsImpl?: typeof nodeFs}} opts Registry in the
 *   snapshot and the live one. `isRecord` is `isRegistryRecord` of lib/tombstone.js, without it any JSON counts
 * @returns {Promise<{restored: string[], skipped: Array<{name: string, lines: number}>}>} Files that got records, and lines left out
 */
export async function addMissingRecords({ from, to: registry, isRecord = () => true, fsImpl }) {
  const fs = fsImpl ?? nodeFs;
  const restored = [];
  const skipped = [];
  for (const name of await deletionRecords(fs, from)) {
    const live = join(registry, name);
    const isLive = await exists(fs, live);
    const current = isLive ? (await fs.readFile(live, "utf8")).split("\n") : [];
    // An append that was cut off stays the last line, the reader repairs it.
    const torn = current.length > 0 && parsed(current.at(-1)) === undefined ? current.pop() : "";
    const known = new Set(current);
    const all = (await fs.readFile(join(from, name), "utf8")).split("\n").filter((line) => line.trim());
    const saved = all.filter((line) => {
      if (known.has(line)) return true;
      const record = parsed(line);
      return record !== undefined && isRecord(name, record);
    });
    if (saved.length < all.length) skipped.push({ name, lines: all.length - saved.length });
    const kept = current.filter((line) => line.trim());
    const lines = mergeRecords(timed(saved), timed(kept));
    if (lines.length === kept.length) continue;
    await fs.mkdir(registry, { recursive: true });
    const partial = `${live}.restore-${process.pid}`;
    try {
      // The copy brings the rights of the file.
      await fs.copyFile(isLive ? live : join(from, name), partial);
      await fs.writeFile(partial, `${lines.join("\n")}\n${torn}`);
      await hashAndSync(fs, partial);
      await withWinRetry(() => fs.rename(partial, live));
    } catch (e) {
      try { await fs.rm(partial, { force: true }); } catch (cleanupError) { e.cleanupError = cleanupError; }
      throw e;
    }
    restored.push(name);
  }
  return { restored, skipped };
}

/**
 * Name the lines `addMissingRecords` left out.
 * @param {{name: string, lines: number}} entry
 * @returns {string}
 */
export const describeSkippedRecords = ({ name, lines }) =>
  `${lines} damaged or unknown lines of ${name} in the snapshot are no deletion records, they were left out`;

/**
 * Restore the store from a snapshot: verify, stage a copy next to it (`.plur1bus.restore-<pid>-0`),
 * move the current store to `<baseDbPath>.pre-restore-<ts>` (kept: only an explicit purge
 * deletes it, HM1-R-F2), move the staged copy in. Needs free space
 * of at least 1.1 x the store bytes next to the store (`insufficient-disk`).
 * The other folders of the snapshot (`places`) go the same way, all together or none. A live folder the snapshot does not hold stays as it is.
 * If moving the staged copy in fails and moving the old store back fails too,
 * the error thrown has `name` "RestoreRollbackError", `cause` (the first
 * error), `rollbackError`, and `preRestorePath` (where the old store now is).
 * That, and a restore that is killed between the renames, is undone by the next one, see `undoUnfinishedRestore`.
 * A snapshot taken with `excludeStoreNames` has no copy of those entries: they are moved from the previous store into the restored one, never lost
 * (`carriedOver`; an entry that cannot be moved stays in `preRestorePath` and is listed in `carryOverFailed`). The same goes for symbolic links,
 * a link whose place the snapshot fills stays there and is listed in `linksReplaced`.
 * Restored folders get the rights of the live ones, else those they had in the snapshot. Pools and media are for the owner alone.
 * On Windows only the caller can set that: `securePools` gets every restored pool folder.
 * A live media space that the snapshot neither holds nor names as left out goes aside with the store, `mediaMovedAside` names its entries.
 * The live receipts of generated vault files stay, see `keepGeneratedReceipts`.
 * `registryRoot` is the store root whose deletions apply, `baseDbPath` by default. The caller sets `writerOnly` when
 * `baseDbPath` is the writer directory below it: two paths can name the same directory, so their text decides nothing.
 * The deletion registry is not restored. Only records that are missing there come from the snapshot, see `addMissingRecords` (`registryRestored`,
 * and `registrySkipped` for lines that are no records). `isRecord` is passed on to it.
 * `deletionsWithoutTable` names agents with recorded deletions that have no table in the restored store,
 * `deletionsUnverified` cards whose `/forget` never reported its outcome and was repeated because the replaced store does not show it.
 * `live` describes the configured store that `baseDbPath` names, see `createSnapshot`. It says where the places belong.
 * `memoryFiles` also returns the side files in `<stateDir>/memory`, with the rest or not at all. The caller sets it when the store is the one they
 * belong to. `run-state.json` and `merge-proposals.jsonl` are replaced and the live ones kept like the store, the archive is only added to, see
 * `addMissingFiles`. The result names them in `memoryFiles`, and in `memoryFilesKept` the live ones the snapshot does not hold.
 * @param {{stateDir: string, baseDbPath: string, id: string, fsImpl?: typeof nodeFs, snapshotsDir?: string, registryRoot?: string, writerOnly?: boolean, reconcileDeletions?: Function, isRecord?: (name: string, record: object) => boolean, live?: {places: Array<{key: string, path: string}>}|null, memoryFiles?: boolean, securePools?: (dir: string) => unknown}} opts
 * @returns {Promise<{id: string, baseDbPath: string, preRestorePath: string | null, files: number, bytes: number, memoryFiles?: Array<{path: string, preRestorePath: string|null}|{path: string, added: number, present: number}>, memoryFilesKept?: string[], places?: Array<{key: string, path: string, preRestorePath: string|null}>, registryRestored?: string[], registrySkipped?: Array<{name: string, lines: number}>, carriedOver?: string[], carryOverFailed?: string[], linksReplaced?: string[], mediaMovedAside?: string[], deletionsWithoutTable?: Array<{agent: string, deletions: number}>, deletionsUnverified?: Array<{agent: string, memoryId: string}>}>}
 */
export async function restoreSnapshot({ stateDir, baseDbPath, id, fsImpl, snapshotsDir, registryRoot, writerOnly = false, reconcileDeletions, isRecord, live = null, memoryFiles = Boolean(live), securePools }) {
  const fs = fsImpl ?? nodeFs;
  const safeBase = () => assertSafeBase(fs, stateDir, baseDbPath, snapshotsDir, Boolean(live));
  await safeBase();
  const { dir, manifest } = await readSnapshotManifest({ stateDir, id, snapshotsDir, fsImpl });
  await verifySnapshot({ dir });
  await undoUnfinishedRestore({ stateDir, snapshotsDir, fsImpl });
  const { stateAbs, baseAbs, foreign } = await safeBase();

  const current = await resolveSource(fs, baseAbs);
  const target = current ? current.path : baseAbs;
  const units = [{ dest: "store", target, live: Boolean(current), staging: join(dirname(target), `.plur1bus.restore-${process.pid}-0`), keep: foreign }];
  for (const { key, path } of Array.isArray(manifest.places) ? manifest.places : []) {
    const place = live?.places.find((candidate) => candidate.key === key);
    if (!place) throw new SnapshotError("snapshot-mismatch", `the snapshot holds ${key} (${path}), which is not configured`);
    const present = await exists(fs, place.path);
    // A missing folder may lie behind a link in the store, which goes aside before the folder is moved in.
    const parent = await nearestExistingDir(fs, dirname(resolve(place.path)));
    const real = present ? await fs.realpath(place.path) : join(await fs.realpath(parent), relative(parent, resolve(place.path)));
    // Below a folder of its own the copy keeps its name, by which the deletions find a pool.
    units.push({ dest: placeDest(key), key, path: place.path, target: real, live: present, staging: join(dirname(real), `.plur1bus.restore-${process.pid}-${units.length}`), leaf: basename(place.path) });
  }
  const memoryFilesKept = [];
  for (const name of memoryFiles ? MEMORY_NAMES : []) {
    const path = join(stateAbs, "memory", name);
    const present = await exists(fs, path);
    // The copy of a store set to `<stateDir>/memory` holds them inside, as the installer saves it.
    let dest = null;
    for (const folder of foreign?.includes(name) ? ["memory", "store"] : ["memory"]) {
      if (!dest && (await exists(fs, join(dir, folder, name)))) dest = `${folder}/${name}`;
    }
    if (!dest) {
      if (present) memoryFilesKept.push(path);
      continue;
    }
    const real = present ? await fs.realpath(path) : path;
    units.push({ dest, memoryFile: true, path, target: real, live: present, staging: join(dirname(real), `.plur1bus.restore-${process.pid}-${units.length}`), leaf: name });
  }
  for (const unit of units) {
    unit.staged = unit.leaf ? join(unit.staging, unit.leaf) : unit.staging;
    // The store is named as configured, the staging folder by its real path.
    if (units[0].keep && (await realOrSelf(fs, dirname(unit.staging))) === (await realOrSelf(fs, target))) units[0].keep.push(basename(unit.staging));
  }
  // A killed restore leaves copies in which the deletions may not be applied yet.
  for (const folder of new Set(units.map(({ staging }) => dirname(staging)))) await sweepStaleStaging(fs, folder, RESTORE_STAGING_RE);
  await assertRestoreSpace(fs, units, manifest.files);

  const cleanUp = async () => {
    for (const { staging } of units) await removeTree(fs, staging);
  };
  await cleanUp();
  try {
    for (const unit of units) {
      const { dest, staging, staged } = unit;
      const source = join(dir, ...dest.split("/"));
      if (unit.memoryFile) {
        const isArchive = unit.leaf === ARCHIVE_NAME;
        if (isArchive) unit.missing = await stageMissing(fs, source, unit.target, staged);
        else await new Copier(fs, staging).copyFile(source, staged);
        const wanted = new Set(isArchive ? unit.missing.names.map((name) => `${dest}/${toPosix(name)}`) : [dest]);
        await verifyTree(fs, staging, manifest.files.filter((f) => wanted.has(f?.path)), () => true, `${dirname(dest)}/`);
        continue;
      }
      if (unit.leaf) await new Copier(fs, staging).mkdir(staging);
      const copier = new Copier(fs, staged, null, { live: unit.live ? unit.target : null, saved: source, securePools });
      await copier.mkdir(staged);
      if (await exists(fs, source)) {
        const skip = new Set((unit.keep ?? []).map((name) => join(source, name)));
        for (const f of await listTree(fs, source, [], skip)) await copier.copyFile(f, join(staged, relative(source, f)));
      }
      const saved = manifest.files.filter((f) => !unit.keep?.includes(String(f?.path).split("/")[1]));
      await verifyTree(fs, staged, saved, () => true, `${dest}/`);
    }
    if (current) await keepGeneratedReceipts({ from: target, to: units[0].staged, fsImpl });
    const mediaMovedAside = [];
    for (const name of current ? MEDIA_SNAPSHOT_NAMES.filter((entry) => !manifest.excluded?.includes(entry)) : []) {
      if ((await isTaken(fs, join(target, name))) && !(await isTaken(fs, join(units[0].staged, name)))) mediaMovedAside.push(name);
    }
    // The standalone installer has no LanceDB dependency. Require its caller
    // to provide the same reconciliation as the CLI when deletions exist.
    const registry = join(dirname(registryRoot || baseAbs), "_tombstones");
    const { restored: registryRestored, skipped: registrySkipped } = await addMissingRecords({ from: join(dir, REGISTRY_DEST), to: registry, isRecord, fsImpl });
    let deletionsWithoutTable = [];
    let deletionsUnverified = [];
    if ((await deletionRecords(fs, registry)).length > 0) {
      if (!reconcileDeletions) {
        throw new SnapshotError("reconciler-required", "The deletion registry has entries. Restore with scripts/snapshot-store.mjs or pass reconcileDeletions");
      }
      const excludedMedia = Array.isArray(manifest.excluded) ? MEDIA_SNAPSHOT_NAMES.filter(name => manifest.excluded.includes(name)) : [];
      const mediaCarriedOver = (await Promise.all(excludedMedia.map(name => exists(fs, join(target, name))))).includes(true);
      const stagedPlaces = units.filter((unit) => unit.key).map(({ staged, target: folder }) => ({ path: staged, target: folder }));
      const links = await addStagedLinks(fs, units);
      const result = await reconcileDeletions({ stateDir: stateAbs, baseDbPath: registryRoot || baseAbs, writerOnly, storePath: units[0].staged, stagedPlaces, mediaCarriedOver, takenAt: Date.parse(manifest.createdAt), apply: true });
      if (result?.ok !== true) throw new SnapshotError("reconciliation-failed", `Tombstone reconciliation incomplete${reconciliationDetail(result?.report)}`);
      for (const link of links) await fs.unlink(link);
      deletionsWithoutTable = result.report?.withoutTable ?? [];
      deletionsUnverified = result.report?.unverified ?? [];
    }
    for (const { staging } of units) await fsyncDir(fs, staging);

    const stamp = utcStamp(Date.now());
    for (const unit of units) {
      if (!unit.live || unit.missing) continue;
      unit.aside = await freePath(fs, `${unit.target}.pre-restore-${stamp}`);
      if (unit.keep) unit.previous = (await fs.readdir(unit.target)).filter((name) => !unit.keep.includes(name));
      unit.links = unit.memoryFile ? [] : await listLinks(fs, unit.target, unit.keep ?? undefined);
      const leftOut = unit.key || unit.memoryFile || !Array.isArray(manifest.excluded) ? [] : normalizeExcludedNames(manifest.excluded);
      unit.carry = [];
      for (const name of [...leftOut, ...unit.links]) if (await exists(fs, join(unit.target, name))) unit.carry.push(name);
    }
    const note = unfinishedNote(stateAbs, snapshotsDir);
    await noteUnfinished(fs, note, id, units);
    const moves = [];
    try {
      for (const unit of units) await swapIn(fs, unit, moves);
    } catch (e) {
      await undoMoves(fs, units, moves, e);
      await fs.rm(note, { force: true });
      throw e;
    }
    for (const unit of units) await fsyncDir(fs, dirname(unit.target));
    const carriedOver = [];
    const carryOverFailed = [];
    const linksReplaced = [];
    for (const { key, target: folder, preRestorePath, memoryFile, links, carry } of units) {
      if (!preRestorePath || memoryFile) continue;
      const copier = new Copier(fs, folder, null, { live: preRestorePath });
      for (const name of carry) {
        const from = join(preRestorePath, name);
        const to = join(folder, name);
        if (!(await exists(fs, from))) continue;
        const label = key ? `${key}/${name}` : name;
        if (await isTaken(fs, to)) {
          if (links.includes(name)) linksReplaced.push(label);
          continue;
        }
        try {
          // The snapshot does not hold a folder that has only links in it.
          await copier.mkdir(dirname(to));
          await withWinRetry(() => fs.rename(from, to));
          carriedOver.push(label);
        } catch {
          carryOverFailed.push(label); // stays in the previous store, which is kept; the result names it
        }
      }
    }
    await fs.rm(note, { force: true });
    // A media space behind a link has just come back.
    const movedAside = mediaMovedAside.filter((name) => !carriedOver.includes(name));
    const [{ preRestorePath = null }, ...rest] = units;
    const others = rest.filter((unit) => unit.key);
    const restoredFiles = rest.filter((unit) => unit.memoryFile).map(({ path, missing, preRestorePath: aside = null }) => (
      missing ? { path, added: missing.names.length, present: missing.present } : { path, preRestorePath: aside }));
    return {
      id, baseDbPath: baseAbs, preRestorePath, files: manifest.files.length, bytes: Number(manifest.bytes) || 0,
      ...(others.length > 0 ? { places: others.map((unit) => ({ key: unit.key, path: unit.path, preRestorePath: unit.preRestorePath ?? null })) } : {}),
      ...(restoredFiles.length > 0 ? { memoryFiles: restoredFiles } : {}),
      ...(memoryFilesKept.length > 0 ? { memoryFilesKept } : {}),
      ...(registryRestored.length > 0 ? { registryRestored } : {}),
      ...(registrySkipped.length > 0 ? { registrySkipped } : {}),
      ...(carriedOver.length > 0 ? { carriedOver } : {}),
      ...(carryOverFailed.length > 0 ? { carryOverFailed } : {}),
      ...(linksReplaced.length > 0 ? { linksReplaced } : {}),
      ...(movedAside.length > 0 ? { mediaMovedAside: movedAside } : {}),
      ...(deletionsWithoutTable.length > 0 ? { deletionsWithoutTable } : {}),
      ...(deletionsUnverified.length > 0 ? { deletionsUnverified } : {}),
    };
  } finally {
    await cleanUp();
  }
}

/**
 * Remove the oldest Node snapshots beyond `maxKeep`; legacy tarballs are never touched.
 * @param {{stateDir: string, maxKeep?: number, snapshotsDir?: string}} opts
 * @returns {Promise<string[]>} removed snapshot ids
 */
export async function pruneSnapshots({ stateDir, maxKeep = MAX_SNAPSHOTS, snapshotsDir }) {
  assertMaxKeep(maxKeep);
  const stateAbs = resolve(stateDir);
  await sweepStaleStaging(nodeFs, snapshotsRoot(stateAbs, snapshotsDir));
  return pruneInternal(nodeFs, stateAbs, maxKeep, null, snapshotsDir);
}

function assertMaxKeep(maxKeep) {
  if (!Number.isInteger(maxKeep) || maxKeep < 1) throw new RangeError(`maxKeep must be an integer >= 1, got ${maxKeep}`);
}

async function pruneInternal(fs, stateAbs, maxKeep, protectId, snapshotsDir) {
  assertMaxKeep(maxKeep);
  const node = (await listInternal(fs, stateAbs, snapshotsDir)).filter((s) => s.kind === "snapshot");
  const keep = new Set(node.slice(0, maxKeep).map((s) => s.id));
  if (protectId) keep.add(protectId);
  const removed = [];
  const root = snapshotsRoot(stateAbs, snapshotsDir);
  for (const s of node) {
    if (keep.has(s.id) || removed.length >= node.length - maxKeep) continue;
    await removeTree(fs, join(root, s.id));
    removed.push(s.id);
  }
  return removed;
}
