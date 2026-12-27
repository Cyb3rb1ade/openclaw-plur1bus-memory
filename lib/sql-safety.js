/**
 * lib/sql-safety.js — Defense-in-depth Helpers für LanceDB-SQL-Strings.
 *
 * LanceDB akzeptiert keine prepared statements (.where/.delete nimmt nur
 * Strings). Daher MÜSSEN alle Stellen, die User-Input in SQL interpolieren,
 * diese Helpers nutzen. Helpers wirft auf invalid input statt silent skip.
 */

import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync,
} from "node:fs";
import { join, resolve, dirname, basename, relative, isAbsolute, sep } from "node:path";
import { describeError } from "./log-redact.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_AGENT_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const DEFAULT_PATH_OPERATIONS = Object.freeze({ relative, isAbsolute, sep });

/**
 * Return whether an absolute target is contained by an absolute base using the supplied platform path semantics.
 * @param {string} baseDir Absolute containing directory.
 * @param {string} targetPath Absolute candidate path.
 * @param {{relative: Function, isAbsolute: Function, sep: string}} [pathOperations]
 * @returns {boolean}
 */
export function isPathInside(baseDir, targetPath, pathOperations = DEFAULT_PATH_OPERATIONS) {
  const relativePath = pathOperations.relative(baseDir, targetPath);
  return relativePath === ""
    || (relativePath !== ".."
      && !relativePath.startsWith(`..${pathOperations.sep}`)
      && !pathOperations.isAbsolute(relativePath));
}

/**
 * Validiert eine UUID strikt. Wirft bei invalid (Type, Länge, Format).
 * @returns {string} Die validierte UUID (case-preserved)
 */
export function safeUuid(id) {
  if (typeof id !== "string" || id.length !== 36 || !UUID_RE.test(id)) {
    const display = id === undefined ? "undefined" : id === null ? "null" : JSON.stringify(id).slice(0, 80);
    throw new Error(`Invalid memory ID format: ${display}`);
  }
  return id;
}

/** Whether safeUuid accepts this ID, without throwing. */
export function isSafeUuid(id) {
  return typeof id === "string" && id.length === 36 && UUID_RE.test(id);
}

/**
 * Genau die IDs, die `safeUuidList()` in seinen IN-Clause aufnimmt — valide
 * UUIDs, auf `maxItems` gekappt, in Eingabereihenfolge. Wer die Antwortzeilen
 * einer solchen Abfrage gegen die Anfrage abgleicht, braucht diese Liste:
 * IDs jenseits der Kappungsgrenze wurden nie abgefragt und dürfen nicht als
 * „nicht gefunden" gelten.
 * @returns {string[]} die tatsächlich abgefragten IDs.
 */
export function selectSafeUuids(ids, maxItems = 100) {
  if (!Array.isArray(ids)) throw new Error("selectSafeUuids: not an array");
  return ids
    .filter(isSafeUuid)
    .slice(0, maxItems);
}

/**
 * Filtert eine Liste von IDs zu einem SQL-IN-Clause-String.
 * @returns {string|null} z.B. "'id1','id2'" oder null wenn keine valid IDs.
 */
export function safeUuidList(ids, maxItems = 100) {
  if (!Array.isArray(ids)) throw new Error("safeUuidList: not an array");
  const valid = selectSafeUuids(ids, maxItems);
  if (valid.length === 0) return null;
  return valid.map(id => `'${id}'`).join(",");
}

/**
 * Prüft, ob ein Name als Agent-Kennung durchgeht — ohne zu werfen.
 * Wer wissen will, welche Verzeichnisse als Agent-Speicher gelten (der
 * GC-Job tut das), fragt hier, statt safeAgentId in try/catch zu wickeln.
 * @param {unknown} id
 * @returns {boolean}
 */
export function isSafeAgentId(id) {
  return typeof id === "string" && SAFE_AGENT_RE.test(id);
}

/**
 * Validiert einen Agent-ID-String für Dateisystem-Pfade.
 * Wirft bei invalid (Type, Länge, Format, Path-Traversal-Zeichen).
 */
export function safeAgentId(id) {
  if (!isSafeAgentId(id)) {
    throw new Error(`Invalid agent ID: ${JSON.stringify(id).slice(0, 80)}`);
  }
  return id;
}

/**
 * Validiert einen Timestamp (Date.now()-output). Wirft bei NaN, Infinity,
 * negativ oder unrealistisch groß (>1e15 ≈ Jahr 33658).
 */
export function safeTimestamp(n) {
  if (!Number.isFinite(n) || n < 0 || n > 1e15) {
    throw new Error(`Invalid timestamp: ${n}`);
  }
  return Math.floor(n);
}

/**
 * Quote a SQL string literal by doubling single quotes.
 * @param {unknown} value
 * @param {{escapeBackslashes?: boolean}} [options] Set false for parsers that treat backslashes literally.
 * @returns {string}
 */
export function sqlString(value, { escapeBackslashes = true } = {}) {
  if (typeof value !== "string") return "''";
  const text = escapeBackslashes ? value.replace(/\\/g, "\\\\") : value;
  return "'" + text.replace(/'/g, "''") + "'";
}

/**
 * Resolves a path and ensures it stays inside baseDir.
 * Handles non-existent target paths (for new files) by resolving the parent
 * directory and validating the basename.
 *
 * @param {string} baseDir — must exist
 * @param {...string} parts — path segments
 * @returns {string} resolved absolute path
 * @throws if resolved path escapes baseDir or contains unsafe components
 */
export function resolveInside(baseDir, ...parts) {
  if (!baseDir || typeof baseDir !== "string") {
    throw new Error("resolveInside: baseDir must be a non-empty string");
  }
  const realBase = realpathSync(baseDir);
  const target = resolve(realBase, ...parts);

  // For existing paths: check directly
  if (existsSync(target)) {
    const realTarget = realpathSync(target);
    if (!isPathInside(realBase, realTarget)) {
      throw new Error(`Path traversal blocked: ${target}`);
    }
    return realTarget;
  }

  // For non-existent paths (new files): resolve parent + validate basename
  const parent = dirname(target);
  const name = basename(target);
  if (!name || name === "." || name === "..") {
    throw new Error(`Invalid basename in path: ${target}`);
  }
  const realParent = existsSync(parent) ? realpathSync(parent) : resolve(realBase, dirname(join(...parts)));
  if (!isPathInside(realBase, realParent)) {
    throw new Error(`Path traversal blocked (parent): ${target}`);
  }
  return resolve(realParent, name);
}

/**
 * Enum validator for memory status values.
 */
const ALLOWED_STATUSES = new Set(["active", "superseded", "archived", "deleted"]);
export function safeStatus(value) {
  const v = String(value || "").trim();
  if (!ALLOWED_STATUSES.has(v)) {
    throw new Error(`Invalid status: ${JSON.stringify(value).slice(0, 80)}`);
  }
  return v;
}

/**
 * Enum validator for memory type values.
 *
 * `fakt` ist der vom Klassifizierer-Prompt vorgeschriebene Default
 * (lib/critical-push-classifier.js: „Wenn nichts passt: 'fakt'") und wird in
 * lib/jobs/critical-classifier.js ausdrücklich vor der Deklassierung zu `note`
 * geschützt. Er fehlte hier, wodurch updateCardType jede nicht-kritische
 * Klassifikation abwies.
 */
const ALLOWED_TYPES = new Set([
  "", "person", "beziehung", "geburtstag", "geld_konto", "gesundheit",
  "zugang_passwort", "critical", "insight", "task", "project", "note",
  "event", "preference", "goal", "habit", "learning", "decision", "fakt",
]);
export function safeType(value) {
  const v = String(value || "").trim();
  if (!ALLOWED_TYPES.has(v)) {
    throw new Error(`Invalid type: ${JSON.stringify(value).slice(0, 80)}`);
  }
  return v;
}

/**
 * Audit-Log für destruktive DB-Operationen. Non-blocking in dem Sinne, dass es
 * selbst nie wirft — signalisiert aber den Erfolg/Misserfolg über den Rückgabewert,
 * damit sicherheitsrelevante Pfade einen Audit-Schreibfehler nicht still als
 * Erfolg behandeln.
 *
 * @returns {boolean} true bei erfolgreichem Schreiben, false bei Fehler.
 */
export function appendDestructiveOpLog(workspaceDir, entry) {
  if (!workspaceDir) return false;
  try {
    const dir = join(workspaceDir, ".adaptive-learning");
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    appendJsonlLines(join(dir, "destructive-ops.jsonl"), [entry]);
    return true;
  } catch (e) {
    // Sichtbar, aber kein silent success — der Rückgabewert meldet den Fehlschlag.
    console.warn(`[memory-lancedb-namespaced] destructive-ops log write failed: ${describeError(e)}`);
    return false;
  }
}

// After a failed append (full disk, crash) the file ends inside a line. The
// next entry would be glued to that fragment and lost with it.
function endsMidLine(file) {
  if (!existsSync(file)) return false;
  const fd = openSync(file, "r");
  try {
    const { size } = fstatSync(fd);
    const last = Buffer.alloc(1);
    return size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a;
  } finally {
    closeSync(fd);
  }
}

/**
 * Append records as lines, on a new line if the file ends inside one.
 * @param {string} file Its directory has to exist.
 * @param {object[]} records
 * @param {{mode?: number, flush?: boolean}} [options] As for appendFileSync.
 */
export function appendJsonlLines(file, records, options = {}) {
  if (records.length === 0) return;
  const lead = endsMidLine(file) ? "\n" : "";
  appendFileSync(file, lead + records.map(record => JSON.stringify(record)).join("\n") + "\n", { encoding: "utf8", ...options });
}

/**
 * Read the entries of a JSONL log that mention an ID. A cut-off line proves
 * nothing and must not block every later lookup of the same ID: it is counted
 * and skipped. A file that cannot be read still throws.
 * @param {string} file
 * @param {string} needle
 * @param {{warn?: (message: string) => void}} [logger]
 * @returns {object[]}
 */
export function readLoggedEvents(file, needle, logger = console) {
  const events = [];
  let unreadable = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.includes(needle)) continue;
    try { events.push(JSON.parse(line)); } catch { unreadable += 1; }
  }
  if (unreadable > 0) logger?.warn?.(`[memory-lancedb-namespaced] ignored ${unreadable} unreadable audit line(s)`);
  return events;
}

// `torn` says that the newest line is missing or cut off.
function readAuditReceipt(path) {
  let last = null;
  let torn = true;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      last = JSON.parse(line);
      torn = false;
    } catch { torn = true; }
  }
  return { last, torn };
}

/**
 * Whether a committed change of this memory still waits for its audit line, so the same request may be repeated.
 * @param {string} root Directory of the receipts, see mutationAudit.
 * @param {string} source
 * @param {string} memoryId
 * @returns {boolean}
 */
export function hasOpenAudit(root, source, memoryId) {
  if (!root || !existsSync(root)) return false;
  return readdirSync(root).filter((name) => /^\.pending-audit-[0-9a-f]{64}\.jsonl$/.test(name)).some((name) => {
    const { last } = readAuditReceipt(resolveInside(root, name));
    return !last?.done && last?.event?.source === source && last.event.memoryId === memoryId;
  });
}

/**
 * Bind an outstanding post-commit audit to this exact authorized request.
 * Store only the event and a digest, outside the possibly unavailable audit directory.
 * A retry completes the audit without entering the database mutation again.
 * A receipt whose event is unreadable leaves a note in the audit log instead.
 */
export function mutationAudit(root, workspaceDir, ctx, source, request) {
  const agentId = ctx.agentId;
  const key = createHash("sha256").update(JSON.stringify([source, agentId, workspaceDir, ctx.userPrincipal,
    ctx.conversationPrincipal, ctx.sessionKey, ctx.userId, ctx.chatId, request])).digest("hex");
  const file = () => resolveInside(root, ".pending-audit-" + key + ".jsonl");
  return {
    resume() {
      if (!root || !existsSync(root) || !existsSync(file())) return null;
      const path = file();
      const { last, torn } = readAuditReceipt(path);
      if (last && last.key !== key) throw new Error("Audit receipt mismatch");
      if (last?.done && !torn) return null;
      // A cut-off line after an open event was its closing line. Otherwise the
      // event itself is lost: record that much, then let the request run again.
      const lost = !last || Boolean(last.done);
      if (torn) console.warn(`[memory-lancedb-namespaced] audit receipt cut off (key=${key.slice(0, 12)}, event ${lost ? "lost" : "kept"})`);
      const event = lost
        ? { event: "audit.receipt_unreadable", source, agentId, timestamp: new Date().toISOString(), auditId: randomUUID() }
        : last.event;
      if (!event?.auditId || event.source !== source || event.agentId !== agentId) throw new Error("Invalid audit receipt");
      try {
        const log = resolveInside(workspaceDir, ".adaptive-learning", "destructive-ops.jsonl");
        const done = existsSync(log) && readLoggedEvents(log, event.auditId).some(entry => entry.auditId === event.auditId);
        if (!done && !appendDestructiveOpLog(workspaceDir, event)) return { ok: false, event };
        appendJsonlLines(path, [{ key, done: true }], { flush: true });
        return lost ? null : { ok: true, event };
      } catch { return { ok: false, event }; }
    },
    finish(fields) {
      const event = { ...fields, source, agentId, timestamp: new Date().toISOString(), auditId: randomUUID() };
      if (appendDestructiveOpLog(workspaceDir, event)) return true;
      try {
        mkdirSync(root, { recursive: true, mode: 0o700 });
        appendJsonlLines(file(), [{ key, event }], { mode: 0o600, flush: true });
      } catch { return false; }
      return false;
    },
  };
}
