/**
 * lib/critical-review.js — UX-Vertrag, Datenschutz und Kurzreferenzen für
 * Critical-Memory-Reviews.
 *
 * Reine, DB-freie Helfer. Sie bilden den gemeinsamen Vertrag zwischen der
 * OpenClaw- und der Hermes-Runtime:
 *
 *   - verständliche Typ- und Grundbezeichnungen (keine internen Rohwerte),
 *   - sichere, begrenzte Vorschauen mit vollständiger Secret-Unterdrückung,
 *   - Source-Role-/Provenienz-Behandlung (keine Assistant-False-Positives),
 *   - Kurzreferenzen (kürzestes eindeutiges UUID-Suffix, min. 5 Hex-Zeichen),
 *   - die Aktionssemantik Accept / Reject (nicht-destruktiv) / Edit.
 */

import { t } from "./i18n.js";
import { safeUuid, sqlString } from "./sql-safety.js";
import { CRITICAL_TYPES } from "./acl-middleware.js";
import { normalizeEpistemicStatus } from "./epistemic-status.js";

/** LanceDB uses Bool in new tables and Int64 in older ones. */
export function isConfirmedValue(value) {
  if (value === true || value === 1 || value === 1n) return true;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "true" || normalized === "1";
}

/**
 * The review queue and recall must agree. Derive pending_review from the
 * classification and the decision on the same row. A second persisted flag
 * would drift when a user accepts a card or dismisses its classification.
 */
export function isPendingCriticalReview(row) {
  return CRITICAL_TYPES.includes(row?.type) && !isConfirmedValue(row.confirmed);
}

const CRITICAL_TYPE_LIST = CRITICAL_TYPES.map((type) => sqlString(type)).join(", ");

/**
 * SQL counterpart of !isPendingCriticalReview for counts and bounded reads.
 * Lance validates literals against the Arrow type before executing a query.
 * Cast to text to support Bool and Int64 (and legacy string confirmations).
 * With no confirmation column, a critical card has no recorded decision.
 */
export function criticalRecallClause(fields) {
  if (!fields?.has("type")) return "";
  const accepted = fields.has("confirmed")
    ? " OR lower(trim(CAST(confirmed AS VARCHAR))) IN ('1', 'true')" : "";
  return `(type IS NULL OR type NOT IN (${CRITICAL_TYPE_LIST})${accepted})`;
}

const WITHHELD_STATUSES = new Set([
  "pending_review", "demoted", "invalidated", "pruned", "tombstoned", "deleted", "archived", "superseded",
]);

/** Shared hard exclusions for LanceDB cards and Neo evidence. ACL, TTL and
 * each store's positive status requirements still apply independently. */
export function isWithheldFromRecall(row) {
  return !row || row.hardDeleted === true
    || WITHHELD_STATUSES.has(row.status ?? row.plur1bus_status)
    || normalizeEpistemicStatus(row.epistemicStatus) === "invalidated"
    || isPendingCriticalReview(row);
}

/**
 * A model-detected conflict is uncertain evidence. Keep it available for
 * inspection, but never use it to drive a merge, promotion or derivation.
 */
export function canUseForAutomation(row) {
  return !isWithheldFromRecall(row)
    && (row.status ?? row.plur1bus_status) !== "conflict"
    && normalizeEpistemicStatus(row.epistemicStatus) !== "disputed";
}

// ─── Typ- und Grundbezeichnungen ────────────────────────────────────────────

export const CRITICAL_TYPE_LABELS = Object.freeze({
  person: { de: "Information über eine Person", en: "Information about a person" },
  beziehung: { de: "Persönliche Beziehung", en: "Personal relationship" },
  geburtstag: { de: "Geburtstag oder Jahrestag", en: "Birthday or anniversary" },
  geld_konto: { de: "Finanz- oder Kontoinformation", en: "Financial or account information" },
  gesundheit: { de: "Gesundheitsinformation", en: "Health information" },
  zugang_passwort: { de: "Möglicherweise sensible Zugangsinformation", en: "Possibly sensitive access information" },
});

/**
 * Übersetzt einen internen Critical-Typ in eine verständliche Bezeichnung.
 * Unbekannte Typen werden nie roh angezeigt, sondern sicher fallback-iert.
 *
 * @param {string} type Interner Typ (z. B. "person").
 * @param {string} [lang="de"]
 * @returns {string}
 */
export function translateType(type, lang = "de") {
  const entry = CRITICAL_TYPE_LABELS[type];
  if (!entry) return lang === "de" ? "Möglicherweise besonders wichtige Erinnerung" : "Possibly important memory";
  return entry[lang] || entry.de;
}

const REASON_TEXTS = Object.freeze({
  never_forget: {
    de: "Diese Information wurde ausdrücklich als dauerhaft wichtig markiert.",
    en: "This information was explicitly marked as permanently important.",
  },
  high_importance: {
    de: "PLUR1BUS hat diese Erinnerung als möglicherweise besonders wichtig eingestuft.",
    en: "PLUR1BUS rated this memory as possibly especially important.",
  },
  explicit_critical_language: {
    de: "Die Formulierung wurde als ausdrücklicher Merkwunsch erkannt.",
    en: "The wording was recognized as an explicit request to remember.",
  },
});

/**
 * Übersetzt einen internen Critical-Grund (OpenClaw-/Hermes-Reason) in einen
 * verständlichen Satz. Unbekannte Gründe fallen auf den Typ zurück, nie auf
 * den internen Rohwert.
 *
 * @param {string} reason Interner Grund (z. B. "high_importance").
 * @param {string} [typeFallback] Interner Typ als Fallback-Grund.
 * @param {string} [lang="de"]
 * @returns {string}
 */
export function translateReason(reason, typeFallback = "", lang = "de") {
  const entry = REASON_TEXTS[reason];
  if (entry) return entry[lang] || entry.de;
  if (typeFallback) return translateType(typeFallback, lang);
  return lang === "de" ? "Möglicherweise besonders wichtige Erinnerung" : "Possibly important memory";
}

// ─── Source-Role / Provenienz ───────────────────────────────────────────────

const SOURCE_ROLE_LABELS = Object.freeze({
  user: { de: "Benutzer", en: "User" },
  assistant: { de: "Assistent", en: "Assistant" },
  correction: { de: "Korrektur", en: "Correction" },
});

/**
 * Bestimmt die Quellrolle einer Memory-Karte aus den vorhandenen Feldern.
 *
 * @param {object} card
 * @returns {"user"|"assistant"|"correction"|"unknown"}
 */
export function resolveSourceRole(card = {}) {
  const role = String(card?.sourceMessageRole || "").toLowerCase();
  if (role === "user") return "user";
  if (role === "assistant" || role === "agent") return "assistant";
  const origin = String(card?.origin || "").toLowerCase();
  if (origin === "correction" || origin === "correct" || origin === "edit") return "correction";
  return "unknown";
}

/**
 * Übersetzt eine Quellrolle in eine verständliche Bezeichnung.
 *
 * @param {"user"|"assistant"|"correction"|"unknown"} role
 * @param {string} [lang="de"]
 * @returns {string}
 */
export function translateSourceRole(role, lang = "de") {
  const entry = SOURCE_ROLE_LABELS[role];
  if (entry) return entry[lang] || entry.de;
  return lang === "de" ? "Unbekannt" : "Unknown";
}

/**
 * Ist die Karte vom Assistenten (nicht vom Benutzer) stammend?
 *
 * @param {object} card
 * @returns {boolean}
 */
export function isAssistantSourced(card = {}) {
  return resolveSourceRole(card) === "assistant";
}

/**
 * Hat die Karte ein explizites Wichtigkeitssignal, das unabhängig von der
 * Quellrolle berücksichtigt werden muss (neverForget oder hohe Importance)?
 *
 * @param {object} card
 * @returns {boolean}
 */
export function hasExplicitImportanceSignal(card = {}) {
  if (card?.neverForget === true || card?.neverForget === 1) return true;
  const importance = Number(card?.importance);
  if (Number.isFinite(importance) && importance >= 0.9) return true;
  const coreMemoryScore = Number(card?.coreMemoryScore);
  if (Number.isFinite(coreMemoryScore) && coreMemoryScore >= 0.9) return true;
  return false;
}

/**
 * Ist die Karte ein Traum der Dream-Engine (lib/dreaming/dream-narrative.js)?
 * Träume erzählen frei über Personen aus dem Gedächtnis und sind nie eine
 * Aussage des Benutzers — sie dürfen weder klassifiziert noch als Critical
 * gepusht werden (25.09.2026: Bernhardines Light-Dream über Eva kam als
 * „beziehung“ in Evas Critical-Push).
 *
 * @param {object} card
 * @returns {boolean}
 */
export function isDreamCard(card = {}) {
  return card?.origin === "dream" || card?.memoryClass === "dream";
}

/**
 * Entscheidet, ob eine Karte trotz Quellrolle für einen Critical-Push in
 * Frage kommt. Ein bloßer (LLM-)Klassifikations-Treffer in einer
 * Assistentenantwort reicht nicht aus; explizite Wichtigkeitssignale bleiben
 * aber wirksam.
 *
 * @param {object} card
 * @returns {boolean}
 */
export function isEligibleForCriticalHighlight(card = {}) {
  if (!isAssistantSourced(card)) return true;
  return hasExplicitImportanceSignal(card);
}

// ─── Vorschau- und Datenschutzpolitik ───────────────────────────────────────

/**
 * Typen, deren Inhalt in der Push-Karte nie gezeigt wird. Nur Geheimnisse:
 * Ein Passwort oder Token hat im Chatverlauf nichts verloren. Gesundheit und
 * Finanzen wurden bis 7.12.1 ebenfalls unterdrückt; der Push geht aber
 * ausschließlich in den Direktchat des Besitzers und zeigt dessen eigene
 * Aussage — ohne Vorschau kann niemand entscheiden, ob die Karte
 * hervorgehoben werden soll (Rückmeldung 07.09.2026). Wer die alte Politik
 * will, listet die Typen unter `criticalPush.hideTypes`.
 */
export const DEFAULT_HIDDEN_TYPES = Object.freeze(["zugang_passwort"]);
const ALWAYS_HIDDEN_TYPES = new Set(["zugang_passwort"]);

/**
 * Löst die wirksame Menge unterdrückter Typen auf: Zugangsdaten immer, dazu
 * jede konfigurierte Ergänzung.
 *
 * @param {Iterable<string>|undefined} hideTypes
 * @returns {Set<string>}
 */
export function resolveHiddenTypes(hideTypes) {
  const set = new Set(ALWAYS_HIDDEN_TYPES);
  if (hideTypes && typeof hideTypes[Symbol.iterator] === "function") {
    for (const entry of hideTypes) {
      if (typeof entry === "string" && entry.trim()) set.add(entry.trim());
    }
  }
  return set;
}

/**
 * Typen, deren Inhalt vollständig unterdrückt wird.
 *
 * @param {string} type
 * @param {Iterable<string>} [hideTypes] Konfigurierte Ergänzungen zu den Geheimnistypen.
 * @returns {boolean}
 */
export function isSuppressedType(type, hideTypes) {
  return resolveHiddenTypes(hideTypes).has(String(type || ""));
}

const PREVIEW_MAX_LEN = 160;

/**
 * Normalisiert und begrenzt eine Vorschau und neutralisiert Telegram-/Markdown-/
 * HTML-/Control-Character-Injection.
 *
 * @param {string} text
 * @param {number} [maxLen=PREVIEW_MAX_LEN]
 * @returns {string}
 */
export function sanitizePreview(text, maxLen = PREVIEW_MAX_LEN) {
  if (typeof text !== "string" || text.length === 0) return "";
  // 1. Control- und unsichtbare Zeichen entfernen.
  let s = text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  // 2. Whitespace kollabieren (Zeilenumbrüche → Leerzeichen).
  s = s.replace(/\s+/g, " ").trim();
  // 3. Markdown/HTML-Sonderzeichen neutralisieren, damit sie nicht als
  //    Formatierung interpretiert werden können.
  s = s.replace(/[`*_\[\]<>#&|]/g, "");
  // 4. Längenbegrenzung.
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1).trimEnd()}…`;
  return s;
}

/**
 * Liefert eine sichere, begrenzte Vorschau gemäß Datenschutzvertrag.
 * Zugangsdaten werden immer unterdrückt, weitere Typen nur, wenn sie in
 * `opts.hideTypes` stehen (Konfiguration `criticalPush.hideTypes`).
 *
 * @param {object} card
 * @param {object} [opts] — { lang, maxLen, hideTypes }
 * @returns {{suppressed: boolean, text: string, reason: string}}
 */
export function buildPreview(card = {}, opts = {}) {
  const lang = opts.lang || "de";
  const type = String(card?.type || "");
  if (isSuppressedType(type, opts.hideTypes)) {
    return {
      suppressed: true,
      text: "",
      reason: type === "zugang_passwort"
        ? (lang === "de"
          ? "Der Inhalt wird ausgeblendet, weil er möglicherweise Zugangsdaten oder andere sensible Angaben enthält."
          : "The content is hidden because it may contain credentials or other sensitive information.")
        : (lang === "de"
          ? "Der Inhalt wird aus Datenschutzgründen ausgeblendet."
          : "The content is hidden for privacy reasons."),
    };
  }
  // Klassifizierer-Karten tragen den Inhalt als `content` (db-adapter
  // findRecentUnclassified); der Titel ist nur der letzte Ausweg.
  const preview = sanitizePreview(card?.text || card?.summary || card?.content || card?.title || "", opts.maxLen);
  return { suppressed: false, text: preview, reason: "" };
}

// ─── Kurzreferenzen ─────────────────────────────────────────────────────────

export const SHORT_REF_MIN_LEN = 5;
const HEX_SUFFIX_RE = /^[0-9a-f]+$/i;
const UUID32_RE = /^[0-9a-f]{32}$/i;

function hexOf(value) {
  return String(value ?? "").replace(/-/g, "").toLowerCase();
}

/**
 * Liefert das kürzeste Suffix von `hex` (mindestens `minLen` Zeichen), das von
 * keinem Hex-String in `others` als Suffix geteilt wird. Damit ist die Referenz
 * gegen den gesamten autorisierten Scope eindeutig — nicht nur gegen bereits
 * vergebene Referenzen.
 *
 * @param {string} hex 32-stelliger Hex-String einer UUID (lowercase).
 * @param {string[]} others 32-stellige Hex-Strings aller übrigen UUIDs.
 * @param {number} minLen Mindestlänge.
 * @returns {string}
 */
function shortestUniqueSuffixAmong(hex, others, minLen) {
  for (let len = Math.max(1, minLen); len <= hex.length; len += 1) {
    const suffix = hex.slice(-len);
    if (!others.some((other) => other.endsWith(suffix))) return suffix;
  }
  // Fallback für identische UUIDs (darf im Pending-Ledger nicht vorkommen).
  return hex;
}

/**
 * Weist jeder UUID eine eindeutige Kurzreferenz zu. Deterministisch und
 * unabhängig von der Eingabereihenfolge: jede Referenz ist das kürzeste Suffix
 * (mindestens `minLen` Hex-Zeichen), das exakt eine der UUIDs trifft und sich
 * damit über `resolveShortRef` wieder eindeutig auf dieselbe UUID auflösen lässt.
 *
 * @param {string[]} ids
 * @param {number} [minLen=SHORT_REF_MIN_LEN]
 * @returns {Map<string, string>} id → Kurzreferenz (lowercase).
 */
export function assignShortRefs(ids, minLen = SHORT_REF_MIN_LEN) {
  const result = new Map();
  const entries = ids.map((id) => ({ id, hex: hexOf(id) }));
  const takenFallback = new Set();

  for (let index = 0; index < entries.length; index += 1) {
    const { id, hex } = entries[index];
    if (UUID32_RE.test(hex)) {
      const others = entries
        .filter((entry, otherIndex) => otherIndex !== index && UUID32_RE.test(entry.hex))
        .map((entry) => entry.hex);
      result.set(id, shortestUniqueSuffixAmong(hex, others, minLen));
    } else {
      // Nicht-UUID-IDs (z. B. Test-Fixtures): stabiler, kollisionsfreier Fallback.
      let base = hex.replace(/[^0-9a-f]/g, "").slice(-Math.max(1, minLen));
      if (!base) base = "mem";
      let candidate = base;
      let n = 0;
      while (takenFallback.has(candidate) && n < 10000) {
        n += 1;
        candidate = `${base}${n.toString(16)}`;
      }
      takenFallback.add(candidate);
      result.set(id, candidate);
    }
  }
  return result;
}

/**
 * Normalisiert eine Benutzer-Kurzreferenz. Akzeptiert nur streng validierte
 * hexadezimale UUID-Suffixe mit der Mindestlänge (oder eine vollständige UUID).
 *
 * @param {string} input
 * @param {number} [minLen=SHORT_REF_MIN_LEN]
 * @returns {{ok: boolean, value?: string, kind?: "suffix"|"uuid", error?: string}}
 */
export function normalizeShortRef(input, minLen = SHORT_REF_MIN_LEN) {
  const raw = String(input ?? "").trim().toLowerCase();
  if (raw.length === 36 && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(raw)) {
    return { ok: true, value: raw, kind: "uuid" };
  }
  if (raw.length < minLen || raw.length > 32) {
    return { ok: false, error: "invalid_format" };
  }
  if (!HEX_SUFFIX_RE.test(raw)) {
    return { ok: false, error: "invalid_format" };
  }
  return { ok: true, value: raw, kind: "suffix" };
}

/**
 * Löst eine Kurzreferenz (oder vollständige UUID) gegen die ausstehenden
 * Reviews des autorisierten Scopes auf. Genau ein Treffer → vollständige,
 * validierte UUID; null Treffer → "not_found"; mehrere → "ambiguous" mit
 * eindeutigeren Vorschlägen.
 *
 * @param {string} input Benutzereingabe.
 * @param {Array<{id: string}>} pendingReviews Ausstehende Reviews (nur autorisierter Scope).
 * @param {number} [minLen=SHORT_REF_MIN_LEN]
 * @returns {{ok: boolean, id?: string, error?: string, suggestions?: string[]}}
 */
export function resolveShortRef(input, pendingReviews = [], minLen = SHORT_REF_MIN_LEN) {
  const normalized = normalizeShortRef(input, minLen);
  if (!normalized.ok) return { ok: false, error: normalized.error };

  if (normalized.kind === "uuid") {
    const match = pendingReviews.some((r) => String(r?.id || "").toLowerCase() === normalized.value);
    if (!match) return { ok: false, error: "not_found" };
    try {
      return { ok: true, id: safeUuid(normalized.value) };
    } catch {
      return { ok: false, error: "not_found" };
    }
  }

  const suffix = normalized.value;
  const matches = pendingReviews
    .filter((r) => typeof r?.id === "string" && hexOf(r.id).endsWith(suffix));

  if (matches.length === 0) return { ok: false, error: "not_found" };
  if (matches.length === 1) {
    try {
      return { ok: true, id: safeUuid(matches[0].id) };
    } catch {
      return { ok: false, error: "not_found" };
    }
  }

  // Kollision: automatisch längere, im Scope eindeutige Referenzen vorschlagen.
  // Jeder Vorschlag muss exakt eine der kollidierenden UUIDs treffen.
  const matchHexes = matches.map((m) => hexOf(m.id));
  const suggestions = matches.map((m) =>
    shortestUniqueSuffixAmong(hexOf(m.id), matchHexes.filter((h) => h !== hexOf(m.id)), suffix.length + 1));
  return { ok: false, error: "ambiguous", suggestions };
}

// ─── Nachricht (gemeinsamer UX-Vertrag) ─────────────────────────────────────

/**
 * Baut die vollständige Critical-Review-Nachricht ausschließlich mit
 * Textbefehlen und Kurzreferenz. OpenClaw liefert keine Callback-Ereignisse an
 * Plugins — deshalb werden keine Inline-Schalter gerendert (tote Schalter sind
 * nicht zulässig). Der Mutationspfad sind die Textbefehle
 * `/plur1bus critical accept|reject|edit <Kurzreferenz>`.
 *
 * @param {object} card — { id, type, title, text, summary, source, date, sourceMessageRole, shortRef }
 * @param {object} [opts] — { lang, tone }
 * @returns {{text: string}}
 */
export function buildCriticalMessage(card = {}, opts = {}) {
  const lang = opts.lang || "de";
  const tone = opts.tone || "default";
  const shortRef = card?.shortRef || "";

  const preview = buildPreview(card, { lang, hideTypes: opts.hideTypes });
  const reason = translateReason(card?.reason || "", card?.type || "", lang);
  const sourceRole = resolveSourceRole(card);
  const source = translateSourceRole(sourceRole, lang);

  const lines = [];
  lines.push(t("critical.headline", { lang, tone }));
  lines.push("");
  if (preview.suppressed) {
    lines.push(`„${preview.reason}“`);
  } else if (preview.text) {
    lines.push(`„${preview.text}“`);
  }
  lines.push(t("critical.reason", { lang, tone, vars: { reason } }));
  lines.push(t("critical.source", { lang, tone, vars: { source } }));
  if (shortRef) {
    lines.push(lang === "de" ? `Referenz: ${shortRef}` : `Reference: ${shortRef}`);
  }
  lines.push("");
  lines.push(t("critical.question", { lang, tone }));
  lines.push("");
  lines.push(t("critical.accept_command", { lang, tone, vars: { command: `/plur1bus critical accept ${shortRef}` } }));
  lines.push(t("critical.reject_command", { lang, tone, vars: { command: `/plur1bus critical reject ${shortRef}` } }));
  lines.push(t("critical.edit_command", { lang, tone, vars: { command: `/plur1bus critical edit ${shortRef}` } }));
  lines.push("");
  lines.push(t("critical.reject_hint", { lang, tone }));

  return { text: lines.join("\n") };
}
