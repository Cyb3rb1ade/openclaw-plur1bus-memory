/**
 * Budget und Schutz fuer die KNOWLEDGE.md-Beförderung.
 *
 * Der LLM-Aufruf gibt den **ganzen** Textkoerper zurueck, nicht nur die
 * Ergaenzung. Ein fester Deckel von 3000 Token reichte, solange die Datei klein
 * war, und lief mit ihr aus dem Ruder: am 09.09.2026 brauchte allein der
 * Bestand 2752 Token (Bernd, 11 011 Bytes) bzw. 3121 (Bernhardine, 12 487) —
 * beide Laeufe schlugen fehl, waehrend derselbe Aufruf fuer eine 1841 Bytes
 * grosse Datei durchlief.
 */

/**
 * Gemessen am 10./11.12.2026: Bernds Bestand (6606 Zeichen) plus die neuen
 * Eintraege passten nicht in 3402 Token, das Verhaeltnis liegt bei hoechstens
 * 1,9 Zeichen je Token (Deutsch, Umlaute, Markdown, IDs). Mit drei Zeichen
 * je Token lief jede Antwort ins Limit und wurde mitten in einer Zeile gekappt.
 */
const CHARS_PER_TOKEN = 2;
/** Aufschlag fuer Umlaute, Emoji und Markdown-Zeichen. */
const SAFETY_FACTOR = 1.15;
const DEFAULT_CAP_TOKENS = 16000;

function neededTokens(chars, extraChars, headroom) {
  return Math.ceil(((chars + extraChars) * SAFETY_FACTOR) / CHARS_PER_TOKEN) + headroom;
}

function charCount(value) {
  return typeof value === "string" ? value.length : 0;
}

/**
 * Passendes Ausgabebudget fuer einen gegebenen Bestand.
 *
 * @param {unknown} currentBody Bisheriger Textkoerper.
 * @param {{floor?: number, cap?: number, headroom?: number, extraChars?: number}} [options]
 *   `extraChars`: Laenge der neuen Eintraege samt Kuratorhinweis, die der Aufruf
 *   zusaetzlich in den Koerper einarbeitet.
 * @returns {number}
 */
export function resolveKnowledgeUpdateMaxTokens(currentBody, options = {}) {
  const floor = Number.isFinite(options.floor) ? options.floor : 3000;
  const cap = Number.isFinite(options.cap) ? options.cap : DEFAULT_CAP_TOKENS;
  const headroom = Number.isFinite(options.headroom) ? options.headroom : 1500;
  const extra = Number.isFinite(options.extraChars) && options.extraChars > 0 ? options.extraChars : 0;
  const needed = neededTokens(charCount(currentBody), extra, headroom);
  return Math.min(cap, Math.max(floor, needed));
}

/**
 * Passt der Bestand samt neuen Eintraegen noch in ein Ausgabebudget unter dem
 * Deckel? Wenn nicht, waere jede Antwort abgeschnitten; dann wird nicht
 * aufgerufen.
 *
 * @param {number} bodyChars
 * @param {number} extraChars
 * @param {number} [cap]
 * @returns {boolean}
 */
export function knowledgeBodyFitsBudget(bodyChars, extraChars = 0, cap = DEFAULT_CAP_TOKENS) {
  return neededTokens(Math.max(0, bodyChars || 0), Math.max(0, extraChars || 0), 1500) <= cap;
}

const INCOMPLETE_BULLET = /^\s*[-*+]\s*(\*\*)?\d{0,4}(-\d{0,2}){0,2}(\*\*)?:?\s*$/;
const HORIZONTAL_RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;

function lastNonEmptyLineIndex(lines) {
  for (let i = lines.length - 1; i >= 0; i--) if (lines[i].trim() !== "") return i;
  return -1;
}

const BULLET_LINE = /^\s*[-*+]\s/;

/** A bare bullet or date stub like "- **2026-": the typical end of a cut answer. */
function isBulletStub(line) {
  return !HORIZONTAL_RULE.test(line) && INCOMPLETE_BULLET.test(line);
}

/**
 * Stub, or a bullet with an unclosed bold marker. The odd-`**` test applies to
 * bullet lines only: bold may legitimately span two lines of prose.
 */
function isIncompleteLine(line) {
  if (HORIZONTAL_RULE.test(line)) return false;
  if (INCOMPLETE_BULLET.test(line)) return true;
  return BULLET_LINE.test(line) && ((line.match(/\*\*/g) || []).length % 2) === 1;
}

/**
 * Entfernt eine unvollstaendige letzte Zeile (Rest einer frueheren abgeschnittenen
 * Antwort), damit das Modell das Bruchstueck nicht weiterreicht.
 *
 * @param {unknown} body
 * @returns {{body: string, dropped: boolean}}
 */
export function dropIncompleteTail(body) {
  const text = typeof body === "string" ? body : "";
  const lines = text.split("\n");
  const idx = lastNonEmptyLineIndex(lines);
  // Only the bare stub is removed from stored text: an unbalanced `**` in a
  // line the user or an earlier run wrote is content, not proof of truncation.
  if (idx < 0 || !isBulletStub(lines[idx])) return { body: text, dropped: false };
  return { body: lines.slice(0, idx).join("\n").trimEnd(), dropped: true };
}

/**
 * Ist das Ergebnis des Aufrufs vollstaendig genug, um geschrieben zu werden?
 * Pruefreihenfolge fest: stop-reason-length, output-at-limit,
 * incomplete-last-line, shorter-than-before. Fehlende Hostfelder (alter Host)
 * lassen die ersten beiden Pruefungen aus; Zeilen- und Laengenpruefung greifen
 * immer. Ein fehlender Zeilenumbruch am Ende ist KEIN Signal (das Modell trimmt).
 *
 * @param {{currentBody?: string, updatedBody?: string, stopReason?: string, outputTokens?: number, maxTokens?: number, mode?: "integrate"|"compact"}} input
 * @returns {{ok: boolean, reason?: string, verifiable?: boolean}} `verifiable: false`
 *   when the host reported neither a stop reason nor output tokens, so
 *   truncation could only be judged by line and length.
 */
export function assessKnowledgeResult(input = {}) {
  const { currentBody, updatedBody, stopReason, outputTokens, maxTokens } = input;
  const compact = input.mode === "compact";
  if (stopReason === "length") return { ok: false, reason: "stop-reason-length" };
  const hasStop = typeof stopReason === "string" && stopReason !== "";
  const hasUsage = Number.isFinite(outputTokens) && Number.isFinite(maxTokens) && maxTokens > 0;
  if (!hasStop && hasUsage && outputTokens >= 0.98 * maxTokens) {
    return { ok: false, reason: "output-at-limit" };
  }
  const verifiable = hasStop || hasUsage;
  const text = typeof updatedBody === "string" ? updatedBody : "";
  const lines = text.split("\n");
  const idx = lastNonEmptyLineIndex(lines);
  if (idx >= 0 && isIncompleteLine(lines[idx])) {
    // A last line the stored body already ended with is not new damage.
    const storedLines = typeof currentBody === "string" ? currentBody.split("\n") : [];
    const storedIdx = lastNonEmptyLineIndex(storedLines);
    const carriedOver = storedIdx >= 0 && !isBulletStub(lines[idx])
      && storedLines[storedIdx].trim() === lines[idx].trim();
    if (!carriedOver) return { ok: false, reason: "incomplete-last-line" };
  }
  // Integration may merge exact duplicates, so a complete answer (stop reason
  // or token count known) only has to stay above 60 %. Without any host signal
  // the length is the only guard against a cut answer: 85 %.
  const minRatio = compact ? 0.35 : (verifiable ? 0.6 : 0.85);
  if (isTruncatedKnowledgeBody(currentBody, text, { minRatio })) {
    return { ok: false, reason: "shorter-than-before" };
  }
  return { ok: true, verifiable };
}

const VERIFY_STOPWORDS = new Set([
  "werden", "wurde", "wurden", "nicht", "dieser", "diese", "dieses", "haben", "einer", "einen",
  "sollte", "können", "konnte", "wieder", "jedoch", "bereits", "sowie", "immer", "damit", "dafür",
  "dabei", "because", "should", "would", "about", "there", "their", "which", "wollen", "müssen",
]);

function distinctiveTokens(text) {
  const lower = String(text || "").toLowerCase();
  const numbers = [...new Set(lower.match(/\d[\d.,:/-]*\d/g) || [])].slice(0, 3);
  const words = [...new Set((lower.match(/\p{L}{6,}/gu) || []).filter((w) => !VERIFY_STOPWORDS.has(w)))]
    .sort((a, b) => b.length - a.length)
    .map((w) => (w.length > 7 ? w.slice(0, 6) : w));
  return { numbers, words: [...new Set(words)].slice(0, 6 - numbers.length) };
}

/**
 * Welche Erinnerungen stehen im neuen Koerper? Je Karte werden bis zu sechs
 * markante Token (Zahlen, Daten, lange Woerter) gesucht; ab der Haelfte
 * (mindestens zwei, bei kurzen Karten alle) gilt sie als eingetragen. Zahlen
 * und Daten allein genuegen nie: stehen sie schon im Bestand (heutiges Datum,
 * alte Termine), muss mindestens ein Wort der Karte
 * hinzukommen. Das vertraegt Umformulierung und Verdichtung, faengt aber
 * ein fehlendes Kapitel ab. Karten ohne markante Token lassen sich nicht
 * pruefen und gelten als eingetragen (die Vollstaendigkeitspruefung des
 * Koerpers schuetzt dann).
 *
 * @param {unknown} updatedBody
 * @param {Array<{id?: string, text?: string}>} memories
 * @returns {{verified: object[], missing: object[]}}
 */
export function verifyIntegratedMemories(updatedBody, memories) {
  const haystack = String(updatedBody || "").toLowerCase();
  const verified = [];
  const missing = [];
  for (const memory of Array.isArray(memories) ? memories : []) {
    const { numbers, words } = distinctiveTokens(memory?.text);
    const total = numbers.length + words.length;
    if (total === 0) { verified.push(memory); continue; }
    const need = total <= 2 ? total : Math.max(2, Math.ceil(total / 2));
    const foundWords = words.filter((t) => haystack.includes(t)).length;
    const found = foundWords + numbers.filter((t) => haystack.includes(t)).length;
    const needWords = Math.min(words.length, 1);
    (found >= need && foundWords >= needWords ? verified : missing).push(memory);
  }
  return { verified, missing };
}

/**
 * Ist die Antwort verdaechtig kurz gegenueber dem Bestand?
 *
 * Ohne diese Pruefung wuerde eine abgeschnittene Antwort ungeprueft
 * geschrieben — der Aufruf soll integrieren, nicht kuerzen, also darf das
 * Ergebnis den Bestand nicht drastisch unterschreiten. Ein leerer Bestand
 * (erste Anlage) ist davon ausgenommen.
 *
 * @param {unknown} currentBody
 * @param {unknown} updatedBody
 * @param {{minRatio?: number}} [options]
 * @returns {boolean}
 */
export function isTruncatedKnowledgeBody(currentBody, updatedBody, options = {}) {
  const minRatio = Number.isFinite(options.minRatio) ? options.minRatio : 0.6;
  const before = typeof currentBody === "string" ? currentBody.trim().length : 0;
  if (before === 0) return false;
  const after = typeof updatedBody === "string" ? updatedBody.trim().length : 0;
  return after < before * minRatio;
}

/**
 * Zeitgrenze passend zum Ausgabebudget.
 *
 * Der Standard von 30 s (`DEFAULT_LLM_TIMEOUT_MS`) reicht, solange die Datei
 * klein ist: faxpert brauchte am 09.09.2026 rund 460 Token Ausgabe und war in
 * Sekunden fertig. Fuer Bernd (2752) und Bernhardine (3121) lief derselbe
 * Aufruf in `TimeoutError` — und zwar seit dem 01.07.2026, wie der
 * Aenderungszeitpunkt ihrer KNOWLEDGE.md zeigt. Die Zeit muss also mit der
 * Menge wachsen, die erzeugt werden soll.
 *
 * @param {number} maxTokens Ausgabebudget des Aufrufs.
 * @param {{msPerToken?: number, floor?: number, cap?: number}} [options]
 * @returns {number}
 */
export function resolveKnowledgeUpdateTimeoutMs(maxTokens, options = {}) {
  // 25 ms je Token entspricht rund 40 Token pro Sekunde — bewusst konservativ,
  // damit ein langsamer Lauf nicht knapp scheitert.
  const msPerToken = Number.isFinite(options.msPerToken) ? options.msPerToken : 25;
  const floor = Number.isFinite(options.floor) ? options.floor : 30_000;
  const cap = Number.isFinite(options.cap) ? options.cap : 300_000;
  const tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  return Math.min(cap, Math.max(floor, Math.ceil(tokens * msPerToken)));
}
