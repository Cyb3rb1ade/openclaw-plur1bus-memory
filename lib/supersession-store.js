import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { resolveInside, safeAgentId, safeUuid } from "./sql-safety.js";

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

function openDatabase(dir, name, write) {
  const path = resolveInside(dir, name);
  if (!write && !existsSync(path)) return null;
  if (write && !existsSync(path)) {
    try {
      closeSync(openSync(path, "wx", 0o600));
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
  }
  const stats = statSync(path);
  if (!stats.isFile() || (process.platform !== "win32" && (stats.mode & 0o777) !== 0o600)) {
    throw new Error("invalid supersession sidecar permissions");
  }
  return { path, db: new DatabaseSync(path, { readOnly: !write, timeout: 0 }) };
}

/**
 * Open one agent's append-only verdict journal and scan checkpoints.
 * The caller owns the short-lived SQLite connection.
 * @param {string} baseDir
 * @param {string} agentId
 * @param {{write?: boolean}} [options]
 * @returns {object|null}
 */
export function openSupersessionStore(baseDir, agentId, { write = false } = {}) {
  const id = safeAgentId(agentId);
  const dir = supersessionDirectory(baseDir, write);
  const opened = dir && openDatabase(dir, `agent-${id}.sqlite`, write);
  if (!opened) return null;
  const { db, path } = opened;
  try {
    if (write) {
      db.exec(`
      CREATE TABLE IF NOT EXISTS verdicts (
        revision INTEGER PRIMARY KEY,
        namespace TEXT NOT NULL, older TEXT NOT NULL, newer TEXT NOT NULL,
        oldHash TEXT NOT NULL, newHash TEXT NOT NULL,
        relation TEXT NOT NULL, confidence REAL NOT NULL, model TEXT NOT NULL,
        at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS verdict_pair ON verdicts (namespace, older, newer, revision DESC);
      CREATE TABLE IF NOT EXISTS cursor (
        namespace TEXT PRIMARY KEY, createdAt INTEGER NOT NULL, id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chunks (
        namespace TEXT NOT NULL, groupId TEXT NOT NULL, PRIMARY KEY (namespace, groupId)
      );
      CREATE TABLE IF NOT EXISTS scan_stats (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        checked INTEGER NOT NULL, failed INTEGER NOT NULL, ms INTEGER NOT NULL,
        skippedTables INTEGER NOT NULL DEFAULT 0
      );
      `);
      if (!db.prepare("PRAGMA table_info(scan_stats)").all().some(column => column.name === "skippedTables")) {
        db.exec("ALTER TABLE scan_stats ADD COLUMN skippedTables INTEGER NOT NULL DEFAULT 0");
      }
    }
    const latest = `
      SELECT v.* FROM verdicts v WHERE v.namespace = ? AND v.revision = (
        SELECT MAX(p.revision) FROM verdicts p
        WHERE p.namespace = v.namespace AND p.older = v.older AND p.newer = v.newer
      )`;
    return {
      path,
      close: () => db.close(),
      cursor: (namespace) => db.prepare("SELECT createdAt, id FROM cursor WHERE namespace = ?").get(namespace),
      checkpoint(namespace, row, groupId = "") {
        db.exec("BEGIN");
        try {
          if (groupId) db.prepare("INSERT OR IGNORE INTO chunks VALUES (?, ?)").run(namespace, groupId);
          db.prepare(`INSERT INTO cursor VALUES (?, ?, ?)
            ON CONFLICT(namespace) DO UPDATE SET createdAt = excluded.createdAt, id = excluded.id`)
            .run(namespace, Number(row.createdAt), row.id);
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      processedChunk: (namespace, groupId) =>
        Boolean(db.prepare("SELECT 1 FROM chunks WHERE namespace = ? AND groupId = ?").get(namespace, groupId)),
      hasCurrent(namespace, older, newer) {
        const previous = db.prepare(`SELECT oldHash, newHash FROM verdicts
          WHERE namespace = ? AND older = ? AND newer = ? ORDER BY revision DESC LIMIT 1`)
          .get(namespace, older.id, newer.id);
        return previous?.oldHash === supersessionHash(older.text) && previous.newHash === supersessionHash(newer.text);
      },
      record(namespace, older, newer, verdict, model, at) {
        db.prepare(`INSERT INTO verdicts (namespace, older, newer, oldHash, newHash, relation, confidence, model, at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          namespace, safeUuid(older.id), safeUuid(newer.id), supersessionHash(older.text), supersessionHash(newer.text),
          verdict.relation, verdict.confidence, model, at,
        );
      },
      links: (namespace, older, minConfidence, limit = 17) => db.prepare(`${latest}
        AND v.older = ? AND v.relation = 'ERSETZT' AND v.confidence >= ?
        ORDER BY v.revision DESC LIMIT ?`).all(namespace, older, minConfidence, limit),
      replacements: (namespace) => db.prepare(`${latest} AND v.relation = 'ERSETZT'`).iterate(namespace),
      counts: () => Object.fromEntries(db.prepare("SELECT relation, COUNT(*) AS n FROM verdicts GROUP BY relation")
        .all().map(({ relation, n }) => [relation, n])),
      countsByDay(namespace) {
        const buckets = Object.create(null);
        const rows = db.prepare(`SELECT date(at / 1000, 'unixepoch') AS day, relation, COUNT(*) AS n
          FROM verdicts WHERE namespace = ? GROUP BY day, relation ORDER BY day, relation`).iterate(namespace);
        for (const { day, relation, n } of rows) (buckets[day] ??= Object.create(null))[relation] = n;
        return buckets;
      },
      stats() {
        const row = db.prepare("SELECT * FROM scan_stats WHERE singleton = 1").get();
        if (!row) return row;
        const { checked, failed, ms, skippedTables = 0 } = row;
        return { checked, failed, ms, skippedTables };
      },
      addStats: ({ checked, failed, ms, skippedTables = 0 }) => db.prepare(`
        INSERT INTO scan_stats (singleton, checked, failed, ms, skippedTables) VALUES (1, ?, ?, ?, ?)
        ON CONFLICT(singleton) DO UPDATE SET checked = checked + excluded.checked,
        failed = failed + excluded.failed, ms = ms + excluded.ms,
        skippedTables = skippedTables + excluded.skippedTables`).run(checked, failed, ms, skippedTables),
    };
  } catch (error) {
    db.close();
    throw error;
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
      .run(Math.floor(now / 86_400_000), limit).changes === 1;
  } finally {
    db.close();
  }
}
