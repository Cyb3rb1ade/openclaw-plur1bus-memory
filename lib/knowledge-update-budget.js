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

import { agentConfigValue } from "./featureModels.js";
import { safeWarn } from "./safe-logging.js";

/**
 * Gemessen am 10./11.12.2026: Bernds Bestand (6606 Zeichen) plus die neuen
 * Eintraege passten nicht in 3402 Token, das Verhaeltnis liegt bei hoechstens
 * 1,9 Zeichen je Token (Deutsch, Umlaute, Markdown, IDs). Mit drei Zeichen
 * je Token lief jede Antwort ins Limit und wurde mitten in einer Zeile gekappt.
 */
const CHARS_PER_TOKEN = 2;
/** Aufschlag fuer Umlaute, Emoji und Markdown-Zeichen. */
const SAFETY_FACTOR = 1.15;
const HEADROOM_TOKENS = 1_500;
/** Default per-call limit for integration and compaction. */
export const DEFAULT_CAP_TOKENS = 32_000;
/** Compact before integration once the stored body reaches this share of capacity. */
export const COMPACTION_TRIGGER_RATIO = 0.85;
/** Minimum useful batch before compaction, capped at the cards eligible this run. */
export const MIN_USEFUL_BATCH = 8;
/** Target share of capacity after compaction, leaving room for new cards. */
export const COMPACTION_TARGET_RATIO = 0.6;

/** @param {unknown} value Config or dashboard value. @returns {boolean} */
export function validKnowledgeCap(value) {
  return Number.isInteger(value) && value >= 4_000 && value <= 128_000;
}

/**
 * Resolve the authored limit. An invalid override explicitly falls back to
 * the default even when the global setting is valid. Never log the input.
 * @param {object} schicht15 Raw promotion settings.
 * @param {string} [agentId] Omit to resolve the global setting alone.
 * @param {object} [logger]
 * @returns {{cap: number, source: "agent"|"global"|"default"}}
 */
export function resolveKnowledgeBudget(schicht15, agentId, logger = console) {
  const row = agentId ? agentConfigValue(schicht15?.agents, agentId) : undefined;
  const own = row != null && Object.hasOwn(row, "knowledgeMaxTokens");
  const cap = own ? row.knowledgeMaxTokens : schicht15?.knowledgeMaxTokens;
  if (validKnowledgeCap(cap)) return { cap, source: own ? "agent" : "global" };
  if (own || (schicht15 && Object.hasOwn(schicht15, "knowledgeMaxTokens"))) {
    safeWarn(logger, "knowledge_update", `Invalid ${own ? "agent" : "global"} knowledgeMaxTokens (4000–128000), using ${DEFAULT_CAP_TOKENS}`);
  }
  return { cap: DEFAULT_CAP_TOKENS, source: "default" };
}

/**
 * Render the line counted by both the nightly batch and knowledge-align.
 * @param {object} memory
 * @returns {string}
 */
export function knowledgeEntryLine(memory) {
  return `- category=${memory.category || "fact"}, importance=${(memory.importance ?? 0.5).toFixed(1)}: ${memory.text}`;
}

function neededTokens(chars, extraChars, headroom) {
  return Math.ceil(((chars + extraChars) * SAFETY_FACTOR) / CHARS_PER_TOKEN) + headroom;
}

/**
 * Invert neededTokens with the standard headroom, rounding down to a whole character.
 * @param {number} [cap] Resolved per-call token limit.
 * @returns {number} Maximum combined length of body, rendered cards and note.
 */
export function knowledgeBodyCapacityChars(cap = DEFAULT_CAP_TOKENS) {
  return Math.max(0, Math.floor((cap - HEADROOM_TOKENS) * CHARS_PER_TOKEN / SAFETY_FACTOR));
}

/**
 * Character limits for pre-compaction. The trigger is inclusive, the target approximate.
 * @param {number} [cap] Resolved per-call token limit.
 * @returns {{capacityChars: number, triggerChars: number, targetChars: number}}
 */
export function knowledgeCompactionLimits(cap = DEFAULT_CAP_TOKENS) {
  const capacityChars = knowledgeBodyCapacityChars(cap);
  return {
    capacityChars,
    triggerChars: Math.ceil(capacityChars * COMPACTION_TRIGGER_RATIO),
    targetChars: Math.round(capacityChars * COMPACTION_TARGET_RATIO),
  };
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
  const headroom = Number.isFinite(options.headroom) ? options.headroom : HEADROOM_TOKENS;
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
  return Math.max(0, bodyChars || 0) + Math.max(0, extraChars || 0) <= knowledgeBodyCapacityChars(cap);
}

/** A compaction must shrink the body by at least this much (result <= 90 %), unless the caller allows less. */
export const COMPACTION_MAX_RATIO = 0.9;
/**
 * Normal collapse floor against stubs and information loss. An oversized
 * source can exceed the output budget even at 35 %, so use half the target there.
 */
export const COMPACTION_COLLAPSE_RATIO = 0.35;

const HEADING_LINE = /^\s{0,3}#{1,6}\s+\S/m;
const BODY_START_LINE = /^\s{0,3}(#{1,6}\s+\S|[-*+]\s+\S)/;
const BULLET_LINE_G = /^\s*[-*+]\s+\S/gm;
/** Typical opening of a model that declines or asks back instead of returning the file. */
const REFUSAL_OPENING = /^\s*(?:I\s+(?:can(?:'|\u2019)?t|cannot|can\s+not|am\s+(?:unable|not\s+able)|(?:'|\u2019)m\s+(?:unable|not\s+able)|won(?:'|\u2019)?t|apologi[sz]e)|I(?:'|\u2019)m\s+(?:sorry|unable|not\s+able)|Sorry|Unfortunately|Ich\s+(?:kann|k\u00f6nnte|darf|bin\s+nicht\s+in\s+der\s+Lage)|Leider|Entschuldigung)\b/i;
/** Bodies with at least this many bullets must keep a visible share of them. */
const MANY_BULLETS = 20;

/**
 * Removes one outer code fence (```markdown ... ```) a model sometimes wraps
 * around the whole file. Text without a complete outer fence is returned as is.
 *
 * @param {unknown} text
 * @returns {string}
 */
export function stripOuterCodeFence(text) {
  const t = typeof text === "string" ? text : "";
  const m = /^\s*```[\w-]*[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```\s*$/.exec(t);
  return m ? m[1] : t;
}

/**
 * Does the model output look like the knowledge body at all? Plain text
 * rules, no model call. Reason `refusal`: typical refusal opening; a
 * structured body answered without any heading or bullet line; a body that
 * starts with a heading/bullet answered with a different first line (the
 * standard comes from the body: a body starting with prose imposes none);
 * far fewer bullet lines than a bullet-rich body. An outer code fence is
 * ignored.
 *
 * @param {string} currentBody
 * @param {string} text
 * @returns {{ok: boolean, reason?: string}}
 */
export function assessKnowledgeBodyShape(currentBody, text, { checkBullets = true } = {}) {
  const out = stripOuterCodeFence(text);
  const first = out.split("\n").find((l) => l.trim() !== "") ?? "";
  if (REFUSAL_OPENING.test(first)) return { ok: false, reason: "refusal" };
  const body = typeof currentBody === "string" ? currentBody : "";
  const bodyFirst = body.split("\n").find((l) => l.trim() !== "") ?? "";
  const bodyStructured = HEADING_LINE.test(body) || /^\s*[-*+]\s+\S/m.test(body);
  if (bodyStructured) {
    if (BODY_START_LINE.test(bodyFirst) && !BODY_START_LINE.test(first)) return { ok: false, reason: "refusal" };
    // Prose only, where the body is made of headings and bullets.
    if (!HEADING_LINE.test(out) && !/^\s*[-*+]\s+\S/m.test(out)) return { ok: false, reason: "refusal" };
  }
  const bodyBullets = (body.match(BULLET_LINE_G) || []).length;
  if (checkBullets && bodyBullets >= MANY_BULLETS) {
    const outBullets = (out.match(BULLET_LINE_G) || []).length;
    if (outBullets < Math.max(3, Math.floor(bodyBullets * 0.1))) return { ok: false, reason: "refusal" };
  }
  return { ok: true };
}

/**
 * Acceptance check for the compaction pass. Unlike `assessKnowledgeResult` it
 * does NOT apply the 60 % "shorter-than-before" rule: a good compaction is
 * supposed to be much shorter. It rejects truncated output (stop reason
 * length, output at 98 % of the budget, incomplete last line), empty output,
 * a result not at least 10 % shorter, a collapsed result (see
 * `COMPACTION_COLLAPSE_RATIO`) and a result that lost all headings the body had.
 * `maxRatio` (0 to 0.99, default 0.9) lets the caller accept a smaller gain when
 * any real shortening is enough (pre-pass that only needs room for one card).
 *
 * @param {{currentBody?: string, compactedBody?: string, stopReason?: string, outputTokens?: number, maxTokens?: number, maxRatio?: number, cap?: number}} input
 *   `cap` is the agent limit, distinct from the tokens requested for this call.
 * @returns {{ok: boolean, reason?: string}} reasons: empty, stop-reason-length,
 *   output-at-limit, refusal, incomplete-last-line, not-shorter, collapsed, lost-headings.
 */
export function assessCompactionResult(input = {}) {
  const { currentBody, compactedBody, stopReason, outputTokens, maxTokens } = input;
  const maxRatio = Number.isFinite(input.maxRatio) && input.maxRatio > 0 ? Math.min(0.99, input.maxRatio) : COMPACTION_MAX_RATIO;
  if (stopReason === "refusal") return { ok: false, reason: "refusal" };
  const text = stripOuterCodeFence(compactedBody);
  if (text.trim() === "") return { ok: false, reason: "empty" };
  if (stopReason === "length" || stopReason === "max_tokens") return { ok: false, reason: "stop-reason-length" };
  const hasStop = typeof stopReason === "string" && stopReason !== "";
  if (!hasStop && Number.isFinite(outputTokens) && Number.isFinite(maxTokens) && maxTokens > 0
    && outputTokens >= 0.98 * maxTokens) {
    return { ok: false, reason: "output-at-limit" };
  }
  const shape = assessKnowledgeBodyShape(currentBody, text, { checkBullets: false });
  if (!shape.ok) return shape;
  const lines = text.split("\n");
  const idx = lastNonEmptyLineIndex(lines);
  if (idx >= 0 && isIncompleteLine(lines[idx])) return { ok: false, reason: "incomplete-last-line" };
  const before = typeof currentBody === "string" ? currentBody.trim().length : 0;
  const after = text.trim().length;
  if (before > 0) {
    if (after >= before * maxRatio) return { ok: false, reason: "not-shorter" };
    const { capacityChars, targetChars } = knowledgeCompactionLimits(input.cap);
    const minChars = before > capacityChars ? targetChars / 2 : before * COMPACTION_COLLAPSE_RATIO;
    if (after < minChars) return { ok: false, reason: "collapsed" };
    // Long enough but not the file: prose instead of the bullets the body is made of.
    if (!assessKnowledgeBodyShape(currentBody, text).ok) return { ok: false, reason: "refusal" };
    if (HEADING_LINE.test(currentBody) && !HEADING_LINE.test(text)) return { ok: false, reason: "lost-headings" };
  }
  return { ok: true };
}

/**
 * Largest number of pending cards (in the given order) whose block fits one
 * call's output budget together with the body. The block is the cards joined
 * by newlines plus the curator note.
 *
 * @param {number} bodyChars Body length.
 * @param {number[]} cardChars Length of each rendered card line, in priority order.
 * @param {{noteChars?: number, cap?: number}} [options]
 * @returns {number} 0 when even the first card does not fit (or there are no
 *   cards); callers wanting at least one card compact first. With no cards the
 *   result is 0 as well.
 */
export function fitKnowledgeBatchSize(bodyChars, cardChars, options = {}) {
  const note = Math.max(0, options.noteChars || 0);
  const lens = Array.isArray(cardChars) ? cardChars : [];
  let used = 0;
  let n = 0;
  for (let i = 0; i < lens.length; i++) {
    const next = used + Math.max(0, lens[i] || 0) + (i > 0 ? 1 : 0);
    if (!knowledgeBodyFitsBudget(bodyChars, next + note, options.cap)) break;
    used = next;
    n = i + 1;
  }
  return n;
}

/**
 * Plan the first integration attempt against the existing body. An empty
 * body cannot be shortened. After compaction, fit once without another trigger.
 * @param {number} bodyChars Body length without frontmatter.
 * @param {number[]} cardChars Rendered lengths after the promotion limit, or the note-only block.
 * @param {{noteChars?: number, cap?: number}} [options]
 * @returns {{fitted: number, compact: boolean}}
 */
export function planKnowledgeBatch(bodyChars, cardChars, options = {}) {
  const fitted = fitKnowledgeBatchSize(bodyChars, cardChars, options);
  const { triggerChars } = knowledgeCompactionLimits(options.cap);
  const minimum = Math.min(MIN_USEFUL_BATCH, cardChars.length);
  return { fitted, compact: bodyChars > 0 && (bodyChars >= triggerChars || fitted < minimum) };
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
 * Gilt nur fuer die Integration. Eine Verdichtung wird bewusst kuerzer und
 * hat ihre eigene Pruefung (`assessCompactionResult`).
 * Pruefreihenfolge fest: stop-reason-length, output-at-limit,
 * incomplete-last-line, shorter-than-before. Fehlende Hostfelder (alter Host)
 * lassen die ersten beiden Pruefungen aus; Zeilen- und Laengenpruefung greifen
 * immer. Ein fehlender Zeilenumbruch am Ende ist KEIN Signal (das Modell trimmt).
 *
 * @param {{currentBody?: string, updatedBody?: string, stopReason?: string, outputTokens?: number, maxTokens?: number}} input
 * @returns {{ok: boolean, reason?: string, verifiable?: boolean}} `verifiable: false`
 *   when the host reported neither a stop reason nor output tokens, so
 *   truncation could only be judged by line and length.
 */
export function assessKnowledgeResult(input = {}) {
  const { currentBody, updatedBody, stopReason, outputTokens, maxTokens } = input;
  if (stopReason === "refusal") return { ok: false, reason: "refusal" };
  if (stopReason === "length" || stopReason === "max_tokens") return { ok: false, reason: "stop-reason-length" };
  const hasStop = typeof stopReason === "string" && stopReason !== "";
  const hasUsage = Number.isFinite(outputTokens) && Number.isFinite(maxTokens) && maxTokens > 0;
  if (!hasStop && hasUsage && outputTokens >= 0.98 * maxTokens) {
    return { ok: false, reason: "output-at-limit" };
  }
  const verifiable = hasStop || hasUsage;
  const text = stripOuterCodeFence(updatedBody);
  // Refusal or a non-file answer is not an integration, whatever its length
  // (small or empty bodies make the 60 % rule toothless).
  const shape = assessKnowledgeBodyShape(currentBody, text, { checkBullets: false });
  if (!shape.ok) return shape;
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
  const minRatio = verifiable ? 0.6 : 0.85;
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
  const cap = Number.isFinite(options.cap) ? options.cap : 900_000;
  const tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 0;
  return Math.min(cap, Math.max(floor, Math.ceil(tokens * msPerToken)));
}
