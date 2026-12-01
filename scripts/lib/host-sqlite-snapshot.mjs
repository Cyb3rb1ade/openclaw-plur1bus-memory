import { createReadStream, createWriteStream, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname } from "node:path";
import * as sqlite from "node:sqlite";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { resolveInside } from "../../lib/sql-safety.js";

/** An operator-facing failure while taking a host SQLite snapshot. */
export class HostSqliteSnapshotError extends Error {}

function transcriptStamp(path, wal) {
  const walStat = statSync(wal, { bigint: true, throwIfNoEntry: false });
  const mainStat = statSync(path, { bigint: true });
  const stamp = (stat) => stat && [stat.ino, stat.dev, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
  return { key: `${stamp(mainStat)}|${stamp(walStat)}`, hasWal: (walStat?.size ?? 0n) > 32n };
}

function openImmutableTranscript(path) {
  const uri = pathToFileURL(path);
  uri.searchParams.set("immutable", "1");
  return new sqlite.DatabaseSync(uri, { readOnly: true });
}

async function backupTranscript(path, snapshot) {
  writeFileSync(snapshot, "", { flag: "wx", mode: 0o600 });
  const source = new sqlite.DatabaseSync(path, { readOnly: true, timeout: 0 });
  try {
    // Take the read lock up front so a busy source fails here and writes
    // from another connection cannot restart the backup.
    source.exec("BEGIN");
    const dataVersion = source.prepare("PRAGMA data_version");
    const before = dataVersion.get().data_version;
    await sqlite.backup(source, snapshot);
    source.exec("ROLLBACK");
    return dataVersion.get().data_version === before;
  } finally {
    source.close();
  }
}

async function withWalSnapshot(path, wal, agentId, read, tempPrefix) {
  if (typeof sqlite.backup !== "function") {
    throw new HostSqliteSnapshotError(`transcript for ${agentId} has WAL data; use Node with node:sqlite.backup, or stop the gateway and use a checkpointed transcript`);
  }
  const useLiveSource = process.platform === "win32";
  if (useLiveSource) resolveInside(dirname(path), `${basename(path)}-shm`);
  const root = tmpdir();
  const dir = mkdtempSync(resolveInside(root, tempPrefix));
  try {
    const stage = resolveInside(dir, "source.sqlite");
    const stageWal = resolveInside(dir, "source.sqlite-wal");
    let snapshot = resolveInside(dir, "snapshot.sqlite");
    let stable = false;
    for (let attempt = 0; attempt < 3 && !stable; attempt++) {
      const before = useLiveSource ? null : transcriptStamp(path, wal);
      try {
        if (useLiveSource) {
          // Windows enforces SQLite's file locks during raw reads.
          snapshot = resolveInside(dir, `snapshot-${attempt}.sqlite`);
          stable = await backupTranscript(path, snapshot);
          continue;
        }
        // Stage DB and WAL so SQLite cannot update the live SHM.
        await pipeline(createReadStream(path), createWriteStream(stage, { mode: 0o600 }));
        if (before.hasWal) {
          await pipeline(createReadStream(wal), createWriteStream(stageWal, { mode: 0o600 }));
        } else {
          rmSync(stageWal, { force: true });
        }
      } catch (error) {
        if (useLiveSource) {
          const sqliteCode = error.errcode & 0xff; // SQLITE_BUSY / SQLITE_LOCKED, including extended codes.
          if (sqliteCode === 5 || sqliteCode === 6 || error.code === "EBUSY" || error.code === "EPERM") continue;
          throw error;
        }
        if (error.code !== "ENOENT" || transcriptStamp(path, wal).key === before.key) throw error;
        continue;
      }
      stable = transcriptStamp(path, wal).key === before.key;
    }
    if (!stable && useLiveSource) {
      throw new HostSqliteSnapshotError(`Transkript ist gesperrt oder ändert sich (${agentId}). Gateway stoppen oder Transkript checkpointen.`);
    }
    if (!stable) throw new HostSqliteSnapshotError(`transcript for ${agentId} kept changing during WAL snapshot; retry or use a checkpointed transcript`);
    if (!useLiveSource) await backupTranscript(stage, snapshot);
    const db = openImmutableTranscript(snapshot);
    try {
      return read(db);
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Read an existing host DB without opening the live WAL with SQLite on Unix.
 * @param {string} path validated host DB path
 * @param {string} label agent or database label for diagnostics
 * @param {(db: sqlite.DatabaseSync, mode: string) => unknown} read synchronous reader
 * @param {{copyCheckpointed?: boolean, tempPrefix?: string}} [opts] copy policy and staging directory prefix
 * @returns {Promise<unknown>}
 */
export async function withHostSqliteSnapshot(path, label, read, { copyCheckpointed = false, tempPrefix = "plur1bus-host-sqlite-" } = {}) {
  const wal = resolveInside(dirname(path), `${basename(path)}-wal`);
  const before = transcriptStamp(path, wal);
  if (before.hasWal || copyCheckpointed) {
    return withWalSnapshot(path, wal, label, (db) => read(db, before.hasWal ? "wal-backup" : "sqlite-backup"), tempPrefix);
  }
  const db = openImmutableTranscript(path);
  try {
    const result = read(db, "immutable");
    if (transcriptStamp(path, wal).key !== before.key) throw new HostSqliteSnapshotError(`transcript for ${label} changed while reading`);
    return result;
  } finally {
    db.close();
  }
}
