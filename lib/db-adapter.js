import { tombstoneUniqueRow } from "./tombstone.js";
/**
 * lib/db-adapter.js — dünner Wrapper um LanceDB für Telegram-Commands.
 *
 * Stellt eine kleine API für Memory-Inspektion und -Korrektur bereit:
 *   - searchByTopic(agent, topic, opts) → Array<{id, title, score, ...}>
 *   - getCard(agent, id) → Card | null
 *   - deleteCard(agent, id) → { ok, id }
 *   - updateCard(agent, id, newContent) → { ok, id }
 *
 * Hinweis: Diese Operationen greifen auf die bestehende "memories"-Tabelle
 * (LanceDB) zu, die in MemoryDB (siehe index.js) verwaltet wird. Ein
 * separates "memory-cards"-Schema gibt es noch nicht — Phase 4.7 baut die
 * Card-Tabelle. Bis dahin werden die "memories"-Rows als Karten interpretiert,
 * indem `text`/`summary` → title gemappt wird.
 *
 * Wenn die Tabelle nicht erreichbar ist (Embedder fehlt / Plugin disabled),
 * geben Read-Operationen `[]` zurück. Schreib-Operationen werfen einen
 * descriptiven Error — der Caller fängt ihn und gibt eine User-Nachricht aus.
 */

import { buildWhereClause } from "./filter-parser.js";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSafeUuid, safeUuid, safeUuidList, safeAgentId, safeType as validateType, safeTimestamp, sqlString } from "./sql-safety.js";
import { safeWarn } from "./safe-logging.js";
import { makeBoundedCache } from "./bounded-cache.js";
import { checkAccess, CRITICAL_TYPES, logAclViolation } from "./acl-middleware.js";
import { withTimeout, TimeoutError, waitForTimeoutSettlement } from "./with-timeout.js";

import { successorId, hasMatchingSuccessor } from "./safe-update.js";
import { synthesisSensitivity } from "./memory-merge-safety.js";
import { beginCriticalReview, criticalReviewStart } from "./critical-push-state.js";
import { classificationBatch } from "./jobs/critical-classifier.js";
import { isCurrentMemoryRow, projectRecallEntry } from "./recall-pipeline.js";
import { withInventoryWrite, withMemoryWriteLock } from "./memory-write-lock.js";
import { assertCardWriteAllowed } from "./tombstone-write-guard.js";
import { isConfirmedValue, isPendingCriticalReview, isReviewMemory } from "./critical-review.js";
import { classifiableClause, isClassifiable, isOpenCriticalReview, openCriticalClause } from "./critical-selection.js";
import { getProcessSingleton } from "./process-singleton.js";
import { reportTableWrites } from "./lancedb-optimize.js";
import { describeOptimizeLockHolder, tryAcquireOptimizeLock } from "./optimize-file-lock.js";
import { describeError } from "./log-redact.js";
import { withTrueDistances } from "./score.js";
import { comparableDirectoryPath } from "./verified-path-directory.js";
import { openRowPages } from "./table-scan.js";
import { buildLexicalFtsIndex } from "./recall-lexical-arm.js";
import { groupSpeakerBody, groupSpeakerFields, groupSpeakerPrefix } from "./group-speaker-context.js";
import { isSourceMessageId } from "./source-message-id.js";
import { embeddingTextForStoredMode } from "./embedding-text.js";
import { latestMonthRange, localDate, localDayRange } from "./temporal-parser.js";
import { sliceUtf16Safe } from "./text-utils.js";

// Re-export for callers/tests that want to distinguish timeout errors.
export { TimeoutError };

// Konsistent mit index.js
const DEFAULT_BASE_DB_PATH = join(homedir(), ".openclaw", "memory", "lancedb-namespaced");
const TABLE_NAME = "memories";

// Konservative Operation-Level-Timeouts (P0 Performance-Audit K3).
// Read-Ops (query/vectorSearch/countRows) bekommen 30s (2026-08-03: von 10s
// erhöht — findRecentUnclassified/classify-recent lief unter LanceDB-Last
// wiederkehrend in den 10s-Timeout, siehe db-adapter.findRecentUnclassified
// Fehler "timed out after 10000ms" in main/bernhardine-Cron-Logs 2026-08-02).
// Write-Ops (add/delete/update) bekommen 25s — 15s reichten unter LanceDB-Last
// nicht, memory_store lief regelmäßig in den Timeout.
const DEFAULT_READ_TIMEOUT_MS = 30_000;
const DEFAULT_WRITE_TIMEOUT_MS = 25_000;
// 7.21.10: Bau eines fehlenden Volltextindex nach dem naechtlichen optimize
// (35k Zeilen: ~3 s gemessen).
const FTS_INDEX_TIMEOUT_MS = 60_000;
/** Below this much optimize budget no scalar index build is started. */
const SCALAR_INDEX_MIN_BUDGET_MS = 60_000;
/** Columns the targeted reads of recall.scopeArm / recall.neighborExpansion filter on (7.25.3). */
const RECALL_ARM_SCALAR_INDEX_COLUMNS = Object.freeze(["sessionKey", "createdAt"]);

// Ausgabegrenze des Pending-Review-Ledgers (greift nach dem where-Pushdown) und
// Fallback-Scanbreite für Query-Builder ohne where().
const PENDING_CRITICAL_LIMIT = 500;
const PENDING_CRITICAL_SCAN_LIMIT = 5_000;
const PENDING_CRITICAL_PAGE_SIZE = 250;
/** Rows without vectors in one consistent read; far above any real backlog. */
const CRITICAL_PAGE_SIZE = 50_000;

// A correction stores its successor before retiring the source. Neither
// side may change type while that pair is waiting to be reconciled.
function pendingCorrectionIds(rows) {
  const active = new Set(rows.filter(row => isActiveStatus(row.status)).map(row => row.id));
  const pending = new Set();
  for (const row of rows) {
    if (row.previousVersion && active.has(row.previousVersion) && active.has(row.id)
        && successorId(row.previousVersion) === row.id) {
      pending.add(row.previousVersion);
      pending.add(row.id);
    }
  }
  return pending;
}

// Gleiche Lesart wie findPendingCriticalReviews: nur status "active", leer
// oder fehlend zählt als lebende Karte. Tombstones (MemoryDB.tombstone setzt
// status="deleted") sind keine Kandidaten für Klassifikation oder Push.
function isActiveStatus(value) {
  return value == null || value === "" || String(value) === "active";
}

/**
 * Standard-Rückschau. Das Fenster wandert nur nach vorn — was einmal außerhalb
 * lag, wird nie wieder angesehen. Es muss das Cron-Intervall von classify-recent
 * (3 h) deshalb nicht knapp, sondern deutlich überdecken: 24 Stunden geben jeder
 * Karte rund acht Durchläufe, bevor sie altert. Das ist selbstbegrenzend, weil
 * klassifizierte Karten sofort aus dem Filter fallen.
 *
 * Vorher fest verdrahtete 30 Minuten bei 3-Stunden-Cron ⇒ 150 von 180 Minuten
 * wurden nie angesehen.
 */
const DEFAULT_UNCLASSIFIED_WINDOW_MINUTES = 1_440;

/**
 * Zeilenobergrenze je Lauf. Vorher 50 — live gemessen hatte ein Agent in Spitzen
 * 90 neue Karten je 200-Minuten-Fenster, der Rest strandete unwiederbringlich.
 */
const UNCLASSIFIED_SCAN_LIMIT = 500;

/**
 * LanceDB liefert ohne ORDER BY eine beliebige Teilmenge. Damit "neueste zuerst"
 * auch bei einem Rückstau über UNCLASSIFIED_SCAN_LIMIT hinaus stimmt, wird
 * großzügig gelesen (ohne Vektor, nur gefilterte Zeilen), im Adapter nach
 * createdAt absteigend sortiert und erst dann auf UNCLASSIFIED_SCAN_LIMIT gekappt.
 * Darüber hinaus (mehr als diese Zeilen im Fenster) bleibt die Teilmenge beliebig.
 */
const UNCLASSIFIED_READ_LIMIT = 5000;

/** Month names /memory understands, German and English, in lower case. */
export const MONTH_INDEX = Object.freeze({
  __proto__: null,
  januar: 0, februar: 1, märz: 2, maerz: 2, april: 3, mai: 4, juni: 5,
  juli: 6, august: 7, september: 8, oktober: 9, november: 10, dezember: 11,
  january: 0, february: 1, march: 2, may: 4, june: 5, july: 6, october: 9, december: 11,
});

/**
 * Berechnet ISO-Cutoff-Timestamp (ms) für eine Range-Beschreibung.
 *
 * Unterstützte Ranges:
 *   - "today" → Anfang heute (00:00 lokal)
 *   - "yesterday" → Anfang gestern bis Anfang heute
 *   - "this_week" → letzte 7 Tage rollend
 *   - "this_month" → letzte 30 Tage rollend
 *   - "month:Januar" / "month:May" → der zuletzt begonnene Monat dieses Namens
 *   - `{ from, to }` → explizite Epoch-ms-Grenzen, additiv zu den benannten
 *     Ranges (E1 Task 4 fix round 1: MemoryOps.list's `since`/`until` sind
 *     beliebige Epoch-ms-Werte, kein benanntes Vokabular). `to` fällt ohne
 *     endliche Zahl auf `now` zurück; ein nicht-endliches `from` fällt auf
 *     die bestehende Standard-Range (letzte 7 Tage) zurück.
 *
 * Kalendertage gelten in `timeZone` (IANA), sonst in der Systemzeitzone.
 */
export function computeCutoff(range, now = Date.now(), timeZone = undefined) {
  if (range && typeof range === "object") {
    if (Number.isFinite(range.from)) {
      return { from: range.from, to: Number.isFinite(range.to) ? range.to : now };
    }
    return { from: now - 7 * 86400000, to: now };
  }
  if (range === "today") {
    return { from: localDayRange(now, 0, timeZone).from, to: now };
  }
  if (range === "yesterday") {
    const { from, to } = localDayRange(now, -1, timeZone);
    return { from, to: to - 1 };
  }
  if (range === "this_week") {
    return { from: now - 7 * 86400000, to: now };
  }
  if (range === "this_month") {
    return { from: now - 30 * 86400000, to: now };
  }
  if (range && range.startsWith("month:")) {
    const monthName = range.slice("month:".length).toLowerCase();
    const idx = MONTH_INDEX[monthName];
    if (idx === undefined) return { from: 0, to: now };
    const { from, to } = latestMonthRange(idx, now, timeZone);
    return { from, to: Math.min(to - 1, now) };
  }
  // Default: letzte 7 Tage
  return { from: now - 7 * 86400000, to: now };
}

/** Display a timestamp in the same local calendar as computeCutoff. */
export function memoryDay(value, timeZone = undefined) {
  const time = new Date(Number(value)).getTime();
  if (!Number.isFinite(time)) return "";
  const d = localDate(time, timeZone);
  return [String(d.getUTCFullYear()).padStart(4, "0"), String(d.getUTCMonth() + 1).padStart(2, "0"),
    String(d.getUTCDate()).padStart(2, "0")].join("-");
}

/**
 * Mappt einen LanceDB-Row aus der `memories`-Tabelle auf ein Card-ähnliches
 * Objekt, das die Telegram-Commands erwarten.
 */
function rowToCard(row, timeZone) {
  if (!row) return null;
  const agentId = row.agentId || "";
  const workspaceId = row.workspaceId || "";
  const ownerUserId = row.ownerUserId || "";
  const created = row.createdAt
    ? memoryDay(row.createdAt, timeZone)
    : "";
  const summary = row.summary || row.text || "";
  const title = sliceUtf16Safe(summary.split("\n")[0], 0, 80) || "(ohne Titel)";
  const sourceMap = {
    __proto__: null,
    dm: "konversation",
    group: "gruppe",
    voice: "sprachnotiz",
    note: "notiz",
  };
  const source = sourceMap[row.origin] || row.origin || "notiz";
  return {
    id: row.id,
    title,
    source,
    date: created,
    text: row.text || "",
    summary: row.summary || "",
    createdAt: typeof row.createdAt === "bigint" ? Number(row.createdAt) : (Number.isFinite(Number(row.createdAt)) ? Number(row.createdAt) : 0),
    expiresAt: row.expiresAt ?? 0,
    memoryKind: row.memoryKind ?? "memory",
    origin: row.origin || "dm",
    category: row.category || "other",
    type: row.type || "",
    confirmed: isConfirmedValue(row.confirmed),
    status: row.status || "",
    memoryClass: row.memoryClass || "standard",
    neverForget: row.neverForget ?? 0,
    importance: row.importance ?? 0,
    coreMemoryScore: row.coreMemoryScore ?? 0.0,
    coreMemoryReason: row.coreMemoryReason || "",
    scope: row.scope || "agent-private",
    ownerUserId,
    agentId,
    workspaceId,
    storedBy: row.storedBy || "",
    workspaceKey: row.workspaceKey || "",
    sourceMessageRole: row.sourceMessageRole || "",
    ...(isSourceMessageId(row.sourceMessageId) ? { sourceMessageId: row.sourceMessageId } : {}),
    ...(row.origin === "group" ? { ...groupSpeakerFields(row), embeddingTextMode: row.embeddingTextMode || "raw" } : {}),
    epistemicStatus: row.epistemicStatus || "",
    validFrom: row.validFrom ?? 0,
    validUntil: row.validUntil ?? 0,
  };
}

/**
 * Erstellt einen DB-Adapter, optional mit injizierter `getTable(agent)`-Funktion.
 *
 * @param {object} [opts]
 * @param {string} [opts.basePath]   — Override für lancedb-namespaced root
 * @param {Function} [opts.getTable] — async (agent) → table | null; für Tests
 * @param {Function} [opts.getEmbedding] — async (text) → vector | null; optional
 * @param {string|null} [opts.timeZone] — IANA zone of the calendar days; default: system zone
 * @param {object} [opts.embedder]   — { embed(text) → vector }; optional, ermöglicht updateCard mit Re-Embedding
 * @param {object} [opts.logger]     — { info(), warn() }
 * @param {(agent: string) => void} [opts.onTableWrite] — called after each committed add/update through this adapter
 */
// E5 Task 6 (R10): process-wide optimize lock, keyed by resolved base path +
// agent. Several engines (and their db-adapters) share one process on OpenClaw.
const OPTIMIZE_LOCKS_KEY = "plur1bus.db-adapter.optimize-locks.v1";
/** @returns {Map<string, Promise<void>>} */
const optimizeLocks = () => getProcessSingleton(OPTIMIZE_LOCKS_KEY, () => new Map());

const NO_LOCK = Promise.resolve();
/** Optimize timeout as optimizeTable has always read it: ≥ 10 s, else 10 min. */
const resolveOptimizeTimeoutMs = (raw) => (Number.isFinite(Number(raw)) && Number(raw) >= 10_000 ? Number(raw) : 600_000);
/** true once `promise` settled, false when `ms` ran out first. */
function settlesWithin(promise, ms) {
  if (!(ms > 0)) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), ms);
    promise.then(() => { clearTimeout(timer); resolve(true); }, () => { clearTimeout(timer); resolve(true); });
  });
}

export function createDbAdapter(opts = {}) {
  const basePath = opts.basePath || DEFAULT_BASE_DB_PATH;
  const getEmbedding = opts.getEmbedding || null;
  const embedder = opts.embedder || null;
  const timeZone = opts.timeZone || undefined;
  const logger = opts.logger || { info() {}, warn() {} };
  const readTimeoutMs = Number.isFinite(opts.readTimeoutMs) ? opts.readTimeoutMs : DEFAULT_READ_TIMEOUT_MS;
  const writeTimeoutMs = Number.isFinite(opts.writeTimeoutMs) ? opts.writeTimeoutMs : DEFAULT_WRITE_TIMEOUT_MS;
  const writeGate = typeof opts.writeGate === "function" ? opts.writeGate : null;
  const assertWritable = (operation) => { writeGate?.(operation); };

  const activeOps = new Set();
  const activeOptimizeTails = new Set();
  const inFlightMethods = new Set();
  function trackNative(promise) {
    const settled = Promise.resolve(promise).then(() => {}, () => {});
    activeOps.add(settled);
    settled.finally(() => activeOps.delete(settled));
    return promise;
  }
  function trackMethod(fn, { shutdownFallback } = {}) {
    return async (...args) => {
      if (isShutdown) {
        if (typeof shutdownFallback === "function") return shutdownFallback(...args);
        throw new Error("db-adapter: shutdown in progress");
      }
      const work = Promise.resolve().then(() => fn(...args));
      const settled = work.then(() => {}, () => {});
      inFlightMethods.add(settled);
      settled.finally(() => inFlightMethods.delete(settled));
      return work;
    };
  }
  function notifyReviewChangeOnLateCommit(err, shouldNotify = () => true, expectedLabelPrefix = "") {
    if (
      err instanceof TimeoutError
      && err.settlement
      && typeof opts.onReviewChange === "function"
      && (!expectedLabelPrefix || (typeof err.label === "string" && err.label.startsWith(expectedLabelPrefix)))
    ) {
      const hook = err.settlement.then((res) => {
        if (shouldNotify(res)) opts.onReviewChange?.();
      }, () => {});
      activeOps.add(hook);
      hook.finally(() => activeOps.delete(hook));
    }
  }
  const timedRead = (promise, label) => withTimeout(trackNative(promise), readTimeoutMs, label);
  const timedWrite = (promise, label) => {
    writeGate?.trackWrite?.(promise);
    return withTimeout(trackNative(promise), writeTimeoutMs, label);
  };

  function throwIfTimeout(err) {
    if (err instanceof TimeoutError || err?.code === "migration_switching") throw err;
  }

  async function closeCachedEntry(entry) {
    if (!entry) return;
    const table = entry.table ?? entry;
    const db = entry.db ?? null;
    try {
      if (table && typeof table.close === "function") {
        await table.close();
      }
    } catch (err) {
      logger.warn?.(`db-adapter: table close failed: ${describeError(err)}`);
    }
    try { db?.close?.(); } catch { /* already closed */ }
  }

  let lancedbModule = opts.lancedbModule ?? null;
  const maxCachedTables = Number.isInteger(opts.maxTableCacheSize) && opts.maxTableCacheSize > 0
    ? opts.maxTableCacheSize
    : 50;
  const tableCache = makeBoundedCache(maxCachedTables, (_key, entry) => closeCachedEntry(entry));
  // Pro-Agent: hat die Schema-Erweiterung (type, confirmed) schon stattgefunden?
  const schemaExtended = makeBoundedCache(50);

  /**
   * Stellt sicher, dass die memories-Tabelle die Spalten `type` und `confirmed`
   * besitzt. Idempotent. Nutzt LanceDBs addColumns, das auf alten Tabellen-
   * Versionen scheitern kann — Fehler werden geloggt, aber nicht propagiert.
   */
  async function ensureClassificationColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      // Pro Spalte isoliert: ein addColumns-Fehler blockiert nicht die restlichen Spalten
      const columns = [
        { name: "type", valueSql: "''" },
        // bool als 0/1 (Int) — LanceDB-addColumns mit valueSql geht so am robustesten
        { name: "confirmed", valueSql: "0" },
        { name: "ownerUserId", valueSql: "''" },
      ];
      let allOk = true;
      for (const col of columns) {
        if (fieldNames.includes(col.name)) continue;
        try {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.addColumns:${agent}:${col.name}`);
        } catch (err) {
          await waitForTimeoutSettlement(err);
          allOk = false;
          logger.warn?.(`db-adapter: schema-erweiterung (${col.name}) für '${agent}' fehlgeschlagen: ${describeError(err)}`);
        }
      }
      // Do NOT set schemaExtended on partial failure — retry next time
      if (allOk) schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: schema-erweiterung (type/confirmed) für '${agent}' fehlgeschlagen: ${describeError(err)}`);
      // Do NOT set schemaExtended on failure — retry next time
    }
  }

  async function ensureDynamicsColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:dynamics`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.dynamics-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: 'replayCount', valueSql: '0' },
        { name: 'lastReplayed', valueSql: '0' },
        { name: 'retrievalCount', valueSql: '0' },
        // Nullable on purpose: a literal default makes the column required, and
        // releases which do not know it could no longer append a row.
        { name: 'retrievalOperationId', valueSql: "nullif('', '')" },
        { name: 'lastRetrievedAt', valueSql: '0' },
        { name: 'memoryStrength', valueSql: '1.0' },
        { name: 'halfLifeDays', valueSql: '30' },
        { name: 'lastStrengthenedAt', valueSql: '0' },
        { name: 'lastDynamicsAt', valueSql: '0' },
        { name: 'memoryClass', valueSql: "'standard'" },
        { name: 'neverForget', valueSql: '0' },
        { name: 'coreMemoryScore', valueSql: '0.0' },
        { name: 'coreMemoryReason', valueSql: "''" },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.dynamics-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: dynamics schema extension failed for '${agent}': ${describeError(err)}`);
      // Do NOT set schemaExtended on failure — retry next time
    }
  }

  async function ensureReconsolidationColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:reconsolidation`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.reconsolidation-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: 'versionNumber', valueSql: '1' },
        { name: 'previousVersion', valueSql: "''" },
        { name: 'supersededBy', valueSql: "''" },
        { name: 'updateSource', valueSql: "''" },
        { name: 'updateEvidence', valueSql: "''" },
        { name: 'reconsolidationConfidence', valueSql: '0.0' },
        { name: 'status', valueSql: "'active'" },
        { name: 'versionCreatedAt', valueSql: '0' },
        { name: 'updatedAt', valueSql: '0' },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.reconsolidation-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: reconsolidation schema extension failed for '${agent}': ${describeError(err)}`);
      // Do NOT set schemaExtended on failure — retry next time
    }
  }

  async function ensureReminderColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:reminder`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.reminder-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: 'memoryKind', valueSql: "'memory'" },
        { name: 'reminderStatus', valueSql: "''" },
        { name: 'reminderDeliveryChannel', valueSql: "''" },
        { name: 'remindAt', valueSql: '0' },
        { name: 'remindedAt', valueSql: '0' },
        { name: 'dispatchedAt', valueSql: '0' },
        { name: 'acknowledgedAt', valueSql: '0' },
        { name: 'cancelledAt', valueSql: '0' },
        { name: 'reminderKey', valueSql: "''" },
        { name: 'reminderQuestionText', valueSql: "''" },
        { name: 'dispatchCount', valueSql: '0' },
        { name: 'lastDispatchAttemptAt', valueSql: '0' },
        { name: 'nextDispatchAttemptAt', valueSql: '0' },
        { name: 'workspaceKey', valueSql: "''" },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.reminder-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: reminder schema extension failed for '${agent}': ${describeError(err)}`);
    }
  }

  /**
   * Stellt sicher, dass die memories-Tabelle die Epistemic-Status-Spalten
   * besitzt (Phase 1 — Explicit Trust State). Idempotent, non-destruktiv,
   * folgt exakt dem Muster der übrigen ensureXColumns-Funktionen.
   */
  async function ensureEpistemicStatusColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:epistemic`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.epistemic-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: 'epistemicStatus', valueSql: "''" },
        { name: 'epistemicStatusUpdatedAt', valueSql: '0' },
        { name: 'epistemicStatusActor', valueSql: "''" },
        { name: 'epistemicStatusReason', valueSql: "''" },
        { name: 'previousEpistemicStatus', valueSql: "''" },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.epistemic-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: epistemic-status schema extension failed for '${agent}': ${describeError(err)}`);
    }
  }

  /**
   * Stellt sicher, dass die memories-Tabelle die Spalte `chunkGroupId` besitzt.
   *
   * Seit 7.12.70 wird eine Nachricht mit mehreren unabhaengigen Aussagen als
   * mehrere Zeilen gespeichert (lib/memory-chunking.js). Diese Zeilen haengen
   * ueber `chunkGroupId` zusammen; die Recall-Seite deckelt darueber, wie viele
   * Teile derselben Nachricht in eine Trefferliste duerfen.
   *
   * Leer = nicht aufgeteilt. Die Recall-Seite faellt dann auf `sourceTurnId`
   * zurueck, so wie vor der Aufteilung. Bestandszeilen werden nicht angefasst.
   *
   * Idempotent und non-destruktiv, wie die uebrigen ensureXColumns-Funktionen.
   * Laeuft beim Oeffnen der Tabelle, also fuer JEDEN Agenten einzeln — ein
   * selten benutzter Store wird migriert, sobald er das erste Mal gebraucht
   * wird, und vorher schreibt auch niemand hinein.
   */
  async function ensureChunkColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:chunk`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.chunk-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: "chunkGroupId", valueSql: "''" },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.chunk-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: chunk schema extension failed for '${agent}': ${describeError(err)}`);
    }
  }

  /**
   * Stellt sicher, dass die memories-Tabelle die Valid-Time-Spalten besitzt
   * (Phase 2 — Bi-Temporal Memory). Idempotent, non-destruktiv, folgt exakt
   * dem Muster der übrigen ensureXColumns-Funktionen. `0` = kein bekanntes
   * Bound (siehe lib/valid-time.js).
   *
   * @param {string} agent validated agent identifier used for cache/log keys
   * @param {object} table LanceDB table exposing schema() and addColumns()
   * @returns {Promise<void>}
   */
  async function ensureValidTimeColumns(agent, table) {
    if (!table) return;
    const schemaKey = `${basePath}:${agent}:validtime`;
    if (schemaExtended.get(schemaKey) === true) return;
    try {
      const schema = await timedRead(table.schema(), `db-adapter.validtime-schema:${agent}`);
      const fieldNames = schema.fields.map((f) => f.name);
      const columns = [
        { name: 'validFrom', valueSql: '0' },
        { name: 'validUntil', valueSql: '0' },
      ];
      for (const col of columns) {
        if (!fieldNames.includes(col.name)) {
          assertWritable("addColumns");
          await timedWrite(table.addColumns([col]), `db-adapter.validtime-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      await waitForTimeoutSettlement(err);
      logger.warn?.(`db-adapter: valid-time schema extension failed for '${agent}': ${describeError(err)}`);
    }
  }

  // Caller kann eine eigene getTable injecten (Tests). Sonst lazy via LanceDB.
  const resolveRawTable = opts.getTable || (async (agent, strictOpen = false) => {
    if (isShutdown) return null;
    const safeAgent = safeAgentId(agent);
    tableCache.acquire(safeAgent);
    try {
      const cached = tableCache.get(safeAgent);
      if (cached !== undefined) return cached.table;
      // A miss (no directory, no table, open failure or timeout) is answered
      // for this call only and never cached: the agent's first capture
      // creates the table later in the same process, and a cached null would
      // make getCard/resolveCandidates answer not-found for it until the
      // process restarts (E1 final review I1).
      const dbDir = join(basePath, safeAgent);
      if (strictOpen ? !statSync(dbDir, { throwIfNoEntry: false }) : !existsSync(dbDir)) return null;
      let db = null;
      let table = null;
      const closeOpenHandles = async () => {
        if (table && typeof table.close === "function") {
          try { await table.close(); } catch { /* already closed */ }
        }
        table = null;
        if (db && typeof db.close === "function") {
          try { db.close(); } catch { /* already closed */ }
        }
        db = null;
      };
      try {
        if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
        if (isShutdown) return null;
        // Strong read consistency, as MemoryDB.connect has (engine/store/memory-db.js):
        // without an interval this cached table keeps the version it was
        // opened with, so a row the pooled MemoryDB writes afterwards — the
        // new version /correct's safeUpdate stores (E1 Task 8), a capture —
        // stays invisible to getCard/resolveCandidates for the process's life.
        db = await timedWrite(lancedbModule.connect(dbDir, { readConsistencyInterval: 0 }), "lancedb.connect");
        if (isShutdown) { await closeOpenHandles(); return null; }
        const names = await timedRead(db.tableNames(), "lancedb.tableNames");
        if (isShutdown || !names.includes(TABLE_NAME)) {
          // Not cached (see above), so release the connection instead of
          // opening a new one per lookup until the first capture (E1 re-review N3).
          await closeOpenHandles();
          return null;
        }
        table = await timedWrite(db.openTable(TABLE_NAME), "lancedb.openTable");
        const ensureSteps = [
          ensureClassificationColumns,
          ensureDynamicsColumns,
          ensureReconsolidationColumns,
          ensureReminderColumns,
          ensureEpistemicStatusColumns,
          ensureValidTimeColumns,
          ensureChunkColumns,
        ];
        for (const ensureStep of ensureSteps) {
          if (isShutdown) { await closeOpenHandles(); return null; }
          await ensureStep(agent, table);
        }
        if (isShutdown) {
          await closeOpenHandles();
          return null;
        }
        const existingCached = tableCache.get(safeAgent);
        if (existingCached !== undefined) {
          await closeOpenHandles();
          return existingCached.table;
        }
        if (opts.onTableWrite) reportTableWrites(table, () => opts.onTableWrite(safeAgent));
        tableCache.set(safeAgent, { db, table });
        return table;
      } catch (err) {
        if (err instanceof TimeoutError && err.settlement) {
          const settled = await waitForTimeoutSettlement(err);
          const late = settled?.status === "fulfilled" ? settled.value : null;
          if (late && late !== db && late !== table && typeof late.close === "function") {
            try { late.close(); } catch { /* already closed */ }
          }
        }
        await closeOpenHandles();
        if (strictOpen) throw err;
        if (err instanceof TimeoutError) {
          logger.warn?.(`db-adapter: timeout opening table for '${agent}': ${describeError(err)}`);
        } else {
          logger.warn?.(`db-adapter: konnte Tabelle für '${agent}' nicht öffnen: ${describeError(err)}`);
        }
        return null;
      }
    } finally {
      tableCache.release(safeAgent);
    }
  });

  const resolveTable = async (agent) => resolveRawTable(safeAgentId(agent));

  /**
   * Run `fn(table)` while holding a `tableCache` pin for `agent` across the
   * entire operation — and, on `TimeoutError` or deferred native work, until
   * those native settlements finish so LRU eviction cannot close an in-use
   * LanceDB handle.
   *
   * @param {string} agent
   * @param {(table: object|null) => Promise<T>} fn
   * @param {{ pendingNative?: Array<Promise<unknown>>|null, strictOpen?: boolean }} [leaseOpts]
   * @returns {Promise<T>}
   * @template T
   */
  async function withTable(agent, fn, { pendingNative = null, strictOpen = false } = {}) {
    const safeAgent = safeAgentId(agent);
    if (opts.getTable) {
      const table = await opts.getTable(safeAgent);
      return fn(table);
    }
    tableCache.acquire(safeAgent);
    let deferred = false;
    try {
      const table = await resolveRawTable(safeAgent, strictOpen);
      if (strictOpen && isShutdown) throw new Error("db-adapter: store is closed");
      return await fn(table);
    } catch (err) {
      const timeoutSettlement = err instanceof TimeoutError && err.settlement
        ? err.settlement
        : (err?.cause instanceof TimeoutError && err.cause.settlement ? err.cause.settlement : null);
      const waits = [];
      if (timeoutSettlement) waits.push(Promise.resolve(timeoutSettlement));
      if (Array.isArray(pendingNative) && pendingNative.length > 0) waits.push(...pendingNative);
      if (waits.length > 0) {
        deferred = true;
        Promise.allSettled(waits).finally(() => tableCache.release(safeAgent));
      }
      throw err;
    } finally {
      if (!deferred) {
        if (Array.isArray(pendingNative) && pendingNative.length > 0) {
          Promise.allSettled(pendingNative).finally(() => tableCache.release(safeAgent));
        } else {
          tableCache.release(safeAgent);
        }
      }
    }
  }

  const MAX_TOPIC_LENGTH = 2000;

  /** Throws if the store cannot be read; an empty list means that nothing matches. */
  async function searchByTopic(agent, topic, searchOpts = {}) {
    return withTable(agent, async (table) => {
    if (!table) return [];
    const limit = searchOpts.limit || 10;
    if (typeof topic === "string" && topic.length > MAX_TOPIC_LENGTH) {
      logger.warn?.(`db-adapter: searchByTopic topic exceeds ${MAX_TOPIC_LENGTH} chars (${topic.length})`);
      return [];
    }

    const filterClause = buildWhereClause(searchOpts.filters, { localDates: true, timeZone });
    // (status = 'active' OR status IS NULL) parenthesized on its own — AND
    // binds tighter than OR in SQL, so appending the epistemicStatus clause
    // without parens here would let an invalidated row with status='active'
    // through. The JS-side filters below are the actual safety boundary
    // (they run regardless of which fetch path produced the rows); this
    // clause is a DB-side optimization on top of that boundary, not a
    // substitute for it.
    const statusClause = "(status = 'active' OR status = '' OR status IS NULL) AND (epistemicStatus IS NULL OR epistemicStatus != 'invalidated')";
    const liveClause = statusClause + " AND (memoryKind IS NULL OR memoryKind = '' OR memoryKind = 'memory')" + ` AND (expiresAt IS NULL OR expiresAt = 0 OR expiresAt > ${Date.now()})`;
    const combinedClause = filterClause ? `(${liveClause}) AND (${filterClause})` : liveClause;
    // /critical edit hands off to the authorized /correct flow. Direct
    // correction and deletion must still work while a card awaits review.
    const isVisible = (row) => isReviewMemory(row) && isCurrentMemoryRow(row)
      && (!isPendingCriticalReview(row) || (searchOpts.forHumanEdit === true && searchOpts.ctx));

    const { originGate } = searchOpts;
    function accessible(card, row) {
      if (!card) return false;
      const acl = searchOpts.ctx ? checkAccess(searchOpts.ctx, card) : { allowed: true };
      if (!acl.allowed) logAclViolation(searchOpts.ctx, card, acl.reason);
      return acl.allowed && (!originGate || originGate.admits(projectRecallEntry(row)));
    }
    let results;

    if (getEmbedding) {
      try {
        const vector = await getEmbedding(topic);
        if (isShutdown) throw new Error("db-adapter: store is closed");
        if (vector && vector.length > 0) {
          let filtered = true;
          for (let size = limit * 3; ; size *= 2) {
            let rows;
            try {
              let builder = withTrueDistances(table.vectorSearch(vector), size);
              if (filtered && typeof builder.where === "function") builder = builder.where(combinedClause);
              const suffix = filtered ? "" : "-fallback";
              rows = await timedRead(builder.limit(size).toArray(), `db-adapter.searchByTopic.vectorSearch${suffix}:${agent}`);
            } catch (err) {
              throwIfTimeout(err);
              if (!filtered) throw err;
              safeWarn(logger, "searchByTopic.vectorSearch", err);
              filtered = false;
              size /= 2;
              continue;
            }
            results = [];
            for (const row of rows) {
              if (!isVisible(row)) continue;
              const card = rowToCard(row, timeZone);
              if (!accessible(card, row)) continue;
              card.score = typeof row._distance === "number" ? Math.max(0, 1 - row._distance) : 0.5;
              results.push(card);
              if (results.length >= limit) break;
            }
            // Rows of other chats count against the depth, as in memory_recall.
            if (results.length >= limit || rows.length < size || (originGate && size >= 100)) break;
          }
        }
      } catch (err) {
        throwIfTimeout(err);
        results = undefined;
        safeWarn(logger, "searchByTopic.embedding", err);
      }
    }

    // Page through the literal fallback until enough visible matches have
    // been collected. A page of unrelated rows is not evidence of absence.
    if (results === undefined) {
      try {
        const literal = value => value.toLowerCase().replace(/\s+/gu, " ").trim();
        const needle = literal(topic);
        const page = 200;
        let clause = combinedClause;
        const openScan = () => openRowPages(() => {
          const query = table.query();
          return clause && typeof query.where === "function" ? query.where(clause) : query;
        }, { read: pending => timedRead(pending, `db-adapter.searchByTopic.text:${agent}`) });
        let nextPage = openScan();
        results = [];
        for (let offset = 0; results.length < limit; offset += page) {
          let rows;
          try {
            rows = await nextPage(page);
          } catch (err) {
            throwIfTimeout(err);
            if (offset || clause === filterClause) throw err;
            clause = filterClause;
            nextPage = openScan();
            rows = await nextPage(page);
          }
          for (const row of rows) {
            if (!isVisible(row)) continue;
            const card = rowToCard(row, timeZone);
            if (!literal(card.text).includes(needle) && !literal(card.summary).includes(needle)) continue;
            if (accessible(card, row)) results.push({ ...card, score: 0.5 });
            if (results.length >= limit) break;
          }
          if (rows.length < page) break;
        }
      } catch (err) {
        throwIfTimeout(err);
        logger.warn?.(`db-adapter: text-search fehlgeschlagen für '${agent}': ${describeError(err)}`);
        throw err;
      }
    }

    return results;
    }, { strictOpen: true });
  }

  /** The card, or null if there is none or `opts.ctx` may not see it. Throws if the store cannot be read. */
  async function getCard(agent, id, opts = {}) {
    if (!isSafeUuid(id)) return null;
    return withTable(agent, async (table) => {
    if (!table) return null;
    try {
      const safe = safeUuid(id);
      const rows = await timedRead(table.query().where(`id = "${safe}"`).limit(2).toArray(), `db-adapter.getCard:${agent}/${safe}`);
      if (rows.length > 1) throw new Error("Ambiguous memory ID");
      const card = rows.length > 0 ? rowToCard(rows[0], timeZone) : null;
      if (card && opts.ctx) {
        const acl = checkAccess(opts.ctx, card);
        if (!acl.allowed) {
          logAclViolation(opts.ctx, card, acl.reason);
          return null;
        }
      }
      return card;
    } catch (err) {
      throwIfTimeout(err);
      if (err?.message === "Ambiguous memory ID") throw err;
      logger.warn?.(`db-adapter: getCard fehlgeschlagen für '${agent}/${id}': ${describeError(err)}`);
      throw err;
    }
    }, { strictOpen: true });
  }

  async function deleteCard(agent, id) {
    assertWritable("deleteCard");
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — Lösch-Operation nicht möglich.`);
    }
    const safe = safeUuid(id);
    assertWritable("deleteCard");
    await withInventoryWrite(opts.registryRoot || basePath, agent, () => {
      assertWritable("deleteCard");
      return timedWrite(table.delete(`id = "${safe}"`), `db-adapter.deleteCard:${agent}/${safe}`);
    }, () => timedRead(table.query().where(`id = "${safe}"`).toArray(), `db-adapter.deleteCard.source:${agent}/${safe}`));
    return { ok: true, id: safe };
    });
  }

  /**
   * Roh-Lesezugriff ohne Fehler-Schlucken und ohne ACL-Filter: liefert die
   * vollständige LanceDB-Zeile (inkl. status) oder null bei "nicht vorhanden".
   * Wirft bei Lesefehler — damit eine Verifikation einen Fehler nicht als
   * "nicht vorhanden" fehlinterpretiert.
   */
  async function getCardRaw(agent, id) {
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}'`);
    }
    const safe = safeUuid(id);
    const rows = await timedRead(
      table.query().where(`id = "${safe}"`).limit(2).toArray(),
      `db-adapter.getCardRaw:${agent}/${safe}`,
    );
    if (rows.length > 1) throw new Error("Ambiguous memory ID");
    return rows.length > 0 ? rows[0] : null;
    });
  }

  /**
   * Kanonischer Tombstone-Vorgang: soft-deleted die Zeile, statt sie physisch
   * zu löschen. Setzt `status="deleted"` und `epistemicStatus="invalidated"`
   * und lässt die Zeile (für Fingerprint/Audit) erhalten — sie ist damit aus
   * allen Active-Scans ausgeschlossen.
   *
   * Idempotent: eine bereits tombstoned Zeile liefert `alreadyTombstoned`.
   *
   * @param {string} agent
   * @param {string} id
   * @param {object} [values] zusätzliche (validierte) Spaltenwerte
   * @returns {Promise<{ok: boolean, id: string, alreadyTombstoned?: boolean, notFound?: boolean}>}
   */
  async function tombstoneCard(agent, id, values = {}) {
    assertWritable("tombstoneCard");
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — Tombstone-Operation nicht möglich.`);
    }
    const safe = safeUuid(id);
    return withInventoryWrite(opts.registryRoot || basePath, agent, () => timedWrite(tombstoneUniqueRow(table, safe, () => {
      assertWritable("tombstoneCard");
      return values;
    }), "db-adapter.tombstoneCard:" + agent + "/" + safe), [safe]);
    });
  }

  /**
   * Close every given version again after a restore. Unlike tombstoneCard it
   * also covers duplicate rows, and active earlier versions whose correction
   * chain leads to a deleted card that the restored store does not hold.
   *
   * @param {string} agent
   * @param {string[]} ids Deleted cards
   * @param {string[]} earlierIds Their recorded earlier versions
   * @param {object} [match]
   * @param {(row: object) => boolean} [match.isForgotten] Also close an active row that says the same
   * @param {(row: object) => boolean} [match.belongs] Leave every other row alone
   * @returns {Promise<{closed: string[], present: string[]}|null>} null without a table
   */
  async function closeDeletedVersions(agent, ids, earlierIds = [], { isForgotten, belongs } = {}) {
    assertWritable("closeDeletedVersions");
    return withTable(agent, table => table && withInventoryWrite(opts.registryRoot || basePath, agent, async () => {
      const deleted = new Set(ids.map(safeUuid));
      const targets = new Set([...deleted, ...earlierIds]);
      const label = `db-adapter.closeDeletedVersions:${agent}`;
      const columns = isForgotten || belongs
        ? (await timedRead(table.schema(), label)).fields.map(field => field.name).filter(name => name !== "vector")
        : ["id", "status"];
      const rows = await timedRead(table.query().select(columns).toArray(), label);
      const closed = new Set();
      const present = new Set();
      for (const row of rows) {
        const { id, status } = row;
        if (belongs && !belongs(row)) continue;
        if (deleted.has(id)) {
          present.add(id);
          if (status !== "deleted") closed.add(id);
        } else if (!status || status === "active") {
          if (targets.has(id) || isForgotten?.(row)) closed.add(id);
          let next = id;
          for (let step = 0; step < 50 && !closed.has(id); step += 1) {
            next = successorId(next);
            if (targets.has(next)) closed.add(id);
          }
        }
      }
      const pending = [...closed].map(safeUuid);
      for (let i = 0; i < pending.length; i += 200) {
        assertWritable("closeDeletedVersions");
        await timedWrite(table.update({
          where: `id IN (${pending.slice(i, i + 200).map(id => `"${id}"`).join(", ")})`,
          values: { status: "deleted", epistemicStatus: "invalidated" },
        }), label);
      }
      return { closed: pending, present: [...present] };
    }), { strictOpen: true });
  }

  async function updateCard(agent, id, newContent) {
    assertWritable("updateCard");
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — Update nicht möglich.`);
    }
    if (!newContent || typeof newContent !== "string") {
      throw new Error(`db-adapter: updateCard braucht string newContent`);
    }
    // Backwards-kompat: ohne embedder weiter hard-fail (alte Tests verlassen sich darauf).
    if (!embedder || typeof embedder.embed !== "function") {
      throw new Error(
        `db-adapter: updateCard braucht Embedder-Injection für Vektor-Re-Embedding. ` +
        `Workaround: /vergiss + neu speichern.`
      );
    }
    const safe = safeUuid(id);

    // 1. Bestehende Row holen
    const rows = await timedRead(table.query().where(`id = "${safe}"`).limit(2).toArray(), `db-adapter.updateCard.query:${agent}/${safe}`);
    if (rows.length === 0) {
      throw new Error(`db-adapter: Card '${safe}' nicht gefunden`);
    }
    if (rows.length !== 1 || !isCurrentMemoryRow(rows[0]) || (rows[0].memoryKind && rows[0].memoryKind !== "memory")) {
      throw new Error("Ambiguous or inactive correction target");
    }
    const existing = rows[0];
    const storedBody = groupSpeakerBody(existing);
    const storedPrefix = existing.text?.slice(0, existing.text.length - storedBody.length) || "";
    const prefix = existing.origin === "group" ? groupSpeakerPrefix(existing) || storedPrefix : "";
    const body = prefix && newContent.startsWith(prefix) ? newContent.slice(prefix.length) : newContent;
    const text = prefix + body;
    const guardContext = {
      baseDbPath: opts.registryRoot || basePath,
      agentId: agent,
      text,
      scope: existing.scope || "agent-private",
      workspaceIdentity: existing.workspaceId || existing.workspaceKey || "",
      ownerUserId: existing.ownerUserId || "",
    };
    await opts.recoverWrites?.({ getById: id => getCardRaw(agent, id) }, agent);
    const blocked = () => !assertCardWriteAllowed(guardContext).allowed
      || (prefix && !assertCardWriteAllowed({ ...guardContext, text: body }).allowed);
    const refusal = { ok: false, action: "tombstone_blocked", reason: "tombstone_blocked", id: safe };
    if (blocked()) return refusal;

    // 2. Neuer Embedding-Vektor
    const mode = prefix
      ? (["clean-v2-group", "clean-v2-group-nospeaker"].includes(existing.embeddingTextMode) ? existing.embeddingTextMode
        // 7.25.3: the corrected text has no context header, so the label drops its contextual part.
        : existing.embeddingTextMode === "clean-v2-group-contextual" ? "clean-v2-group"
          : existing.embeddingTextMode === "clean-v2-group-contextual-nospeaker" ? "clean-v2-group-nospeaker" : "raw-group")
      : "raw";
    const embedInput = embeddingTextForStoredMode(text, mode);
    const vector = await embedder.embed(embedInput.text);
    if (isShutdown) {
      throw new Error("db-adapter: shutdown in progress");
    }
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error(`db-adapter: embedder lieferte ungültigen Vektor`);
    }

    // 3. Safe Update: Neue Version erstellen, alte als superseded markieren
    const newId = successorId(safe);
    const now = Date.now();

    // 3a. Neue Version ZUERST durabel schreiben. Erst danach (3b) die alte Row
    // superseden. Reihenfolge ist kritisch: schlägt der Insert fehl oder stirbt
    // der Prozess dazwischen, bleibt die alte Row aktiv (kein Datenverlust). Bei
    // umgekehrter Reihenfolge wäre die alte Row versteckt und die neue nie
    // geschrieben → Memory unwiederbringlich verloren.
    try {
      const updated = {
        ...existing,
        id: newId,
        vector,
        text,
        summary: prefix ? prefix + body.split("\n")[0].slice(0, 200) : newContent.split("\n")[0].slice(0, 200),
        ...synthesisSensitivity([existing], text, opts.sensitivityStore),
        // LanceDB liefert int64-Spalten als BigInt; `1n + 1` wirft
        // "Cannot mix BigInt and other types". Genau daran scheiterte jedes
        // /correct — in 21 000 Zeilen entstand nie eine zweite Version, und
        // der Fehler wurde am 09.09.2026 durch ein getipptes /correct sichtbar.
        versionNumber: Number(existing.versionNumber ?? 1) + 1,
        previousVersion: existing.id,
        status: "active",
        supersededBy: "",
        updateSource: "user_correction",
        updateEvidence: `Telegram /korrigier: "${newContent.slice(0, 100)}"`,
        versionCreatedAt: now,
        updatedAt: now,
      };
      if ("sourceMessageId" in existing) updated.sourceMessageId = "";
      if ("sourceTextHash" in existing) updated.sourceTextHash = "";
      if ("embeddingTextMode" in existing) updated.embeddingTextMode = embedInput.mode;
      // 7.25.3: the new vector carries no context header; the stored one would not match it.
      if ("embeddingContextHeader" in existing) {
        updated.embeddingContextHeader = "";
        updated.embeddingContextVersion = 0;
      }
      if (updated.vector && !Array.isArray(updated.vector)) {
        updated.vector = Array.from(updated.vector);
      }
      if (blocked()) return refusal;
      if (!hasMatchingSuccessor(await getCardRaw(agent, newId), updated)) {
        if (!isCurrentMemoryRow(existing)) throw new Error("expired correction source");
        assertWritable("updateCard");
        await timedWrite(table.add([updated]), `db-adapter.updateCard.add:${agent}/${newId}`);
      }
    } catch (insertErr) {
      throwIfTimeout(insertErr);
      throw new Error(`db-adapter: updateCard insert failed: ${insertErr.message}`, { cause: insertErr });
    }

    // 3b. Alte Row als superseded markieren (neue Version existiert jetzt durabel).
    assertWritable("updateCard");
    const result = await withInventoryWrite(opts.registryRoot || basePath, agent, () => {
      assertWritable("updateCard");
      return timedWrite(table.update({
        where: `id = "${safe}"`,
        values: {
          status: "superseded",
          supersededBy: newId,
          updatedAt: now,
        },
      }), `db-adapter.updateCard.update:${agent}/${safe}`);
    }, [safe]);

    if (result?.rowsUpdated !== undefined && Number(result.rowsUpdated) !== 1) throw new Error("Unexpected supersession count");
    return { ok: true, id: newId, previousId: safe };
    });
  }

  // ─── Cron-Job Wiring (Task 6.3) ──────────────────────────────────────────

  const optimizeFileLockEnabled = opts.optimizeFileLock !== false;

  /**
   * Takes the table's cross-process optimize lock (7.25.3). A store that does
   * not exist on disk takes none (no stray directories), and a lock file that
   * cannot be used fails open to the old, in-process-only behaviour.
   * `ifBusy: "skip"` gives up at once; other callers poll until their deadline
   * (or `optimizeLockWaitMs`).
   *
   * @returns {Promise<{lock: {release: () => void}|null, busy?: object}>}
   */
  async function acquireOptimizeFileLock(agent, optimizeOpts, deadline) {
    const safeAgent = safeAgentId(agent);
    if (!existsSync(join(basePath, safeAgent))) return { lock: null };
    const skip = optimizeOpts?.ifBusy === "skip";
    const waitCap = Number(optimizeOpts?.optimizeLockWaitMs);
    const waitDeadline = Number.isFinite(waitCap) && waitCap >= 0 ? Math.min(deadline, Date.now() + waitCap) : deadline;
    let waited = false;
    for (;;) {
      const attempt = tryAcquireOptimizeLock(basePath, safeAgent, { logger });
      if (attempt.acquired) return { lock: attempt };
      if (!("holder" in attempt)) return { lock: null };
      const left = waitDeadline - Date.now();
      // Too little budget left for a rewrite (per-attempt floor 10 s) counts as a give-up, as for the in-process wait.
      if (skip || left <= 0 || (waited && waitDeadline === deadline && left < 10_000)) {
        const who = describeOptimizeLockHolder(attempt.holder);
        if (!skip) logger.warn?.(`db-adapter: optimizeTable fuer '${safeAgent}' uebersprungen: Optimize-Sperre wird von ${who} gehalten`);
        return {
          lock: null,
          busy: { ok: false, reason: `busy: optimize lock held by ${who}`, busy: true, foreignLock: true },
        };
      }
      waited = true;
      await new Promise((resolve) => setTimeout(resolve, Math.min(250, left)));
    }
  }

  /**
   * LanceDB-Fragment-Kompaktierung (table.optimize()).
   *
   * Hintergrund (2026-08-04): Jeder add()/update()-Lauf erzeugt neue Fragments.
   * Ohne Kompaktierung wachsen tausende Mini-Datafiles an (Beobachtung: ~6000
   * Files bei 9k Rows), Full-Scans wie findRecentUnclassified steigen von ~60ms
   * auf >13s und reissen unter Embedding-Drain-Last das Read-Timeout.
   * Diese Funktion ist fuer einen periodischen Maintenance-Job gedacht
   * (z.B. woechentlich). optimize() merged Fragments und pruned alte Versionen
   * (Default: aelter 7 Tage) —Rollback bleibt ueber LanceDB-Versions moeglich.
   *
   * Bewusst grosszuegiges Timeout (10min): optimize auf grossen Tabellen
   * dauert deutlich laenger als der normale Write-Timeout (25s).
   */
  async function optimizeTable(agent, optimizeOpts = {}) {
    assertWritable("optimizeTable");
    // E5 Task 6 (R10): one optimize per table path in the whole process. The
    // fragment compactors of every engine in this process, consolidate-daily
    // and the dashboard runner all land here; overlapping rewrites of one
    // table only lose to each other with commit conflicts. `ifBusy: "skip"`
    // answers `busy` at once instead of queueing behind the running one.
    // A waiter's timeoutMs includes its wait for the lock (fix round 1, M1).
    const lockKey = `${comparableDirectoryPath(basePath)}\u0000${safeAgentId(agent)}`;
    const locks = optimizeLocks();
    if (optimizeOpts?.ifBusy === "skip" && locks.has(lockKey)) return { ok: false, reason: "busy", busy: true };
    const deadline = Date.now() + resolveOptimizeTimeoutMs(optimizeOpts?.timeoutMs);
    const previous = locks.get(lockKey) ?? NO_LOCK;
    let ranOptimize = false;
    // 7.25.3: advisory cross-process lock (lib/optimize-file-lock.js), held
    // until the native optimize has really ended, like the in-process lock.
    let fileLock = null;
    // Native index builds that outlived their timeout (7.25.3); the locks are
    // held until they have really ended, like for a timed-out optimize.
    const pendingNative = [];
    const run = (async () => {
      if (!(await settlesWithin(previous, deadline - Date.now()))) {
        return { ok: false, reason: "busy: lock wait exceeded timeoutMs", busy: true };
      }
      // Too little budget left for a rewrite after the wait (the per-attempt
      // floor is 10 s): give up rather than overrun the caller's timeout.
      if (previous !== NO_LOCK && deadline - Date.now() < 10_000) {
        return { ok: false, reason: "busy: lock wait exceeded timeoutMs", busy: true };
      }
      if (optimizeFileLockEnabled && optimizeOpts?.crossProcessLock !== false) {
        const taken = await acquireOptimizeFileLock(agent, optimizeOpts, deadline);
        if (taken.busy) return taken.busy;
        fileLock = taken.lock;
      }
      assertWritable("optimizeTable");
      ranOptimize = true;
      return optimizeTableUnlocked(agent, optimizeOpts, deadline, pendingNative);
    })();
    // The lock is released only once this caller's work has really ended: a
    // waiter that gave up keeps the queue behind the holder it waited for, and
    // a timed-out optimize holds the lock until LanceDB's own optimize()
    // settles (fix round 1, I1) — withTimeout leaves it running.
    const tail = run.then(
      () => (ranOptimize ? undefined : previous),
      (err) => (err?.settlement ? err.settlement : undefined),
    ).then(() => {}, () => {})
      .then(() => (pendingNative.length > 0 ? Promise.allSettled(pendingNative) : undefined))
      .then(() => { fileLock?.release(); });
    locks.set(lockKey, tail);
    activeOptimizeTails.add(tail);
    tail.then(() => {
      activeOptimizeTails.delete(tail);
      if (locks.get(lockKey) === tail) locks.delete(lockKey);
    });
    return run;
  }

  /**
   * Builds the lexical arm's full-text index on `text` if the table lacks it
   * (lib/recall-lexical-arm.js, buildLexicalFtsIndex). Never throws.
   *
   * @param {object} table LanceDB table
   * @param {string} agent agent id (log label)
   * @returns {Promise<{built: true, ms: number}|{present: true}|{failed: true, error: string}>}
   */
  async function ensureAgentFtsIndex(table, agent, pendingNative = null) {
    try {
      assertWritable("createIndex");
      if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
      assertWritable("createIndex");
      const result = await withTimeout(
        buildLexicalFtsIndex(table, { Index: lancedbModule.Index }),
        FTS_INDEX_TIMEOUT_MS,
        `db-adapter.ftsIndex:${agent}`,
      );
      return result.built ? { built: true, ms: result.ms } : { present: true };
    } catch (err) {
      if (err instanceof TimeoutError && err.settlement && Array.isArray(pendingNative)) {
        pendingNative.push(Promise.resolve(err.settlement));
      }
      logger.warn?.(`db-adapter: Volltextindex fuer '${agent}' nicht angelegt: ${describeError(err)}`);
      return { failed: true, error: describeError(err) };
    }
  }

  /**
   * Creates BTree indexes on `sessionKey` and `createdAt` if the table has no
   * index on that column (7.25.3). The targeted reads of recall.scopeArm and
   * recall.neighborExpansion filter on both; without an index each read is a
   * full scan. Idempotent (an existing index of any type is left alone, never
   * rebuilt), runs only inside the optimize lock, never throws.
   *
   * Respects the optimize deadline: with less than 60 s left the step is
   * skipped (`skipped: "deadline"`), and each createIndex gets
   * min(60 s, time left). A build that outlives its timeout keeps running
   * natively; its settlement goes to `pendingNative` so the caller keeps its
   * locks until it has ended.
   *
   * @param {object} table LanceDB table
   * @param {string} agent agent id (log label)
   * @param {number} [deadline] absolute end of the optimize budget (epoch ms)
   * @param {Array<Promise<unknown>>} [pendingNative] collects settlements of timed-out builds
   * @returns {Promise<{created: string[], present: string[], failed: string[], skipped?: string}|{failed: true, error: string}>}
   */
  async function ensureAgentScalarIndexes(table, agent, deadline = Infinity, pendingNative = []) {
    try {
      if (typeof table?.listIndices !== "function" || typeof table?.createIndex !== "function") {
        return { created: [], present: [], failed: [], unsupported: true };
      }
      if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
      const btree = lancedbModule.Index?.btree;
      if (typeof btree !== "function") return { created: [], present: [], failed: [], unsupported: true };
      const existing = await withTimeout(table.listIndices(), 30_000, `db-adapter.scalarIndexes.list:${agent}`);
      const indices = Array.isArray(existing) ? existing : [];
      const out = { created: [], present: [], failed: [] };
      for (const column of RECALL_ARM_SCALAR_INDEX_COLUMNS) {
        if (indices.some((idx) => Array.isArray(idx?.columns) && idx.columns.length === 1 && idx.columns[0] === column)) {
          out.present.push(column);
          continue;
        }
        const left = deadline - Date.now();
        if (left < SCALAR_INDEX_MIN_BUDGET_MS) {
          out.skipped = "deadline";
          logger.warn?.(`db-adapter: Skalarindex '${column}' fuer '${agent}' uebersprungen: Optimize-Budget fast aufgebraucht`);
          continue;
        }
        try {
          assertWritable("createIndex");
          await withTimeout(
            table.createIndex(column, { config: btree(), replace: false }),
            Math.min(FTS_INDEX_TIMEOUT_MS, left),
            `db-adapter.scalarIndex:${agent}:${column}`,
          );
          out.created.push(column);
        } catch (err) {
          if (err instanceof TimeoutError && err.settlement) pendingNative.push(Promise.resolve(err.settlement));
          logger.warn?.(`db-adapter: Skalarindex '${column}' fuer '${agent}' nicht angelegt: ${describeError(err)}`);
          out.failed.push(column);
        }
      }
      return out;
    } catch (err) {
      if (err instanceof TimeoutError && err.settlement) pendingNative.push(Promise.resolve(err.settlement));
      logger.warn?.(`db-adapter: Skalarindexe fuer '${agent}' nicht geprueft: ${describeError(err)}`);
      return { failed: true, error: describeError(err) };
    }
  }

  async function optimizeTableUnlocked(agent, optimizeOpts = {}, lockDeadline = null, pendingNative = []) {
    // After shutdown() the adapter starts no rewrite: a lock waiter that gets
    // its turn during close must not reopen and cache a table (fix round 1, M2).
    if (isShutdown) return { ok: false, reason: "shutdown" };
    return withTable(agent, async (table) => {
    if (!table) return { ok: false, reason: "no-table" };
    // 7.12.31: Fragment-Statistik vor/nach dem Lauf (LanceDB ≥ 0.20 hat
    // table.stats(); aeltere Builds liefern null), Timeout konfigurierbar.
    // ifBusy/quietConflicts steuern nur diesen Wrapper, nicht table.optimize.
    const {
      timeoutMs: rawTimeoutMs,
      ifBusy: _ifBusy,
      crossProcessLock: _crossProcessLock,
      optimizeLockWaitMs: _optimizeLockWaitMs,
      quietConflicts,
      ensureFtsIndex,
      ensureScalarIndexes,
      retryDelayMs: rawRetryDelayMs,
      maxAttempts: rawMaxAttempts,
      ...lanceOpts
    } = optimizeOpts || {};
    // quietConflicts (E5 Task 6, R11): the fragment compactor retries at its
    // next check, so conflict retries and a conflict-only failure log at debug.
    const conflictLog = quietConflicts === true ? (logger.debug?.bind(logger) ?? (() => {})) : (logger.warn?.bind(logger) ?? (() => {}));
    const timeoutMs = resolveOptimizeTimeoutMs(rawTimeoutMs);
    const snapshot = async () => {
      if (typeof table.stats !== "function") return null;
      try { return await withTimeout(table.stats(), 30_000, `db-adapter.stats:${agent}`); } catch (err) {
        if (err instanceof TimeoutError && err.settlement) pendingNative.push(Promise.resolve(err.settlement));
        return null;
      }
    };
    // 7.12.45: Ein Rewrite verliert gegen gleichzeitige Updates (Capture,
    // Outcome-Dynamik) mit "Retryable commit conflict … Please retry" —
    // 11.09.2026 bei bernhardine und heisenberg. LanceDB meint das woertlich:
    // bis zu drei Anlaeufe mit kurzer Pause, innerhalb des Gesamtbudgets.
    const isRetryableConflict = (err) => /retryable commit conflict|preempted by concurrent|please retry/i.test(String(err?.message || err));
    const retryDelayMs = Number.isFinite(Number(rawRetryDelayMs)) ? Math.max(0, Number(rawRetryDelayMs)) : 3000;
    // 13.09.2026: drei Versuche im Abstand von drei Sekunden verloren jede
    // Nacht gegen Emotions-, Dynamik- und Zaehler-Updates ("preempted by
    // concurrent transaction Update"); Bernds Tabelle stand bei 1522
    // Fragmenten. Zwoelf Versuche mit wachsendem Abstand (3 s … 60 s) finden
    // eine Schreiblluecke; die Gesamtwartezeit bleibt unter dem Timeout.
    const maxAttempts = Number.isFinite(Number(rawMaxAttempts)) && Number(rawMaxAttempts) >= 1
      ? Math.floor(Number(rawMaxAttempts)) : 12;
    const retryDelayFor = (attempt) => Math.min(60_000, retryDelayMs * 2 ** Math.max(0, attempt - 1));
    const deadline = Number.isFinite(lockDeadline) ? lockDeadline : Date.now() + timeoutMs;
    try {
      const before = await snapshot();
      const startedAt = Date.now();
      let stats;
      let attempts = 0;
      for (;;) {
        attempts += 1;
        try {
          if (attempts > 1 && typeof table.checkoutLatest === "function") {
            await withTimeout(
              table.checkoutLatest(),
              Math.max(5_000, deadline - Date.now()),
              `db-adapter.checkoutLatest:${agent}`,
            );
          }
          assertWritable("optimizeTable");
          stats = await withTimeout(
            table.optimize(lanceOpts),
            Math.max(10_000, deadline - Date.now()),
            `db-adapter.optimize:${agent}`,
          );
          break;
        } catch (err) {
          throwIfTimeout(err);
          const nextDelayMs = retryDelayFor(attempts);
          if (!isRetryableConflict(err) || attempts >= maxAttempts || Date.now() + nextDelayMs >= deadline) throw err;
          conflictLog(`db-adapter: optimizeTable fuer '${agent}' kollidierte mit einem gleichzeitigen Update (Versuch ${attempts}/${maxAttempts}), neuer Anlauf in ${nextDelayMs} ms`);
          await new Promise((resolve) => setTimeout(resolve, nextDelayMs));
        }
      }
      const ms = Date.now() - startedAt;
      const after = await snapshot();
      // 7.21.10: a missing full-text index of the lexical arm is built here,
      // inside the optimize lock, never in the recall. Fail-open.
      const ftsIndex = ensureFtsIndex === true ? await ensureAgentFtsIndex(table, agent, pendingNative) : null;
      // 7.25.3: BTree indexes on sessionKey/createdAt for the targeted reads of
      // scopeArm and neighborExpansion, same place and same fail-open rule.
      const scalarIndexes = ensureScalarIndexes === true ? await ensureAgentScalarIndexes(table, agent, deadline, pendingNative) : null;
      return { ok: true, stats, before, after, ms, attempts, ...(ftsIndex ? { ftsIndex } : {}), ...(scalarIndexes ? { scalarIndexes } : {}) };
    } catch (err) {
      throwIfTimeout(err);
      const conflict = isRetryableConflict(err);
      (conflict ? conflictLog : (logger.warn?.bind(logger) ?? (() => {})))(`db-adapter: optimizeTable fehlgeschlagen fuer '${agent}': ${describeError(err)}`);
      return conflict ? { ok: false, reason: describeError(err), conflict: true } : { ok: false, reason: describeError(err) };
    }
    }, { pendingNative });
  }

  /**
   * Fragment count of the agent's table (E5 Task 6), from
   * `table.stats().fragmentStats.numFragments`. No table, a build without
   * stats(), a non-numeric count, an error, shutdown, or 5 s spent opening
   * the table and reading its stats → null, so the caller can tell "unknown"
   * from "0" (R9, fix round 1 M4).
   */
  async function fragmentCount(agent) {
    if (isShutdown) return null;
    const op = trackNative((async () => {
      const handle = await resolveStatsTable(agent);
      if (!handle) return null;
      try {
        const { table } = handle;
        if (!table || typeof table.stats !== "function") return null;
        const stats = await table.stats();
        const n = stats?.fragmentStats?.numFragments;
        if (typeof n === "bigint") return Number(n);
        return typeof n === "number" && Number.isFinite(n) ? n : null;
      } finally {
        handle.release?.();
      }
    })());
    try {
      return await withTimeout(op, 5_000, `db-adapter.fragmentCount:${agent}`);
    } catch {
      return null;
    }
  }

  // Stats-only tables (fix round 1, M3). The fragment compactor reads stats
  // in the background; opening through resolveTable would run the
  // ensure*Columns migrations (addColumns) beside captures. A table this
  // adapter already opened is reused; otherwise a separate connection opens
  // the table without migrations, and shutdown() closes it.
  const statsTables = new Map();
  async function resolveStatsTable(agent) {
    const safeAgent = safeAgentId(agent);
    if (opts.getTable) {
      const table = await opts.getTable(safeAgent);
      return table ? { table, release: null } : null;
    }
    const cached = tableCache.get(safeAgent);
    if (cached) {
      const table = cached.table ?? cached;
      tableCache.acquire(safeAgent);
      return { table, release: () => tableCache.release(safeAgent) };
    }
    let pending = statsTables.get(safeAgent);
    if (!pending) {
      pending = openStatsTable(safeAgent);
      statsTables.set(safeAgent, pending);
      // A miss is not cached: the first capture creates the table later.
      pending.then((entry) => { if (!entry && statsTables.get(safeAgent) === pending) statsTables.delete(safeAgent); });
    }
    const entry = await pending;
    return entry?.table ? { table: entry.table, release: null } : null;
  }
  async function openStatsTable(safeAgent) {
    const dbDir = join(basePath, safeAgent);
    if (!existsSync(dbDir)) return null;
    let db = null;
    try {
      if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
      db = await lancedbModule.connect(dbDir, { readConsistencyInterval: 0 });
      const names = await db.tableNames();
      const table = names.includes(TABLE_NAME) ? await db.openTable(TABLE_NAME) : null;
      if (!table || isShutdown) {
        try { table?.close?.(); } catch { /* already closed */ }
        try { db.close?.(); } catch { /* already closed */ }
        return null;
      }
      return { db, table };
    } catch {
      try { db?.close?.(); } catch { /* already closed */ }
      return null;
    }
  }

  // Check neighboring versions even if one of them fell outside the query
  // window. The write paths call this again under the memory lock.
  async function pendingVersions(table, rows) {
    if (!rows.some(row => "previousVersion" in row)) return pendingCorrectionIds(rows);
    const query = table.query();
    if (typeof query.where !== "function") return pendingCorrectionIds(rows);
    const neighbors = [];
    for (let i = 0; i < rows.length; i += PENDING_CRITICAL_LIMIT) {
      const adjacent = rows.slice(i, i + PENDING_CRITICAL_LIMIT).flatMap(row => [row.previousVersion, successorId(row.id)]);
      let builder = table.query().where("id IN (" + safeUuidList(adjacent, adjacent.length) + ")");
      if (typeof builder.select === "function" && rows.every(row => "status" in row)) {
        builder = builder.select(["id", "status", "previousVersion"]);
      }
      neighbors.push(...await timedRead(builder.toArray(), "db-adapter.pendingVersions"));
    }
    return pendingCorrectionIds([...rows, ...neighbors]);
  }

  // Apply the output cap after eligibility and correction checks. All pages
  // come from one table version: otherwise a decision made in between could
  // shift an open card past the scan and make its short reference look unique.
  async function criticalRows(table, filter, columns, eligible, limit, label, { all = false, strict = false, project = row => row } = {}) {
    async function read(where) {
      const result = [];
      const seen = new Set();
      let unusable = 0;
      const finish = rows => {
        if (unusable) logger.warn?.(`db-adapter: ${label} skipped ${unusable} card(s) without a UUID`);
        return rows;
      };
      const wide = where || columns.length;
      const pageSize = wide ? CRITICAL_PAGE_SIZE : PENDING_CRITICAL_PAGE_SIZE;
      let offset = 0;
      const nextPage = openRowPages(() => {
        let query = table.query();
        if (where) query = query.where(where);
        return columns.length && typeof query.select === "function" ? query.select(columns) : query;
      }, { read: pending => timedRead(pending, "db-adapter." + label + ":" + offset) });
      const paged = typeof table.query().offset === "function";
      for (;;) {
        if (isShutdown || (!wide && !all && offset >= PENDING_CRITICAL_SCAN_LIMIT)) throw new Error("Incomplete critical card scan");
        const page = await nextPage(paged ? pageSize : CRITICAL_PAGE_SIZE);
        const matches = page.filter(row => !seen.has(row.id) && eligible(row));
        // No write path accepts another ID. Such a card must not cost a model call.
        const candidates = matches.filter(row => isSafeUuid(row.id));
        unusable += matches.length - candidates.length;
        for (const row of candidates) seen.add(row.id);
        const pending = await pendingVersions(table, candidates);
        result.push(...candidates.filter(row => !pending.has(row.id)).map(project).filter(Boolean));
        if (!all && result.length >= limit) return finish(result.slice(0, limit));
        if (!page.length) return finish(result);
        if (!paged) {
          if (page.length >= CRITICAL_PAGE_SIZE) throw new Error("Incomplete critical card scan");
          return finish(result);
        }
        offset += page.length;
      }
    }
    if (filter && typeof table.query().where === "function") {
      try { return await read(filter); }
      catch (err) {
        throwIfTimeout(err);
        // Only an expression this table cannot evaluate justifies reading it whole.
        if (strict || !/filter expression|field named|schema error|invalid user input|coerc/i.test(String(err?.message))) throw err;
        safeWarn(logger, label + ".where", err);
      }
    }
    return read(null);
  }

  /** Column names with their Arrow types; empty if the schema is unreadable. */
  async function criticalColumns(table, label) {
    if (typeof table.schema !== "function") return new Map();
    try {
      const schema = await timedRead(table.schema(), "db-adapter." + label + ".schema");
      return new Map((schema?.fields ?? []).filter(field => typeof field?.name === "string").map(field => [field.name, field.type]));
    } catch (err) {
      throwIfTimeout(err);
      safeWarn(logger, label + ".schema", err);
      return new Map();
    }
  }

  async function findRecentUnclassified(agent, { sinceMinutes } = {}) {
    return withTable(agent, async (table) => {
      if (!table) return [];
      const fenster = Number(sinceMinutes) > 0 ? Number(sinceMinutes) : DEFAULT_UNCLASSIFIED_WINDOW_MINUTES;
      const cutoffMs = Date.now() - fenster * 60_000;
      // select() ohne 'vector' (2026-08-04) — sonst materialisiert LanceDB pro
      // Row den kompletten Embedding-Vektor. Die Spaltenliste kommt aus dem
      // live-Schema, damit Schema-Erweiterungen nicht brechen.
      const readSchema = () => timedRead(table.schema(), `db-adapter.findRecentUnclassified.schema:${agent}`);
      let schema = await readSchema();
      const writable = () => ["type", "confirmed"].every(name => schema.fields.some(field => field.name === name));
      if (!writable()) {
        // An earlier migration failed. Without these columns every model call would be wasted.
        await ensureClassificationColumns(agent, table);
        schema = await readSchema();
        if (!writable()) throw new Error("Classification columns are missing");
      }
      const columns = new Map(schema.fields.map(field => [field.name, field.type]));
      const selectColumns = [...columns.keys()].filter(name => name !== "vector");
      const whereClause = [`createdAt >= ${cutoffMs}`, classifiableClause(columns)].filter(Boolean).join(" AND ");
      const select = (where, limit) => criticalRows(table, where, selectColumns, isClassifiable, limit,
        "findRecentUnclassified", { strict: true });
      const newestFirst = (a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
      const eligible = (await select(whereClause, UNCLASSIFIED_READ_LIMIT)).sort(newestFirst);
      const turns = new Set(eligible.slice(0, UNCLASSIFIED_SCAN_LIMIT).map(row => row.sourceTurnId).filter(Boolean));
      let selected = eligible.filter((row, i) => i < UNCLASSIFIED_SCAN_LIMIT || turns.has(row.sourceTurnId));
      if (eligible.length >= UNCLASSIFIED_READ_LIMIT && turns.size && columns.has("sourceTurnId")) {
        // The first query may have stopped between the whole and its parts.
        // Query only candidate turns, and never classify an incomplete result.
        selected = selected.filter(row => !turns.has(row.sourceTurnId));
        let batch = [...turns];
        while (batch.length) {
          const turnList = batch.map(turn => sqlString(turn)).join(", ");
          const complete = await select(`${whereClause} AND sourceTurnId IN (${turnList})`, UNCLASSIFIED_READ_LIMIT + 1);
          if (complete.length > UNCLASSIFIED_READ_LIMIT) {
            // Defer the tail instead of starving the entire backlog.
            batch = batch.slice(0, Math.floor(batch.length / 2));
            continue;
          }
          const queried = new Set(batch);
          selected.push(...complete.filter(row => queried.has(row.sourceTurnId)));
          selected.sort(newestFirst);
          break;
        }
      }
      const candidates = selected
        .map((r) => {
          const card = rowToCard(r, timeZone);
          // chunkGroupId/sourceTurnId: der Classifier erkennt daran Teilstücke,
          // deren Ganzes im selben Capture-Batch liegt (7.18.4).
          return card
            ? {
              ...card,
              content: r.text || r.summary || "",
              chunkGroupId: r.chunkGroupId || "",
              sourceTurnId: r.sourceTurnId || "",
            }
            : null;
        })
        .filter(Boolean);
      return classificationBatch(candidates, UNCLASSIFIED_SCAN_LIMIT);
    }, { strictOpen: true });
  }

  async function updateCardType(agent, id, type, coveredIds = [], { onlyUnclassified = false } = {}) {
    assertWritable("updateCardType");
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — updateCardType nicht möglich.`);
    }
    const safeId = safeUuid(id);
    const safeType = validateType(type);
    if (!Array.isArray(coveredIds) || coveredIds.length >= UNCLASSIFIED_SCAN_LIMIT) throw new Error("Invalid classification group");
    const ids = [...new Set([safeId, ...coveredIds.map(part => safeUuid(part))])];
    return withMemoryWriteLock(ids.map(key => (opts.registryRoot || basePath) + ":" + key), async () => {
      try {
        const where = ids.length > 1 ? `id IN (${safeUuidList(ids, UNCLASSIFIED_SCAN_LIMIT)})` : `id = "${safeId}"`;
        const rows = await timedRead(table.query().where(where).limit(ids.length + 1).toArray(), "db-adapter.updateCardType.query");
        if (rows.length !== ids.length || new Set(rows.map(row => row.id)).size !== ids.length
            || rows.some(row => !ids.includes(row.id) || !isCurrentMemoryRow(row))) throw new Error("Stale classification group");
        if (!rows.every(onlyUnclassified ? isClassifiable : isReviewMemory)) {
          return { ok: false, error: "stale_classification" };
        }
        const pending = await pendingVersions(table, rows);
        if (ids.some(key => pending.has(key))) throw new Error("Pending correction");
        const result = await withInventoryWrite(opts.registryRoot || basePath, agent, () => {
          assertWritable("updateCardType");
          // The queue for this lock can outlast a card's lifetime.
          if (!rows.every(row => isCurrentMemoryRow(row))) throw new Error("Stale classification group");
          if (onlyUnclassified && CRITICAL_TYPES.includes(safeType)) {
            beginCriticalReview(opts.registryRoot || basePath, agent, rows, safeType);
          }
          return timedWrite(table.update({
            // Reclassification never inherits a decision on an earlier type.
            values: CRITICAL_TYPES.includes(safeType) ? { type: safeType, confirmed: 0 } : { type: safeType },
            where,
          }), `db-adapter.updateCardType:${agent}/${safeId}`);
        });
        if (result?.rowsUpdated !== undefined && Number(result.rowsUpdated) !== ids.length) throw new Error("Unexpected classification count");
        if (CRITICAL_TYPES.includes(safeType)) opts.onReviewChange?.();
        return { ok: true, id: safeId, type: safeType };
      } catch (err) {
        if (CRITICAL_TYPES.includes(safeType)) {
          notifyReviewChangeOnLateCommit(
            err,
            (res) => res?.rowsUpdated === undefined || Number(res.rowsUpdated) === ids.length,
            "db-adapter.updateCardType:",
          );
        }
        throwIfTimeout(err);
        throw new Error(`db-adapter: updateCardType failed: ${err.message}`, { cause: err });
      }
    });
    });
  }

  async function findUnconfirmedCritical(agent, { olderThan = 0, scanLimit } = {}) {
    return withTable(agent, async (table) => {
      if (!table) return [];
      const safeOlderThan = safeTimestamp(Number(olderThan) || 0);
      // The limit is an output bound. Keep the legacy no-where scan bounded even
      // when a caller supplies an unreasonably large value.
      const requestedLimit = Number(scanLimit);
      const grenze = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.max(1, Math.floor(requestedLimit)), PENDING_CRITICAL_SCAN_LIMIT)
        : PENDING_CRITICAL_LIMIT;
      const columns = await criticalColumns(table, "findUnconfirmedCritical");
      const whereClause = `createdAt <= ${safeOlderThan} AND ${openCriticalClause(columns)}`;
      let reviewStart = criticalReviewStart(opts.registryRoot || basePath, agent);
      const isStale = (r) => {
        const value = reviewStart(r);
        if (value === null || value === undefined) return false;
        const createdAt = typeof value === "number" || typeof value === "bigint" || typeof value === "string"
          ? Number(value)
          : Number.NaN;
        return Number.isFinite(createdAt) && createdAt <= safeOlderThan;
      };
      const isStalePending = (r) => isOpenCriticalReview(r) && isStale(r);

      const selectColumns = [...columns.keys()].filter(name => name !== "vector");
      const rows = await criticalRows(table, whereClause, selectColumns, isStalePending, grenze, "findUnconfirmedCritical");
      // A classification may have become visible during the paged scan.
      if (rows.length) reviewStart = criticalReviewStart(opts.registryRoot || basePath, agent);
      return rows.filter(isStale)
        .map((r) => {
          const card = rowToCard(r, timeZone);
          return card ? { ...card, type: r.type } : null;
        })
        .filter(Boolean);
    }, { strictOpen: true });
  }

  async function markConfirmed(agent, id) {
    assertWritable("markConfirmed");
    return withTable(agent, async (table) => {
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — markConfirmed nicht möglich.`);
    }
    const safeId = safeUuid(id);
    return withMemoryWriteLock([`${opts.registryRoot || basePath}:${safeId}`], async () => {
      try {
        const existing = await timedRead(
          table.query().where(`id = "${safeId}"`).limit(2).toArray(),
          `db-adapter.markConfirmed.query:${agent}/${safeId}`,
        );
        if (existing.length === 0) throw new Error("Card not found");
        if (existing.length > 1) throw new Error("Ambiguous memory ID");
        if ((await pendingVersions(table, existing)).has(safeId)) throw new Error("Pending correction");
        assertWritable("markConfirmed");
        // confirmed als Int (1) — addColumns nutzt 0 als Default
        const result = await timedWrite(table.update({
          values: { confirmed: 1 },
          where: `id = "${safeId}"`,
        }), `db-adapter.markConfirmed:${agent}/${safeId}`);
        if (result?.rowsUpdated !== undefined && Number(result.rowsUpdated) !== 1) {
          throw new Error("Unexpected confirmation count");
        }
        opts.onReviewChange?.();
        return { ok: true, id: safeId };
      } catch (err) {
        notifyReviewChangeOnLateCommit(
          err,
          (res) => res?.rowsUpdated === undefined || Number(res.rowsUpdated) === 1,
          "db-adapter.markConfirmed:",
        );
        throwIfTimeout(err);
        throw new Error(`db-adapter: markConfirmed failed: ${err.message}`, { cause: err });
      }
    });
    });
  }

  // Apply a decision only while this exact card still awaits review. Human
  // edits create a new id. A stale button must not overwrite a newer type,
  // a tombstone, or an earlier decision on the same id.
  async function resolveCriticalReview(agent, id, accepted, expectedType) {
    const operation = accepted ? "markCriticalAccepted" : "markCriticalRejected";
    assertWritable(operation);
    return withTable(agent, async (table) => {
    if (!table) throw new Error(`db-adapter: no table for ${operation}`);
    const safeId = safeUuid(id);
    const types = expectedType == null ? CRITICAL_TYPES : CRITICAL_TYPES.filter((t) => t === expectedType);
    if (types.length === 0) return { ok: false, error: "not_pending" };
    return withMemoryWriteLock([`${opts.registryRoot || basePath}:${safeId}`], async () => {
      try {
        const existing = await timedRead(
          table.query().where(`id = ${sqlString(safeId)}`).limit(2).toArray(),
          `db-adapter.${operation}.query:${agent}/${safeId}`,
        );
        if (existing.length > 1) throw new Error("Ambiguous memory ID");
        if (existing.length && !(isOpenCriticalReview(existing[0]) && types.includes(existing[0].type))) return { ok: false, error: "not_pending" };
        if ((await pendingVersions(table, existing)).has(safeId)) return { ok: false, error: "not_pending" };
        const schema = await timedRead(table.schema(), `db-adapter.${operation}.schema:${agent}`);
        const columns = new Map(schema.fields.map(field => [field.name, field.type]));
        const where = `id = ${sqlString(safeId)} AND ${openCriticalClause(columns, types)}`;
        assertWritable(operation);
        const result = await timedWrite(table.update({
          // Reject dismisses the critical label, leaving the card as a plain note.
          values: accepted ? { confirmed: 1 } : { confirmed: 1, type: "note" },
          where,
        }), `db-adapter.${operation}:${agent}/${safeId}`);
        if (Number(result?.rowsUpdated) === 0) return { ok: false, error: "not_pending" };
        if (result?.rowsUpdated !== undefined && Number(result.rowsUpdated) !== 1) {
          throw new Error("Unexpected critical review update count");
        }
        opts.onReviewChange?.();
        return { ok: true, id: safeId, status: accepted ? "accepted" : "rejected" };
      } catch (err) {
        notifyReviewChangeOnLateCommit(
          err,
          (res) => Number(res?.rowsUpdated) !== 0 && (res?.rowsUpdated === undefined || Number(res.rowsUpdated) === 1),
          `db-adapter.${operation}:`,
        );
        throwIfTimeout(err);
        throw new Error(`db-adapter: ${operation} failed: ${err.message}`, { cause: err });
      }
    });
    });
  }

  function markCriticalAccepted(agent, id, expectedType) {
    return resolveCriticalReview(agent, id, true, expectedType);
  }

  function markCriticalRejected(agent, id, expectedType) {
    return resolveCriticalReview(agent, id, false, expectedType);
  }

  /**
   * Pending-Review-Ledger: alle unbestätigten Critical-Karten eines Agents.
   * Basis für die Kurzreferenz-Auflösung im autorisierten Scope.
   *
   * Der Typ-/Status-Filter läuft als where-Klausel in der DB. Das Limit begrenzt
   * danach nur noch die Ausgabemenge — nicht mehr, wie früher, welche Zeilen
   * überhaupt betrachtet werden.
   */
  async function findPendingCriticalReviews(agent, listOpts = {}) {
    return withTable(agent, async (table) => {
    if (!table) return [];
    try {
      const columns = await criticalColumns(table, "findPendingCriticalReviews");
      const selectColumns = [...columns.keys()].filter(name => name !== "vector");
      // isOpenCriticalReview decides, whichever way the rows were read. The
      // clause keeps closed rows from filling the window.
      const filter = columns.size ? openCriticalClause(columns) : null;
      return await criticalRows(table, filter, selectColumns, isOpenCriticalReview, PENDING_CRITICAL_LIMIT, "findPendingCriticalReviews", {
        all: listOpts.forReferences === true,
        project(row) {
          const card = rowToCard(row, timeZone);
          if (!card) return null;
          const review = { ...card, type: row.type };
          if (!listOpts.ctx) return review;
          const acl = checkAccess(listOpts.ctx, review);
          if (acl.allowed) return review;
          logAclViolation(listOpts.ctx, review, acl.reason);
          return null;
        },
      });
    } catch (err) {
      throwIfTimeout(err);
      if (listOpts.ctx || listOpts.strict) throw err;
      logger.warn?.(`db-adapter: findPendingCriticalReviews fehlgeschlagen für '${agent}': ${describeError(err)}`);
      return [];
    }
    }, { strictOpen: Boolean(listOpts.ctx || listOpts.strict) });
  }

  async function isAvailable(agent) {
    return withTable(agent, async (table) => !!table);
  }

  let isShutdown = false;
  let shutdownPromise = null;
  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    isShutdown = true;
    shutdownPromise = (async () => {
      const lockPrefix = `${comparableDirectoryPath(basePath)}\u0000`;
      while (true) {
        const pending = [...inFlightMethods, ...activeOps, ...activeOptimizeTails];
        const locks = optimizeLocks();
        for (const [key, tail] of locks.entries()) {
          if (key.startsWith(lockPrefix)) pending.push(tail);
        }
        if (pending.length === 0) break;
        await Promise.allSettled(pending);
      }
      const entries = [...tableCache.values()];
      tableCache.clear();
      schemaExtended.clear();
      for (const entry of entries) {
        await closeCachedEntry(entry);
      }
      try {
        await tableCache.awaitPendingEvictions();
      } catch (err) {
        logger.warn?.(`db-adapter: pending table evictions failed: ${describeError(err)}`);
      }
      const statsEntries = [...statsTables.values()];
      statsTables.clear();
      for (const pending of statsEntries) {
        const entry = await pending.catch(() => null);
        if (!entry) continue;
        try {
          if (entry.table && typeof entry.table.close === "function") {
            await entry.table.close();
          }
        } catch (err) {
          logger.warn?.(`db-adapter: stats table close failed: ${describeError(err)}`);
        }
        try { entry.db?.close?.(); } catch { /* already closed */ }
      }
    })();
    return shutdownPromise;
  }

  const coordinated = operation => (agent, id, ...args) =>
    withMemoryWriteLock([`${opts.registryRoot || basePath}:${id}`], () => operation(agent, id, ...args));
  return {
    searchByTopic: trackMethod(searchByTopic, { shutdownFallback: () => [] }),
    getCard: trackMethod(getCard, { shutdownFallback: () => null }),
    getCardRaw: trackMethod(getCardRaw, { shutdownFallback: () => null }),
    deleteCard: trackMethod(coordinated(deleteCard)),
    tombstoneRoute: opts.tombstoneRoute,
    tombstoneCard: trackMethod(coordinated(tombstoneCard)),
    closeDeletedVersions: trackMethod(closeDeletedVersions),
    updateCard: trackMethod((agent, id, text) => withMemoryWriteLock([id, successorId(id)].map(key => (opts.registryRoot || basePath) + ":" + key), () => updateCard(agent, id, text))),
    findRecentUnclassified: trackMethod(findRecentUnclassified, { shutdownFallback: () => [] }),
    optimizeTable: trackMethod(optimizeTable, { shutdownFallback: () => ({ ok: false, reason: "shutdown" }) }),
    fragmentCount: trackMethod(fragmentCount, { shutdownFallback: () => null }),
    updateCardType: trackMethod(updateCardType),
    findUnconfirmedCritical: trackMethod(findUnconfirmedCritical, { shutdownFallback: () => [] }),
    markConfirmed: trackMethod(coordinated(markConfirmed)),
    markCriticalAccepted: trackMethod(coordinated(markCriticalAccepted)),
    markCriticalRejected: trackMethod(coordinated(markCriticalRejected)),
    findPendingCriticalReviews: trackMethod(findPendingCriticalReviews, { shutdownFallback: () => [] }),
    isAvailable: trackMethod(isAvailable, { shutdownFallback: () => false }),
    shutdown,
    // Für Tests + Phase 5
    _resolveTable: trackMethod(resolveTable, { shutdownFallback: () => null }),
    _ensureClassificationColumns: ensureClassificationColumns,
    _ensureDynamicsColumns: ensureDynamicsColumns,
    _ensureReconsolidationColumns: ensureReconsolidationColumns,
    _ensureEpistemicStatusColumns: ensureEpistemicStatusColumns,
    _ensureValidTimeColumns: ensureValidTimeColumns,
  };
}
