/**
 * One rule per critical-review use case: which cards are still unclassified,
 * and which critical cards still await a decision. The predicate is
 * authoritative. Its SQL counterpart only spares reads and must never exclude
 * a row the predicate accepts.
 */
import { CRITICAL_TYPES } from "./acl-middleware.js";
import { canUseForAutomation, isDreamCard, isPendingCriticalReview, isReviewMemory } from "./critical-review.js";
import { isCurrentMemoryRow } from "./recall-pipeline.js";
import { sqlString } from "./sql-safety.js";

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

/**
 * Baut die Klausel fuer "noch nicht bestaetigt" passend zum Spaltentyp.
 *
 * Lance validiert den Ausdruck vorab und vollstaendig: ein Literal, das nicht
 * zum Spaltentyp passt, laesst die GANZE Abfrage scheitern — auch als
 * OR-Zweig. Ein "typ-agnostisches" `= false OR = 0` funktioniert deshalb auf
 * keiner Tabelle zuverlaessig. Bei unbekanntem Typ bleibt die Boolean-Form;
 * passt sie nicht, nimmt der Aufrufer den Scan. Eine leere Klausel waere
 * schaedlich: bestaetigte Zeilen verdraengten die offenen aus dem Limit (B2).
 *
 * @param {unknown} confirmedType - Arrow-Typ der Spalte, z. B. "Bool" / "Int64"
 * @returns {string}
 */
export function buildUnconfirmedClause(confirmedType) {
  const name = String(confirmedType ?? "").toLowerCase();
  if (/(^|\W)(u?int|float|double|decimal)/.test(name)) return "(confirmed IS NULL OR confirmed != 1)";
  if (/utf8|string/.test(name)) return "(confirmed IS NULL OR lower(trim(confirmed)) NOT IN ('true', '1'))";
  return "(confirmed IS NULL OR confirmed = false)";
}

/** Whether a decision on this critical card is still open. */
export function isOpenCriticalReview(row) {
  return isReviewMemory(row) && isPendingCriticalReview(row) && isCurrentMemoryRow(row);
}

/** Whether the classifier may still assign a type to this card. */
export function isClassifiable(row) {
  return isReviewMemory(row) && (row.type == null || UNCLASSIFIED_TYPES.includes(String(row.type)))
    && isCurrentMemoryRow(row) && canUseForAutomation(row) && !isDreamCard(row);
}

const anyType = types => "(" + types.map(type => `type = ${sqlString(type)}`).join(" OR ") + ")";

// Legacy tables lack some columns. Lance rejects the whole expression then.
function currentClauses(columns, epistemic) {
  return [
    columns.has("status") && "(status = 'active' OR status IS NULL OR status = '')",
    // Tombstones, reminders and expired cards must not take a place.
    columns.has("memoryKind") && "(memoryKind IS NULL OR memoryKind = '' OR memoryKind = 'memory')",
    columns.has("expiresAt") && `(expiresAt IS NULL OR expiresAt = 0 OR expiresAt > ${Date.now()})`,
    ...(columns.has("epistemicStatus") ? epistemic.map(value => `(epistemicStatus IS NULL OR epistemicStatus != ${sqlString(value)})`) : []),
  ];
}

/**
 * SQL prefilter for isOpenCriticalReview.
 * @param {Map<string, unknown>} columns - Column names with their Arrow types.
 * @param {string[]} [types] - Restrict to these critical types.
 */
export function openCriticalClause(columns, types = CRITICAL_TYPES) {
  return [
    anyType(types),
    // An unreadable schema must not drop the condition: closed cards would fill the window.
    (!columns.size || columns.has("confirmed")) && buildUnconfirmedClause(columns.get("confirmed")),
    ...currentClauses(columns, ["invalidated"]),
  ].filter(Boolean).join(" AND ");
}

/**
 * SQL prefilter for isClassifiable.
 * @param {Map<string, unknown>} columns - Column names with their Arrow types.
 */
export function classifiableClause(columns) {
  return [
    columns.has("type") && `(type IS NULL OR ${anyType(UNCLASSIFIED_TYPES)})`,
    ...currentClauses(columns, ["invalidated", "disputed"]),
    // Träume ausschließen (25.09.2026): die Dream-Engine speichert ihre
    // Erzählungen als Karten mit type "memory"; der Cron klassifizierte einen
    // Traum über Eva als "beziehung" und pushte ihn als Critical.
    columns.has("origin") && "(origin IS NULL OR origin != 'dream')",
    columns.has("memoryClass") && "(memoryClass IS NULL OR memoryClass != 'dream')",
  ].filter(Boolean).join(" AND ");
}
