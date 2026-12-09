import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveInside, safeAgentId, safeUuid, selectSafeUuids } from "./sql-safety.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
/** @type {Map<string, { db: DatabaseSync, dev: bigint, ino: bigint, stmts: Map<string, any> }>} */
const readOnlyHandleCache = new Map();
const MAX_CACHED_RO_HANDLES = 32;

function closeCachedReadOnlyEntry(key) {
  const entry = readOnlyHandleCache.get(key);
  if (!entry) return;
  readOnlyHandleCache.delete(key);
  try { entry.db.close(); } catch { /* ignore */ }
}

function closeCachedReadOnlyForPath(path) {
  for (const [key, entry] of [...readOnlyHandleCache.entries()]) {
    if (entry.path === path) closeCachedReadOnlyEntry(key);
  }
}

/**
 * Close all cached read-only SQLite handles. Called from the engine's resource
 * closer (gateway shutdown) and by tests before they remove a store directory:
 * an open handle blocks deleting or renaming the sidecar file on Windows
 * (EPERM/EBUSY). Handles are reopened lazily on the next read, so closing is
 * always safe.
 * @returns {void}
 */
export function closeCachedSupersessionStores() {
  for (const key of [...readOnlyHandleCache.keys()]) {
    closeCachedReadOnlyEntry(key);
  }
}

/** SHA-256 of exactly the stored memory text, including any speaker header. */
export function supersessionHash(text) {
  return createHash("sha256").update(text).digest("hex");
}

/** Storage directory, created only by the background writer. */
export function supersessionDirectory(baseDir, write = false) {
  if (!baseDir || !existsSync(baseDir)) return null;
  const dir = resolveInside(baseDir, "_supersession");
  if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
  return existsSync(dir) ? dir : null;
}

function openDatabase(dir, name, write, { create = write, timeoutMs = 0, poolReadOnly = false } = {}) {
  const path = resolveInside(dir, name);
  if (!create && !existsSync(path)) {
    closeCachedReadOnlyForPath(path);
    return null;
  }
  if (create && !existsSync(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  // bigint: NTFS file ids exceed 2^53 and neighbouring ids collapse as Numbers.
  const stats = statSync(path, { bigint: true });
  if (!stats.isFile() || (process.platform !== "win32" && (Number(stats.mode) & 0o777) !== 0o600)) {
    closeCachedReadOnlyForPath(path);
    throw Object.assign(new Error("invalid supersession sidecar permissions"), { code: "EACCES" });
  }
  if (!write && poolReadOnly) {
    const cacheKey = `${path}|${timeoutMs}`;
    const cached = readOnlyHandleCache.get(cacheKey);
    if (cached && cached.dev === stats.dev && cached.ino === stats.ino) {
      readOnlyHandleCache.delete(cacheKey);
      readOnlyHandleCache.set(cacheKey, cached);
      return { path, db: cached.db, stmts: cached.stmts, cachedReadOnly: true };
    }
    if (cached) closeCachedReadOnlyEntry(cacheKey);
    const db = new DatabaseSync(path, { readOnly: true, timeout: timeoutMs });
    const stmts = new Map();
    if (readOnlyHandleCache.size >= MAX_CACHED_RO_HANDLES) {
      const oldest = readOnlyHandleCache.keys().next().value;
      if (oldest !== undefined) closeCachedReadOnlyEntry(oldest);
    }
    readOnlyHandleCache.set(cacheKey, { path, db, dev: stats.dev, ino: stats.ino, stmts });
    return { path, db, stmts, cachedReadOnly: true };
  }
  return { path, db: new DatabaseSync(path, { readOnly: !write, timeout: timeoutMs }), stmts: new Map(), cachedReadOnly: false };
}

const HAS_BACKFILL_PROGRESS = `json_extract(progress, '$.cursor') IS NOT NULL
  OR json_extract(progress, '$.done') = 1 OR json_type(progress, '$.inventoried') IS NOT NULL`;
const ENSURE_BACKFILL_FAILURES = `CREATE TABLE IF NOT EXISTS backfill_failures (
  namespace TEXT NOT NULL, pair TEXT NOT NULL, attempts INTEGER NOT NULL,
  PRIMARY KEY (namespace, pair)
)`;

function hasTable(db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));
}

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Open one agent's append-only verdict journal and scan checkpoints.
 * The caller owns the short-lived SQLite connection.
 * @param {string} baseDir
 * @param {string} agentId
 * @param {{write?: boolean, timeoutMs?: number}} [options] SQLite lock wait in milliseconds (default 0).
 * @returns {object|null}
 */
export function openSupersessionStore(baseDir, agentId, { write = false, timeoutMs = 0 } = {}) {
  const id = safeAgentId(agentId);
  const dir = supersessionDirectory(baseDir, write);
  const opened = dir && openDatabase(dir, `agent-${id}.sqlite`, write, { timeoutMs, poolReadOnly: !write });
  if (!opened) return null;
  const { db, path, stmts, cachedReadOnly } = opened;
  const prepareCached = (sql) => {
    let stmt = stmts.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      stmts.set(sql, stmt);
    }
    return stmt;
  };
  try {
    if (write) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS verdicts (
        revision INTEGER PRIMARY KEY,
        namespace TEXT NOT NULL, older TEXT NOT NULL, newer TEXT NOT NULL,
        oldHash TEXT NOT NULL, newHash TEXT NOT NULL,
        relation TEXT NOT NULL, confidence REAL NOT NULL, model TEXT NOT NULL,
        at INTEGER NOT NULL, source TEXT NOT NULL DEFAULT 'scan'
      );
      CREATE INDEX IF NOT EXISTS verdict_pair ON verdicts (namespace, older, newer, revision DESC);
      CREATE INDEX IF NOT EXISTS verdict_newer ON verdicts (namespace, newer, older, revision DESC);
      CREATE TABLE IF NOT EXISTS cursor (
        namespace TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        namespace TEXT NOT NULL, groupId TEXT NOT NULL, PRIMARY KEY (namespace, groupId)
      );
      CREATE TABLE IF NOT EXISTS scan_origin (
        namespace TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backfill_progress (
        namespace TEXT PRIMARY KEY, progress TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS backfill_chunks (
        namespace TEXT NOT NULL, groupId TEXT NOT NULL, PRIMARY KEY (namespace, groupId)
      );
      ${ENSURE_BACKFILL_FAILURES};
      CREATE INDEX IF NOT EXISTS backfill_failures_pending ON backfill_failures (namespace, attempts, pair);
      CREATE TABLE IF NOT EXISTS scan_stats (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        checked INTEGER NOT NULL, failed INTEGER NOT NULL, ms INTEGER NOT NULL,
        skippedTables INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS scan_failures (
        source TEXT PRIMARY KEY, timeout INTEGER NOT NULL,
        provider INTEGER NOT NULL, invalid INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS row_anchors (
        namespace TEXT NOT NULL, id TEXT NOT NULL, created_at INTEGER NOT NULL,
        session_key TEXT NOT NULL, anchor TEXT NOT NULL,
        PRIMARY KEY (namespace, id, anchor)
      );
      CREATE INDEX IF NOT EXISTS row_anchors_lookup
        ON row_anchors (namespace, session_key, anchor, created_at);
      CREATE INDEX IF NOT EXISTS row_anchors_by_anchor
        ON row_anchors (namespace, anchor, created_at);
      `);
      if (!db.prepare("PRAGMA table_info(scan_stats)").all().some(column => column.name === "skippedTables")) {
        db.exec("ALTER TABLE scan_stats ADD COLUMN skippedTables INTEGER NOT NULL DEFAULT 0");
      }
      if (!db.prepare("PRAGMA table_info(verdicts)").all().some(column => column.name === "source")) {
        db.exec("ALTER TABLE verdicts ADD COLUMN source TEXT NOT NULL DEFAULT 'scan'");
      }
    }
    // Older sidecars can still be opened directly by the read-only report.
    let hasSource;
    let hasScanOrigin = write;
    let hasBackfill = write;
    let hasBackfillChunks = write;
    let hasBackfillFailures = write;
    let hasScanFailures = write;
    let hasRowAnchors = write;
    const anchorKey = (value) => typeof value === "string" && /^[a-z0-9_]{3,64}$/u.test(value) ? value : "";
    function failureCounts(source) {
      if (!(hasScanFailures ||= hasTable(db, "scan_failures"))) return undefined;
      const row = db.prepare("SELECT timeout, provider, invalid FROM scan_failures WHERE source = ?").get(source);
      return row && { ...row };
    }
    function sourceColumn() {
      hasSource ??= db.prepare("PRAGMA table_info(verdicts)").all().some(column => column.name === "source");
      return hasSource;
    }
    const RELATED_RELATIONS = new Set(["WIDERSPRICHT", "ERGÄNZT"]);
    const latest = `
      SELECT v.* FROM verdicts v WHERE v.namespace = ? AND v.revision = (
        SELECT MAX(p.revision) FROM verdicts p
        WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
      )`;
    return {
      path,
      close: () => {
        if (!cachedReadOnly) db.close();
      },
      cursor: (namespace) => db.prepare("SELECT createdAt, id FROM cursor WHERE namespace = ?").get(namespace),
      scanOrigin: (namespace) => (hasScanOrigin ||= hasTable(db, "scan_origin"))
        ? db.prepare("SELECT createdAt, id FROM scan_origin WHERE namespace = ?").get(namespace)
        : undefined,
      rememberScanOrigin: (namespace, cursor) => db.prepare("INSERT OR IGNORE INTO scan_origin VALUES (?, ?, ?)")
        .run(namespace, cursor.createdAt, cursor.id),
      backfill: (namespace) => {
        if (!(hasBackfill ||= hasTable(db, "backfill_progress"))) return null;
        const row = db.prepare("SELECT progress FROM backfill_progress WHERE namespace = ?").get(namespace);
        return row ? JSON.parse(row.progress) : null;
      },
      saveBackfill(namespace, state, groupId = "") {
        const save = () => db.prepare(`INSERT INTO backfill_progress VALUES (?, ?)
          ON CONFLICT(namespace) DO UPDATE SET progress = excluded.progress`).run(namespace, JSON.stringify(state));
        if (!groupId) return save();
        return transaction(db, () => {
          db.prepare("INSERT OR IGNORE INTO backfill_chunks VALUES (?, ?)").run(namespace, groupId);
          return save();
        });
      },
      backfillFailureCounts(namespace) {
        if (!(hasBackfillFailures ||= hasTable(db, "backfill_failures"))) return { openFailures: 0, finalFailures: 0 };
        const counts = db.prepare(`SELECT attempts, COUNT(*) AS n FROM backfill_failures
          WHERE namespace = ? GROUP BY attempts`).all(namespace);
        return {
          openFailures: counts.find(row => row.attempts === 1)?.n ?? 0,
          finalFailures: counts.find(row => row.attempts === 2)?.n ?? 0,
        };
      },
      pendingBackfillPairs: (namespace, limit) => (hasBackfillFailures ||= hasTable(db, "backfill_failures"))
        ? db.prepare(`SELECT pair FROM backfill_failures WHERE namespace = ? AND attempts = 1
          ORDER BY pair LIMIT ?`).all(namespace, limit).map(row => row.pair) : [],
      failedBackfillPair: (namespace, pair) => (hasBackfillFailures ||= hasTable(db, "backfill_failures")) && Boolean(db.prepare(
        "SELECT 1 FROM backfill_failures WHERE namespace = ? AND pair = ?").get(namespace, pair)),
      rememberBackfillFailure: (namespace, pair) => db.prepare(
        "INSERT OR IGNORE INTO backfill_failures VALUES (?, ?, 1)").run(namespace, pair),
      finalizeBackfillFailure: (namespace, pair) => db.prepare(
        "UPDATE backfill_failures SET attempts = 2 WHERE namespace = ? AND pair = ? AND attempts = 1").run(namespace, pair),
      clearBackfillFailure: (namespace, pair) => db.prepare(
        "DELETE FROM backfill_failures WHERE namespace = ? AND pair = ?").run(namespace, pair),
      rememberRowAnchors(namespace, row, anchors) {
        if (!(hasRowAnchors ||= hasTable(db, "row_anchors")) || !write) return;
        const ids = selectSafeUuids([row?.id]);
        if (!ids.length) return;
        const createdAt = Number(row.createdAt);
        if (!Number.isSafeInteger(createdAt) || createdAt <= 0) return;
        const sessionKey = typeof row.sessionKey === "string" ? row.sessionKey.slice(0, 512) : "";
        const keys = [...new Set(anchors)].map(anchorKey).filter(Boolean).slice(0, 4);
        transaction(db, () => {
          db.prepare("DELETE FROM row_anchors WHERE namespace = ? AND id = ?").run(namespace, ids[0]);
          const insert = db.prepare("INSERT INTO row_anchors (namespace, id, created_at, session_key, anchor) VALUES (?, ?, ?, ?, ?)");
          for (const anchor of keys) insert.run(namespace, ids[0], createdAt, sessionKey, anchor);
        });
      },
      findAnchorRows(namespace, { anchors = [], beforeCreatedAt, excludeId = "", limit = 24 } = {}) {
        if (!(hasRowAnchors ||= hasTable(db, "row_anchors"))) return [];
        const keys = [...new Set(anchors)].map(anchorKey).filter(Boolean).slice(0, 4);
        const before = Number(beforeCreatedAt);
        if (!keys.length || !Number.isSafeInteger(before)) return [];
        const placeholders = keys.map(() => "?").join(", ");
        const cap = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 48) : 24;
        const rows = db.prepare(`SELECT id, created_at, session_key, anchor FROM row_anchors
          WHERE namespace = ? AND anchor IN (${placeholders}) AND created_at < ? AND id != ?
          ORDER BY created_at DESC LIMIT ?`).all(namespace, ...keys, before, String(excludeId || ""), cap);
        const byId = new Map();
        for (const hit of rows) if (!byId.has(hit.id)) byId.set(hit.id, hit);
        return [...byId.values()];
      },
      checkpoint(namespace, row, groupId = "") {
        transaction(db, () => {
          if (groupId) db.prepare("INSERT OR IGNORE INTO chunks VALUES (?, ?)").run(namespace, groupId);
          db.prepare(`INSERT INTO cursor VALUES (?, ?, ?)
            ON CONFLICT(namespace) DO UPDATE SET createdAt = excluded.createdAt, id = excluded.id`)
            .run(namespace, Number(row.createdAt), row.id);
        });
      },
      processedChunk: (namespace, groupId, backfill = false) => {
        if (backfill && !(hasBackfillChunks ||= hasTable(db, "backfill_chunks"))) return false;
        const table = backfill ? "backfill_chunks" : "chunks";
        return Boolean(db.prepare(`SELECT 1 FROM ${table} WHERE namespace = ? AND groupId = ?`).get(namespace, groupId));
      },
      hasCurrent(namespace, older, newer) {
        const previous = db.prepare(`SELECT oldHash, newHash FROM verdicts
          WHERE namespace = ? AND older = ? AND newer = ? ORDER BY revision DESC LIMIT 1`)
          .get(namespace, older.id, newer.id);
        return previous?.oldHash === supersessionHash(older.text) && previous.newHash === supersessionHash(newer.text);
      },
      hasJudgment(namespace, older, newer) {
        return Boolean(db.prepare(`SELECT 1 FROM verdicts
          WHERE namespace = ? AND older = ? AND newer = ? AND oldHash = ? AND newHash = ? LIMIT 1`)
          .get(namespace, older.id, newer.id, supersessionHash(older.text), supersessionHash(newer.text)));
      },
      record(namespace, older, newer, verdict, model, at, source = "scan", retryPair) {
        const writeVerdict = () => db.prepare(`INSERT INTO verdicts (namespace, older, newer, oldHash, newHash, relation, confidence, model, at, source)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          namespace, safeUuid(older.id), safeUuid(newer.id), supersessionHash(older.text), supersessionHash(newer.text),
          verdict.relation, verdict.confidence, model, at, source,
        );
        if (!retryPair) return writeVerdict();
        return transaction(db, () => {
          writeVerdict();
          db.prepare("DELETE FROM backfill_failures WHERE namespace = ? AND pair = ?").run(namespace, retryPair);
        });
      },
      links: (namespace, older, minConfidence, limit = 17) => prepareCached(`${latest}
        AND v.older = ? AND v.relation = 'ERSETZT' AND v.confidence >= ?
        ORDER BY v.revision DESC LIMIT ?`).all(namespace, older, minConfidence, limit),
      /**
       * Read latest ERSETZT verdicts pointing to a newer memory (backward direction).
       * @param {string} namespace
       * @param {string} newer
       * @param {number} minConfidence
       * @param {number} [limit]
       * @returns {object[]}
       */
      predecessors: (namespace, newer, minConfidence, limit = 17) => prepareCached(`${latest}
        AND v.newer = ? AND v.relation = 'ERSETZT' AND v.confidence >= ?
        ORDER BY v.revision DESC LIMIT ?`).all(namespace, newer, minConfidence, limit),
      /**
       * Read latest WIDERSPRICHT and ERGÄNZT verdicts in either direction for a memory.
       * Uses two index-backed branches so a newer revision of any relation cleanly overrides older ones.
       * @param {string} namespace
       * @param {string} id
       * @param {number} minConfidence
       * @param {number} [limit]
       * @param {string[]} [relations]
       * @returns {object[]}
       */
      relatedLinks: (namespace, id, minConfidence, limit = 17, relations = ["WIDERSPRICHT", "ERGÄNZT"]) => {
        const allowed = (Array.isArray(relations) ? relations : ["WIDERSPRICHT", "ERGÄNZT"])
          .filter(relation => RELATED_RELATIONS.has(relation));
        if (!allowed.length) return [];
        const relList = allowed.map(relation => `'${relation}'`).join(", ");
        return prepareCached(`
          SELECT * FROM (
            SELECT v.* FROM verdicts v
            WHERE v.namespace = ? AND v.older = ?
              AND v.relation IN (${relList}) AND v.confidence >= ?
              AND v.revision = (
                SELECT MAX(p.revision) FROM verdicts p
                WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
              )
            UNION ALL
            SELECT v.* FROM verdicts v
            WHERE v.namespace = ? AND v.newer = ? AND v.older != ?
              AND v.relation IN (${relList}) AND v.confidence >= ?
              AND v.revision = (
                SELECT MAX(p.revision) FROM verdicts p
                WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
              )
          )
          ORDER BY CASE relation WHEN 'WIDERSPRICHT' THEN 0 ELSE 1 END, confidence DESC, revision DESC
          LIMIT ?
        `).all(namespace, id, minConfidence, namespace, id, id, minConfidence, limit);
      },
      /**
       * Batch-read latest verdicts (both directions) for a set of memory IDs in chunked SQL IN queries.
       * Returns Map<id, Array<verdictRow>> covering every requested ID.
       * @param {string} namespace
       * @param {string[]} ids
       * @param {number} [minConfidence=0]
       * @param {{relations?: string[]}} [options]
       * @returns {Map<string, object[]>}
       */
      getLatestLinksForIds(namespace, ids, minConfidence = 0, options = {}) {
        const out = new Map();
        const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).map((value) => String(value || "")).filter(Boolean))];
        for (const id of uniqueIds) out.set(id, []);
        if (uniqueIds.length === 0) return out;
        const allowedSet = new Set(["ERSETZT", "WIDERSPRICHT", "ERGÄNZT"]);
        const relations = Array.isArray(options?.relations)
          ? options.relations.filter((rel) => allowedSet.has(rel))
          : ["ERSETZT", "WIDERSPRICHT", "ERGÄNZT"];
        if (relations.length === 0) return out;
        const relList = relations.map((rel) => `'${rel}'`).join(", ");
        const requestedSet = new Set(uniqueIds);
        const seenPairs = new Map();
        const CHUNK_SIZE = 50;
        for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
          const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
          const placeholders = chunk.map(() => "?").join(", ");
          const rows = db.prepare(`
            SELECT * FROM (
              SELECT v.* FROM verdicts v
              WHERE v.namespace = ? AND v.older IN (${placeholders})
                AND v.relation IN (${relList}) AND v.confidence >= ?
                AND v.revision = (
                  SELECT MAX(p.revision) FROM verdicts p
                  WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
                )
              UNION ALL
              SELECT v.* FROM verdicts v
              WHERE v.namespace = ? AND v.newer IN (${placeholders})
                AND v.relation IN (${relList}) AND v.confidence >= ?
                AND v.revision = (
                  SELECT MAX(p.revision) FROM verdicts p
                  WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
                )
            )
            ORDER BY revision DESC
          `).all(namespace, ...chunk, minConfidence, namespace, ...chunk, minConfidence);
          for (const row of rows) {
            const pairKey = `${row.older}|${row.newer}|${row.revision}`;
            if (requestedSet.has(row.older)) {
              let seen = seenPairs.get(row.older);
              if (!seen) { seen = new Set(); seenPairs.set(row.older, seen); }
              if (!seen.has(pairKey)) {
                seen.add(pairKey);
                out.get(row.older).push(row);
              }
            }
            if (row.newer !== row.older && requestedSet.has(row.newer)) {
              let seen = seenPairs.get(row.newer);
              if (!seen) { seen = new Set(); seenPairs.set(row.newer, seen); }
              if (!seen.has(pairKey)) {
                seen.add(pairKey);
                out.get(row.newer).push(row);
              }
            }
          }
        }
        return out;
      },
      replacements(namespace, source) {
        if (source && !sourceColumn() && source !== "scan") return [][Symbol.iterator]();
        return source && sourceColumn()
          ? db.prepare(`${latest} AND v.relation = 'ERSETZT' AND v.source = ?`).iterate(namespace, source)
          : db.prepare(`${latest} AND v.relation = 'ERSETZT'`).iterate(namespace);
      },
      counts(source) {
        const filter = source && sourceColumn();
        if (source === "backfill" && !filter) return {};
        const rows = db.prepare(`SELECT relation, COUNT(*) AS n FROM verdicts ${filter ? "WHERE source = ?" : ""} GROUP BY relation`)
          .all(...(filter ? [source] : []));
        return Object.fromEntries(rows.map(({ relation, n }) => [relation, n]));
      },
      countsByDay(namespace, source) {
        const buckets = Object.create(null);
        const filter = source && sourceColumn();
        if (source === "backfill" && !filter) return buckets;
        const rows = db.prepare(`SELECT date(at / 1000, 'unixepoch') AS day, relation, COUNT(*) AS n
          FROM verdicts WHERE namespace = ? ${filter ? "AND source = ?" : ""} GROUP BY day, relation ORDER BY day, relation`)
          .iterate(...(filter ? [namespace, source] : [namespace]));
        for (const { day, relation, n } of rows) (buckets[day] ??= Object.create(null))[relation] = n;
        return buckets;
      },
      stats() {
        const row = db.prepare("SELECT * FROM scan_stats WHERE singleton = 1").get();
        if (!row) return row;
        const { checked, failed, ms, skippedTables = 0 } = row;
        const failures = failureCounts("scan");
        return { checked, failed, ms, skippedTables, ...(failures && { failures }) };
      },
      failureCounts,
      addStats: ({ checked, failed, ms, skippedTables = 0, failures, backfill }) => transaction(db, () => {
        db.prepare(`INSERT INTO scan_stats (singleton, checked, failed, ms, skippedTables) VALUES (1, ?, ?, ?, ?)
          ON CONFLICT(singleton) DO UPDATE SET checked = checked + excluded.checked,
          failed = failed + excluded.failed, ms = ms + excluded.ms,
          skippedTables = skippedTables + excluded.skippedTables`).run(checked, failed, ms, skippedTables);
        for (const [source, counts] of [["scan", failures], ["backfill", backfill?.failures]]) {
          if (!counts || !(counts.timeout || counts.provider || counts.invalid)) continue;
          db.prepare(`INSERT INTO scan_failures VALUES (?, ?, ?, ?)
            ON CONFLICT(source) DO UPDATE SET timeout = timeout + excluded.timeout,
            provider = provider + excluded.provider, invalid = invalid + excluded.invalid`)
            .run(source, counts.timeout, counts.provider, counts.invalid);
        }
      }),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

/**
 * Count or reset all backfill checkpoints for one agent, without creating an
 * absent sidecar. Windows, verdicts, forward checkpoints and retry records survive.
 * @param {string} baseDir
 * @param {string} agentId
 * @param {{reset?: boolean, timeoutMs?: number}} [options] SQLite lock wait for reading progress (default 0).
 * @returns {number} namespaces found or reset
 */
export function supersessionBackfillProgress(baseDir, agentId, { reset = false, timeoutMs = 0 } = {}) {
  const name = `agent-${safeAgentId(agentId)}.sqlite`;
  const dir = supersessionDirectory(baseDir);
  const existing = dir && openDatabase(dir, name, false, { timeoutMs });
  if (!existing) return 0;
  let count;
  try {
    count = hasTable(existing.db, "backfill_progress")
      ? existing.db.prepare(`SELECT COUNT(*) AS n FROM backfill_progress WHERE ${HAS_BACKFILL_PROGRESS}`).get().n : 0;
  } finally {
    existing.db.close();
  }
  if (!reset || !count) return count;
  const opened = openDatabase(dir, name, true, { create: false });
  if (!opened) return 0;
  const { db } = opened;
  try {
    return transaction(db, () => {
      db.exec(ENSURE_BACKFILL_FAILURES);
      db.exec(`INSERT OR IGNORE INTO backfill_failures
        SELECT namespace, value, 1 FROM backfill_progress, json_each(progress, '$.failedPairs') WHERE type = 'text'`);
      if (hasTable(db, "backfill_chunks")) db.exec("DELETE FROM backfill_chunks");
      return db.prepare(`UPDATE backfill_progress
        SET progress = json_object('anchor', json_extract(progress, '$.anchor'), 'oldestAt', json_extract(progress, '$.oldestAt'),
          'cursor', NULL, 'checkedRows', 0, 'eligibleRows', 0, 'done', json('false'))
        WHERE ${HAS_BACKFILL_PROGRESS}`).run().changes;
    });
  } finally {
    db.close();
  }
}

/**
 * Reserve a UTC-day call before invoking the provider. The atomic UPSERT
 * shares the cap across all agents and processes using the same store root.
 * @param {string} dir Supersession directory.
 * @param {number} now Epoch milliseconds.
 * @param {number} limit Maximum calls for the UTC day.
 * @returns {boolean}
 */
export function reserveSupersessionCall(dir, now, limit) {
  const { db } = openDatabase(dir, "budget.sqlite", true);
  try {
    db.exec("CREATE TABLE IF NOT EXISTS budget (day INTEGER PRIMARY KEY, calls INTEGER NOT NULL)");
    return db.prepare(`INSERT INTO budget VALUES (?, 1)
      ON CONFLICT(day) DO UPDATE SET calls = calls + 1 WHERE calls < ?`)
      .run(Math.floor(now / DAY_MS), limit).changes === 1;
  } finally {
    db.close();
  }
}

/**
 * Reserve a backfill call against its independent store-wide UTC-day cap and
 * increment the agent's counter atomically. Ties rotate by UTC day.
 * @param {string} dir Supersession directory.
 * @param {string} agentId
 * @param {number} now Epoch milliseconds.
 * @param {number} limit Maximum calls for the UTC day.
 * @param {string[]} [openAgents] agents still working on the active namespace
 * @param {number} [maxCallsPerRun] hourly capacity used to release unreachable shares
 * @returns {boolean}
 */
export function reserveBackfillCall(dir, agentId, now, limit, openAgents = [agentId], maxCallsPerRun = Infinity) {
  const { db } = openDatabase(dir, "backfill-budget.sqlite", true);
  const day = Math.floor(now / DAY_MS);
  const futureHours = 23 - Math.floor((now % DAY_MS) / HOUR_MS);
  const peerCapacity = Number.isFinite(maxCallsPerRun) ? futureHours * maxCallsPerRun : Infinity;
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS agent_budget (
      day INTEGER NOT NULL, agentId TEXT NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (day, agentId)
    )`);
    const agent = safeAgentId(agentId);
    const agents = [...new Set([...openAgents, agent])].sort();
    const offset = day % agents.length;
    const order = [...agents.slice(offset), ...agents.slice(0, offset)];
    return transaction(db, () => {
      const usage = new Map(db.prepare("SELECT agentId, calls FROM agent_budget WHERE day = ?").all(day)
        .map(row => [row.agentId, row.calls]));
      const remaining = limit - [...usage.values()].reduce((sum, calls) => sum + calls, 0);
      if (remaining <= 0) return false;

      // Level usage, but reserve only what each peer can still spend in future
      // hourly runs. The current agent also has the run that's already calling us.
      const allocation = (id, level) => Math.min(id === agent ? remaining : peerCapacity,
        Math.max(0, level - (usage.get(id) ?? 0)));
      const cost = level => order.reduce((sum, id) => sum + allocation(id, level), 0);
      let low = 0, high = limit;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (cost(mid) <= remaining) low = mid;
        else high = mid - 1;
      }
      const extra = order.filter(id => allocation(id, low + 1) > allocation(id, low)).slice(0, remaining - cost(low));
      if (!allocation(agent, low) && !extra.includes(agent)) return false;
      db.prepare(`INSERT INTO agent_budget VALUES (?, ?, 1)
        ON CONFLICT(day, agentId) DO UPDATE SET calls = calls + 1`).run(day, agent);
      return true;
    });
  } finally {
    db.close();
  }
}

/**
 * Release one canceled reservation from its original UTC day. SQL decrements
 * the shared counter atomically, including if another agent reserved meanwhile.
 * @param {string} dir Supersession directory.
 * @param {number} reservedAt Epoch milliseconds of the original reservation.
 * @param {string} [agentId] Set for the backfill budget.
 */
export function refundSupersessionCall(dir, reservedAt, agentId) {
  const day = Math.floor(reservedAt / DAY_MS);
  const { db } = openDatabase(dir, agentId ? "backfill-budget.sqlite" : "budget.sqlite", true);
  try {
    if (agentId) {
      db.prepare("UPDATE agent_budget SET calls = calls - 1 WHERE day = ? AND agentId = ? AND calls > 0")
        .run(day, safeAgentId(agentId));
    } else {
      db.prepare("UPDATE budget SET calls = calls - 1 WHERE day = ? AND calls > 0").run(day);
    }
  } finally {
    db.close();
  }
}

/**
 * Read the agent's calls reserved for the current UTC day without creating files.
 * @param {string} baseDir
 * @param {string} agentId
 * @param {number} [now] Epoch milliseconds.
 * @returns {number}
 */
export function backfillCallsToday(baseDir, agentId, now = Date.now()) {
  const dir = supersessionDirectory(baseDir);
  const opened = dir && openDatabase(dir, "backfill-budget.sqlite", false);
  if (!opened) return 0;
  const { db } = opened;
  try {
    if (!hasTable(db, "agent_budget")) return 0;
    return db.prepare("SELECT calls FROM agent_budget WHERE day = ? AND agentId = ?")
      .get(Math.floor(now / DAY_MS), safeAgentId(agentId))?.calls ?? 0;
  } finally {
    db.close();
  }
}
