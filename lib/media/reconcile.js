/**
 * lib/media/reconcile.js: the reconcile run of the media space (spec v2 5.7, decision B-8, option, default off).
 *
 * Adds the media of the host transcript that never became a job (before the activation, after a gap, a skipped hook). It reads the
 * transcript database of the agent read-only (`<stateDir>/agents/<id>/agent/openclaw-agent.sqlite`, table `transcript_events`) and
 * hands every user message with `__openclaw.media[]` to the same intake as the live hook (`engine/capture/media-intake.js`): the same
 * chat-kind rule, path allowlist, size limits and seen markers. Nothing is written but jobs; the worker does the rest and finds an
 * existing row by its deterministic id.
 *
 * The default reader takes `event_json` or the zstd blob `event_zstd`. The session key of an event stands in `session_windows`,
 * where `session_id` is unique; a key in the event itself wins. Events without a readable key are skipped and counted. Older hosts
 * have no `message_role` column and newer ones may leave it empty, so the role in the message decides. A reader can be
 * injected. The host moves the content of old sessions into its cold archive and keeps rows without a payload; this module never
 * reads that archive. Such rows, and rows whose payload cannot be read, are counted, and the run then ends as `incomplete`.
 * A proved user does not exist for old messages: `provePrincipal` decides (the registration passes the owner rule of
 * `isOwnerDirectChat`); without a principal, direct chats are skipped like in the live hook.
 *
 * Loaded only behind `mediaSpace.enabled` and `reconcile.enabled` (dynamic `import()` by the media worker).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import zlib from "node:zlib";
import { runMediaIntake } from "../../engine/capture/media-intake.js";
import { normalizeMediaSpaceConfig } from "./config.js";
import { safeDebug, safeWarn } from "../safe-logging.js";
import { resolveInside, safeAgentId } from "../sql-safety.js";

/** Most messages with media inside the window one run hands to the intake. */
export const RECONCILE_MAX_EVENTS = 20_000;
/** User events read per page; the event loop runs between two pages. */
const RECONCILE_PAGE_EVENTS = 1000;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;
/** An event is written at or after the time of its message (a busy agent stores it later): slack behind the end of the window. */
const EVENT_LAG_MS = 86_400_000;

/**
 * Path of the transcript database of an agent. Never creates anything.
 * @param {string} stateDir Host state directory.
 * @param {string} agentId
 * @returns {string}
 */
export function transcriptDbPath(stateDir, agentId) {
  const id = safeAgentId(agentId);
  return join(resolveInside(join(stateDir, "agents"), id), "agent", "openclaw-agent.sqlite");
}

/** Whether the host took the payload of an event out of the database. */
const isCold = (row) => !row.event_json && !(row.event_zstd?.byteLength > 0);

function parseEvent(row, logger) {
  try {
    if (typeof row.event_json === "string" && row.event_json) return JSON.parse(row.event_json);
    const blob = row.event_zstd;
    if (blob && blob.byteLength <= MAX_EVENT_BYTES) return JSON.parse(zlib.zstdDecompressSync(blob, { maxOutputLength: MAX_EVENT_BYTES }).toString("utf8"));
  } catch (error) {
    safeDebug(logger, "media-reconcile.parse", error);
  }
  return null;
}

/**
 * Default reader: one page of user events of the transcript database, read-only, oldest first.
 * @param {{path: string, limit: number, after?: number, logger?: object|null}} input `after` is the `next` of the page before.
 * @returns {Promise<{status: "ok", events: object[], gaps: Array<{reason: "cold"|"unreadable", at: number|null}>, next: number|null}|{status: "no_database"|"sqlite_unavailable"|"unreadable"}>}
 *   `gaps` are the rows that may be user messages but whose content is not here (`at`: when the host wrote the event).
 */
export async function readTranscriptEvents({ path, limit, after = 0, logger = null }) {
  if (!existsSync(path)) return { status: "no_database" };
  let DatabaseSync;
  try {
    ({ DatabaseSync } = await import("node:sqlite"));
  } catch (error) {
    safeDebug(logger, "media-reconcile.sqlite", error);
    return { status: "sqlite_unavailable" };
  }
  let db;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const columnsOf = (table) => new Set(db.prepare("SELECT name FROM pragma_table_info(?)").all(table).map(({ name }) => name));
    const windows = columnsOf("session_windows");
    const windowKey = windows.has("session_id") && windows.has("session_key")
      ? "(SELECT session_key FROM session_windows WHERE session_id = transcript_events.session_id)" : "NULL";
    const roleFilter = columnsOf("transcript_events").has("message_role") ? "(message_role = 'user' OR message_role IS NULL) AND" : "";
    const rows = db.prepare(`SELECT *, ${windowKey} AS window_key, rowid AS page_rowid FROM transcript_events WHERE ${roleFilter} rowid > ? ORDER BY rowid LIMIT ?`).all(after, limit);
    const events = [];
    const gaps = [];
    for (const row of rows) {
      const event = parseEvent(row, logger);
      if (!event || typeof event !== "object") {
        // Without a role the row may be another kind of event; the host's own type of the row, if it has one, tells.
        if (row.message_role === "user" || (row.navigation_type ?? "message") === "message") {
          gaps.push({ reason: isCold(row) ? "cold" : "unreadable", at: row.created_at === undefined || row.created_at === null ? null : Number(row.created_at) });
        }
        continue;
      }
      const message = event.message && typeof event.message === "object" ? event.message : event;
      if ((row.message_role ?? message.role) !== "user") continue;
      const sessionKey = String(event.sessionKey ?? message.sessionKey ?? row.window_key ?? "");
      events.push({ message, sessionKey });
    }
    return { status: "ok", events, gaps, next: rows.length === limit ? Number(rows.at(-1).page_rowid) : null };
  } catch (error) {
    safeWarn(logger, "media-reconcile.read", error);
    return { status: "unreadable" };
  } finally {
    try { db?.close(); } catch (error) { safeDebug(logger, "media-reconcile.close", error); }
  }
}

function timestampOf(message) {
  const raw = message?.timestamp;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() && Number.isFinite(Number(raw)) ? Number(raw) : null;
  if (value === null || !(value > 0)) return null;
  return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
}

/**
 * Run the reconcile pass of one agent.
 * @param {object} input
 * @param {unknown} input.config Raw `mediaSpace` block.
 * @param {string} input.agentId
 * @param {string} input.baseDbPath
 * @param {string} input.stateDir
 * @param {number} input.sinceMs Start of the window (explicit; there is no default window, spec 5.7).
 * @param {number} [input.untilMs] End of the window (default: now).
 * @param {number} [input.limit] Most messages with media inside the window (default and cap `RECONCILE_MAX_EVENTS`).
 * @param {string} [input.workspaceDir] Workspace of the agent (allowed inbound root).
 * @param {(sessionKey: string) => string} [input.provePrincipal] Proved user for a session key, or "" (direct chats then are skipped).
 * @param {Function} [input.readEvents] Reader (default `readTranscriptEvents`).
 * @param {object|null} [input.logger]
 * @param {() => number} [input.now]
 * @returns {Promise<{status: string, examined?: number, withMedia?: number, counters?: Record<string, number>}>}
 *   `status` is `done`, `incomplete` (events of the window were not readable: `counters.skippedCold`, `counters.skippedUnreadable`), `truncated` (the limit was reached before the end of the transcript: run again with a smaller window), `disabled` (reconcile or capture off), `window_required` or the reader's failure status.
 */
export async function runReconcile({
  config, agentId, baseDbPath, stateDir, sinceMs, untilMs, limit = RECONCILE_MAX_EVENTS, workspaceDir = "", provePrincipal = () => "",
  readEvents = readTranscriptEvents, logger = null, now = Date.now,
}) {
  const media = normalizeMediaSpaceConfig(config);
  if (!media.effective.reconcile || media.effective.captureMode !== "on") return { status: "disabled" };
  if (!Number.isFinite(sinceMs) || sinceMs <= 0) return { status: "window_required" };
  const end = Number.isFinite(untilMs) ? untilMs : now();
  const agent = safeAgentId(agentId);
  const path = transcriptDbPath(stateDir, agent);
  const cap = Math.min(RECONCILE_MAX_EVENTS, Math.max(1, limit));
  const counters = {};
  const add = (name, by = 1) => { counters[name] = (counters[name] ?? 0) + by; };
  let withMedia = 0;
  let examined = 0;
  let taken = 0;
  let after = 0;
  while (after !== null) {
    const read = await readEvents({ path, limit: RECONCILE_PAGE_EVENTS, after, logger });
    if (read.status !== "ok") return { status: read.status };
    for (const { reason, at } of read.gaps ?? []) {
      if (at !== null && (at < sinceMs || at > end + EVENT_LAG_MS)) continue;
      add(reason === "cold" ? "skippedCold" : "skippedUnreadable");
    }
    for (const { message, sessionKey } of read.events) {
      examined += 1;
      if (!Array.isArray(message?.__openclaw?.media) || message.__openclaw.media.length === 0) continue;
      withMedia += 1;
      const at = timestampOf(message);
      const items = message.__openclaw.media.length;
      if (at === null) { add("skippedNoTimestamp", items); continue; }
      if (at < sinceMs || at > end) { add("outsideWindow", items); continue; }
      if (!sessionKey) { add("skippedNoSessionKey", items); continue; }
      if (taken >= cap) return { status: "truncated", examined, withMedia, counters };
      taken += 1;
      const result = await runMediaIntake({
        config, agentId: agent, baseDbPath, messages: [message], sessionKey, workspaceDir, stateDir,
        provedUserPrincipal: String(provePrincipal(sessionKey) ?? ""), logger, countRepeats: true,
      });
      for (const [name, value] of Object.entries(result.counters ?? {})) add(name, value);
    }
    after = read.next ?? null;
    if (after !== null) await new Promise((resolve) => setImmediate(resolve));
  }
  return { status: counters.skippedCold || counters.skippedUnreadable ? "incomplete" : "done", examined, withMedia, counters };
}
