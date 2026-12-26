/**
 * engine/memory-ops/rebind-ledger.js — sidecar JSONL for `memory.rebind`
 * (contract 1.12.0). One file per apply at `{baseDbPath}/_rebinds/<rebindId>.jsonl`.
 *
 * The sidecar is the source of truth for resume and unbind. Identity keys
 * appear only as hashed principals. Append is fsynced; a torn last line is
 * truncated to the last complete newline before the next write. A file with
 * no newline is quarantined, never truncated to empty.
 *
 * N:1 is engine-wide: `_rebinds/by-identity/<sha256(fromOwner)>.json` plus
 * applied sidecar headers. Writers take `_rebinds/.lock` through
 * `tryAcquireOwnedLock` (nonce, rename-aside release, liveness-aware stale).
 */

import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fstatSync, fsyncSync, ftruncateSync,
  mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync,
  unlinkSync, writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeFileAtomicSync } from "../../lib/atomic-file.js";
import { tryAcquireOwnedLock } from "../../lib/registry-lock.js";
import { resolveInside, safeUuid } from "../../lib/sql-safety.js";
import { waitForTimeoutSettlement } from "../../lib/with-timeout.js";
import { memoryOpError } from "./errors.js";

export const REBIND_LEDGER_VERSION = 1;
/** Live holder is not reaped until age > staleMs AND (pid dead OR age > 10 × staleMs). */
export const REBIND_LOCK_STALE_MS = 60_000;
export const REBIND_LOCK_WAIT_MS = 20_000;

/**
 * @param {string} baseDbPath
 * @returns {string}
 */
export function rebindsRoot(baseDbPath) {
  return join(baseDbPath, "_rebinds");
}

/**
 * @param {string} baseDbPath
 * @param {string} rebindId
 * @returns {string}
 */
export function rebindLedgerPath(baseDbPath, rebindId) {
  return resolveInside(baseDbPath, "_rebinds", `${safeUuid(rebindId)}.jsonl`);
}

/**
 * @param {string} fromOwner
 * @returns {string}
 */
export function identityClaimFileName(fromOwner) {
  return `${createHash("sha256").update(String(fromOwner)).digest("hex")}.json`;
}

/**
 * @param {string} baseDbPath
 * @returns {string}
 */
export function rebindLockPath(baseDbPath) {
  return join(rebindsRoot(baseDbPath), ".lock");
}

/**
 * fsync a directory so a newly created name survives a crash. No-op on
 * Windows, where directory descriptors cannot be synced.
 * @param {string} dir
 */
export function fsyncParentDirectory(dir) {
  if (process.platform === "win32") return;
  let fd;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Some filesystems refuse directory fsync; the file fsync still ran.
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function parseLine(line) {
  const parsed = JSON.parse(line);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (parsed.v !== REBIND_LEDGER_VERSION) return null;
  if (typeof parsed.kind !== "string") return null;
  return parsed;
}

function ledgerCorrupt() {
  const err = new Error("rebind ledger has no complete line");
  err.code = "LEDGER_CORRUPT";
  return err;
}

/**
 * Drop a torn last line (no terminating newline) by truncating to the last
 * complete newline, scanning backwards in 64 KiB chunks. A file that already
 * ends in newline is left alone. A non-empty file with no newline is not
 * truncated to 0: the caller quarantines it.
 * @param {number} fd
 */
export function repairTornLastLine(fd) {
  const { size } = fstatSync(fd);
  if (size <= 0) return;
  const lastByte = Buffer.alloc(1);
  readSync(fd, lastByte, 0, 1, size - 1);
  if (lastByte[0] === 0x0a) return;
  const chunkSize = 64 * 1024;
  let pos = size;
  let nl = -1;
  while (pos > 0) {
    const start = Math.max(0, pos - chunkSize);
    const len = pos - start;
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, start);
    for (let i = n - 1; i >= 0; i--) {
      if (buf[i] === 0x0a) {
        nl = start + i;
        break;
      }
    }
    if (nl >= 0) break;
    pos = start;
  }
  if (nl < 0) throw ledgerCorrupt();
  ftruncateSync(fd, nl + 1);
}

/**
 * @param {string} path
 * @param {number} [ts]
 * @returns {string}
 */
export function quarantineLedgerPath(path, ts = Date.now()) {
  return `${path}.corrupt-${ts}`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {{baseDbPath: string, logger?: object, fsyncParent?: (dir: string) => void, clock?: () => number}} deps
 */
export function createRebindLedger({
  baseDbPath,
  logger,
  fsyncParent = fsyncParentDirectory,
  clock = Date.now,
  tryAcquire = tryAcquireOwnedLock,
} = {}) {
  let lockTail = Promise.resolve();
  /** @type {{path: string, nonce: string, release: () => void} | null} */
  let heldHandle = null;

  function ensureRoot() {
    const root = rebindsRoot(baseDbPath);
    if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 });
    return root;
  }

  function pathFor(rebindId) {
    ensureRoot();
    return rebindLedgerPath(baseDbPath, rebindId);
  }

  function identityClaimPath(fromOwner) {
    return resolveInside(baseDbPath, "_rebinds", "by-identity", identityClaimFileName(fromOwner));
  }

  function quarantine(path) {
    const dest = quarantineLedgerPath(path, clock());
    try {
      renameSync(path, dest);
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: quarantine failed: ${err?.code || "error"}`);
    }
  }

  function nonceStillOurs(lockPath, nonce) {
    try {
      const raw = JSON.parse(readFileSync(lockPath, "utf8"));
      return Boolean(raw && raw.nonce === nonce);
    } catch {
      return false;
    }
  }

  function assertLockHeld() {
    if (!heldHandle) return;
    if (!nonceStillOurs(heldHandle.path, heldHandle.nonce)) {
      throw memoryOpError("lock-lost", "rebind lock was lost");
    }
  }

  function appendLine(path, row) {
    assertLockHeld();
    const parent = dirname(path);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const created = !existsSync(path);
    const line = `${JSON.stringify(row)}\n`;
    let fd;
    try {
      // r+/wx, not a+: Windows rejects ftruncate on an O_APPEND handle
      // (the torn-line repair). After truncate, write at the new size.
      fd = openSync(path, created ? "wx" : "r+", 0o600);
      try {
        repairTornLastLine(fd);
      } catch (err) {
        if (err?.code === "LEDGER_CORRUPT") {
          try { closeSync(fd); } catch { /* already closed */ }
          fd = undefined;
          quarantine(path);
          throw memoryOpError("ledger-corrupt", "rebind ledger is corrupt");
        }
        throw err;
      }
      const { size } = fstatSync(fd);
      writeSync(fd, line, size);
      fsyncSync(fd);
    } catch (err) {
      if (err?.name === "MemoryOpError") throw err;
      logger?.warn?.(`memory-ops.rebind.ledger: append failed: ${err?.code || "error"}`);
      throw memoryOpError("storage", `rebind ledger write failed (${err?.code || "error"})`);
    } finally {
      if (fd !== undefined) {
        try { closeSync(fd); } catch { /* already closed */ }
      }
    }
    if (created) fsyncParent(parent);
  }

  /**
   * @param {string} rebindId
   * @returns {{header: object|null, cards: object[], reversed: boolean, path: string|null}}
   */
  function load(rebindId) {
    const cards = [];
    const seen = new Set();
    let header = null;
    let reversed = false;
    let path;
    try {
      path = rebindLedgerPath(baseDbPath, rebindId);
    } catch {
      return { header: null, cards, reversed: false, path: null };
    }
    if (!existsSync(path)) return { header: null, cards, reversed: false, path };
    let text;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: read failed: ${err?.code || "error"}`);
      throw memoryOpError("storage", "rebind ledger unreadable");
    }
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = parseLine(line);
        if (!row) continue;
        if (row.kind === "header") {
          header = row;
          if (row.status === "reversed") reversed = true;
          else reversed = false;
        } else if (row.kind === "reversed") {
          reversed = true;
        } else if (row.kind === "card" && typeof row.cardId === "string") {
          if (seen.has(row.cardId)) continue;
          seen.add(row.cardId);
          cards.push(row);
        }
      } catch {
        // Torn or foreign line does not hide the rest.
      }
    }
    return { header, cards, reversed, path };
  }

  /**
   * @returns {Array<{header: object, cards: object[], reversed: boolean, rebindId: string}>}
   */
  function listApplied() {
    const root = rebindsRoot(baseDbPath);
    if (!existsSync(root)) return [];
    let names;
    try {
      names = readdirSync(root);
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: list failed: ${err?.code || "error"}`);
      throw memoryOpError("storage", "rebind ledger unreadable");
    }
    const out = [];
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const id = name.slice(0, -".jsonl".length);
      try { safeUuid(id); } catch { continue; }
      const rec = load(id);
      if (!rec.header || rec.reversed) continue;
      out.push({ ...rec, rebindId: rec.header.rebindId || id });
    }
    return out;
  }

  function readClaim(fromOwner) {
    let path;
    try {
      path = identityClaimPath(fromOwner);
    } catch {
      return null;
    }
    if (!existsSync(path)) return null;
    try {
      const text = readFileSync(path, "utf8");
      // A claim ends with a newline. Without one its write never finished
      // (full disk, crash), and no sidecar was started: nothing is bound.
      if (!text.endsWith("\n")) {
        logger?.warn?.("memory-ops.rebind.ledger: unfinished identity claim ignored");
        return null;
      }
      const raw = JSON.parse(text);
      if (!raw || typeof raw !== "object" || typeof raw.toOwner !== "string") return null;
      return raw;
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: claim read failed: ${err?.code || "error"}`);
      throw memoryOpError("storage", "rebind identity claim unreadable");
    }
  }

  function writeClaim(fromOwner, toOwner) {
    assertLockHeld();
    ensureRoot();
    const dir = join(rebindsRoot(baseDbPath), "by-identity");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = identityClaimPath(fromOwner);
    const existing = existsSync(path) ? readClaim(fromOwner) : null;
    if (existing && existing.toOwner === toOwner) return;
    if (existing && existing.toOwner !== toOwner) {
      throw memoryOpError("identity-already-bound", "identity already bound");
    }
    const body = `${JSON.stringify({
      v: REBIND_LEDGER_VERSION,
      fromOwner,
      toOwner,
      createdAt: clock(),
    })}\n`;
    try {
      // Writers hold the exclusive lock, so replacing an unfinished claim is safe.
      writeFileAtomicSync(path, body, { mode: 0o600 });
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: claim write failed: ${err?.code || "error"}`);
      throw memoryOpError("storage", "rebind identity claim write failed");
    }
    fsyncParent(dirname(path));
  }

  function releaseClaimIfFree(fromOwner) {
    assertLockHeld();
    const still = listApplied().some((rec) => rec.header.fromOwner === fromOwner);
    if (still) return;
    try {
      const path = identityClaimPath(fromOwner);
      if (existsSync(path)) unlinkSync(path);
    } catch (err) {
      logger?.warn?.(`memory-ops.rebind.ledger: claim release failed: ${err?.code || "error"}`);
    }
  }

  function writeHeader(rebindId, header) {
    const path = pathFor(rebindId);
    if (existsSync(path)) {
      throw memoryOpError("conflict", "rebind ledger already exists");
    }
    appendLine(path, {
      v: REBIND_LEDGER_VERSION,
      kind: "header",
      rebindId,
      agentId: header.agentId,
      fromOwner: header.fromOwner,
      toOwner: header.toOwner,
      status: "applied",
      createdAt: header.createdAt,
    });
  }

  function appendCard(rebindId, row) {
    const path = pathFor(rebindId);
    appendLine(path, {
      v: REBIND_LEDGER_VERSION,
      kind: "card",
      rebindId,
      cardId: row.cardId,
      fromOwner: row.fromOwner,
      toOwner: row.toOwner,
      fromUpdatedAt: row.fromUpdatedAt ?? 0,
    });
  }

  function appendReversed(rebindId, reversedAt) {
    const path = pathFor(rebindId);
    appendLine(path, {
      v: REBIND_LEDGER_VERSION,
      kind: "reversed",
      rebindId,
      reversedAt,
    });
  }

  async function acquireOwnedLock() {
    const root = ensureRoot();
    const lockPath = join(root, ".lock");
    const deadline = Date.now() + REBIND_LOCK_WAIT_MS;
    for (;;) {
      let handle;
      try {
        handle = tryAcquire(lockPath, { staleMs: REBIND_LOCK_STALE_MS });
      } catch (err) {
        logger?.warn?.(`memory-ops.rebind.ledger: lock failed: ${err?.code || "error"}`);
        throw memoryOpError("storage", "rebind lock failed");
      }
      if (handle) {
        fsyncParent(root);
        return handle;
      }
      if (Date.now() >= deadline) throw memoryOpError("storage", "rebind lock timeout");
      await sleep(15);
    }
  }

  /**
   * In-process mutex, plus a cross-process owned lock when `exclusive` is
   * true (apply / unbind writes). dryRun skips the file lock so `_rebinds/`
   * is not created. Lock age uses wall-clock (`Date.now` inside
   * `tryAcquireOwnedLock`), never `host.clock`.
   * @param {{exclusive: boolean}} opts
   * @param {() => Promise<unknown>} fn
   */
  function withLock({ exclusive }, fn) {
    const run = lockTail.then(async () => {
      let handle = null;
      try {
        if (exclusive) handle = await acquireOwnedLock();
        heldHandle = handle;
        return await fn();
      } catch (err) {
        await waitForTimeoutSettlement(err);
        throw err;
      } finally {
        heldHandle = null;
        handle?.release();
      }
    });
    lockTail = run.then(() => {}, () => {});
    return run;
  }

  return {
    load,
    listApplied,
    writeHeader,
    appendCard,
    appendReversed,
    pathFor,
    readClaim,
    writeClaim,
    releaseClaimIfFree,
    assertLockHeld,
    withLock,
  };
}
