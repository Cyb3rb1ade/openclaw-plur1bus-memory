/**
 * lib/media/reconcile.js: the reconcile run of the media space (spec v2 5.7, decision B-8, option, default off).
 *
 * Adds the media of the host transcript that never became a job (before the activation, after a gap, a skipped hook). It reads the
 * transcript database of the agent read-only (`<stateDir>/agents/<id>/agent/openclaw-agent.sqlite`, table `transcript_events`) and
 * hands every user message with `__openclaw.media[]` to the same intake as the live hook (`engine/capture/media-intake.js`): the same
 * chat-kind rule, path allowlist, size limits and seen markers. Nothing is written but jobs; the worker does the rest and finds an
 * existing row by its deterministic id.
 *
 * Open points (spec 17, not verifiable offline): the live column set of `transcript_events` and where the session key of an event
 * stands. The default reader takes `event_json` or the zstd blob `event_zstd` and looks for the key in the event
 * (`sessionKey`, `message.sessionKey`) or in a `session_key` column; events without a readable key are skipped and counted. A reader
 * can be injected. A proved user does not exist for old messages: `provePrincipal` decides (the registration passes the owner rule of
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

/** Largest number of events one run examines. */
export const RECONCILE_MAX_EVENTS = 20_000;
const MAX_EVENT_BYTES = 4 * 1024 * 1024;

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

function parseEvent(row, logger) {
  try {
    if (typeof row.event_json === "string" && row.event_json) return JSON.parse(row.event_json);
    const blob = row.event_zstd;
    if (blob && (blob.byteLength ?? 0) > 0 && blob.byteLength <= MAX_EVENT_BYTES) return JSON.parse(zlib.zstdDecompressSync(blob, { maxOutputLength: MAX_EVENT_BYTES }).toString("utf8"));
  } catch (error) {
    safeDebug(logger, "media-reconcile.parse", error);
  }
  return null;
}

/**
 * Default reader: user events of the transcript database, read-only, oldest first.
 * @param {{path: string, limit: number, logger?: object|null}} input
 * @returns {Promise<{status: "ok", events: object[]}|{status: "no_database"|"sqlite_unavailable"|"unreadable"}>}
 */
export async function readTranscriptEvents({ path, limit, logger = null }) {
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
    const rows = db.prepare("SELECT * FROM transcript_events WHERE message_role = 'user' ORDER BY rowid LIMIT ?").all(limit);
    const events = [];
    for (const row of rows) {
      const event = parseEvent(row, logger);
      if (!event || typeof event !== "object") continue;
      const message = event.message && typeof event.message === "object" ? event.message : event;
      const sessionKey = String(event.sessionKey ?? message.sessionKey ?? row.session_key ?? "");
      events.push({ message, sessionKey });
    }
    return { status: "ok", events };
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
 * @param {number} [input.limit] Most events to read (default and cap `RECONCILE_MAX_EVENTS`).
 * @param {string} [input.workspaceDir] Workspace of the agent (allowed inbound root).
 * @param {(sessionKey: string) => string} [input.provePrincipal] Proved user for a session key, or "" (direct chats then are skipped).
 * @param {Function} [input.readEvents] Reader (default `readTranscriptEvents`).
 * @param {object|null} [input.logger]
 * @param {() => number} [input.now]
 * @returns {Promise<{status: string, examined?: number, withMedia?: number, counters?: Record<string, number>}>}
 *   `status` is `done`, `disabled` (reconcile or capture off), `window_required` or the reader's failure status.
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
  const read = await readEvents({ path: transcriptDbPath(stateDir, agent), limit: Math.min(RECONCILE_MAX_EVENTS, Math.max(1, limit)), logger });
  if (read.status !== "ok") return { status: read.status };
  const counters = {};
  const add = (name, by = 1) => { counters[name] = (counters[name] ?? 0) + by; };
  let withMedia = 0;
  for (const { message, sessionKey } of read.events) {
    if (!Array.isArray(message?.__openclaw?.media) || message.__openclaw.media.length === 0) continue;
    withMedia += 1;
    const at = timestampOf(message);
    if (at === null) { add("skippedNoTimestamp"); continue; }
    if (at < sinceMs || at > end) { add("outsideWindow"); continue; }
    if (!sessionKey) { add("skippedNoSessionKey"); continue; }
    const result = await runMediaIntake({
      config, agentId: agent, baseDbPath, messages: [message], sessionKey, workspaceDir, stateDir,
      provedUserPrincipal: String(provePrincipal(sessionKey) ?? ""), logger,
    });
    for (const [name, value] of Object.entries(result.counters ?? {})) add(name, value);
  }
  return { status: "done", examined: read.events.length, withMedia, counters };
}
