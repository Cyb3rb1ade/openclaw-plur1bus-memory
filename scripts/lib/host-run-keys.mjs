import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { zstdDecompressSync } from "node:zlib";

import { normalizeMemorySessionKey } from "../../lib/query-echo.js";
import { isPathInside, resolveInside } from "../../lib/sql-safety.js";

/**
 * Source labels for the host run-ID readers, in Neo's resolution order.
 */
export const HOST_RUN_SOURCES = Object.freeze({
  sessionId: "session-id",
  transcriptEvents: "transcript-events",
  trajectoryRuntime: "trajectory-runtime",
  transcriptArchive: "transcript-archive",
  runTables: "run-tables",
  stateEvents: "state-events",
  runMap: "run-map",
  legacyTrajectory: "legacy-trajectory",
});
const TRAJECTORY_HEADER_BYTES = 1500;
const TRAJ_KEY_RE = /"sessionKey"\s*:\s*"([^"]{1,512})"/;
const TRAJ_RUN_RE = /"runId"\s*:\s*"([^"]{1,128})"/;
const TRAJ_SID_RE = /"sessionId"\s*:\s*"([^"]{1,128})"/;

function describe(error) {
  return String(error?.message || error);
}

function warn(message) {
  process.stderr.write(`host-run-keys: ${message}\n`);
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function increment(counter, key, by = 1) {
  counter[key] = (counter[key] || 0) + by;
}

/**
 * Open a host SQLite DB without writing to it. With a -wal/-shm present (the
 * gateway runs or did not checkpoint) a normal read-only connection is needed
 * to see the WAL; without them the immutable URI reads the file as it is and
 * creates no -wal/-shm next to it.
 * @param {string} path
 * @returns {DatabaseSync}
 */
export function openReadOnlyDatabase(path) {
  if (existsSync(`${path}-wal`) || existsSync(`${path}-shm`)) {
    return new DatabaseSync(path, { readOnly: true, timeout: 5000 });
  }
  const url = pathToFileURL(path);
  url.searchParams.set("immutable", "1");
  return new DatabaseSync(url, { readOnly: true });
}

const AGENT_DB_TABLES = Object.freeze([
  "session_windows", "session_nodes", "session_transcript_archives", "session_pending_inputs",
  "session_input_completions", "transcript_events", "trajectory_runtime_events", "message_tool_run_outcomes",
]);
const STATE_DB_TABLES = Object.freeze(["audit_events", "session_state_events"]);

// Nur die gelesenen Tabellen: PRAGMA table_info auf einer virtuellen Tabelle
// (sqlite-vec, Modul vec0) scheitert ohne das Modul.
function tableColumns(db, names) {
  const tables = new Map();
  const exists = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ? AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'");
  for (const name of names) {
    if (!exists.get(name)) continue;
    tables.set(name, new Set(db.prepare(`PRAGMA table_info("${name}")`).all().map((column) => String(column.name))));
  }
  return tables;
}

function hasColumns(tables, table, columns) {
  const have = tables.get(table);
  return Boolean(have) && columns.every((column) => have.has(column));
}

function blobText(blob, encoding, stats) {
  try {
    const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    return encoding === "zstd" ? zstdDecompressSync(buf).toString("utf8") : buf.toString("utf8");
  } catch (error) {
    stats.failedBlobs++;
    if (stats.failedBlobs <= 3) warn(`cannot decode a ${encoding} blob: ${describe(error)}`);
    return "";
  }
}

/**
 * Run ids in a JSON or JSONL text: message.__openclaw.runId of every event
 * (an object, an array of events, or {events: [...]}).
 * @param {string} text
 * @returns {Set<string>}
 */
export function runIdsFromEventText(text) {
  const runs = new Set();
  if (!text || !text.includes("__openclaw")) return runs;
  for (const line of text.split("\n")) {
    if (!line.includes("__openclaw")) continue;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      // Not every archive line is JSON (or the whole text is one document).
      if (!(error instanceof SyntaxError)) throw error;
      continue;
    }
    const events = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.events) ? parsed.events : [parsed];
    for (const event of events) {
      const runId = event?.message?.__openclaw?.runId;
      if (typeof runId === "string" && runId) runs.add(runId);
    }
  }
  return runs;
}

/**
 * Read run id → session key pairs from one agent DB and/or the state DB.
 * Agent DB, in this order: run id that is itself a session id (session_nodes,
 * session_windows, transcript archives, pending inputs, input completions),
 * transcript_events (message.__openclaw.runId, JSON and zstd rows) via
 * session_windows/session_nodes, trajectory_runtime_events, the archive
 * blobs, message_tool_run_outcomes/session_pending_inputs/
 * session_input_completions. State DB: audit_events, session_state_events.
 * Missing tables are skipped. Opens read-only.
 * @param {{agentDb?: string|DatabaseSync, stateDb?: string|DatabaseSync, wanted?: Set<string>|null, allSessionKeys?: boolean}} args
 *   `wanted` keeps only these run ids. `allSessionKeys` keeps conflicting
 *   window/node keys as separate evidence. Caller-owned DB handles stay open.
 * @returns {{runs: Map<string, Array<{sessionKey: string, source: string}>>, stats: object}}
 */
export function buildRunKeyMap({ agentDb = "", stateDb = "", wanted = null, allSessionKeys = false } = {}) {
  const want = wanted instanceof Set ? wanted : null;
  const runs = new Map();
  const stats = { pairs: 0, bySource: {}, missingTables: [], failedBlobs: 0 };
  const add = (run, key, source) => {
    const runId = nonEmptyString(run);
    const sessionKey = normalizeMemorySessionKey(key);
    if (!runId || !sessionKey || (want && !want.has(runId))) return;
    let list = runs.get(runId);
    if (!list) runs.set(runId, (list = []));
    if (list.some((hit) => hit.sessionKey === sessionKey && hit.source === source)) return;
    list.push({ sessionKey, source });
    stats.pairs++;
    increment(stats.bySource, source);
  };
  if (agentDb) readAgentDb(agentDb, add, stats, allSessionKeys);
  if (stateDb) readStateDb(stateDb, add, stats);
  return { runs, stats };
}

function readAgentDb(path, add, stats, allSessionKeys) {
  const ownsDb = typeof path === "string";
  const db = ownsDb ? openReadOnlyDatabase(path) : path;
  try {
    const tables = tableColumns(db, AGENT_DB_TABLES);
    const need = (table, columns) => {
      if (hasColumns(tables, table, columns)) return true;
      stats.missingTables.push(table);
      return false;
    };
    const rows = (sql) => db.prepare(sql).iterate();
    // session id → key (windows first, as the host joins them)
    const keyBySession = new Map();
    const hasWindows = need("session_windows", ["session_id", "session_key"]);
    const hasNodes = need("session_nodes", ["current_session_id", "session_key"]);
    const addSession = ({ sid, key }, preferWindow = false) => {
      if (!sid || !key) return;
      const id = String(sid);
      if (allSessionKeys) {
        if (!keyBySession.has(id)) keyBySession.set(id, new Set());
        keyBySession.get(id).add(String(key));
      } else if (!preferWindow || !keyBySession.has(id)) {
        keyBySession.set(id, [String(key)]);
      }
    };
    if (hasWindows) for (const row of rows("SELECT session_id AS sid, session_key AS key FROM session_windows")) addSession(row);
    if (hasNodes) for (const row of rows("SELECT current_session_id AS sid, session_key AS key FROM session_nodes")) addSession(row, true);
    const addFromSession = (run, sid, source) => {
      for (const key of keyBySession.get(String(sid)) || []) add(run, key, source);
    };
    const hasArchives = need("session_transcript_archives", ["session_id", "session_key", "encoding", "archive_blob"]);
    const hasPending = need("session_pending_inputs", ["session_id", "session_key", "run_id"]);
    const hasCompletions = need("session_input_completions", ["session_id", "session_key", "run_id"]);

    // R0: the run id is itself a session id (old cron runs: runId == sessionId).
    const S0 = HOST_RUN_SOURCES.sessionId;
    if (hasNodes) for (const row of rows("SELECT current_session_id AS sid, session_key AS key FROM session_nodes")) add(row.sid, row.key, S0);
    if (hasWindows) for (const row of rows("SELECT session_id AS sid, session_key AS key FROM session_windows")) add(row.sid, row.key, S0);
    for (const [table, complete] of [
      ["session_transcript_archives", hasArchives],
      ["session_pending_inputs", hasPending],
      ["session_input_completions", hasCompletions],
    ]) {
      if (!complete && !(allSessionKeys && hasColumns(tables, table, ["session_id", "session_key"]))) continue;
      for (const row of rows(`SELECT DISTINCT session_id AS sid, session_key AS key FROM ${table}`)) {
        add(row.sid, row.key, S0);
        if (allSessionKeys) addSession(row);
      }
    }

    // R1: transcript_events message.__openclaw.runId → session key.
    const S1 = HOST_RUN_SOURCES.transcriptEvents;
    if (need("transcript_events", ["session_id", "event_json"])) {
      const sql = "SELECT sid, run FROM (SELECT session_id AS sid, CASE WHEN json_valid(event_json) THEN json_extract(event_json, '$.message.__openclaw.runId') END AS run FROM transcript_events WHERE event_json IS NOT NULL AND instr(event_json, '__openclaw') > 0) WHERE run IS NOT NULL GROUP BY sid, run";
      for (const row of rows(sql)) if (typeof row.run === "string") addFromSession(row.run, row.sid, S1);
      if (tables.get("transcript_events").has("event_zstd")) {
        for (const row of rows("SELECT session_id AS sid, event_zstd AS blob FROM transcript_events WHERE event_zstd IS NOT NULL")) {
          if (!keyBySession.has(String(row.sid))) continue;
          for (const run of runIdsFromEventText(blobText(row.blob, "zstd", stats))) addFromSession(run, row.sid, S1);
        }
      }
    }

    // R2: trajectory_runtime_events.
    if (need("trajectory_runtime_events", ["session_id", "run_id"])) {
      for (const row of rows("SELECT DISTINCT session_id AS sid, run_id AS run FROM trajectory_runtime_events WHERE run_id IS NOT NULL AND run_id <> ''")) {
        addFromSession(row.run, row.sid, HOST_RUN_SOURCES.trajectoryRuntime);
      }
    }

    // R3: archived transcripts (zstd JSONL) → the archive row's key.
    if (hasArchives) {
      for (const row of rows("SELECT session_key AS key, encoding, archive_blob AS blob FROM session_transcript_archives")) {
        for (const run of runIdsFromEventText(blobText(row.blob, String(row.encoding), stats))) add(run, row.key, HOST_RUN_SOURCES.transcriptArchive);
      }
    }

    // R4: tables that carry run_id and session_key directly.
    const S4 = HOST_RUN_SOURCES.runTables;
    if (need("message_tool_run_outcomes", ["run_id", "session_key"])) for (const row of rows("SELECT DISTINCT run_id AS run, session_key AS key FROM message_tool_run_outcomes")) add(row.run, row.key, S4);
    if (hasPending) for (const row of rows("SELECT DISTINCT run_id AS run, session_key AS key FROM session_pending_inputs")) add(row.run, row.key, S4);
    if (hasCompletions) for (const row of rows("SELECT DISTINCT run_id AS run, session_key AS key FROM session_input_completions")) add(row.run, row.key, S4);
  } finally {
    if (ownsDb) db.close();
  }
}

function readStateDb(path, add, stats) {
  const ownsDb = typeof path === "string";
  const db = ownsDb ? openReadOnlyDatabase(path) : path;
  try {
    const tables = tableColumns(db, STATE_DB_TABLES);
    const S5 = HOST_RUN_SOURCES.stateEvents;
    for (const table of ["audit_events", "session_state_events"]) {
      if (!hasColumns(tables, table, ["run_id", "session_key"])) {
        stats.missingTables.push(table);
        continue;
      }
      for (const row of db.prepare(`SELECT DISTINCT run_id AS run, session_key AS key FROM ${table} WHERE run_id IS NOT NULL AND run_id <> '' AND session_key IS NOT NULL AND session_key <> ''`).iterate()) {
        add(row.run, row.key, S5);
      }
    }
  } finally {
    if (ownsDb) db.close();
  }
}

const SESSION_KEY_TABLES = Object.freeze([
  "session_windows", "session_nodes", "session_transcript_archives", "session_pending_inputs",
  "session_input_completions", "message_tool_run_outcomes", "audit_events", "session_state_events",
]);

/**
 * Every distinct session key a host DB knows (agent DB or state DB), as
 * stored, for the turn-id hash. Missing tables are skipped. Opens read-only.
 * @param {string} path
 * @returns {Set<string>}
 */
export function readSessionKeys(path) {
  const keys = new Set();
  const db = openReadOnlyDatabase(path);
  try {
    const tables = tableColumns(db, SESSION_KEY_TABLES);
    for (const table of SESSION_KEY_TABLES) {
      if (!hasColumns(tables, table, ["session_key"])) continue;
      for (const row of db.prepare(`SELECT DISTINCT session_key AS key FROM "${table}" WHERE session_key IS NOT NULL AND session_key <> ''`).iterate()) {
        if (typeof row.key === "string") keys.add(row.key);
      }
    }
  } finally {
    db.close();
  }
  return keys;
}

/**
 * Header fields of legacy trajectory files (agents/<id>/sessions and
 * session-sqlite-import-archive, *.trajectory.jsonl[.zst]): each line's first
 * 1500 bytes for sessionKey, runId, sessionId. One file in memory at a time.
 * @param {string[]} dirs
 * @param {Set<string>} wanted run ids to keep
 * @param {{strictHeaders?: boolean}} [options] use only structured OpenClaw trajectory records
 * @returns {{runs: Map<string, Array<{sessionKey: string, source: string}>>, stats: object}}
 */
export function scanLegacyTrajectories(dirs, wanted, { strictHeaders = false } = {}) {
  const runs = new Map();
  const stats = { files: 0, bytes: 0, failed: 0, pairs: 0, ...(strictHeaders && { skipped: 0 }) };
  const source = HOST_RUN_SOURCES.legacyTrajectory;
  const add = (run, key) => {
    const sessionKey = normalizeMemorySessionKey(key);
    if (!run || !sessionKey || !wanted.has(run)) return;
    let list = runs.get(run);
    if (!list) runs.set(run, (list = []));
    if (list.some((hit) => hit.sessionKey === sessionKey)) return;
    list.push({ sessionKey, source });
    stats.pairs++;
  };
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    let names;
    try {
      names = readdirSync(dir);
    } catch (error) {
      stats.failed++;
      warn(`cannot list ${dir}: ${describe(error)}`);
      continue;
    }
    for (const name of names) {
      if (strictHeaders ? !/\.trajectory\.jsonl(?:\.imported-\d+(?:\.\d+)?)?(?:\.zst)?$/.test(name)
        : !name.includes("trajectory") || name.includes("trajectory-path")) continue;
      let buf;
      try {
        const entry = join(dir, name); // name comes from readdirSync
        if (strictHeaders) {
          if (lstatSync(entry).isSymbolicLink() && (!existsSync(entry) || !isPathInside(realpathSync(dir), realpathSync(entry)))) {
            stats.skipped++;
            continue;
          }
          buf = readFileSync(resolveInside(dir, name));
        } else {
          // Neo's historical source follows links, including targets outside dir.
          const target = realpathSync(entry);
          buf = readFileSync(resolveInside(dirname(target), basename(target)));
        }
        if (name.endsWith(".zst")) buf = zstdDecompressSync(buf);
      } catch (error) {
        stats.failed++;
        if (stats.failed <= 3) warn(`cannot read ${name}: ${describe(error)}`);
        continue;
      }
      stats.files++;
      stats.bytes += buf.length;
      let start = 0;
      while (start < buf.length) {
        let end = buf.indexOf(0x0a, start);
        if (end < 0) end = buf.length;
        const head = buf.toString("utf8", start, Math.min(end, start + TRAJECTORY_HEADER_BYTES));
        if (strictHeaders) {
          if (head.includes('"openclaw-trajectory"')) {
            let record;
            try {
              record = JSON.parse(buf.toString("utf8", start, end));
            } catch (error) {
              if (!(error instanceof SyntaxError)) throw error;
              stats.failed++;
              if (stats.failed <= 3) warn("cannot decode a legacy trajectory record");
            }
            if (record?.traceSchema === "openclaw-trajectory") {
              add(nonEmptyString(record.runId), record.sessionKey);
              add(nonEmptyString(record.sessionId), record.sessionKey);
            }
          }
        } else {
          const key = TRAJ_KEY_RE.exec(head)?.[1];
          if (key) {
            const run = TRAJ_RUN_RE.exec(head)?.[1] || "";
            const sid = TRAJ_SID_RE.exec(head)?.[1] || "";
            add(run, key);
            if (sid && sid !== run) add(sid, key);
          }
        }
        start = end + 1;
      }
    }
  }
  return { runs, stats };
}

/**
 * Read a run-id/session-key TSV with an optional method column.
 * @param {string} path
 * @param {{includeMethod?: boolean}} [options] retain method labels for audit
 * @returns {Map<string, Array<{sessionKey: string, source: string, method?: string}>>}
 */
export function readRunMap(path, { includeMethod = false } = {}) {
  const runs = new Map();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const [run, key, label] = line.replace(/\r$/, "").split("\t");
    const runId = nonEmptyString(run);
    const sessionKey = normalizeMemorySessionKey(key);
    if (!runId || !sessionKey || (includeMethod && runId === "runId" && sessionKey === "sessionKey")) continue;
    let list = runs.get(runId);
    if (!list) runs.set(runId, (list = []));
    if (!list.some((hit) => hit.sessionKey === sessionKey)) {
      const hit = { sessionKey, source: HOST_RUN_SOURCES.runMap };
      const method = includeMethod ? nonEmptyString(label) : "";
      if (method && method.length <= 200 && !/[\u0000-\u001f\u007f]/.test(method)) hit.method = method;
      list.push(hit);
    }
  }
  return runs;
}

