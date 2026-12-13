/**
 * lib/db-adapter.js — dünner Wrapper um LanceDB für Telegram-Commands.
 *
 * Stellt eine kleine API für Memory-Inspektion und -Korrektur bereit:
 *   - queryByTimeRange(agent, range) → Array<{title, source, date, id}>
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
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import { safeUuid, safeUuidList, safeAgentId, safeStatus, safeType as validateType, safeTimestamp, sqlString } from "./sql-safety.js";
import { safeWarn } from "./safe-logging.js";
import { makeBoundedCache } from "./bounded-cache.js";
import { checkAccess, CRITICAL_TYPES, logAclViolation } from "./acl-middleware.js";
import { withTimeout, TimeoutError } from "./with-timeout.js";
import { normalizeEpistemicStatus } from "./epistemic-status.js";
import { assertCardWriteAllowed } from "./tombstone-write-guard.js";
import { canUseForAutomation, isConfirmedValue, isDreamCard, isPendingCriticalReview, isWithheldFromRecall } from "./critical-review.js";
import { getProcessSingleton } from "./process-singleton.js";
import { describeOptimizeLockHolder, tryAcquireOptimizeLock } from "./optimize-file-lock.js";
import { describeError } from "./log-redact.js";
import { buildLexicalFtsIndex } from "./recall-lexical-arm.js";
import { groupSpeakerBody, groupSpeakerFields, groupSpeakerPrefix } from "./group-speaker-context.js";
import { isSourceMessageId } from "./source-message-id.js";
import { embeddingTextForStoredMode } from "./embedding-text.js";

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

/**
 * Werte, die "noch nicht klassifiziert" bedeuten.
 *
 * `"memory"` gehört ausdrücklich dazu: MemoryDB.normalizeEntryForTable setzt es
 * bei JEDEM Insert als Schema-Default (LanceDB verlangt jedes Feld). Es ist ein
 * Speicher-Sentinel und kein Klassifikationsergebnis — das Vokabular des
 * Klassifizierers ist person/beziehung/geburtstag/geld_konto/gesundheit/
 * zugang_passwort/fakt plus info/note.
 *
 * Ohne "memory" in dieser Liste war die Schnittmenge mit dem Speicherpfad seit
 * 2291f95 (28.05.2026) leer und der Klassifizierer lief dauerhaft ins Nichts.
 */
const UNCLASSIFIED_TYPES = Object.freeze(["", "memory"]);

function isUnclassifiedType(value) {
  return value == null || UNCLASSIFIED_TYPES.includes(String(value));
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

/**
 * Berechnet ISO-Cutoff-Timestamp (ms) für eine Range-Beschreibung.
 *
 * Unterstützte Ranges:
 *   - "today" → Anfang heute (00:00 lokal)
 *   - "yesterday" → Anfang gestern bis Anfang heute
 *   - "this_week" → letzte 7 Tage rollend
 *   - "this_month" → letzte 30 Tage rollend
 *   - "month:Januar" / "month:Mai" → Anfang des benannten Monats im aktuellen Jahr
 *   - `{ from, to }` → explizite Epoch-ms-Grenzen, additiv zu den benannten
 *     Ranges (E1 Task 4 fix round 1: MemoryOps.list's `since`/`until` sind
 *     beliebige Epoch-ms-Werte, kein benanntes Vokabular). `to` fällt ohne
 *     endliche Zahl auf `now` zurück; ein nicht-endliches `from` fällt auf
 *     die bestehende Standard-Range (letzte 7 Tage) zurück.
 */
export function computeCutoff(range, now = Date.now()) {
  if (range && typeof range === "object") {
    if (Number.isFinite(range.from)) {
      return { from: range.from, to: Number.isFinite(range.to) ? range.to : now };
    }
    return { from: now - 7 * 86400000, to: now };
  }
  const d = new Date(now);
  if (range === "today") {
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return { from: start, to: now };
  }
  if (range === "yesterday") {
    const startToday = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    return { from: startToday - 86400000, to: startToday };
  }
  if (range === "this_week") {
    return { from: now - 7 * 86400000, to: now };
  }
  if (range === "this_month") {
    return { from: now - 30 * 86400000, to: now };
  }
  if (range && range.startsWith("month:")) {
    const monthName = range.slice("month:".length).toLowerCase();
    const months = {
      januar: 0, februar: 1, märz: 2, maerz: 2, april: 3, mai: 4, juni: 5,
      juli: 6, august: 7, september: 8, oktober: 9, november: 10, dezember: 11,
    };
    const idx = months[monthName];
    if (idx === undefined) return { from: 0, to: now };
    const year = d.getFullYear();
    const start = new Date(year, idx, 1).getTime();
    const end = new Date(year, idx + 1, 1).getTime();
    return { from: start, to: Math.min(end, now) };
  }
  // Default: letzte 7 Tage
  return { from: now - 7 * 86400000, to: now };
}

/**
 * Mappt einen LanceDB-Row aus der `memories`-Tabelle auf ein Card-ähnliches
 * Objekt, das die Telegram-Commands erwarten.
 */
function rowToCard(row) {
  if (!row) return null;
  const agentId = row.agentId || "";
  const workspaceId = row.workspaceId || "";
  const ownerUserId = row.ownerUserId || "";
  const created = row.createdAt
    ? new Date(Number(row.createdAt)).toISOString().slice(0, 10)
    : "";
  const summary = row.summary || row.text || "";
  const title = (summary || "").split("\n")[0].slice(0, 80) || "(ohne Titel)";
  const sourceMap = {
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
    createdAt: row.createdAt || 0,
    expiresAt: row.expiresAt ?? 0,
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
 * @param {object} [opts.embedder]   — { embed(text) → vector }; optional, ermöglicht updateCard mit Re-Embedding
 * @param {object} [opts.logger]     — { info(), warn() }
 */
/**
 * Baut die Pushdown-Klausel fuer "noch nicht bestaetigt" passend zum echten
 * Spaltentyp.
 *
 * Lance/DataFusion validiert den kompletten Filterausdruck vorab. Ein Literal,
 * das nicht zum Spaltentyp passt, laesst die Abfrage scheitern — auch wenn es
 * nur ein OR-Zweig ist. Die frueher verwendete "typ-agnostische" Form
 * `(confirmed IS NULL OR confirmed = false OR confirmed = 0)` war deshalb genau
 * der Grund, warum der Pushdown auf Tabellen mit `confirmed: Int64` scheiterte
 * und auf den vollen Scan zurueckfiel (der dann in den Timeout lief).
 *
 * Ist der Typ nicht ermittelbar (Legacy-Tabelle, Test-Doubles ohne Typangabe),
 * wird die Boolean-Form gewaehlt: sie entspricht dem dokumentierten Schema. Trifft
 * sie nicht zu, scheitert der Pushdown und der Aufrufer faellt auf den Scan
 * zurueck — also exakt das bisherige Verhalten. Eine LEERE Klausel waere dagegen
 * schaedlich: ohne confirmed-Pushdown verdraengen bestaetigte Zeilen die offenen
 * aus dem Limit (Regression B2).
 *
 * @param {unknown} confirmedType — Arrow-Typ der Spalte, z. B. "Bool" / "Int64"
 * @returns {string} Pushdown-Klausel fuer "noch nicht bestaetigt"
 */
export function buildUnconfirmedClause(confirmedType) {
  const name = String(confirmedType ?? "").toLowerCase();
  if (/(^|\W)(u?int|float|double|decimal)/.test(name)) return "(confirmed IS NULL OR confirmed = 0)";
  return "(confirmed IS NULL OR confirmed = false)";
}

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
  const logger = opts.logger || { info() {}, warn() {} };
  const readTimeoutMs = Number.isFinite(opts.readTimeoutMs) ? opts.readTimeoutMs : DEFAULT_READ_TIMEOUT_MS;
  const writeTimeoutMs = Number.isFinite(opts.writeTimeoutMs) ? opts.writeTimeoutMs : DEFAULT_WRITE_TIMEOUT_MS;

  const timedRead = (promise, label) => withTimeout(promise, readTimeoutMs, label);
  const timedWrite = (promise, label) => withTimeout(promise, writeTimeoutMs, label);

  function throwIfTimeout(err) {
    if (err instanceof TimeoutError) throw err;
  }

  let lancedbModule = null;
  const tableCache = makeBoundedCache(50);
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
          await timedWrite(table.addColumns([col]), `db-adapter.addColumns:${agent}:${col.name}`);
        } catch (err) {
          allOk = false;
          logger.warn?.(`db-adapter: schema-erweiterung (${col.name}) für '${agent}' fehlgeschlagen: ${describeError(err)}`);
        }
      }
      // Do NOT set schemaExtended on partial failure — retry next time
      if (allOk) schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.dynamics-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.reconsolidation-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.reminder-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.epistemic-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.chunk-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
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
          await timedWrite(table.addColumns([col]), `db-adapter.validtime-addColumns:${agent}:${col.name}`);
        }
      }
      schemaExtended.set(schemaKey, true);
    } catch (err) {
      logger.warn?.(`db-adapter: valid-time schema extension failed for '${agent}': ${describeError(err)}`);
    }
  }

  // Caller kann eine eigene getTable injecten (Tests). Sonst lazy via LanceDB.
  const resolveRawTable = opts.getTable || (async (agent) => {
    const safeAgent = safeAgentId(agent);
    tableCache.acquire(safeAgent);
    try {
      const cached = tableCache.get(safeAgent);
      if (cached !== undefined) return cached;
      // A miss (no directory, no table, open failure or timeout) is answered
      // for this call only and never cached: the agent's first capture
      // creates the table later in the same process, and a cached null would
      // make getCard/resolveCandidates answer not-found for it until the
      // process restarts (E1 final review I1).
      const dbDir = join(basePath, safeAgent);
      if (!existsSync(dbDir)) return null;
      try {
        if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
        // Strong read consistency, as MemoryDB.connect has (engine/store/memory-db.js):
        // without an interval this cached table keeps the version it was
        // opened with, so a row the pooled MemoryDB writes afterwards — the
        // new version /correct's safeUpdate stores (E1 Task 8), a capture —
        // stays invisible to getCard/resolveCandidates for the process's life.
        const db = await timedWrite(lancedbModule.connect(dbDir, { readConsistencyInterval: 0 }), "lancedb.connect");
        const names = await timedRead(db.tableNames(), "lancedb.tableNames");
        if (!names.includes(TABLE_NAME)) {
          // Not cached (see above), so release the connection instead of
          // opening a new one per lookup until the first capture (E1 re-review N3).
          try { db.close?.(); } catch { /* already closed */ }
          return null;
        }
        const table = await timedWrite(db.openTable(TABLE_NAME), "lancedb.openTable");
        await ensureClassificationColumns(agent, table);
        await ensureDynamicsColumns(agent, table);
        await ensureReconsolidationColumns(agent, table);
        await ensureReminderColumns(agent, table);
        await ensureEpistemicStatusColumns(agent, table);
        await ensureValidTimeColumns(agent, table);
        await ensureChunkColumns(agent, table);
        tableCache.set(safeAgent, table);
        return table;
      } catch (err) {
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

  async function queryByTimeRange(agent, range, queryOpts = {}) {
    const table = await resolveTable(agent);
    if (!table) return [];
    const { from, to } = computeCutoff(range);
    try {
      const fromMs = Math.floor(from);
      const toMs = Math.floor(to);
      let rows = await timedRead(
        table
          .query()
          .where(`createdAt >= ${fromMs}`)
          .limit(1000)
          .toArray(),
        `db-adapter.queryByTimeRange:${agent}`,
      );
      // Filtere Obergrenze in JS (DataFusion AND-Bug Workaround)
      rows = rows.filter(r => r.createdAt <= toMs && isActiveStatus(r.status) && !isWithheldFromRecall(r)).slice(0, 50);
      let cards = rows.map(rowToCard).filter(Boolean);
      if (queryOpts.ctx) {
        cards = cards.filter((card) => {
          const acl = checkAccess(queryOpts.ctx, card);
          if (!acl.allowed) {
            logAclViolation(queryOpts.ctx, card, acl.reason);
            return false;
          }
          return true;
        });
      }
      cards.sort((a, b) => b.createdAt - a.createdAt);
      return cards;
    } catch (err) {
      throwIfTimeout(err);
      safeWarn(logger, "queryByTimeRange", err, { agent });
      return [];
    }
  }

  const MAX_TOPIC_LENGTH = 2000;

  async function searchByTopic(agent, topic, searchOpts = {}) {
    const table = await resolveTable(agent);
    if (!table) return [];
    const limit = searchOpts.limit || 10;
    if (typeof topic === "string" && topic.length > MAX_TOPIC_LENGTH) {
      logger.warn?.(`db-adapter: searchByTopic topic exceeds ${MAX_TOPIC_LENGTH} chars (${topic.length})`);
      return [];
    }

    const filterClause = buildWhereClause(searchOpts.filters);
    // (status = 'active' OR status IS NULL) parenthesized on its own — AND
    // binds tighter than OR in SQL, so appending the epistemicStatus clause
    // without parens here would let an invalidated row with status='active'
    // through. The JS-side filters below are the actual safety boundary
    // (they run regardless of which fetch path produced the rows); this
    // clause is a DB-side optimization on top of that boundary, not a
    // substitute for it.
    const statusClause = "(status = 'active' OR status = '' OR status IS NULL) AND (epistemicStatus IS NULL OR epistemicStatus != 'invalidated')";
    const combinedClause = filterClause ? `(${statusClause}) AND (${filterClause})` : statusClause;
    // /critical edit hands off to the authorized /correct flow. Direct
    // correction and deletion must still work while a card awaits review.
    const isVisible = (row) => isActiveStatus(row.status)
      && normalizeEpistemicStatus(row.epistemicStatus) !== "invalidated"
      && (!isPendingCriticalReview(row) || (searchOpts.forHumanEdit === true && searchOpts.ctx));

    let results;

    // Wenn Embedding-Funktion vorhanden: Vektorsuche. Sonst Text-Fallback.
    if (getEmbedding) {
      try {
        const vector = await getEmbedding(topic);
        if (vector && vector.length > 0) {
          let rows;
          try {
            const builder = table.vectorSearch(vector);
            rows = typeof builder.where === "function"
              ? await timedRead(builder.where(combinedClause).limit(Math.max(limit * 3, limit)).toArray(), `db-adapter.searchByTopic.vectorSearch:${agent}`)
              : await timedRead(builder.limit(Math.max(limit * 3, limit)).toArray(), `db-adapter.searchByTopic.vectorSearch:${agent}`);
          } catch (err) {
            throwIfTimeout(err);
            safeWarn(logger, "searchByTopic.vectorSearch", err);
            rows = await timedRead(table.vectorSearch(vector).limit(Math.max(limit * 3, limit)).toArray(), `db-adapter.searchByTopic.vectorSearch-fallback:${agent}`);
          }
          results = rows
            .filter(isVisible)
            .slice(0, limit)
            .map((r) => {
              const card = rowToCard(r);
              if (!card) return null;
              card.score = typeof r._distance === "number"
                ? Math.max(0, 1 - r._distance)
                : 0.5;
              return card;
            })
            .filter(Boolean);
        }
      } catch (err) {
        throwIfTimeout(err);
        safeWarn(logger, "searchByTopic.embedding", err);
      }
    }

    // Text-Fallback: holt einige Rows, filtert lokal nach String-Match.
    if (results === undefined) {
      try {
        let query = table.query();
        if (filterClause) {
          query = query.where(filterClause);
        }
        const rows = await timedRead(query.limit(200).toArray(), `db-adapter.searchByTopic.text:${agent}`);
        const needle = topic.toLowerCase();
        results = rows
          .filter(isVisible)
          .map(rowToCard)
          .filter((c) => c && (c.text.toLowerCase().includes(needle) || c.summary.toLowerCase().includes(needle)))
          .slice(0, limit)
          .map((c) => ({ ...c, score: 0.5 }));
      } catch (err) {
        throwIfTimeout(err);
        logger.warn?.(`db-adapter: text-search fehlgeschlagen für '${agent}': ${describeError(err)}`);
        return [];
      }
    }

    if (searchOpts.ctx) {
      results = results.filter((card) => {
        const acl = checkAccess(searchOpts.ctx, card);
        if (!acl.allowed) {
          logAclViolation(searchOpts.ctx, card, acl.reason);
          return false;
        }
        return true;
      });
    }

    return results;
  }

  async function getCard(agent, id, opts = {}) {
    const table = await resolveTable(agent);
    if (!table) return null;
    try {
      const safe = safeUuid(id);
      const rows = await timedRead(table.query().where(`id = "${safe}"`).limit(1).toArray(), `db-adapter.getCard:${agent}/${safe}`);
      const card = rows.length > 0 ? rowToCard(rows[0]) : null;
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
      logger.warn?.(`db-adapter: getCard fehlgeschlagen für '${agent}/${id}': ${describeError(err)}`);
      return null;
    }
  }

  async function deleteCard(agent, id) {
    const table = await resolveTable(agent);
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — Lösch-Operation nicht möglich.`);
    }
    const safe = safeUuid(id);
    await timedWrite(table.delete(`id = "${safe}"`), `db-adapter.deleteCard:${agent}/${safe}`);
    return { ok: true, id: safe };
  }

  /**
   * Roh-Lesezugriff ohne Fehler-Schlucken und ohne ACL-Filter: liefert die
   * vollständige LanceDB-Zeile (inkl. status) oder null bei "nicht vorhanden".
   * Wirft bei Lesefehler — damit eine Verifikation einen Fehler nicht als
   * "nicht vorhanden" fehlinterpretiert.
   */
  async function getCardRaw(agent, id) {
    const table = await resolveTable(agent);
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}'`);
    }
    const safe = safeUuid(id);
    const rows = await timedRead(
      table.query().where(`id = "${safe}"`).limit(1).toArray(),
      `db-adapter.getCardRaw:${agent}/${safe}`,
    );
    return rows.length > 0 ? rows[0] : null;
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
    const table = await resolveTable(agent);
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — Tombstone-Operation nicht möglich.`);
    }
    const safe = safeUuid(id);
    const rows = await timedRead(
      table.query().where(`id = "${safe}"`).limit(1).toArray(),
      `db-adapter.tombstoneCard.query:${agent}/${safe}`,
    );
    if (rows.length === 0) {
      return { ok: false, notFound: true, id: safe };
    }
    if (String(rows[0].status || "") === "deleted") {
      return { ok: true, alreadyTombstoned: true, id: safe };
    }
    const patch = { ...(values || {}) };
    patch.status = safeStatus("deleted");
    patch.epistemicStatus = "invalidated";
    await timedWrite(table.update({
      where: `id = "${safe}"`,
      values: patch,
    }), `db-adapter.tombstoneCard:${agent}/${safe}`);
    return { ok: true, id: safe };
  }

  async function updateCard(agent, id, newContent) {
    const table = await resolveTable(agent);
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
    const rows = await timedRead(table.query().where(`id = "${safe}"`).limit(1).toArray(), `db-adapter.updateCard.query:${agent}/${safe}`);
    if (rows.length === 0) {
      throw new Error(`db-adapter: Card '${safe}' nicht gefunden`);
    }
    const existing = rows[0];
    const storedBody = groupSpeakerBody(existing);
    const storedPrefix = existing.text?.slice(0, existing.text.length - storedBody.length) || "";
    const prefix = existing.origin === "group" ? groupSpeakerPrefix(existing) || storedPrefix : "";
    const body = prefix && newContent.startsWith(prefix) ? newContent.slice(prefix.length) : newContent;
    const text = prefix + body;
    const guardContext = {
      baseDbPath: basePath,
      agentId: agent,
      text,
      scope: existing.scope || "agent-private",
      workspaceIdentity: existing.workspaceId || existing.workspaceKey || "",
      ownerUserId: existing.ownerUserId || "",
    };
    if (!assertCardWriteAllowed(guardContext).allowed
      || (prefix && !assertCardWriteAllowed({ ...guardContext, text: body }).allowed)) {
      return { ok: false, action: "tombstone_blocked", reason: "tombstone_blocked", id: safe };
    }

    // 2. Neuer Embedding-Vektor
    const mode = prefix
      ? (["clean-v2-group", "clean-v2-group-nospeaker"].includes(existing.embeddingTextMode) ? existing.embeddingTextMode
        // 7.25.3: the corrected text has no context header, so the label drops its contextual part.
        : existing.embeddingTextMode === "clean-v2-group-contextual" ? "clean-v2-group"
          : existing.embeddingTextMode === "clean-v2-group-contextual-nospeaker" ? "clean-v2-group-nospeaker" : "raw-group")
      : "raw";
    const embedInput = embeddingTextForStoredMode(text, mode);
    const vector = await embedder.embed(embedInput.text);
    if (!Array.isArray(vector) || vector.length === 0) {
      throw new Error(`db-adapter: embedder lieferte ungültigen Vektor`);
    }

    // 3. Safe Update: Neue Version erstellen, alte als superseded markieren
    const { randomUUID } = await import("node:crypto");
    const newId = randomUUID();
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
        summary: prefix ? prefix + body.split("\n")[0].slice(0, 200) : existing.summary || newContent.split("\n")[0].slice(0, 200),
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
      if ("embeddingTextMode" in existing) updated.embeddingTextMode = embedInput.mode;
      // 7.25.3: the new vector carries no context header; the stored one would not match it.
      if ("embeddingContextHeader" in existing) {
        updated.embeddingContextHeader = "";
        updated.embeddingContextVersion = 0;
      }
      if (updated.vector && !Array.isArray(updated.vector)) {
        updated.vector = Array.from(updated.vector);
      }
      await timedWrite(table.add([updated]), `db-adapter.updateCard.add:${agent}/${newId}`);
    } catch (insertErr) {
      throw new Error(`db-adapter: updateCard insert failed: ${insertErr.message}`, { cause: insertErr });
    }

    // 3b. Alte Row als superseded markieren (neue Version existiert jetzt durabel).
    await timedWrite(table.update({
      where: `id = "${safe}"`,
      values: {
        status: "superseded",
        supersededBy: newId,
        updatedAt: now,
      },
    }), `db-adapter.updateCard.update:${agent}/${safe}`);

    return { ok: true, id: newId, previousId: safe };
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
    // E5 Task 6 (R10): one optimize per table path in the whole process. The
    // fragment compactors of every engine in this process, consolidate-daily
    // and the dashboard runner all land here; overlapping rewrites of one
    // table only lose to each other with commit conflicts. `ifBusy: "skip"`
    // answers `busy` at once instead of queueing behind the running one.
    // A waiter's timeoutMs includes its wait for the lock (fix round 1, M1).
    const lockKey = `${resolvePath(basePath)}\u0000${safeAgentId(agent)}`;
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
    tail.then(() => { if (locks.get(lockKey) === tail) locks.delete(lockKey); });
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
  async function ensureAgentFtsIndex(table, agent) {
    try {
      if (!lancedbModule) lancedbModule = await import("@lancedb/lancedb");
      const result = await withTimeout(
        buildLexicalFtsIndex(table, { Index: lancedbModule.Index }),
        FTS_INDEX_TIMEOUT_MS,
        `db-adapter.ftsIndex:${agent}`,
      );
      return result.built ? { built: true, ms: result.ms } : { present: true };
    } catch (err) {
      logger.warn?.(`db-adapter: Volltextindex fuer '${agent}' nicht angelegt: ${err?.message || err}`);
      return { failed: true, error: String(err?.message || err) };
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
          await withTimeout(
            table.createIndex(column, { config: btree(), replace: false }),
            Math.min(FTS_INDEX_TIMEOUT_MS, left),
            `db-adapter.scalarIndex:${agent}:${column}`,
          );
          out.created.push(column);
        } catch (err) {
          if (err instanceof TimeoutError && err.settlement) pendingNative.push(Promise.resolve(err.settlement));
          logger.warn?.(`db-adapter: Skalarindex '${column}' fuer '${agent}' nicht angelegt: ${err?.message || err}`);
          out.failed.push(column);
        }
      }
      return out;
    } catch (err) {
      logger.warn?.(`db-adapter: Skalarindexe fuer '${agent}' nicht geprueft: ${err?.message || err}`);
      return { failed: true, error: String(err?.message || err) };
    }
  }

  async function optimizeTableUnlocked(agent, optimizeOpts = {}, lockDeadline = null, pendingNative = []) {
    // After shutdown() the adapter starts no rewrite: a lock waiter that gets
    // its turn during close must not reopen and cache a table (fix round 1, M2).
    if (isShutdown) return { ok: false, reason: "shutdown" };
    const table = await resolveTable(agent);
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
      try { return await withTimeout(table.stats(), 30_000, `db-adapter.stats:${agent}`); } catch (_) { return null; }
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
      const ftsIndex = ensureFtsIndex === true ? await ensureAgentFtsIndex(table, agent) : null;
      // 7.25.3: BTree indexes on sessionKey/createdAt for the targeted reads of
      // scopeArm and neighborExpansion, same place and same fail-open rule.
      const scalarIndexes = ensureScalarIndexes === true ? await ensureAgentScalarIndexes(table, agent, deadline, pendingNative) : null;
      return { ok: true, stats, before, after, ms, attempts, ...(ftsIndex ? { ftsIndex } : {}), ...(scalarIndexes ? { scalarIndexes } : {}) };
    } catch (err) {
      throwIfTimeout(err);
      const conflict = isRetryableConflict(err);
      (conflict ? conflictLog : (logger.warn?.bind(logger) ?? (() => {})))(`db-adapter: optimizeTable fehlgeschlagen fuer '${agent}': ${err.message}`);
      return conflict ? { ok: false, reason: err.message, conflict: true } : { ok: false, reason: err.message };
    }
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
    try {
      return await withTimeout((async () => {
        const table = await resolveStatsTable(agent);
        if (!table || typeof table.stats !== "function") return null;
        const stats = await table.stats();
        const n = stats?.fragmentStats?.numFragments;
        if (typeof n === "bigint") return Number(n);
        return typeof n === "number" && Number.isFinite(n) ? n : null;
      })(), 5_000, `db-adapter.fragmentCount:${agent}`);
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
    if (opts.getTable) return opts.getTable(safeAgent);
    const cached = tableCache.get(safeAgent);
    if (cached) return cached;
    let pending = statsTables.get(safeAgent);
    if (!pending) {
      pending = openStatsTable(safeAgent);
      statsTables.set(safeAgent, pending);
      // A miss is not cached: the first capture creates the table later.
      pending.then((entry) => { if (!entry && statsTables.get(safeAgent) === pending) statsTables.delete(safeAgent); });
    }
    return (await pending)?.table ?? null;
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

  async function findRecentUnclassified(agent, { sinceMinutes } = {}) {
    const table = await resolveTable(agent);
    if (!table) return [];
    const fenster = Number(sinceMinutes) > 0 ? Number(sinceMinutes) : DEFAULT_UNCLASSIFIED_WINDOW_MINUTES;
    const cutoffMs = Date.now() - fenster * 60_000;
    try {
      // Effizienz-Fix (2026-08-04, Latenz-Timeout unter Last):
      // 1. select() ohne 'vector' — sonst materialisiert LanceDB pro gescannter
      //    Row den kompletten Embedding-Vektor (60 Spalten, davon vector 1536-dim).
      // 2. type-Filter in die WHERE-Clause pushen (Index/Scan filtert frueher,
      //    weniger Rows werden materialisiert). Der lokale Filter bleibt als
      //    Guard fuer Rows ohne type-Spalte (alte Schemas / injizierte Tabellen).
      // Spaltenliste kommt aus dem live-Schema, damit zukuenftige Schema-
      // Erweiterungen (ensureXColumns) nicht brechen.
      const schema = await timedRead(table.schema(), `db-adapter.findRecentUnclassified.schema:${agent}`);
      const columnNames = schema.fields.map((f) => f.name);
      const hasTypeColumn = columnNames.includes("type");
      const hasStatusColumn = columnNames.includes("status");
      const selectColumns = columnNames.filter((n) => n !== "vector");
      // Träume ausschließen (25.09.2026): die Dream-Engine speichert ihre
      // Erzählungen als Karten mit type "memory"; der Cron klassifizierte einen
      // Traum über Eva als "beziehung" und pushte ihn als Critical.
      const dreamClause = [
        columnNames.includes("origin") ? " AND (origin IS NULL OR origin != 'dream')" : "",
        columnNames.includes("memoryClass") ? " AND (memoryClass IS NULL OR memoryClass != 'dream')" : "",
      ].join("");
      const unclassifiedClause = UNCLASSIFIED_TYPES
        .map((t) => (t === "" ? "type = ''" : `type = ${sqlString(t)}`))
        .concat("type IS NULL")
        .join(" OR ");
      // Tombstones ausschließen (05.09.2026): zwei per memory_forget gelöschte
      // Karten blieben unklassifiziert, wurden vom Cron klassifiziert und als
      // Critical gepusht — der Review-Pfad (status = 'active') sah sie nie,
      // der Push nannte Referenzen, die es zum Prüfen nicht gab.
      const activeClause = hasStatusColumn
        ? " AND (status = 'active' OR status IS NULL OR status = '')"
        : "";
      const whereClause = hasTypeColumn
        ? `createdAt >= ${cutoffMs} AND (${unclassifiedClause})${activeClause}${dreamClause}`
        : `createdAt >= ${cutoffMs}${activeClause}${dreamClause}`;
      let builder = table.query().where(whereClause);
      if (selectColumns.length > 0) {
        builder = builder.select(selectColumns);
      }
      const rows = await timedRead(
        builder.limit(UNCLASSIFIED_READ_LIMIT).toArray(),
        `db-adapter.findRecentUnclassified:${agent}`,
      );
      // Guard: type leer, fehlend oder Speicher-Sentinel (bei altem Schema ohne
      // type-Spalte uebernimmt dieser Filter allein).
      return rows
        .filter((r) => isUnclassifiedType(r.type))
        .filter((r) => isActiveStatus(r.status) && canUseForAutomation(r))
        .filter((r) => !isDreamCard(r))
        .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
        .slice(0, UNCLASSIFIED_SCAN_LIMIT)
        .map((r) => {
          const card = rowToCard(r);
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
    } catch (err) {
      throwIfTimeout(err);
      logger.warn?.(`db-adapter: findRecentUnclassified fehlgeschlagen für '${agent}': ${describeError(err)}`);
      return [];
    }
  }

  async function updateCardType(agent, id, type, coveredIds = []) {
    const table = await resolveTable(agent);
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — updateCardType nicht möglich.`);
    }
    const safeId = safeUuid(id);
    const safeType = validateType(type);
    if (!Array.isArray(coveredIds) || coveredIds.length >= UNCLASSIFIED_SCAN_LIMIT) throw new Error("Invalid classification group");
    const ids = [safeId, ...coveredIds.map((part) => safeUuid(part))];
    try {
      await timedWrite(table.update({
        // Reclassification never inherits a decision on an earlier type.
        values: CRITICAL_TYPES.includes(safeType) ? { type: safeType, confirmed: 0 } : { type: safeType },
        where: ids.length > 1 ? `id IN (${safeUuidList(ids, UNCLASSIFIED_SCAN_LIMIT)})` : `id = "${safeId}"`,
      }), `db-adapter.updateCardType:${agent}/${safeId}`);
      if (CRITICAL_TYPES.includes(safeType)) opts.onReviewChange?.();
      return { ok: true, id: safeId, type: safeType };
    } catch (err) {
      throwIfTimeout(err);
      throw new Error(`db-adapter: updateCardType failed: ${err.message}`, { cause: err });
    }
  }

  async function findUnconfirmedCritical(agent, { olderThan = 0, scanLimit } = {}) {
    const table = await resolveTable(agent);
    if (!table) return [];
    const CRITICAL = CRITICAL_TYPES;
    try {
      const safeOlderThan = safeTimestamp(Number(olderThan) || 0);
      // The limit is an output bound. Keep the legacy no-where scan bounded even
      // when a caller supplies an unreasonably large value.
      const requestedLimit = Number(scanLimit);
      const grenze = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.max(1, Math.floor(requestedLimit)), PENDING_CRITICAL_SCAN_LIMIT)
        : PENDING_CRITICAL_LIMIT;
      const typeClause = CRITICAL.map((t) => `type = ${sqlString(t)}`).join(" OR ");
      // NULL is the legacy/missing-column representation of "not confirmed".
      // Das Literal MUSS zum Spaltentyp passen: Lance validiert den Ausdruck
      // vorab und vollstaendig, ein unpassendes Literal laesst die ganze
      // Abfrage fallen — auch als OR-Zweig. Siehe buildUnconfirmedClause.
      let confirmedSchemaType;
      if (typeof table.schema === "function") {
        try {
          const schema = await timedRead(table.schema(), `db-adapter.findUnconfirmedCritical.schema:${agent}`);
          confirmedSchemaType = Array.isArray(schema?.fields)
            ? schema.fields.find((f) => f?.name === "confirmed")?.type
            : undefined;
        } catch (err) {
          throwIfTimeout(err);
          safeWarn(logger, "findUnconfirmedCritical.schema", err);
        }
      }
      const unconfirmedClause = buildUnconfirmedClause(confirmedSchemaType);
      const whereClause = `createdAt <= ${safeOlderThan} AND (${typeClause}) AND ${unconfirmedClause}`;
      const isPending = (r) => isPendingCriticalReview(r) && isActiveStatus(r.status)
        && normalizeEpistemicStatus(r.epistemicStatus) !== "invalidated";
      const isStale = (r) => {
        const value = r?.createdAt;
        if (value === null || value === undefined) return false;
        const createdAt = typeof value === "number" || typeof value === "bigint" || typeof value === "string"
          ? Number(value)
          : Number.NaN;
        return Number.isFinite(createdAt) && createdAt <= safeOlderThan;
      };
      const isStalePending = (r) => isPending(r) && isStale(r);

      let rows = null;
      const query = table.query();
      if (typeof query?.where === "function") {
        try {
          rows = await timedRead(
            query.where(whereClause).limit(grenze).toArray(),
            `db-adapter.findUnconfirmedCritical:${agent}`,
          );
        } catch (err) {
          throwIfTimeout(err);
          safeWarn(logger, "findUnconfirmedCritical.where", err);
        }
      }
      if (rows === null) {
        // Legacy builders may not expose where(). Never call it on this path.
        // If offset() exists, walk a deterministic bounded prefix so confirmed
        // rows cannot starve later pending rows. Builders without offset get one
        // bounded full-page scan as the safest compatible fallback.
        const pendingRows = [];
        let offset = 0;
        let scanned = 0;
        while (scanned < PENDING_CRITICAL_SCAN_LIMIT && pendingRows.length < grenze) {
          const pageQuery = table.query();
          const canPaginate = typeof pageQuery?.offset === "function";
          if (canPaginate) pageQuery.offset(offset);
          const pageLimit = canPaginate
            ? Math.min(PENDING_CRITICAL_PAGE_SIZE, PENDING_CRITICAL_SCAN_LIMIT - scanned)
            : PENDING_CRITICAL_SCAN_LIMIT;
          const page = await timedRead(
            pageQuery.limit(pageLimit).toArray(),
            `db-adapter.findUnconfirmedCritical.scan:${agent}:${offset}`,
          );
          if (!Array.isArray(page) || page.length === 0) break;
          pendingRows.push(...page.filter(isStalePending));
          scanned += page.length;
          if (!canPaginate) break;
          offset += page.length;
          // A backend returning a short non-empty page is not proof of EOF; the
          // next offset query is cheap and prevents page-prefix starvation.
        }
        rows = pendingRows;
      }
      return rows
        .filter(isStalePending)
        .slice(0, grenze)
        .map((r) => {
          const card = rowToCard(r);
          return card ? { ...card, type: r.type } : null;
        })
        .filter(Boolean);
    } catch (err) {
      throwIfTimeout(err);
      logger.warn?.(`db-adapter: findUnconfirmedCritical fehlgeschlagen für '${agent}': ${describeError(err)}`);
      return [];
    }
  }

  async function markConfirmed(agent, id) {
    const table = await resolveTable(agent);
    if (!table) {
      throw new Error(`db-adapter: keine Tabelle für agent='${agent}' — markConfirmed nicht möglich.`);
    }
    const safeId = safeUuid(id);
    try {
      // confirmed als Int (1) — addColumns nutzt 0 als Default
      await timedWrite(table.update({
        values: { confirmed: 1 },
        where: `id = "${safeId}"`,
      }), `db-adapter.markConfirmed:${agent}/${safeId}`);
      return { ok: true, id: safeId };
    } catch (err) {
      throwIfTimeout(err);
      throw new Error(`db-adapter: markConfirmed failed: ${err.message}`, { cause: err });
    }
  }

  // Apply a decision only while this exact card still awaits review. Human
  // edits create a new id. A stale button must not overwrite a newer type,
  // a tombstone, or an earlier decision on the same id.
  async function resolveCriticalReview(agent, id, accepted, expectedType) {
    const table = await resolveTable(agent);
    const operation = accepted ? "markCriticalAccepted" : "markCriticalRejected";
    if (!table) throw new Error(`db-adapter: no table for ${operation}`);
    const safeId = safeUuid(id);
    const types = expectedType == null ? CRITICAL_TYPES : CRITICAL_TYPES.filter((t) => t === expectedType);
    if (types.length === 0) return { ok: false, error: "not_pending" };
    try {
      const schema = await timedRead(table.schema(), `db-adapter.${operation}.schema:${agent}`);
      const fields = new Set(schema.fields.map((f) => f.name));
      const where = [
        `id = ${sqlString(safeId)}`,
        `type IN (${types.map((t) => sqlString(t)).join(", ")})`,
        "(confirmed IS NULL OR lower(trim(CAST(confirmed AS VARCHAR))) NOT IN ('true', '1'))",
        fields.has("status") && "(status = 'active' OR status IS NULL OR status = '')",
        fields.has("epistemicStatus") && "(epistemicStatus IS NULL OR epistemicStatus != 'invalidated')",
      ].filter(Boolean).join(" AND ");
      const result = await timedWrite(table.update({
        // Reject dismisses the critical label, leaving the card as a plain note.
        values: accepted ? { confirmed: 1 } : { confirmed: 1, type: "note" },
        where,
      }), `db-adapter.${operation}:${agent}/${safeId}`);
      if (Number(result?.rowsUpdated) === 0) return { ok: false, error: "not_pending" };
      opts.onReviewChange?.();
      return { ok: true, id: safeId, status: accepted ? "accepted" : "rejected" };
    } catch (err) {
      throwIfTimeout(err);
      throw new Error(`db-adapter: ${operation} failed: ${err.message}`, { cause: err });
    }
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
    const table = await resolveTable(agent);
    if (!table) return [];
    const CRITICAL = CRITICAL_TYPES;
    // JS-seitiges Prädikat: die eigentliche Sicherheitsgrenze. Es läuft
    // unabhängig davon, welcher Fetch-Pfad die Zeilen geliefert hat.
    const isPending = (r) => isPendingCriticalReview(r) && isActiveStatus(r.status)
      && normalizeEpistemicStatus(r.epistemicStatus) !== "invalidated";
    try {
      let schema = null;
      if (typeof table.schema === "function") {
        try {
          schema = await timedRead(table.schema(), `db-adapter.findPendingCriticalReviews.schema:${agent}`);
        } catch (err) {
          throwIfTimeout(err);
          safeWarn(logger, "findPendingCriticalReviews.schema", err);
        }
      }
      const columnNames = Array.isArray(schema?.fields)
        ? schema.fields.map((f) => f.name).filter((name) => typeof name === "string")
        : [];
      const hasConfirmedColumn = columnNames.includes("confirmed");
      const selectColumns = columnNames.filter((n) => n !== "vector");
      // Pushdown statt Nachfiltern: ohne where-Klausel entschied das Limit,
      // WELCHE Zeilen überhaupt geprüft werden — auf einer produktiven Tabelle
      // lagen die offenen Reviews damit außerhalb des Ausschnitts.
      const typeClause = CRITICAL.map((t) => `type = ${sqlString(t)}`).join(" OR ");
      const whereClause = `(${typeClause}) AND (status = 'active' OR status IS NULL OR status = '')`;
      // Literal passend zum echten Spaltentyp waehlen — siehe buildUnconfirmedClause.
      const confirmedField = Array.isArray(schema?.fields)
        ? schema.fields.find((f) => f?.name === "confirmed")
        : null;
      const unconfirmedClause = buildUnconfirmedClause(confirmedField?.type);

      let rows = null;
      const query = table.query();
      if (hasConfirmedColumn && typeof query?.where === "function") {
        try {
          // Ohne erkennbaren Typ nur type/status pushen; isPending filtert ohnehin nach.
          const filter = unconfirmedClause ? `${whereClause} AND ${unconfirmedClause}` : whereClause;
          let builder = query.where(filter).limit(PENDING_CRITICAL_LIMIT);
          if (selectColumns.length > 0) builder = builder.select(selectColumns);
          rows = await timedRead(builder.toArray(), `db-adapter.findPendingCriticalReviews:${agent}`);
        } catch (err) {
          throwIfTimeout(err);
          safeWarn(logger, "findPendingCriticalReviews.where", err);
        }
      }
      if (rows === null) {
        // Schema-free/legacy fallback: walk a deterministic bounded prefix so
        // confirmed rows cannot consume the output limit before JS filtering.
        const pendingRows = [];
        let offset = 0;
        let scanned = 0;
        while (scanned < PENDING_CRITICAL_SCAN_LIMIT && pendingRows.length < PENDING_CRITICAL_LIMIT) {
          const pageQuery = table.query();
          const canPaginate = typeof pageQuery?.offset === "function";
          if (canPaginate) pageQuery.offset(offset);
          const pageLimit = canPaginate
            ? Math.min(PENDING_CRITICAL_PAGE_SIZE, PENDING_CRITICAL_SCAN_LIMIT - scanned)
            : PENDING_CRITICAL_SCAN_LIMIT;
          let builder = pageQuery.limit(pageLimit);
          if (selectColumns.length > 0) builder = builder.select(selectColumns);
          const page = await timedRead(
            builder.toArray(),
            `db-adapter.findPendingCriticalReviews.scan:${agent}:${offset}`,
          );
          if (!Array.isArray(page) || page.length === 0) break;
          pendingRows.push(...page.filter(isPending));
          scanned += page.length;
          if (!canPaginate) break;
          offset += page.length;
        }
        rows = pendingRows;
      }
      return rows
        .filter(isPending)
        .map((r) => {
          const card = rowToCard(r);
          return card ? { ...card, type: r.type } : null;
        })
        .filter(Boolean)
        // Per-Karten-ACL, sobald ein Anfragekontext vorliegt — wie in getCard().
        // Ohne ctx (Klassifizierer-Cron = Systemkontext) bleibt die Liste
        // vollständig; der Kommandopfad übergibt ctx immer.
        .filter((card) => {
          if (!listOpts.ctx) return true;
          const acl = checkAccess(listOpts.ctx, card);
          if (acl.allowed) return true;
          logAclViolation(listOpts.ctx, card, acl.reason);
          return false;
        });
    } catch (err) {
      throwIfTimeout(err);
      logger.warn?.(`db-adapter: findPendingCriticalReviews fehlgeschlagen für '${agent}': ${describeError(err)}`);
      return [];
    }
  }

  async function isAvailable(agent) {
    const table = await resolveTable(agent);
    return !!table;
  }

  let isShutdown = false;
  async function shutdown() {
    if (isShutdown) return;
    isShutdown = true;
    const tables = tableCache.values();
    for (const table of tables) {
      try {
        if (table && typeof table.close === "function") {
          await timedWrite(table.close(), "db-adapter.shutdown.close");
        }
      } catch (err) {
        logger.warn?.(`db-adapter: table close failed: ${describeError(err)}`);
      }
    }
    tableCache.clear();
    schemaExtended.clear();
    const statsEntries = [...statsTables.values()];
    statsTables.clear();
    for (const pending of statsEntries) {
      const entry = await pending.catch(() => null);
      if (!entry) continue;
      try { await timedWrite(Promise.resolve(entry.table.close?.()), "db-adapter.shutdown.stats-close"); } catch (err) {
        logger.warn?.(`db-adapter: stats table close failed: ${describeError(err)}`);
      }
      try { entry.db.close?.(); } catch { /* already closed */ }
    }
  }

  return {
    queryByTimeRange,
    searchByTopic,
    getCard,
    getCardRaw,
    deleteCard,
    tombstoneCard,
    updateCard,
    findRecentUnclassified,
    optimizeTable,
    fragmentCount,
    updateCardType,
    findUnconfirmedCritical,
    markConfirmed,
    markCriticalAccepted,
    markCriticalRejected,
    findPendingCriticalReviews,
    isAvailable,
    shutdown,
    // Für Tests + Phase 5
    _resolveTable: resolveTable,
    _ensureClassificationColumns: ensureClassificationColumns,
    _ensureDynamicsColumns: ensureDynamicsColumns,
    _ensureReconsolidationColumns: ensureReconsolidationColumns,
    _ensureEpistemicStatusColumns: ensureEpistemicStatusColumns,
    _ensureValidTimeColumns: ensureValidTimeColumns,
  };
}
