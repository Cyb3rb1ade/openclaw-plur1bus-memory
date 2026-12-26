/**
 * engine/jobs/job-ledger.js — the append-only run ledger (PR-08, spec 3.3).
 *
 * <root>/<agentId>/ledger.jsonl holds one JobRun per line;
 * <root>/<agentId>/running/<runId>.started exists exactly while a body runs.
 * A marker with no row at the next process start is a crash.
 *
 * Single-writer assumption (ADR-001): exactly one resident engine process is
 * expected per installation. `ledger.jsonl` and `running/*.started` are
 * plain files with no cross-process locking — two processes sharing the same
 * `baseDbPath` concurrently (e.g. two hosts pointed at one directory) is
 * unsupported and can produce interleaved or lost rows.
 */

import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

import { safeAgentId } from "../../lib/sql-safety.js";
import { describeError, shortHash } from "../../lib/log-redact.js";

export const LEDGER_VERSION = 1;

const DEFAULT_COMPACT_THRESHOLD = 2_000;
const DEFAULT_KEEP_RECENT_AFTERTHOUGHT = 100;
const DEFAULT_MIN_COMPACT_DROP = 200;

function indexRow(state, row) {
  if (Array.isArray(row?.keys)) {
    for (const key of row.keys) state.completedKeys.add(key);
  }
  if (Array.isArray(row?.abandonedKeys)) {
    for (const key of row.abandonedKeys) state.abandonedKeys.add(key);
  }
  if (row?.outcome === "abandoned" && Array.isArray(row?.pendingKeys)) {
    for (const key of row.pendingKeys) state.abandonedKeys.add(key);
  }
}

function isCompactableAfterthoughtRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.job !== "afterthought") return false;
  if (row.outcome !== "completed" && row.outcome !== "skipped") return false;
  if (row.llmSession === true || row.phase === "rem" || row.phase === "deep") return false;
  if (Array.isArray(row.keys) && row.keys.length > 0) return false;
  if (Array.isArray(row.pendingKeys) && row.pendingKeys.length > 0) return false;
  return true;
}

/**
 * @param {{
 *   root: string,
 *   agentId: string,
 *   logger: {warn: (m: string) => void},
 *   compactThreshold?: number,
 *   keepRecentAfterthought?: number,
 *   minCompactDrop?: number,
 * }} options
 */
export function createJobLedger({
  root,
  agentId,
  logger,
  compactThreshold = DEFAULT_COMPACT_THRESHOLD,
  keepRecentAfterthought = DEFAULT_KEEP_RECENT_AFTERTHOUGHT,
  minCompactDrop = DEFAULT_MIN_COMPACT_DROP,
}) {
  const dir = join(root, safeAgentId(agentId));
  const paths = Object.freeze({ dir, ledger: join(dir, "ledger.jsonl"), markers: join(dir, "running") });
  const markerPath = (runId) => join(paths.markers, `${runId}.started`);
  let warnedTorn = false;
  /** @type {null | { ino: number, size: number, endsWithNewline: boolean, rows: object[], unreadable: number, completedKeys: Set<string>, abandonedKeys: Set<string> }} */
  let cache = null;

  function parseChunkInto(state, text) {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line);
        if (row && typeof row === "object" && !Array.isArray(row)) {
          state.rows.push(row);
          indexRow(state, row);
        } else {
          state.unreadable += 1;
        }
      } catch {
        state.unreadable += 1;
        if (!warnedTorn) {
          warnedTorn = true;
          logger.warn(`plur1bus jobs: ignoring an unreadable line in ${paths.ledger}`);
        }
      }
    }
  }

  function fullReadIntoCache() {
    const fd = openSync(paths.ledger, "r");
    try {
      const stat = fstatSync(fd);
      const buf = readFileSync(fd);
      const state = {
        ino: stat.ino,
        size: buf.length,
        endsWithNewline: buf.length === 0 || buf[buf.length - 1] === 0x0a,
        rows: [],
        unreadable: 0,
        completedKeys: new Set(),
        abandonedKeys: new Set(),
      };
      parseChunkInto(state, buf.toString("utf8"));
      cache = state;
      return state;
    } finally {
      closeSync(fd);
    }
  }

  function loadCache() {
    let stat;
    try {
      stat = statSync(paths.ledger);
    } catch (error) {
      if (error?.code === "ENOENT") {
        cache = null;
        return null;
      }
      throw error;
    }
    if (cache && cache.ino === stat.ino) {
      if (stat.size === cache.size) return cache;
      if (stat.size > cache.size && cache.endsWithNewline) {
        const deltaLen = stat.size - cache.size;
        const fd = openSync(paths.ledger, "r");
        try {
          const buf = Buffer.allocUnsafe(deltaLen);
          let offset = 0;
          while (offset < deltaLen) {
            const bytesRead = readSync(fd, buf, offset, deltaLen - offset, cache.size + offset);
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const actual = offset === deltaLen ? buf : buf.subarray(0, offset);
          if (actual.length > 0) {
            parseChunkInto(cache, actual.toString("utf8"));
            cache.size += actual.length;
            cache.endsWithNewline = actual[actual.length - 1] === 0x0a;
          }
          return cache;
        } finally {
          closeSync(fd);
        }
      }
    }
    return fullReadIntoCache();
  }

  function compact({ force = false, keepRecent = keepRecentAfterthought } = {}) {
    const state = loadCache();
    if (!state || state.rows.length === 0) return { compacted: false, dropped: 0, kept: 0 };
    if (!force && state.rows.length < compactThreshold) {
      return { compacted: false, dropped: 0, kept: state.rows.length };
    }
    const keepCount = Math.max(0, Number.isFinite(keepRecent) ? Math.floor(keepRecent) : DEFAULT_KEEP_RECENT_AFTERTHOUGHT);
    let keptAfterthought = 0;
    const dropIndices = new Set();
    for (let i = state.rows.length - 1; i >= 0; i -= 1) {
      const row = state.rows[i];
      if (!isCompactableAfterthoughtRow(row)) continue;
      if (keptAfterthought < keepCount) {
        keptAfterthought += 1;
      } else {
        dropIndices.add(i);
      }
    }
    if (dropIndices.size === 0 || (!force && dropIndices.size < minCompactDrop)) {
      return { compacted: false, dropped: 0, kept: state.rows.length };
    }
    const keptRows = [];
    const completedKeys = new Set();
    const abandonedKeys = new Set();
    const lines = [];
    for (let i = 0; i < state.rows.length; i += 1) {
      if (dropIndices.has(i)) continue;
      const row = state.rows[i];
      keptRows.push(row);
      lines.push(JSON.stringify(row));
      indexRow({ completedKeys, abandonedKeys }, row);
    }
    const payload = lines.length > 0 ? `${lines.join("\n")}\n` : "";
    const tmpPath = join(paths.dir, `.ledger.jsonl.compact-${process.pid}-${randomUUID()}.tmp`);
    try {
      mkdirSync(paths.dir, { recursive: true });
      writeFileSync(tmpPath, payload, "utf8");
      renameSync(tmpPath, paths.ledger);
      const stat = statSync(paths.ledger);
      cache = {
        ino: stat.ino,
        size: stat.size,
        endsWithNewline: true,
        rows: keptRows,
        unreadable: 0,
        completedKeys,
        abandonedKeys,
      };
      return { compacted: true, dropped: dropIndices.size, kept: keptRows.length };
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Best-effort cleanup of temp compaction file.
      }
      logger.warn(`plur1bus jobs: ledger compaction skipped for ${shortHash(paths.ledger)}: ${describeError(error)}`);
      return { compacted: false, dropped: 0, kept: state.rows.length };
    }
  }

  return Object.freeze({
    paths,
    writeMarker(inflight) {
      mkdirSync(paths.markers, { recursive: true });
      writeFileSync(markerPath(inflight.runId), JSON.stringify({
        runId: inflight.runId,
        job: inflight.job,
        phase: inflight.phase,
        trigger: inflight.trigger,
        startedAt: inflight.startedAt,
      }), { flag: "wx" });
    },
    removeMarker(runId) {
      try {
        unlinkSync(markerPath(runId));
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
    append(row) {
      mkdirSync(paths.dir, { recursive: true });
      const line = `${JSON.stringify({ v: LEDGER_VERSION, ...row })}\n`;
      // Guard against a torn last line (a crash mid-append leaves a partial,
      // unterminated JSON fragment): checked on every append, not once per
      // ledger instance. Recovery can append a crash row for the very run
      // whose own append got torn — the fragment and the crash row would
      // otherwise land on the same physical line and both become
      // unparseable, silently losing that run from `readAll()`. The check
      // itself is one open + fstat + single-byte read, far cheaper than
      // anything else a job body does, so paying it on every append (instead
      // of caching "already terminated" per instance, which would miss a
      // tear introduced between two `createJobLedger` calls, e.g. across a
      // crash-and-restart within the same process's lifetime) is the
      // correct choice, not just the simple one.
      const fd = openSync(paths.ledger, "a+");
      let statBefore;
      let statAfter;
      try {
        statBefore = fstatSync(fd);
        if (statBefore.size > 0) {
          const lastByte = Buffer.alloc(1);
          readSync(fd, lastByte, 0, 1, statBefore.size - 1);
          if (lastByte[0] !== 0x0a) appendFileSync(fd, "\n");
        }
        appendFileSync(fd, line);
        statAfter = fstatSync(fd);
      } finally {
        closeSync(fd);
      }
      if (cache) {
        if (cache.ino === statBefore.ino && cache.size === statBefore.size) {
          const parsed = JSON.parse(line);
          cache.rows.push(parsed);
          indexRow(cache, parsed);
          cache.size = statAfter.size;
          cache.endsWithNewline = true;
        } else if (cache.ino !== statBefore.ino || statBefore.size < cache.size) {
          cache = null;
        }
      }
      if (cache && cache.rows.length >= compactThreshold) {
        compact({ force: false });
      }
    },
    compact,
    // One cached read of ledger.jsonl (validated via ino/size with byte-delta
    // parsing on external append): every non-empty line that fails JSON.parse
    // or does not parse to a plain object counts toward `unreadable` (job
    // health's unreadableLines, Task 2) — the torn-line warning itself stays
    // warn-once, unchanged from `readAll`'s prior behaviour.
    snapshot() {
      const state = loadCache();
      if (!state) {
        return { rows: [], unreadable: 0, completedKeys: new Set(), abandonedKeys: new Set() };
      }
      return {
        rows: state.rows.slice(),
        unreadable: state.unreadable,
        completedKeys: new Set(state.completedKeys),
        abandonedKeys: new Set(state.abandonedKeys),
      };
    },
    readAll() {
      return this.snapshot().rows;
    },
    orphanMarkers() {
      if (!existsSync(paths.markers)) return [];
      return readdirSync(paths.markers)
        .filter((name) => name.endsWith(".started"))
        .map((name) => {
          const runId = name.slice(0, -".started".length);
          try {
            return { ...JSON.parse(readFileSync(join(paths.markers, name), "utf8")), runId };
          } catch {
            return { runId, corrupt: true };
          }
        });
    },
  });
}
